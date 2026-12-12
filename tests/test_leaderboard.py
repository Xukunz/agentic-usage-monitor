"""联机排行榜：脱敏载荷、房间密钥鉴权、多人联机排序、加入模式同步，以及 DeepSeek 非订阅展示。"""

import json
from datetime import UTC, datetime, timedelta

import pytest

import hub
import leaderboard as lb
from tests.test_subscription_history import client, ingest  # noqa: F401

HUB_KEY = "hub-key-for-tests-0123456789"  # 测试用假密钥
SYNC = lb.SYNC_PATH
# 本机数据里会出现、但绝不允许进入联机载荷的内容
PRIVATE = ("secret-project", "sess-7f3a", "node-a", "/srv/", "demo")


@pytest.fixture(autouse=True)
def fresh_limiter(monkeypatch):
    monkeypatch.setattr(hub, "_lb_hits", {})


def at():
    return datetime.now(UTC) - timedelta(minutes=2)


def month_now():
    return lb.month_of(at().astimezone(hub.TZ).date())


def ev(tool, key, tokens, project="secret-project"):
    """model 为 demo：每 1M 输入 Token 计 $1。"""
    return {
        "tool": tool,
        "model": "demo",
        "session_id": "sess-7f3a",
        "event_id": key,
        "project_name": project,
        "timestamp": at().isoformat(),
        "input_tokens": tokens,
        "output_tokens": 0,
    }


def peer(pid, name, month, by_tool, roi=None, fee=None):
    by_tool = {t: {"cost_usd": c, "tokens": int(k)} for t, (c, k) in by_tool.items()}
    return {
        "peer_id": pid,
        "display_name": name,
        "month": month,
        "total_cost_usd": sum(v["cost_usd"] for v in by_tool.values()),
        "total_tokens": sum(v["tokens"] for v in by_tool.values()),
        "by_tool": by_tool,
        "monthly_fee_usd": fee,
        "roi": roi,
        "updated_at": datetime.now(UTC).isoformat(),
    }


def host(c, headers=None, **extra):
    r = c.post(
        "/api/leaderboard/config",
        json={"enabled": True, "mode": "host", "display_name": "房主", **extra},
        headers=headers or {},
    )
    assert r.status_code == 200, r.text
    cfg = r.json()["config"]
    assert cfg["room_token"]
    return cfg


def sync(c, token, body, via="bearer"):
    headers = (
        {"Authorization": "Bearer " + token}
        if via == "bearer"
        else {"X-Room-Token": token}
    )
    return c.post(SYNC, json=body, headers=headers)


def names(board, key="entries"):
    return [e["display_name"] for e in board[key]]


# ---------- 脱敏载荷 ----------


def test_self_summary_payload_is_sanitized(client):  # noqa: F811
    ingest(
        client,
        [
            ev("codex", "c1", 3_000_000),
            ev("deepseek_harness", "d1", 1_000_000, "/srv/work/secret-project"),
        ],
        [],
    )
    month = month_now()
    with hub.connect() as db:
        cfg = hub.lb_config(db)
        [entry] = hub.lb_self(db, cfg, [month], datetime.now(UTC))
    payload = lb.public(entry)
    assert set(payload) == set(lb.PUBLIC_FIELDS)
    assert set(payload["by_tool"]) == {"codex", "deepseek_harness"}
    assert all(set(v) == {"cost_usd", "tokens"} for v in payload["by_tool"].values())
    text = json.dumps(payload, ensure_ascii=False)
    for bit in PRIVATE:
        assert bit not in text, bit
    assert payload["total_cost_usd"] == pytest.approx(4)
    assert payload["total_tokens"] == 4_000_000
    # 回本倍数只算包月工具：Codex Plus $20 档的 $3；DeepSeek 按量计费不计入
    assert payload["monthly_fee_usd"] == 20
    assert payload["roi"] == pytest.approx(3 / 20)
    # 关闭「公开月费与回本倍数」后两项都为空
    r = client.post("/api/leaderboard/config", json={"share_roi": False})
    me = next(e for e in r.json()["entries"] if e["is_self"])
    assert me["monthly_fee_usd"] is None and me["roi"] is None


def test_room_rejects_payloads_with_extra_fields(client):  # noqa: F811
    token = host(client)["room_token"]
    ok = peer("friend-0001", "Alice", month_now(), {"codex": (5, 5e6)})
    assert sync(client, token, ok).status_code == 200
    for bad in (
        {**ok, "project_name": "secret-project"},
        {**ok, "machine_id": "node-a"},
        {**ok, "sessions": [{"session_id": "sess-7f3a"}]},
        {**ok, "by_tool": {"codex": {"cost_usd": 1, "tokens": 1, "session_id": "s"}}},
        {**ok, "by_tool": {"unknown_tool": {"cost_usd": 1, "tokens": 1}}},
        {**ok, "display_name": "a" + chr(0x202E) + "b"},
        {**ok, "month": "2019-01"},
        {**ok, "total_cost_usd": -1},
        {"entries": [ok, {**ok, "peer_id": "friend-0002"}]},
    ):
        assert sync(client, token, bad).status_code == 422, bad
    with hub.connect() as db:
        stored = [
            r[0] for r in db.execute("select by_tool_json from leaderboard_entries")
        ]
    assert all("session" not in s and "secret" not in s for s in stored)


# ---------- 房间密钥鉴权 ----------


def test_room_token_is_separate_from_api_key(client, monkeypatch):  # noqa: F811
    monkeypatch.setattr(hub, "KEY", HUB_KEY)
    auth = {"Authorization": "Bearer " + HUB_KEY}
    body = peer("friend-0001", "Alice", month_now(), {"codex": (5, 5e6)})
    # 房间未开启时不受理
    assert sync(client, "x" * 24, body).status_code == 404
    # 本机读写接口仍需 API_KEY
    assert client.get("/api/leaderboard").status_code == 401
    assert (
        client.post("/api/leaderboard/config", json={"enabled": True}).status_code
        == 401
    )
    cfg = host(client, headers=auth)
    token = cfg["room_token"]
    assert token != HUB_KEY

    assert client.post(SYNC, json=body).status_code == 401  # 缺少密钥
    assert sync(client, "wrong-token-" + "0" * 12, body).status_code == 401
    assert sync(client, HUB_KEY, body).status_code == 401  # API_KEY 不能当房间密钥
    assert sync(client, token, body).status_code == 200
    assert sync(client, token, body, via="header").status_code == 200
    # 房间密钥不能访问其他接口
    room = {"Authorization": "Bearer " + token}
    for path in ("/api/summary", "/api/leaderboard", "/api/tools/codex/detail"):
        assert client.get(path, headers=room).status_code == 401, path
    assert client.post("/api/ingest", json={}, headers=room).status_code == 401
    # 房间密钥不能设成 API_KEY
    r = client.post(
        "/api/leaderboard/config", json={"room_token": HUB_KEY}, headers=auth
    )
    assert r.status_code == 400
    # 冒用房主的成员标识
    assert sync(client, token, {**body, "peer_id": cfg["peer_id"]}).status_code == 409
    # 重置密钥后旧密钥立即失效
    new = client.post(
        "/api/leaderboard/config", json={"regenerate_token": True}, headers=auth
    ).json()["config"]["room_token"]
    assert new != token
    assert sync(client, token, body).status_code == 401
    assert sync(client, new, body).status_code == 200


def test_sync_body_size_and_rate_limits(client, monkeypatch):  # noqa: F811
    token = host(client)["room_token"]
    headers = {"Authorization": "Bearer " + token, "Content-Type": "application/json"}
    big = json.dumps({"pad": "x" * (lb.MAX_BODY + 1)}).encode()
    assert client.post(SYNC, content=big, headers=headers).status_code == 413
    assert client.post(SYNC, content=b"{not json", headers=headers).status_code == 422
    monkeypatch.setattr(hub, "LB_RATE", (3, 60.0))
    monkeypatch.setattr(hub, "_lb_hits", {})
    body = peer("friend-0001", "Alice", month_now(), {"codex": (5, 5e6)})
    codes = [sync(client, token, body).status_code for _ in range(4)]
    assert codes == [200, 200, 200, 429]


# ---------- 多人联机与排序 ----------


def test_room_ranks_members_by_cost_roi_tokens_and_tool(client):  # noqa: F811
    ingest(
        client, [ev("codex", "c1", 30_000_000)], []
    )  # 房主：Codex $30，Plus $20 → 1.5x
    month = month_now()
    token = host(client)["room_token"]
    friends = [
        peer(
            "friend-aaaa1",
            "Alice",
            month,
            {"codex": (20, 2e7), "claude_code": (60, 6e7)},
            roi=1.0,
            fee=80,
        ),
        peer(
            "friend-bbbb2", "Bob", month, {"claude_code": (45, 9e7)}, roi=2.25, fee=20
        ),
        peer("friend-cccc3", "Carol", month, {"deepseek_harness": (10, 5e7)}),
    ]
    for f in friends:
        r = sync(client, token, {"entries": [f]})
        assert r.status_code == 200, r.text
        room = r.json()
        assert room["months"] == [month]
        assert all(set(e) == set(lb.PUBLIC_FIELDS) for e in room["entries"])
    # 一次请求完成「上报 + 拉取」：最后一位成员拿到的是整个房间
    assert sorted(e["display_name"] for e in room["entries"]) == [
        "Alice",
        "Bob",
        "Carol",
        "房主",
    ]

    def board(**q):
        r = client.get("/api/leaderboard", params={"month": month, **q})
        assert r.status_code == 200, r.text
        return r.json()

    b = board()
    assert b["members"] == 4
    assert names(b) == ["Alice", "Bob", "房主", "Carol"]
    assert [e["rank"] for e in b["entries"]] == [1, 2, 3, 4]
    me = next(e for e in b["entries"] if e["is_self"])
    assert me["value"] == pytest.approx(30) and me["gap_to_first"] == pytest.approx(50)
    assert b["entries"][0]["gap_to_self"] == pytest.approx(50)

    b = board(sort="roi")
    assert names(b) == ["Bob", "房主", "Alice"] and names(b, "unranked") == ["Carol"]
    assert b["entries"][1]["value"] == pytest.approx(1.5)

    assert names(board(sort="tokens")) == ["Bob", "Alice", "Carol", "房主"]
    # 单工具筛选：只排当月用过该工具的成员，数值换成该工具的美金
    b = board(tool="claude_code")
    assert names(b) == ["Alice", "Bob"] and b["entries"][0]["value"] == 60
    assert names(board(tool="codex")) == ["房主", "Alice"]
    assert names(board(tool="deepseek_harness")) == ["Carol"]

    # 同一成员再次同步覆盖旧值（UPSERT），并列时名次相同
    sync(client, token, peer("friend-cccc3", "Carol", month, {"codex": (80, 1e6)}))
    b = board()
    assert b["members"] == 4
    assert [(e["display_name"], e["rank"]) for e in b["entries"][:2]] == [
        ("Alice", 1),
        ("Carol", 1),
    ]

    # 房主移除成员：DELETE 接口与网关可用的 POST 写法
    assert client.delete("/api/leaderboard/entries/friend-cccc3").json() == {
        "removed": 1
    }
    r = client.post("/api/leaderboard/config", json={"remove_peer": "friend-bbbb2"})
    assert r.json()["members"] == 2
    me_id = r.json()["config"]["peer_id"]
    assert client.delete(f"/api/leaderboard/entries/{me_id}").status_code == 400
    assert client.delete("/api/leaderboard/entries/friend-zzzz9").status_code == 404


# ---------- 加入模式 ----------


def test_client_mode_pushes_summary_and_mirrors_room(client, monkeypatch):  # noqa: F811
    ingest(client, [ev("codex", "c1", 5_000_000)], [])
    month = month_now()
    sent = []
    room = [peer("host-peer-01", "房主", month, {"claude_code": (99, 9e7)})]
    leaky = {**room[0], "peer_id": "leaky-peer-01", "project_name": "x"}

    def fake_post(url, token, body):
        sent.append((url, token, body))
        return 200, {
            "ok": True,
            "months": [e["month"] for e in body["entries"]],
            "entries": [
                *room,
                *body["entries"],
                leaky,
            ],
        }

    monkeypatch.setattr(hub, "room_post", fake_post)
    r = client.post(
        "/api/leaderboard/config",
        json={
            "enabled": True,
            "mode": "client",
            "display_name": "我",
            "remote_hub_url": "https://friend.example/llm-monitor/",
            "room_token": "r" * 24,
        },
    )
    assert r.status_code == 200, r.text
    data = r.json()
    assert data["sync"]["ok"] and data["config"]["last_sync_ok"]
    url, token, body = sent[0]
    assert url == "https://friend.example/llm-monitor/api/leaderboard/sync"
    assert token == "r" * 24
    assert len(body["entries"]) == lb.PUSH_MONTHS
    assert all(set(e) == set(lb.PUBLIC_FIELDS) for e in body["entries"])
    text = json.dumps(body, ensure_ascii=False)
    for bit in PRIVATE:
        assert bit not in text, bit
    # 夹带额外字段的记录被丢弃
    b = client.get("/api/leaderboard", params={"month": month}).json()
    assert names(b) == ["房主", "我"]

    # 房主那边移除了成员：本地镜像随之更新
    room.clear()
    r = client.post("/api/leaderboard/config", json={"sync_now": True}).json()
    assert r["sync"]["ok"] and names(r) == ["我"]

    # 同步失败只记录原因，不清空已有数据
    monkeypatch.setattr(hub, "room_post", lambda *a: (401, None))
    r = client.post("/api/leaderboard/config", json={"sync_now": True}).json()
    assert r["sync"] == {**r["sync"], "ok": False, "error": "房间密钥不正确"}
    assert r["config"]["last_sync_ok"] is False

    # 登录页跳转视为地址错误
    monkeypatch.setattr(hub, "room_post", lambda *a: (302, None))
    assert (
        "跳转"
        in client.post("/api/leaderboard/config", json={"sync_now": True}).json()[
            "sync"
        ]["error"]
    )

    # 缺少地址或密钥时不能保持加入模式
    r = client.post("/api/leaderboard/config", json={"remote_hub_url": ""})
    assert r.status_code == 400
    # 非 http(s) 地址被拒绝
    r = client.post(
        "/api/leaderboard/config", json={"remote_hub_url": "file:///etc/passwd"}
    )
    assert r.status_code == 422


def test_switching_rooms_clears_other_members(client):  # noqa: F811
    token = host(client)["room_token"]
    month = month_now()
    sync(client, token, peer("friend-aaaa1", "Alice", month, {"codex": (5, 5e6)}))
    r = client.post(
        "/api/leaderboard/config", json={"enabled": False, "mode": "client"}
    )
    assert r.status_code == 200 and names(r.json()) == [
        r.json()["config"]["display_name"]
    ]
    # 不是房主时不再受理同步
    assert (
        sync(
            client, token, peer("friend-aaaa1", "Alice", month, {"codex": (5, 5e6)})
        ).status_code
        == 404
    )


# ---------- DeepSeek Harness 非订阅展示 ----------


def test_deepseek_is_metered_without_subscription_modules(client):  # noqa: F811
    d = client.get("/api/tools/deepseek_harness/detail").json()
    sub = d["subscription"]
    assert sub["metered"] and sub["day"] == 1 and sub["groups"] == []
    assert d["quotas"] == {}
    assert client.get("/api/tools/deepseek_harness/subscription").json()["metered"]
    r = client.post("/api/tools/deepseek_harness/subscription", json={"day": 15})
    assert r.status_code == 400
    for tool in ("codex", "claude_code", "antigravity"):
        assert not client.get(f"/api/tools/{tool}/detail").json()["subscription"][
            "metered"
        ]
        assert not client.get(f"/api/tools/{tool}/subscription").json()["metered"]
