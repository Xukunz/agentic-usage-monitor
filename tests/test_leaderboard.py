"""站内排行榜：汇总所有开启上榜的注册用户、脱敏、排序与工具筛选、隐私开关，以及好友免登录观看链接。"""

import json
from datetime import UTC, datetime, timedelta

import pytest
from fastapi.testclient import TestClient

import hub
import leaderboard as lb
from tests.test_accounts import CSRF, post_events, register
from tests.test_subscription_history import ADMIN_KEY, client  # noqa: F401

PUBLIC = "/api/leaderboard/public"
# 本机数据里会出现、但绝不允许进入榜单的内容
PRIVATE = ("secret-project", "sess-7f3a", "node-a", "u-alice", "u-bob", "kd_")
ENTRY = {
    "key",
    "display_name",
    "month",
    "total_cost_usd",
    "total_tokens",
    "by_tool",
    "monthly_fee_usd",
    "roi",
    "updated_at",
    "last_active_at",
    "value",
    "rank",
    "gap_to_first",
}


@pytest.fixture(autouse=True)
def fresh_limits(monkeypatch):
    monkeypatch.setattr(hub, "_hits", {})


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


def names(board, key="entries"):
    return [e["display_name"] for e in board[key]]


@pytest.fixture
def room(client):  # noqa: F811
    """管理员 $3（Codex）、Alice $9（Claude Code）、Bob $1（Codex，不公开回本倍数）。"""
    post_events(client, [ev("codex", "a1", 3_000_000)], machine="node-a")
    alice, alice_token = register(client, "u-alice", "Alice")
    bob, bob_token = register(client, "u-bob", "Bob")
    raw = TestClient(hub.app)
    post_events(raw, [ev("claude_code", "c1", 9_000_000)], alice_token, "node-a")
    post_events(raw, [ev("codex", "b1", 1_000_000)], bob_token, "node-a")
    bob.post("/api/account/profile", json={"share_roi": False})
    return client, alice, bob


def test_site_board_ranks_every_listed_user(room):
    admin, alice, bob = room
    board = admin.get("/api/leaderboard").json()
    assert board["month"] == month_now() and board["members"] == 3
    assert names(board) == ["Alice", "管理员", "Bob"]
    assert [e["rank"] for e in board["entries"]] == [1, 2, 3]
    assert [e["is_me"] for e in board["entries"]] == [False, True, False]
    assert [e["gap_to_self"] for e in board["entries"]] == [6.0, 0.0, -2.0]
    for e in board["entries"]:
        assert set(e) == ENTRY | {"is_me", "gap_to_self"}
        assert len(e["key"]) == 12 and e["updated_at"] and e["last_active_at"]
    # 回本倍数：默认档位 $20/月；Bob 关闭了公开
    roi = {e["display_name"]: e["roi"] for e in board["entries"]}
    assert roi == {"Alice": 0.45, "管理员": 0.15, "Bob": None}
    # 不泄露用户名、会话、项目、节点、令牌、用户 ID 与盐
    text = json.dumps(board, ensure_ascii=False)
    with hub.connect() as db:
        salt = db.execute("select peer_id from leaderboard_config").fetchone()[0]
    for bit in (*PRIVATE, salt, '"user_id"', '"id"'):
        assert bit not in text, bit
    # 每个人看到的是同一份榜单，只有「我」不同
    mine = bob.get("/api/leaderboard").json()
    assert names(mine) == names(board)
    assert [e["is_me"] for e in mine["entries"]] == [False, False, True]
    assert mine["board"] is None and board["board"] == {"enabled": False, "token": None}
    # 排序与工具筛选
    assert names(alice.get("/api/leaderboard?sort=tokens").json()) == [
        "Alice",
        "管理员",
        "Bob",
    ]
    assert names(alice.get("/api/leaderboard?tool=codex").json()) == ["管理员", "Bob"]
    by_roi = alice.get("/api/leaderboard?sort=roi").json()
    assert names(by_roi) == ["Alice", "管理员"] and names(by_roi, "unranked") == ["Bob"]
    assert alice.get("/api/leaderboard?month=2026-13").status_code == 422
    # 历史月份：没有用量的用户不上榜（查看者本人除外）
    past = lb.shift(month_now(), -1)
    old = admin.get(f"/api/leaderboard?month={past}").json()
    assert names(old) == ["管理员"] and old["entries"][0]["total_cost_usd"] == 0


def test_privacy_switch_hides_user_from_everyone(room):
    admin, alice, bob = room
    alice.post("/api/account/profile", json={"show_in_leaderboard": False})
    assert names(admin.get("/api/leaderboard").json()) == ["管理员", "Bob"]
    own = alice.get("/api/leaderboard").json()
    assert own["me"]["listed"] is False and "Alice" not in names(own)
    # 改昵称立即生效
    bob.post("/api/account/profile", json={"display_name": "鲍勃"})
    assert names(admin.get("/api/leaderboard").json()) == ["管理员", "鲍勃"]


def test_public_board_link_is_admin_controlled(room):
    admin, _alice, bob = room
    assert admin.get(PUBLIC).status_code == 404  # 默认关闭
    assert (
        bob.post("/api/leaderboard/config", json={"enabled": True}).status_code == 403
    )
    cfg = admin.post("/api/leaderboard/config", json={"enabled": True}).json()["board"]
    token = cfg["token"]
    assert cfg["enabled"] and len(token) >= 16
    assert (
        bob.get("/api/leaderboard").json()["board"] is None
    )  # 只有管理员能看到观看密钥
    guest = TestClient(hub.app)

    def view(t, **params):
        return guest.get(PUBLIC, params=params, headers={"X-Room-Token": t})

    assert guest.get(PUBLIC).status_code == 401
    assert view("wrong-token-" + "0" * 12).status_code == 401
    assert view(ADMIN_KEY).status_code == 401
    r = guest.get(PUBLIC, headers={"Authorization": "Bearer " + token})
    assert r.status_code == 401
    board = view(token).json()
    assert set(board) == {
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
    assert names(board) == ["Alice", "管理员", "Bob"]
    for e in board["entries"]:
        assert set(e) == ENTRY
    text = json.dumps(board, ensure_ascii=False)
    for bit in (*PRIVATE, token):
        assert bit not in text, bit
    assert names(view(token, tool="claude_code").json()) == ["Alice"]
    # 观看密钥打不开任何私密接口；接口只读
    room_header = {"X-Room-Token": token}
    for path in ("/api/summary", "/api/sessions", "/api/leaderboard", "/api/auth/me"):
        assert guest.get(path, headers=room_header).status_code == 401, path
    assert guest.post(PUBLIC, json={}, headers=room_header).status_code == 405
    assert guest.delete(PUBLIC, headers=room_header).status_code == 405
    # 重置后旧链接失效；关闭后 404
    new = admin.post("/api/leaderboard/config", json={"regenerate_token": True}).json()
    new = new["board"]["token"]
    assert view(token).status_code == 401 and view(new).status_code == 200
    admin.post("/api/leaderboard/config", json={"enabled": False})
    assert view(new).status_code == 404


def test_public_board_rate_limit_counts_failures(room, monkeypatch):
    admin, _, _ = room
    cfg = admin.post("/api/leaderboard/config", json={"enabled": True}).json()
    token = cfg["board"]["token"]
    monkeypatch.setattr(hub, "PUBLIC_LIMIT", (3, 60.0))
    guest = TestClient(hub.app)
    wrong = {"X-Room-Token": "wrong-token-" + "0" * 12}
    codes = [guest.get(PUBLIC, headers=wrong).status_code for _ in range(3)]
    codes.append(guest.get(PUBLIC, headers={"X-Room-Token": token}).status_code)
    assert codes == [401, 401, 401, 429]


def test_board_page_and_login_page_need_no_session(client):  # noqa: F811
    guest = TestClient(hub.app, headers=CSRF)
    for path in ("/board", "/"):
        r = guest.get(path)
        assert r.status_code == 200 and '<div id="app">' in r.text, path
    assert guest.get("/board").headers["cache-control"] == "no-store"
    assert guest.get("/api/summary").status_code == 401
    assert guest.get("/api/leaderboard").status_code == 401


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
