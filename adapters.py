"""Whitelist usage metadata only. No conversation content leaves the machine."""

import io
import json
import os
import sqlite3
from contextlib import closing
from datetime import UTC, datetime
from pathlib import Path
from urllib.parse import unquote

import zstandard


def is_auto_review(model: str | None) -> bool:
    return (model or "").casefold() == "codex-auto-review"


def iso(t):
    if isinstance(t, (float, int)):
        t = datetime.fromtimestamp(t / 1000 if t > 1e11 else t, UTC)
    elif isinstance(t, str):
        t = datetime.fromisoformat(t)
    if t.tzinfo is None:
        raise ValueError("Timezone required")
    return t.astimezone(UTC).isoformat(timespec="microseconds")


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

    def event(self, c, key, t, i, o, r=0, w=0):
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


class Codex(Adapter):
    tool = "codex"

    def sources(self):
        root = Path(os.getenv("CODEX_HOME", Path.home() / ".codex"))
        return [(root / d, "*.jsonl") for d in ("sessions", "archived_sessions")]

    def parse(self, x, c, path):
        p = x.get("payload") or {}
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
        return self.event(
            c,
            t + ":" + str((total or {}).get("total_tokens", "")),
            t,
            max(0, u["input_tokens"] - r - w),
            u["output_tokens"],
            r,
            w,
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
        if x.get("type") == "session":
            c.update(session=x["id"], project=project(x.get("cwd")))
        if x.get("type") == "request/context":
            c["model"] = d["model"]
        u = d.get("usage")
        if not u:
            return
        c.setdefault("session", x.get("sessionId") or path.parent.name)
        ctx = {**c, "model": d.get("model") or c.get("model")}
        t = x.get("time") or x["timestamp"]
        return self.event(
            ctx,
            x.get("seq", x.get("id", t)),
            t,
            u.get("uncachedInputTokens", u.get("inputTokens", 0)),
            u["outputTokens"],
            u.get("cacheReadTokens", 0),
            u.get("cacheWriteTokens", 0),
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
