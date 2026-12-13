import argparse
import http.client
import ipaddress
import json
import os
import platform
import sqlite3
import subprocess
import sys
import time
import urllib.error
import urllib.parse
import urllib.request
from pathlib import Path

import zstandard

from adapters import ADAPTERS, agy_snapshots, snapshot

# 采集端版本：Hub 托管的代码包以这里为准，节点每次上报都会带上，网页据此提示「有新版本」。
# 修改 collector.py / adapters.py 的行为后请递增。
COLLECTOR_VERSION = "1.2.0"
HERE = Path(__file__).resolve().parent


def load_env_file(path):
    """读取与 collector.py 同目录的 .env（一键安装脚本生成）；已存在的环境变量优先。"""
    if not path.is_file():
        return
    for line in path.read_text(encoding="utf-8-sig").splitlines():
        line = line.strip()
        if not line or line.startswith("#") or "=" not in line:
            continue
        key, value = (part.strip() for part in line.split("=", 1))
        if len(value) >= 2 and value[0] == value[-1] and value[0] in "\"'":
            value = value[1:-1]
        if key:
            os.environ.setdefault(key, value)


load_env_file(HERE / ".env")
# 旧版 Windows 安装脚本的配置文件，优先于环境变量
if os.name == "nt" and (HERE / "runtime/windows.json").is_file():
    for key, value in json.loads(
        (HERE / "runtime/windows.json").read_text(encoding="utf-8-sig")
    ).items():
        if key in ("HUB_URL", "MACHINE_ID", "API_KEY", "INGEST_TOKEN"):
            os.environ[key] = value
STATE = Path(os.getenv("STATE_FILE") or HERE / "runtime/state.json")
HUB = os.getenv("HUB_URL", "http://127.0.0.1:18765").rstrip("/")
MACHINE = os.getenv("MACHINE_ID") or platform.node()
# 个人采集令牌（网页右上角「接入采集端」获取）；旧配置里的全局 API_KEY 仍然有效，归到管理员账号
KEY = os.getenv("INGEST_TOKEN") or os.getenv("API_KEY", "")


def save(state):
    STATE.parent.mkdir(exist_ok=True, parents=True)
    tmp = STATE.with_suffix(".tmp")
    tmp.write_text(json.dumps(state), encoding="utf8")
    tmp.replace(STATE)


class NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, *args):
        return None


HTTP = urllib.request.build_opener(NoRedirect)


PRIVATE_SUFFIXES = (".ts.net", ".local", ".lan", ".internal", ".home.arpa")


def direct_host(url):
    """是否绕过系统代理直连 Hub：HUB_PROXY=direct / system 可强制指定；
    默认 IP、localhost、单段主机名与常见内网域名直连，公网域名沿用系统代理。"""
    mode = os.getenv("HUB_PROXY", "").strip().lower()
    if mode in ("direct", "system"):
        return mode == "direct"
    host = (urllib.parse.urlsplit(url).hostname or "").lower()
    if host == "localhost" or "." not in host or host.endswith(PRIVATE_SUFFIXES):
        return True
    try:
        ipaddress.ip_address(host)
    except ValueError:
        return False
    return True


# Send private Hub traffic directly even when Windows has a system proxy.
HUB_HTTP = (
    urllib.request.build_opener(urllib.request.ProxyHandler({}), NoRedirect)
    if direct_host(HUB)
    else urllib.request.build_opener(NoRedirect)
)
MAX_RECORDS = 500
MAX_BYTES = 512 * 1024


class SyncError(Exception):
    pass


def post(events, quotas, count):
    data = {
        "machine_id": MACHINE,
        "os": platform.system(),
        "events": events,
        "quotas": quotas,
        "last_sync_count": count,
        "sync_seconds": int(os.getenv("SYNC_SECONDS", "60")),
        "collector_version": COLLECTOR_VERSION,
    }
    size = len(events) + len(quotas)
    body = json.dumps(data, ensure_ascii=False, separators=(",", ":")).encode()
    if size > MAX_RECORDS or len(body) > MAX_BYTES:
        if size <= 1:
            raise SyncError("single record exceeds 512 KiB")
        split = min(MAX_RECORDS, size // 2 if len(body) > MAX_BYTES else MAX_RECORDS)
        qcut = max(0, split - len(events))
        post(events[:split], quotas[:qcut], count - len(events[split:]))
        return post(events[split:], quotas[qcut:], count)
    return send(body)


def send(body):
    req = urllib.request.Request(
        HUB + "/api/ingest",
        body,
        {"Content-Type": "application/json", "Authorization": "Bearer " + KEY},
    )
    try:
        with HUB_HTTP.open(req, timeout=45) as r:
            return json.load(r)
    except (OSError, ValueError, http.client.HTTPException) as ex:
        raise SyncError(getattr(ex, "code", type(ex).__name__)) from ex


def remote(state, force):
    now = time.time()
    out = []
    for tool in ["claude_code", "antigravity"]:
        if os.getenv("REMOTE_QUOTA", "1") == "0":
            break
        if now < state.get(tool, 0) + (
            300 if force > state.get(tool, 0) else 600
        ) or now < state.get(tool + "_retry", 0):
            continue
        state[tool] = now
        save(state)
        try:
            if tool == "claude_code":
                p = (
                    Path(os.getenv("CLAUDE_CONFIG_DIR", Path.home() / ".claude"))
                    / ".credentials.json"
                )
                if not p.exists():
                    continue
                token = json.loads(p.read_text(encoding="utf8"))["claudeAiOauth"][
                    "accessToken"
                ]
                req = urllib.request.Request(
                    "https://api.anthropic.com/api/oauth/usage",
                    headers={
                        "Authorization": "Bearer " + token,
                        "anthropic-beta": "oauth-2025-04-20",
                        "User-Agent": "llm-monitor/1.0",
                    },
                )
                with HTTP.open(req, timeout=12) as r:
                    d = json.load(r)
            else:
                d = json.loads(
                    subprocess.check_output(
                        ["agy", "usage", "--json"],
                        stderr=subprocess.DEVNULL,
                        timeout=18,
                        creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0),
                    )
                )
                groups = agy_snapshots(d, time.time())
                if groups:
                    out.extend(groups)
                    continue
            q = snapshot(
                tool,
                time.time(),
                d.get("five_hour") or d.get("5h"),
                d.get("seven_day") or d.get("7d"),
            )
            if q:
                out.append(q)
            else:
                print(tool, "unsupported quota format")
        except urllib.error.HTTPError as ex:
            print(tool, "HTTP", ex.code)
            if ex.code == 429:
                retry = ex.headers.get("Retry-After", "")
                state[tool + "_retry"] = now + max(
                    600, int(retry) if retry.isdigit() else 900
                )
                save(state)
        except (
            OSError,
            ValueError,
            TypeError,
            KeyError,
            AttributeError,
            OverflowError,
            subprocess.SubprocessError,
            http.client.HTTPException,
        ) as ex:
            print(tool, type(ex).__name__)
    return out


def scan():
    state = json.loads(STATE.read_text(encoding="utf8")) if STATE.exists() else {}
    if state.get("hub", HUB) != HUB:
        state.pop("files", None)
    state["hub"] = HUB
    files = state.setdefault("files", {})
    refresh = post([], [], 0)["refresh"]
    quotas = state.get("outbox", []) + remote(state, refresh)
    if quotas:
        state["outbox"] = quotas
        save(state)

    pending = {}
    count = 0
    updates = {}
    for a in ADAPTERS:
        for path in a.files():
            try:
                st = path.stat()
                old = files.get(str(path), {})
                wal = Path(str(path) + "-wal")
                meta = {
                    "inode": st.st_ino,
                    "size": st.st_size,
                    "mtime": st.st_mtime_ns,
                    "wal": wal.stat().st_mtime_ns if wal.exists() else 0,
                }
                if all(old.get(k) == v for k, v in meta.items()):
                    continue
                resume = (
                    old.get("inode") == st.st_ino
                    and st.st_size > old.get("size", 0)
                    and path.suffix != ".db"
                )
                c = {**(old if resume else {"byte_offset": 0}), **meta}
                for e in a.scan(path, c):
                    key = e["tool"], e["session_id"], e["event_id"]
                    pending[key] = e
                    if len(pending) >= MAX_RECORDS:
                        count += len(pending)
                        post(list(pending.values()), [], count)
                        pending.clear()
                trail = c.pop("quota_trail", [])
                quotas.extend(trail)
                if (q := c.pop("quota", None)) and q["recorded_at"] != (
                    trail[-1]["recorded_at"] if trail else None
                ):
                    quotas.append(q)
                updates[str(path)] = c
            except SyncError:
                raise
            except (
                OSError,
                ValueError,
                TypeError,
                KeyError,
                AttributeError,
                OverflowError,
                IndexError,
                sqlite3.Error,
                zstandard.ZstdError,
            ) as ex:
                print(a.tool, "scan", type(ex).__name__)
    post(list(pending.values()), quotas, count + len(pending))
    state.pop("outbox", None)
    files.update(updates)
    save(state)
    print(
        "synced",
        count + len(pending),
        "events",
        len(quotas),
        "snapshots",
        len(updates),
        "files",
        flush=True,
    )


def backfill_quotas():
    """一次性回填：从头读取本机 Codex 日志里的全部额度变化，只上报快照，不改动断点。

    旧版采集端每次扫描只上报最新一条快照，历史窗口因此很稀疏；回填后防削减对比才有足够样本。
    快照 ID 由工具、机器、时间与额度池组成，重复回填是幂等的。
    """
    quotas = []
    for a in ADAPTERS:
        if a.tool != "codex":
            continue
        for path in a.files():
            c = {"byte_offset": 0}
            try:
                for _ in a.scan(path, c):
                    pass
            except (OSError, ValueError) as ex:
                print(a.tool, "backfill", type(ex).__name__, flush=True)
                continue
            quotas.extend(c.get("quota_trail", []))
    if quotas:
        post([], quotas, 0)
    print("backfilled", len(quotas), "snapshots", flush=True)


def backfill_durations():
    """一次性回填：从头读取本机全部日志，只上报每轮的生成耗时，不改动断点、Token 与费用。

    Hub 只补齐已入库且耗时为空的轮次，找不到的轮次直接跳过，重复回填是幂等的。
    """
    found = {}
    for a in ADAPTERS:
        for path in a.files():
            c = {"byte_offset": 0}
            try:
                for e in a.scan(path, c):
                    if e.get("duration_ms") is not None:
                        # 同一轮被多次写入时（如 Claude 分块写入）以最后一次为准
                        found[e["tool"], e["session_id"], e["event_id"]] = e[
                            "duration_ms"
                        ]
            except (
                OSError,
                ValueError,
                TypeError,
                KeyError,
                IndexError,
                sqlite3.Error,
                zstandard.ZstdError,
            ) as ex:
                print(a.tool, "backfill", type(ex).__name__, flush=True)
    items = [
        {"tool": t, "session_id": s, "event_id": k, "duration_ms": d}
        for (t, s, k), d in found.items()
    ]
    filled = 0
    for i in range(0, len(items), MAX_RECORDS):
        data = {
            "machine_id": MACHINE,
            "os": platform.system(),
            "durations": items[i : i + MAX_RECORDS],
            "collector_version": COLLECTOR_VERSION,
        }
        r = send(json.dumps(data, separators=(",", ":")).encode())
        filled += int(r.get("durations") or 0)
    print("backfilled", filled, "durations from", len(items), "rounds", flush=True)


if __name__ == "__main__":
    if os.name == "nt" and not sys.stdout:
        STATE.parent.mkdir(exist_ok=True, parents=True)
        sys.stdout = sys.stderr = open(  # noqa: SIM115 - pythonw lifetime
            STATE.parent / "collector.log", "a", encoding="utf8", buffering=1
        )

    parser = argparse.ArgumentParser()
    parser.add_argument("--once", action="store_true")
    parser.add_argument(
        "--backfill-quotas",
        action="store_true",
        help="从头读取本机 Codex 日志，回填历史额度快照后退出",
    )
    parser.add_argument(
        "--backfill-durations",
        action="store_true",
        help="从头读取本机全部日志，只补齐 Hub 中缺失的单轮生成耗时后退出",
    )
    parser.add_argument(
        "--ping",
        action="store_true",
        help="向 Hub 发送一次心跳，验证地址与采集令牌后退出（一键安装脚本使用）",
    )
    parser.add_argument("--version", action="version", version=COLLECTOR_VERSION)
    args = parser.parse_args()
    if args.ping:
        if not KEY:
            raise SystemExit("ping failed: 未配置 INGEST_TOKEN")
        try:
            post([], [], None)
        except SyncError as ex:
            raise SystemExit(f"ping failed {ex} ({HUB})") from ex
        print("ping ok", HUB, MACHINE, COLLECTOR_VERSION, flush=True)
        raise SystemExit(0)
    if args.backfill_quotas or args.backfill_durations:
        try:
            if args.backfill_quotas:
                backfill_quotas()
            if args.backfill_durations:
                backfill_durations()
        except SyncError as ex:
            raise SystemExit(f"backfill failed {ex}") from ex
        raise SystemExit(0)
    interval = int(os.getenv("SYNC_SECONDS", "60"))
    retry_delay = 5
    while True:
        try:
            scan()
            retry_delay = 5
        except (OSError, ValueError, SyncError) as ex:
            print(
                "sync failed",
                type(ex).__name__,
                str(ex) if isinstance(ex, SyncError) else "",
                flush=True,
            )
            if args.once:
                raise SystemExit(1)
            time.sleep(min(retry_delay, interval))
            retry_delay = min(interval, retry_delay * 2)
            continue
        if args.once:
            break
        time.sleep(interval)
