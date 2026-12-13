"""防削减对比的细粒度统计：宽松门槛、快照差分推算、中途重置、离群值、按天 / 按周聚合与采集端回填。"""

import json
from datetime import UTC, datetime, timedelta
from zoneinfo import ZoneInfo

import pytest

import adapters as a
import collector
import hub
import plans
from tests.test_subscription_history import client, ingest  # noqa: F401

TZ = ZoneInfo("America/New_York")
T0 = datetime(2026, 11, 2, tzinfo=UTC)


def h(x):
    return T0 + timedelta(hours=x)


def flat_cost(rate=2.0, unpriced=0, ratio=1.0):
    """每小时 $rate 的均匀用量；unpriced / ratio 模拟未定价轮次。"""

    def cost(start, end, closed):
        hours = max(0.0, (end - start).total_seconds() / 3600)
        return {
            "cost": rate * hours,
            "unpriced": unpriced,
            "events": 1 if hours else 0,
            "priced_ratio": ratio,
        }

    return cost


def windows_of(rows, label="5h", since=None, cost=None, fee=20.0):
    found = plans.detect_resets(plans.cluster_windows(rows, label))
    for w in found:
        w["fee"] = fee
        plans.estimate(w, label, cost or flat_cost(), since or h(-1000), TZ)
        plans.normalize(w)
    return found


def one(points, reset=None, label="5h", **kw):
    reset = reset or h(5)
    return windows_of([(t, reset, p) for t, p in points], label, **kw)[0]


# ---------- 聚类与门槛 ----------


def test_cluster_merges_reset_jitter_and_separates_idle_drift():
    rows = [
        (h(1), h(5), 10.0),
        (h(2), h(5) + timedelta(seconds=1), 20.0),
        (h(4), h(5) - timedelta(seconds=1), 40.0),
        # 空闲时 0%、重置时刻随时间漂移
        (h(6), h(11), 0.0),
        (h(6.2), h(11.2), 0.0),
        (h(8), h(12) + timedelta(seconds=30), 5.0),
    ]
    found = plans.cluster_windows(rows, "5h")
    assert len(found) == 3
    first = found[0]
    # 以最新一条快照的重置时刻为准（抖动 1 秒）
    assert abs(first["start"] - h(0)) <= timedelta(seconds=1)
    assert [p for _, p in first["points"]] == [10, 20, 40]
    # 空闲漂移归为一组且全是 0%：hub 会把这类窗口当作「没有使用」丢掉
    assert found[1]["seen"] == h(6) and all(p == 0 for _, p in found[1]["points"])


@pytest.mark.parametrize(
    ("label", "pct", "mode"),
    [
        ("5h", 10, "standard"),
        ("5h", 4, "approx"),  # 2%~5%：近似样本，不再丢弃
        ("5h", 1.9, None),
        ("7d", 1.6, "approx"),  # 周窗口放宽到 1.5%
        ("7d", 1.4, None),
    ],
)
def test_usage_thresholds(label, pct, mode):
    reset = h(5) if label == "5h" else h(168)
    w = one([(h(4), pct)], reset=reset, label=label)
    assert w["estimation_mode"] == mode
    if mode:
        # 窗口开始到快照之间 4 小时 × $2 = $8
        assert w["value"] == pytest.approx(8 * 100 / pct)
        assert w["per_20"] == pytest.approx(w["value"])
        assert (mode == "approx") == ("近似" in w["basis"])
    else:
        assert w["value"] is None


def test_unpriced_tolerance():
    w = one([(h(4), 20)], cost=flat_cost(unpriced=1, ratio=0.95))
    assert w["estimation_mode"] == "approx" and w["value"] == pytest.approx(40)
    assert "1 轮未定价" in w["basis"]
    w = one([(h(4), 20)], cost=flat_cost(unpriced=3, ratio=0.85))
    assert w["value"] is None and w["estimation_mode"] is None


# ---------- 快照差分与中途重置 ----------


def test_delta_approx_when_collection_starts_mid_window():
    # 最早一条用量在窗口开始 2 小时后：不能从窗口开始累计费用，改用两次快照之差
    w = one([(h(3), 10), (h(4), 30)], since=h(2))
    assert w["estimation_mode"] == "delta_approx"
    assert w["value"] == pytest.approx(2 / 0.20)  # 1 小时 $2 ÷ 20%
    assert "采集始于窗口中途" in w["basis"]
    assert w["anomaly_type"] is None and not w["excluded"]


def test_mid_window_drop_is_rescued_by_largest_delta():
    w = one([(h(1), 20), (h(2), 40), (h(3), 5), (h(4), 25)])
    assert w["drops"] == [2] and w["anomaly_type"] == "mid_window_reset"
    assert "回落" in w["anomaly_reason"] and "差分" in w["anomaly_reason"]
    # 增量最大的连续区间是窗口开始 → 40%：$4 ÷ 40%
    assert w["estimation_mode"] == "delta_approx" and w["value"] == pytest.approx(10)
    assert not w["excluded"]


def test_early_reset_jump_and_unrescuable_reset():
    rows = [(h(1), h(5), 30.0), (h(2), h(7), 10.0)]  # 原定 h5 重置，h2 已出现新窗口
    first, second = windows_of(rows)
    assert first["jump"] == h(2) and first["end"] == h(2)
    assert (
        first["anomaly_type"] == "mid_window_reset"
        and "提前重置" in first["anomaly_reason"]
    )
    assert first["value"] == pytest.approx(2 / 0.30) and not first["excluded"]
    assert second["anomaly_type"] is None

    # 采集始于窗口中途，回落后的增量也不足 3%：无法挽救，默认剔除
    w = one([(h(1), 8), (h(2), 2), (h(3), 4)], since=h(0.5))
    assert w["anomaly_type"] == "mid_window_reset" and w["excluded"]
    assert w["estimation_mode"] is None and "无法挽救" in w["anomaly_reason"]


# ---------- 离群值 ----------


def fake(values, start_day=1):
    out = []
    for i, v in enumerate(values):
        w = {
            "value": v,
            "fee": 20.0,
            "estimation_mode": "standard",
            "anomaly_type": None,
            "anomaly_reason": None,
            "excluded": False,
            "day": f"2026-11-{start_day + i:02d}",
        }
        out.append(plans.normalize(w))
    return out


def test_outlier_detection_and_level_shift_guard():
    ws = plans.mark_outliers(fake([60, 58, 3.61, 62, 61, 200, 59]))
    flagged = [w["value"] for w in ws if w["anomaly_type"] == "outlier"]
    assert flagged == [3.61, 200]
    assert all(w["excluded"] for w in ws if w["anomaly_type"])
    assert "偏离历史中位数过大" in ws[2]["anomaly_reason"]
    # 中间一串离群后恢复正常：仍按残缺窗口剔除
    ws = plans.mark_outliers(fake([60, 61, 5, 6, 7, 59, 60, 62]))
    assert [w["value"] for w in ws if w["excluded"]] == [5, 6, 7]
    # 一直延续到最新的连续下降：视为额度整体变化（可能是真削减），不剔除
    ws = plans.mark_outliers(fake([60, 61, 59, 62, 60, 60, 15, 16, 14]))
    assert not any(w["excluded"] for w in ws)
    # 样本不足 3 个时不判定
    assert not any(w["excluded"] for w in plans.mark_outliers(fake([60, 3])))


# ---------- 按天 / 按周聚合与宽松削减判定 ----------


def test_daily_weekly_points_and_trend():
    ws = fake([10, 12, 30, 8, 9, 2], start_day=1)
    for w, day, mode in zip(
        ws,
        ["2026-11-01"] * 3 + ["2026-11-02"] * 2 + ["2026-11-03"],
        ["standard", "standard", "approx", "approx", "delta_approx", "standard"],
        strict=True,
    ):
        w.update(day=day, estimation_mode=mode, start=day)
    ws[-1].update(anomaly_type="outlier", excluded=True)
    days = plans.daily_points(ws)
    assert [d["key"] for d in days] == ["2026-11-01", "2026-11-02", "2026-11-03"]
    first, second, third = days
    # 有标准样本时只取标准样本的中位数
    assert (
        first["clean"]["value"] == pytest.approx(11)
        and first["clean"]["mode"] == "standard"
    )
    assert (first["clean"]["samples"], first["clean"]["total"]) == (2, 3)
    assert second["clean"]["mode"] == "approx" and second["clean"][
        "value"
    ] == pytest.approx(8.5)
    # 只有异常窗口的一天：默认视图里作为「幽灵」展示，不参与统计
    assert third["clean"]["ghost"] and third["all"]["anomalies"] == 1
    assert len(plans.weekly_points(ws)) == 6

    # 5h：最近 5 个（n // 2，介于 3~7）对比此前；归一化后下降 20% 触发疑似削减
    seq = fake([10] * 5 + [8] * 5)
    t = plans.trend(seq, "5h")
    assert (t["recent"], t["prior"]) == (5, 5)
    assert (
        t["change"] == pytest.approx(-0.2) and t["nerf_warning"] and not t["low_sample"]
    )
    assert t["baseline"]["per_20"] == pytest.approx(10)
    # 周：3 个有效窗口时最近 1 个对比此前 2 个，给出变动但标注样本较少
    t = plans.trend(fake([50, 52, 40]), "7d")
    assert (t["recent"], t["prior"]) == (1, 2) and t["low_sample"]
    assert t["change"] == pytest.approx(40 / 51 - 1) and t["nerf_warning"]
    # 默认剔除异常窗口；「包含异常」口径把它算进来
    seq = fake([50, 3, 52, 51, 49])
    seq[1].update(anomaly_type="outlier", excluded=True)
    assert plans.trend(seq, "7d")["prior"] == 2
    assert plans.trend(seq, "7d", include_anomalies=True)["prior"] == 3
    # 只有一个有效窗口：给出它的满额，没有基准与变动
    one = plans.trend(fake([50]), "7d")
    assert one["change"] is None and one["baseline"]["per_20"] is None
    assert one["recent_value"]["per_20"] == pytest.approx(50) and one["low_sample"]


# ---------- 接口：$3.61 残缺周窗口不再拉爆环比，跨月窗口完整保留 ----------


def week(start, cost, pct, key):
    """一个 7d 窗口：开始 10 分钟后起每小时一轮用量，重置前 1 天记录使用率。"""
    reset = start + timedelta(days=7)
    items = [
        {
            "tool": "codex",
            "model": "demo",
            "session_id": "s",
            "timestamp": a.iso(start + timedelta(minutes=10, hours=i)),
            "input_tokens": int(part * 1_000_000),
            "output_tokens": 0,
            "event_id": f"{key}-{i}",
        }
        for i, part in enumerate([cost / 4] * 4)
    ]
    q = a.snapshot(
        "codex",
        reset - timedelta(days=1),
        None,
        {"used_percent": pct, "resets_at": reset},
    )
    return items, [q]


def test_incomplete_week_is_outlier_and_does_not_blow_up_mom(client):  # noqa: F811
    starts = [
        datetime(2026, 9, 20, tzinfo=UTC),  # 9 月：只有一个残缺周，$1.444 ÷ 40% = $3.61
        *(datetime(2026, 10, d, 12, tzinfo=UTC) for d in (1, 8, 15, 22)),
        datetime(2026, 10, 29, 12, tzinfo=UTC),  # 跨 10/11 月，结束在 11 月
        datetime(2026, 11, 5, 12, tzinfo=UTC),
    ]
    for i, start in enumerate(starts):
        cost, pct = (1.444, 40) if i == 0 else (6, 10)
        ingest(client, *week(start, cost, pct, f"wk{i}"))
    now = datetime(2026, 11, 20, 12, tzinfo=UTC)
    with hub.connect() as db:
        view = hub.subscription_view(db, 1, "codex", now)

    weekly = view["granular"][0]["7d"]
    assert len(weekly["points"]) == 7 and weekly["outliers"] == 1
    bad = weekly["points"][0]
    assert bad["windows"][0]["value"] == pytest.approx(3.61)
    assert (
        bad["windows"][0]["anomaly_type"] == "outlier" and bad["windows"][0]["excluded"]
    )
    assert bad["clean"]["ghost"] and bad["all"]["anomalies"] == 1
    assert all(
        p["windows"][0]["value"] == pytest.approx(60) for p in weekly["points"][1:]
    )
    assert weekly["trend"]["clean"]["change"] == pytest.approx(0)

    nov, oct_, sep = view["months"]
    assert [m["start"] for m in (nov, oct_, sep)] == [
        "2026-11-01",
        "2026-10-01",
        "2026-09-01",
    ]
    s7 = sep["groups"][0]["7d"]
    assert s7["samples"] == 0 and s7["excluded"] == 1 and s7["all"]["samples"] == 1
    o7 = oct_["groups"][0]["7d"]
    # 默认口径：10 月没有可比月份，不会出现 +1562% 这类畸形环比
    assert o7["samples"] == 4 and o7["mom"] is None
    assert o7["all"]["mom"] == pytest.approx(60 / 3.61 - 1)
    # 跨月窗口按结束时刻归入 11 月，完整保留
    n7 = nov["groups"][0]["7d"]
    assert n7["samples"] == 2 and n7["median"] == pytest.approx(60)
    assert n7["mom"] == pytest.approx(0) and not nov["nerf_warning"]
    assert list(view["rules"]["outlier_band"]) == [0.35, 2.5]


# ---------- 采集端：额度变化轨迹与历史回填 ----------


def token_count(t, five, week_pct, five_reset=1797067587, week_reset=1797654387):
    return {
        "type": "event_msg",
        "timestamp": t,
        "payload": {
            "type": "token_count",
            "info": None,
            "rate_limits": {
                "limit_id": "codex",
                "primary": {"used_percent": five, "resets_at": five_reset},
                "secondary": {"used_percent": week_pct, "resets_at": week_reset},
            },
        },
    }


def write_session(path, rows):
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text("".join(json.dumps(r) + "\n" for r in rows), encoding="utf8")


SESSION = [
    {"type": "session_meta", "payload": {"id": "s1"}},
    token_count("2026-12-12T04:27:00Z", 0, 0, 1797067500, 1797654300),  # 空闲漂移
    token_count("2026-12-12T04:28:00Z", 2, 0),
    token_count("2026-12-12T04:29:00Z", 2, 0),  # 没变化，不追加
    token_count("2026-12-12T04:30:00Z", 3, 1),
    token_count("2026-12-12T04:31:00Z", 5, 1),
]


def test_codex_quota_trail_keeps_changes_only(tmp_path):
    f = tmp_path / "rollout.jsonl"
    write_session(f, SESSION)
    c = {}
    list(a.Codex().scan(f, c))
    trail = c["quota_trail"]
    assert [
        (q.get("window_5h_used_pct"), q.get("window_7d_used_pct")) for q in trail
    ] == [
        (2, None),
        (3, 1),
        (5, 1),
    ]
    # 0% 的窗口不进轨迹，但最新快照仍原样保留给实时额度
    assert "window_7d_used_pct" not in trail[0]
    assert c["quota"]["recorded_at"].startswith("2026-12-12T04:31")


def test_backfill_quotas_posts_history_without_touching_state(tmp_path, monkeypatch):
    write_session(tmp_path / "sessions" / "2026" / "rollout.jsonl", SESSION)
    monkeypatch.setenv("CODEX_HOME", str(tmp_path))
    monkeypatch.setattr(collector, "ADAPTERS", [a.Codex(), a.Claude()])
    monkeypatch.setattr(collector, "STATE", tmp_path / "state.json")
    sent = []
    monkeypatch.setattr(collector, "post", lambda e, q, n: sent.append((e, q, n)))
    collector.backfill_quotas()
    assert len(sent) == 1
    events, quotas, count = sent[0]
    assert events == [] and count == 0 and len(quotas) == 3
    assert not (tmp_path / "state.json").exists()


def quota_at(c, when, five=None, week=(14.0, 120)):
    """在 when 时刻上报一条 Claude Code 额度快照；five / week 为 (已用百分比, 距重置分钟数)。"""
    q = {"tool": "claude_code", "recorded_at": when.isoformat()}
    for label, w in (("5h", five), ("7d", week)):
        if w:
            q[f"window_{label}_used_pct"] = w[0]
            q[f"window_{label}_resets_at"] = (
                when + timedelta(minutes=w[1])
            ).isoformat()
    r = c.post("/api/ingest", json={"machine_id": "linux", "quotas": [q]})
    assert r.status_code == 200, r.text


def live_claude(c):
    return c.get("/api/tools/claude_code/detail").json()["quotas"]["claude_code"]


def test_idle_5h_window_after_reset_shows_refreshed(client):  # noqa: F811
    now = datetime.now(UTC)
    # 5h 窗口用满，10 分钟前已经重置；之后的快照只有周窗口（重置后尚未开始新窗口）
    quota_at(client, now - timedelta(minutes=50), five=(100.0, 40))
    quota_at(client, now - timedelta(minutes=5))
    q = live_claude(client)
    assert q["5h"]["expired"] is True and q["5h"]["used_percent"] == 0
    assert q["7d"]["used_percent"] == 14.0 and q["7d"]["expired"] is False
    # 新请求开始新窗口后，恢复使用最新快照
    quota_at(client, now, five=(3.0, 299))
    q = live_claude(client)
    assert q["5h"]["used_percent"] == 3.0 and q["5h"]["expired"] is False


def test_missing_window_still_in_progress_is_not_guessed(client):  # noqa: F811
    now = datetime.now(UTC)
    # 旧快照里的 5h 窗口还没到重置时刻：状态未知，不沿用
    quota_at(client, now - timedelta(minutes=30), five=(40.0, 120))
    quota_at(client, now - timedelta(minutes=5))
    assert "5h" not in live_claude(client)
