import asyncio
import hashlib
import json
import logging
import math
import os
import secrets
import sqlite3
import statistics
import time
import urllib.error
import urllib.request
from calendar import monthrange
from collections import deque
from contextlib import asynccontextmanager, contextmanager, suppress
from datetime import UTC, date, datetime, timedelta
from pathlib import Path
from typing import Annotated, Literal
from zoneinfo import ZoneInfo

from fastapi import FastAPI, HTTPException, Query, Request
from fastapi.responses import FileResponse, JSONResponse
from fastapi.staticfiles import StaticFiles
from pydantic import (
    AwareDatetime,
    BaseModel,
    Field,
    StringConstraints,
    ValidationError,
    field_validator,
    model_validator,
)
from tzlocal import get_localzone

import leaderboard as lb
import plans
import pricing
from adapters import is_auto_review, iso

ROOT = Path(__file__).resolve().parent
DB = Path(os.getenv("DB_FILE", ROOT / "runtime/hub.db"))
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


@asynccontextmanager
async def lifespan(app):
    DB.parent.mkdir(exist_ok=True, parents=True)
    with connect() as db:
        db.executescript((ROOT / "schema.sql").read_text())
        if "quota_group" not in {
            r["name"] for r in db.execute("pragma table_info(quota_snapshots)")
        }:
            db.execute(
                "alter table quota_snapshots add column quota_group text not null default ''"
            )
        # 单轮生成耗时（毫秒，可空）：旧库平滑加列，历史行保持 NULL，不丢数据
        if "duration_ms" not in {
            r["name"] for r in db.execute("pragma table_info(usage_events)")
        }:
            db.execute("alter table usage_events add column duration_ms real")
        pricing.init_prices(db)
        seed_plans(db, datetime.now(UTC))
        lb_config(db)
    tasks = []
    if os.getenv("SYNC_PRICES", "1") != "0":
        tasks.append(asyncio.create_task(daily()))
    if os.getenv("LEADERBOARD_SYNC", "1") != "0":
        tasks.append(asyncio.create_task(leaderboard_loop()))
    yield
    for task in tasks:
        task.cancel()
        with suppress(asyncio.CancelledError):
            await task


app = FastAPI(lifespan=lifespan, docs_url=None, redoc_url=None, openapi_url=None)


# 只认房间密钥（在接口内校验）、不接受也不需要 API_KEY 的接口：联机同步与访客只读榜单
LB_PUBLIC_PATH = "/api/leaderboard/public"
ROOM_PATHS = (lb.SYNC_PATH, LB_PUBLIC_PATH)


@app.middleware("http")
async def auth(req: Request, call_next):
    if (
        req.url.path.startswith("/api/")
        and req.url.path not in ROOM_PATHS
        and KEY
        and not secrets.compare_digest(
            req.headers.get("authorization", "").encode(), ("Bearer " + KEY).encode()
        )
    ):
        return JSONResponse({"detail": "Unauthorized"}, 401)
    if (
        req.method == "POST"
        and req.headers.get("content-type", "").split(";")[0] != "application/json"
    ):
        return JSONResponse({"detail": "JSON required"}, 415)
    return await call_next(req)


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


def refresh_time(db):
    r = db.execute("select value from settings where key='refresh'").fetchone()
    return r[0] if r else 0


@app.post("/api/ingest")
def ingest(b: Batch):
    events = [item for item in b.events if not is_auto_review(item.model)]
    synced = len(events)
    if b.last_sync_count is not None:
        # Older agents include ignored events in the scan-wide count.
        synced = max(0, b.last_sync_count - (len(b.events) - len(events)))
    with connect() as db:
        db.execute(
            "insert or replace into agent_heartbeats values(?,?,?,?,?)",
            (
                b.machine_id,
                b.os,
                iso(time.time()),
                synced,
                "online",
            ),
        )
        if b.sync_seconds:
            db.execute(
                "insert or replace into agent_intervals values(?,?)",
                (b.machine_id, b.sync_seconds),
            )
        book = pricing.prices(db) if events else {}
        for item in events:
            e = item.model_dump()
            e["timestamp"] = iso(item.timestamp)
            # Forked project logs can repeat an assistant message under another session.
            if item.tool == "claude_code":
                existing = db.execute(
                    "select session_id from usage_events where tool='claude_code' and event_id=?",
                    (item.event_id,),
                ).fetchone()
                if existing:
                    e["session_id"] = existing[0]
            uid = event_uid(item.tool, e["session_id"], item.event_id)
            tier, cost = pricing.quote(book, e)
            # 旧版采集端不上报耗时：重复上报时保留已有的耗时，不会被 NULL 覆盖
            db.execute(
                """insert into usage_events(id,tool,machine_id,session_id,event_id,project_name,model,timestamp,input_tokens,output_tokens,cache_read_tokens,cache_write_tokens,pricing_tier,cost_usd,duration_ms)
   values(:id,:tool,:machine,:session_id,:event_id,:project_name,:model,:timestamp,:input_tokens,:output_tokens,:cache_read_tokens,:cache_write_tokens,:tier,:cost,:duration_ms)
   on conflict(id) do update set timestamp=excluded.timestamp,model=excluded.model,project_name=excluded.project_name,
   input_tokens=excluded.input_tokens,output_tokens=excluded.output_tokens,cache_read_tokens=excluded.cache_read_tokens,
   cache_write_tokens=excluded.cache_write_tokens,cost_usd=excluded.cost_usd,pricing_tier=excluded.pricing_tier,
   duration_ms=coalesce(excluded.duration_ms,usage_events.duration_ms)
   where excluded.timestamp>=usage_events.timestamp""",
                dict(e, id=uid, machine=b.machine_id, tier=tier, cost=cost),
            )
        for q in b.quotas:
            stamp = iso(q.recorded_at)
            db.execute(
                "insert or replace into quota_snapshots values(?,?,?,?,?,?,?,?,?)",
                (
                    f"{q.tool}:{b.machine_id}:{stamp}:{q.quota_group}",
                    q.tool,
                    b.machine_id,
                    stamp,
                    q.window_5h_used_pct,
                    iso(q.window_5h_resets_at) if q.window_5h_resets_at else None,
                    q.window_7d_used_pct,
                    iso(q.window_7d_resets_at) if q.window_7d_resets_at else None,
                    q.quota_group,
                ),
            )
        filled = fill_durations(db, b.durations)
        return {"count": len(events), "refresh": refresh_time(db), "durations": filled}


def event_uid(tool, session_id, event_id):
    return hashlib.sha256(f"{tool}:{session_id}:{event_id}".encode()).hexdigest()


def fill_durations(db, fixes):
    """非破坏性回填：只写入耗时为空的已有轮次；找不到的轮次直接跳过。"""
    filled = 0
    for f in fixes:
        if f.duration_ms is None:
            continue
        if f.tool == "claude_code":
            # 与入库时一致：分叉日志里重复的助手消息归到最早入库的会话
            row = db.execute(
                "select id from usage_events where tool='claude_code' and event_id=?",
                (f.event_id,),
            ).fetchone()
            uid = row[0] if row else None
        else:
            uid = event_uid(f.tool, f.session_id, f.event_id)
        if uid:
            filled += db.execute(
                "update usage_events set duration_ms=? where id=? and duration_ms is null",
                (f.duration_ms, uid),
            ).rowcount
    return filled


@app.post("/api/refresh")
def refresh():
    with connect() as db:
        db.execute("begin immediate")
        now = time.time()
        if now - refresh_time(db) < 300:
            raise HTTPException(429, "冷却中")
        db.execute("insert or replace into settings values('refresh',?)", (now,))
        return {"next_at": now + 300}


@app.get("/api/pricing")
def get_prices():
    with connect() as db:
        book = pricing.prices(db)
        models = [r[0] for r in db.execute("select distinct model from usage_events")]
        return {"prices": book, "models": models}


@app.post("/api/pricing")
def price(p: pricing.Price):
    with connect() as db:
        pricing.put(db, p)
        if not pricing.resolve(pricing.prices(db), p.model_pattern):
            raise HTTPException(422, "别名不存在或循环引用")
        return {"updated": pricing.recalc(db)}


@app.post("/api/recalculate")
def recalculate():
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


def window_values(db, q, now):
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
                "select coalesce(sum(cost_usd),0),count(*)-count(cost_usd) from usage_events where tool=? and timestamp between ? and ?"
                + model_filter,
                (q["tool"], iso(end - timedelta(hours=h)), reset),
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


def windows(db, now, tools=("codex", "claude_code", "antigravity")):
    out = {}
    for tool in tools:
        latest = db.execute(
            "select recorded_at,machine_id from quota_snapshots where tool=? order by recorded_at desc limit 1",
            (tool,),
        ).fetchone()
        if not latest:
            continue
        current = out[tool] = dict(latest)
        groups = []
        for q in db.execute(
            "select * from quota_snapshots where tool=? and recorded_at=? and machine_id=? order by quota_group",
            (tool, *latest),
        ):
            values = window_values(db, q, now)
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


def filters(tool, machine_id, model, session_id=None):
    args = {k: v for k, v in locals().items() if v}
    return " where " + " and ".join(f"{k}=?" for k in args) if args else "", list(
        args.values()
    )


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


def node_list(db, now):
    heartbeats = {
        r["machine_id"]: r
        for r in db.execute("""
        select h.*,coalesce(i.seconds,60) as sync_seconds
        from agent_heartbeats h left join agent_intervals i using(machine_id)
        order by h.machine_id
    """)
    }
    counts = dict(
        db.execute("select machine_id,count(*) from usage_events group by machine_id")
    )
    nodes = []
    for machine in dict.fromkeys([*EXPECTED_NODES, *heartbeats, *counts]):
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
                "display_name": NODE_ALIASES.get(machine, machine),
                "os": row["os"] if row else None,
                "last_seen_at": last,
                "last_sync_count": row["last_sync_count"] if row else 0,
                "event_count": counts.get(machine, 0),
                "sync_seconds": seconds,
                "normal_seconds": normal,
                "offline_seconds": 900,
                "status": status,
            }
        )
    return nodes


@app.get("/api/nodes")
def nodes():
    with connect() as db:
        db.execute("begin")
        now = datetime.now(UTC)
        return {"nodes": node_list(db, now), "server_time": iso(now)}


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


def billing_day(db, tool):
    if tool in METERED:
        return 1
    row = db.execute(
        "select value from settings where key=?", ("subscription_day:" + tool,)
    ).fetchone()
    return int(row[0]) if row else 1


def save_billing_day(db, tool, day):
    db.execute(
        "insert or replace into settings values(?,?)", ("subscription_day:" + tool, day)
    )


def plan_rows(db, tool=None):
    where, args = (" where tool=?", (tool,)) if tool else ("", ())
    return [
        dict(r)
        for r in db.execute(
            f"select {PLAN_COLUMNS} from subscription_plans{where} order by tool,effective_from,id",
            args,
        )
    ]


def add_plan(db, tool, p):
    try:
        cur = db.execute(
            "insert into subscription_plans(tool,plan_name,monthly_fee_usd,effective_from,note,created_at) values(?,?,?,?,?,?)",
            (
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


def remove_plan(db, plan_id, tool=None):
    row = db.execute(
        "select tool from subscription_plans where id=?", (plan_id,)
    ).fetchone()
    if not row or (tool and row["tool"] != tool):
        raise HTTPException(404, "档位记录不存在")
    left = db.execute(
        "select count(*) from subscription_plans where tool=?", (row["tool"],)
    ).fetchone()[0]
    if left <= 1:
        raise HTTPException(409, "每个工具至少保留一条档位记录")
    db.execute("delete from subscription_plans where id=?", (plan_id,))


def seed_plans(db, now):
    """首次启动时为每个工具写入默认档位，生效日取最早用量所在订阅月的首日。"""
    for tool, (name, fee) in plans.DEFAULT_PLANS.items():
        if db.execute(
            "select 1 from subscription_plans where tool=? limit 1", (tool,)
        ).fetchone():
            continue
        first = db.execute(
            "select min(timestamp) from usage_events where tool=?", (tool,)
        ).fetchone()[0]
        start, _ = subscription_bounds(
            datetime.fromisoformat(first) if first else now, billing_day(db, tool)
        )
        db.execute(
            "insert into subscription_plans(tool,plan_name,monthly_fee_usd,effective_from,note,created_at) values(?,?,?,?,?,?)",
            (tool, name, fee, start.date().isoformat(), "默认档位", iso(now)),
        )


@app.get("/api/subscriptions")
def list_plans(tool: Tool | None = None):
    with connect() as db:
        return {"plans": plan_rows(db, tool)}


@app.post("/api/subscriptions")
def create_plan(p: PlanCreate):
    with connect() as db:
        return {"plan": add_plan(db, p.tool, p)}


@app.delete("/api/subscriptions/{plan_id}")
def delete_plan(plan_id: int):
    with connect() as db:
        remove_plan(db, plan_id)
        return {"deleted": plan_id}


@app.get("/api/tools/{tool}/subscription")
def get_subscription(tool: Tool):
    # 公网网关只放行这一条订阅路径，所以档位与历史对比也从这里返回。
    with connect() as db:
        db.execute("begin")
        return subscription_view(db, tool, datetime.now(UTC))


@app.post("/api/tools/{tool}/subscription")
def set_subscription(tool: Tool, change: SubscriptionUpdate):
    if change.day is not None and tool in METERED:
        raise HTTPException(400, "按量计费的工具没有订阅刷新日")
    with connect() as db:
        db.execute("begin immediate")
        if change.delete_plan is not None:
            remove_plan(db, change.delete_plan, tool)
        if change.plan is not None:
            add_plan(db, tool, change.plan)
        if change.day is not None:
            save_billing_day(db, tool, change.day)
        return subscription_view(db, tool, datetime.now(UTC))


@app.get("/api/tools/{tool}/history")
def history(tool: Tool):
    with connect() as db:
        db.execute("begin")
        return subscription_view(db, tool, datetime.now(UTC))


@app.get("/api/compare/subscriptions")
def compare_subscriptions():
    with connect() as db:
        db.execute("begin")
        now = datetime.now(UTC)
        return {
            "baseline_fee": plans.BASELINE_FEE,
            "tools": [subscription_view(db, t, now)["compare"] for t in POOLS],
        }


def subscription_bounds(now, day):
    local = now.astimezone(TZ)

    def boundary(offset):
        year, m = divmod(local.year * 12 + local.month - 1 + offset, 12)
        d = min(day, monthrange(year, m + 1)[1])
        return datetime(year, m + 1, d, tzinfo=TZ)

    offset = -1 if local < boundary(0) else 0
    return boundary(offset), boundary(offset + 1)


def recorded_windows(db, tool, pool, label, hours, start, now):
    # Select the most recent observation per reset across machines. OAuth
    # timestamps can jitter around the exact same second on successive polls.
    rows = db.execute(
        f"""select recorded_at, window_{label}_resets_at as reset,
        window_{label}_used_pct as pct from quota_snapshots
        where tool=? and quota_group=? and recorded_at<=?
          and window_{label}_resets_at>? and window_{label}_used_pct is not null
        order by reset desc,recorded_at desc""",
        (tool, pool, iso(now), iso(start)),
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
            "select coalesce(sum(cost_usd),0),count(*)-count(cost_usd),count(*) from usage_events where tool=? and timestamp>=? and "
            + condition
            + pool_filter(pool),
            (tool, iso(low), iso(high)),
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


def subscription_usage(db, tool, now):
    day = billing_day(db, tool)
    start, end = subscription_bounds(now, day)
    total = empty()
    tiers = {}
    pools = (
        ["Gemini Models", "Claude and GPT models"] if tool == "antigravity" else [""]
    )
    groups = []
    for e in db.execute(
        "select * from usage_events where tool=? and timestamp between ? and ? order by timestamp",
        (tool, iso(start), iso(now)),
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
                "select coalesce(sum(cost_usd),0),count(*)-count(cost_usd) from usage_events where tool=? and timestamp between ? and ?"
                + pool_filter(pool),
                (tool, iso(start), iso(now)),
            ).fetchone()
            groups.append(
                {
                    "name": pool,
                    "cost_usd": value,
                    "unpriced": missing,
                    "5h": recorded_windows(db, tool, pool, "5h", 5, start, now),
                    "7d": recorded_windows(db, tool, pool, "7d", 168, start, now),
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


def period_sum(db, tool, start, high, inclusive, pool=""):
    cmp = "<=" if inclusive else "<"
    return db.execute(
        "select count(*),coalesce(sum(cost_usd),0),count(*)-count(cost_usd),"
        "coalesce(sum(input_tokens+output_tokens+cache_read_tokens+cache_write_tokens),0)"
        f" from usage_events where tool=? and timestamp>=? and timestamp{cmp}?"
        + pool_filter(pool),
        (tool, iso(start), iso(high)),
    ).fetchone()


def quota_rows(db, tool, pool, label):
    return [
        (datetime.fromisoformat(t), datetime.fromisoformat(r), float(p))
        for t, r, p in db.execute(
            f"""select recorded_at, window_{label}_resets_at, window_{label}_used_pct
            from quota_snapshots where tool=? and quota_group=?
              and window_{label}_resets_at is not null and window_{label}_used_pct is not null""",
            (tool, pool),
        )
    ]


def usage_between(db, tool, pool):
    """返回 cost(a, b, closed)：a 之后（closed 时含 a）到 b 为止的已定价费用与覆盖率。"""
    tokens = "input_tokens+output_tokens+cache_read_tokens+cache_write_tokens"

    def cost(a, b, closed):
        value, unpriced, events, total, priced = db.execute(
            "select coalesce(sum(cost_usd),0),count(*)-count(cost_usd),count(*),"
            f"coalesce(sum({tokens}),0),"
            f"coalesce(sum(case when cost_usd is null then 0 else {tokens} end),0)"
            f" from usage_events where tool=? and timestamp{'>=' if closed else '>'}? and timestamp<=?"
            + pool_filter(pool),
            (tool, iso(a), iso(b)),
        ).fetchone()
        ratio = priced / total if total else (0.0 if unpriced else 1.0)
        return {
            "cost": value,
            "unpriced": unpriced,
            "events": events,
            "priced_ratio": ratio,
        }

    return cost


def quota_windows(db, tool, pool, label, book, now, since):
    """全部历史额度窗口（按实际结束时刻升序），已推算满额、归一化并标记异常。"""
    cost = usage_between(db, tool, pool)
    found = plans.detect_resets(
        plans.cluster_windows(quota_rows(db, tool, pool, label), label)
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


def history_month(db, tool, book, start, end, now, quota):
    current = end > now
    high = now if current else end
    first, stop = start.date(), end.date()
    events, cost, missing, tokens = period_sum(db, tool, start, high, current)
    plan, assumed = plans.plan_for(book, first)
    fee = plans.effective_fee(book, first, stop)
    groups = []
    for pool in POOLS[tool]:
        _, pool_cost, pool_missing, _ = period_sum(db, tool, start, high, current, pool)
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


def subscription_history(db, tool, now, book=None):
    """按当前刷新日回溯全部订阅月（时间升序），只保留有用量或额度快照的月份与当前月。

    返回 (months, quota)，quota[额度池][5h|7d] 为全部历史额度窗口。
    """
    day = billing_day(db, tool)
    book = plan_rows(db, tool) if book is None else book
    first_event = db.execute(
        "select min(timestamp) from usage_events where tool=?", (tool,)
    ).fetchone()[0]
    stamps = [
        first_event,
        db.execute(
            "select min(recorded_at) from quota_snapshots where tool=?", (tool,)
        ).fetchone()[0],
    ]
    since = datetime.fromisoformat(first_event) if first_event else None
    quota = {
        pool: {
            label: quota_windows(db, tool, pool, label, book, now, since)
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
            period_sum(db, tool, start, high, current)[0]
            or db.execute(
                f"select 1 from quota_snapshots where tool=? and recorded_at>=? and recorded_at{cmp}? limit 1",
                (tool, iso(start), iso(high)),
            ).fetchone()
        )
        if has_data or current:
            months.append(history_month(db, tool, book, start, end, now, quota))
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


def subscription_view(db, tool, now):
    book = plan_rows(db, tool)
    months, quota = subscription_history(db, tool, now, book)
    plan, _ = plans.plan_for(book, now.astimezone(TZ).date())
    return {
        "tool": tool,
        "day": billing_day(db, tool),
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


def tool_usage(db, tool, machine_id, now):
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
    where, args = filters(tool, machine_id, "")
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
        subscription=subscription_usage(db, tool, now),
        quotas=windows(db, now, (tool,)) if tool != "deepseek_harness" else {},
        refresh_at=refresh_time(db) + 300,
        server_time=iso(now),
        nodes=node_list(db, now),
        speed=speed.result(),
    )
    return result


@app.get("/api/tools/{tool}/detail")
def detail(tool: Tool, machine_id: str = ""):
    with connect() as db:
        db.execute("begin")
        return tool_usage(db, tool, machine_id, datetime.now(UTC))


@app.get("/api/summary")
def summary(tool: str = "", machine_id: str = "", model: str = ""):
    now = datetime.now(UTC)
    day = now.astimezone(TZ).date().isoformat()
    where, args = filters(tool, machine_id, model)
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
            quotas=windows(db, now),
            refresh_at=refresh_time(db) + 300,
        )
        start = now.astimezone(TZ).replace(
            day=1, hour=0, minute=0, second=0, microsecond=0
        )
        for r in db.execute(
            "select tool,sum(cost_usd),count(*)-count(cost_usd) from usage_events where timestamp between ? and ? group by tool",
            (iso(start), iso(now)),
        ):
            result["quota_month"][r[0]] = {"cost_usd": r[1] or 0, "unpriced": r[2]}
        result.update(
            nodes=node_list(db, now), server_time=iso(now), speed=speed.result()
        )
    return result


@app.get("/api/sessions")
def sessions(
    tool: str = "", machine_id: str = "", model: str = "", session_id: str = ""
):
    where, args = filters(tool, machine_id, model, session_id)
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


# ───────────── 联机排行榜 ─────────────
# 只交换脱敏后的自然月汇总（见 leaderboard.py）。房主模式下 /api/leaderboard/sync 用房间密钥鉴权，
# 接收成员推送并返回整个房间；加入模式下本机定时把自己的汇总推送到好友的 Hub。

LB_RATE = (30, 60.0)  # 每个来源 60 秒内最多 30 次同步请求（含鉴权失败）
LB_RESPONSE_MAX = 512 * 1024
_lb_hits: dict[str, deque] = {}
LB_SYNC_ERRORS = {
    401: "房间密钥不正确",
    403: "房间已满，或对方拒绝了这名成员",
    404: "对方没有开启房间，或房间地址不对",
    409: "成员标识与房主冲突",
    413: "同步数据过大",
    415: "对方 Hub 拒绝了请求格式",
    422: "对方 Hub 拒绝了同步数据（版本可能不一致）",
    429: "同步过于频繁，请稍后再试",
}
LB_ROW = "peer_id,month,display_name,is_self,total_cost_usd,total_tokens,by_tool_json,monthly_fee_usd,roi,updated_at"
LB_TOOL = Literal["all", "codex", "claude_code", "deepseek_harness", "antigravity"]


def lb_config(db):
    row = db.execute("select * from leaderboard_config where id=1").fetchone()
    if row is None:
        pid = lb.new_peer_id()
        db.execute(
            "insert or ignore into leaderboard_config(id,peer_id,display_name,sync_interval_sec,updated_at) values(1,?,?,?,?)",
            (pid, lb.default_name(pid), lb.DEFAULT_INTERVAL, iso(datetime.now(UTC))),
        )
        row = db.execute("select * from leaderboard_config where id=1").fetchone()
    c = dict(row)
    c.pop("id")
    for k in ("enabled", "share_roi"):
        c[k] = bool(c[k])
    if c["last_sync_ok"] is not None:
        c["last_sync_ok"] = bool(c["last_sync_ok"])
    return c


def lb_current(now):
    return lb.month_of(now.astimezone(TZ).date())


def lb_upsert(db, e, is_self):
    db.execute(
        f"insert into leaderboard_entries({LB_ROW}) values(?,?,?,?,?,?,?,?,?,?) "
        "on conflict(peer_id,month) do update set display_name=excluded.display_name,is_self=excluded.is_self,"
        "total_cost_usd=excluded.total_cost_usd,total_tokens=excluded.total_tokens,by_tool_json=excluded.by_tool_json,"
        "monthly_fee_usd=excluded.monthly_fee_usd,roi=excluded.roi,updated_at=excluded.updated_at",
        (
            e["peer_id"],
            e["month"],
            e["display_name"],
            int(is_self),
            e["total_cost_usd"],
            e["total_tokens"],
            json.dumps(e["by_tool"], separators=(",", ":"), sort_keys=True),
            e["monthly_fee_usd"],
            e["roi"],
            e["updated_at"],
        ),
    )


def lb_entry(r):
    return {
        "peer_id": r["peer_id"],
        "display_name": r["display_name"],
        "month": r["month"],
        "is_self": bool(r["is_self"]),
        "total_cost_usd": r["total_cost_usd"],
        "total_tokens": r["total_tokens"],
        "by_tool": json.loads(r["by_tool_json"]),
        "monthly_fee_usd": r["monthly_fee_usd"],
        "roi": r["roi"],
        "updated_at": r["updated_at"],
    }


def lb_rows(db, months):
    marks = ",".join("?" * len(months))
    return [
        lb_entry(r)
        for r in db.execute(
            f"select {LB_ROW} from leaderboard_entries where month in ({marks}) order by month,peer_id",
            list(months),
        )
    ]


def lb_self(db, cfg, months, now):
    """按本机数据重算自己在这些自然月的汇总并写入榜单。"""
    out = lb_self_entries(db, cfg, months, now)
    for e in out:
        lb_upsert(db, e, True)
    return out


def lb_self_entries(db, cfg, months, now):
    """按本机数据计算自己在这些自然月的汇总（只读，不写库）。"""
    cols = "+".join(pricing.TOKENS)
    out = []
    for month in months:
        start = lb.month_start(month, TZ)
        end = lb.month_start(lb.shift(month, 1), TZ)
        usage = {
            r[0]: (r[1], r[2])
            for r in db.execute(
                f"select tool,coalesce(sum(cost_usd),0),coalesce(sum({cols}),0) from usage_events "
                "where timestamp>=? and timestamp<? group by tool",
                (iso(start), iso(end)),
            )
        }
        fees = {
            t: plans.effective_fee(plan_rows(db, t), start.date(), end.date())
            for t in usage
        }
        e = lb.build_entry(
            cfg["peer_id"],
            cfg["display_name"],
            month,
            usage,
            fees,
            cfg["share_roi"],
            now,
        )
        out.append(e)
    return out


def lb_months(db, current):
    first = db.execute("select min(timestamp) from usage_events").fetchone()[0]
    oldest = lb.shift(current, 1 - lb.HISTORY_MONTHS)
    start = (
        max(oldest, lb.month_of(datetime.fromisoformat(first).astimezone(TZ).date()))
        if first
        else current
    )
    months, m = set(), current
    while m >= start:
        months.add(m)
        m = lb.shift(m, -1)
    months |= {
        r[0] for r in db.execute("select distinct month from leaderboard_entries")
    }
    return sorted(months, reverse=True)


def lb_view(db, month, sort, tool, now):
    cfg = lb_config(db)
    current = lb_current(now)
    lb_self(db, cfg, sorted({month, current}), now)
    rows = lb_rows(db, [month])
    ranked, unranked = lb.rank(rows, sort, tool, cfg["peer_id"])
    return {
        "config": cfg,
        "month": month,
        "current_month": current,
        "months": lb_months(db, current),
        "sort": sort,
        "tool": tool,
        "members": len(rows),
        "entries": ranked,
        "unranked": unranked,
        "limits": {
            "max_body": lb.MAX_BODY,
            "max_peers": lb.MAX_PEERS,
            "push_months": lb.PUSH_MONTHS,
        },
        "sync_path": lb.SYNC_PATH,
        "server_time": iso(now),
        "timezone": str(TZ),
    }


def lb_remove(db, cfg, peer_id):
    if cfg["mode"] != "host":
        raise HTTPException(409, "只有房主可以移除成员")
    if peer_id == cfg["peer_id"]:
        raise HTTPException(400, "不能移除自己")
    n = db.execute(
        "delete from leaderboard_entries where peer_id=? and is_self=0", (peer_id,)
    ).rowcount
    if not n:
        raise HTTPException(404, "没有这名成员")
    return n


@app.get("/api/leaderboard")
def get_leaderboard(
    month: Annotated[str, Query(pattern=lb.MONTH_PATTERN)] | None = None,
    sort: lb.Sort = "cost",
    tool: LB_TOOL = "all",
):
    now = datetime.now(UTC)
    with connect() as db:
        db.execute("begin immediate")
        return lb_view(db, month or lb_current(now), sort, tool, now)


@app.post("/api/leaderboard/config")
def set_leaderboard(c: lb.ConfigIn):
    now = datetime.now(UTC)
    with connect() as db:
        db.execute("begin immediate")
        cfg = lb_config(db)
        if c.remove_peer is not None:
            lb_remove(db, cfg, c.remove_peer)
        new = dict(cfg)
        for k in (
            "enabled",
            "mode",
            "display_name",
            "remote_hub_url",
            "sync_interval_sec",
            "share_roi",
            "room_token",
        ):
            if getattr(c, k) is not None:
                new[k] = getattr(c, k)
        if c.regenerate_token or (
            new["mode"] == "host" and new["enabled"] and not new["room_token"]
        ):
            new["room_token"] = lb.new_token()
        if (
            KEY
            and new["room_token"]
            and secrets.compare_digest(new["room_token"].encode(), KEY.encode())
        ):
            raise HTTPException(400, "房间密钥不能与 Hub 的 API_KEY 相同")
        joining = new["mode"] == "client" and new["enabled"]
        if joining and not (new["remote_hub_url"] and new["room_token"]):
            raise HTTPException(400, "加入好友房间需要填写房间地址和房间密钥")
        moved = new["mode"] != cfg["mode"] or (
            new["mode"] == "client"
            and (
                new["remote_hub_url"] != cfg["remote_hub_url"]
                or new["room_token"] != cfg["room_token"]
            )
        )
        if moved:
            # 换了房间：旧房间的成员记录不再有效
            db.execute("delete from leaderboard_entries where is_self=0")
            new.update(last_sync_at=None, last_sync_ok=None, last_sync_error=None)
        db.execute(
            "update leaderboard_config set enabled=?,mode=?,display_name=?,room_token=?,remote_hub_url=?,"
            "sync_interval_sec=?,share_roi=?,last_sync_at=?,last_sync_ok=?,last_sync_error=?,updated_at=? where id=1",
            (
                int(new["enabled"]),
                new["mode"],
                new["display_name"],
                new["room_token"],
                new["remote_hub_url"],
                new["sync_interval_sec"],
                int(new["share_roi"]),
                new["last_sync_at"],
                new["last_sync_ok"],
                new["last_sync_error"],
                iso(now),
            ),
        )
        db.execute(
            "update leaderboard_entries set display_name=? where is_self=1",
            (new["display_name"],),
        )
    sync = None
    if joining and (c.sync_now or moved or not cfg["enabled"]):
        sync = lb_client_sync()
    elif c.sync_now:
        sync = {"ok": True, "error": None, "at": iso(now), "mode": new["mode"]}
    with connect() as db:
        db.execute("begin immediate")
        return {**lb_view(db, lb_current(now), "cost", "all", now), "sync": sync}


@app.delete("/api/leaderboard/entries/{peer_id}")
def delete_leaderboard_entry(
    peer_id: Annotated[str, StringConstraints(pattern=lb.PEER_PATTERN)],
):
    with connect() as db:
        db.execute("begin immediate")
        return {"removed": lb_remove(db, lb_config(db), peer_id)}


def lb_source(req):
    return f"{req.client.host if req.client else ''}|{req.headers.get('x-real-ip', '')}"


def lb_allow(key):
    now = time.monotonic()
    q = _lb_hits.setdefault(key, deque())
    while q and now - q[0] > LB_RATE[1]:
        q.popleft()
    if len(q) >= LB_RATE[0]:
        return False
    q.append(now)
    if len(_lb_hits) > 1000:
        for k in [k for k, v in _lb_hits.items() if not v]:
            _lb_hits.pop(k, None)
    return True


def lb_token(req):
    token = req.headers.get("x-room-token", "")
    auth = req.headers.get("authorization", "")
    if not token and auth[:7].lower() == "bearer ":
        token = auth[7:]
    return token.strip()


def lb_denied(token):
    """房主模式下校验房间密钥；返回 (状态码, 说明) 或 None。"""
    with connect() as db:
        cfg = lb_config(db)
    if not (cfg["enabled"] and cfg["mode"] == "host" and cfg["room_token"]):
        return 404, "房间未开启"
    if not token or not secrets.compare_digest(
        token.encode(), cfg["room_token"].encode()
    ):
        return 401, "房间密钥不正确"
    return None


def lb_receive(token, sync):
    now = datetime.now(UTC)
    with connect() as db:
        db.execute("begin immediate")
        cfg = lb_config(db)
        if not (
            cfg["enabled"]
            and cfg["mode"] == "host"
            and secrets.compare_digest(token.encode(), cfg["room_token"].encode())
        ):
            raise HTTPException(401, "房间密钥不正确")
        current = lb_current(now)
        peer = sync.entries[0].peer_id
        if peer == cfg["peer_id"]:
            raise HTTPException(409, "成员标识与房主冲突")
        months = sorted({e.month for e in sync.entries})
        if not all(lb.accepts(m, current) for m in months):
            raise HTTPException(422, "只接受最近 12 个月的汇总")
        known = {
            r[0] for r in db.execute("select distinct peer_id from leaderboard_entries")
        }
        if peer not in known and len(known | {cfg["peer_id"]}) >= lb.MAX_PEERS:
            raise HTTPException(403, "房间已满")
        for e in sync.entries:
            row = e.model_dump(mode="json")
            row["updated_at"] = iso(now)
            lb_upsert(db, row, False)
        lb_self(db, cfg, months, now)
        entries = [lb.public(e) for e in lb_rows(db, months)]
        return {
            "ok": True,
            "host": cfg["display_name"],
            "months": months,
            "entries": entries,
            "server_time": iso(now),
        }


@app.post(lb.SYNC_PATH)
async def leaderboard_sync(req: Request):
    if not lb_allow(lb_source(req)):
        return JSONResponse({"detail": "同步过于频繁，请稍后再试"}, 429)
    length = req.headers.get("content-length", "")
    if length and (not length.isdigit() or int(length) > lb.MAX_BODY):
        return JSONResponse({"detail": "同步数据过大"}, 413)
    token = lb_token(req)
    denied = await asyncio.to_thread(lb_denied, token)
    if denied:
        return JSONResponse({"detail": denied[1]}, denied[0])
    body = bytearray()
    async for chunk in req.stream():
        body += chunk
        if len(body) > lb.MAX_BODY:
            return JSONResponse({"detail": "同步数据过大"}, 413)
    try:
        sync = lb.parse_sync(json.loads(body))
    except ValueError as ex:
        errors = (
            [{"loc": e["loc"], "msg": e["msg"]} for e in ex.errors()]
            if isinstance(ex, ValidationError)
            else "请求体不是有效的 JSON"
        )
        return JSONResponse({"detail": errors}, 422)
    try:
        return await asyncio.to_thread(lb_receive, token, sync)
    except HTTPException as ex:
        return JSONResponse({"detail": ex.detail}, ex.status_code)


# ───────────── 访客只读榜单 ─────────────
# 好友凭房间密钥（请求头 X-Room-Token）免登录查看当月榜单。只返回昵称、名次、月度美金 / Token、
# 各工具构成、回本倍数与同步时间：不返回配置、房间密钥、月费、成员标识，也没有任何写入口。


def lb_public_entry(e, salt):
    return {
        # 成员标识只在房间内部使用，对外换成不可逆的短哈希，仅作前端列表的稳定 key
        "key": hashlib.sha256(f"{salt}:{e['peer_id']}".encode()).hexdigest()[:12],
        "display_name": e["display_name"],
        "is_host": bool(e["is_self"]),
        "month": e["month"],
        "total_cost_usd": e["total_cost_usd"],
        "total_tokens": e["total_tokens"],
        "by_tool": {
            t: {"cost_usd": v["cost_usd"], "tokens": v["tokens"]}
            for t, v in e["by_tool"].items()
            if t in lb.TOOLS
        },
        "roi": e["roi"],
        "updated_at": e["updated_at"],
        "value": e["value"],
        "rank": e["rank"],
        "gap_to_first": e.get("gap_to_first"),
    }


def lb_public_view(month, sort, tool):
    now = datetime.now(UTC)
    with connect() as db:
        db.execute("begin")
        cfg = lb_config(db)
        current = lb_current(now)
        month = month or current
        # 房主自己的汇总按本机数据实时计算，但不写库；其他成员用房间里保存的最近一次同步
        rows = [e for e in lb_rows(db, [month]) if not e["is_self"]]
        rows += [{**e, "is_self": True} for e in lb_self_entries(db, cfg, [month], now)]
        ranked, unranked = lb.rank(rows, sort, tool)
        salt = cfg["room_token"]
        return {
            "host": cfg["display_name"],
            "month": month,
            "current_month": current,
            "months": lb_months(db, current),
            "sort": sort,
            "tool": tool,
            "members": len(rows),
            "entries": [lb_public_entry(e, salt) for e in ranked],
            "unranked": [lb_public_entry(e, salt) for e in unranked],
            "server_time": iso(now),
        }


@app.get(LB_PUBLIC_PATH)
async def leaderboard_public(
    req: Request,
    month: Annotated[str, Query(pattern=lb.MONTH_PATTERN)] | None = None,
    sort: lb.Sort = "cost",
    tool: LB_TOOL = "all",
):
    # 与联机同步同级别的限流（独立计数），鉴权失败也计入，防止暴力猜测房间密钥
    if not lb_allow("public|" + lb_source(req)):
        return JSONResponse({"detail": "请求过于频繁，请稍后再试"}, 429)
    denied = await asyncio.to_thread(
        lb_denied, req.headers.get("x-room-token", "").strip()
    )
    if denied:
        return JSONResponse({"detail": denied[1]}, denied[0])
    return await asyncio.to_thread(lb_public_view, month, sort, tool)


@app.get("/board", include_in_schema=False)
def board_page():
    """访客只读榜单页：与主看板同一份前端，前端按路径进入只读模式；数据仍需房间密钥。"""
    return FileResponse(
        ROOT / "static/index.html", headers={"Cache-Control": "no-store"}
    )


class _NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, *args, **kwargs):
        return None


def room_post(url, token, body):
    """向房主的 Hub 推送本机汇总；返回 (状态码, JSON 或 None)。不跟随重定向（登录页）。"""
    req = urllib.request.Request(
        url,
        data=json.dumps(body, separators=(",", ":")).encode(),
        method="POST",
        headers={
            "Content-Type": "application/json",
            "Authorization": "Bearer " + token,
            "User-Agent": "kedu-leaderboard/1",
        },
    )
    opener = urllib.request.build_opener(_NoRedirect)
    try:
        with opener.open(req, timeout=15) as r:
            raw = r.read(LB_RESPONSE_MAX + 1)
            if len(raw) > LB_RESPONSE_MAX:
                raise ValueError("房间返回的数据过大")
            return r.status, json.loads(raw)
    except urllib.error.HTTPError as ex:
        return ex.code, None


def lb_room(data):
    """校验房主返回的房间榜单，只保留合法的脱敏记录。"""
    if not isinstance(data, dict) or not isinstance(data.get("entries"), list):
        raise TypeError("房间返回的数据格式不正确")
    months = [m for m in data.get("months", []) if lb.is_month(m)][: lb.MAX_MONTHS]
    entries = []
    for raw in data["entries"][: lb.MAX_PEERS * lb.MAX_MONTHS]:
        try:
            entries.append(lb.PeerMonth.model_validate(raw).model_dump(mode="json"))
        except ValidationError:
            continue
    return months, [e for e in entries if e["month"] in months]


def lb_client_sync():
    """加入模式：推送本机最近几个月的汇总，并用房间返回的榜单替换本地的成员记录。"""
    now = datetime.now(UTC)
    with connect() as db:
        db.execute("begin immediate")
        cfg = lb_config(db)
        if not (cfg["enabled"] and cfg["mode"] == "client"):
            return {"ok": False, "error": "未开启加入模式", "at": iso(now)}
        mine = lb_self(db, cfg, lb.recent(lb_current(now), lb.PUSH_MONTHS), now)
    error = got = None
    try:
        status, data = room_post(
            lb.sync_url(cfg["remote_hub_url"]),
            cfg["room_token"],
            {"entries": [lb.public(e) for e in mine]},
        )
        if 300 <= status < 400:
            error = "房间地址发生了跳转（可能需要登录），请使用房主提供的联机地址"
        elif status != 200:
            error = LB_SYNC_ERRORS.get(status, f"房间返回 HTTP {status}")
        else:
            got = lb_room(data)
    except (OSError, ValueError, TypeError) as ex:
        reason = getattr(ex, "reason", None) or type(ex).__name__
        error = f"无法连接房间：{str(reason)[:120]}"
    members = None
    with connect() as db:
        db.execute("begin immediate")
        cur = lb_config(db)
        same = (cur["mode"], cur["remote_hub_url"], cur["room_token"]) == (
            "client",
            cfg["remote_hub_url"],
            cfg["room_token"],
        )
        if got and same:
            months, entries = got
            for m in months:
                db.execute(
                    "delete from leaderboard_entries where month=? and is_self=0", (m,)
                )
            for e in entries:
                if e["peer_id"] != cfg["peer_id"]:
                    lb_upsert(db, e, False)
            members = len({e["peer_id"] for e in entries} | {cfg["peer_id"]})
        if same:
            db.execute(
                "update leaderboard_config set last_sync_at=?,last_sync_ok=?,last_sync_error=? where id=1",
                (iso(now), int(error is None), error),
            )
    return {"ok": error is None, "error": error, "members": members, "at": iso(now)}


def lb_due():
    with connect() as db:
        cfg = lb_config(db)
    if not (cfg["enabled"] and cfg["mode"] == "client"):
        return False
    last = cfg["last_sync_at"]
    return (
        last is None
        or (datetime.now(UTC) - datetime.fromisoformat(last)).total_seconds()
        >= cfg["sync_interval_sec"]
    )


async def leaderboard_loop():
    while True:
        await asyncio.sleep(30)
        try:
            if await asyncio.to_thread(lb_due):
                await asyncio.to_thread(lb_client_sync)
        except (OSError, ValueError, sqlite3.Error) as ex:
            logging.getLogger(__name__).warning(
                "Leaderboard sync skipped: %s", type(ex).__name__
            )


app.mount("/", StaticFiles(directory=ROOT / "static", html=True))
if __name__ == "__main__":
    import uvicorn

    host = os.getenv("HOST", "127.0.0.1")
    if host not in ("localhost", "127.0.0.1", "::1") and not KEY:
        raise SystemExit("Set API_KEY for LAN use")
    uvicorn.run(app, host=host, port=int(os.getenv("PORT", "18765")))
