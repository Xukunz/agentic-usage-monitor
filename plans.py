"""订阅档位：生效日期匹配、跨档位归一化与环比「疑似削减」判定。

这里只放纯函数，数据库读写和接口在 hub.py。约定：
- 档位记录按 effective_from（YYYY-MM-DD，Hub 时区）升序传入；
- 某天的档位 = 生效日期不晚于该天的最后一条；早于首条记录的日期沿用最早档位；
- 订阅月的月费按期内各档位覆盖的天数加权（未换档时就是该档月费）；
- 额度窗口的推算满额按窗口开始那天的档位月费归一化，取中位数。
"""

from datetime import date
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


def apply_mom(months):
    """months 按时间升序。为每个额度组的 5h / 7d 写入环比与疑似削减标记。

    对比基准优先取最近一个样本数达标的更早订阅月，没有时退而取最近一个有样本的月份；
    只有本月与基准月样本都达标且降幅超过 15% 才标记 nerf_warning。
    """
    solid, loose = {}, {}
    for month in months:
        flagged = False
        for group in month["groups"]:
            for label in ("5h", "7d"):
                s = group[label]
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
        month["nerf_warning"] = flagged
    return months
