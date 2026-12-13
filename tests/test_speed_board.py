"""访客只读榜单（房间密钥免登录查看）与模型生成速率（tok/s）：采集、迁移、回填与抗噪口径。"""

import json
import sqlite3
from datetime import UTC, datetime, timedelta

import pytest
from fastapi.testclient import TestClient

import adapters as a
import collector
import hub
from tests.test_leaderboard import HUB_KEY, PRIVATE, ev, host, month_now, peer, sync
from tests.test_monitor import encode
from tests.test_subscription_history import client, ingest  # noqa: F401

PUBLIC = "/api/leaderboard/public"
# 访客榜单条目只允许出现这些字段
PUBLIC_ENTRY = {
    "key",
    "display_name",
    "is_host",
    "month",
    "total_cost_usd",
    "total_tokens",
    "by_tool",
    "roi",
    "updated_at",
    "value",
    "rank",
    "gap_to_first",
}


@pytest.fixture(autouse=True)
def fresh_limiter(monkeypatch):
    monkeypatch.setattr(hub, "_lb_hits", {})


def view(c, token, **params):
    return c.get(PUBLIC, params=params, headers={"X-Room-Token": token})


# ---------- 访客只读榜单 ----------


def test_public_board_requires_open_room_and_room_token(client, monkeypatch):  # noqa: F811
    monkeypatch.setattr(hub, "KEY", HUB_KEY)
    auth = {"Authorization": "Bearer " + HUB_KEY}
    # 房间未开启：404（不需要也不接受 API_KEY）
    assert client.get(PUBLIC).status_code == 404
    assert view(client, "x" * 24).status_code == 404
    token = host(client, headers=auth)["room_token"]
    # 缺少或错误的房间密钥：401；API_KEY 不能代替房间密钥
    assert client.get(PUBLIC).status_code == 401
    assert view(client, "wrong-token-" + "0" * 12).status_code == 401
    assert view(client, HUB_KEY).status_code == 401
    # 只认 X-Room-Token 请求头，不接受 Authorization 里的房间密钥
    r = client.get(PUBLIC, headers={"Authorization": "Bearer " + token})
    assert r.status_code == 401
    assert view(client, token).status_code == 200
    # 房间密钥打不开任何私密接口，私密接口仍必须带 API_KEY
    room = {"X-Room-Token": token}
    for path in (
        "/api/summary",
        "/api/sessions",
        "/api/pricing",
        "/api/nodes",
        "/api/leaderboard",
        "/api/tools/codex/detail",
        "/api/tools/codex/subscription",
    ):
        assert client.get(path, headers=room).status_code == 401, path
        assert client.get(path).status_code == 401, path
    assert (
        client.post("/api/leaderboard/config", json={}, headers=room).status_code == 401
    )
    # 只读：没有任何写入方法
    assert client.post(PUBLIC, json={}, headers=room).status_code == 405
    assert client.delete(PUBLIC, headers=room).status_code == 405
    # 关闭房间后立即 404；重置密钥后旧链接失效
    client.post("/api/leaderboard/config", json={"enabled": False}, headers=auth)
    assert view(client, token).status_code == 404
    new = client.post(
        "/api/leaderboard/config",
        json={"enabled": True, "regenerate_token": True},
        headers=auth,
    ).json()["config"]["room_token"]
    assert view(client, token).status_code == 401
    assert view(client, new).status_code == 200


def test_public_board_is_sanitized_ranked_and_read_only(client):  # noqa: F811
    ingest(client, [ev("codex", "c1", 3_000_000)], [])
    cfg = host(client)
    token = cfg["room_token"]
    month = month_now()
    alice = peer("friend-0001", "Alice", month, {"claude_code": (9, 2e6)}, 2.5, 100)
    bob = peer("friend-0002", "Bob", month, {"codex": (1, 1e6)})
    assert sync(client, token, alice).status_code == 200
    assert sync(client, token, bob).status_code == 200

    board = view(client, token).json()
    assert set(board) == {
        "host",
        "month",
        "current_month",
        "months",
        "sort",
        "tool",
        "members",
        "entries",
        "unranked",
        "server_time",
    }
    assert board["host"] == "房主" and board["members"] == 3
    assert [e["display_name"] for e in board["entries"]] == ["Alice", "房主", "Bob"]
    assert [e["rank"] for e in board["entries"]] == [1, 2, 3]
    assert [e["is_host"] for e in board["entries"]] == [False, True, False]
    for e in board["entries"]:
        assert set(e) == PUBLIC_ENTRY
        assert len(e["key"]) == 12
    # 不泄露成员标识、房间密钥、月费、配置与本机明细
    text = json.dumps(board, ensure_ascii=False)
    for bit in (
        *PRIVATE,
        token,
        cfg["peer_id"],
        "friend-0001",
        "friend-0002",
        "monthly_fee",
        "room_token",
        "config",
        "remote_hub_url",
    ):
        assert bit not in text, bit
    assert board["entries"][0]["roi"] == 2.5
    # 排序与工具筛选与私有榜单一致
    by_tokens = view(client, token, sort="tokens").json()
    assert [e["display_name"] for e in by_tokens["entries"]] == ["房主", "Alice", "Bob"]
    claude = view(client, token, tool="claude_code").json()
    assert [e["display_name"] for e in claude["entries"]] == ["Alice"]
    assert view(client, token, month="2026-13").status_code == 422
    assert view(client, token, sort="drop").status_code == 422

    # 房主数据按本机实时计算，但访客请求不写库
    with hub.connect() as db:
        before = db.execute(
            "select total_tokens,updated_at from leaderboard_entries where is_self=1"
        ).fetchall()
    ingest(client, [ev("codex", "c2", 2_000_000)], [])
    fresh = view(client, token, sort="tokens").json()["entries"]
    assert next(e for e in fresh if e["is_host"])["total_tokens"] == 5_000_000
    with hub.connect() as db:
        after = db.execute(
            "select total_tokens,updated_at from leaderboard_entries where is_self=1"
        ).fetchall()
    assert [tuple(r) for r in after] == [tuple(r) for r in before]


def test_public_board_rate_limit_counts_failures(client, monkeypatch):  # noqa: F811
    token = host(client)["room_token"]
    monkeypatch.setattr(hub, "LB_RATE", (3, 60.0))
    codes = [view(client, "wrong-token-" + "0" * 12).status_code for _ in range(3)]
    codes.append(view(client, token).status_code)
    assert codes == [401, 401, 401, 429]
    # 访客榜单与联机同步各自计数，互不挤占
    body = peer("friend-0001", "Alice", month_now(), {"codex": (5, 5e6)})
    assert sync(client, token, body).status_code == 200


def test_board_page_is_served_without_api_key(tmp_path, monkeypatch):
    monkeypatch.setenv("SYNC_PRICES", "0")
    monkeypatch.setattr(hub, "DB", tmp_path / "test.db")
    monkeypatch.setattr(hub, "KEY", HUB_KEY)
    with TestClient(hub.app) as c:
        r = c.get("/board")
        assert r.status_code == 200 and "text/html" in r.headers["content-type"]
        assert '<div id="app">' in r.text and r.headers["cache-control"] == "no-store"
        assert c.get("/api/summary").status_code == 401


# ---------- 耗时采集 ----------


def test_codex_duration_from_last_input_to_response_record(tmp_path):
    def row(t, kind, **payload):
        return {"timestamp": f"2026-07-01T00:00:{t}Z", "type": kind, "payload": payload}

    cum = {"input_tokens": 0, "output_tokens": 0, "total_tokens": 0}

    def count(t, out):
        # total_token_usage 为累计值，last_token_usage 为本次请求
        last = {"input_tokens": 1000, "output_tokens": out, "total_tokens": 1000 + out}
        for k in cum:
            cum[k] += last[k]
        return row(
            t,
            "event_msg",
            type="token_count",
            info={"total_token_usage": dict(cum), "last_token_usage": last},
        )

    f = tmp_path / "rollout-test.jsonl"
    rows = [
        row("00.000", "session_meta", id="s1", cwd="/work/demo"),
        row("00.100", "turn_context", model="gpt-demo"),
        row("00.200", "response_item", type="message", role="user"),
        row("03.000", "response_item", type="reasoning"),
        # 流式输出期间到达的输入不挪动起点
        row("04.000", "response_item", type="function_call_output"),
        row("05.200", "token_usage_record", usage={"output_tokens": 500}),
        row("05.300", "response_item", type="function_call_output"),
        count("05.301", 500),
        row("07.000", "response_item", type="custom_tool_call"),
        row("09.300", "token_usage_record", usage={"output_tokens": 120}),
        row("09.400", "response_item", type="custom_tool_call_output"),
        count("09.401", 120),
        # 与 token_usage_record 对不上的用量不给耗时
        row("10.000", "response_item", type="reasoning"),
        row("12.000", "token_usage_record", usage={"output_tokens": 77}),
        count("12.001", 80),
        # 旧版日志：没有 token_usage_record
        row("13.000", "response_item", type="reasoning"),
        count("15.000", 90),
    ]
    f.write_bytes(encode(rows))
    items = list(a.Codex().scan(f, {}))
    assert [e["output_tokens"] for e in items] == [500, 120, 80, 90]
    assert [e["duration_ms"] for e in items] == [5000, 4000, None, None]


def test_claude_duration_uses_request_record_and_last_block(client, tmp_path):  # noqa: F811
    def msg(t, mid, out, ref=None):
        x = {
            "type": "assistant",
            "timestamp": f"2026-07-01T01:00:{t}Z",
            "sessionId": "s",
            "message": {
                "id": mid,
                "model": "claude-demo",
                "usage": {"input_tokens": 5, "output_tokens": out},
            },
        }
        if ref:
            x["requestRef"] = ref
        return x

    f = tmp_path / "s.jsonl"
    rows = [
        {"type": "api-request", "id": "r1", "timestamp": "2026-07-01T01:00:00.000Z"},
        msg("02.000", "m1", 300, "r1"),
        msg("06.000", "m1", 300, "r1"),
        {"type": "api-request", "id": "r2", "timestamp": "2026-07-01T01:00:07.000Z"},
        msg("08.500", "m2", 40, "r2"),
        msg("09.000", "m3", 40),  # 旧版日志没有 requestRef
        msg("09.500", "m4", 40, "missing"),
    ]
    f.write_bytes(encode(rows))
    c = {}
    items = list(a.Claude().scan(f, c))
    assert [e["duration_ms"] for e in items] == [2000, 6000, 1500, None, None]
    assert list(c["requests"]) == ["r1", "r2"]
    # 同一条消息以最后一块为准；之后旧版采集端不带耗时的重复上报不会清掉它
    ingest(client, items, [])
    legacy = [{k: v for k, v in e.items() if k != "duration_ms"} for e in items[:2]]
    ingest(client, legacy, [])
    rows = client.get("/api/sessions?session_id=s").json()
    got = {r["event_id"]: r["duration_ms"] for r in rows}
    assert got == {"m1": 6000, "m2": 1500, "m3": None, "m4": None}


def test_claude_request_cache_is_bounded():
    c = {}
    path = a.Path("x.jsonl")
    for i in range(20):
        a.Claude().parse(
            {"type": "api-request", "id": f"r{i}", "timestamp": "2026-07-01T00:00:00Z"},
            c,
            path,
        )
    assert list(c["requests"]) == [f"r{i}" for i in range(12, 20)]


def test_deepseek_duration_from_step_start_and_retry():
    dsh = a.DeepSeek()
    path = a.Path("session.v4.jsonl.zstd")
    c = {"session": "s", "model": "deepseek-demo"}

    base = 1_792_056_262_000  # DSH 记录毫秒级 Unix 时间

    def step(kind, t, turn=1, n=1, **data):
        return {
            "type": kind,
            "time": base + t,
            "data": {"turn": turn, "step": n, **data},
        }

    def message(t, turn=1, n=1, out=400):
        return step("assistant/message", t, turn, n, usage={"outputTokens": out})

    out = []
    for x in (
        step("step/start", 1_000),
        message(4_500),
        step("step/start", 10_000, n=2),
        step("llm/retry-started", 13_000, n=2),
        message(15_000, n=2),
        message(16_000, n=3),  # 没有对应的 step/start
        {
            "type": "compaction/start",
            "time": base + 20_000,
            "data": {"compactionId": "k"},
        },
        {
            "type": "compaction/summary",
            "time": base + 26_000,
            "data": {"compactionId": "k", "usage": {"outputTokens": 900}},
        },
    ):
        e = dsh.parse(x, c, path)
        if e:
            out.append(e["duration_ms"])
    assert out == [3500, 2000, None, 6000]


def test_antigravity_duration_from_generation_metadata(tmp_path):
    def varint(n):
        out = bytearray()
        while True:
            b, n = n & 127, n >> 7
            out.append(b | (128 if n else 0))
            if not n:
                return bytes(out)

    def blob(k, v):
        return varint(k * 8 + 2) + varint(len(v)) + v

    def duration(sec, nanos):
        return varint(8) + varint(sec) + varint(16) + varint(nanos)

    p = tmp_path / "conv.db"
    usage = bytes([16, 10, 24, 200, 1, 32, 3, 40, 4])  # 输出 200
    with sqlite3.connect(p) as db:
        db.execute("create table steps(idx,metadata)")
        db.execute("create table gen_metadata(idx,data)")
        for i in range(2):
            db.execute(
                "insert into steps values(?,?)",
                (i, blob(1, b"\x08\x80\xe2\xcf\xaa\x06")),
            )
        timed = blob(11, duration(1, 250_000_000)) + blob(12, duration(3, 750_000_000))
        for i, extra in enumerate((timed, b"")):
            meta = blob(4, usage) + extra + blob(19, b"gemini-demo")
            db.execute(
                "insert into gen_metadata values(?,?)",
                (i, blob(1, meta) + blob(2, bytes([i]))),
            )
    items = list(a.Antigravity().scan(p, {}))
    assert [e["output_tokens"] for e in items] == [200, 200]
    assert [e["duration_ms"] for e in items] == [5000, None]


def test_ingest_sanitizes_durations_without_rejecting_batch(client):  # noqa: F811
    t = (datetime.now(UTC) - timedelta(minutes=5)).isoformat()
    base = {
        "tool": "codex",
        "model": "demo",
        "session_id": "s",
        "timestamp": t,
        "input_tokens": 10,
        "output_tokens": 100,
    }
    bad = [-5, 0, "1200", float("inf"), 10**12, True]
    items = [{**base, "event_id": f"e{i}", "duration_ms": v} for i, v in enumerate(bad)]
    items.append({**base, "event_id": "ok", "duration_ms": 2500.5})
    r = client.post(
        "/api/ingest",
        content=json.dumps({"machine_id": "n", "events": items}),
        headers={"Content-Type": "application/json"},
    )
    assert r.status_code == 200 and r.json()["count"] == len(items)
    rows = client.get("/api/sessions?session_id=s").json()
    got = {r["event_id"]: r["duration_ms"] for r in rows}
    assert got.pop("ok") == 2500.5
    assert set(got.values()) == {None}


def test_old_database_gains_duration_column_without_losing_rows(tmp_path, monkeypatch):
    db_path = tmp_path / "old.db"
    with sqlite3.connect(db_path) as db:
        db.execute(
            "create table usage_events(id TEXT PRIMARY KEY, tool TEXT, machine_id TEXT, session_id TEXT, "
            "event_id TEXT, project_name TEXT, model TEXT, timestamp TEXT, input_tokens INTEGER, "
            "output_tokens INTEGER, cache_read_tokens INTEGER, cache_write_tokens INTEGER, "
            "pricing_tier TEXT, cost_usd REAL)"
        )
        db.execute(
            "insert into usage_events values('u1','codex','n','s','e1','p','demo',?,1,50,0,0,'standard',0.5)",
            (datetime.now(UTC).isoformat(),),
        )
    monkeypatch.setenv("SYNC_PRICES", "0")
    monkeypatch.setattr(hub, "DB", db_path)
    monkeypatch.setattr(hub, "KEY", "")
    with TestClient(hub.app) as c:
        rows = c.get("/api/sessions?session_id=s").json()
        assert len(rows) == 1 and rows[0]["duration_ms"] is None
        assert rows[0]["cost_usd"] == 0.5 and rows[0]["output_tokens"] == 50
        assert c.get("/api/summary").json()["speed"]["models"] == []
    with TestClient(hub.app):  # 第二次启动不会重复加列
        pass


def test_backfill_fills_only_missing_durations(client, tmp_path, monkeypatch):  # noqa: F811
    t = (datetime.now(UTC) - timedelta(minutes=5)).isoformat()

    def item(key, tool="codex", dur=None, session="s"):
        return {
            "tool": tool,
            "model": "demo",
            "session_id": session,
            "event_id": key,
            "timestamp": t,
            "input_tokens": 1,
            "output_tokens": 100,
            "duration_ms": dur,
        }

    ingest(client, [item("a"), item("b", dur=900), item("m", "claude_code")], [])
    fixes = [
        {"tool": "codex", "session_id": "s", "event_id": "a", "duration_ms": 2000},
        {"tool": "codex", "session_id": "s", "event_id": "b", "duration_ms": 1},
        {"tool": "codex", "session_id": "s", "event_id": "zz", "duration_ms": 5},
        # Claude 分叉日志：按消息 ID 找到最早入库的那一轮
        {
            "tool": "claude_code",
            "session_id": "fork",
            "event_id": "m",
            "duration_ms": 4,
        },
        {"tool": "codex", "session_id": "s", "event_id": "a", "duration_ms": -1},
    ]
    r = client.post("/api/ingest", json={"machine_id": "n", "durations": fixes})
    assert r.status_code == 200 and r.json()["durations"] == 2
    rows = client.get("/api/sessions?session_id=s").json()
    got = {r["event_id"]: r["duration_ms"] for r in rows}
    assert got == {"a": 2000, "b": 900, "m": 4}
    with hub.connect() as db:
        assert db.execute("select count(*) from usage_events").fetchone()[0] == 3

    # 采集端命令：从头读取日志，只发送耗时，不碰断点
    f = tmp_path / "projects" / "p" / "s.jsonl"
    f.parent.mkdir(parents=True)
    f.write_bytes(
        encode(
            [
                {"type": "api-request", "id": "r", "timestamp": "2026-07-01T00:00:00Z"},
                {
                    "type": "assistant",
                    "timestamp": "2026-07-01T00:00:03Z",
                    "sessionId": "s",
                    "requestRef": "r",
                    "message": {
                        "id": "m9",
                        "model": "x",
                        "usage": {"input_tokens": 1, "output_tokens": 60},
                    },
                },
            ]
        )
    )
    sent = []
    monkeypatch.setattr(collector, "ADAPTERS", [a.Claude()])
    monkeypatch.setenv("CLAUDE_CONFIG_DIR", str(tmp_path))
    monkeypatch.setattr(
        collector, "send", lambda body: sent.append(json.loads(body)) or {}
    )
    monkeypatch.setattr(collector, "STATE", tmp_path / "state.json")
    collector.backfill_durations()
    assert sent and sent[0]["durations"] == [
        {
            "tool": "claude_code",
            "session_id": "s",
            "event_id": "m9",
            "duration_ms": 3000,
        }
    ]
    assert "events" not in sent[0] and not (tmp_path / "state.json").exists()


# ---------- 速率口径 ----------


@pytest.mark.parametrize(
    "out,ms,rate",
    [
        (100, 1000, 100.0),
        (19, 100, None),  # 输出过短
        (20, 1000, 20.0),
        (100, 0, None),
        (100, None, None),
        (10_000, 1000, None),  # 超过 2000 tok/s
        (20, 60_000, None),  # 低于 0.5 tok/s
        (30, 60_000, 0.5),
    ],
)
def test_speed_sample_filters_noise(out, ms, rate):
    assert hub.speed_sample(out, ms) == rate


def test_speed_weighted_mean_and_median_per_model(client):  # noqa: F811
    t = (datetime.now(UTC) - timedelta(minutes=5)).isoformat()

    def item(key, out, ms, model="demo", tool="codex"):
        return {
            "tool": tool,
            "model": model,
            "session_id": "s-" + model,
            "event_id": key,
            "timestamp": t,
            "input_tokens": 1,
            "output_tokens": out,
            "duration_ms": ms,
        }

    ingest(
        client,
        [
            item("1", 100, 1000),  # 100 tok/s
            item("2", 100, 2000),  # 50 tok/s
            item("3", 1000, 5000),  # 200 tok/s
            item("4", 5, 10),  # 输出过短：剔除
            item("5", 100, None),  # 无耗时：剔除
            item("6", 50_000, 1000),  # 50000 tok/s：剔除
            item("7", 300, 1000, "fast", "claude_code"),
        ],
        [],
    )
    speed = client.get("/api/summary").json()["speed"]
    assert speed["min_output_tokens"] == 20 and speed["rate_range"] == [0.5, 2000]
    fast, demo = speed["models"]
    assert (fast["model"], fast["tool"], fast["rate"]) == ("fast", "claude_code", 300)
    assert demo["tool"] == "codex" and demo["samples"] == 3
    # 加权平均 = Σ输出 ÷ Σ耗时 = 1200 / 8 s；中位数取单轮速率
    assert demo["rate"] == pytest.approx(150)
    assert demo["median"] == pytest.approx(100)
    assert demo["output_tokens"] == 1200 and demo["seconds"] == pytest.approx(8)
    # 各家详情只含本工具的模型；筛选节点同样生效
    detail = client.get("/api/tools/codex/detail").json()["speed"]["models"]
    assert [m["model"] for m in detail] == ["demo"]
    other = client.get("/api/tools/codex/detail?machine_id=nobody").json()
    assert other["speed"]["models"] == []
    text = json.dumps(speed)
    assert "NaN" not in text and "Infinity" not in text
