"""多用户：旧库平滑迁移、登录会话、邀请注册、数据严格隔离、采集令牌、定价权限与账号管理。"""

import os
import sqlite3
from datetime import UTC, datetime, timedelta
from zoneinfo import ZoneInfo

import pytest
from fastapi.testclient import TestClient

import accounts
import hub
from tests.test_subscription_history import ADMIN_AUTH, ADMIN_KEY, client  # noqa: F401

CSRF = {"X-Requested-With": "kedu"}
PASSWORD = "correct-horse-42"  # 测试用假密码


@pytest.fixture(autouse=True)
def fresh_limits(monkeypatch):
    monkeypatch.setattr(hub, "_hits", {})


def at(minutes=2):
    return datetime.now(UTC) - timedelta(minutes=minutes)


def ev(key, tokens=1_000_000, tool="codex", session="s1", project="proj", when=None):
    """model 为 demo：每 1M 输入 Token 计 $1。"""
    return {
        "tool": tool,
        "model": "demo",
        "session_id": session,
        "event_id": key,
        "project_name": project,
        "timestamp": (when or at()).isoformat(),
        "input_tokens": tokens,
        "output_tokens": 0,
    }


def post_events(c, events, token=None, machine="node-a", quotas=()):
    headers = {"Authorization": "Bearer " + token} if token else {}
    r = c.post(
        "/api/ingest",
        json={"machine_id": machine, "events": events, "quotas": list(quotas)},
        headers=headers,
    )
    assert r.status_code == 200, r.text
    return r.json()


def invite(c, **body):
    r = c.post("/api/admin/invites", json=body)
    assert r.status_code == 200, r.text
    return r.json()["code"]


def browser():
    """独立的「浏览器」：不带管理员密钥，只靠会话 Cookie，写请求带防跨站请求头。"""
    return TestClient(hub.app, headers=CSRF)


def register(c, username, display_name=None, code=None):
    """用管理员客户端 c 生成邀请码，在新浏览器里注册并登录，返回 (浏览器, 采集令牌)。"""
    b = browser()
    r = b.post(
        "/api/auth/register",
        json={
            "invite_code": code or invite(c),
            "username": username,
            "display_name": display_name or username,
            "password": PASSWORD,
        },
    )
    assert r.status_code == 200, r.text
    return b, b.get("/api/account/token").json()["token"]


# ---------- 旧版单用户库升级 ----------

LEGACY = [
    (
        "create table usage_events(id TEXT PRIMARY KEY, tool TEXT, machine_id TEXT, session_id TEXT, event_id TEXT,"
        " project_name TEXT, model TEXT, timestamp TEXT, input_tokens INTEGER, output_tokens INTEGER,"
        " cache_read_tokens INTEGER, cache_write_tokens INTEGER, pricing_tier TEXT, cost_usd REAL)"
    ),
    "create index by_tool on usage_events(tool,timestamp)",
    (
        "create table quota_snapshots(id TEXT PRIMARY KEY,tool TEXT,machine_id TEXT,recorded_at TEXT,"
        " window_5h_used_pct REAL,window_5h_resets_at TEXT,window_7d_used_pct REAL,window_7d_resets_at TEXT)"
    ),
    "create table agent_heartbeats(machine_id TEXT PRIMARY KEY,os TEXT,last_seen_at TEXT,last_sync_count INTEGER,status TEXT)",
    "create table settings(key TEXT PRIMARY KEY,value REAL)",
    "create table agent_intervals(machine_id TEXT PRIMARY KEY, seconds INTEGER NOT NULL)",
    (
        "create table subscription_plans(id INTEGER PRIMARY KEY AUTOINCREMENT, tool TEXT NOT NULL, plan_name TEXT NOT NULL,"
        " monthly_fee_usd REAL NOT NULL DEFAULT 0, effective_from TEXT NOT NULL, note TEXT NOT NULL DEFAULT '',"
        " created_at TEXT NOT NULL, UNIQUE(tool, effective_from))"
    ),
    (
        "create table leaderboard_config(id INTEGER PRIMARY KEY CHECK (id = 1), enabled INTEGER NOT NULL DEFAULT 0,"
        " mode TEXT NOT NULL DEFAULT 'host', peer_id TEXT NOT NULL, display_name TEXT NOT NULL,"
        " room_token TEXT NOT NULL DEFAULT '', remote_hub_url TEXT NOT NULL DEFAULT '',"
        " sync_interval_sec INTEGER NOT NULL DEFAULT 300, share_roi INTEGER NOT NULL DEFAULT 1,"
        " last_sync_at TEXT, last_sync_ok INTEGER, last_sync_error TEXT, updated_at TEXT NOT NULL)"
    ),
]


def legacy_db(path):
    now = at().isoformat()
    with sqlite3.connect(path) as db:
        for sql in LEGACY:
            db.execute(sql)
        db.executemany(
            "insert into usage_events values(?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
            [
                (f"old{i}", "codex", "old-pc", "s", f"e{i}", "p", "demo", now)
                + (1_000_000, 10, 0, 0, "standard", 1.0)
                for i in range(3)
            ],
        )
        db.execute(
            "insert into quota_snapshots values('q1','codex','old-pc',?,40,?,10,?)",
            (now, (at(-60)).isoformat(), (at(-6000)).isoformat()),
        )
        db.execute(
            "insert into agent_heartbeats values('old-pc','Windows',?,3,'online')",
            (now,),
        )
        db.execute("insert into agent_intervals values('old-pc', 90)")
        db.execute("insert into settings values('subscription_day:codex', 15)")
        db.execute(
            "insert into subscription_plans(id,tool,plan_name,monthly_fee_usd,effective_from,note,created_at)"
            " values(7,'codex','Pro',200,'2026-01-15','',?)",
            (now,),
        )
        db.execute(
            "insert into leaderboard_config(id,peer_id,display_name,share_roi,updated_at) values(1,'peer-1234','老玩家',0,?)",
            (now,),
        )


def test_legacy_database_migrates_to_admin_without_losing_data(tmp_path, monkeypatch):
    path = tmp_path / "hub.db"
    legacy_db(path)
    monkeypatch.setenv("SYNC_PRICES", "0")
    monkeypatch.delenv("ADMIN_PASSWORD", raising=False)
    monkeypatch.delenv("ADMIN_USERNAME", raising=False)
    monkeypatch.setattr(hub, "DB", path)
    monkeypatch.setattr(hub, "KEY", ADMIN_KEY)
    monkeypatch.setattr(hub, "TZ", ZoneInfo("America/New_York"))
    with TestClient(hub.app, headers=ADMIN_AUTH) as c:
        # 迁移前自动备份，备份里仍是旧结构
        [backup] = tmp_path.glob("hub-before-multiuser-*.db")
        with sqlite3.connect(backup) as old:
            assert old.execute("select count(*) from usage_events").fetchone()[0] == 3
            cols = [r[1] for r in old.execute("pragma table_info(usage_events)")]
            assert "user_id" not in cols
        assert oct(os.stat(backup).st_mode & 0o777) == "0o600"
        # 全部历史归管理员：旧 API_KEY 直接看到原有数据
        s = c.get("/api/summary").json()
        assert s["total"]["events"] == 3 and s["total"]["cost_usd"] == 3.0
        [node] = c.get("/api/nodes").json()["nodes"]
        assert node["machine_id"] == "old-pc" and node["sync_seconds"] == 90
        sub = c.get("/api/tools/codex/subscription").json()
        assert sub["day"] == 15 and [p["id"] for p in sub["plans"]] == [7]
        assert c.get("/api/tools/codex/detail").json()["quotas"]["codex"]
        with hub.connect() as db:
            for table in (
                "usage_events",
                "quota_snapshots",
                "agent_heartbeats",
                "agent_intervals",
                "settings",
                "subscription_plans",
            ):
                assert (
                    db.execute(
                        f"select count(*) from {table} where user_id<>1"
                    ).fetchone()[0]
                    == 0
                ), table
            # 唯一约束改为按用户
            assert "user_id" in str(
                db.execute(
                    "select sql from sqlite_master where name='agent_heartbeats'"
                ).fetchone()[0]
            )
            assert not db.execute(
                "select 1 from sqlite_master where name='by_tool'"
            ).fetchone()
        # 初始管理员：昵称与回本公开设置沿用旧排行榜配置，随机初始密码写入 600 权限文件
        me = c.get("/api/auth/me").json()
        assert me["user"]["id"] == 1 and me["user"]["role"] == "admin"
        assert me["user"]["display_name"] == "老玩家" and not me["user"]["share_roi"]
        assert me["initial_password"] is True
        secret = tmp_path / hub.ADMIN_PASSWORD_FILE
        assert oct(os.stat(secret).st_mode & 0o777) == "0o600"
        password = secret.read_text().split("初始密码：")[1].split("\n")[0]
        b = browser()
        r = b.post("/api/auth/login", json={"username": "admin", "password": password})
        assert r.status_code == 200 and r.json()["user"]["id"] == 1
        assert b.get("/api/summary").json()["total"]["events"] == 3
    # 再次启动：不重复迁移、不重复备份、不重置管理员
    with TestClient(hub.app, headers=ADMIN_AUTH) as c:
        assert len(list(tmp_path.glob("hub-before-multiuser-*.db"))) == 1
        assert c.get("/api/summary").json()["total"]["events"] == 3
        assert b.get("/api/auth/me").status_code == 200


def test_admin_password_from_environment(tmp_path, monkeypatch):
    monkeypatch.setenv("SYNC_PRICES", "0")
    monkeypatch.setenv("ADMIN_USERNAME", "owner")
    monkeypatch.setenv("ADMIN_PASSWORD", PASSWORD)
    monkeypatch.setattr(hub, "DB", tmp_path / "hub.db")
    monkeypatch.setattr(hub, "KEY", "")
    with TestClient(hub.app):
        assert not (tmp_path / hub.ADMIN_PASSWORD_FILE).exists()
        b = browser()
        r = b.post("/api/auth/login", json={"username": "OWNER", "password": PASSWORD})
        assert r.status_code == 200 and r.json()["user"]["role"] == "admin"
        # 没有配置 API_KEY 时，任何 Bearer 都不是管理员
        r = TestClient(hub.app).get(
            "/api/summary", headers={"Authorization": "Bearer "}
        )
        assert r.status_code == 401


# ---------- 登录与会话 ----------


def test_login_session_cookie_and_logout(client):  # noqa: F811
    _, _ = register(client, "alice")
    b = browser()
    assert b.get("/api/auth/me").status_code == 401
    assert b.get("/api/summary").status_code == 401
    bad = b.post("/api/auth/login", json={"username": "alice", "password": "nope-nope"})
    assert bad.status_code == 401 and bad.json()["detail"] == "用户名或密码错误"
    ghost = b.post("/api/auth/login", json={"username": "ghost", "password": PASSWORD})
    assert ghost.status_code == 401 and ghost.json()["detail"] == "用户名或密码错误"
    r = b.post(
        "/api/auth/login",
        json={"username": "Alice", "password": PASSWORD},
        headers={"X-Forwarded-Prefix": "/llm-monitor", "X-Forwarded-Proto": "https"},
    )
    assert r.status_code == 200
    cookie = r.headers["set-cookie"]
    for part in (
        "kedu_session=",
        "HttpOnly",
        "SameSite=lax",
        "Secure",
        "Path=/llm-monitor/",
        f"Max-Age={30 * 86400}",
    ):
        assert part in cookie, part
    # 会话只存摘要
    token = cookie.split("kedu_session=")[1].split(";")[0]
    with hub.connect() as db:
        stored = [
            r[0] for r in db.execute("select session_token_hash from user_sessions")
        ]
    assert token not in stored and accounts.token_digest(token) in stored
    # 普通 http 直连：不加 Secure，Path 为根路径
    plain = browser().post(
        "/api/auth/login", json={"username": "alice", "password": PASSWORD}
    )
    assert "Secure" not in plain.headers["set-cookie"]
    assert "Path=/;" in plain.headers["set-cookie"] or plain.headers[
        "set-cookie"
    ].endswith("Path=/")
    s = browser()
    s.cookies.set("kedu_session", token)
    assert s.get("/api/auth/me").json()["user"]["username"] == "alice"
    assert s.post("/api/auth/logout", json={}).status_code == 200
    assert s.get("/api/auth/me").status_code == 401
    # 过期会话无效
    plain_token = plain.headers["set-cookie"].split("kedu_session=")[1].split(";")[0]
    with hub.connect() as db:
        db.execute(
            "update user_sessions set expires_at=? where session_token_hash=?",
            (at(1).isoformat(), accounts.token_digest(plain_token)),
        )
    e = browser()
    e.cookies.set("kedu_session", plain_token)
    assert e.get("/api/auth/me").status_code == 401


def test_cookie_writes_require_csrf_header(client):  # noqa: F811
    b, _ = register(client, "alice")
    naked = TestClient(hub.app)
    naked.cookies = b.cookies
    r = naked.post("/api/account/profile", json={"display_name": "X"})
    assert r.status_code == 403
    assert naked.get("/api/summary").status_code == 200  # 读请求不受影响
    assert (
        naked.post(
            "/api/auth/login", json={"username": "alice", "password": PASSWORD}
        ).status_code
        == 403
    )
    assert b.post("/api/account/profile", json={"display_name": "X"}).status_code == 200


def test_login_rate_limits(client, monkeypatch):  # noqa: F811
    register(client, "alice")
    b = browser()
    for _ in range(hub.LOGIN_FAILS[0]):
        r = b.post("/api/auth/login", json={"username": "alice", "password": "x" * 8})
        assert r.status_code == 401
    # 同一用户名失败过多：即使密码正确也暂时拒绝
    r = b.post("/api/auth/login", json={"username": "ALICE", "password": PASSWORD})
    assert r.status_code == 429
    monkeypatch.setattr(hub, "_hits", {})
    monkeypatch.setattr(hub, "LOGIN_LIMIT", (2, 300.0))
    codes = [
        browser()
        .post("/api/auth/login", json={"username": "alice", "password": PASSWORD})
        .status_code
        for _ in range(3)
    ]
    assert codes == [200, 200, 429]


# ---------- 邀请码注册 ----------


def test_invite_registration_rules(client):  # noqa: F811
    b = browser()
    body = {"username": "bob", "password": PASSWORD}
    assert (
        b.post(
            "/api/auth/register", json={**body, "invite_code": "AAAA-BBBB-CCCC"}
        ).status_code
        == 400
    )
    code = invite(client)
    assert len(code) == 14 and code == code.upper()
    weak = b.post(
        "/api/auth/register", json={**body, "password": "short", "invite_code": code}
    )
    assert weak.status_code == 422
    r = b.post("/api/auth/register", json={**body, "invite_code": code.lower()})
    assert r.status_code == 200
    user = r.json()["user"]
    assert user["role"] == "user" and user["display_name"] == "bob"
    assert b.get("/api/auth/me").json()["user"]["username"] == "bob"
    # 邀请码只能用一次
    again = browser().post(
        "/api/auth/register",
        json={"username": "bob2", "password": PASSWORD, "invite_code": code},
    )
    assert again.status_code == 400
    # 用户名大小写不敏感地唯一；占用时不消耗邀请码
    code2 = invite(client)
    dup = browser().post(
        "/api/auth/register",
        json={"username": "BOB", "password": PASSWORD, "invite_code": code2},
    )
    assert dup.status_code == 409
    invites = {i["code"]: i for i in client.get("/api/admin/invites").json()["invites"]}
    assert invites[code]["status"] == "used" and invites[code]["used_by"] == "bob"
    assert invites[code2]["status"] == "open"
    # 过期的邀请码不能用；未使用的可以作废，已使用的不能作废
    with hub.connect() as db:
        db.execute(
            "update invite_codes set expires_at=? where code=?",
            (at(1).isoformat(), code2),
        )
    late = browser().post(
        "/api/auth/register",
        json={"username": "carol", "password": PASSWORD, "invite_code": code2},
    )
    assert late.status_code == 400
    assert client.get("/api/admin/invites").json()["invites"][0]["status"] == "expired"
    code3 = invite(client, expires_days=None)
    assert client.delete(f"/api/admin/invites/{code3}").status_code == 200
    assert client.delete(f"/api/admin/invites/{code}").status_code == 409
    assert (
        browser()
        .post(
            "/api/auth/register",
            json={"username": "dave", "password": PASSWORD, "invite_code": code3},
        )
        .status_code
        == 400
    )
    # 普通用户不能生成、查看或作废邀请码，也看不到用户列表
    for r in (
        b.post("/api/admin/invites", json={}),
        b.get("/api/admin/invites"),
        b.get("/api/admin/users"),
        b.delete(f"/api/admin/invites/{code2}"),
    ):
        assert r.status_code == 403
    users = client.get("/api/admin/users").json()["users"]
    assert [u["username"] for u in users] == ["admin", "bob"]
    assert "password_hash" not in users[1] and "ingest_token" not in users[1]


# ---------- 数据隔离 ----------


def test_users_cannot_see_each_others_data(client, monkeypatch):  # noqa: F811
    monkeypatch.setattr(hub, "EXPECTED_NODES", ["admin-secret-box"])
    monkeypatch.setattr(hub, "NODE_ALIASES", {"node-a": "管理员的主机"})
    post_events(
        client,
        [ev("a1", project="admin-project", session="admin-sess")],
        machine="node-a",
        quotas=[
            {
                "tool": "codex",
                "recorded_at": at().isoformat(),
                "window_5h_used_pct": 50,
                "window_5h_resets_at": at(-120).isoformat(),
            }
        ],
    )
    client.post("/api/tools/codex/subscription", json={"day": 9})
    admin_plan = client.get("/api/tools/codex/subscription").json()["plans"][0]["id"]
    b, token = register(client, "bob")
    # 同样的会话 / 事件 ID 与节点名：各自独立，互不覆盖
    post_events(
        b,
        [
            ev("a1", tokens=2_000_000, project="bob-project", session="admin-sess"),
            ev("b2"),
        ],
        token=token,
        machine="node-a",
    )
    mine = b.get("/api/summary").json()
    assert mine["total"]["events"] == 2 and mine["total"]["cost_usd"] == 3.0
    assert mine["quotas"] == {}
    theirs = client.get("/api/summary").json()
    assert theirs["total"]["events"] == 1 and theirs["total"]["cost_usd"] == 1.0
    # 节点：只看到自己的；管理员的预期节点与别名不出现
    nodes = b.get("/api/nodes").json()["nodes"]
    assert [(n["machine_id"], n["display_name"], n["event_count"]) for n in nodes] == [
        ("node-a", "node-a", 2)
    ]
    assert {n["machine_id"] for n in client.get("/api/nodes").json()["nodes"]} == {
        "admin-secret-box",
        "node-a",
    }
    # 会话明细：查不到对方的会话
    sessions = b.get("/api/sessions").json()
    assert {s["project_name"] for s in sessions} == {"bob-project", "proj"}
    rows = b.get("/api/sessions?session_id=admin-sess").json()
    assert [r["project_name"] for r in rows] == ["bob-project"]
    detail = b.get("/api/tools/codex/detail").json()
    assert detail["total"]["events"] == 2 and detail["quotas"] == {}
    assert [n["machine_id"] for n in detail["nodes"]] == ["node-a"]
    # 订阅设置互相独立；不能删除别人的档位
    sub = b.get("/api/tools/codex/subscription").json()
    assert sub["day"] == 1 and all(p["id"] != admin_plan for p in sub["plans"])
    assert b.delete(f"/api/subscriptions/{admin_plan}").status_code == 404
    r = b.post("/api/tools/codex/subscription", json={"delete_plan": admin_plan})
    assert r.status_code == 404
    assert client.get("/api/tools/codex/subscription").json()["day"] == 9
    compare = b.get("/api/compare/subscriptions").json()["tools"]
    assert all(t["cost_usd"] in (0, 3.0) for t in compare)
    # 速率统计、额度刷新同样按用户
    assert b.post("/api/refresh", json={}).status_code == 200
    assert client.post("/api/refresh", json={}).status_code == 200
    with hub.connect() as db:
        assert (
            db.execute(
                "select count(*) from usage_events where user_id=1 and project_name='bob-project'"
            ).fetchone()[0]
            == 0
        )
        assert {r[0] for r in db.execute("select user_id from agent_heartbeats")} == {
            1,
            2,
        }


def test_ingest_tokens_and_legacy_api_key(client):  # noqa: F811
    b, token = register(client, "bob")
    assert token.startswith("kd_")
    raw = TestClient(hub.app)
    # 采集令牌只能上报，不能读数据
    post_events(raw, [ev("b1")], token=token)
    for path in ("/api/summary", "/api/auth/me", "/api/account/token"):
        assert (
            raw.get(path, headers={"Authorization": "Bearer " + token}).status_code
            == 403
        ), path
    # 会话 Cookie 不能直接上报；没有凭据或令牌错误都是 401
    assert b.post("/api/ingest", json={"machine_id": "x"}).status_code == 401
    assert raw.post("/api/ingest", json={"machine_id": "x"}).status_code == 401
    r = raw.post(
        "/api/ingest",
        json={"machine_id": "x"},
        headers={"Authorization": "Bearer kd_wrong"},
    )
    assert r.status_code == 401
    # 旧版全局 API_KEY 视为管理员
    post_events(raw, [ev("k1"), ev("k2")], token=ADMIN_KEY)
    assert client.get("/api/summary").json()["total"]["events"] == 2
    assert b.get("/api/summary").json()["total"]["events"] == 1
    # 重置后旧令牌立即失效
    new = b.post("/api/account/token", json={}).json()["token"]
    assert new != token and b.get("/api/account/token").json()["token"] == new
    r = raw.post(
        "/api/ingest",
        json={"machine_id": "x"},
        headers={"Authorization": "Bearer " + token},
    )
    assert r.status_code == 401
    post_events(raw, [ev("b2")], token=new)
    assert b.get("/api/summary").json()["total"]["events"] == 2


def test_new_user_default_plan_moves_to_earliest_history(client):  # noqa: F811
    b, token = register(client, "bob")
    plan = b.get("/api/tools/codex/subscription").json()["plans"][0]
    old = datetime.now(UTC) - timedelta(days=75)
    post_events(TestClient(hub.app), [ev("old", when=old)], token=token)
    moved = b.get("/api/tools/codex/subscription").json()["plans"][0]
    assert (
        moved["id"] == plan["id"] and moved["effective_from"] < plan["effective_from"]
    )
    assert moved["effective_from"] <= old.astimezone(hub.TZ).date().isoformat()


def test_pricing_is_global_and_admin_only(client):  # noqa: F811
    post_events(client, [ev("a1")])
    b, token = register(client, "bob")
    post_events(TestClient(hub.app), [{**ev("b1"), "model": "bob-model"}], token=token)
    view = b.get("/api/pricing").json()
    assert view["editable"] is False and view["models"] == ["bob-model"]
    assert client.get("/api/pricing").json()["editable"] is True
    assert set(client.get("/api/pricing").json()["models"]) == {"demo", "bob-model"}
    body = {
        "model_pattern": "bob-model",
        "input_per_1m": 5,
        "output_per_1m": 5,
        "cache_read_per_1m": 0,
        "cache_write_per_1m": 0,
    }
    assert b.post("/api/pricing", json=body).status_code == 403
    assert b.post("/api/recalculate", json={}).status_code == 403
    r = client.post("/api/pricing", json=body)
    assert r.status_code == 200
    # 管理员改价后全站统一重算：用户的费用随之变化
    assert b.get("/api/summary").json()["total"]["cost_usd"] == 5.0


def test_profile_password_and_sessions(client):  # noqa: F811
    b, _ = register(client, "bob", display_name="Bobby")
    other = browser()
    other.post("/api/auth/login", json={"username": "bob", "password": PASSWORD})
    assert other.get("/api/auth/me").status_code == 200
    r = b.post(
        "/api/account/profile",
        json={
            "display_name": "  小鲍  ",
            "show_in_leaderboard": False,
            "share_roi": False,
        },
    )
    u = r.json()["user"]
    assert (u["display_name"], u["show_in_leaderboard"], u["share_roi"]) == (
        "小鲍",
        False,
        False,
    )
    assert b.post("/api/account/profile", json={"display_name": ""}).status_code == 422
    assert b.post("/api/account/profile", json={"role": "admin"}).status_code == 422
    bad = b.post(
        "/api/account/password",
        json={"current_password": "wrong-pass", "new_password": "another-pass-1"},
    )
    assert bad.status_code == 400
    ok = b.post(
        "/api/account/password",
        json={"current_password": PASSWORD, "new_password": "another-pass-1"},
    )
    assert ok.status_code == 200
    # 当前会话保留，其他设备上的登录失效
    assert b.get("/api/auth/me").status_code == 200
    assert other.get("/api/auth/me").status_code == 401
    assert (
        browser()
        .post("/api/auth/login", json={"username": "bob", "password": "another-pass-1"})
        .status_code
        == 200
    )


def test_admin_password_change_removes_initial_password_file(client, tmp_path):  # noqa: F811
    secret = hub.admin_password_file()
    assert secret.exists()
    password = secret.read_text().split("初始密码：")[1].split("\n")[0]
    b = browser()
    assert (
        b.post(
            "/api/auth/login", json={"username": "admin", "password": password}
        ).status_code
        == 200
    )
    assert b.get("/api/auth/me").json()["initial_password"] is True
    b.post(
        "/api/account/password",
        json={"current_password": password, "new_password": PASSWORD},
    )
    assert not secret.exists()
    assert b.get("/api/auth/me").json()["initial_password"] is False


def test_cli_delete_user_removes_all_their_data(client, monkeypatch, capsys):  # noqa: F811
    post_events(client, [ev("a1")])
    b, token = register(client, "bob")
    post_events(TestClient(hub.app), [ev("b1"), ev("b2")], token=token)
    with pytest.raises(SystemExit):
        hub.cli(["delete-user", "admin", "--yes"])
    hub.cli(["delete-user", "bob", "--yes"])
    assert "usage_events 2" in capsys.readouterr().out
    with hub.connect() as db:
        for table in (
            "usage_events",
            "agent_heartbeats",
            "subscription_plans",
            "user_sessions",
            "invite_codes",
        ):
            assert (
                db.execute(
                    f"select count(*) from {table} where "
                    + ("used_by=2" if table == "invite_codes" else "user_id=2")
                ).fetchone()[0]
                == 0
            ), table
        assert db.execute("select count(*) from users").fetchone()[0] == 1
    assert client.get("/api/summary").json()["total"]["events"] == 1
    assert b.get("/api/auth/me").status_code == 401
