import asyncio
import hashlib
import logging
import math
import os
import re
import secrets
import sqlite3
import statistics
import time
from calendar import monthrange
from collections import deque
from contextlib import asynccontextmanager, contextmanager, suppress
from datetime import UTC, date, datetime, timedelta
from pathlib import Path
from typing import Annotated, Literal
from zoneinfo import ZoneInfo

from fastapi import Depends, FastAPI, HTTPException, Query, Request, Response
from fastapi.responses import FileResponse, JSONResponse, PlainTextResponse
from fastapi.staticfiles import StaticFiles
from pydantic import (
    AwareDatetime,
    BaseModel,
    Field,
    StringConstraints,
    field_validator,
    model_validator,
)
from tzlocal import get_localzone

import accounts
import distribution
import leaderboard as lb
import plans
import pricing
from adapters import is_auto_review, iso

ROOT = Path(__file__).resolve().parent
DB = Path(os.getenv("DB_FILE", ROOT / "runtime/hub.db"))
ADMIN_ID = 1  # 初始管理员；旧版全局 API_KEY 映射到这个账号
LOG = logging.getLogger("hub")
TZ = (
    ZoneInfo(os.environ["APP_TIMEZONE"])
    if os.getenv("APP_TIMEZONE")
    else get_localzone()
)
KEY = os.getenv("API_KEY", "")
EXPECTED_NODES = [
    n.strip() for n in os.getenv("EXPECTED_NODES", "").split(",") if n.strip()
]
NODE_ALIASES = dict(
    v.split("=", 1) for v in os.getenv("NODE_ALIASES", "").split(",") if "=" in v
)


@contextmanager
def connect():
    db = sqlite3.connect(DB, timeout=30)
    db.row_factory = sqlite3.Row
    try:
        with db:
            yield db
    finally:
        db.close()


def sync_prices():
    rows = pricing.download()
    with connect() as db:
        db.execute("delete from baseline")
        db.executemany("insert into baseline values(?,?,?,?,?,?,?,?,?)", rows)
        pricing.recalc(db)


async def daily():
    while True:
        try:
            await asyncio.to_thread(sync_prices)
        except (
            OSError,
            ValueError,
            sqlite3.Error,
            RuntimeError,
            TypeError,
            KeyError,
        ) as ex:
            logging.getLogger(__name__).warning(
                "Pricing cache retained: %s", type(ex).__name__
            )
        await asyncio.sleep(86400)


# ───────────── 启动迁移：单用户库 → 多用户 ─────────────


def table_columns(db, table):
    return {r["name"] for r in db.execute(f"pragma table_info({table})")}


def has_table(db, table):
    return (
        db.execute(
            "select 1 from sqlite_master where type='table' and name=?", (table,)
        ).fetchone()
        is not None
    )


def needs_migration(db):
    return has_table(db, "usage_events") and "user_id" not in table_columns(
        db, "usage_events"
    )


def backup_db(reason):
    """迁移前用 SQLite 在线备份把整个库复制一份（仅本机用户可读）。"""
    stamp = datetime.now(UTC).strftime("%Y%m%dT%H%M%SZ")
    dest = DB.with_name(f"{DB.stem}-before-{reason}-{stamp}.db")
    src, dst = sqlite3.connect(DB), sqlite3.connect(dest)
    try:
        src.backup(dst)
    finally:
        src.close()
        dst.close()
    os.chmod(dest, 0o600)
    return dest


def rebuild(db, table, columns, copy):
    """按 (user_id, …) 重建主键 / 唯一约束；旧行原样复制，user_id 取默认值 1。"""
    if not has_table(db, table) or "user_id" in table_columns(db, table):
        return
    db.execute(f"alter table {table} rename to {table}_single_user")
    db.execute(f"create table {table}({columns})")
    db.execute(f"insert into {table}({copy}) select {copy} from {table}_single_user")
    db.execute(f"drop table {table}_single_user")


def migrate(db):
    """给全部个人数据表加 user_id（历史数据全部归管理员 id=1），并把按机器 / 键唯一的表改为按用户唯一。

    整个迁移在一个事务里完成：要么全部生效，要么保持原样。
    """
    db.execute("begin immediate")
    if has_table(db, "quota_snapshots") and "quota_group" not in table_columns(
        db, "quota_snapshots"
    ):
        db.execute(
            "alter table quota_snapshots add column quota_group text not null default ''"
        )
    # 单轮生成耗时（毫秒，可空）：历史行保持 NULL
    if "duration_ms" not in table_columns(db, "usage_events"):
        db.execute("alter table usage_events add column duration_ms real")
    for table in ("usage_events", "quota_snapshots"):
        if has_table(db, table) and "user_id" not in table_columns(db, table):
            db.execute(
                f"alter table {table} add column user_id integer not null default 1"
            )
    rebuild(
        db,
        "agent_heartbeats",
        "user_id INTEGER NOT NULL DEFAULT 1, machine_id TEXT NOT NULL, os TEXT, last_seen_at TEXT,"
        " last_sync_count INTEGER, status TEXT, PRIMARY KEY(user_id, machine_id)",
        "machine_id,os,last_seen_at,last_sync_count,status",
    )
    rebuild(
        db,
        "agent_intervals",
        "user_id INTEGER NOT NULL DEFAULT 1, machine_id TEXT NOT NULL, seconds INTEGER NOT NULL,"
        " PRIMARY KEY(user_id, machine_id)",
        "machine_id,seconds",
    )
    rebuild(
        db,
        "settings",
        "user_id INTEGER NOT NULL DEFAULT 1, key TEXT NOT NULL, value REAL, PRIMARY KEY(user_id, key)",
        "key,value",
    )
    rebuild(
        db,
        "subscription_plans",
        "id INTEGER PRIMARY KEY AUTOINCREMENT, user_id INTEGER NOT NULL DEFAULT 1, tool TEXT NOT NULL,"
        " plan_name TEXT NOT NULL, monthly_fee_usd REAL NOT NULL DEFAULT 0, effective_from TEXT NOT NULL,"
        " note TEXT NOT NULL DEFAULT '', created_at TEXT NOT NULL, UNIQUE(user_id, tool, effective_from)",
        "id,tool,plan_name,monthly_fee_usd,effective_from,note,created_at",
    )
    # 被按用户的新索引取代的旧索引
    for index in ("by_tool", "by_session", "by_machine", "claude_by_message", "latest"):
        db.execute(f"drop index if exists {index}")
    db.execute("commit")


def add_columns(db):
    """平滑新增的可空列：旧行保持 NULL，不需要备份或重建表。"""
    if "collector_version" not in table_columns(db, "agent_heartbeats"):
        db.execute("alter table agent_heartbeats add column collector_version text")


ADMIN_PASSWORD_FILE = "admin-initial-password.txt"


def admin_password_file():
    return DB.parent / ADMIN_PASSWORD_FILE


def bootstrap_admin(db):
    """首次启动（或从单用户版升级）时创建 id=1 的管理员。

    密码取环境变量 ADMIN_PASSWORD；未设置时随机生成，写入 runtime/admin-initial-password.txt（权限 600），
    日志里只提示文件位置，不打印密码。
    """
    if db.execute("select 1 from users limit 1").fetchone():
        return
    username = (os.getenv("ADMIN_USERNAME") or "admin").strip()
    if not re.fullmatch(accounts.USERNAME_PATTERN, username):
        raise SystemExit("ADMIN_USERNAME 只能包含字母、数字和 _ . -，长度 3–32")
    password = os.getenv("ADMIN_PASSWORD") or ""
    generated = not password
    if generated:
        password = accounts.new_password()
    elif not accounts.PASSWORD_MIN <= len(password) <= accounts.PASSWORD_MAX:
        raise SystemExit("ADMIN_PASSWORD 长度需为 8–128 位")
    name, share = "管理员", 1
    if has_table(db, "leaderboard_config"):
        row = db.execute(
            "select display_name,share_roi from leaderboard_config where id=1"
        ).fetchone()
        if row:
            name, share = row["display_name"], row["share_roi"]
    db.execute(
        "insert into users(id,username,display_name,password_hash,role,ingest_token,show_in_leaderboard,share_roi,created_at)"
        " values(?,?,?,?,'admin',?,1,?,?)",
        (
            ADMIN_ID,
            username,
            name,
            accounts.hash_password(password),
            accounts.new_ingest_token(),
            share,
            iso(datetime.now(UTC)),
        ),
    )
    if generated:
        path = admin_password_file()
        fd = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
        with os.fdopen(fd, "w", encoding="utf-8") as f:
            f.write(
                "刻度 · 初始管理员账号\n"
                f"用户名：{username}\n"
                f"初始密码：{password}\n"
                "登录后请在右上角「个人设置」里修改密码，修改后本文件会自动删除。\n"
            )
        LOG.warning(
            "已创建初始管理员「%s」，初始密码写在 %s（仅本机用户可读）", username, path
        )


@asynccontextmanager
async def lifespan(app):
    DB.parent.mkdir(exist_ok=True, parents=True)
    with connect() as db:
        legacy = needs_migration(db)
    if legacy:
        LOG.warning("升级为多用户数据库，已先备份到 %s", backup_db("multiuser"))
    with connect() as db:
        if legacy:
            migrate(db)
        db.executescript((ROOT / "schema.sql").read_text())
        add_columns(db)
        bootstrap_admin(db)
        pricing.init_prices(db)
        now = datetime.now(UTC)
        for (uid,) in db.execute("select id from users").fetchall():
            seed_plans(db, uid, now)
        lb_config(db)
    tasks = []
    if os.getenv("SYNC_PRICES", "1") != "0":
        tasks.append(asyncio.create_task(daily()))
    yield
    for task in tasks:
        task.cancel()
        with suppress(asyncio.CancelledError):
            await task


app = FastAPI(lifespan=lifespan, docs_url=None, redoc_url=None, openapi_url=None)


# ───────────── 鉴权 ─────────────
# 网页：登录后下发 HttpOnly 会话 Cookie；Cookie 鉴权的写请求还必须带自定义请求头（防跨站伪造）。
# 采集端：Authorization: Bearer <个人采集令牌>，只能用于上报。
# 兼容：Bearer <全局 API_KEY> 视为管理员（id=1），旧版采集端与脚本无需改动。

LB_PUBLIC_PATH = "/api/leaderboard/public"
COLLECTOR_PATHS = {
    "/api/collector/version",
    "/api/collector/bundle.zip",
    "/api/collector/install.ps1",
    "/api/collector/install.sh",
}
OPEN_PATHS = {
    "/api/auth/login",
    "/api/auth/register",
    "/api/auth/logout",
    LB_PUBLIC_PATH,
    *COLLECTOR_PATHS,
}
TOKEN_PATHS = {"/api/ingest"}  # 只接受 Bearer 令牌（采集令牌或 API_KEY）
USER_COLUMNS = "id,username,display_name,role,show_in_leaderboard,share_roi,created_at"
_hits: dict[str, deque] = {}


def rate_ok(bucket, key, limit, window):
    """进程内滑动窗口计数；超过 limit 返回 False（本次也计入，持续刷接口会一直被拒）。"""
    now = time.monotonic()
    q = _hits.setdefault(f"{bucket}|{key}", deque())
    while q and now - q[0] > window:
        q.popleft()
    q.append(now)
    if len(_hits) > 5000:
        for k in [k for k, v in _hits.items() if not v or now - v[-1] > 3600]:
            _hits.pop(k, None)
    return len(q) <= limit


def recent_hits(bucket, key, window):
    q = _hits.get(f"{bucket}|{key}")
    if not q:
        return 0
    now = time.monotonic()
    while q and now - q[0] > window:
        q.popleft()
    return len(q)


def client_source(req):
    return f"{req.client.host if req.client else ''}|{req.headers.get('x-real-ip', '')}"


def bearer(req):
    value = req.headers.get("authorization", "")
    return value[7:].strip() if value[:7].lower() == "bearer " else ""


def user_dict(row):
    u = {k: row[k] for k in USER_COLUMNS.split(",")}
    u["show_in_leaderboard"] = bool(u["show_in_leaderboard"])
    u["share_roi"] = bool(u["share_roi"])
    return u


def authenticate(req):
    """返回 (用户, 方式)；方式为 api_key / ingest / session。无有效凭据时用户为 None。"""
    token = bearer(req)
    with connect() as db:
        if token:
            if KEY and secrets.compare_digest(token.encode(), KEY.encode()):
                row = db.execute(
                    f"select {USER_COLUMNS} from users where id=?", (ADMIN_ID,)
                ).fetchone()
                return (user_dict(row) if row else None), "api_key"
            row = db.execute(
                f"select {USER_COLUMNS} from users where ingest_token=?", (token,)
            ).fetchone()
            return (user_dict(row) if row else None), "ingest"
        cookie = req.cookies.get(accounts.SESSION_COOKIE, "")
        if not cookie:
            return None, "session"
        row = db.execute(
            f"select {', '.join('u.' + c for c in USER_COLUMNS.split(','))} from user_sessions s"
            " join users u on u.id=s.user_id where s.session_token_hash=? and s.expires_at>?",
            (accounts.token_digest(cookie), iso(datetime.now(UTC))),
        ).fetchone()
        return (user_dict(row) if row else None), "session"


def csrf_ok(req):
    return req.headers.get(accounts.CSRF_HEADER, "").lower() == accounts.CSRF_VALUE


def reject(status, detail):
    return JSONResponse(
        {"detail": detail}, status, headers={"Cache-Control": "no-store"}
    )


@app.middleware("http")
async def auth(req: Request, call_next):
    path = req.url.path
    if (
        req.method in ("POST", "PUT", "PATCH")
        and req.headers.get("content-type", "").split(";")[0] != "application/json"
    ):
        return reject(415, "JSON required")
    if path.startswith("/api/"):
        unsafe = req.method not in ("GET", "HEAD", "OPTIONS")
        if path in OPEN_PATHS:
            if unsafe and path != LB_PUBLIC_PATH and not csrf_ok(req):
                return reject(403, "缺少请求来源校验头")
            return await call_next(req)
        user, via = await asyncio.to_thread(authenticate, req)
        if user is None:
            return reject(401, "未登录或登录已过期")
        if path in TOKEN_PATHS:
            if via == "session":
                return reject(401, "上报接口需要采集令牌")
        elif via == "ingest":
            return reject(403, "采集令牌只能用于上报数据")
        elif via == "session" and unsafe and not csrf_ok(req):
            return reject(403, "缺少请求来源校验头")
        req.state.user = user
        req.state.via = via
    return await call_next(req)


def current_user(req: Request) -> dict:
    return req.state.user


def admin_user(user: Annotated[dict, Depends(current_user)]) -> dict:
    if user["role"] != "admin":
        raise HTTPException(403, "需要管理员权限")
    return user


Me = Annotated[dict, Depends(current_user)]
AdminMe = Annotated[dict, Depends(admin_user)]


Tool = Literal["codex", "claude_code", "deepseek_harness", "antigravity"]
Count = Annotated[int, Field(ge=0, le=10**13)]
Pct = Annotated[float, Field(ge=0, le=100)]


MAX_DURATION_MS = 24 * 3600 * 1000


def clean_duration(v):
    """耗时只接受 (0, 24h] 的有限数值；其余（缺失、负数、NaN、字符串）一律视为未知，不拒收整批。"""
    if isinstance(v, bool) or not isinstance(v, (int, float)):
        return None
    return float(v) if math.isfinite(v) and 0 < v <= MAX_DURATION_MS else None


class Event(BaseModel):
    tool: Tool
    session_id: str
    event_id: str
    project_name: str = "—"
    model: str
    timestamp: AwareDatetime
    input_tokens: Count
    output_tokens: Count
    cache_read_tokens: Count = 0
    cache_write_tokens: Count = 0
    duration_ms: float | None = None

    @field_validator("duration_ms", mode="before")
    @classmethod
    def _clean_duration(cls, v):
        return clean_duration(v)


class DurationFix(BaseModel):
    """历史耗时回填：只补齐已入库、耗时仍为空的轮次，不改动 Token、费用与时间。"""

    tool: Tool
    session_id: str
    event_id: str
    duration_ms: float | None = None

    @field_validator("duration_ms", mode="before")
    @classmethod
    def _clean_duration(cls, v):
        return clean_duration(v)


class Quota(BaseModel):
    quota_group: str = ""
    tool: Tool
    recorded_at: AwareDatetime
    window_5h_used_pct: Pct | None = None
    window_5h_resets_at: AwareDatetime | None = None
    window_7d_used_pct: Pct | None = None
    window_7d_resets_at: AwareDatetime | None = None


class Batch(BaseModel):
    machine_id: str
    os: str = "unknown"
    events: list[Event] = Field(default_factory=list, max_length=2000)
    quotas: list[Quota] = Field(default_factory=list)
    durations: list[DurationFix] = Field(default_factory=list, max_length=2000)
    last_sync_count: Count | None = None
    sync_seconds: int | None = Field(None, ge=1, le=86400)
    # 旧版采集端不带版本号：记为 NULL，网页显示「有新版本」
    collector_version: (
        Annotated[str, StringConstraints(pattern=r"^[0-9A-Za-z.+-]{1,32}$")] | None
    ) = None


def refresh_time(db, uid):
    r = db.execute(
        "select value from settings where user_id=? and key='refresh'", (uid,)
    ).fetchone()
    return r[0] if r else 0


def scope(uid):
    """事件 / 额度快照主键的用户前缀：管理员沿用旧格式（历史主键不变），其他用户的主键各自独立，互不覆盖。"""
    return "" if uid == ADMIN_ID else f"u{uid}:"


@app.post("/api/ingest")
def ingest(b: Batch, user: Me):
    uid = user["id"]
    events = [item for item in b.events if not is_auto_review(item.model)]
    synced = len(events)
    if b.last_sync_count is not None:
        # Older agents include ignored events in the scan-wide count.
        synced = max(0, b.last_sync_count - (len(b.events) - len(events)))
    with connect() as db:
        db.execute(
            "insert or replace into agent_heartbeats"
            "(user_id,machine_id,os,last_seen_at,last_sync_count,status,collector_version)"
            " values(?,?,?,?,?,?,?)",
            (
                uid,
                b.machine_id,
                b.os,
                iso(time.time()),
                synced,
                "online",
                b.collector_version,
            ),
        )
        if b.sync_seconds:
            db.execute(
                "insert or replace into agent_intervals(user_id,machine_id,seconds) values(?,?,?)",
                (uid, b.machine_id, b.sync_seconds),
            )
        book = pricing.prices(db) if events else {}
        for item in events:
            e = item.model_dump()
            e["timestamp"] = iso(item.timestamp)
            # Forked project logs can repeat an assistant message under another session.
            if item.tool == "claude_code":
                existing = db.execute(
                    "select session_id from usage_events where user_id=? and tool='claude_code' and event_id=?",
                    (uid, item.event_id),
                ).fetchone()
                if existing:
                    e["session_id"] = existing[0]
            key = event_uid(item.tool, e["session_id"], item.event_id, uid)
            tier, cost = pricing.quote(book, e)
            # 旧版采集端不上报耗时：重复上报时保留已有的耗时，不会被 NULL 覆盖
            db.execute(
                """insert into usage_events(id,tool,machine_id,session_id,event_id,project_name,model,timestamp,input_tokens,output_tokens,cache_read_tokens,cache_write_tokens,pricing_tier,cost_usd,duration_ms,user_id)
   values(:id,:tool,:machine,:session_id,:event_id,:project_name,:model,:timestamp,:input_tokens,:output_tokens,:cache_read_tokens,:cache_write_tokens,:tier,:cost,:duration_ms,:user_id)
   on conflict(id) do update set timestamp=excluded.timestamp,model=excluded.model,project_name=excluded.project_name,
   input_tokens=excluded.input_tokens,output_tokens=excluded.output_tokens,cache_read_tokens=excluded.cache_read_tokens,
   cache_write_tokens=excluded.cache_write_tokens,cost_usd=excluded.cost_usd,pricing_tier=excluded.pricing_tier,
   duration_ms=coalesce(excluded.duration_ms,usage_events.duration_ms)
   where excluded.timestamp>=usage_events.timestamp and usage_events.user_id=excluded.user_id""",
                dict(
                    e, id=key, machine=b.machine_id, tier=tier, cost=cost, user_id=uid
                ),
            )
        for q in b.quotas:
            stamp = iso(q.recorded_at)
            db.execute(
                "insert or replace into quota_snapshots(id,tool,machine_id,recorded_at,window_5h_used_pct,"
                "window_5h_resets_at,window_7d_used_pct,window_7d_resets_at,quota_group,user_id)"
                " values(?,?,?,?,?,?,?,?,?,?)",
                (
                    f"{scope(uid)}{q.tool}:{b.machine_id}:{stamp}:{q.quota_group}",
                    q.tool,
                    b.machine_id,
                    stamp,
                    q.window_5h_used_pct,
                    iso(q.window_5h_resets_at) if q.window_5h_resets_at else None,
                    q.window_7d_used_pct,
                    iso(q.window_7d_resets_at) if q.window_7d_resets_at else None,
                    q.quota_group,
                    uid,
                ),
            )
        for tool in sorted({item.tool for item in events}):
            align_default_plan(db, uid, tool)
        filled = fill_durations(db, uid, b.durations)
        return {
            "count": len(events),
            "refresh": refresh_time(db, uid),
            "durations": filled,
        }


def event_uid(tool, session_id, event_id, uid=ADMIN_ID):
    return hashlib.sha256(
        f"{scope(uid)}{tool}:{session_id}:{event_id}".encode()
    ).hexdigest()


def fill_durations(db, uid, fixes):
    """非破坏性回填：只写入耗时为空的已有轮次；找不到的轮次直接跳过。"""
    filled = 0
    for f in fixes:
        if f.duration_ms is None:
            continue
        if f.tool == "claude_code":
            # 与入库时一致：分叉日志里重复的助手消息归到最早入库的会话
            row = db.execute(
                "select id from usage_events where user_id=? and tool='claude_code' and event_id=?",
                (uid, f.event_id),
            ).fetchone()
            key = row[0] if row else None
        else:
            key = event_uid(f.tool, f.session_id, f.event_id, uid)
        if key:
            filled += db.execute(
                "update usage_events set duration_ms=? where id=? and user_id=? and duration_ms is null",
                (f.duration_ms, key, uid),
            ).rowcount
    return filled


@app.post("/api/refresh")
def refresh(user: Me):
    uid = user["id"]
    with connect() as db:
        db.execute("begin immediate")
        now = time.time()
        if now - refresh_time(db, uid) < 300:
            raise HTTPException(429, "冷却中")
        db.execute(
            "insert or replace into settings(user_id,key,value) values(?,'refresh',?)",
            (uid, now),
        )
        return {"next_at": now + 300}


@app.get("/api/pricing")
def get_prices(user: Me):
    # 价表全站共享（只读）；模型列表只列当前用户自己用过的（管理员看全站）
    with connect() as db:
        book = pricing.prices(db)
        if user["role"] == "admin":
            rows = db.execute("select distinct model from usage_events")
        else:
            rows = db.execute(
                "select distinct model from usage_events where user_id=?", (user["id"],)
            )
        return {
            "prices": book,
            "models": [r[0] for r in rows],
            "editable": user["role"] == "admin",
        }


@app.post("/api/pricing")
def price(p: pricing.Price, _: AdminMe):
    with connect() as db:
        pricing.put(db, p)
        if not pricing.resolve(pricing.prices(db), p.model_pattern):
            raise HTTPException(422, "别名不存在或循环引用")
        return {"updated": pricing.recalc(db)}


@app.post("/api/recalculate")
def recalculate(_: AdminMe):
    with connect() as db:
        db.execute("begin immediate")
        return {"updated": pricing.recalc(db)}


def pool_filter(name):
    pool = name.casefold()
    if pool == "gemini models":
        return " and (model like 'gemini%' or model like 'orchestrator%')"
    if pool == "claude and gpt models":
        return " and (model like 'claude%' or model like 'gpt%')"
    return ""


def window_values(db, uid, q, now):
    result = {}
    pool = q["quota_group"]
    model_filter = pool_filter(pool)
    for k, h in (("5h", 5), ("7d", 168)):
        reset = q[f"window_{k}_resets_at"]
        pct = q[f"window_{k}_used_pct"]
        if pct is None:
            continue
        end = datetime.fromisoformat(reset) if reset else None
        expired = bool(end and now >= end)
        cost, missing = None, 0
        if expired:
            pct = cost = 0
        elif end and (not pool or model_filter):
            cost, missing = db.execute(
                "select coalesce(sum(cost_usd),0),count(*)-count(cost_usd) from usage_events"
                " where user_id=? and tool=? and timestamp between ? and ?"
                + model_filter,
                (uid, q["tool"], iso(end - timedelta(hours=h)), reset),
            ).fetchone()
        result[k] = {
            "used_percent": pct,
            "resets_at": reset,
            "expired": expired,
            "cost_usd": cost,
            "unpriced": missing,
            "estimated": cost * 100 / pct
            if pct >= 5 and cost is not None and not missing
            else None,
        }
    return result


def reset_fallback(db, uid, tool, group, values, now):
    """最新快照缺少某个窗口时，沿用最近一条带该窗口、且重置时刻已过的快照（显示为已刷新）。

    Claude 的 5 小时窗口重置后、下一次请求开始新窗口之前，官方 usage 接口不给重置时间，
    采集端无法记录这个窗口；此时旧窗口必然已经重置，剩余应为 100%。仍在窗口期内的旧值不沿用。
    """
    for k in ("5h", "7d"):
        if k in values:
            continue
        row = db.execute(
            f"select * from quota_snapshots where user_id=? and tool=? and quota_group=?"
            f" and window_{k}_used_pct is not null order by recorded_at desc limit 1",
            (uid, tool, group),
        ).fetchone()
        reset = row[f"window_{k}_resets_at"] if row else None
        if reset and datetime.fromisoformat(reset) <= now:
            values[k] = window_values(db, uid, row, now)[k]
    return values


def windows(db, uid, now, tools=("codex", "claude_code", "antigravity")):
    out = {}
    for tool in tools:
        latest = db.execute(
            "select recorded_at,machine_id from quota_snapshots where user_id=? and tool=?"
            " order by recorded_at desc limit 1",
            (uid, tool),
        ).fetchone()
        if not latest:
            continue
        current = out[tool] = dict(latest)
        groups = []
        for q in db.execute(
            "select * from quota_snapshots where user_id=? and tool=? and recorded_at=? and machine_id=?"
            " order by quota_group",
            (uid, tool, *latest),
        ):
            values = reset_fallback(
                db, uid, tool, q["quota_group"], window_values(db, uid, q, now), now
            )
            if q["quota_group"]:
                groups.append({"name": q["quota_group"], **values})
            else:
                current.update(values)
        if groups:
            groups.sort(key=lambda g: g["name"].casefold() != "gemini models")
            current["groups"] = groups
            # Preserve the single-window API for existing clients.
            current.update(groups[0])
    return out


def filters(uid, tool, machine_id, model, session_id=None):
    """WHERE 子句：始终先按 user_id 过滤，再叠加可选的工具 / 节点 / 模型 / 会话。"""
    args = {"user_id": uid}
    args.update(
        (k, v)
        for k, v in (
            ("tool", tool),
            ("machine_id", machine_id),
            ("model", model),
            ("session_id", session_id),
        )
        if v
    )
    return " where " + " and ".join(f"{k}=?" for k in args), list(args.values())


def empty():
    return dict(
        tokens=0,
        cost_usd=0,
        unpriced=0,
        events=0,
        saved=0,
        off_peak=0,
        peak=0,
        **dict.fromkeys(pricing.TOKENS, 0),
    )


def add(acc, e):
    for k in pricing.TOKENS:
        acc[k] += e[k]
        acc["tokens"] += e[k]
    acc["events"] += 1
    acc["cost_usd"] += e["cost_usd"] or 0
    acc["unpriced"] += int(e["cost_usd"] is None)
    if e["pricing_tier"] == "off_peak":
        acc["saved"] += e["cost_usd"]
        acc["off_peak"] += e["cost_usd"]
    if e["pricing_tier"] == "peak":
        acc["peak"] += e["cost_usd"]


# ───────────── 模型生成速率（tok/s） ─────────────
# 端到端口径：输出 Token ÷（请求发出 → 响应完成），含首字延迟。
# 只纳入有耗时、输出 ≥ 20 Token、单轮速率落在 0.5–2000 tok/s 的轮次，避免极短回复与异常值失真。
SPEED_MIN_OUTPUT = 20
SPEED_RANGE = (0.5, 2000.0)


def speed_sample(output_tokens, duration_ms):
    """单轮速率（tok/s）；不满足抗噪条件时返回 None。"""
    if not duration_ms or duration_ms <= 0 or (output_tokens or 0) < SPEED_MIN_OUTPUT:
        return None
    rate = output_tokens / (duration_ms / 1000)
    return rate if SPEED_RANGE[0] <= rate <= SPEED_RANGE[1] else None


class SpeedAcc:
    """按（工具, 模型）累加有效样本：加权平均 = Σ输出 ÷ Σ耗时，另给中位数与样本数。"""

    def __init__(self):
        self.groups = {}

    def add(self, e):
        rate = speed_sample(e["output_tokens"], e["duration_ms"])
        if rate is None:
            return
        g = self.groups.setdefault((e["tool"], e["model"]), [[], 0, 0.0])
        g[0].append(rate)
        g[1] += e["output_tokens"]
        g[2] += e["duration_ms"] / 1000

    def result(self):
        models = [
            {
                "tool": tool,
                "model": model,
                "rate": out / sec,
                "median": statistics.median(rates),
                "samples": len(rates),
                "output_tokens": out,
                "seconds": sec,
            }
            for (tool, model), (rates, out, sec) in self.groups.items()
            if sec > 0
        ]
        models.sort(key=lambda r: (-r["rate"], r["model"]))
        return {
            "models": models,
            "min_output_tokens": SPEED_MIN_OUTPUT,
            "rate_range": list(SPEED_RANGE),
        }


def speed_stats(rows):
    acc = SpeedAcc()
    for e in rows:
        acc.add(e)
    return acc.result()


def node_list(db, uid, now):
    heartbeats = {
        r["machine_id"]: r
        for r in db.execute(
            """
        select h.*,coalesce(i.seconds,60) as sync_seconds
        from agent_heartbeats h left join agent_intervals i
          on i.user_id=h.user_id and i.machine_id=h.machine_id
        where h.user_id=?
        order by h.machine_id
    """,
            (uid,),
        )
    }
    counts = dict(
        db.execute(
            "select machine_id,count(*) from usage_events where user_id=? group by machine_id",
            (uid,),
        )
    )
    # EXPECTED_NODES / NODE_ALIASES 是管理员在 hub.env 里的配置，只用于管理员自己的节点
    own = uid == ADMIN_ID
    aliases = NODE_ALIASES if own else {}
    nodes = []
    for machine in dict.fromkeys(
        [*(EXPECTED_NODES if own else []), *heartbeats, *counts]
    ):
        row = heartbeats.get(machine)
        last = row["last_seen_at"] if row else None
        seconds = row["sync_seconds"] if row else 60
        # Keep the offline boundary at fifteen minutes, even for slow agents.
        normal = min(3 * seconds, 900)
        age = (now - datetime.fromisoformat(last)).total_seconds() if last else None
        status = (
            "offline"
            if age is None or age > 900
            else ("delayed" if age >= normal else "online")
        )
        nodes.append(
            {
                "machine_id": machine,
                "display_name": aliases.get(machine, machine),
                "os": row["os"] if row else None,
                "last_seen_at": last,
                "last_sync_count": row["last_sync_count"] if row else 0,
                "event_count": counts.get(machine, 0),
                "sync_seconds": seconds,
                "normal_seconds": normal,
                "offline_seconds": 900,
                "status": status,
                "collector_version": row["collector_version"] if row else None,
            }
        )
    return nodes


@app.get("/api/nodes")
def nodes(user: Me):
    with connect() as db:
        db.execute("begin")
        now = datetime.now(UTC)
        return {
            "nodes": node_list(db, user["id"], now),
            "server_time": iso(now),
            "collector_latest": distribution.collector_version(),
        }


PlanName = Annotated[
    str, StringConstraints(strip_whitespace=True, min_length=1, max_length=40)
]
PlanNote = Annotated[str, StringConstraints(strip_whitespace=True, max_length=200)]


class PlanIn(BaseModel):
    plan_name: PlanName
    monthly_fee_usd: float = Field(ge=0, le=100000)
    effective_from: date
    note: PlanNote = ""

    @field_validator("effective_from")
    @classmethod
    def plausible(cls, v):
        if not date(2000, 1, 1) <= v <= date(2100, 12, 31):
            raise ValueError("生效日期超出范围")
        return v


class PlanCreate(PlanIn):
    tool: Tool


class SubscriptionUpdate(BaseModel):
    """订阅设置的统一写入口：刷新日、新增档位、删除档位可单独或组合提交。"""

    day: int | None = Field(None, ge=1, le=31, strict=True)
    plan: PlanIn | None = None
    delete_plan: int | None = Field(None, ge=1, strict=True)

    @model_validator(mode="after")
    def has_change(self):
        if self.day is None and self.plan is None and self.delete_plan is None:
            raise ValueError("需要 day、plan 或 delete_plan 之一")
        return self


# 按量计费、没有订阅额度的工具：不设订阅刷新日（固定按自然月），不参与防削减对比
METERED = ("deepseek_harness",)

POOLS = {
    "codex": [""],
    "claude_code": [""],
    "antigravity": ["Gemini Models", "Claude and GPT models"],
    "deepseek_harness": [],
}
PLAN_COLUMNS = "id,tool,plan_name,monthly_fee_usd,effective_from,note,created_at"


def billing_day(db, uid, tool):
    if tool in METERED:
        return 1
    row = db.execute(
        "select value from settings where user_id=? and key=?",
        (uid, "subscription_day:" + tool),
    ).fetchone()
    return int(row[0]) if row else 1


def save_billing_day(db, uid, tool, day):
    db.execute(
        "insert or replace into settings(user_id,key,value) values(?,?,?)",
        (uid, "subscription_day:" + tool, day),
    )


def plan_rows(db, uid, tool=None):
    where, args = (" and tool=?", (uid, tool)) if tool else ("", (uid,))
    return [
        dict(r)
        for r in db.execute(
            f"select {PLAN_COLUMNS} from subscription_plans where user_id=?{where}"
            " order by tool,effective_from,id",
            args,
        )
    ]


def add_plan(db, uid, tool, p):
    try:
        cur = db.execute(
            "insert into subscription_plans(user_id,tool,plan_name,monthly_fee_usd,effective_from,note,created_at)"
            " values(?,?,?,?,?,?,?)",
            (
                uid,
                tool,
                p.plan_name,
                p.monthly_fee_usd,
                p.effective_from.isoformat(),
                p.note,
                iso(datetime.now(UTC)),
            ),
        )
    except sqlite3.IntegrityError:
        raise HTTPException(
            409, "这一天已有档位记录，请先删除旧记录或换一个生效日期"
        ) from None
    return dict(
        db.execute(
            f"select {PLAN_COLUMNS} from subscription_plans where id=?",
            (cur.lastrowid,),
        ).fetchone()
    )


def remove_plan(db, uid, plan_id, tool=None):
    row = db.execute(
        "select tool from subscription_plans where id=? and user_id=?", (plan_id, uid)
    ).fetchone()
    if not row or (tool and row["tool"] != tool):
        raise HTTPException(404, "档位记录不存在")
    left = db.execute(
        "select count(*) from subscription_plans where user_id=? and tool=?",
        (uid, row["tool"]),
    ).fetchone()[0]
    if left <= 1:
        raise HTTPException(409, "每个工具至少保留一条档位记录")
    db.execute(
        "delete from subscription_plans where id=? and user_id=?", (plan_id, uid)
    )


def default_plan_start(db, uid, tool, now):
    first = db.execute(
        "select min(timestamp) from usage_events where user_id=? and tool=?",
        (uid, tool),
    ).fetchone()[0]
    start, _ = subscription_bounds(
        datetime.fromisoformat(first) if first else now, billing_day(db, uid, tool)
    )
    return start.date().isoformat()


def seed_plans(db, uid, now):
    """为用户的每个工具写入默认档位，生效日取最早用量所在订阅月的首日（没有用量时取当前订阅月）。"""
    for tool, (name, fee) in plans.DEFAULT_PLANS.items():
        if db.execute(
            "select 1 from subscription_plans where user_id=? and tool=? limit 1",
            (uid, tool),
        ).fetchone():
            continue
        db.execute(
            "insert into subscription_plans(user_id,tool,plan_name,monthly_fee_usd,effective_from,note,created_at)"
            " values(?,?,?,?,?,?,?)",
            (
                uid,
                tool,
                name,
                fee,
                default_plan_start(db, uid, tool, now),
                "默认档位",
                iso(now),
            ),
        )


def align_default_plan(db, uid, tool):
    """新用户注册时默认档位从当月生效；之后补传了更早的历史，就把仍是唯一一条的默认档位前移到最早用量所在月。"""
    rows = db.execute(
        "select id,effective_from,note from subscription_plans where user_id=? and tool=?",
        (uid, tool),
    ).fetchall()
    if len(rows) != 1 or rows[0]["note"] != "默认档位":
        return
    start = default_plan_start(db, uid, tool, datetime.now(UTC))
    if start < rows[0]["effective_from"]:
        db.execute(
            "update subscription_plans set effective_from=? where id=?",
            (start, rows[0]["id"]),
        )


@app.get("/api/subscriptions")
def list_plans(user: Me, tool: Tool | None = None):
    with connect() as db:
        return {"plans": plan_rows(db, user["id"], tool)}


@app.post("/api/subscriptions")
def create_plan(p: PlanCreate, user: Me):
    with connect() as db:
        return {"plan": add_plan(db, user["id"], p.tool, p)}


@app.delete("/api/subscriptions/{plan_id}")
def delete_plan(plan_id: int, user: Me):
    with connect() as db:
        remove_plan(db, user["id"], plan_id)
        return {"deleted": plan_id}


@app.get("/api/tools/{tool}/subscription")
def get_subscription(tool: Tool, user: Me):
    # 公网网关只放行这一条订阅路径，所以档位与历史对比也从这里返回。
    with connect() as db:
        db.execute("begin")
        return subscription_view(db, user["id"], tool, datetime.now(UTC))


@app.post("/api/tools/{tool}/subscription")
def set_subscription(tool: Tool, change: SubscriptionUpdate, user: Me):
    if change.day is not None and tool in METERED:
        raise HTTPException(400, "按量计费的工具没有订阅刷新日")
    uid = user["id"]
    with connect() as db:
        db.execute("begin immediate")
        if change.delete_plan is not None:
            remove_plan(db, uid, change.delete_plan, tool)
        if change.plan is not None:
            add_plan(db, uid, tool, change.plan)
        if change.day is not None:
            save_billing_day(db, uid, tool, change.day)
        return subscription_view(db, uid, tool, datetime.now(UTC))


@app.get("/api/tools/{tool}/history")
def history(tool: Tool, user: Me):
    with connect() as db:
        db.execute("begin")
        return subscription_view(db, user["id"], tool, datetime.now(UTC))


@app.get("/api/compare/subscriptions")
def compare_subscriptions(user: Me):
    with connect() as db:
        db.execute("begin")
        now = datetime.now(UTC)
        return {
            "baseline_fee": plans.BASELINE_FEE,
            "tools": [
                subscription_view(db, user["id"], t, now)["compare"] for t in POOLS
            ],
        }


def subscription_bounds(now, day):
    local = now.astimezone(TZ)

    def boundary(offset):
        year, m = divmod(local.year * 12 + local.month - 1 + offset, 12)
        d = min(day, monthrange(year, m + 1)[1])
        return datetime(year, m + 1, d, tzinfo=TZ)

    offset = -1 if local < boundary(0) else 0
    return boundary(offset), boundary(offset + 1)


def recorded_windows(db, uid, tool, pool, label, hours, start, now):
    # Select the most recent observation per reset across machines. OAuth
    # timestamps can jitter around the exact same second on successive polls.
    rows = db.execute(
        f"""select recorded_at, window_{label}_resets_at as reset,
        window_{label}_used_pct as pct from quota_snapshots
        where user_id=? and tool=? and quota_group=? and recorded_at<=?
          and window_{label}_resets_at>? and window_{label}_used_pct is not null
        order by reset desc,recorded_at desc""",
        (uid, tool, pool, iso(now), iso(start)),
    )
    distinct = []
    for row in rows:
        end = datetime.fromisoformat(row["reset"])
        if distinct and distinct[-1][0] - end <= timedelta(seconds=2):
            if row["recorded_at"] > distinct[-1][1]["recorded_at"]:
                distinct[-1] = (end, row)
        else:
            distinct.append((end, row))
    records = []
    # Later windows own any overlap. Never count a boundary event twice.
    upper = None
    for end, q in distinct:
        begin = end - timedelta(hours=hours)
        if begin > now:
            continue
        low = max(start.astimezone(UTC), begin)
        high = min(end, now)
        clipped = low > begin
        condition = "timestamp<=?"
        if upper is not None and upper <= high:
            clipped = clipped or upper < high
            high = upper
            condition = "timestamp<?"
        upper = begin
        if high < low:
            continue
        cost, missing, count = db.execute(
            "select coalesce(sum(cost_usd),0),count(*)-count(cost_usd),count(*) from usage_events"
            " where user_id=? and tool=? and timestamp>=? and "
            + condition
            + pool_filter(pool),
            (uid, tool, iso(low), iso(high)),
        ).fetchone()
        pct = q["pct"]
        records.append(
            {
                "starts_at": iso(begin),
                "resets_at": q["reset"],
                "recorded_at": q["recorded_at"],
                "used_percent": pct,
                "cost_usd": cost,
                "unpriced": missing,
                "events": count,
                "current": end > now,
                "clipped": clipped,
                "estimated": cost * 100 / pct
                if not clipped and not missing and pct >= 5
                else None,
            }
        )
    total = sum(r["cost_usd"] for r in records)
    estimates = [r["estimated"] for r in records if r["estimated"] is not None]
    return {
        "records": records,
        "count": len(records),
        "cost_usd": total,
        "average": total / len(records) if records else None,
        "unpriced": sum(r["unpriced"] for r in records),
        "estimated_count": len(estimates),
        "estimated_total": sum(estimates) if estimates else None,
        "estimated_average": sum(estimates) / len(estimates) if estimates else None,
    }


def subscription_usage(db, uid, tool, now):
    day = billing_day(db, uid, tool)
    start, end = subscription_bounds(now, day)
    total = empty()
    tiers = {}
    pools = (
        ["Gemini Models", "Claude and GPT models"] if tool == "antigravity" else [""]
    )
    groups = []
    for e in db.execute(
        "select * from usage_events where user_id=? and tool=? and timestamp between ? and ?"
        " order by timestamp",
        (uid, tool, iso(start), iso(now)),
    ):
        add(total, e)
        if tool == "deepseek_harness":
            key = e["pricing_tier"]
            if key not in tiers:
                tiers[key] = empty()
            add(tiers[key], e)
    if tool != "deepseek_harness":
        for pool in pools:
            value, missing = db.execute(
                "select coalesce(sum(cost_usd),0),count(*)-count(cost_usd) from usage_events"
                " where user_id=? and tool=? and timestamp between ? and ?"
                + pool_filter(pool),
                (uid, tool, iso(start), iso(now)),
            ).fetchone()
            groups.append(
                {
                    "name": pool,
                    "cost_usd": value,
                    "unpriced": missing,
                    "5h": recorded_windows(db, uid, tool, pool, "5h", 5, start, now),
                    "7d": recorded_windows(db, uid, tool, pool, "7d", 168, start, now),
                }
            )
    return {
        "day": day,
        "metered": tool in METERED,
        "start": start.date().isoformat(),
        "end": (end.date() - timedelta(days=1)).isoformat(),
        "next_reset": iso(end),
        "total": total,
        "groups": groups,
        "tiers": tiers,
    }


def period_sum(db, uid, tool, start, high, inclusive, pool=""):
    cmp = "<=" if inclusive else "<"
    return db.execute(
        "select count(*),coalesce(sum(cost_usd),0),count(*)-count(cost_usd),"
        "coalesce(sum(input_tokens+output_tokens+cache_read_tokens+cache_write_tokens),0)"
        f" from usage_events where user_id=? and tool=? and timestamp>=? and timestamp{cmp}?"
        + pool_filter(pool),
        (uid, tool, iso(start), iso(high)),
    ).fetchone()


def quota_rows(db, uid, tool, pool, label):
    return [
        (datetime.fromisoformat(t), datetime.fromisoformat(r), float(p))
        for t, r, p in db.execute(
            f"""select recorded_at, window_{label}_resets_at, window_{label}_used_pct
            from quota_snapshots where user_id=? and tool=? and quota_group=?
              and window_{label}_resets_at is not null and window_{label}_used_pct is not null""",
            (uid, tool, pool),
        )
    ]


def usage_between(db, uid, tool, pool):
    """返回 cost(a, b, closed)：a 之后（closed 时含 a）到 b 为止的已定价费用与覆盖率。"""
    tokens = "input_tokens+output_tokens+cache_read_tokens+cache_write_tokens"

    def cost(a, b, closed):
        value, unpriced, events, total, priced = db.execute(
            "select coalesce(sum(cost_usd),0),count(*)-count(cost_usd),count(*),"
            f"coalesce(sum({tokens}),0),"
            f"coalesce(sum(case when cost_usd is null then 0 else {tokens} end),0)"
            f" from usage_events where user_id=? and tool=? and timestamp{'>=' if closed else '>'}? and timestamp<=?"
            + pool_filter(pool),
            (uid, tool, iso(a), iso(b)),
        ).fetchone()
        ratio = priced / total if total else (0.0 if unpriced else 1.0)
        return {
            "cost": value,
            "unpriced": unpriced,
            "events": events,
            "priced_ratio": ratio,
        }

    return cost


def quota_windows(db, uid, tool, pool, label, book, now, since):
    """全部历史额度窗口（按实际结束时刻升序），已推算满额、归一化并标记异常。"""
    cost = usage_between(db, uid, tool, pool)
    found = plans.detect_resets(
        plans.cluster_windows(quota_rows(db, uid, tool, pool, label), label)
    )
    out = []
    for w in found:
        if w["start"] > now or not any(p > 0 for _, p in w["points"]):
            continue
        w["fee"] = plans.fee_for(book, w["start"].astimezone(TZ).date())
        plans.estimate(w, label, cost, since, TZ)
        plans.normalize(w)
        w["current"] = w["end"] > now
        w["observed"] = min(w["end"], now)
        w["day"] = w["observed"].astimezone(TZ).date().isoformat()
        out.append(w)
    out.sort(key=lambda w: w["observed"])
    return plans.mark_outliers(out)


def window_json(w):
    d = w["delta"]
    return {
        "start": iso(w["start"]),
        "end": iso(w["end"]),
        "reset": iso(w["reset"]),
        "current": w["current"],
        "day": w["day"],
        "used_percent": w["used_percent"],
        "snapshots": len(w["points"]),
        "fee_usd": w["fee"],
        "cost_usd": w["cost_usd"],
        "events": w["events"],
        "unpriced": w["unpriced"],
        "value": w["value"],
        "per_dollar": w["per_dollar"],
        "per_20": w["per_20"],
        "estimation_mode": w["estimation_mode"],
        "basis": w["basis"],
        "delta": d and {"from": iso(d["from"]), "to": iso(d["to"]), "pct": d["pct"]},
        "anomaly_type": w["anomaly_type"],
        "anomaly_reason": w["anomaly_reason"],
        "excluded": w["excluded"],
    }


def granular(quota):
    """细粒度序列：5h 满额按自然日、周满额按每个 7d 窗口，附宽松削减判定。"""
    groups = []
    for pool, by_label in quota.items():
        group = {"name": pool}
        for label, build in (("5h", plans.daily_points), ("7d", plans.weekly_points)):
            ws = by_label[label]
            points = build(ws)[-plans.SERIES_LIMIT[label] :]
            valued = [w for w in ws if w["value"] is not None]
            group[label] = {
                "points": [
                    {
                        **p,
                        "key": p["key"] if label == "5h" else iso(p["key"]),
                        "windows": [window_json(w) for w in p["windows"]],
                    }
                    for p in points
                ],
                "trend": {
                    "clean": plans.trend(ws, label),
                    "all": plans.trend(ws, label, include_anomalies=True),
                },
                "windows": len(ws),
                "valued": len(valued),
                "standard": sum(
                    1 for w in valued if w["estimation_mode"] == "standard"
                ),
                "approx": sum(
                    1 for w in valued if w["estimation_mode"] in plans.APPROX_MODES
                ),
                "resets": sum(1 for w in ws if w["anomaly_type"] == "mid_window_reset"),
                "outliers": sum(1 for w in ws if w["anomaly_type"] == "outlier"),
                "excluded": sum(1 for w in ws if w["excluded"]),
            }
        groups.append(group)
    return groups


def history_month(db, uid, tool, book, start, end, now, quota):
    current = end > now
    high = now if current else end
    first, stop = start.date(), end.date()
    events, cost, missing, tokens = period_sum(db, uid, tool, start, high, current)
    plan, assumed = plans.plan_for(book, first)
    fee = plans.effective_fee(book, first, stop)
    groups = []
    for pool in POOLS[tool]:
        _, pool_cost, pool_missing, _ = period_sum(
            db, uid, tool, start, high, current, pool
        )
        group = {"name": pool, "cost_usd": pool_cost, "unpriced": pool_missing}
        for label in ("5h", "7d"):
            # 窗口按实际结束时刻归入订阅月，跨月窗口完整保留
            inside = [w for w in quota[pool][label] if start <= w["observed"] < end]
            group[label] = plans.month_window_stats(inside)
        groups.append(group)
    elapsed = min(1.0, (high - start) / (end - start))
    roi = cost / fee if fee > 0 else None
    return {
        "start": first.isoformat(),
        "end": (stop - timedelta(days=1)).isoformat(),
        "next_reset": iso(end),
        "current": current,
        "days": (stop - first).days,
        "elapsed_ratio": elapsed,
        "plan": plan,
        "plan_assumed": assumed,
        "plan_changes": plans.changes_within(book, first, stop),
        "fee_usd": fee,
        "events": events,
        "tokens": tokens,
        "cost_usd": cost,
        "unpriced": missing,
        "roi": roi,
        "projected_roi": roi / elapsed
        if current and roi is not None and elapsed >= 0.1
        else None,
        "groups": groups,
    }


def subscription_history(db, uid, tool, now, book=None):
    """按当前刷新日回溯全部订阅月（时间升序），只保留有用量或额度快照的月份与当前月。

    返回 (months, quota)，quota[额度池][5h|7d] 为全部历史额度窗口。
    """
    day = billing_day(db, uid, tool)
    book = plan_rows(db, uid, tool) if book is None else book
    first_event = db.execute(
        "select min(timestamp) from usage_events where user_id=? and tool=?",
        (uid, tool),
    ).fetchone()[0]
    stamps = [
        first_event,
        db.execute(
            "select min(recorded_at) from quota_snapshots where user_id=? and tool=?",
            (uid, tool),
        ).fetchone()[0],
    ]
    since = datetime.fromisoformat(first_event) if first_event else None
    quota = {
        pool: {
            label: quota_windows(db, uid, tool, pool, label, book, now, since)
            for label in ("5h", "7d")
        }
        for pool in POOLS[tool]
    }
    first = min((datetime.fromisoformat(t) for t in stamps if t), default=now)
    cursor = min(first, now)
    months = []
    while True:
        start, end = subscription_bounds(cursor, day)
        current = end > now
        high = now if current else end
        cmp = "<=" if current else "<"
        has_data = (
            period_sum(db, uid, tool, start, high, current)[0]
            or db.execute(
                "select 1 from quota_snapshots where user_id=? and tool=? and recorded_at>=?"
                f" and recorded_at{cmp}? limit 1",
                (uid, tool, iso(start), iso(high)),
            ).fetchone()
        )
        if has_data or current:
            months.append(history_month(db, uid, tool, book, start, end, now, quota))
        if current:
            break
        cursor = end
    plans.apply_mom(months)
    plans.apply_mom(months, variant="all")
    return months, quota


def compare_row(tool, months, book, now, quota):
    """横评：当前订阅月的回本倍数、最近一个有样本月份的归一化满额，以及细粒度削减判定。"""
    current = months[-1]
    plan, _ = plans.plan_for(book, now.astimezone(TZ).date())
    groups = []
    for i, group in enumerate(current["groups"]):
        row = {"name": group["name"]}
        trends = {
            label: plans.trend(quota[group["name"]][label], label)
            for label in ("5h", "7d")
        }
        for label in ("5h", "7d"):
            pick = next(
                (
                    (m, m["groups"][i][label])
                    for m in reversed(months)
                    if m["groups"][i][label]["per_dollar"] is not None
                ),
                None,
            )
            row[label] = (
                {
                    **{
                        k: pick[1][k]
                        for k in (
                            "median",
                            "samples",
                            "normalized_samples",
                            "per_dollar",
                            "per_20",
                            "mom",
                            "nerf_warning",
                        )
                    },
                    "period_start": pick[0]["start"],
                    "current": pick[0]["current"],
                    "trend": trends[label],
                }
                if pick
                else None
            )
        groups.append(row)
    return {
        "tool": tool,
        "plan": plan,
        "start": current["start"],
        "end": current["end"],
        "fee_usd": current["fee_usd"],
        "cost_usd": current["cost_usd"],
        "roi": current["roi"],
        "projected_roi": current["projected_roi"],
        "elapsed_ratio": current["elapsed_ratio"],
        "nerf_warning": any(
            g[label] and (g[label]["nerf_warning"] or g[label]["trend"]["nerf_warning"])
            for g in groups
            for label in ("5h", "7d")
        ),
        "groups": groups,
    }


def subscription_view(db, uid, tool, now):
    book = plan_rows(db, uid, tool)
    months, quota = subscription_history(db, uid, tool, now, book)
    plan, _ = plans.plan_for(book, now.astimezone(TZ).date())
    return {
        "tool": tool,
        "day": billing_day(db, uid, tool),
        "metered": tool in METERED,
        "plans": book[::-1],
        "current_plan": plan,
        "baseline_fee": plans.BASELINE_FEE,
        "nerf_threshold": plans.NERF_THRESHOLD,
        "min_samples": plans.MIN_SAMPLES,
        "rules": plans.rules(),
        "months": months[::-1],
        "granular": granular(quota),
        "compare": compare_row(tool, months, book, now, quota),
    }


def tool_usage(db, uid, tool, machine_id, now):
    today = now.astimezone(TZ).date()
    monday = today - timedelta(days=today.weekday())
    result = {
        "selected_tool": tool,
        "date": today.isoformat(),
        "timezone": str(TZ),
        "total": empty(),
        "daily": {},
        "weekly": {},
        "monthly": {},
        "model": {},
        "week_start": monday.isoformat(),
        "week_end": (monday + timedelta(days=6)).isoformat(),
    }
    where, args = filters(uid, tool, machine_id, "")
    speed = SpeedAcc()
    for e in db.execute(
        "select * from usage_events" + where + " order by timestamp", args
    ):
        day = datetime.fromisoformat(e["timestamp"]).astimezone(TZ).date()
        add(result["total"], e)
        speed.add(e)
        for group, key in [
            ("daily", day.isoformat()),
            ("weekly", (day - timedelta(days=day.weekday())).isoformat()),
            ("monthly", day.isoformat()[:7]),
            ("model", e["model"]),
        ]:
            bucket = result[group]
            if key not in bucket:
                bucket[key] = empty()
            add(bucket[key], e)
    result.update(
        today=result["daily"].get(result["date"], empty()),
        week=result["weekly"].get(result["week_start"], empty()),
        month=result["monthly"].get(result["date"][:7], empty()),
        subscription=subscription_usage(db, uid, tool, now),
        quotas=windows(db, uid, now, (tool,)) if tool != "deepseek_harness" else {},
        refresh_at=refresh_time(db, uid) + 300,
        server_time=iso(now),
        nodes=node_list(db, uid, now),
        speed=speed.result(),
    )
    return result


@app.get("/api/tools/{tool}/detail")
def detail(tool: Tool, user: Me, machine_id: str = ""):
    with connect() as db:
        db.execute("begin")
        return tool_usage(db, user["id"], tool, machine_id, datetime.now(UTC))


@app.get("/api/summary")
def summary(user: Me, tool: str = "", machine_id: str = "", model: str = ""):
    uid = user["id"]
    now = datetime.now(UTC)
    day = now.astimezone(TZ).date().isoformat()
    where, args = filters(uid, tool, machine_id, model)
    result = {
        "timezone": str(TZ),
        "date": day,
        "total": empty(),
        "daily": {},
        "monthly": {},
        "tool": {},
        "machine_id": {},
        "model": {},
        "quota_month": {},
    }
    speed = SpeedAcc()
    with connect() as db:
        db.execute("begin")
        for e in db.execute(
            "select * from usage_events" + where + " order by timestamp", args
        ):
            d = datetime.fromisoformat(e["timestamp"]).astimezone(TZ).date().isoformat()
            add(result["total"], e)
            speed.add(e)
            for group, key in [
                ("daily", d),
                ("monthly", d[:7]),
                *((k, e[k]) for k in ("tool", "machine_id", "model")),
            ]:
                bucket = result[group]
                if key not in bucket:
                    bucket[key] = empty()
                add(bucket[key], e)
        result.update(
            today=result["daily"].get(day, empty()),
            month=result["monthly"].get(day[:7], empty()),
            quotas=windows(db, uid, now),
            refresh_at=refresh_time(db, uid) + 300,
        )
        start = now.astimezone(TZ).replace(
            day=1, hour=0, minute=0, second=0, microsecond=0
        )
        for r in db.execute(
            "select tool,sum(cost_usd),count(*)-count(cost_usd) from usage_events"
            " where user_id=? and timestamp between ? and ? group by tool",
            (uid, iso(start), iso(now)),
        ):
            result["quota_month"][r[0]] = {"cost_usd": r[1] or 0, "unpriced": r[2]}
        result.update(
            nodes=node_list(db, uid, now), server_time=iso(now), speed=speed.result()
        )
    return result


@app.get("/api/sessions")
def sessions(
    user: Me,
    tool: str = "",
    machine_id: str = "",
    model: str = "",
    session_id: str = "",
):
    where, args = filters(user["id"], tool, machine_id, model, session_id)
    with connect() as db:
        rows = db.execute(
            "select * from usage_events" + where + " order by timestamp desc", args
        )
        if session_id:
            return [dict(r) for r in rows]
        groups = {}
        for e in rows:
            key = tuple(e[k] for k in ["tool", "session_id", "machine_id", "model"])
            if key not in groups:
                groups[key] = dict(
                    empty(),
                    **{
                        k: e[k]
                        for k in [
                            "tool",
                            "session_id",
                            "machine_id",
                            "model",
                            "project_name",
                            "timestamp",
                        ]
                    },
                    tiers=[],
                )
            g = groups[key]
            add(g, e)
            if e["pricing_tier"] not in g["tiers"]:
                g["tiers"].append(e["pricing_tier"])
            g["hit_rate"] = g["cache_read_tokens"] / max(
                1, g["tokens"] - g["output_tokens"]
            )
        return list(groups.values())


# ───────────── 登录、注册与会话 ─────────────

LOGIN_LIMIT = (20, 300.0)  # 每个来源 5 分钟内最多 20 次登录请求
LOGIN_FAILS = (10, 900.0)  # 每个用户名 15 分钟内最多 10 次失败
REGISTER_LIMIT = (10, 3600.0)  # 每个来源 1 小时内最多 10 次注册请求


def issue_session(db, uid, now):
    token = accounts.new_session_token()
    db.execute("delete from user_sessions where expires_at<=?", (iso(now),))
    db.execute(
        "insert into user_sessions(session_token_hash,user_id,expires_at,created_at) values(?,?,?,?)",
        (
            accounts.token_digest(token),
            uid,
            iso(now + timedelta(days=accounts.SESSION_DAYS)),
            iso(now),
        ),
    )
    return token


def secure_request(req):
    return (
        req.headers.get("x-forwarded-proto", "").lower() == "https"
        or req.url.scheme == "https"
    )


def set_session_cookie(response, req, token):
    response.set_cookie(
        accounts.SESSION_COOKIE,
        token,
        max_age=accounts.SESSION_DAYS * 86400,
        path=accounts.cookie_path(req.headers.get("x-forwarded-prefix", "")),
        httponly=True,
        samesite="lax",
        secure=secure_request(req),
    )


def clear_session_cookie(response, req):
    response.delete_cookie(
        accounts.SESSION_COOKIE,
        path=accounts.cookie_path(req.headers.get("x-forwarded-prefix", "")),
        httponly=True,
        samesite="lax",
        secure=secure_request(req),
    )


def get_user(db, uid):
    row = db.execute(f"select {USER_COLUMNS} from users where id=?", (uid,)).fetchone()
    return user_dict(row) if row else None


@app.post("/api/auth/login")
def login(body: accounts.LoginIn, req: Request, response: Response):
    if not rate_ok("login", client_source(req), *LOGIN_LIMIT):
        raise HTTPException(429, "登录尝试过于频繁，请稍后再试")
    name = body.username.casefold()
    if recent_hits("login-fail", name, LOGIN_FAILS[1]) >= LOGIN_FAILS[0]:
        raise HTTPException(429, "失败次数过多，请 15 分钟后再试")
    with connect() as db:
        row = db.execute(
            "select id,password_hash from users where username=?", (body.username,)
        ).fetchone()
    # 用户名不存在时也做一次同样耗时的校验，不泄露用户名是否存在
    ok = accounts.verify_password(
        body.password, row["password_hash"] if row else accounts.dummy_hash()
    )
    if not (row and ok):
        rate_ok("login-fail", name, LOGIN_FAILS[0], LOGIN_FAILS[1])
        raise HTTPException(401, "用户名或密码错误")
    _hits.pop(f"login-fail|{name}", None)
    now = datetime.now(UTC)
    with connect() as db:
        token = issue_session(db, row["id"], now)
        user = get_user(db, row["id"])
    set_session_cookie(response, req, token)
    return {"user": user}


@app.post("/api/auth/logout")
def logout(req: Request, response: Response):
    cookie = req.cookies.get(accounts.SESSION_COOKIE, "")
    if cookie:
        with connect() as db:
            db.execute(
                "delete from user_sessions where session_token_hash=?",
                (accounts.token_digest(cookie),),
            )
    clear_session_cookie(response, req)
    return {"ok": True}


@app.post("/api/auth/register")
def register(body: accounts.RegisterIn, req: Request, response: Response):
    if not rate_ok("register", client_source(req), *REGISTER_LIMIT):
        raise HTTPException(429, "注册请求过于频繁，请稍后再试")
    password_hash = accounts.hash_password(body.password)
    now = datetime.now(UTC)
    with connect() as db:
        db.execute("begin immediate")
        invite = db.execute(
            "select used_by,expires_at from invite_codes where code=?",
            (body.invite_code,),
        ).fetchone()
        if (
            invite is None
            or invite["used_by"] is not None
            or (invite["expires_at"] and invite["expires_at"] <= iso(now))
        ):
            raise HTTPException(400, "邀请码无效、已被使用或已过期")
        if db.execute(
            "select 1 from users where username=?", (body.username,)
        ).fetchone():
            raise HTTPException(409, "这个用户名已被占用")
        uid = db.execute(
            "insert into users(username,display_name,password_hash,role,ingest_token,show_in_leaderboard,share_roi,created_at)"
            " values(?,?,?,'user',?,1,1,?)",
            (
                body.username,
                body.display_name or body.username,
                password_hash,
                accounts.new_ingest_token(),
                iso(now),
            ),
        ).lastrowid
        db.execute(
            "update invite_codes set used_by=?,used_at=? where code=? and used_by is null",
            (uid, iso(now), body.invite_code),
        )
        seed_plans(db, uid, now)
        token = issue_session(db, uid, now)
        user = get_user(db, uid)
    set_session_cookie(response, req, token)
    return {"user": user}


@app.get("/api/auth/me")
def whoami(user: Me, req: Request):
    initial = user["role"] == "admin" and admin_password_file().exists()
    return {"user": user, "via": req.state.via, "initial_password": initial}


# ───────────── 个人中心 ─────────────


@app.post("/api/account/profile")
def update_profile(change: accounts.ProfileIn, user: Me):
    fields = {
        k: v
        for k, v in (
            ("display_name", change.display_name),
            ("show_in_leaderboard", change.show_in_leaderboard),
            ("share_roi", change.share_roi),
        )
        if v is not None
    }
    with connect() as db:
        if fields:
            db.execute(
                f"update users set {', '.join(k + '=?' for k in fields)} where id=?",
                (
                    *(int(v) if isinstance(v, bool) else v for v in fields.values()),
                    user["id"],
                ),
            )
        return {"user": get_user(db, user["id"])}


@app.post("/api/account/password")
def change_password(change: accounts.PasswordIn, user: Me, req: Request):
    with connect() as db:
        row = db.execute(
            "select password_hash from users where id=?", (user["id"],)
        ).fetchone()
    if not accounts.verify_password(change.current_password, row["password_hash"]):
        raise HTTPException(400, "当前密码不正确")
    password_hash = accounts.hash_password(change.new_password)
    keep = accounts.token_digest(req.cookies.get(accounts.SESSION_COOKIE, ""))
    with connect() as db:
        db.execute(
            "update users set password_hash=? where id=?", (password_hash, user["id"])
        )
        # 其他设备上的登录全部失效，只保留当前会话
        db.execute(
            "delete from user_sessions where user_id=? and session_token_hash<>?",
            (user["id"], keep),
        )
    if user["role"] == "admin":
        admin_password_file().unlink(missing_ok=True)
    return {"ok": True}


@app.get("/api/account/token")
def ingest_token(user: Me):
    with connect() as db:
        row = db.execute(
            "select ingest_token from users where id=?", (user["id"],)
        ).fetchone()
    return {"token": row["ingest_token"]}


@app.post("/api/account/token")
def reset_ingest_token(user: Me):
    token = accounts.new_ingest_token()
    with connect() as db:
        db.execute("update users set ingest_token=? where id=?", (token, user["id"]))
    return {"token": token}


# ───────────── 管理员：用户与邀请码 ─────────────


@app.get("/api/admin/users")
def list_users(_: AdminMe):
    with connect() as db:
        db.execute("begin")
        events = {
            r[0]: (r[1], r[2])
            for r in db.execute(
                "select user_id,count(*),max(timestamp) from usage_events group by user_id"
            )
        }
        seen = {
            r[0]: (r[1], r[2])
            for r in db.execute(
                "select user_id,count(*),max(last_seen_at) from agent_heartbeats group by user_id"
            )
        }
        users = []
        for r in db.execute(f"select {USER_COLUMNS} from users order by id"):
            u = user_dict(r)
            u["events"], u["last_event_at"] = events.get(u["id"], (0, None))
            u["nodes"], u["last_seen_at"] = seen.get(u["id"], (0, None))
            users.append(u)
        return {"users": users}


def invite_rows(db, now):
    out = []
    for r in db.execute(
        "select i.code,i.created_at,i.expires_at,i.used_at,u.username as used_by,c.username as created_by"
        " from invite_codes i left join users u on u.id=i.used_by left join users c on c.id=i.created_by"
        " order by i.created_at desc limit 200"
    ):
        d = dict(r)
        d["status"] = (
            "used"
            if d["used_by"]
            else (
                "expired" if d["expires_at"] and d["expires_at"] <= iso(now) else "open"
            )
        )
        out.append(d)
    return out


@app.get("/api/admin/invites")
def list_invites(_: AdminMe):
    with connect() as db:
        return {"invites": invite_rows(db, datetime.now(UTC))}


@app.post("/api/admin/invites")
def create_invite(body: accounts.InviteIn, me: AdminMe):
    now = datetime.now(UTC)
    expires = (
        iso(now + timedelta(days=body.expires_days)) if body.expires_days else None
    )
    with connect() as db:
        while True:
            code = accounts.new_invite_code()
            try:
                db.execute(
                    "insert into invite_codes(code,created_by,expires_at,created_at) values(?,?,?,?)",
                    (code, me["id"], expires, iso(now)),
                )
                break
            except sqlite3.IntegrityError:
                continue
        return {"code": code, "expires_at": expires, "invites": invite_rows(db, now)}


@app.delete("/api/admin/invites/{code}")
def revoke_invite(
    code: Annotated[str, StringConstraints(pattern=accounts.INVITE_PATTERN)],
    _: AdminMe,
):
    with connect() as db:
        row = db.execute(
            "select used_by from invite_codes where code=?", (code,)
        ).fetchone()
        if row is None:
            raise HTTPException(404, "邀请码不存在")
        if row["used_by"] is not None:
            raise HTTPException(409, "邀请码已被使用，不能作废")
        db.execute("delete from invite_codes where code=?", (code,))
        return {"revoked": code, "invites": invite_rows(db, datetime.now(UTC))}


# ───────────── 站内排行榜 ─────────────
# 汇总本站所有开启「上榜」的用户在某个自然月（Hub 时区）的用量。只返回脱敏的月度数值：昵称、
# 等效美金、Token、各工具美金与 Token、回本倍数（本人开启公开时）与最后活跃时间，不含任何明细。
# 管理员可以开启「好友免登录观看链接」：凭观看密钥（请求头 X-Room-Token）只读查看同一份榜单。

PUBLIC_LIMIT = (30, 60.0)  # 免登录榜单：每个来源 60 秒内最多 30 次（含密钥错误）
LB_TOOL = Literal["all", "codex", "claude_code", "deepseek_harness", "antigravity"]
TOKENS_SQL = "+".join(pricing.TOKENS)


def lb_config(db):
    row = db.execute(
        "select enabled,room_token,peer_id from leaderboard_config where id=1"
    ).fetchone()
    if row is None:
        db.execute(
            "insert or ignore into leaderboard_config(id,peer_id,display_name,updated_at) values(1,?,?,?)",
            (secrets.token_urlsafe(12), "站内排行榜", iso(datetime.now(UTC))),
        )
        row = db.execute(
            "select enabled,room_token,peer_id from leaderboard_config where id=1"
        ).fetchone()
    return {
        "enabled": bool(row["enabled"]),
        "token": row["room_token"],
        "salt": row["peer_id"],
    }


def lb_current(now):
    return lb.month_of(now.astimezone(TZ).date())


def lb_key(salt, uid):
    """榜单里的成员 key：不可逆的短哈希，前端只用它做列表 key 与高亮「我」。"""
    return hashlib.sha256(f"{salt}:{uid}".encode()).hexdigest()[:12]


def lb_members(db, salt, month, now, viewer=None):
    """某月榜单的全部条目：开启上榜且当月有用量的用户，外加开启上榜的查看者本人。"""
    start = lb.month_start(month, TZ)
    end = lb.month_start(lb.shift(month, 1), TZ)
    usage, active = {}, {}
    for uid, tool, cost, tokens, last in db.execute(
        f"select user_id,tool,coalesce(sum(cost_usd),0),coalesce(sum({TOKENS_SQL}),0),max(timestamp)"
        " from usage_events where timestamp>=? and timestamp<? group by user_id,tool",
        (iso(start), iso(end)),
    ):
        usage.setdefault(uid, {})[tool] = (cost, tokens)
        active[uid] = max(active.get(uid) or "", last or "") or None
    synced = dict(
        db.execute(
            "select user_id,max(last_seen_at) from agent_heartbeats group by user_id"
        )
    )
    rows = []
    for u in db.execute(
        "select id,display_name,share_roi from users where show_in_leaderboard=1 order by id"
    ).fetchall():
        uid = u["id"]
        if uid not in usage and uid != viewer:
            continue
        mine = usage.get(uid, {})
        fees = {
            t: plans.effective_fee(plan_rows(db, uid, t), start.date(), end.date())
            for t in mine
        }
        e = lb.build_entry(
            lb_key(salt, uid),
            u["display_name"],
            month,
            mine,
            fees,
            bool(u["share_roi"]),
            now,
        )
        e["updated_at"] = synced.get(uid)
        e["last_active_at"] = active.get(uid)
        rows.append(e)
    return rows


def lb_months(db, current):
    first = db.execute(
        "select min(e.timestamp) from usage_events e join users u on u.id=e.user_id"
        " where u.show_in_leaderboard=1"
    ).fetchone()[0]
    oldest = lb.shift(current, 1 - lb.HISTORY_MONTHS)
    start = (
        max(oldest, lb.month_of(datetime.fromisoformat(first).astimezone(TZ).date()))
        if first
        else current
    )
    months, m = [], current
    while m >= start:
        months.append(m)
        m = lb.shift(m, -1)
    return months


LB_FIELDS = (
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
)


def lb_out(e, me_key=None):
    out = {"key": e["peer_id"], **{k: e.get(k) for k in LB_FIELDS}}
    if me_key is not None:
        out["is_me"] = e["peer_id"] == me_key
        out["gap_to_self"] = e.get("gap_to_self")
    return out


def lb_view(db, viewer, month, sort, tool, now):
    cfg = lb_config(db)
    current = lb_current(now)
    me_key = lb_key(cfg["salt"], viewer["id"])
    rows = lb_members(db, cfg["salt"], month, now, viewer["id"])
    ranked, unranked = lb.rank(rows, sort, tool, me_key)
    admin = viewer["role"] == "admin"
    return {
        "month": month,
        "current_month": current,
        "months": lb_months(db, current),
        "sort": sort,
        "tool": tool,
        "members": len(rows),
        "entries": [lb_out(e, me_key) for e in ranked],
        "unranked": [lb_out(e, me_key) for e in unranked],
        "me": {
            "display_name": viewer["display_name"],
            "listed": viewer["show_in_leaderboard"],
            "share_roi": viewer["share_roi"],
        },
        "board": {
            "enabled": cfg["enabled"],
            "token": cfg["token"] if admin and cfg["enabled"] else None,
        }
        if admin
        else None,
        "server_time": iso(now),
        "timezone": str(TZ),
    }


@app.get("/api/leaderboard")
def get_leaderboard(
    user: Me,
    month: Annotated[str, Query(pattern=lb.MONTH_PATTERN)] | None = None,
    sort: lb.Sort = "cost",
    tool: LB_TOOL = "all",
):
    now = datetime.now(UTC)
    with connect() as db:
        db.execute("begin")
        return lb_view(db, user, month or lb_current(now), sort, tool, now)


@app.post("/api/leaderboard/config")
def set_board(c: lb.BoardConfigIn, me: AdminMe):
    now = datetime.now(UTC)
    with connect() as db:
        db.execute("begin immediate")
        cfg = lb_config(db)
        enabled = cfg["enabled"] if c.enabled is None else c.enabled
        token = cfg["token"]
        if c.regenerate_token or (enabled and not token):
            token = lb.new_token()
        db.execute(
            "update leaderboard_config set enabled=?,room_token=?,updated_at=? where id=1",
            (int(enabled), token, iso(now)),
        )
        return lb_view(db, me, lb_current(now), "cost", "all", now)


def board_denied(token):
    """免登录榜单：观看链接未开启 404，观看密钥缺失或错误 401。"""
    with connect() as db:
        cfg = lb_config(db)
    if not (cfg["enabled"] and cfg["token"]):
        return 404, "观看链接未开启"
    if not token or not secrets.compare_digest(token.encode(), cfg["token"].encode()):
        return 401, "观看密钥不正确"
    return None


def lb_public_view(month, sort, tool):
    now = datetime.now(UTC)
    with connect() as db:
        db.execute("begin")
        cfg = lb_config(db)
        current = lb_current(now)
        month = month or current
        rows = lb_members(db, cfg["salt"], month, now)
        ranked, unranked = lb.rank(rows, sort, tool)
        return {
            "month": month,
            "current_month": current,
            "months": lb_months(db, current),
            "sort": sort,
            "tool": tool,
            "members": len(rows),
            "entries": [lb_out(e) for e in ranked],
            "unranked": [lb_out(e) for e in unranked],
            "server_time": iso(now),
        }


@app.get(LB_PUBLIC_PATH)
async def leaderboard_public(
    req: Request,
    month: Annotated[str, Query(pattern=lb.MONTH_PATTERN)] | None = None,
    sort: lb.Sort = "cost",
    tool: LB_TOOL = "all",
):
    # 鉴权失败也计入限流，防止暴力猜测观看密钥
    if not rate_ok("public", client_source(req), *PUBLIC_LIMIT):
        return reject(429, "请求过于频繁，请稍后再试")
    fail = await asyncio.to_thread(
        board_denied, req.headers.get("x-room-token", "").strip()
    )
    if fail:
        return reject(*fail)
    return await asyncio.to_thread(lb_public_view, month, sort, tool)


# ───────────── 采集端分发（免登录、只读、无密钥） ─────────────
COLLECTOR_LIMIT = (60, 60.0)  # 每个来源 60 秒内最多 60 次


def collector_rate(req):
    if not rate_ok("collector", client_source(req), *COLLECTOR_LIMIT):
        raise HTTPException(429, "请求过于频繁，请稍后再试")


DIST_HEADERS = {"Cache-Control": "no-store", "X-Content-Type-Options": "nosniff"}


@app.api_route("/api/collector/version", methods=["GET", "HEAD"])
def collector_latest(req: Request):
    collector_rate(req)
    b = distribution.build_bundle()
    body = {k: b[k] for k in ("version", "build", "sha256", "size", "files")}
    return JSONResponse(body, headers=DIST_HEADERS)


@app.api_route("/api/collector/bundle.zip", methods=["GET", "HEAD"])
def collector_bundle(req: Request):
    collector_rate(req)
    b = distribution.build_bundle()
    return Response(
        b["zip"],
        media_type="application/zip",
        headers={
            **DIST_HEADERS,
            "Content-Disposition": 'attachment; filename="collector-bundle.zip"',
            "X-Collector-Version": b["version"],
            "X-Content-SHA256": b["sha256"],
        },
    )


def install_script(req, name):
    collector_rate(req)
    base = distribution.public_base(
        req.headers, req.url.scheme, req.headers.get("host", "")
    )
    return PlainTextResponse(
        distribution.render_script(name, base),
        media_type="text/plain; charset=utf-8",
        headers=DIST_HEADERS,
    )


@app.api_route("/api/collector/install.ps1", methods=["GET", "HEAD"])
def collector_install_ps1(req: Request):
    return install_script(req, "install.ps1")


@app.api_route("/api/collector/install.sh", methods=["GET", "HEAD"])
def collector_install_sh(req: Request):
    return install_script(req, "install.sh")


@app.get("/board", include_in_schema=False)
def board_page():
    """免登录只读榜单页：与主界面同一份前端，按路径进入只读模式；数据仍需观看密钥。"""
    return FileResponse(
        ROOT / "static/index.html", headers={"Cache-Control": "no-store"}
    )


# ───────────── 命令行：找回密码与删除用户 ─────────────


def cli(argv):
    """python hub.py passwd <用户名>：交互式重设密码；python hub.py delete-user <用户名> [--yes]：删除用户及其全部数据。"""
    import getpass

    if len(argv) < 2 or argv[0] not in ("passwd", "delete-user"):
        raise SystemExit(cli.__doc__)
    name = argv[1]
    with connect() as db:
        row = db.execute(
            "select id,role from users where username=?", (name,)
        ).fetchone()
    if row is None:
        raise SystemExit(f"没有用户 {name}")
    if argv[0] == "passwd":
        first = getpass.getpass("新密码：")
        if first != getpass.getpass("再输入一次："):
            raise SystemExit("两次输入不一致")
        if not accounts.PASSWORD_MIN <= len(first) <= accounts.PASSWORD_MAX:
            raise SystemExit("密码长度需为 8–128 位")
        with connect() as db:
            db.execute(
                "update users set password_hash=? where id=?",
                (accounts.hash_password(first), row["id"]),
            )
            db.execute("delete from user_sessions where user_id=?", (row["id"],))
        if row["id"] == ADMIN_ID:
            admin_password_file().unlink(missing_ok=True)
        print(f"已重设 {name} 的密码，该用户的所有登录已失效。")
        return
    if row["id"] == ADMIN_ID:
        raise SystemExit("不能删除初始管理员")
    if (
        "--yes" not in argv
        and input(f"删除用户 {name} 及其全部用量数据？输入 yes 确认：") != "yes"
    ):
        raise SystemExit("已取消")
    with connect() as db:
        db.execute("begin immediate")
        counts = {
            t: db.execute(f"delete from {t} where user_id=?", (row["id"],)).rowcount
            for t in (
                "usage_events",
                "quota_snapshots",
                "agent_heartbeats",
                "agent_intervals",
                "settings",
                "subscription_plans",
                "user_sessions",
            )
        }
        counts["invite_codes"] = db.execute(
            "delete from invite_codes where used_by=? or created_by=?",
            (row["id"], row["id"]),
        ).rowcount
        db.execute("delete from users where id=?", (row["id"],))
    print(f"已删除用户 {name}：", ", ".join(f"{k} {v}" for k, v in counts.items()))


app.mount("/", StaticFiles(directory=ROOT / "static", html=True))
if __name__ == "__main__":
    import sys

    if len(sys.argv) > 1:
        cli(sys.argv[1:])
        raise SystemExit
    import uvicorn

    uvicorn.run(
        app, host=os.getenv("HOST", "127.0.0.1"), port=int(os.getenv("PORT", "18765"))
    )
