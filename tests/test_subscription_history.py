"""订阅档位历史：生效日期匹配、跨档位归一化、环比与疑似削减判定。"""

from datetime import date, datetime, timedelta
from zoneinfo import ZoneInfo

import pytest
from fastapi.testclient import TestClient

import adapters as a
import hub
import plans

ADMIN_KEY = "test-admin-key"  # 测试用假密钥：Bearer API_KEY 视为管理员
ADMIN_AUTH = {"Authorization": "Bearer " + ADMIN_KEY}


@pytest.fixture
def client(tmp_path, monkeypatch):
    monkeypatch.setenv("SYNC_PRICES", "0")
    monkeypatch.setattr(hub, "DB", tmp_path / "test.db")
    monkeypatch.setattr(hub, "KEY", ADMIN_KEY)
    monkeypatch.setattr(hub, "TZ", ZoneInfo("America/New_York"))
    with TestClient(hub.app, headers=ADMIN_AUTH) as c:
        r = c.post(
            "/api/pricing",
            json={
                "model_pattern": "demo",
                "input_per_1m": 1,
                "output_per_1m": 1,
                "cache_read_per_1m": 0.1,
                "cache_write_per_1m": 1,
            },
        )
        assert r.status_code == 200
        yield c


def plan(day, fee, name="Pro"):
    return {"plan_name": name, "monthly_fee_usd": fee, "effective_from": day}


def stats(n, per_dollar):
    """构造 apply_mom 需要的单个窗口统计。"""
    return {"samples": n, "normalized_samples": n, "per_dollar": per_dollar}


def month(start, five, week=None):
    return {
        "start": start,
        "groups": [{"name": "", "5h": five, "7d": week or stats(0, None)}],
    }


# ---------- 纯函数 ----------


def test_plan_matching_by_effective_date():
    book = [
        {"effective_from": "2026-03-01", "monthly_fee_usd": 20, "plan_name": "Pro"},
        {"effective_from": "2026-05-10", "monthly_fee_usd": 100, "plan_name": "Max"},
        {"effective_from": "2026-07-01", "monthly_fee_usd": 200, "plan_name": "Ultra"},
    ]
    assert plans.plan_for(book, "2026-05-09")[0]["plan_name"] == "Pro"
    assert plans.plan_for(book, date(2026, 5, 10)) == (book[1], False)
    assert plans.plan_for(book, "2026-12-31")[0]["plan_name"] == "Ultra"
    # 早于首条记录：沿用最早档位并标记为推定
    assert plans.plan_for(book, "2026-01-15") == (book[0], True)
    assert plans.plan_for([], "2026-01-15") == (None, True)
    # 订阅月内换档按覆盖天数加权：6/1–6/15 为 $100，6/16–6/30 为 $200 档
    june = [{"effective_from": "2026-06-01", "monthly_fee_usd": 100}]
    june.append({"effective_from": "2026-06-16", "monthly_fee_usd": 200})
    assert plans.effective_fee(june, "2026-06-01", "2026-07-01") == pytest.approx(150)
    assert plans.effective_fee(book, "2026-03-01", "2026-04-01") == 20
    assert [
        p["plan_name"] for p in plans.changes_within(book, "2026-05-01", "2026-06-01")
    ] == ["Max"]
    assert plans.changes_within(book, "2026-05-10", "2026-06-10") == []


def test_cross_tier_normalization_formula():
    # $20 档：满额 8、10、12 → 每 $1 0.5，折算 $20 基准档 10
    s = plans.window_stats([(8, 20), (10, 20), (12, 20)])
    assert (s["samples"], s["median"], s["mean"]) == (3, 10, 10)
    assert s["per_dollar"] == pytest.approx(10 / 20)
    assert s["per_20"] == pytest.approx(10)
    # $100 档：满额中位数 40 → 每 $1 0.4，折算 $20 为 8（原始美金更高，归一化后更低）
    s = plans.window_stats([(35, 100), (40, 100), (50, 100)])
    assert s["median"] == 40 and s["per_20"] == pytest.approx(8)
    # 期内换档：逐个样本按窗口当天的档位月费归一化后再取中位数
    s = plans.window_stats([(10, 20), (40, 100), (60, 100)])
    assert s["per_dollar"] == pytest.approx(0.5)
    # 按量计费（月费 0）不做归一化
    s = plans.window_stats([(10, 0)])
    assert s["median"] == 10 and s["per_dollar"] is None and s["per_20"] is None
    assert plans.window_stats([])["median"] is None


def test_mom_delta_and_nerf_warning():
    months = plans.apply_mom(
        [
            month("2026-01-01", stats(4, 0.50)),
            month("2026-02-01", stats(5, 0.45)),  # -10%：正常波动
            month("2026-03-01", stats(5, 0.36)),  # -20%：疑似削减
            month("2026-04-01", stats(1, 0.20)),  # 降幅大但样本不足
            month("2026-05-01", stats(3, 0.27)),  # 跳过样本不足的 4 月，对比 3 月：-25%
        ]
    )
    five = [m["groups"][0]["5h"] for m in months]
    assert five[0]["mom"] is None and not five[0]["nerf_warning"]
    assert five[1]["mom"] == pytest.approx(-0.10) and not five[1]["nerf_warning"]
    assert five[2]["mom"] == pytest.approx(-0.20) and five[2]["nerf_warning"]
    assert months[2]["nerf_warning"] and not months[1]["nerf_warning"]
    assert (
        five[3]["mom"] == pytest.approx(0.20 / 0.36 - 1) and not five[3]["nerf_warning"]
    )
    assert five[4]["mom_base"] == "2026-03-01"
    assert five[4]["mom"] == pytest.approx(-0.25) and five[4]["nerf_warning"]
    # 恰好 -15% 不算「超过」；周窗口样本门槛为 2
    edge = plans.apply_mom(
        [
            month("2026-01-01", stats(3, 0.40), stats(2, 2.0)),
            month("2026-02-01", stats(3, 0.34), stats(2, 1.6)),
        ]
    )[1]["groups"][0]
    assert edge["5h"]["mom"] == pytest.approx(-0.15) and not edge["5h"]["nerf_warning"]
    assert edge["7d"]["mom"] == pytest.approx(-0.20) and edge["7d"]["nerf_warning"]


# ---------- 接口 ----------


def test_plan_crud_and_gateway_alias(client):
    seeded = client.get("/api/subscriptions").json()["plans"]
    assert {p["tool"]: (p["plan_name"], p["monthly_fee_usd"]) for p in seeded} == {
        "codex": ("Plus", 20),
        "claude_code": ("Pro", 20),
        "antigravity": ("Pro", 20),
        "deepseek_harness": ("API 按量", 0),
    }
    r = client.post(
        "/api/subscriptions", json={"tool": "codex", **plan("2026-02-01", 100, "Max")}
    )
    assert r.status_code == 200
    max_id = r.json()["plan"]["id"]
    assert (
        client.post(
            "/api/subscriptions", json={"tool": "codex", **plan("2026-02-01", 200)}
        ).status_code
        == 409
    )
    for bad in (
        plan("2026-02-02", -1),
        plan("2026-02-02", 20, "  "),
        plan("2026-02-30", 20),
        plan("1999-12-31", 20),
        {"plan_name": "Pro", "effective_from": "2026-02-02"},
    ):
        assert (
            client.post("/api/subscriptions", json={"tool": "codex", **bad}).status_code
            == 422
        )
    assert (
        client.post(
            "/api/subscriptions", json={"tool": "nope", **plan("2026-02-02", 20)}
        ).status_code
        == 422
    )
    codex = client.get("/api/subscriptions", params={"tool": "codex"}).json()["plans"]
    assert [p["plan_name"] for p in codex] == ["Max", "Plus"]

    # 网关白名单内的订阅路径：同一接口完成刷新日、新增与删除档位
    endpoint = "/api/tools/codex/subscription"
    view = client.post(
        endpoint, json={"plan": plan("2026-03-01", 200, "Ultra"), "day": 9}
    ).json()
    assert view["day"] == 9 and [p["plan_name"] for p in view["plans"]][:2] == [
        "Plus",
        "Ultra",
    ]
    ultra = next(p for p in view["plans"] if p["plan_name"] == "Ultra")
    assert client.post(endpoint, json={}).status_code == 422
    assert (
        client.post(
            "/api/tools/claude_code/subscription", json={"delete_plan": ultra["id"]}
        ).status_code
        == 404
    )
    view = client.post(endpoint, json={"delete_plan": ultra["id"]}).json()
    assert "Ultra" not in [p["plan_name"] for p in view["plans"]]
    assert client.get(endpoint).json()["months"][0]["current"]

    assert client.delete(f"/api/subscriptions/{max_id}").json() == {"deleted": max_id}
    assert client.delete(f"/api/subscriptions/{max_id}").status_code == 404
    last = client.get("/api/subscriptions", params={"tool": "codex"}).json()["plans"]
    assert len(last) == 1
    assert client.delete(f"/api/subscriptions/{last[0]['id']}").status_code == 409


def window(end, events, pct, key):
    """一个 5 小时窗口：窗口内若干 $1 的事件，重置前 1 小时的快照记录已用比例。"""
    items = [
        {
            "tool": "codex",
            "model": "demo",
            "session_id": "s",
            "timestamp": a.iso(end - timedelta(hours=4, minutes=-10 * i)),
            "input_tokens": 1_000_000,
            "output_tokens": 0,
            "event_id": f"{key}-{i}",
        }
        for i in range(events)
    ]
    q = a.snapshot(
        "codex", end - timedelta(hours=1), {"used_percent": pct, "resets_at": end}, None
    )
    return items, [q]


def ingest(client, items, quotas):
    r = client.post(
        "/api/ingest", json={"machine_id": "node-a", "events": items, "quotas": quotas}
    )
    assert r.status_code == 200, r.text


def test_history_normalizes_across_tiers_and_flags_nerf(client):
    for body in (plan("2026-04-01", 20, "Pro"), plan("2026-05-01", 100, "Max")):
        assert client.post(
            "/api/subscriptions", json={"tool": "codex", **body}
        ).is_success
    # 4 月 $20 档：每窗 $2 用掉 20% → 满额 $10；5 月 $100 档：每窗 $4 用掉 10% → 满额 $40
    for i, (month_no, events, pct) in enumerate([(4, 2, 20)] * 3 + [(5, 4, 10)] * 3):
        end = datetime(2026, month_no, 10 + i % 3, 18, tzinfo=hub.UTC)
        ingest(client, *window(end, events, pct, f"w{i}"))
    # 3 月完全没有数据，不应出现在历史里；2 月的数据早于首条自定义档位
    ingest(client, *window(datetime(2026, 2, 12, 18, tzinfo=hub.UTC), 1, 50, "feb"))

    now = datetime(2026, 5, 20, 12, tzinfo=hub.UTC)
    with hub.connect() as db:
        view = hub.subscription_view(db, 1, "codex", now)
    months = view["months"]
    assert [m["start"] for m in months] == ["2026-05-01", "2026-04-01", "2026-02-01"]
    may, april, feb = months
    assert may["current"] and not april["current"]
    assert (may["plan"]["plan_name"], may["fee_usd"]) == ("Max", 100)
    assert (april["plan"]["plan_name"], april["fee_usd"]) == ("Pro", 20)
    assert feb["plan"]["plan_name"] == "Pro" and feb["plan_assumed"]
    assert april["cost_usd"] == pytest.approx(6) and april["roi"] == pytest.approx(0.3)
    assert may["cost_usd"] == pytest.approx(12) and may["roi"] == pytest.approx(0.12)
    assert may["tokens"] == 12_000_000 and may["events"] == 12

    a5, m5 = april["groups"][0]["5h"], may["groups"][0]["5h"]
    assert (a5["samples"], a5["median"], a5["mean"]) == (
        3,
        pytest.approx(10),
        pytest.approx(10),
    )
    assert a5["per_20"] == pytest.approx(10) and m5["median"] == pytest.approx(40)
    assert m5["per_dollar"] == pytest.approx(0.4) and m5["per_20"] == pytest.approx(8)
    # 原始满额翻了 4 倍，但每 $1 月费的额度下降 20%：触发疑似削减
    assert m5["mom"] == pytest.approx(-0.2) and m5["mom_base"] == "2026-04-01"
    assert m5["nerf_warning"] and may["nerf_warning"] and not april["nerf_warning"]
    # 2 月的满额 $2（每 $1 仅 0.1）低于历史中位数 0.4 的 0.35 倍，被标为离群窗口：
    # 默认不参与环比，4 月没有可比月份；「包含异常」口径仍可看到对比 2 月的 +400%
    assert feb["groups"][0]["5h"]["excluded"] == 1
    assert a5["mom"] is None and a5["mom_base"] is None
    assert a5["all"]["mom"] == pytest.approx(4)
    assert a5["all"]["mom_base"] == "2026-02-01"
    assert feb["groups"][0]["5h"]["mom"] is None
    assert april["groups"][0]["7d"]["samples"] == 0

    row = view["compare"]
    assert row["plan"]["plan_name"] == "Max" and row["roi"] == pytest.approx(0.12)
    assert row["groups"][0]["5h"]["per_20"] == pytest.approx(8)
    assert row["groups"][0]["5h"]["current"] and row["nerf_warning"]
    assert row["groups"][0]["7d"] is None
    assert view["current_plan"]["plan_name"] == "Max"


def test_history_for_pay_as_you_go_and_compare_endpoint(client):
    item = {
        "tool": "deepseek_harness",
        "model": "demo",
        "session_id": "s",
        "timestamp": "2026-11-03T12:00:00Z",
        "input_tokens": 1_000_000,
        "output_tokens": 0,
        "event_id": "d1",
    }
    ingest(client, [item], [])
    dsh = client.get("/api/tools/deepseek_harness/history").json()
    old = next(m for m in dsh["months"] if m["start"] == "2026-11-01")
    assert old["fee_usd"] == 0 and old["roi"] is None and old["groups"] == []
    assert old["cost_usd"] == pytest.approx(1)
    rows = client.get("/api/compare/subscriptions").json()
    assert rows["baseline_fee"] == 20
    assert [r["tool"] for r in rows["tools"]] == [
        "codex",
        "claude_code",
        "antigravity",
        "deepseek_harness",
    ]
    agy = next(r for r in rows["tools"] if r["tool"] == "antigravity")
    assert [g["name"] for g in agy["groups"]] == [
        "Gemini Models",
        "Claude and GPT models",
    ]
