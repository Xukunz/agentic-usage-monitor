"""联机排行榜：脱敏的月度汇总、房间同步载荷校验与排名（纯函数，不读写数据库）。

联机只交换聚合后的月度数值：成员标识、昵称、月份、等效美金、Token、各工具的美金与 Token、
月费与回本倍数（可关闭）。载荷模型禁止任何额外字段，项目名、路径、会话 ID、主机名和明细日志
都无法夹带进来。
"""

import re
import secrets
from datetime import UTC, date, datetime
from typing import Annotated, Literal
from urllib.parse import urlsplit

from pydantic import (
    AfterValidator,
    AwareDatetime,
    BaseModel,
    ConfigDict,
    Field,
    StringConstraints,
    model_validator,
)

TOOLS = ("codex", "claude_code", "deepseek_harness", "antigravity")
Tool = Literal["codex", "claude_code", "deepseek_harness", "antigravity"]
Sort = Literal["cost", "roi", "tokens"]
Mode = Literal["host", "client"]

MAX_BODY = 16 * 1024  # 单次同步请求体上限
MAX_MONTHS = 3  # 一次同步最多携带的月份
PUSH_MONTHS = 3  # 加入模式每次推送：当月及之前 2 个月
MAX_PEERS = 50  # 房间成员上限（含房主）
HISTORY_MONTHS = 12  # 房间接受的最早月份（相对房主当月）
DEFAULT_INTERVAL = 300
SYNC_PATH = "/api/leaderboard/sync"

PUBLIC_FIELDS = (
    "peer_id",
    "display_name",
    "month",
    "total_cost_usd",
    "total_tokens",
    "by_tool",
    "monthly_fee_usd",
    "roi",
    "updated_at",
)

PEER_PATTERN = r"^[A-Za-z0-9_-]{8,64}$"
TOKEN_PATTERN = r"^[A-Za-z0-9_-]{16,128}$"
MONTH_PATTERN = r"^\d{4}-(0[1-9]|1[0-2])$"
CONTROL = re.compile(
    "[\\x00-\\x1f\\x7f-\\x9f\\u200b-\\u200f\\u2028-\\u202e\\u2066-\\u2069]"
)

Money = Annotated[float, Field(ge=0, le=1e7, allow_inf_nan=False)]
Ratio = Annotated[float, Field(ge=0, le=1e5, allow_inf_nan=False)]
Count = Annotated[int, Field(ge=0, le=10**13)]
PeerId = Annotated[str, StringConstraints(pattern=PEER_PATTERN)]
Month = Annotated[str, StringConstraints(pattern=MONTH_PATTERN)]
RoomToken = Annotated[
    str, StringConstraints(strip_whitespace=True, pattern=TOKEN_PATTERN)
]


def clean_name(v: str) -> str:
    if CONTROL.search(v):
        raise ValueError("昵称不能包含控制字符")
    return v


Name = Annotated[
    str,
    StringConstraints(strip_whitespace=True, min_length=1, max_length=24),
    AfterValidator(clean_name),
]


class ToolUsage(BaseModel):
    model_config = ConfigDict(extra="forbid")
    cost_usd: Money
    tokens: Count


class PeerMonth(BaseModel):
    """一名成员一个自然月的脱敏汇总，也是联机载荷里唯一允许出现的记录形状。"""

    model_config = ConfigDict(extra="forbid")
    peer_id: PeerId
    display_name: Name
    month: Month
    total_cost_usd: Money
    total_tokens: Count
    by_tool: dict[Tool, ToolUsage] = {}
    monthly_fee_usd: Ratio | None = None
    roi: Ratio | None = None
    updated_at: AwareDatetime


class SyncIn(BaseModel):
    model_config = ConfigDict(extra="forbid")
    entries: list[PeerMonth] = Field(min_length=1, max_length=MAX_MONTHS)

    @model_validator(mode="after")
    def one_peer(self):
        if len({e.peer_id for e in self.entries}) != 1:
            raise ValueError("一次同步只能包含同一名成员")
        if len({e.month for e in self.entries}) != len(self.entries):
            raise ValueError("月份不能重复")
        return self


def is_month(v) -> bool:
    return isinstance(v, str) and re.fullmatch(MONTH_PATTERN, v) is not None


def parse_sync(data) -> SyncIn:
    """同时接受 {"entries": [...]} 与单条记录。"""
    if isinstance(data, dict) and "entries" not in data:
        data = {"entries": [data]}
    return SyncIn.model_validate(data)


def check_url(v: str) -> str:
    v = v.strip()
    if not v:
        return ""
    u = urlsplit(v)
    if u.scheme not in ("http", "https") or not u.hostname:
        raise ValueError("房间地址需以 http:// 或 https:// 开头")
    if u.username or u.password or u.query or u.fragment:
        raise ValueError("房间地址不能包含账号、查询参数或锚点")
    return v.rstrip("/")


def sync_url(base: str) -> str:
    base = base.rstrip("/")
    return base if base.endswith(SYNC_PATH) else base + SYNC_PATH


class ConfigIn(BaseModel):
    model_config = ConfigDict(extra="forbid")
    enabled: bool | None = None
    mode: Mode | None = None
    display_name: Name | None = None
    room_token: RoomToken | None = None
    regenerate_token: bool = False
    remote_hub_url: (
        Annotated[str, StringConstraints(max_length=300), AfterValidator(check_url)]
        | None
    ) = None
    sync_interval_sec: Annotated[int, Field(ge=60, le=86400)] | None = None
    share_roi: bool | None = None
    sync_now: bool = False
    remove_peer: PeerId | None = None


def new_peer_id() -> str:
    return secrets.token_urlsafe(12)


def new_token() -> str:
    return secrets.token_urlsafe(24)


def default_name(peer_id: str) -> str:
    return "玩家 " + re.sub(r"[^A-Za-z0-9]", "", peer_id)[:4].upper()


# ---------- 月份 ----------


def month_of(d: date) -> str:
    return f"{d.year:04d}-{d.month:02d}"


def shift(month: str, n: int) -> str:
    y, m = map(int, month.split("-"))
    k = y * 12 + (m - 1) + n
    return f"{k // 12:04d}-{k % 12 + 1:02d}"


def recent(month: str, n: int) -> list[str]:
    return [shift(month, -i) for i in range(n)]


def month_start(month: str, tz) -> datetime:
    y, m = map(int, month.split("-"))
    return datetime(y, m, 1, tzinfo=tz)


def accepts(month: str, current: str) -> bool:
    """房主只接受最近 12 个月到下个月（时区差）之间的月份。"""
    return shift(current, -HISTORY_MONTHS) <= month <= shift(current, 1)


# ---------- 本机汇总 ----------


def build_entry(peer_id, display_name, month, usage, fees, share_roi, now) -> dict:
    """usage: {tool: (cost_usd, tokens)}；fees: {tool: 当月加权月费}。

    回本倍数 = 有月费（> 0）且当月有用量的工具的等效美金 ÷ 这些工具的月费合计；按量计费工具不计入。
    """
    by_tool = {
        t: {"cost_usd": round(float(c or 0), 6), "tokens": int(k or 0)}
        for t, (c, k) in sorted(usage.items())
        if t in TOOLS and ((c or 0) > 0 or (k or 0) > 0)
    }
    fee = sum(fees.get(t, 0) for t in by_tool if fees.get(t, 0) > 0)
    paid_cost = sum(by_tool[t]["cost_usd"] for t in by_tool if fees.get(t, 0) > 0)
    return {
        "peer_id": peer_id,
        "display_name": display_name,
        "month": month,
        "total_cost_usd": round(sum(v["cost_usd"] for v in by_tool.values()), 6),
        "total_tokens": sum(v["tokens"] for v in by_tool.values()),
        "by_tool": by_tool,
        "monthly_fee_usd": round(fee, 2) if share_roi and fee > 0 else None,
        "roi": round(paid_cost / fee, 4) if share_roi and fee > 0 else None,
        "updated_at": now.astimezone(UTC).isoformat(timespec="seconds"),
    }


def public(e) -> dict:
    """联机载荷只含这些字段。"""
    out = {k: e[k] for k in PUBLIC_FIELDS}
    out["by_tool"] = {
        t: {"cost_usd": v["cost_usd"], "tokens": v["tokens"]}
        for t, v in e["by_tool"].items()
    }
    return out


# ---------- 排名 ----------


def metric(e, sort, tool):
    if tool != "all":
        u = e["by_tool"].get(tool)
        if not u or (u["cost_usd"] <= 0 and u["tokens"] <= 0):
            return None
    if sort == "roi":
        return e["roi"]
    if tool == "all":
        return e["total_cost_usd"] if sort == "cost" else e["total_tokens"]
    u = e["by_tool"][tool]
    return u["cost_usd"] if sort == "cost" else u["tokens"]


def rank(entries, sort="cost", tool="all", self_id=None):
    """返回 (ranked, unranked)。

    按指标降序、并列同名次；单工具筛选时只排当月用过该工具的成员；按回本倍数排序时，
    未公开月费或没有包月工具的成员不参与排名。
    """
    scored, unranked = [], []
    for e in entries:
        v = metric(e, sort, tool)
        if v is None:
            if tool == "all" or e["by_tool"].get(tool):
                unranked.append({**e, "value": None, "rank": None})
            continue
        scored.append({**e, "value": v})
    scored.sort(key=lambda e: (-e["value"], e["display_name"], e["peer_id"]))
    top = scored[0]["value"] if scored else None
    mine = next((e["value"] for e in scored if e["peer_id"] == self_id), None)
    prev, place = None, 0
    for i, e in enumerate(scored):
        if e["value"] != prev:
            place, prev = i + 1, e["value"]
        e["rank"] = place
        e["gap_to_first"] = top - e["value"]
        e["gap_to_self"] = None if mine is None else e["value"] - mine
    return scored, unranked
