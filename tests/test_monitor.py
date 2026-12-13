import hashlib
import json
import sqlite3
from datetime import UTC, datetime, timedelta
from zoneinfo import ZoneInfo

import pytest
import zstandard
from fastapi.testclient import TestClient

import adapters as a
import collector
import hub
import pricing

ADMIN_KEY = "test-admin-key"  # 测试用假密钥：Bearer API_KEY 视为管理员
ADMIN_AUTH = {"Authorization": "Bearer " + ADMIN_KEY}


@pytest.fixture
def client(tmp_path, monkeypatch):
    monkeypatch.setenv("SYNC_PRICES", "0")
    monkeypatch.setattr(hub, "DB", tmp_path / "test.db")
    monkeypatch.setattr(hub, "KEY", ADMIN_KEY)
    monkeypatch.setattr(hub, "TZ", ZoneInfo("America/New_York"))
    with TestClient(hub.app, headers=ADMIN_AUTH) as c:
        yield c


def send(client, items, quotas=(), machine="linux"):
    r = client.post(
        "/api/ingest", json={"events": items, "quotas": quotas, "machine_id": machine}
    )
    assert r.status_code == 200, r.text


def event(key, t, model="demo"):
    return {
        "tool": "codex",
        "model": model,
        "session_id": "s",
        "timestamp": a.iso(t),
        "input_tokens": 1000000,
        "output_tokens": 0,
        "event_id": str(key),
    }


def price(client, value=1):
    r = client.post(
        "/api/pricing",
        json={
            "model_pattern": "demo",
            "input_per_1m": value,
            "output_per_1m": 2,
            "cache_read_per_1m": 0.1,
            "cache_write_per_1m": 1,
        },
    )
    assert r.status_code == 200


def encode(rows):
    return b"".join((json.dumps(x) + "\n").encode() for x in rows)


def test_claude_stream(client, tmp_path):
    f = tmp_path / "agent.jsonl"
    x = {
        "type": "assistant",
        "timestamp": "2026-07-01T01:00:00Z",
        "sessionId": "s",
        "cwd": r"C:\work\demo",
    }
    rows = [
        dict(
            x,
            message={
                "id": "same",
                "model": "opus",
                "usage": {
                    "input_tokens": 5,
                    "output_tokens": n,
                    "cache_read_input_tokens": 10,
                    "cache_creation_input_tokens": 4,
                },
            },
        )
        for n in (1, 7, None)
    ]
    f.write_bytes(encode(rows))
    parsed = list(a.Claude().scan(f, {}))
    assert len(parsed) == 2
    send(client, parsed)
    data = client.get("/api/sessions").json()
    assert (
        len(data) == 1 and data[0]["tokens"] == 26 and data[0]["project_name"] == "demo"
    )
    assert data[0]["hit_rate"] == pytest.approx(10 / 19)
    assert list(client.get("/api/summary").json()["monthly"]) == ["2026-06"]


def test_codex_delta_expired(client, tmp_path):
    f = tmp_path / "rollout-test.jsonl"
    rows = [
        {"type": "session_meta", "payload": {"id": "s"}},
        {"type": "turn_context", "payload": {"model": "demo"}},
    ]
    for i in [1, 1, 2]:
        total = {
            "input_tokens": 10 * i,
            "cached_input_tokens": 3 * i,
            "output_tokens": i,
            "total_tokens": 11 * i,
        }
        w = {"used_percent": 55, "resets_at": 1700000000}
        rows.append(
            {
                "type": "event_msg",
                "timestamp": "2023-11-01T00:00:00Z",
                "payload": {
                    "type": "token_count",
                    "info": {"total_token_usage": total},
                    "rate_limits": {"primary": w, "secondary": w},
                },
            }
        )
    f.write_bytes(encode(rows))
    c = {}
    items = list(a.Codex().scan(f, c))
    assert [i["input_tokens"] for i in items] == [7, 7]
    assert c["quota"]["window_5h_used_pct"] == 55
    send(client, items, [c["quota"]])
    q = client.get("/api/summary").json()["quotas"]["codex"]
    assert q["5h"]["used_percent"] == q["7d"]["used_percent"] == 0


@pytest.mark.parametrize(
    "stamp,expected",
    [
        ("2025-03-03T00:59:59Z", False),
        ("2025-03-03T01:00:00Z", True),
        ("2025-03-03T03:59:59Z", True),
        ("2025-03-03T04:00:00Z", False),
        ("2025-03-03T06:00:00Z", True),
        ("2025-03-03T09:59:59Z", True),
        ("2025-03-03T10:00:00Z", False),
        ("2025-03-02T02:00:00Z", False),
        ("2025-10-01T02:00:00Z", False),
        ("2025-09-28T02:00:00Z", False),
    ],
)
def test_peak(stamp, expected):
    assert pricing.tier(stamp) == ("peak" if expected else "off_peak")


def test_zstd_frames(client, tmp_path):
    f = tmp_path / "session.jsonl.zstd"
    c = {}
    z = zstandard.ZstdCompressor()
    r = {
        "type": "assistant/message",
        "seq": 3,
        "time": 1740963600000,
        "data": {
            "usage": {
                "inputTokens": 1000000,
                "outputTokens": 0,
                "cacheReadTokens": 1000000,
                "cacheWriteTokens": 0,
            }
        },
    }
    f.write_bytes(
        z.compress(
            encode(
                [
                    {"type": "session", "id": "s"},
                    {"type": "request/context", "data": {"model": "deepseek-flash"}},
                    r,
                ]
            )
        )
    )
    adapter = a.DeepSeek()
    items = list(adapter.scan(f, c))
    with f.open("ab") as fp:
        fp.write(
            z.compress(
                encode(
                    [
                        {
                            "seq": 4,
                            "timestamp": "2025-03-04T00:00:00Z",
                            "usage": {
                                "uncachedInputTokens": 1000000,
                                "outputTokens": 0,
                            },
                        }
                    ]
                )
            )
        )
    items += list(adapter.scan(f, c))
    assert len(items) == 2
    send(client, items)
    data = client.get("/api/sessions?session_id=s").json()
    assert [e["pricing_tier"] for e in data] == ["off_peak", "peak"]
    assert data[1]["cost_usd"] == pytest.approx(0.306)


def test_agy_multimodel_sqlite(client, tmp_path):
    # Real field numbers, fake metadata. Two packed step references per generation.
    def blob(k, v):
        return bytes([k * 8 + 2, len(v)]) + v

    p = tmp_path / "example.db"
    with sqlite3.connect(p) as db:
        db.execute("create table steps(idx,metadata)")
        db.execute("create table gen_metadata(idx,data)")
        for i, model in enumerate([b"gemini-4-neon", b"claude-opus"]):
            db.execute(
                "insert into steps values(?,?)",
                (i, blob(1, b"\x08\x80\xe2\xcf\xaa\x06")),
            )
            usage = bytes([16, 10, 24, 2, 32, 3, 40, 4])
            db.execute(
                "insert into gen_metadata values(?,?)",
                (
                    i,
                    blob(1, blob(4, usage) + b"\x9a\x01" + bytes([len(model)]) + model)
                    + blob(2, bytes([i, 12])),
                ),
            )
    items = list(a.Antigravity().scan(p, {}))
    assert [e["model"] for e in items] == ["gemini-4-neon", "claude-opus"]
    send(client, items)
    s = client.get("/api/summary").json()
    assert s["total"]["tokens"] == 38 and "antigravity" not in s["quotas"]


def test_idempotent_cross_machine(client):
    e = event(1, datetime.now(UTC))
    send(client, [e, e])
    send(client, [e], machine="win")
    rows = client.get("/api/sessions?session_id=s").json()
    assert len(rows) == 1 and rows[0]["id"] == hashlib.sha256(b"codex:s:1").hexdigest()
    assert len(client.get("/api/summary").json()["nodes"]) == 2
    with hub.connect() as db:
        assert db.execute("pragma journal_mode").fetchone()[0] == "wal"


@pytest.mark.parametrize("percent", [4.99, 5, 25])
def test_windows(client, percent):
    price(client)
    now = datetime.now(UTC)
    end = now + timedelta(minutes=1)
    q = a.snapshot("codex", now, *[{"used_percent": percent, "resets_at": end}] * 2)
    send(
        client,
        [event(i, end - timedelta(hours=i)) for i in [0, 5, 168, 169]],
        [q],
        machine="win",
    )
    send(
        client,
        [event(1, end - timedelta(hours=1))],
        [dict(q, recorded_at=a.iso(now - timedelta(seconds=2)), window_5h_used_pct=72)],
    )
    w = client.get("/api/summary?machine_id=linux").json()["quotas"]["codex"]
    assert w["machine_id"] == "win"
    for k, cost in [("5h", 3), ("7d", 4)]:
        assert w[k]["cost_usd"] == cost
        assert w[k]["estimated"] == (cost * 100 / percent if percent >= 5 else None)


def test_reprice_and_auth(client, monkeypatch):
    send(client, [event(1, datetime.now(UTC), "alias")])
    price(client)
    assert client.post(
        "/api/pricing", json={"model_pattern": "alias", "alias": "demo"}
    ).is_success
    price(client, 3)
    assert client.get("/api/summary").json()["total"]["cost_usd"] == 3
    assert (
        client.post(
            "/api/pricing", json={"model_pattern": "demo", "alias": "alias"}
        ).status_code
        == 422
    )
    assert client.post("/api/refresh", json={}).is_success
    assert client.post("/api/refresh", json={}).status_code == 429
    monkeypatch.setattr(hub, "KEY", "test")
    assert client.get("/api/summary").status_code == 401
    assert client.get(
        "/api/summary", headers={"Authorization": "Bearer test"}
    ).is_success


def test_scan_resume(monkeypatch, tmp_path):
    state = tmp_path / "state.json"
    monkeypatch.setattr(collector, "STATE", state)
    monkeypatch.setattr(collector, "ADAPTERS", [a.Claude()])
    monkeypatch.setenv("CLAUDE_CONFIG_DIR", str(tmp_path))
    monkeypatch.setenv("REMOTE_QUOTA", "0")
    p = tmp_path / "projects" / "subagents" / "agent.jsonl"
    p.parent.mkdir(parents=True)
    x = {
        "type": "assistant",
        "timestamp": "2025-10-01T00:00:00Z",
        "message": {"id": "a", "usage": {"input_tokens": 1, "output_tokens": 1}},
    }
    p.write_bytes(encode([x]) + b"{")
    events = []

    def post(items, q, n):
        if items and not events:
            events.append("fail")
            raise collector.SyncError()
        events.extend(items)
        return {"refresh": 0}

    monkeypatch.setattr(collector, "post", post)
    with pytest.raises(collector.SyncError):
        collector.scan()
    assert not state.exists()
    collector.scan()
    collector.scan()
    with p.open("ab") as f:
        f.write(encode([dict(x, message=dict(x["message"], id="b"))])[1:])
    collector.scan()
    assert [i["event_id"] for i in events[1:]] == ["a", "b"]


def test_claude_fork_duplicate(client):
    e = dict(event(1, datetime.now(UTC)), tool="claude_code")
    send(client, [e, dict(e, session_id="fork", output_tokens=12)])
    t = client.get("/api/summary").json()["total"]
    assert t["events"] == 1 and t["output_tokens"] == 12


def test_quota_cooldown(monkeypatch, tmp_path):
    monkeypatch.setattr(collector, "STATE", tmp_path / "state.json")
    monkeypatch.setenv("CLAUDE_CONFIG_DIR", str(tmp_path))
    monkeypatch.setenv("REMOTE_QUOTA", "1")
    (tmp_path / ".credentials.json").write_text(
        json.dumps({"claudeAiOauth": {"accessToken": "fake"}})
    )
    import urllib.error

    calls = []

    def limited(*args, **kwargs):
        calls.append(1)
        raise urllib.error.HTTPError("", 429, "limited", {"Retry-After": "1200"}, None)

    monkeypatch.setattr(collector.HTTP, "open", limited)
    monkeypatch.setattr(
        collector.subprocess, "check_output", lambda *args, **kwargs: b"{}"
    )
    clock = [10000]
    monkeypatch.setattr(collector.time, "time", lambda: clock[0])
    state = {}
    collector.remote(state, 0)
    for delta in [30, 320, 700, 1199]:
        clock[0] = 10000 + delta
        collector.remote(state, 10001)
    assert len(calls) == 1
    clock[0] = 11200
    collector.remote(state, 10001)
    assert len(calls) == 2


def test_litellm_cache_and_override(client, monkeypatch):
    import io

    raw = {
        "demo": {
            "input_cost_per_token": 3e-6,
            "output_cost_per_token": 5e-6,
            "cache_read_input_token_cost": 2e-7,
            "cache_creation_input_token_cost": 4e-6,
        }
    }
    monkeypatch.setattr(
        pricing.urllib.request,
        "urlopen",
        lambda *args, **kwargs: io.BytesIO(json.dumps(raw).encode()),
    )
    hub.sync_prices()
    assert (
        client.get("/api/pricing").json()["prices"]["demo"]["cache_write_per_1m"] == 4
    )
    send(client, [event(1, datetime.now(UTC))])
    assert client.get("/api/summary").json()["total"]["cost_usd"] == 3
    price(client, 7)
    hub.sync_prices()
    assert client.get("/api/summary").json()["total"]["cost_usd"] == 7


def test_agy_real_groups(client, tmp_path, monkeypatch):
    now = datetime.now(UTC)
    reset = a.iso(now + timedelta(hours=1))
    payload = {
        "command": {
            "data": {
                "groups": [
                    {
                        "name": "Claude and GPT models",
                        "buckets": [
                            {"window": "5h", "remaining_fraction": 1},
                            {"window": "weekly", "remaining_fraction": 1},
                        ],
                    },
                    {
                        "name": "Gemini Models",
                        "buckets": [
                            {
                                "window": "5h",
                                "remaining_fraction": 0.75,
                                "reset_time": reset,
                            },
                            {
                                "window": "weekly",
                                "remaining_fraction": 0.125,
                                "reset_time": reset,
                            },
                        ],
                    },
                ]
            }
        }
    }
    monkeypatch.setattr(collector, "STATE", tmp_path / "state.json")
    monkeypatch.setenv("REMOTE_QUOTA", "1")
    monkeypatch.setattr(
        collector.subprocess,
        "check_output",
        lambda *args, **kw: json.dumps(payload).encode(),
    )
    snapshots = collector.remote({"claude_code": now.timestamp()}, 0)
    assert len(snapshots) == 2
    send(
        client,
        [
            dict(event(i, now, m), tool="antigravity")
            for i, m in enumerate(["gemini-4-neon", "claude-opus"])
        ],
        snapshots,
    )
    q = client.get("/api/summary").json()["quotas"]["antigravity"]
    gemini, other = q["groups"]
    assert gemini["5h"]["used_percent"] == 25 and gemini["7d"]["used_percent"] == 87.5
    assert gemini["5h"]["unpriced"] == 1
    assert other["7d"]["used_percent"] == 0 and other["5h"]["resets_at"] is None
    assert other["5h"]["cost_usd"] is None and not other["5h"]["expired"]
    assert q["5h"] == gemini["5h"]


def test_agy_empty_and_expired(client):
    now = datetime.now(UTC)
    group = {
        "name": "Gemini Models",
        "buckets": [
            {
                "window": "5h",
                "remaining_fraction": 0,
                "reset_time": a.iso(now - timedelta(minutes=1)),
            },
            {"window": "weekly", "remaining_fraction": 1.1},
        ],
    }
    assert a.agy_snapshots({}, now) == []
    q = a.agy_snapshots({"command": {"data": {"groups": [group]}}}, now)
    assert q[0]["window_5h_used_pct"] == 100 and "window_7d_used_pct" not in q[0]
    send(client, [], q)
    w = client.get("/api/summary").json()["quotas"]["antigravity"]["5h"]
    assert w["expired"] and w["used_percent"] == 0


def test_post_caps_body_and_combined_rows(monkeypatch):
    import io

    sizes = []

    def capture(req, timeout):
        body = json.loads(req.data)
        sizes.append((len(body["events"]), len(body["quotas"]), len(req.data)))
        assert timeout == 45
        return io.BytesIO(b'{"refresh":0}')

    monkeypatch.setattr(collector.HUB_HTTP, "open", capture)
    collector.post(
        [{"name": "中" * 1000}] * 499, [{"snapshot": i} for i in range(1101)], 499
    )
    assert all(e + q <= 500 and n <= 512 * 1024 for e, q, n in sizes)
    assert sum(e for e, q, n in sizes) == 499 and sum(q for e, q, n in sizes) == 1101


def test_node_states(client, monkeypatch):
    monkeypatch.setattr(hub, "EXPECTED_NODES", ["pc", "new"])
    monkeypatch.setattr(hub, "NODE_ALIASES", {"pc": "win-pc"})
    now = datetime.now(UTC)
    send(client, [event(1, now)], machine="pc")
    with hub.connect() as db:
        for age, state in [
            (179, "online"),
            (180, "delayed"),
            (900, "delayed"),
            (901, "offline"),
        ]:
            db.execute(
                "update agent_heartbeats set last_seen_at=?",
                (a.iso(now - timedelta(seconds=age)),),
            )
            pc, new = hub.node_list(db, 1, now)
            assert pc["status"] == state and pc["display_name"] == "win-pc"
            assert pc["event_count"] == pc["last_sync_count"] == 1
            assert new["status"] == "offline" and new["last_seen_at"] is None
    response = client.post(
        "/api/ingest", json={"machine_id": "pc", "os": "Windows", "sync_seconds": 30}
    )
    assert response.is_success
    pc = client.get("/api/nodes").json()["nodes"][0]
    assert pc["normal_seconds"] == 90 and pc["os"] == "Windows"
    assert (
        client.get("/api/summary?tool=antigravity").json()["nodes"][0]["event_count"]
        == 1
    )
    monkeypatch.setattr(hub, "KEY", "test")
    assert client.get("/api/nodes").status_code == 401


def test_auto_review_filtered_at_parser_and_ingest(client, tmp_path):
    path = tmp_path / "rollout-mixed.jsonl"
    rows = [{"type": "session_meta", "payload": {"id": "s"}}]
    for i, model in enumerate(["demo", "CoDeX-Auto-Review", "demo"], 1):
        rows.append({"type": "turn_context", "payload": {"model": model}})
        rows.append(
            {
                "type": "event_msg",
                "timestamp": f"2026-12-10T12:00:0{i}Z",
                "payload": {
                    "type": "token_count",
                    "info": {
                        "total_token_usage": {
                            "input_tokens": 10 * i,
                            "output_tokens": 2 * i,
                            "total_tokens": 12 * i,
                        }
                    },
                },
            }
        )
    path.write_bytes(encode(rows))
    parsed = list(a.Codex().scan(path, {}))
    assert [(e["model"], e["input_tokens"], e["output_tokens"]) for e in parsed] == [
        ("demo", 10, 2)
    ] * 2
    legacy = [
        event(100, datetime.now(UTC), "CODEX-AUTO-REVIEW"),
        event(101, datetime.now(UTC), "codex-auto-review"),
    ]
    for items, expected in [(legacy, 0), (legacy + parsed, 2)]:
        response = client.post(
            "/api/ingest",
            json={
                "machine_id": "win-pc",
                "events": items,
                "last_sync_count": len(items),
            },
        )
        assert response.status_code == 200 and response.json()["count"] == expected
        assert (
            client.get("/api/nodes").json()["nodes"][0]["last_sync_count"] == expected
        )
    with hub.connect() as db:
        assert [r[0] for r in db.execute("select model from usage_events")] == [
            "demo",
            "demo",
        ]


def test_detail_calendar_and_per_tool_settings(client):
    price(client)
    # Monday, June 1st in New York. All events have $1 API value.
    now = datetime.fromisoformat("2026-06-01T12:00:00Z")
    boundary = [
        "2026-05-15T03:59:59Z",
        "2026-05-15T04:00:00Z",
        "2026-06-01T03:59:59Z",
        "2026-06-01T04:00:00Z",
    ]
    send(client, [event(i, t) for i, t in enumerate(boundary)])
    send(client, [dict(event("extra", now), tool="claude_code")])
    endpoint = "/api/tools/codex/subscription"
    assert client.get(endpoint).json()["day"] == 1
    for day in (0, 32, 1.5, True):
        assert client.post(endpoint, json={"day": day}).status_code == 422
    assert client.post(endpoint, json={"day": 15}).is_success
    assert client.get(endpoint).json()["day"] == 15
    assert client.get("/api/tools/claude_code/subscription").json()["day"] == 1
    with hub.connect() as db:
        assert hub.billing_day(db, 1, "codex") == 15
        d = hub.tool_usage(db, 1, "codex", "", now)
    assert d["today"]["events"] == d["week"]["events"] == d["month"]["events"] == 1
    assert d["weekly"]["2026-05-25"]["events"] == 1
    assert d["total"]["cost_usd"] == 4
    assert d["subscription"]["total"]["cost_usd"] == 3
    assert (d["subscription"]["start"], d["subscription"]["end"]) == (
        "2026-05-15",
        "2026-06-14",
    )
    assert d["week_end"] == "2026-06-07"
    assert client.get("/api/tools/claude_code/detail").json()["total"]["events"] == 1
    assert client.get("/api/tools/unknown/detail").status_code == 422


@pytest.mark.parametrize(
    "instant,day,start,end",
    [
        ("2026-03-08T04:59:59Z", 8, "2026-02-08T05:00:00Z", "2026-03-08T05:00:00Z"),
        ("2026-03-08T05:00:00Z", 8, "2026-03-08T05:00:00Z", "2026-04-08T04:00:00Z"),
        ("2026-02-28T05:00:00Z", 31, "2026-02-28T05:00:00Z", "2026-03-31T04:00:00Z"),
        ("2024-02-29T06:00:00Z", 31, "2024-02-29T05:00:00Z", "2024-03-31T04:00:00Z"),
        ("2026-01-01T05:00:00Z", 31, "2025-12-31T05:00:00Z", "2026-01-31T05:00:00Z"),
    ],
)
def test_subscription_end_of_month_and_dst(client, instant, day, start, end):
    left, right = hub.subscription_bounds(datetime.fromisoformat(instant), day)
    assert a.iso(left) == a.iso(start) and a.iso(right) == a.iso(end)


def test_detail_window_duplicates_and_partial_coverage(client):
    price(client)
    now = datetime.fromisoformat("2026-06-01T12:00:00Z")

    def stamp(h):
        return now + timedelta(hours=h)

    def quota(at, end, percent):
        return a.snapshot(
            "codex",
            stamp(at),
            {"used_percent": percent, "resets_at": stamp(end)},
            {"used_percent": 50, "resets_at": stamp(1)},
        )

    send(
        client,
        [event(h, stamp(h)) for h in (-9, -8, -5, -4, -2)],
        [quota(-5, -4, 50), quota(-2, 1, 10)],
    )
    send(client, [event(-1, stamp(-1))], [quota(-1, 1.0001, 25)], machine="win")
    with hub.connect() as db:
        d = hub.tool_usage(db, 1, "codex", "win", now)
    assert d["total"]["events"] == 1 and d["subscription"]["total"]["events"] == 5
    g = d["subscription"]["groups"][0]
    five, week = g["5h"], g["7d"]
    assert five["count"] == 2 and five["cost_usd"] == 5 and five["average"] == 2.5
    assert five["records"][0]["used_percent"] == 25
    assert five["records"][1]["clipped"]
    assert week["count"] == 1 and week["cost_usd"] == 5
    assert d["quotas"]["codex"]["5h"]["cost_usd"] == 2
    assert d["quotas"]["codex"]["5h"]["estimated"] == 8


def test_adjacent_quota_windows_share_boundary_once(client):
    price(client)
    now = datetime.fromisoformat("2026-06-02T18:00:00Z")
    boundary = now - timedelta(hours=4)
    snapshots = [
        a.snapshot(
            "codex",
            end - timedelta(hours=4),
            {"used_percent": 50, "resets_at": end},
            None,
        )
        for end in (boundary, boundary + timedelta(hours=5))
    ]
    send(
        client,
        [event(1, boundary - timedelta(seconds=1)), event(2, boundary)],
        snapshots,
    )
    with hub.connect() as db:
        sub = hub.subscription_usage(db, 1, "codex", now)
    five = sub["groups"][0]["5h"]
    assert [r["events"] for r in five["records"]] == [1, 1]
    assert five["estimated_count"] == 2 and five["estimated_total"] == 4


def test_detail_agy_groups_and_dsh_tiers(client):
    price(client)
    for m in ["gemini-example", "claude-example"]:
        assert client.post(
            "/api/pricing", json={"model_pattern": m, "alias": "demo"}
        ).is_success
    now = datetime.fromisoformat("2026-06-08T08:00:00Z")
    slot = {"used_percent": 20, "resets_at": now + timedelta(hours=1)}
    qs = [
        dict(a.snapshot("antigravity", now, slot, slot), quota_group=g)
        for g in ["Gemini Models", "Claude and GPT models"]
    ]
    send(
        client,
        [
            dict(event(i, now, m), tool="antigravity")
            for i, m in enumerate(
                ["gemini-example", "gemini-example", "claude-example"]
            )
        ],
        qs,
    )
    send(
        client,
        [
            dict(event(i, t, m), tool="deepseek_harness")
            for i, (t, m) in enumerate(
                [
                    (now, "deepseek-flash"),
                    (now - timedelta(days=1), "deepseek-flash"),
                    (now, "demo"),
                ]
            )
        ],
    )
    with hub.connect() as db:
        agy = hub.tool_usage(db, 1, "antigravity", "", now)
        dsh = hub.tool_usage(db, 1, "deepseek_harness", "", now)
    assert [g["5h"]["cost_usd"] for g in agy["subscription"]["groups"]] == [2, 1]
    assert [g["7d"]["estimated_total"] for g in agy["subscription"]["groups"]] == [
        10,
        5,
    ]
    assert dsh["week"]["events"] == 2 and dsh["month"]["events"] == 3
    assert not dsh["quotas"] and not dsh["subscription"]["groups"]
    assert dsh["subscription"]["total"]["saved"] == pytest.approx(0.15)
    assert {k: x["events"] for k, x in dsh["subscription"]["tiers"].items()} == {
        "standard": 1,
        "peak": 1,
        "off_peak": 1,
    }
