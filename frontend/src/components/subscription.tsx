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
import { fmtDayLabel, fmtInt, fmtPct, fmtShortDay, fmtUsd, fmtUsdAxis } from "../lib/format";
import { invalidateAll, useApis } from "../lib/query";
import { hubDate } from "../lib/store";
import { poolLabel, QUOTA_TOOLS, TOOL_META } from "../lib/tools";
import type { CompareRow, CompareWindow, HistoryMonth, Plan, SubscriptionView, Tool, WindowKey, WindowStats } from "../lib/types";
import { BarChart } from "./charts";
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

function sufficient(view: SubscriptionView, months: HistoryMonth[], gi: number, w: WindowKey, m: HistoryMonth) {
  const s = m.groups[gi]?.[w];
  if (!s || s.mom == null || !s.mom_base) return false;
  const base = months.find((x) => x.start === s.mom_base)?.groups[gi]?.[w];
  const min = view.min_samples[w];
  return s.normalized_samples >= min && !!base && base.normalized_samples >= min;
}

function MonthTip({ m, gi, n, kind }: { m: HistoryMonth; gi: number; n: Norm; kind: WindowKey | "spend" }) {
  const rows: [string, ComponentChildren][] = [["档位", `${planLabel(m.plan)}${m.plan_changes.length ? " · 期内换档" : ""}`]];
  if (kind === "spend") {
    rows.push(["等价美金", fmtUsd(m.cost_usd)], ["回本倍数", fmtX(m.roi)]);
    if (m.current && m.projected_roi != null) rows.push(["预计整月", fmtX(m.projected_roi)]);
  } else {
    const s = m.groups[gi]?.[kind];
    if (!s || !s.samples) rows.push(["满额样本", "无（需使用率 ≥ 5% 的完整窗口）"]);
    else {
      rows.push(
        ["满额中位数", `${fmtUsd(s.median)} · ${s.samples} 样本`],
        ["每 $1 月费", s.per_dollar != null ? fmtUsd(s.per_dollar) : "—"],
        ["折算 $20 档", s.per_20 != null ? fmtUsd(s.per_20) : "—"],
      );
      if (s.mom != null) rows.push(["环比", <Delta v={s.mom} />]);
    }
  }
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
      {n !== "raw" && kind !== "spend" && m.groups[gi]?.[kind].nerf_warning && (
        <div class="mt-0.5">
          <NerfBadge small />
        </div>
      )}
    </div>
  );
}

function MiniTrend({
  title,
  months,
  values,
  latest,
  delta,
  n,
  kind,
  gi,
  color,
  axisRoi,
}: {
  title: string;
  months: HistoryMonth[];
  values: (number | null)[];
  latest: ComponentChildren;
  delta?: ComponentChildren;
  n: Norm;
  kind: WindowKey | "spend";
  gi: number;
  color: string;
  axisRoi?: boolean;
}) {
  const series = [
    { key: "done", name: "已结束", color },
    { key: "current", name: "进行中", color: `color-mix(in oklab, ${color} 45%, var(--surface))` },
    { key: "nerf", name: "疑似削减", color: "var(--bad-fill)" },
  ];
  const points = months.map((m, i) => {
    const v = values[i] ?? 0;
    const nerf = kind !== "spend" && !!m.groups[gi]?.[kind].nerf_warning;
    return {
      key: m.start,
      label: fmtShortDay(m.start),
      values: nerf ? [0, 0, v] : m.current ? [0, v, 0] : [v, 0, 0],
    };
  });
  return (
    <div class="min-w-0 rounded-xl border border-line bg-surface-2/60 p-3">
      <div class="flex items-start justify-between gap-2">
        <div class="min-w-0">
          <div class="text-[12px] text-ink-3">{title}</div>
          <div class="mt-0.5 text-[17px] font-semibold tracking-tight">{latest}</div>
        </div>
        <div class="text-right text-[11.5px]">{delta}</div>
      </div>
      <div class="mt-1">
        <BarChart
          points={points}
          series={series}
          height={150}
          highlightKey={months.find((m) => m.current)?.start}
          axisFormat={axisRoi ? (v) => `${v}x` : fmtUsdAxis}
          ariaLabel={`${title}按订阅月走势`}
          emptyText="暂无满额样本"
          tooltip={(i) => <MonthTip m={months[i]} gi={gi} n={n} kind={kind} />}
        />
      </div>
    </div>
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

function WindowCell({ s, n, min }: { s: WindowStats | undefined; n: Norm; min: number }) {
  const v = windowValue(s, n);
  if (!s || v == null) return <span class="text-ink-4">{s && s.samples ? "—" : "无样本"}</span>;
  const thin = s.normalized_samples < min;
  return (
    <div class="leading-tight">
      <div class={`font-semibold ${thin ? "text-ink-3" : ""}`}>{fmtUsd(v)}</div>
      <div class="text-[11.5px] text-ink-3" title={thin ? `样本少于 ${min} 个，不参与削减判定` : undefined}>
        {s.samples} 样本{thin ? " · 偏少" : ""}
      </div>
    </div>
  );
}

function MomCell({
  view,
  months,
  m,
  gi,
  start = false,
}: {
  view: SubscriptionView;
  months: HistoryMonth[];
  m: HistoryMonth;
  gi: number;
  start?: boolean;
}) {
  return (
    <div class={`grid gap-0.5 text-[12px] ${start ? "justify-start" : "justify-end"}`}>
      {WINDOWS.map(({ key, short }) => {
        const s = m.groups[gi]?.[key];
        const ok = sufficient(view, months, gi, key, m);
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

/** 最近一次疑似削减（任一额度池、任一窗口） */
function latestNerf(months: HistoryMonth[]) {
  for (const m of months)
    for (const g of m.groups)
      for (const w of WINDOWS) if (g[w.key].nerf_warning) return { m, pool: g.name, w, s: g[w.key] };
  return null;
}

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
  const months = view.months; // 倒序
  const asc = [...months].reverse();
  const paid = months.some((m) => m.fee_usd > 0);
  const n: Norm = paid ? norm.value : "raw";
  const groups = months[0]?.groups ?? [];
  const hasQuota = groups.length > 0;
  const gi = Math.min(pool, Math.max(0, groups.length - 1));
  const cur = months[0];

  const alert = latestNerf(months);

  const latestWindow = (w: WindowKey) => months.find((m) => windowValue(m.groups[gi]?.[w], n) != null);
  const spendLatest = cur ? spendValue(cur, n) : null;

  return (
    <div class="card p-4 sm:p-5">
      <CardHeader
        icon={<ChartNoAxesCombined size={15} />}
        title="历史周期防削减对比"
        subtitle={`按每月 ${view.day} 日回溯 · 账号级 · ${months.length} 个订阅月`}
        actions={
          <>
            {hasQuota && groups.length > 1 && (
              <Seg label="额度池" value={String(gi)} onChange={(v) => setPool(Number(v))} options={groups.map((g, i) => ({ value: String(i), label: poolLabel(g.name) }))} />
            )}
            {paid && <Seg<Norm> label="对比口径" value={n} onChange={setNorm} options={NORM_OPTIONS} />}
          </>
        }
      />

      {!paid && (
        <p class="m-0 mt-3 rounded-lg border border-line bg-surface-2 px-3 py-2 text-[12px] text-ink-3">
          当前档位为按量计费（月费 $0），不做跨档位归一化，仅按订阅月展示等价消耗。可在「当前档位」里改为包月档位。
        </p>
      )}

      {alert ? (
        <div class="mt-3 flex items-start gap-2.5 rounded-lg border px-3 py-2.5 text-[12.5px] tone-bad">
          <ShieldAlert size={16} class="mt-px flex-none" />
          <div>
            <b class="font-semibold">疑似削减：</b>
            {periodLabel(alert.m)} 期{alert.pool ? ` ${poolLabel(alert.pool)} 池` : ""} {alert.w.label}按每 $1 月费计较{" "}
            {alert.s.mom_base ? `${fmtShortDay(alert.s.mom_base)} 期` : "对比月"}下降 <b class="font-semibold">{fmtPct(Math.abs(alert.s.mom ?? 0))}</b>
            （{alert.s.normalized_samples} 个样本）。超过 {fmtPct(Math.abs(view.nerf_threshold), 0)} 的降幅已排除换档影响，建议对照官方公告确认。
          </div>
        </div>
      ) : (
        hasQuota &&
        paid && (
          <div class="mt-3 flex items-center gap-2 text-[12px] text-ink-3">
            <ShieldCheck size={14} class="text-good" />
            归一化后的满额没有超过 {fmtPct(Math.abs(view.nerf_threshold), 0)} 的环比降幅（5h 至少 {view.min_samples["5h"]} 个、周至少 {view.min_samples["7d"]} 个样本才参与判定）。
          </div>
        )
      )}

      <div class={`mt-4 grid gap-3 ${hasQuota ? "md:grid-cols-3" : ""}`}>
        {hasQuota &&
          WINDOWS.map((w) => {
            const lm = latestWindow(w.key);
            const s = lm?.groups[gi]?.[w.key];
            return (
              <MiniTrend
                title={`${w.label}${n === "raw" ? " · 中位数" : n === "per1" ? " · 每 $1" : " · 折 $20"}`}
                months={asc}
                values={asc.map((m) => windowValue(m.groups[gi]?.[w.key], n))}
                latest={
                  lm ? (
                    <>
                      {fmtUsd(windowValue(s, n))}
                      <span class="ml-1.5 text-[11.5px] font-normal text-ink-3">
                        {fmtShortDay(lm.start)} 期 · {s?.samples} 样本
                      </span>
                    </>
                  ) : (
                    <span class="text-ink-3">暂无样本</span>
                  )
                }
                delta={
                  lm && s?.mom != null ? (
                    <>
                      <Delta v={s.mom} muted={!sufficient(view, months, gi, w.key, lm)} />
                      <div class="text-ink-4">环比</div>
                    </>
                  ) : undefined
                }
                n={n}
                kind={w.key}
                gi={gi}
                color={meta.color}
              />
            );
          })}
        <MiniTrend
          title={n === "raw" ? "月等效消耗" : n === "per1" ? "月等效消耗 · 回本倍数" : "月等效消耗 · 折 $20"}
          months={asc}
          values={asc.map((m) => spendValue(m, n))}
          latest={
            cur ? (
              <>
                {fmtValue(spendLatest, n, "spend")}
                <span class="ml-1.5 text-[11.5px] font-normal text-ink-3">本期</span>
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
          n={n}
          kind="spend"
          gi={gi}
          color={meta.color}
          axisRoi={n === "per1"}
        />
      </div>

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
              <tr class={m.nerf_warning ? "bg-[color-mix(in_oklab,var(--bad-fill)_6%,transparent)]" : ""}>
                <td>
                  <div class="flex flex-wrap items-center gap-1.5 font-medium">
                    {periodLabel(m)}
                    {m.current && <span class="chip !h-5 !px-1.5 !text-[11px]">进行中 · {fmtPct(m.elapsed_ratio, 0)}</span>}
                    {m.nerf_warning && <NerfBadge small />}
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
                      <WindowCell s={m.groups[gi]?.["5h"]} n={n} min={view.min_samples["5h"]} />
                    </td>
                    <td>
                      <WindowCell s={m.groups[gi]?.["7d"]} n={n} min={view.min_samples["7d"]} />
                    </td>
                    <td>
                      <MomCell view={view} months={months} m={m} gi={gi} />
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
          <div class={`rounded-xl border p-3 ${m.nerf_warning ? "border-[color-mix(in_oklab,var(--bad-fill)_35%,transparent)]" : "border-line"}`}>
            <div class="flex flex-wrap items-center justify-between gap-1.5">
              <div class="flex flex-wrap items-center gap-1.5 text-[13px] font-semibold">
                {periodLabel(m)}
                {m.current && <span class="chip !h-5 !px-1.5 !text-[11px]">进行中</span>}
                {m.nerf_warning && <NerfBadge small />}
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
                  const s = m.groups[gi]?.[w.key];
                  const v = windowValue(s, n);
                  return (
                    <div>
                      <div class="text-ink-3">{w.label}</div>
                      <div class="font-semibold">{v != null ? fmtUsd(v) : "—"}</div>
                      <div class="text-[11px] text-ink-3">{s?.samples ?? 0} 样本</div>
                    </div>
                  );
                })}
              {hasQuota && (
                <div>
                  <div class="text-ink-3">环比</div>
                  <MomCell view={view} months={months} m={m} gi={gi} start />
                </div>
              )}
            </div>
          </div>
        ))}
      </div>

      <p class="m-0 mt-3 text-[11.5px] leading-relaxed text-ink-3">
        {hasQuota
          ? `满额 = 窗口已用美金 ÷ 已用比例，取中位数，只统计使用率 ≥ 5%、无待定价记录且未被订阅月边界截断的窗口。每 $1 月费 = 满额 ÷ 窗口当天的档位月费，折算 $20 = 每 $1 × 20，月等效消耗在这两种口径下即回本倍数。环比对比最近一个样本充足的更早订阅月，降幅超过 ${fmtPct(Math.abs(view.nerf_threshold), 0)} 且两月样本都达标时标记「疑似削减」。`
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

function DensityRow({ label, w, best }: { label: string; w: CompareWindow | null | undefined; best: boolean }) {
  return (
    <div class="flex items-center justify-between gap-2 py-1.5">
      <span class="text-[12px] text-ink-3">{label}</span>
      <span class="flex items-center gap-1.5 text-right">
        {best && <Best />}
        {w && w.per_20 != null ? (
          <span>
            <b class="text-[14px] font-semibold">{fmtUsd(w.per_20)}</b>
            <span class="ml-1 text-[11px] text-ink-3">
              {w.samples} 样本{w.current ? "" : ` · ${fmtShortDay(w.period_start)} 期`}
            </span>
          </span>
        ) : (
          <span class="text-[12px] text-ink-4">暂无样本</span>
        )}
        {w?.nerf_warning && <ShieldAlert size={13} class="text-bad" aria-label="疑似削减" />}
      </span>
    </div>
  );
}

export function ValueCompare() {
  const q = useApis<SubscriptionView>(QUOTA_TOOLS.map(subKey), { refreshMs: 120_000 });
  const rows = q.data.map((v) => v?.compare);
  const bestRoi = bestBy(rows, (r) => r.roi);
  const best5 = bestBy(rows, (r) => primaryGroup(r)?.["5h"]?.per_20);
  const best7 = bestBy(rows, (r) => primaryGroup(r)?.["7d"]?.per_20);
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
                <DensityRow label="5h 满额 · 折 $20" w={g?.["5h"]} best={t === best5} />
                <DensityRow label="周满额 · 折 $20" w={g?.["7d"]} best={t === best7} />
                {other && (
                  <div class="mt-1 border-t border-dashed border-line pt-1">
                    <div class="pt-1 text-[11.5px] font-medium text-ink-2">{poolLabel(other.name)} 池</div>
                    <DensityRow label="5h 满额 · 折 $20" w={other["5h"]} best={false} />
                    <DensityRow label="周满额 · 折 $20" w={other["7d"]} best={false} />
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
