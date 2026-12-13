"""Whitelist usage metadata only. No conversation content leaves the machine."""

import io
import json
import os
import re
import sqlite3
import sys
from contextlib import closing
from datetime import datetime, timezone
from pathlib import Path
from urllib.parse import unquote

import zstandard

UTC = timezone.utc  # noqa: UP017 - 采集端需兼容 Python 3.10


def is_auto_review(model: str | None) -> bool:
    return (model or "").casefold() == "codex-auto-review"


_FRACTION = re.compile(r"\.(\d+)")


def compat_iso(text):
    """把 3.11 才支持的 ISO 写法（结尾 Z、非 3/6 位小数秒）改写成 Python 3.10 也能解析的形式。"""
    text = text.strip()
    if text[-1:] in "Zz":
        text = text[:-1] + "+00:00"
    return _FRACTION.sub(lambda m: "." + (m.group(1) + "000000")[:6], text, count=1)


def parse_iso(text):
    if sys.version_info >= (3, 11):  # noqa: UP036 - 采集端需兼容 Python 3.10
        return datetime.fromisoformat(text)
    return datetime.fromisoformat(compat_iso(text))


def iso(t):
    if isinstance(t, (float, int)):
        t = datetime.fromtimestamp(t / 1000 if t > 1e11 else t, UTC)
    elif isinstance(t, str):
        t = parse_iso(t)
    if t.tzinfo is None:
        raise ValueError("Timezone required")
    return t.astimezone(UTC).isoformat(timespec="microseconds")


# 单轮生成耗时：请求发出 → 响应完成（端到端，含首字延迟）。超过 2 小时或非正数视为不可靠。
MAX_DURATION_MS = 2 * 3600 * 1000


def epoch(t):
    """时间戳（ISO 字符串、秒或毫秒）→ Unix 秒；无法解析时返回 None。"""
    if isinstance(t, bool) or t is None:
        return None
    if isinstance(t, (int, float)):
        return t / 1000 if t > 1e11 else float(t)
    try:
        d = parse_iso(t)
    except (TypeError, ValueError, AttributeError):
        return None
    return d.timestamp() if d.tzinfo else None


def span_ms(start, end):
    """两个时间戳之间的毫秒数；缺失、倒挂或过长时返回 None，绝不猜测。"""
    a, b = epoch(start), epoch(end)
    if a is None or b is None:
        return None
    return clean_ms((b - a) * 1000)


def clean_ms(v):
    try:
        v = float(v)
    except (TypeError, ValueError):
        return None
    return round(v) if 0 < v <= MAX_DURATION_MS else None


def project(path):
    return unquote(str(path or "")).replace("\\", "/").rstrip("/").split("/")[-1] or "—"


def snapshot(tool, t, a, b):
    q = {"tool": tool, "recorded_at": iso(t)}
    for label, w in [("5h", a), ("7d", b)]:
        if not w:
            continue
        pct = w.get("used_percent", w.get("utilization", w.get("used_percentage")))
        if pct is None and "remaining_percentage" in w:
            pct = 100 - float(w["remaining_percentage"])
        reset = w.get("resets_at") or w.get("reset_time")
        if reset and pct is not None:
            q["window_" + label + "_used_pct"] = pct
            q["window_" + label + "_resets_at"] = iso(reset)
    return q if len(q) > 2 else None


def keep_trail(c, q):
    """记录额度变化轨迹：只在使用率或重置时刻（10 分钟粒度）变化时追加一条。

    空闲时 Codex 会报告「0%、重置于现在 + 窗口长度」并不断漂移，这类 0% 的窗口不进轨迹；
    最新一条快照另由 c["quota"] 原样上报，实时额度不受影响。
    """
    entry = {"tool": q["tool"], "recorded_at": q["recorded_at"]}
    for label in ("5h", "7d"):
        if q.get(f"window_{label}_used_pct"):
            for k in (f"window_{label}_used_pct", f"window_{label}_resets_at"):
                entry[k] = q[k]
    if len(entry) == 2:
        return

    def key(x):
        return tuple(
            (
                x.get(f"window_{label}_used_pct"),
                x.get(f"window_{label}_resets_at", "")[:15],
            )
            for label in ("5h", "7d")
        )

    trail = c.setdefault("quota_trail", [])
    if not trail or key(trail[-1]) != key(entry):
        trail.append(entry)


class Adapter:
    def files(self):
        for root, pattern in self.sources():
            yield from root.rglob(pattern)

    def event(self, c, key, t, i, o, r=0, w=0, duration_ms=None):
        return {
            "tool": self.tool,
            "session_id": c["session"],
            "project_name": c.get("project", "—"),
            "model": c.get("model") or "unknown",
            "event_id": str(key),
            "timestamp": iso(t),
            "input_tokens": i,
            "output_tokens": o,
            "cache_read_tokens": r,
            "cache_write_tokens": w,
            "duration_ms": duration_ms,
        }

    def scan(self, path, c):
        if path.suffix == ".db":
            yield from self.database(path)
            return
        with path.open("rb") as f:
            stream = f
            if path.suffix == ".zstd":
                stream = io.BufferedReader(
                    zstandard.ZstdDecompressor().stream_reader(
                        f, read_across_frames=True
                    )
                )
            offset = c.get("byte_offset", 0)
            if stream is f:
                f.seek(offset)
            else:
                while offset:
                    chunk = stream.read(min(1048576, offset))
                    if not chunk:
                        raise ValueError("short stream")
                    offset -= len(chunk)
            while line := stream.readline():
                if not line.endswith(b"\n"):
                    # Some exporters omit the final newline. Never advance over partial JSON.
                    try:
                        json.loads(line)
                    except ValueError:
                        break
                c["byte_offset"] = c.get("byte_offset", 0) + len(line)
                try:
                    row = self.parse(json.loads(line), c, path)
                    if row:
                        yield row
                except (KeyError, ValueError, TypeError, AttributeError, OverflowError):
                    c["invalid"] = c.get("invalid", 0) + 1


# Codex 日志里属于模型输出流的条目；其余 response_item 是输入（工具输出、用户/开发者消息等）
CODEX_OUTPUT = {
    "reasoning",
    "function_call",
    "custom_tool_call",
    "web_search_call",
    "local_shell_call",
    "tool_search_call",
    "image_generation_call",
}


def codex_role(x, p):
    """'in'：触发下一次采样请求的输入；'out'：模型输出流；None：与计时无关。"""
    kind = x.get("type")
    if kind in ("turn_context", "session_meta", "compacted"):
        return "in"
    if kind == "event_msg":
        return "in" if p.get("type") in ("task_started", "user_message") else None
    if kind != "response_item":
        return None
    k = p.get("type") or ""
    if k == "message":
        return "out" if p.get("role") == "assistant" else "in"
    if k in CODEX_OUTPUT:
        return "out"
    if k.endswith("_output") or k in ("agent_message", "compaction"):
        return "in"
    return None


class Codex(Adapter):
    tool = "codex"

    def sources(self):
        root = Path(os.getenv("CODEX_HOME", Path.home() / ".codex"))
        return [(root / d, "*.jsonl") for d in ("sessions", "archived_sessions")]

    def timing(self, x, p, c):
        """一次采样请求 = 最近一条输入 → token_usage_record（响应完成）。

        第一条输出出现时锁定起点，流式输出期间到达的输入（并行工具、子代理消息）不会挪动起点；
        没有 token_usage_record 的旧版日志不产生耗时。
        """
        role = codex_role(x, p)
        stamp = x.get("timestamp")
        if role == "in":
            c["t_in"] = stamp
        elif role == "out" and "t_req" not in c:
            c["t_req"] = c.get("t_in")
        if x.get("type") == "token_usage_record":
            start = c.pop("t_req", None)
            out = (p.get("usage") or {}).get("output_tokens")
            c["t_done"] = [span_ms(start, stamp), out]
            c["t_in"] = stamp

    def parse(self, x, c, path):
        p = x.get("payload") or {}
        self.timing(x, p, c)
        if x["type"] == "session_meta":
            c.update(
                session=p.get("id") or p["session_id"], project=project(p.get("cwd"))
            )
        if x["type"] == "turn_context":
            c["model"] = p.get("model")
        if x["type"] != "event_msg" or p.get("type") != "token_count":
            return
        t = x["timestamp"]
        lim = p.get("rate_limits") or {}
        if lim.get("limit_id") in (None, "codex"):
            q = snapshot(self.tool, t, lim.get("primary"), lim.get("secondary"))
            if q:
                c["quota"] = q
                keep_trail(c, q)
        info = p.get("info") or {}
        total = info.get("total_token_usage")
        last = info.get("last_token_usage")
        prev = c.get("total", {})
        if total:
            if total == prev:
                return
            c["total"] = total
            if any(
                total.get(k, 0) < prev.get(k, 0)
                for k in (
                    "input_tokens",
                    "output_tokens",
                    "cached_input_tokens",
                    "cache_write_input_tokens",
                )
            ):
                u = last or total
            else:
                u = {
                    k: v - prev.get(k, 0)
                    for k, v in total.items()
                    if isinstance(v, int)
                }
        elif last:
            u = last
        else:
            return
        # Advance the baseline above so the next model cannot inherit review tokens.
        if is_auto_review(c.get("model")):
            return
        r = u.get("cached_input_tokens", 0)
        w = u.get("cache_write_input_tokens", 0)
        c.setdefault("session", path.stem)
        # 只认与本轮用量完全对应的那次响应的耗时
        done = c.pop("t_done", None) or [None, None]
        return self.event(
            c,
            t + ":" + str((total or {}).get("total_tokens", "")),
            t,
            max(0, u["input_tokens"] - r - w),
            u["output_tokens"],
            r,
            w,
            done[0] if done[1] == u["output_tokens"] else None,
        )


class Claude(Adapter):
    tool = "claude_code"

    def sources(self):
        return [
            (
                Path(os.getenv("CLAUDE_CONFIG_DIR", Path.home() / ".claude"))
                / "projects",
                "*.jsonl",
            )
        ]

    def parse(self, x, c, path):
        if x.get("type") == "api-request" and x.get("id") and x.get("timestamp"):
            # 新版 Claude Code 记录每次请求的发出时刻，助手消息用 requestRef 指回它；只保留最近几条
            reqs = c.setdefault("requests", {})
            reqs[str(x["id"])] = x["timestamp"]
            while len(reqs) > 8:
                reqs.pop(next(iter(reqs)))
            return
        if x.get("type") != "assistant":
            return
        m = x["message"]
        u = m.get("usage")
        if (
            not u
            or not m.get("id")
            or u.get("input_tokens") is None
            or u.get("output_tokens") is None
        ):
            return
        c.update(
            session=x.get("sessionId") or path.stem,
            model=m.get("model"),
            project=project(x.get("cwd")),
        )
        return self.event(
            c,
            m["id"],
            x["timestamp"],
            u["input_tokens"],
            u["output_tokens"],
            u.get("cache_read_input_tokens", 0),
            u.get("cache_creation_input_tokens", 0),
            # 同一条消息分多块写入，最后一块的时间即响应完成时刻；旧版日志没有请求时刻，记为 None
            span_ms((c.get("requests") or {}).get(x.get("requestRef")), x["timestamp"]),
        )


class DeepSeek(Adapter):
    tool = "deepseek_harness"

    def sources(self):
        return [
            (
                Path(os.getenv("DSH_HOME", Path.home() / ".dsh")) / "sessions",
                "session*.jsonl.zstd",
            )
        ]

    def parse(self, x, c, path):
        d = x.get("data") or x
        kind = x.get("type")
        if kind == "session":
            c.update(session=x["id"], project=project(x.get("cwd")))
        if kind == "request/context":
            c["model"] = d["model"]
        # 每一步（一次模型请求）的开始时刻；重试时从重试开始重新计时
        if kind in ("step/start", "llm/retry-started"):
            c["step"] = [d.get("turn"), d.get("step"), x.get("time")]
        elif kind == "compaction/start":
            c["step"] = ["compaction", d.get("compactionId"), x.get("time")]
        u = d.get("usage")
        if not u:
            return
        c.setdefault("session", x.get("sessionId") or path.parent.name)
        ctx = {**c, "model": d.get("model") or c.get("model")}
        t = x.get("time") or x["timestamp"]
        key = (
            ["compaction", d.get("compactionId")]
            if kind == "compaction/summary"
            else [d.get("turn"), d.get("step")]
        )
        step = c.get("step") or [None, None, None]
        return self.event(
            ctx,
            x.get("seq", x.get("id", t)),
            t,
            u.get("uncachedInputTokens", u.get("inputTokens", 0)),
            u["outputTokens"],
            u.get("cacheReadTokens", 0),
            u.get("cacheWriteTokens", 0),
            span_ms(step[2], t) if key[1] is not None and step[:2] == key else None,
        )


def varint(b, i):
    n = 0
    for shift in range(0, 70, 7):
        x = b[i]
        i += 1
        n |= (x & 127) << shift
        if x < 128:
            return n, i
    raise ValueError("varint")


def fields(b):
    # Only decode the requested protobuf layer. Skip fixed width fields.
    i = 0
    out = {}
    while i < len(b):
        k, i = varint(b, i)
        tag, wire = divmod(k, 8)
        if wire == 0:
            out[tag], i = varint(b, i)
        elif wire == 2:
            size, i = varint(b, i)
            out[tag] = b[i : i + size]
            i += size
        elif wire in (1, 5):
            i += 8 if wire == 1 else 4
        else:
            raise ValueError("wire")
        if i > len(b):
            raise ValueError("truncated")
    return out


def pb_seconds(b):
    """google.protobuf.Duration（1 = 秒，2 = 纳秒）→ 秒；缺失或损坏时返回 None。"""
    if not b:
        return None
    try:
        f = fields(b)
    except (ValueError, IndexError):
        return None
    if not isinstance(f.get(1, 0), int) or not isinstance(f.get(2, 0), int):
        return None
    return f.get(1, 0) + f.get(2, 0) / 1e9


def readonly(path):
    # Never create side files alongside source databases when no WAL is active.
    opts = "mode=ro" if Path(str(path) + "-wal").exists() else "mode=ro&immutable=1"
    return closing(sqlite3.connect(path.resolve().as_uri() + "?" + opts, uri=True))


class Antigravity(Adapter):
    tool = "antigravity"

    def sources(self):
        h = Path.home()
        roots = [
            h / ".gemini/antigravity",
            h / ".gemini/antigravity-cli",
            h / ".antigravity",
            h / ".config/Antigravity",
            h / ".local/share/Antigravity",
        ]
        roots.extend(
            Path(os.environ[k]) / "Antigravity"
            for k in ("APPDATA", "LOCALAPPDATA")
            if k in os.environ
        )
        if os.getenv("ANTIGRAVITY_HOME"):
            roots = [Path(os.environ["ANTIGRAVITY_HOME"])]
        return [(r / "conversations", "*.db") for r in roots] + [
            (r, "*.jsonl") for r in roots
        ]

    def database(self, path):
        c = {"session": path.stem}
        summary = path.parent.parent / "conversation_summaries.db"
        if summary.exists():
            try:
                with readonly(summary) as db:
                    row = db.execute(
                        "select workspace_uris from conversation_summaries where conversation_id=?",
                        (path.stem,),
                    ).fetchone()
                    if row and row[0]:
                        uri = row[0]
                        if uri.startswith("["):
                            uri = next(iter(json.loads(uri)), "")
                        c["project"] = project(uri)
            except (sqlite3.Error, ValueError):
                pass
        with readonly(path) as db:
            db.execute("begin")
            steps = dict(db.execute("select idx,metadata from steps"))
            for idx, data in db.execute("select idx,data from gen_metadata"):
                g = fields(data)
                meta = fields(g.get(1, b""))
                usage = meta.get(4)
                if not usage:
                    continue
                u = fields(usage)
                c["model"] = meta.get(19, b"").decode() or "agy-" + str(
                    u.get(1, "unknown")
                )
                # 11：步骤创建 → 首个 Token；12：首个 Token → 生成完成。两段之和即端到端耗时
                wait, gen = pb_seconds(meta.get(11)), pb_seconds(meta.get(12))
                took = (
                    clean_ms((wait + gen) * 1000)
                    if wait is not None and gen is not None
                    else None
                )
                # Packed step IDs point to the generating step and dependent tool steps.
                ids = g.get(2, b"")
                i = 0
                while i < len(ids):
                    step, i = varint(ids, i)
                    s = fields(steps.get(step) or b"")
                    if 1 not in s:
                        continue
                    stamp = fields(s.get(7) or s.get(6) or s[1])
                    yield self.event(
                        c,
                        idx,
                        stamp[1] + stamp.get(2, 0) / 1e9,
                        u.get(2, 0),
                        u.get(3, 0),
                        u.get(5, 0),
                        u.get(4, 0),
                        took,
                    )
                    break

    def parse(self, x, c, path):
        u = x.get("usage")
        if (
            not u
            or not x.get("model")
            or not x.get("timestamp")
            or not isinstance(u, dict)
            or not {"input_tokens", "output_tokens"} <= u.keys()
        ):
            return
        c.update(
            session=x.get("session_id") or path.stem,
            model=x["model"],
            project=project(x.get("cwd")),
        )
        return self.event(
            c,
            x.get("id") or x["timestamp"],
            x["timestamp"],
            u["input_tokens"],
            u["output_tokens"],
            u.get("cache_read_tokens", 0),
            u.get("cache_write_tokens", 0),
            clean_ms(x.get("duration_ms")),
        )


ADAPTERS = [Codex(), Claude(), DeepSeek(), Antigravity()]


def agy_snapshots(payload, recorded_at):
    """One snapshot per model pool. An unused bucket may have no reset time."""
    groups = payload.get("command", {}).get("data", {}).get("groups", [])
    result = []
    for group in groups:
        q = {
            "tool": "antigravity",
            "recorded_at": iso(recorded_at),
            "quota_group": group.get("name") or "Antigravity",
        }
        for b in group.get("buckets", []):
            label = {"5h": "5h", "weekly": "7d", "7d": "7d"}.get(b.get("window"))
            frac = b.get("remaining_fraction")
            if not label or not isinstance(frac, (int, float)) or not 0 <= frac <= 1:
                continue
            prefix = f"window_{label}"
            q[prefix + "_used_pct"] = (1 - frac) * 100
            if b.get("reset_time"):
                q[prefix + "_resets_at"] = iso(b["reset_time"])
        if len(q) > 3:
            result.append(q)
    return result
