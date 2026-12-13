"""站内排行榜：月度脱敏汇总的构造与排名（纯函数，不读写数据库）。

榜单只出现聚合后的月度数值：昵称、等效美金、Token、各工具的美金与 Token、回本倍数（可关闭）与最后活跃时间。
项目名、会话 ID、主机名和任何明细都不会进入榜单。
"""

import re
import secrets
from datetime import UTC, date, datetime
from typing import Annotated, Literal

from pydantic import AfterValidator, BaseModel, ConfigDict, StringConstraints

TOOLS = ("codex", "claude_code", "deepseek_harness", "antigravity")
Tool = Literal["codex", "claude_code", "deepseek_harness", "antigravity"]
Sort = Literal["cost", "roi", "tokens"]

HISTORY_MONTHS = 12  # 榜单可回看的月份数（含当月）

TOKEN_PATTERN = r"^[A-Za-z0-9_-]{16,128}$"
MONTH_PATTERN = r"^\d{4}-(0[1-9]|1[0-2])$"
CONTROL = re.compile(
    "[\\x00-\\x1f\\x7f-\\x9f\\u200b-\\u200f\\u2028-\\u202e\\u2066-\\u2069]"
)


def clean_name(v: str) -> str:
    if CONTROL.search(v):
        raise ValueError("昵称不能包含控制字符")
    return v


Name = Annotated[
    str,
    StringConstraints(strip_whitespace=True, min_length=1, max_length=24),
    AfterValidator(clean_name),
]


class BoardConfigIn(BaseModel):
    """管理员设置「好友免登录观看链接」：开关与重置观看密钥。"""

    model_config = ConfigDict(extra="forbid")
    enabled: bool | None = None
    regenerate_token: bool = False


def new_token() -> str:
    return secrets.token_urlsafe(24)


# ---------- 月份 ----------


def month_of(d: date) -> str:
    return f"{d.year:04d}-{d.month:02d}"


def shift(month: str, n: int) -> str:
    y, m = map(int, month.split("-"))
    k = y * 12 + (m - 1) + n
    return f"{k // 12:04d}-{k % 12 + 1:02d}"


def month_start(month: str, tz) -> datetime:
    y, m = map(int, month.split("-"))
    return datetime(y, m, 1, tzinfo=tz)


# ---------- 月度汇总 ----------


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
