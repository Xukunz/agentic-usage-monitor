import { signal } from "@preact/signals";
import {
  ArrowDownRight,
  ArrowUpRight,
  CalendarPlus,
  ChartNoAxesCombined,
  Pencil,
  Scale,
  ShieldAlert,
  ShieldCheck,
  Tag,
  Trash2,
} from "lucide-preact";
import type { ComponentChildren } from "preact";
import { useRef, useState } from "preact/hooks";
import { api, ApiError } from "../lib/api";
import { dayKey, fmtClock, fmtDayLabel, fmtInt, fmtPct, fmtShortDay, fmtUsd, fmtUsdAxis, weekday } from "../lib/format";
import { invalidateAll, useApis } from "../lib/query";
import { hubDate, timezone } from "../lib/store";
import { poolLabel, QUOTA_TOOLS, TOOL_META } from "../lib/tools";
import type {
  AnomalyType,
  CompareRow,
  CompareWindow,
  EstimationMode,
  HistoryMonth,
  HistoryWindow,
  MonthWindowStats,
  Plan,
  Series,
  SeriesPoint,
  SubscriptionView,
  Tool,
  WindowKey,
  WindowStats,
} from "../lib/types";
import { BarChart, type BarVariant } from "./charts";
import { SectionTitle } from "./common";
import { BrandTile } from "./icons";
import { toast } from "./toast";
import { CardHeader, Money, Popover, Seg, Skeleton, Spinner, Tokens } from "./ui";

/** 公网网关只放行这一条订阅路径：档位、历史订阅月与横评数据都从这里取 */
export const subKey = (t: Tool) => `tools/${t}/subscription`;

/* ───────────── 归一化视图 ───────────── */

export type Norm = "raw" | "per1" | "per20";

function readNorm(): Norm {
  try {
    const v = localStorage.getItem("kedu:norm");
    if (v === "raw" || v === "per1" || v === "per20") return v;
  } catch {
    /* ignore */
  }
  return "per20";
}

export const norm = signal<Norm>(readNorm());

function setNorm(n: Norm) {
  norm.value = n;
  try {
    localStorage.setItem("kedu:norm", n);
  } catch {
    /* ignore */
  }
}

const NORM_OPTIONS: { value: Norm; label: string; title: string }[] = [
  { value: "raw", label: "原始美金", title: "推算满额与实际消耗的原始美金值" },
  { value: "per1", label: "每 $1 月费", title: "除以当时档位月费，消耗一栏即回本倍数" },
  { value: "per20", label: "折算 $20 基准档", title: "每 $1 月费 × 20，便于与 $20 档直接比较" },
];

const WINDOWS: { key: WindowKey; label: string; short: string }[] = [
  { key: "5h", label: "5 小时满额", short: "5h" },
  { key: "7d", label: "每周满额", short: "周" },
];

function windowValue(s: WindowStats | CompareWindow | null | undefined, n: Norm): number | null {
  if (!s) return null;
  if (n === "raw") return s.median;
  return n === "per1" ? s.per_dollar : s.per_20;
}

function spendValue(m: HistoryMonth, n: Norm): number | null {
  if (n === "raw") return m.cost_usd;
  if (m.roi == null) return null;
  return n === "per1" ? m.roi : m.roi * 20;
}

export function fmtX(v: number | null | undefined): string {
  if (v == null || !Number.isFinite(v)) return "—";
  return `${v >= 100 ? v.toFixed(0) : v >= 10 ? v.toFixed(1) : v.toFixed(2)}x`;
}

function fmtValue(v: number | null, n: Norm, kind: "window" | "spend"): string {
  if (v == null) return "—";
  return kind === "spend" && n === "per1" ? fmtX(v) : fmtUsd(v);
}

function fmtFee(v: number): string {
  return Number.isInteger(v) ? `$${fmtInt(v)}` : fmtUsd(v);
}

export function planLabel(p: Plan | null | undefined): string {
  if (!p) return "未设置";
  return p.monthly_fee_usd > 0 ? `${p.plan_name} · ${fmtFee(p.monthly_fee_usd)}/月` : `${p.plan_name} · 按量`;
}

const periodLabel = (m: { start: string; end: string }) => `${fmtShortDay(m.start)} → ${fmtShortDay(m.end)}`;

function Delta({ v, muted = false, title }: { v: number | null; muted?: boolean; title?: string }) {
  if (v == null || !Number.isFinite(v)) return <span class="text-ink-4">—</span>;
  const up = v >= 0;
  const tone = muted ? "text-ink-3" : up ? "text-good" : "text-bad";
  return (
    <span class={`inline-flex items-center gap-0.5 font-semibold ${tone}`} title={title}>
      {up ? <ArrowUpRight size={12} /> : <ArrowDownRight size={12} />}
      {up ? "+" : "−"}
      {fmtPct(Math.abs(v), Math.abs(v) >= 1 ? 0 : 1)}
    </span>
  );
}

function NerfBadge({ small = false }: { small?: boolean }) {
  return (
    <span class={`chip tone-bad gap-1 font-semibold ${small ? "!h-5 !px-1.5 !text-[11px]" : ""}`}>
      <ShieldAlert size={small ? 11 : 12} /> 疑似削减
    </span>
  );
}

/* ───────────── 档位胶囊与管理浮层 ───────────── */

const PRESETS: Record<Tool, [string, number][]> = {
  codex: [
    ["Plus", 20],
    ["Pro", 200],
    ["API 按量", 0],
  ],
  claude_code: [
    ["Pro", 20],
    ["Max", 100],
    ["Max", 200],
    ["API 按量", 0],
  ],
  antigravity: [
    ["Pro", 20],
    ["Ultra", 200],
    ["API 按量", 0],
  ],
  deepseek_harness: [
    ["API 按量", 0],
    ["Pro", 20],
  ],
};

function PlanPanel({ tool, view, onClose }: { tool: Tool; view: SubscriptionView; onClose: () => void }) {
  const today = hubDate.value || new Date().toISOString().slice(0, 10);
  const [name, setName] = useState("");
  const [fee, setFee] = useState("");
  const [from, setFrom] = useState(today);
  const [note, setNote] = useState("");
  const [busy, setBusy] = useState<string | null>(null);
  const [confirm, setConfirm] = useState<number | null>(null);
  const feeNum = Number(fee);
  const dup = view.plans.some((p) => p.effective_from === from);
  const dateOk = /^\d{4}-\d{2}-\d{2}$/.test(from);
  const valid = !!name.trim() && fee.trim() !== "" && Number.isFinite(feeNum) && feeNum >= 0 && dateOk && !dup;

  const send = async (tag: string, body: unknown, ok: [string, string]) => {
    setBusy(tag);
    try {
      await api(subKey(tool), body);
      toast.success(...ok);
      invalidateAll();
      return true;
    } catch (e) {
      toast.error("保存失败", (e as ApiError).message);
      return false;
    } finally {
      setBusy(null);
    }
  };

  const add = async () => {
    if (!valid || busy) return;
    const plan = { plan_name: name.trim(), monthly_fee_usd: feeNum, effective_from: from, note: note.trim() };
    const label = planLabel({ ...plan, id: 0, tool, created_at: "" });
    if (await send("add", { plan }, ["档位已保存", `${TOOL_META[tool].name} 自 ${from} 起为 ${label}，历史订阅月已按新档位重算。`])) {
      setName("");
      setFee("");
      setNote("");
      setFrom(today);
    }
  };

  return (
    <div class="max-h-[calc(100vh-24px)] overflow-y-auto overscroll-contain">
      <div class="border-b border-line p-4">
        <div class="text-[13.5px] font-semibold">订阅档位</div>
        <p class="m-0 mt-1 text-[12px] leading-relaxed text-ink-3">
          按生效日期记录升档 / 降档。历史订阅月按当时的档位计算回本倍数与归一化满额，换档不会污染以前的月份。
        </p>
        <ul class="m-0 mt-3 grid list-none gap-1.5 p-0">
          {view.plans.map((p) => {
            const current = p.id === view.current_plan?.id;
            const future = p.effective_from > today;
            return (
              <li class={`flex items-center gap-2.5 rounded-lg border px-2.5 py-2 ${current ? "border-line-2 bg-surface-2" : "border-line"}`}>
                <div class="min-w-0 flex-1">
                  <div class="flex flex-wrap items-center gap-1.5 text-[13px] font-semibold">
                    {planLabel(p)}
                    {current && <span class="chip tone-brand !h-5 !px-1.5 !text-[11px]">当前</span>}
                    {future && <span class="chip tone-info !h-5 !px-1.5 !text-[11px]">待生效</span>}
                  </div>
                  <div class="mt-0.5 truncate text-[11.5px] text-ink-3">
                    自 {p.effective_from} 起{p.note ? ` · ${p.note}` : ""}
                  </div>
                </div>
                {confirm === p.id ? (
                  <button
                    type="button"
                    class="btn btn-sm tone-bad"
                    disabled={busy !== null}
                    onClick={() =>
                      void send("del", { delete_plan: p.id }, ["档位记录已删除", `${planLabel(p)}（自 ${p.effective_from} 起）已移除。`]).then(() =>
                        setConfirm(null),
                      )
                    }
                  >
                    {busy === "del" && <Spinner size={12} />}
                    确认删除
                  </button>
                ) : (
                  <button
                    type="button"
                    class="btn btn-sm btn-ghost !px-2"
                    disabled={view.plans.length <= 1 || busy !== null}
                    title={view.plans.length <= 1 ? "至少保留一条档位记录" : "删除这条档位记录"}
                    aria-label={`删除 ${planLabel(p)}（自 ${p.effective_from} 起）`}
                    onClick={() => setConfirm(p.id)}
                  >
                    <Trash2 size={13} />
                  </button>
                )}
              </li>
            );
          })}
        </ul>
      </div>

      <form
        class="p-4"
        onSubmit={(e) => {
          e.preventDefault();
          void add();
        }}
      >
        <div class="flex items-center gap-1.5 text-[13px] font-semibold">
          <CalendarPlus size={14} /> 新增升 / 降档记录
        </div>
        <div class="mt-2.5 flex flex-wrap gap-1.5" role="group" aria-label="常用档位">
          {PRESETS[tool].map(([n, f]) => (
            <button
              type="button"
              class={`chip cursor-pointer transition-colors hover:border-line-3 hover:text-ink ${name === n && feeNum === f && fee !== "" ? "tone-brand" : ""}`}
              onClick={() => {
                setName(n);
                setFee(String(f));
              }}
            >
              {f > 0 ? `${n} $${f}` : n}
            </button>
          ))}
        </div>
        <div class="mt-3 grid grid-cols-2 gap-2.5">
          <label class="grid gap-1 text-[11.5px] text-ink-3">
            档位名称
            <input class="field h-9" value={name} maxLength={40} placeholder="如 Max" onInput={(e) => setName((e.target as HTMLInputElement).value)} />
          </label>
          <label class="grid gap-1 text-[11.5px] text-ink-3">
            月费（USD）
            <span class="relative block">
              <span class="pointer-events-none absolute top-1/2 left-2.5 -translate-y-1/2 text-[12.5px] text-ink-3">$</span>
              <input
                class="field h-9 w-full !pl-6 text-right tabular-nums"
                type="number"
                inputMode="decimal"
                min={0}
                step="0.01"
                value={fee}
                placeholder="0 为按量"
                onInput={(e) => setFee((e.target as HTMLInputElement).value)}
              />
            </span>
          </label>
          <label class="grid gap-1 text-[11.5px] text-ink-3">
            生效日期
            <input class={`field h-9 ${dup ? "field-dirty" : ""}`} type="date" value={from} required onInput={(e) => setFrom((e.target as HTMLInputElement).value)} />
          </label>
          <label class="grid gap-1 text-[11.5px] text-ink-3">
            备注（可选）
            <input class="field h-9" value={note} maxLength={200} placeholder="如 年付折扣" onInput={(e) => setNote((e.target as HTMLInputElement).value)} />
          </label>
        </div>
        <p class={`m-0 mt-2 text-[11.5px] leading-relaxed ${dup ? "text-warn" : "text-ink-3"}`}>
          {dup
            ? "这一天已有档位记录：先删除旧记录，或换一个生效日期。"
            : `生效日期建议与订阅刷新日（每月 ${view.day} 日）一致；订阅月内换档时，月费按天数加权。`}
        </p>
        <div class="mt-3.5 flex items-center justify-end gap-2">
          <button type="button" class="btn btn-sm btn-ghost" onClick={onClose}>
            关闭
          </button>
          <button type="submit" class="btn btn-sm btn-primary" disabled={!valid || busy !== null}>
            {busy === "add" && <Spinner size={12} />}
            保存档位
          </button>
        </div>
      </form>
    </div>
  );
}

export function PlanTag({ tool, view }: { tool: Tool; view: SubscriptionView | undefined }) {
  const anchor = useRef<HTMLButtonElement>(null);
  const [open, setOpen] = useState(false);
  const close = () => setOpen(false);
  return (
    <>
      <button
        ref={anchor}
        type="button"
        class="chip group cursor-pointer gap-1.5 transition-colors hover:border-line-3 hover:text-ink"
        aria-haspopup="dialog"
        aria-expanded={open}
        disabled={!view}
        onClick={() => setOpen((o) => !o)}
        title="管理订阅档位"
      >
        <Tag size={12} />
        <span class="hidden sm:inline">当前档位</span>
        {view ? <b class="font-semibold text-ink">{planLabel(view.current_plan)}</b> : <Skeleton class="h-3 w-16" />}
        <Pencil size={11} class="text-ink-4 transition-colors group-hover:text-ink-2" />
      </button>
      <Popover anchor={anchor} open={open && !!view} onClose={close} align="start" class="w-[min(360px,calc(100vw-24px))]" label="管理订阅档位">
        {view && <PlanPanel tool={tool} view={view} onClose={close} />}
      </Popover>
    </>
  );
}

/* ───────────── 历史订阅月 · 防削减对比 ───────────── */

/** 「排除异常/重置窗口」开关：默认开启，选择保存在浏览器 */
function readExclude(): boolean {
  try {
    return localStorage.getItem("kedu:exclude-anomalies") !== "0";
  } catch {
    return true;
  }
}

export const excludeAnomalies = signal<boolean>(readExclude());

function setExclude(v: boolean) {
  excludeAnomalies.value = v;
  try {
    localStorage.setItem("kedu:exclude-anomalies", v ? "1" : "0");
  } catch {
    /* ignore */
  }
}

type Variant = "clean" | "all";

const MODE_LABEL: Record<EstimationMode, string> = {
  standard: "标准样本",
  approx: "近似推算",
  delta_approx: "差分推算",
};

const ANOMALY_LABEL: Record<AnomalyType, string> = {
  mid_window_reset: "官方中途重置",
  outlier: "离群窗口",
};

type Leveled = { value: number | null; per_dollar: number | null; per_20: number | null };

function levelValue(l: Leveled | null | undefined, n: Norm): number | null {
  if (!l) return null;
  return n === "raw" ? l.value : n === "per1" ? l.per_dollar : l.per_20;
}

const NORM_SUFFIX: Record<Norm, string> = { raw: "", per1: " · 每 $1", per20: " · 折 $20" };

function monthStats(s: MonthWindowStats | undefined, vk: Variant): WindowStats | undefined {
  return vk === "all" ? s?.all : s;
}

function sufficient(view: SubscriptionView, months: HistoryMonth[], gi: number, w: WindowKey, m: HistoryMonth, vk: Variant) {
  const s = monthStats(m.groups[gi]?.[w], vk);
  if (!s || s.mom == null || !s.mom_base) return false;
  const base = monthStats(months.find((x) => x.start === s.mom_base)?.groups[gi]?.[w], vk);
  const min = view.min_samples[w];
  return s.normalized_samples >= min && !!base && base.normalized_samples >= min;
}

function ExcludeSwitch() {
  const on = excludeAnomalies.value;
  return (
    <button
      type="button"
      role="switch"
      aria-checked={on}
      class="switch-chip"
      title={on ? "无法挽救的中途重置与离群窗口不参与基准、中位数和环比；点击改为包含全部窗口" : "当前包含全部窗口；点击排除异常与重置窗口"}
      onClick={() => setExclude(!on)}
    >
      <span class="switch-track" aria-hidden="true">
        <span class="switch-knob" />
      </span>
      排除异常/重置窗口
    </button>
  );
}

function ModeTag({ mode, anomaly }: { mode: EstimationMode | null; anomaly?: AnomalyType | null }) {
  if (anomaly && !mode) return <span class="chip tone-bad !h-[18px] !px-1.5 !text-[10.5px]">{ANOMALY_LABEL[anomaly]}</span>;
  if (!mode) return null;
  const tone = mode === "standard" ? "" : "tone-warn";
  return <span class={`chip ${tone} !h-[18px] !px-1.5 !text-[10.5px]`}>{MODE_LABEL[mode]}</span>;
}

function WindowLine({ w, n, kind, tz }: { w: HistoryWindow; n: Norm; kind: WindowKey; tz: string }) {
  const range =
    kind === "5h"
      ? `${fmtClock(w.start, tz, false)}–${fmtClock(w.end, tz, false)}`
      : `${fmtShortDay(dayKey(w.start, tz))} → ${fmtShortDay(dayKey(w.end, tz))}`;
  const v = levelValue(w, n);
  return (
    <div class={`rounded-md border px-2 py-1.5 ${w.excluded ? "border-dashed border-[color-mix(in_oklab,var(--bad-fill)_45%,transparent)]" : "border-line"}`}>
      <div class="flex items-center justify-between gap-2">
        <span class="font-medium tabular-nums">
          {range}
          {w.current && <span class="ml-1 text-ink-3">进行中</span>}
        </span>
        <span class="flex items-center gap-1">
          <ModeTag mode={w.estimation_mode} anomaly={w.anomaly_type} />
          {w.anomaly_type && w.estimation_mode && <span class="chip tone-bad !h-[18px] !px-1.5 !text-[10.5px]">{ANOMALY_LABEL[w.anomaly_type]}</span>}
        </span>
      </div>
      <div class="mt-0.5 flex items-center justify-between gap-2 text-ink-3">
        <span>
          已用 {w.used_percent != null ? `${w.used_percent}%` : "—"}
          {w.cost_usd != null && ` · ${fmtUsd(w.cost_usd)}`}
        </span>
        <b class={`font-semibold ${w.excluded ? "text-ink-3 line-through decoration-1" : "text-ink"}`}>{v != null ? fmtUsd(v) : "—"}</b>
      </div>
      {w.anomaly_reason ? (
        <div class="mt-0.5 leading-snug text-bad">{w.anomaly_reason}</div>
      ) : (
        w.basis && w.estimation_mode !== "standard" && <div class="mt-0.5 leading-snug text-ink-3">{w.basis}</div>
      )}
    </div>
  );
}

function PointTip({ p, vk, n, kind, tz }: { p: SeriesPoint; vk: Variant; n: Norm; kind: WindowKey; tz: string }) {
  const s = p[vk];
  const v = levelValue(s, n);
  const head =
    kind === "5h"
      ? `${fmtDayLabel(p.key)} ${weekday(p.key)}`
      : `${fmtDayLabel(dayKey(p.windows[0].start, tz))} 起的周窗口`;
  const shown = p.windows.slice(-5);
  return (
    <div class="grid gap-1.5 text-[12px]">
      <div class="flex items-center justify-between gap-2 font-semibold">
        {head}
        {s && <ModeTag mode={s.ghost ? null : s.mode} anomaly={s.ghost ? (p.windows[0].anomaly_type ?? "outlier") : null} />}
      </div>
      <div class="flex items-baseline justify-between gap-3">
        <span class="text-ink-3">{kind === "5h" ? "当天满额中位数" : "推算满额"}</span>
        <b class="text-[14px] font-semibold">{v != null ? fmtUsd(v) : "—"}</b>
      </div>
      {kind === "5h" && s && (
        <div class="text-ink-3">
          当天 {p.windows.length} 个窗口，
          {s.ghost
            ? "全部为异常窗口，默认不参与统计"
            : s.standard
              ? `取 ${s.standard} 个标准样本的中位数`
              : `没有标准样本，用 ${s.samples} 个近似样本兜底`}
          {!s.ghost && s.total > s.samples && s.standard > 0 && `（另有 ${s.total - s.samples} 个近似样本）`}
        </div>
      )}
      <div class="grid gap-1">
        {shown.map((w) => (
          <WindowLine w={w} n={n} kind={kind} tz={tz} />
        ))}
        {p.windows.length > shown.length && <div class="text-ink-4">另有 {p.windows.length - shown.length} 个更早的窗口</div>}
      </div>
    </div>
  );
}

function Legend() {
  const sw = (kind: "solid" | "approx" | "anomaly") => (
    <svg width="12" height="10" aria-hidden="true" class="flex-none">
      {kind === "solid" && <rect width="12" height="10" rx="2" fill="var(--ink-3)" />}
      {kind === "approx" && (
        <>
          <rect width="12" height="10" rx="2" fill="var(--ink-3)" fill-opacity="0.55" />
          <path d="M-2,8 L4,-2 M2,12 L10,-2 M8,12 L14,2" stroke="var(--surface)" stroke-width="1.4" stroke-opacity="0.7" />
        </>
      )}
      {kind === "anomaly" && <rect x="0.6" y="0.6" width="10.8" height="8.8" rx="2" fill="var(--ink-3)" fill-opacity="0.15" stroke="var(--ink-3)" stroke-dasharray="2.5 2" />}
    </svg>
  );
  return (
    <div class="mt-1.5 flex flex-wrap items-center gap-x-3 gap-y-1 text-[11px] text-ink-3">
      <span class="inline-flex items-center gap-1">{sw("solid")}标准</span>
      <span class="inline-flex items-center gap-1">{sw("approx")}近似 / 差分</span>
      <span class="inline-flex items-center gap-1">{sw("anomaly")}异常（已排除）</span>
      <span class="inline-flex items-center gap-1">
        <svg width="14" height="6" aria-hidden="true">
          <line x1="0" x2="14" y1="3" y2="3" stroke="var(--ink-2)" stroke-width="1.2" stroke-dasharray="4 3" />
        </svg>
        此前基准
      </span>
    </div>
  );
}

function TrendCard({ title, latest, delta, children }: { title: string; latest: ComponentChildren; delta?: ComponentChildren; children: ComponentChildren }) {
  return (
    <div class="flex min-w-0 flex-col rounded-xl border border-line bg-surface-2/60 p-3">
      <div class="flex items-start justify-between gap-2">
        <div class="min-w-0">
          <div class="text-[12px] text-ink-3">{title}</div>
          <div class="mt-0.5 text-[17px] font-semibold tracking-tight">{latest}</div>
        </div>
        <div class="text-right text-[11.5px]">{delta}</div>
      </div>
      <div class="mt-1">{children}</div>
    </div>
  );
}

function WindowSeriesCard({ kind, series, vk, n, color, tz }: { kind: WindowKey; series: Series; vk: Variant; n: Norm; color: string; tz: string }) {
  const pts = series.points;
  const t = series.trend[vk];
  const unit = kind === "5h" ? "个窗口" : "周";
  const recent = levelValue(t.recent_value, n);
  const base = levelValue(t.baseline, n);
  const chartPoints = pts.map((p) => ({
    key: p.key,
    label: kind === "5h" ? fmtShortDay(p.key) : fmtShortDay(dayKey(p.windows[0].start, tz)),
    values: [levelValue(p[vk], n) ?? 0],
  }));
  const variantOf = (i: number): BarVariant => {
    const s = pts[i]?.[vk];
    if (!s) return undefined;
    if (s.ghost || (vk === "all" && s.anomalies > 0 && s.anomalies === s.samples)) return "anomaly";
    return s.mode === "standard" ? undefined : "approx";
  };
  return (
    <TrendCard
      title={`${kind === "5h" ? "5 小时满额 · 按天" : "每周满额 · 按周"}${NORM_SUFFIX[n]}`}
      latest={
        recent != null ? (
          <>
            {fmtUsd(recent)}
            <span class="ml-1.5 text-[11.5px] font-normal text-ink-3">
              {t.prior === 0 ? `仅 1 ${kind === "5h" ? "个窗口" : "周"}，暂无对比` : `近 ${t.recent} ${unit}中位数`}
            </span>
          </>
        ) : (
          <span class="text-ink-3">暂无样本</span>
        )
      }
      delta={
        t.change != null ? (
          <>
            <Delta v={t.change} muted={t.low_sample} title={t.low_sample ? "样本较少，仅供参考" : undefined} />
            <div class="text-ink-4">
              较此前 {t.prior} {unit}
            </div>
          </>
        ) : undefined
      }
    >
      <BarChart
        points={chartPoints}
        series={[{ key: "v", name: "满额", color }]}
        height={150}
        highlightKey={pts[pts.length - 1]?.key}
        axisFormat={fmtUsdAxis}
        ariaLabel={`${kind === "5h" ? "5 小时满额按天" : "每周满额按周"}走势`}
        emptyText="暂无满额样本"
        variant={variantOf}
        reference={base != null ? { value: base, label: `基准 ${fmtUsd(base)}` } : null}
        tooltip={(i) => <PointTip p={pts[i]} vk={vk} n={n} kind={kind} tz={tz} />}
      />
      <div class="mt-auto flex flex-wrap items-center justify-between gap-x-2 text-[11px] text-ink-3">
        <span>
          {series.valued} 个有效窗口 · 标准 {series.standard} · 近似 {series.approx}
          {series.excluded > 0 && ` · ${vk === "clean" ? "已排除" : "含"} ${series.excluded} 个异常`}
        </span>
        {t.low_sample && t.change != null && <span class="text-ink-4">样本较少，仅供参考</span>}
      </div>
    </TrendCard>
  );
}

function SpendTip({ m, n }: { m: HistoryMonth; n: Norm }) {
  const rows: [string, ComponentChildren][] = [
    ["档位", `${planLabel(m.plan)}${m.plan_changes.length ? " · 期内换档" : ""}`],
    ["等价美金", fmtUsd(m.cost_usd)],
    ["回本倍数", fmtX(m.roi)],
  ];
  if (n === "per20" && m.roi != null) rows.push(["折算 $20 档", fmtUsd(m.roi * 20)]);
  if (m.current && m.projected_roi != null) rows.push(["预计整月", fmtX(m.projected_roi)]);
  return (
    <div class="grid gap-1.5 text-[12px]">
      <div class="flex items-center justify-between gap-2 font-semibold">
        {fmtDayLabel(m.start)} → {fmtDayLabel(m.end)}
        {m.current && <span class="chip !h-5 !px-1.5 !text-[11px]">进行中</span>}
      </div>
      {rows.map(([k, v]) => (
        <div class="flex items-center justify-between gap-3">
          <span class="text-ink-3">{k}</span>
          <span class="text-right font-medium">{v}</span>
        </div>
      ))}
    </div>
  );
}

function SpendCard({ months, n, color }: { months: HistoryMonth[]; n: Norm; color: string }) {
  const cur = months[months.length - 1];
  const latest = cur ? spendValue(cur, n) : null;
  return (
    <TrendCard
      title={n === "raw" ? "月等效消耗 · 按订阅月" : n === "per1" ? "月等效消耗 · 回本倍数" : "月等效消耗 · 折 $20"}
      latest={
        cur ? (
          <>
            {fmtValue(latest, n, "spend")}
            <span class="ml-1.5 text-[11.5px] font-normal text-ink-3">本期{cur.roi != null && n === "raw" ? ` · 回本 ${fmtX(cur.roi)}` : ""}</span>
          </>
        ) : (
          "—"
        )
      }
      delta={
        cur?.current && cur.projected_roi != null && n !== "raw" ? (
          <>
            <div class="font-semibold text-ink-2">{n === "per1" ? fmtX(cur.projected_roi) : fmtUsd(cur.projected_roi * 20)}</div>
            <div class="text-ink-4">预计整月</div>
          </>
        ) : undefined
      }
    >
      <BarChart
        points={months.map((m) => ({ key: m.start, label: fmtShortDay(m.start), values: [spendValue(m, n) ?? 0] }))}
        series={[{ key: "v", name: "消耗", color }]}
        height={150}
        highlightKey={months.find((m) => m.current)?.start}
        axisFormat={n === "per1" ? (v) => `${v}x` : fmtUsdAxis}
        ariaLabel="月等效消耗按订阅月走势"
        emptyText="暂无用量"
        variant={(i) => (months[i]?.current ? "approx" : undefined)}
        tooltip={(i) => <SpendTip m={months[i]} n={n} />}
      />
      <div class="mt-auto text-[11px] text-ink-3">浅色斜纹为进行中的订阅月</div>
    </TrendCard>
  );
}

function PlanCell({ m }: { m: HistoryMonth }) {
  const change = m.plan_changes[m.plan_changes.length - 1];
  return (
    <div class="leading-tight">
      <div class="font-medium" title={m.plan_assumed ? "早于首条档位记录，沿用最早档位" : undefined}>
        {m.plan ? m.plan.plan_name : "—"}
        {m.plan_assumed && <span class="text-ink-4">*</span>}
        {change && <span class="text-ink-3"> → {change.plan_name}</span>}
      </div>
      <div class="text-[11.5px] text-ink-3">{m.fee_usd > 0 ? `${fmtFee(Math.round(m.fee_usd * 100) / 100)}/月${change ? " · 加权" : ""}` : "按量"}</div>
    </div>
  );
}

function WindowCell({ m, vk, n, min }: { m: MonthWindowStats | undefined; vk: Variant; n: Norm; min: number }) {
  const s = monthStats(m, vk);
  const v = windowValue(s, n);
  const excluded = vk === "clean" && m ? m.excluded : 0;
  if (!s || v == null)
    return (
      <div class="leading-tight text-ink-4">
        无样本
        {excluded > 0 && <div class="text-[11.5px]">排除 {excluded} 个异常</div>}
      </div>
    );
  const thin = s.normalized_samples < min;
  const detail = [`${s.samples} 样本`];
  if (s.approx) detail.push(`${s.approx} 近似`);
  if (excluded) detail.push(`排除 ${excluded}`);
  return (
    <div class="leading-tight">
      <div class={`font-semibold ${thin ? "text-ink-3" : ""}`}>{fmtUsd(v)}</div>
      <div class="text-[11.5px] text-ink-3" title={thin ? `样本少于 ${min} 个，不参与削减判定` : undefined}>
        {detail.join(" · ")}
        {thin ? " · 偏少" : ""}
      </div>
    </div>
  );
}

function MomCell({
  view,
  months,
  m,
  gi,
  vk,
  start = false,
}: {
  view: SubscriptionView;
  months: HistoryMonth[];
  m: HistoryMonth;
  gi: number;
  vk: Variant;
  start?: boolean;
}) {
  return (
    <div class={`grid gap-0.5 text-[12px] ${start ? "justify-start" : "justify-end"}`}>
      {WINDOWS.map(({ key, short }) => {
        const s = monthStats(m.groups[gi]?.[key], vk);
        const ok = sufficient(view, months, gi, key, m, vk);
        return (
          <div class={`flex items-center gap-1.5 ${start ? "" : "justify-end"}`}>
            <span class="text-ink-4">{short}</span>
            <Delta
              v={s?.mom ?? null}
              muted={!ok}
              title={s?.mom_base ? `对比 ${fmtShortDay(s.mom_base)} 期${ok ? "" : "（样本不足，仅供参考）"}` : undefined}
            />
          </div>
        );
      })}
    </div>
  );
}

/** 最近一次按订阅月的疑似削减（任一额度池、任一窗口） */
function latestNerf(months: HistoryMonth[], vk: Variant) {
  for (const m of months)
    for (const g of m.groups)
      for (const w of WINDOWS) {
        const s = monthStats(g[w.key], vk);
        if (s?.nerf_warning) return { m, pool: g.name, w, s };
      }
  return null;
}

const monthNerf = (m: HistoryMonth, vk: Variant) => (vk === "clean" ? m.nerf_warning : m.nerf_warning_all);

export function SubscriptionHistory({ tool, view }: { tool: Tool; view: SubscriptionView | undefined }) {
  const [pool, setPool] = useState(0);
  if (!view) {
    return (
      <div class="card p-5">
        <Skeleton class="h-7 w-56" />
        <div class="mt-5 grid gap-3 md:grid-cols-3">
          <Skeleton class="h-44 w-full" />
          <Skeleton class="h-44 w-full" />
          <Skeleton class="h-44 w-full" />
        </div>
        <Skeleton class="mt-4 h-32 w-full" />
      </div>
    );
  }
  const meta = TOOL_META[tool];
  const tz = timezone.value;
  const months = view.months; // 倒序
  const asc = [...months].reverse();
  const paid = months.some((m) => m.fee_usd > 0);
  const n: Norm = paid ? norm.value : "raw";
  const vk: Variant = excludeAnomalies.value ? "clean" : "all";
  const groups = months[0]?.groups ?? [];
  const hasQuota = groups.length > 0;
  const gi = Math.min(pool, Math.max(0, groups.length - 1));
  const series = view.granular[gi];
  const threshold = fmtPct(Math.abs(view.nerf_threshold), 0);

  const trendAlerts = hasQuota && series
    ? WINDOWS.filter((w) => series[w.key].trend[vk].nerf_warning).map((w) => ({ w, t: series[w.key].trend[vk] }))
    : [];
  const monthAlert = latestNerf(months, vk);
  const unitOf = (k: WindowKey) => (k === "5h" ? "个窗口" : "周");
  const normLabel = n === "raw" ? "原始美金" : n === "per1" ? "每 $1 月费" : "折 $20";

  return (
    <div class="card p-4 sm:p-5">
      <CardHeader
        icon={<ChartNoAxesCombined size={15} />}
        title="历史周期防削减对比"
        subtitle={`5h 按天 · 周额度按周 · 消耗按订阅月（每月 ${view.day} 日）· 账号级`}
        actions={
          <>
            {hasQuota && groups.length > 1 && (
              <Seg label="额度池" value={String(gi)} onChange={(v) => setPool(Number(v))} options={groups.map((g, i) => ({ value: String(i), label: poolLabel(g.name) }))} />
            )}
            {paid && <Seg<Norm> label="对比口径" value={n} onChange={setNorm} options={NORM_OPTIONS} />}
            {hasQuota && <ExcludeSwitch />}
          </>
        }
      />

      {!paid && (
        <p class="m-0 mt-3 rounded-lg border border-line bg-surface-2 px-3 py-2 text-[12px] text-ink-3">
          当前档位为按量计费（月费 $0），不做跨档位归一化，仅按订阅月展示等价消耗。可在「当前档位」里改为包月档位。
        </p>
      )}

      {trendAlerts.length > 0 || monthAlert ? (
        <div class="mt-3 flex items-start gap-2.5 rounded-lg border px-3 py-2.5 text-[12.5px] tone-bad">
          <ShieldAlert size={16} class="mt-px flex-none" />
          <div class="grid gap-1">
            {trendAlerts.map(({ w, t }) => (
              <div>
                <b class="font-semibold">疑似削减：</b>
                {series?.name ? `${poolLabel(series.name)} 池 ` : ""}最近 {t.recent} {unitOf(w.key)}的{w.label}中位数（{normLabel}）
                {fmtUsd(levelValue(t.recent_value, n))}，较此前 {t.prior} {unitOf(w.key)}的 {fmtUsd(levelValue(t.baseline, n))} 下降{" "}
                <b class="font-semibold">{fmtPct(Math.abs(t.change ?? 0))}</b>
                {t.low_sample ? "（样本较少，仅供参考）" : "。"}
              </div>
            ))}
            {monthAlert && (
              <div>
                <b class="font-semibold">{trendAlerts.length ? "按订阅月：" : "疑似削减："}</b>
                {periodLabel(monthAlert.m)} 期{monthAlert.pool ? ` ${poolLabel(monthAlert.pool)} 池` : ""} {monthAlert.w.label}按每 $1 月费计较{" "}
                {monthAlert.s.mom_base ? `${fmtShortDay(monthAlert.s.mom_base)} 期` : "对比月"}下降{" "}
                <b class="font-semibold">{fmtPct(Math.abs(monthAlert.s.mom ?? 0))}</b>（{monthAlert.s.normalized_samples} 个样本）。
              </div>
            )}
            <div class="text-[11.5px] opacity-85">降幅超过 {threshold} 即提示；归一化已排除换档影响，建议对照官方公告确认。</div>
          </div>
        </div>
      ) : (
        hasQuota &&
        paid &&
        series && (
          <div class="mt-3 flex flex-wrap items-center gap-x-2 gap-y-1 text-[12px] text-ink-3">
            <ShieldCheck size={14} class="text-good" />
            近期满额没有超过 {threshold} 的降幅：
            {WINDOWS.map((w) => {
              const t = series[w.key].trend[vk];
              return (
                <span class="inline-flex items-center gap-1">
                  {w.short}
                  {t.change != null ? <Delta v={t.change} muted={t.low_sample} /> : <span class="text-ink-4">样本不足</span>}
                </span>
              );
            })}
            {WINDOWS.some((w) => series[w.key].trend[vk].low_sample && series[w.key].trend[vk].change != null) && (
              <span class="text-ink-4">（灰色为样本较少，仅供参考）</span>
            )}
          </div>
        )
      )}

      <div class={`mt-4 grid gap-3 ${hasQuota ? "lg:grid-cols-3" : ""}`}>
        {hasQuota && series && WINDOWS.map((w) => <WindowSeriesCard kind={w.key} series={series[w.key]} vk={vk} n={n} color={meta.color} tz={tz} />)}
        <SpendCard months={asc} n={n} color={meta.color} />
      </div>
      {hasQuota && <Legend />}

      {/* 历史对比表 */}
      <div class="mt-4 hidden overflow-x-auto rounded-xl border border-line md:block">
        <table class="tbl">
          <thead>
            <tr>
              <th>订阅周期</th>
              <th class="l">档位 / 月费</th>
              <th>等价美金</th>
              <th>回本倍数</th>
              {hasQuota && (
                <>
                  <th>5h 满额{n === "per1" ? "（每 $1）" : n === "per20" ? "（折 $20）" : ""}</th>
                  <th>周满额{n === "per1" ? "（每 $1）" : n === "per20" ? "（折 $20）" : ""}</th>
                  <th title="按每 $1 月费归一化后的环比">环比（归一化）</th>
                </>
              )}
            </tr>
          </thead>
          <tbody>
            {months.map((m) => (
              <tr class={monthNerf(m, vk) ? "bg-[color-mix(in_oklab,var(--bad-fill)_6%,transparent)]" : ""}>
                <td>
                  <div class="flex flex-wrap items-center gap-1.5 font-medium">
                    {periodLabel(m)}
                    {m.current && <span class="chip !h-5 !px-1.5 !text-[11px]">进行中 · {fmtPct(m.elapsed_ratio, 0)}</span>}
                    {monthNerf(m, vk) && <NerfBadge small />}
                  </div>
                  <div class="text-[11.5px] text-ink-3">
                    <Tokens value={m.tokens} /> · {fmtInt(m.events)} 轮
                  </div>
                </td>
                <td class="l">
                  <PlanCell m={m} />
                </td>
                <td>
                  <Money value={m.cost_usd} inline class="font-semibold" />
                  {m.unpriced > 0 && <div class="text-[11px] text-warn">{m.unpriced} 轮待定价</div>}
                </td>
                <td>
                  <div class="font-semibold">{fmtX(m.roi)}</div>
                  {m.current && m.projected_roi != null && <div class="text-[11.5px] text-ink-3">预计 {fmtX(m.projected_roi)}</div>}
                </td>
                {hasQuota && (
                  <>
                    <td>
                      <WindowCell m={m.groups[gi]?.["5h"]} vk={vk} n={n} min={view.min_samples["5h"]} />
                    </td>
                    <td>
                      <WindowCell m={m.groups[gi]?.["7d"]} vk={vk} n={n} min={view.min_samples["7d"]} />
                    </td>
                    <td>
                      <MomCell view={view} months={months} m={m} gi={gi} vk={vk} />
                    </td>
                  </>
                )}
              </tr>
            ))}
          </tbody>
        </table>
      </div>

      {/* 移动端：卡片 */}
      <div class="mt-4 grid gap-2.5 md:hidden">
        {months.map((m) => (
          <div class={`rounded-xl border p-3 ${monthNerf(m, vk) ? "border-[color-mix(in_oklab,var(--bad-fill)_35%,transparent)]" : "border-line"}`}>
            <div class="flex flex-wrap items-center justify-between gap-1.5">
              <div class="flex flex-wrap items-center gap-1.5 text-[13px] font-semibold">
                {periodLabel(m)}
                {m.current && <span class="chip !h-5 !px-1.5 !text-[11px]">进行中</span>}
                {monthNerf(m, vk) && <NerfBadge small />}
              </div>
              <span class="text-[12px] text-ink-3">{planLabel(m.plan)}</span>
            </div>
            <div class="mt-2.5 grid grid-cols-3 gap-2 text-[12px]">
              <div>
                <div class="text-ink-3">等价美金</div>
                <Money value={m.cost_usd} inline class="font-semibold" />
              </div>
              <div>
                <div class="text-ink-3">回本倍数</div>
                <div class="font-semibold">{fmtX(m.roi)}</div>
              </div>
              <div>
                <div class="text-ink-3">Token</div>
                <Tokens value={m.tokens} unit={false} class="font-semibold" />
              </div>
              {hasQuota &&
                WINDOWS.map((w) => {
                  const g = m.groups[gi]?.[w.key];
                  const s = monthStats(g, vk);
                  const v = windowValue(s, n);
                  return (
                    <div>
                      <div class="text-ink-3">{w.label}</div>
                      <div class="font-semibold">{v != null ? fmtUsd(v) : "—"}</div>
                      <div class="text-[11px] text-ink-3">
                        {s?.samples ?? 0} 样本{vk === "clean" && g?.excluded ? ` · 排除 ${g.excluded}` : ""}
                      </div>
                    </div>
                  );
                })}
              {hasQuota && (
                <div>
                  <div class="text-ink-3">环比</div>
                  <MomCell view={view} months={months} m={m} gi={gi} vk={vk} start />
                </div>
              )}
            </div>
          </div>
        ))}
      </div>

      <p class="m-0 mt-3 text-[11.5px] leading-relaxed text-ink-3">
        {hasQuota
          ? `满额 = 窗口已用美金 ÷ 已用比例。使用率 ≥ ${view.rules.standard_pct}% 且全部已定价为标准样本；${view.rules.approx_pct["5h"]}%（周 ${view.rules.approx_pct["7d"]}%）以上或已定价 Token ≥ ${fmtPct(view.rules.priced_ratio, 0)} 为近似样本；窗口残缺或中途重置时取使用率增量 ≥ ${view.rules.delta_pct}% 的连续快照差分推算。使用率回落 ≥ ${view.rules.reset_drop} 个百分点或提前出现新窗口视为官方中途重置；偏离历史中位数 ${view.rules.outlier_band[0]}–${view.rules.outlier_band[1]} 倍之外为离群窗口，开关开启时二者都不参与基准与环比。5h 取最近 ${view.rules.recent["5h"][0]}–${view.rules.recent["5h"][1]} 个窗口、周取最近 ${view.rules.recent["7d"][0]}–${view.rules.recent["7d"][1]} 周的中位数对比此前历史，降幅超过 ${threshold} 提示疑似削减。每 $1 月费 = 满额 ÷ 窗口当天的档位月费，折算 $20 = 每 $1 × 20。`
          : "订阅月按当前刷新日回溯，只列出有用量的月份。"}
        {months.some((m) => m.plan_assumed) && " 带 * 的月份早于首条档位记录，沿用最早档位。"}
      </p>
    </div>
  );
}

/* ───────────── 订阅性价比横评（概览页） ───────────── */

function primaryGroup(row: CompareRow) {
  return row.groups.find((g) => g["5h"] || g["7d"]) ?? row.groups[0];
}

function bestBy(rows: (CompareRow | undefined)[], pick: (r: CompareRow) => number | null | undefined): Tool | null {
  let best: Tool | null = null;
  let max = -Infinity;
  let count = 0;
  for (const r of rows) {
    const v = r ? pick(r) : null;
    if (v == null || !Number.isFinite(v)) continue;
    count++;
    if (v > max) {
      max = v;
      best = r!.tool;
    }
  }
  return count > 1 ? best : null;
}

function Best() {
  return <span class="chip tone-good !h-5 !px-1.5 !text-[11px]">最高</span>;
}

/** 横评的满额密度：优先用最近若干窗口的中位数（细粒度趋势），没有时退回最近订阅月 */
function density(w: CompareWindow | null | undefined): number | null {
  if (!w) return null;
  return w.trend?.recent_value.per_20 ?? w.per_20;
}

function DensityRow({ label, w, best, unit }: { label: string; w: CompareWindow | null | undefined; best: boolean; unit: string }) {
  const v = density(w);
  const t = w?.trend;
  const fromTrend = t?.recent_value.per_20 != null;
  return (
    <div class="flex items-center justify-between gap-2 py-1.5">
      <span class="text-[12px] text-ink-3">{label}</span>
      <span class="flex items-center gap-1.5 text-right">
        {best && <Best />}
        {w && v != null ? (
          <span>
            <b class="text-[14px] font-semibold">{fmtUsd(v)}</b>
            <span class="ml-1 text-[11px] text-ink-3">
              {fromTrend ? `近 ${t!.recent} ${unit}` : `${w.samples} 样本${w.current ? "" : ` · ${fmtShortDay(w.period_start)} 期`}`}
            </span>
            {fromTrend && t!.change != null && (
              <span class="ml-1 text-[11px]">
                <Delta v={t!.change} muted={t!.low_sample} title={`较此前 ${t!.prior} ${unit}${t!.low_sample ? "（样本较少，仅供参考）" : ""}`} />
              </span>
            )}
          </span>
        ) : (
          <span class="text-[12px] text-ink-4">暂无样本</span>
        )}
        {(w?.nerf_warning || t?.nerf_warning) && <ShieldAlert size={13} class="text-bad" aria-label="疑似削减" />}
      </span>
    </div>
  );
}

export function ValueCompare() {
  const q = useApis<SubscriptionView>(QUOTA_TOOLS.map(subKey), { refreshMs: 120_000 });
  const rows = q.data.map((v) => v?.compare);
  const bestRoi = bestBy(rows, (r) => r.roi);
  const best5 = bestBy(rows, (r) => density(primaryGroup(r)?.["5h"]));
  const best7 = bestBy(rows, (r) => density(primaryGroup(r)?.["7d"]));
  return (
    <>
      <SectionTitle
        aside={
          <span class="inline-flex items-center gap-1.5 text-[12px] text-ink-3">
            <Scale size={13} /> 按当前生效档位 · 满额折算到 $20 基准档
          </span>
        }
      >
        订阅性价比横评
      </SectionTitle>
      <div class="grid gap-3 md:grid-cols-3 md:gap-4">
        {QUOTA_TOOLS.map((t, i) => {
          const r = rows[i];
          const meta = TOOL_META[t];
          if (!r)
            return (
              <div class="card p-4">
                <Skeleton class="h-9 w-40" />
                <Skeleton class="mt-4 h-8 w-24" />
                <Skeleton class="mt-4 h-4 w-full" />
                <Skeleton class="mt-2 h-4 w-full" />
              </div>
            );
          const g = primaryGroup(r);
          const other = r.groups.find((x) => x !== g && (x["5h"] || x["7d"]));
          return (
            <div class="card relative overflow-hidden p-4">
              <span class="absolute inset-x-0 top-0 h-[2px]" style={{ background: `linear-gradient(90deg, ${meta.color}, transparent 70%)` }} />
              <div class="flex items-start justify-between gap-2">
                <div class="flex min-w-0 items-center gap-2.5">
                  <BrandTile tool={t} size={32} />
                  <div class="min-w-0">
                    <div class="truncate text-[13.5px] font-semibold">{meta.name}</div>
                    <div class="truncate text-[12px] text-ink-3">{planLabel(r.plan)}</div>
                  </div>
                </div>
                {r.nerf_warning && <NerfBadge small />}
              </div>
              <div class="mt-3.5 flex items-end justify-between gap-2">
                <div>
                  <div class="flex items-center gap-1.5 text-[12px] text-ink-3">本订阅月回本 {t === bestRoi && <Best />}</div>
                  <div class="mt-0.5 text-[26px] leading-none font-semibold tracking-[-0.02em]">{fmtX(r.roi)}</div>
                </div>
                <div class="text-right text-[11.5px] text-ink-3">
                  <div>
                    <Money value={r.cost_usd} inline class="font-semibold text-ink-2" /> ÷ {r.fee_usd > 0 ? fmtFee(Math.round(r.fee_usd * 100) / 100) : "按量"}
                  </div>
                  <div>
                    {r.projected_roi != null ? (
                      <>
                        预计整月 <b class="font-semibold text-ink-2">{fmtX(r.projected_roi)}</b>
                      </>
                    ) : (
                      `${fmtShortDay(r.start)} → ${fmtShortDay(r.end)}`
                    )}
                  </div>
                </div>
              </div>
              <div class="mt-3 border-t border-line pt-1.5">
                {g?.name && <div class="pt-1 text-[11.5px] font-medium text-ink-2">{poolLabel(g.name)} 池</div>}
                <DensityRow label="5h 满额 · 折 $20" w={g?.["5h"]} best={t === best5} unit="窗" />
                <DensityRow label="周满额 · 折 $20" w={g?.["7d"]} best={t === best7} unit="周" />
                {other && (
                  <div class="mt-1 border-t border-dashed border-line pt-1">
                    <div class="pt-1 text-[11.5px] font-medium text-ink-2">{poolLabel(other.name)} 池</div>
                    <DensityRow label="5h 满额 · 折 $20" w={other["5h"]} best={false} unit="窗" />
                    <DensityRow label="周满额 · 折 $20" w={other["7d"]} best={false} unit="周" />
                  </div>
                )}
              </div>
            </div>
          );
        })}
      </div>
    </>
  );
}
