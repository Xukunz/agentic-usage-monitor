const nf = new Intl.NumberFormat("en-US");
const nf2 = new Intl.NumberFormat("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 });

export const fmtInt = (n: number) => nf.format(Math.round(n));

/** 紧凑 Token：6.49B / 16.8M / 410K / 982 */
export function fmtCompact(n: number): string {
  const a = Math.abs(n);
  const units: [number, string][] = [
    [1e12, "T"],
    [1e9, "B"],
    [1e6, "M"],
    [1e3, "K"],
  ];
  for (const [v, u] of units) {
    if (a >= v) {
      const x = n / v;
      const ax = Math.abs(x);
      const s = ax >= 100 ? x.toFixed(0) : ax >= 10 ? x.toFixed(1) : x.toFixed(2);
      return s.replace(/\.0+$|(\.\d*?)0+$/, "$1") + u;
    }
  }
  return a < 10 && a % 1 ? n.toFixed(1) : fmtInt(n);
}

export interface MoneyParts {
  sign: string;
  int: string;
  dec: string;
}

/** 金额拆分：$1,195 + .98；不足一美分时保留 4 位有效小数 */
export function moneyParts(v: number): MoneyParts {
  const sign = v < 0 ? "−" : "";
  const a = Math.abs(v);
  if (a > 0 && a < 0.01) {
    if (a < 0.0001) return { sign, int: "<0", dec: ".0001" };
    const s = a.toFixed(4);
    return { sign, int: "0", dec: s.slice(1) };
  }
  const s = nf2.format(a);
  const i = s.lastIndexOf(".");
  return { sign, int: s.slice(0, i), dec: s.slice(i) };
}

export function fmtUsd(v: number | null | undefined): string {
  if (v == null || Number.isNaN(v)) return "待定价";
  const p = moneyParts(v);
  return `${p.sign}$${p.int}${p.dec}`;
}

/** 坐标轴用：$0 / $25 / $1.2K */
export function fmtUsdAxis(v: number): string {
  if (v === 0) return "$0";
  if (Math.abs(v) >= 1000) return "$" + fmtCompact(v);
  if (Math.abs(v) < 1) return "$" + v.toFixed(2).replace(/0+$/, "").replace(/\.$/, "");
  return "$" + (Number.isInteger(v) ? fmtInt(v) : v.toFixed(1));
}

export function fmtPct(ratio: number, digits = 1): string {
  if (!Number.isFinite(ratio)) return "—";
  const v = ratio * 100;
  const s = v.toFixed(digits);
  return s.replace(/\.0+$/, "") + "%";
}

/** 直接接收百分数（0–100） */
export function fmtPercent(v: number, digits = 1): string {
  return fmtPct(v / 100, digits);
}

const dtfCache = new Map<string, Intl.DateTimeFormat>();
function dtf(tz: string, opts: Intl.DateTimeFormatOptions): Intl.DateTimeFormat {
  const key = tz + JSON.stringify(opts);
  let f = dtfCache.get(key);
  if (!f) {
    try {
      f = new Intl.DateTimeFormat("zh-CN", { timeZone: tz, hour12: false, ...opts });
    } catch {
      f = new Intl.DateTimeFormat("zh-CN", { hour12: false, ...opts });
    }
    dtfCache.set(key, f);
  }
  return f;
}

function parts(t: string | number | Date, tz: string) {
  const d = typeof t === "object" ? t : new Date(t);
  const out: Record<string, string> = {};
  for (const p of dtf(tz, {
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
  }).formatToParts(d))
    out[p.type] = p.value;
  if (out.hour === "24") out.hour = "00";
  return out;
}

/** 12-12 00:48:57（跨年时带年份） */
export function fmtDateTime(t: string | number, tz: string, withSeconds = true): string {
  const p = parts(t, tz);
  const now = parts(Date.now(), tz);
  const date = p.year !== now.year ? `${p.year}-${p.month}-${p.day}` : `${p.month}-${p.day}`;
  return `${date} ${p.hour}:${p.minute}${withSeconds ? ":" + p.second : ""}`;
}

export function fmtFullDateTime(t: string | number, tz: string): string {
  const p = parts(t, tz);
  return `${p.year}-${p.month}-${p.day} ${p.hour}:${p.minute}:${p.second}`;
}

export function fmtClock(t: string | number, tz: string, withSeconds = true): string {
  const p = parts(t, tz);
  return `${p.hour}:${p.minute}${withSeconds ? ":" + p.second : ""}`;
}

/** 某时刻在 Hub 时区下的日期键 YYYY-MM-DD */
export function dayKey(t: string | number, tz: string): string {
  const p = parts(t, tz);
  return `${p.year}-${p.month}-${p.day}`;
}

const WEEK = ["周日", "周一", "周二", "周三", "周四", "周五", "周六"];
export function weekday(key: string): string {
  return WEEK[new Date(key + "T00:00:00Z").getUTCDay()];
}

/** 2026-12-11 → 12月11日 */
export function fmtDayLabel(key: string, withYear = false): string {
  const [y, m, d] = key.split("-").map(Number);
  return `${withYear ? y + "年" : ""}${m}月${d}日`;
}

/** 2026-12-11 → 12/11 */
export function fmtShortDay(key: string): string {
  const [, m, d] = key.split("-").map(Number);
  return `${m}/${d}`;
}

export function fmtMonthLabel(key: string): string {
  const [y, m] = key.split("-").map(Number);
  return `${y}年${m}月`;
}

export function addDays(key: string, n: number): string {
  const d = new Date(key + "T00:00:00Z");
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}

export function addMonths(key: string, n: number): string {
  const [y, m] = key.split("-").map(Number);
  const d = new Date(Date.UTC(y, m - 1 + n, 1));
  return d.toISOString().slice(0, 7);
}

export function daysBetween(a: string, b: string): number {
  return Math.round((Date.parse(b + "T00:00:00Z") - Date.parse(a + "T00:00:00Z")) / 86400000);
}

export function daysInMonth(key: string): number {
  const [y, m] = key.split("-").map(Number);
  return new Date(Date.UTC(y, m, 0)).getUTCDate();
}

/** 12 秒前 / 3 分钟前 / 2 小时前 / 5 天前 */
export function fmtAgo(seconds: number): string {
  const s = Math.max(0, seconds);
  if (s < 60) return `${Math.floor(s)} 秒前`;
  if (s < 3600) return `${Math.floor(s / 60)} 分钟前`;
  if (s < 86400) return `${Math.floor(s / 3600)} 小时前`;
  return `${Math.floor(s / 86400)} 天前`;
}

/** 紧凑相对时间：12s / 3m / 2h / 5d */
export function fmtAgoShort(seconds: number): string {
  const s = Math.max(0, seconds);
  if (s < 60) return `${Math.floor(s)}s`;
  if (s < 3600) return `${Math.floor(s / 60)}m`;
  if (s < 86400) return `${Math.floor(s / 3600)}h`;
  return `${Math.floor(s / 86400)}d`;
}

const pad = (n: number) => String(n).padStart(2, "0");

/** 倒计时：3:05:47 / 6天 23:35:12 */
export function fmtCountdown(seconds: number): string {
  const s = Math.max(0, Math.floor(seconds));
  const d = Math.floor(s / 86400);
  const h = Math.floor((s % 86400) / 3600);
  const m = Math.floor((s % 3600) / 60);
  const sec = s % 60;
  const clock = `${d ? pad(h) : h}:${pad(m)}:${pad(sec)}`;
  return d ? `${d}天 ${clock}` : clock;
}

/** 时长：2 小时 15 分 / 38 分 / 45 秒 */
export function fmtDuration(seconds: number): string {
  const s = Math.max(0, Math.round(seconds));
  if (s < 60) return `${s} 秒`;
  const d = Math.floor(s / 86400);
  const h = Math.floor((s % 86400) / 3600);
  const m = Math.floor((s % 3600) / 60);
  if (d) return `${d} 天 ${h} 小时`;
  if (h) return `${h} 小时 ${m} 分`;
  return `${m} 分`;
}

/** 生成速率：≥ 100 取整，其余保留 1 位；非有限值显示 — */
export function fmtRate(v: number | null | undefined): string {
  if (v == null || !Number.isFinite(v)) return "—";
  return v >= 100 ? nf.format(Math.round(v)) : v.toFixed(1);
}

/** 单轮耗时（毫秒）：<10 秒保留 1 位小数，<1 分钟取整秒，再长显示分秒 */
export function fmtMs(ms: number | null | undefined): string {
  if (ms == null || !Number.isFinite(ms) || ms <= 0) return "—";
  const s = ms / 1000;
  if (s < 10) return `${s.toFixed(1)} 秒`;
  const whole = Math.round(s);
  if (whole < 60) return `${whole} 秒`;
  return `${Math.floor(whole / 60)} 分 ${String(whole % 60).padStart(2, "0")} 秒`;
}

/** 将长 ID 截成 96f7e8cc…c9c */
export function shortId(id: string, head = 8, tail = 4): string {
  return id.length > head + tail + 1 ? `${id.slice(0, head)}…${id.slice(-tail)}` : id;
}

/** Hub 时区下当天已经过去的比例（0–1） */
export function hubDayFraction(at: number, tz: string): number {
  const [h, m, s] = fmtClock(at, tz).split(":").map(Number);
  return Math.min(1, Math.max(0, (h * 3600 + m * 60 + (s || 0)) / 86400));
}
