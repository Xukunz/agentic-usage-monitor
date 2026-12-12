import json
import urllib.request
from datetime import UTC, datetime
from pathlib import Path

from chinese_calendar import is_holiday
from pydantic import BaseModel, ConfigDict, Field, model_validator

KINDS = ["input", "output", "cache_read", "cache_write"]
RATES = [k + "_per_1m" for k in KINDS]
TOKENS = [k + "_tokens" for k in KINDS]
URL = "https://raw.githubusercontent.com/BerriAI/litellm/main/model_prices_and_context_window.json"


class Price(BaseModel):
    model_config = ConfigDict(allow_inf_nan=False)
    model_pattern: str = Field(min_length=1, max_length=300)
    alias: str | None = None
    input_per_1m: float | None = Field(None, ge=0)
    output_per_1m: float | None = Field(None, ge=0)
    cache_read_per_1m: float | None = Field(None, ge=0)
    cache_write_per_1m: float | None = Field(None, ge=0)
    supports_peak_pricing: bool = False

    @model_validator(mode="after")
    def complete(self):
        if not self.alias and any(getattr(self, k) is None for k in RATES):
            raise ValueError("Missing rate")
        return self


def put(db, p, source="local", initial=False):
    action = (
        "do nothing"
        if initial
        else "do update set "
        + ",".join(
            k + "=excluded." + k
            for k in ["source", "alias", *RATES, "supports_peak_pricing", "updated_at"]
        )
    )
    db.execute(
        f"insert into model_pricing values(?,?,?,?,?,?,?,?,?) on conflict(model_pattern) {action}",
        (
            p.model_pattern,
            source,
            p.alias,
            *[getattr(p, k) for k in RATES],
            p.supports_peak_pricing,
            datetime.now(UTC).isoformat(),
        ),
    )


def init_prices(db):
    db.execute(
        """create table if not exists model_pricing(model_pattern text primary key,source text,alias text,input_per_1m real,output_per_1m real,cache_read_per_1m real,cache_write_per_1m real,supports_peak_pricing integer,updated_at text)"""
    )
    db.execute(
        "create table if not exists baseline as select * from model_pricing where 0"
    )
    for k, v in json.loads(
        Path(__file__).with_name("pricing_overrides.json").read_text()
    ).items():
        put(db, Price(model_pattern=k, **v), initial=True)


def download():
    with urllib.request.urlopen(URL, timeout=25) as response:
        raw = json.load(response)
    rows = []
    for model, d in raw.items():
        if not isinstance(d, dict):
            continue
        i = d.get("input_cost_per_token")
        o = d.get("output_cost_per_token")
        if i is None or o is None:
            continue
        rates = [
            i,
            o,
            d.get("cache_read_input_token_cost"),
            d.get("cache_creation_input_token_cost"),
        ]
        rows.append(
            (
                model,
                "LiteLLM",
                None,
                *[(i if v is None else v) * 1e6 for v in rates],
                0,
                datetime.now(UTC).isoformat(),
            )
        )
    if not rows:
        raise ValueError("empty pricing")
    return rows


def prices(db):
    return {
        p["model_pattern"]: dict(p)
        for p in db.execute(
            "select * from baseline union all select * from model_pricing"
        )
    }


def resolve(book, m):
    seen = set()
    while m in book and m not in seen:
        seen.add(m)
        p = book[m]
        if not p["alias"]:
            return p
        m = p["alias"]


def tier(t):
    dt = datetime.fromisoformat(t).astimezone(UTC)
    if dt.weekday() >= 5 or not (1 <= dt.hour < 4 or 6 <= dt.hour < 10):
        return "off_peak"
    try:
        return "off_peak" if is_holiday(dt.date()) else "peak"
    except NotImplementedError:
        return "unknown"


def quote(book, e):
    if not any(e[k] for k in TOKENS):
        return "standard", 0.0
    p = resolve(book, e["model"])
    if not p:
        return "standard", None
    label = tier(e["timestamp"]) if p["supports_peak_pricing"] else "standard"
    if label == "unknown":
        return label, None
    return label, sum(e[k] * p[r] for k, r in zip(TOKENS, RATES)) * (
        2 if label == "peak" else 1
    ) / 1e6


def recalc(db):
    book = prices(db)
    rows = db.execute("select * from usage_events").fetchall()
    db.executemany(
        "update usage_events set pricing_tier=?,cost_usd=? where id=?",
        ((*quote(book, row), row["id"]) for row in rows),
    )
    return len(rows)
