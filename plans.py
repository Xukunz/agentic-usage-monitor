"""订阅档位与防削减统计：生效日期匹配、额度窗口推算、异常识别、跨档位归一化与削减判定。

这里只放纯函数，数据库读写和接口在 hub.py。约定：
- 档位记录按 effective_from（YYYY-MM-DD，Hub 时区）升序传入；
- 某天的档位 = 生效日期不晚于该天的最后一条；早于首条记录的日期沿用最早档位；
- 订阅月的月费按期内各档位覆盖的天数加权（未换档时就是该档月费）；
- 额度窗口的推算满额按窗口开始那天的档位月费归一化。

额度窗口（5h / 7d）的处理顺序：
1. cluster_windows：按重置时刻把快照聚成窗口；
2. detect_resets：识别官方中途重置（使用率回落或提前出现新窗口）；
3. estimate：按 standard / approx / delta_approx 推算满额；
4. mark_outliers：按归一化满额中位数标记离群窗口；
5. daily_points / weekly_points / trend / month_window_stats：聚合与削减判定。
"""

from datetime import date, timedelta
from itertools import pairwise
from statistics import mean, median

BASELINE_FEE = 20.0  # 「折算 $20 基准档」
NERF_THRESHOLD = -0.15  # 归一化满额较对比月下降超过 15% 视为疑似削减
MIN_SAMPLES = {"5h": 3, "7d": 2}  # 本月与对比月都需达到的有效样本数
DEFAULT_PLANS = {
    "codex": ("Plus", 20.0),
    "claude_code": ("Pro", 20.0),
    "antigravity": ("Pro", 20.0),
    "deepseek_harness": ("API 按量", 0.0),
}


def as_date(value):
    return value if isinstance(value, date) else date.fromisoformat(value)


def plan_for(plans, day):
    """返回 (档位, 是否早于首条记录而沿用最早档位)。plans 为空时返回 (None, True)。"""
    if not plans:
        return None, True
    key = as_date(day).isoformat()
    chosen = None
    for p in plans:
        if p["effective_from"] > key:
            break
        chosen = p
    return (chosen, False) if chosen else (plans[0], True)


def fee_for(plans, day):
    p, _ = plan_for(plans, day)
    return float(p["monthly_fee_usd"]) if p else 0.0


def effective_fee(plans, start, end):
    """订阅月 [start, end) 的加权月费：期内换档时按各档位覆盖的天数加权。"""
    start, end = as_date(start), as_date(end)
    days = (end - start).days
    if days <= 0:
        return fee_for(plans, start)
    inside = {
        d for d in (as_date(p["effective_from"]) for p in plans) if start < d < end
    }
    points = [start, *sorted(inside), end]
    return sum(fee_for(plans, a) * (b - a).days for a, b in pairwise(points)) / days


def changes_within(plans, start, end):
    """在订阅月 [start, end) 内（不含首日）生效的档位记录。"""
    start, end = as_date(start), as_date(end)
    return [p for p in plans if start < as_date(p["effective_from"]) < end]


def window_stats(samples):
    """samples: [(推算满额美金, 窗口开始当天的档位月费)]。

    per_dollar = 每个样本「满额 ÷ 月费」的中位数（月费为 0 的样本不参与归一化）；
    未换档的月份等价于「满额中位数 ÷ 月费」。per_20 = per_dollar × 20。
    """
    values = [v for v, _ in samples]
    normalized = [v / fee for v, fee in samples if fee > 0]
    per_dollar = median(normalized) if normalized else None
    return {
        "samples": len(values),
        "median": median(values) if values else None,
        "mean": mean(values) if values else None,
        "normalized_samples": len(normalized),
        "per_dollar": per_dollar,
        "per_20": per_dollar * BASELINE_FEE if per_dollar is not None else None,
    }


def change(new, old):
    return (new - old) / old if new is not None and old else None


def apply_mom(months, variant=None):
    """months 按时间升序。为每个额度组的 5h / 7d 写入环比与疑似削减标记。

    对比基准优先取最近一个样本数达标的更早订阅月，没有时退而取最近一个有样本的月份；
    只有本月与基准月样本都达标且降幅超过 15% 才标记 nerf_warning。
    variant="all" 时改用包含异常窗口的统计（group[label]["all"]），结果写到 nerf_warning_all。
    """
    solid, loose = {}, {}
    month_flag = "nerf_warning_all" if variant else "nerf_warning"
    for month in months:
        flagged = False
        for group in month["groups"]:
            for label in ("5h", "7d"):
                s = group[label][variant] if variant else group[label]
                key = (group["name"], label)
                base = solid.get(key) or loose.get(key)
                s.update(mom=None, mom_base=None, nerf_warning=False)
                if s["per_dollar"] is not None and base:
                    s["mom"] = change(s["per_dollar"], base[1]["per_dollar"])
                    s["mom_base"] = base[0]
                    enough = (
                        s["normalized_samples"] >= MIN_SAMPLES[label]
                        and base[1]["normalized_samples"] >= MIN_SAMPLES[label]
                    )
                    s["nerf_warning"] = bool(
                        enough and s["mom"] is not None and s["mom"] < NERF_THRESHOLD
                    )
                    flagged = flagged or s["nerf_warning"]
                if s["per_dollar"] is not None:
                    loose[key] = (month["start"], s)
                    if s["normalized_samples"] >= MIN_SAMPLES[label]:
                        solid[key] = (month["start"], s)
        month[month_flag] = flagged
    return months


# ---------- 额度窗口：聚类、中途重置、满额推算、离群 ----------

HOURS = {"5h": 5, "7d": 168}
STANDARD_PCT = 5.0  # 使用率 ≥ 5% 且全部已定价：标准样本
APPROX_PCT = {"5h": 2.0, "7d": 1.5}  # 低于 5% 但不低于此值：近似样本
PRICED_RATIO = 0.9  # 已定价 Token 占比 ≥ 90% 时按已定价部分近似推算
DELTA_PCT = 3.0  # 快照差分推算要求的最小使用率增量
RESET_DROP = 5.0  # 使用率较前一观测回落 ≥ 5 个百分点视为中途重置
OUTLIER_BAND = (0.35, 2.5)  # 归一化满额低于中位数 0.35 倍或高于 2.5 倍视为离群
OUTLIER_MIN = 3  # 非重置窗口少于 3 个时不做离群判定
LEVEL_SHIFT_RUN = 3  # 连续 3 个同向离群视为额度整体变化，不再当作离群剔除
CLUSTER_GAP = timedelta(minutes=15)
JUMP_GAP = timedelta(minutes=2)
RECENT = {"5h": (3, 7), "7d": (1, 2)}  # 削减判定的「最近」窗口数下限与上限
LOW_SAMPLE = 3
SERIES_LIMIT = {"5h": 30, "7d": 16}  # 返回给前端的天数 / 周数
APPROX_MODES = ("approx", "delta_approx")
OUTLIER_REASON = "偏离历史中位数过大，疑似残缺窗口或官方重置"


def rules():
    return {
        "standard_pct": STANDARD_PCT,
        "approx_pct": APPROX_PCT,
        "priced_ratio": PRICED_RATIO,
        "delta_pct": DELTA_PCT,
        "reset_drop": RESET_DROP,
        "outlier_band": OUTLIER_BAND,
        "outlier_min": OUTLIER_MIN,
        "recent": RECENT,
        "low_sample": LOW_SAMPLE,
        "nerf_threshold": NERF_THRESHOLD,
    }


def cluster_windows(rows, label):
    """rows: [(recorded_at, resets_at, used_pct)]，datetime 均带时区。

    同一窗口的重置时刻有秒级到分钟级抖动；空闲时 Codex 还会报告「0%、重置于现在 + 窗口长度」
    这种不断漂移的值。按重置时刻排序后，相邻间隔不超过 15 分钟的快照归为同一窗口，
    以最新一条快照的重置时刻为准。返回按重置时刻升序的窗口：
    {"reset", "start", "seen"（该组最早一条快照的时间）, "points": [(时间, 使用率)]}，
    points 只保留窗口开始之后、重置之前的观测，同一时刻取最大值。
    """
    span = timedelta(hours=HOURS[label])
    clusters = []
    for row in sorted(rows, key=lambda r: (r[1], r[0])):
        if clusters and row[1] - clusters[-1][-1][1] <= CLUSTER_GAP:
            clusters[-1].append(row)
        else:
            clusters.append([row])
    windows = []
    for group in clusters:
        reset = max(group, key=lambda r: r[0])[1]
        start = reset - span
        seen = {}
        for t, _, pct in group:
            if start - JUMP_GAP <= t <= reset + JUMP_GAP:
                seen[t] = max(pct, seen.get(t, pct))
        windows.append(
            {
                "reset": reset,
                "start": start,
                "seen": min(r[0] for r in group),
                "points": sorted(seen.items()),
            }
        )
    return windows


def detect_resets(windows):
    """标记官方中途重置，写入 end（窗口实际结束时刻）、drops 与 jump。

    - 窗口内使用率较前一观测回落 ≥ 5 个百分点：drops 记下回落处的观测序号；
    - 在原重置时刻之前就观测到了下一个窗口（重置时刻提前跳变）：jump 为实际重置时刻，
      取下一个窗口的开始时刻与首次观测中较早者，且不早于本窗口最后一次观测。
    """
    for i, w in enumerate(windows):
        pts = w["points"]
        w["end"] = w["reset"]
        w["jump"] = None
        w["drops"] = [
            k for k in range(1, len(pts)) if pts[k][1] <= pts[k - 1][1] - RESET_DROP
        ]
        if i + 1 < len(windows) and pts:
            nxt, last = windows[i + 1], pts[-1][0]
            if last - JUMP_GAP <= nxt["seen"] < w["reset"] - JUMP_GAP:
                w["jump"] = w["end"] = max(last, min(nxt["start"], nxt["seen"]))
    return windows


def _clock(t, tz):
    return t.astimezone(tz).strftime("%m/%d %H:%M")


def _segments(w, zero_ok):
    """按中途回落把观测切成若干段；第一段可补上窗口开始时刻的 0%。"""
    pts, cuts = w["points"], [0, *w["drops"], len(w["points"])]
    segs = [pts[a:b] for a, b in pairwise(cuts) if b > a]
    if zero_ok and segs:
        segs[0] = [(w["start"], 0.0), *segs[0]]
    return segs


def _delta(w, cost, zero_ok, tz):
    """快照差分推算：在未发生重置的连续区间里取使用率增量最大的一段，满额 = 区间费用 ÷ 增量。"""
    best = None
    for seg in _segments(w, zero_ok):
        if len(seg) >= 2:
            gain = seg[-1][1] - seg[0][1]
            if gain >= DELTA_PCT and (best is None or gain > best[0]):
                best = (gain, seg[0][0], seg[-1][0])
    if not best:
        return None
    gain, t1, t2 = best
    c = cost(t1, t2, t1 == w["start"])
    if not c["events"] or c["priced_ratio"] < PRICED_RATIO:
        return None
    origin = "窗口开始" if t1 == w["start"] else _clock(t1, tz)
    return {
        "value": c["cost"] * 100 / gain,
        "usage": c,
        "basis": f"差分推算：{origin} → {_clock(t2, tz)} 使用率 +{gain:g}%",
        "delta": {"from": t1, "to": t2, "pct": gain},
    }


def estimate(w, label, cost, since, tz):
    """推算单个窗口的满额，写入 value / estimation_mode / basis 与异常标记。

    cost(a, b, closed) 返回 a 之后（closed 时含 a）到 b 为止的用量：
    {"cost": 已定价费用, "unpriced": 未定价轮数, "events": 轮数, "priced_ratio": 已定价 Token 占比}。
    since 为该工具最早一条用量的时间；窗口开始早于它说明采集始于窗口中途，不能从窗口开始累计费用。
    """
    pts = w["points"]
    w.update(
        value=None,
        estimation_mode=None,
        basis=None,
        delta=None,
        used_percent=pts[-1][1] if pts else None,
        cost_usd=None,
        events=0,
        unpriced=0,
        anomaly_type=None,
        anomaly_reason=None,
        excluded=False,
    )
    if not pts or max(p for _, p in pts) <= 0:
        w["basis"] = "窗口内没有使用"
        return w
    # 最早一条用量晚于窗口开始 15 分钟以上：采集始于窗口中途，窗口开始到首条记录之间的用量可能缺失
    late = since is None or since > w["start"] + CLUSTER_GAP
    zero_ok = not late
    if w["drops"] or w["jump"]:
        k = w["drops"][0] if w["drops"] else None
        if k is not None:
            reason = (
                f"使用率在 {_clock(pts[k][0], tz)} 从 {pts[k - 1][1]:g}% 回落到 {pts[k][1]:g}%，"
                "疑似官方中途重置"
            )
        else:
            reason = f"官方在 {_clock(w['jump'], tz)} 提前重置（原定 {_clock(w['reset'], tz)}）"
        w.update(anomaly_type="mid_window_reset")
        d = _delta(w, cost, zero_ok, tz)
        if d:
            w.update(
                value=d["value"],
                estimation_mode="delta_approx",
                basis=d["basis"],
                delta=d["delta"],
                cost_usd=d["usage"]["cost"],
                events=d["usage"]["events"],
                unpriced=d["usage"]["unpriced"],
                anomaly_reason=reason + "；已用重置前后的连续快照差分推算",
            )
            return w
        # 无法挽救：保留按整窗粗算的值，仅在「包含异常」视图里展示
        t, pct = pts[-1]
        if zero_ok and pct > 0:
            c = cost(w["start"], t, True)
            if c["events"]:
                w.update(value=c["cost"] * 100 / pct, cost_usd=c["cost"])
        w.update(
            anomaly_reason=reason + "；找不到使用率增量 ≥ 3% 的连续快照，无法挽救",
            excluded=True,
        )
        return w
    if late:
        d = _delta(w, cost, False, tz)
        if d:
            w.update(
                value=d["value"],
                estimation_mode="delta_approx",
                basis=d["basis"] + "（采集始于窗口中途）",
                delta=d["delta"],
                cost_usd=d["usage"]["cost"],
                events=d["usage"]["events"],
                unpriced=d["usage"]["unpriced"],
            )
            return w
    t, pct = pts[-1]
    c = cost(w["start"], t, True)
    w.update(cost_usd=c["cost"], events=c["events"], unpriced=c["unpriced"])
    if not c["events"]:
        w["basis"] = "窗口内没有采集到用量（可能在未接入的设备上使用）"
        return w
    notes = []
    if pct < STANDARD_PCT:
        notes.append(f"使用率 {pct:g}%")
    if c["unpriced"]:
        notes.append(f"{c['unpriced']} 轮未定价，已定价 Token {c['priced_ratio']:.0%}")
    if late:
        notes.append("采集始于窗口中途，可能偏低")
    if not notes:
        mode = "standard"
    elif pct >= APPROX_PCT[label] and c["priced_ratio"] >= PRICED_RATIO:
        mode = "approx"
    else:
        mode = None
    if mode:
        w.update(
            value=c["cost"] * 100 / pct,
            estimation_mode=mode,
            basis=f"使用率 {pct:g}%"
            if mode == "standard"
            else "近似推算：" + "，".join(notes),
        )
        return w
    d = None if late else _delta(w, cost, True, tz)
    if d:
        w.update(
            value=d["value"],
            estimation_mode="delta_approx",
            basis=d["basis"],
            delta=d["delta"],
            cost_usd=d["usage"]["cost"],
            events=d["usage"]["events"],
            unpriced=d["usage"]["unpriced"],
        )
    else:
        w["basis"] = "无法推算：" + "，".join(notes)
    return w


def normalize(w):
    """写入 per_dollar / per_20 与比较用的 norm（月费为 0 时用原始美金）。"""
    v, fee = w["value"], w.get("fee") or 0
    per = v / fee if v is not None and fee > 0 else None
    w["per_dollar"] = per
    w["per_20"] = per * BASELINE_FEE if per is not None else None
    w["norm"] = per if per is not None else v
    return w


def mark_outliers(windows):
    """windows 按实际结束时刻升序，已 normalize。

    以未被剔除窗口（含已用差分挽救的中途重置窗口）的归一化满额中位数 M 为基准（至少 3 个），
    低于 0.35M 或高于 2.5M 的窗口标为离群，默认不参与统计。只用非重置窗口时，频繁重置的账号
    （例如 Codex 周额度在一个月里被重置十几次）剩下的样本太少，M 会被残缺窗口带偏。
    一直延续到最新窗口、连续 3 个以上的同向离群说明额度整体变了（例如真的被削减），不再剔除；
    中途出现又恢复正常的一串离群仍按残缺窗口处理。
    """
    base = [w["norm"] for w in windows if w["norm"] is not None and not w["excluded"]]
    if len(base) < OUTLIER_MIN:
        return windows
    m = median(base)
    if m <= 0:
        return windows
    low, high = OUTLIER_BAND
    pool = [w for w in windows if w["norm"] is not None and not w["excluded"]]
    sides = [
        -1 if w["norm"] < low * m else 1 if w["norm"] > high * m else 0 for w in pool
    ]
    i = 0
    while i < len(pool):
        j = i
        while j < len(pool) and sides[j] == sides[i]:
            j += 1
        # 只有延续到最新窗口、且连续 3 个以上的同向偏离才算额度整体变化
        if sides[i] and (j - i < LEVEL_SHIFT_RUN or j < len(pool)):
            for w in pool[i:j]:
                ratio = w["norm"] / m
                prefix = "中途重置后的推算值仍" if w["anomaly_type"] else ""
                w.update(
                    anomaly_type="outlier",
                    anomaly_reason=f"{prefix}为历史中位数的 {ratio:.2f} 倍，{OUTLIER_REASON}",
                    excluded=True,
                )
        i = j
    return windows


def _summary(ws):
    vals = [w for w in ws if w["value"] is not None]
    if not vals:
        return None
    std = [w for w in vals if w["estimation_mode"] == "standard"]
    pick = std or vals
    per = [w["per_dollar"] for w in pick if w["per_dollar"] is not None]
    modes = {w["estimation_mode"] for w in pick}
    per_dollar = median(per) if per else None
    return {
        "value": median(w["value"] for w in pick),
        "per_dollar": per_dollar,
        "per_20": per_dollar * BASELINE_FEE if per_dollar is not None else None,
        "mode": "standard"
        if std
        else "delta_approx"
        if modes == {"delta_approx"}
        else "approx",
        "samples": len(pick),
        "total": len(vals),
        "standard": len(std),
        "anomalies": sum(1 for w in pick if w["anomaly_type"]),
    }


def _point(key, ws):
    clean = _summary([w for w in ws if not w["excluded"]])
    ghost = clean is None
    if ghost:
        clean = _summary([w for w in ws if w["excluded"]])
    return {
        "key": key,
        "windows": ws,
        "clean": clean and {**clean, "ghost": ghost},
        "all": _summary(ws),
    }


def daily_points(windows):
    """5h 满额按自然日（窗口实际结束时刻所在日，Hub 时区）聚合：优先取标准样本中位数，没有时用近似样本。"""
    days = {}
    for w in windows:
        if w["value"] is not None:
            days.setdefault(w["day"], []).append(w)
    return [_point(day, ws) for day, ws in sorted(days.items())]


def weekly_points(windows):
    """周满额：每个 7d 额度窗口一条记录。"""
    return [_point(w["start"], [w]) for w in windows if w["value"] is not None]


def _median_of(ws, field):
    vals = [w[field] for w in ws if w[field] is not None]
    return median(vals) if vals else None


def trend(windows, label, include_anomalies=False):
    """宽松削减判定：最近 3~7 个有效 5h 窗口（周窗口 1~2 个）的中位数对比此前历史中位数。

    前后各至少 1 个有效窗口即给出变动百分比；任一侧不足 3 个时 low_sample 为真，只作参考。
    """
    seq = [
        w
        for w in windows
        if w["norm"] is not None and (include_anomalies or not w["excluded"])
    ]
    n = len(seq)
    lo, hi = RECENT[label]
    if label == "5h":
        k = min(hi, max(1, n // 2))
    else:
        k = hi if n >= 2 * hi else lo
    empty = {"value": None, "per_dollar": None, "per_20": None}

    def level(ws):
        return {f: _median_of(ws, f) for f in ("value", "per_dollar", "per_20")}

    if n < 2:
        # 只有一个有效窗口：给出它的满额，但没有可对比的历史
        return {
            "recent": n,
            "prior": 0,
            "since": seq[0]["day"] if seq else None,
            "recent_value": level(seq) if seq else empty,
            "baseline": empty,
            "change": None,
            "nerf_warning": False,
            "low_sample": True,
        }
    recent, prior = seq[-k:], seq[:-k]

    base, now_ = _median_of(prior, "norm"), _median_of(recent, "norm")
    delta = change(now_, base)
    return {
        "recent": len(recent),
        "prior": len(prior),
        "since": recent[0]["day"],
        "recent_value": level(recent),
        "baseline": level(prior),
        "change": delta,
        "nerf_warning": delta is not None and delta < NERF_THRESHOLD,
        "low_sample": len(prior) < LOW_SAMPLE or (label == "5h" and k < lo),
    }


def month_window_stats(ws):
    """订阅月内的窗口统计：默认剔除无法挽救的中途重置与离群窗口，"all" 为包含异常的对照。"""

    def stats(sel):
        s = window_stats([(w["value"], w.get("fee") or 0) for w in sel])
        s.update(
            standard=sum(1 for w in sel if w["estimation_mode"] == "standard"),
            approx=sum(1 for w in sel if w["estimation_mode"] in APPROX_MODES),
        )
        return s

    valued = [w for w in ws if w["value"] is not None]
    clean = [w for w in valued if not w["excluded"]]
    return {
        "windows": len(ws),
        **stats(clean),
        "excluded": len(valued) - len(clean),
        "anomalies": sum(1 for w in ws if w["anomaly_type"]),
        "all": stats(valued),
    }
