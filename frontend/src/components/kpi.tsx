import { signal } from "@preact/signals";
import { ArrowDownRight, ArrowUpRight, Cpu, DollarSign, Minus, Zap } from "lucide-preact";
import type { ComponentChildren } from "preact";
import { fmtCompact, fmtInt, fmtPct, fmtUsd, fmtUsdAxis } from "../lib/format";
import { hitRate, TOKEN_PARTS } from "../lib/tools";
import type { Agg } from "../lib/types";
import { RankBar } from "./charts";
import { Money, Seg, Skeleton, Tokens } from "./ui";

/* ───────────── 度量切换（Token / API 等价美金） ───────────── */

export type Metric = "cost" | "tokens";

function readMetric(): Metric {
  try {
    return localStorage.getItem("kedu:metric") === "tokens" ? "tokens" : "cost";
  } catch {
    return "cost";
  }
}

export const metric = signal<Metric>(readMetric());

export function setMetric(m: Metric) {
  metric.value = m;
  try {
    localStorage.setItem("kedu:metric", m);
  } catch {
    /* ignore */
  }
}

export const metricValue = (a: Pick<Agg, "cost_usd" | "tokens"> | undefined, m: Metric) =>
  a ? (m === "cost" ? a.cost_usd || 0 : a.tokens || 0) : 0;

export const metricAxis = (m: Metric) => (m === "cost" ? fmtUsdAxis : fmtCompact);

export const metricExact = (v: number, m: Metric) => (m === "cost" ? fmtUsd(v) : fmtInt(v));

export const metricShort = (v: number, m: Metric) => (m === "cost" ? fmtUsd(v) : fmtCompact(v));

export function MetricToggle() {
  return (
    <Seg<Metric>
      label="度量"
      value={metric.value}
      onChange={setMetric}
      options={[
        { value: "cost", label: "API 等价美金", icon: <DollarSign size={13} strokeWidth={2} /> },
        { value: "tokens", label: "Token", icon: <Cpu size={13} strokeWidth={2} /> },
      ]}
    />
  );
}

/* ───────────── 环比 ───────────── */

export function Delta({ cur, prev, label }: { cur: number; prev: number; label: string }) {
  if (!(prev > 0))
    return <span class="text-[12px] text-ink-3">{label}暂无可比数据</span>;
  const r = (cur - prev) / prev;
  const flat = Math.abs(r) < 0.005;
  const Icon = flat ? Minus : r > 0 ? ArrowUpRight : ArrowDownRight;
  return (
    <span class="inline-flex items-center gap-1 text-[12px] text-ink-3" title={`${label} ${fmtUsd(prev)}`}>
      <span class="inline-flex items-center rounded-md border border-line bg-surface-2 px-1 py-px font-semibold text-ink-2">
        <Icon size={12} strokeWidth={2.2} />
        {flat ? "持平" : fmtPct(Math.abs(r))}
      </span>
      {label}
    </span>
  );
}

/* ───────────── KPI 卡 ───────────── */

export function KpiCard({
  icon,
  label,
  sub,
  agg,
  m,
  chart,
  foot,
  accent,
}: {
  icon: ComponentChildren;
  label: string;
  sub?: ComponentChildren;
  agg: Agg | undefined;
  m: Metric;
  chart?: ComponentChildren;
  foot?: ComponentChildren;
  accent?: string;
}) {
  return (
    <div class="card relative flex min-h-[176px] flex-col overflow-hidden p-4 sm:p-5">
      {accent && (
        <span class="absolute inset-x-0 top-0 h-[2px]" style={{ background: `linear-gradient(90deg, ${accent}, transparent 70%)` }} />
      )}
      <div class="flex items-center justify-between gap-2">
        <div class="flex min-w-0 items-center gap-2">
          <span class="grid h-7 w-7 flex-none place-items-center rounded-lg border border-line bg-surface-2 text-ink-2">{icon}</span>
          <span class="truncate text-[13px] font-medium text-ink-2">{label}</span>
          {sub && <span class="truncate text-[12px] text-ink-3">{sub}</span>}
        </div>
        {agg ? (
          <span class="chip">{fmtInt(agg.events)} 轮</span>
        ) : (
          <Skeleton class="h-[22px] w-14" />
        )}
      </div>
      {agg ? (
        <>
          <div class="mt-3.5 flex items-end justify-between gap-3">
            <div class="min-w-0">
              <div class="text-[32px] leading-none font-semibold tracking-[-0.03em] sm:text-[34px]">
                {m === "cost" ? <Money value={agg.cost_usd} /> : <Tokens value={agg.tokens} />}
              </div>
              <div class="mt-2 flex flex-wrap items-center gap-x-2.5 gap-y-1 text-[12.5px] text-ink-3">
                <span class="font-medium text-ink-2">
                  {m === "cost" ? <Tokens value={agg.tokens} /> : <Money value={agg.cost_usd} inline />}
                </span>
                <span class="inline-flex items-center gap-1" title="缓存命中率 = 缓存读 /（输入 + 缓存读 + 缓存写）">
                  <Zap size={12} class="text-ink-3" />
                  命中 <b class="font-semibold text-ink-2">{fmtPct(hitRate(agg))}</b>
                </span>
                {agg.unpriced > 0 && <span class="text-warn">{fmtInt(agg.unpriced)} 轮待定价</span>}
              </div>
            </div>
            {chart && <div class="w-[38%] max-w-[150px] flex-none">{chart}</div>}
          </div>
          {foot && <div class="mt-auto flex flex-wrap items-center gap-x-3 gap-y-1 border-t border-line pt-3">{foot}</div>}
        </>
      ) : (
        <div class="mt-4 space-y-2.5">
          <Skeleton class="h-9 w-40" />
          <Skeleton class="h-4 w-52" />
          <Skeleton class="mt-5 h-4 w-full" />
        </div>
      )}
    </div>
  );
}

/** 紧凑 KPI（各家详情四维条） */
export function MiniKpi({
  label,
  sub,
  agg,
  m,
  icon,
}: {
  label: string;
  sub?: string;
  agg: Agg | undefined;
  m: Metric;
  icon: ComponentChildren;
}) {
  return (
    <div class="card p-4">
      <div class="flex items-center justify-between gap-2">
        <span class="inline-flex min-w-0 items-center gap-1.5 text-[12.5px] font-medium whitespace-nowrap text-ink-2">
          <span class="flex text-ink-3">{icon}</span>
          {label}
          {sub && <span class="hidden truncate font-normal text-ink-3 sm:inline">{sub}</span>}
        </span>
        {agg && <span class="text-[11.5px] whitespace-nowrap text-ink-3">{fmtInt(agg.events)} 轮</span>}
      </div>
      {sub && <div class="mt-0.5 truncate text-[11.5px] text-ink-3 sm:hidden">{sub}</div>}
      {agg ? (
        <>
          <div class="mt-2 text-[24px] leading-tight font-semibold tracking-[-0.025em]">
            {m === "cost" ? <Money value={agg.cost_usd} /> : <Tokens value={agg.tokens} />}
          </div>
          <div class="mt-1 flex flex-wrap items-center gap-x-2 text-[12px] text-ink-3">
            <span class="font-medium text-ink-2">
              {m === "cost" ? <Tokens value={agg.tokens} /> : <Money value={agg.cost_usd} inline />}
            </span>
            <span>
              命中 <b class="font-semibold text-ink-2">{fmtPct(hitRate(agg))}</b>
            </span>
            {agg.unpriced > 0 && <span class="text-warn">{agg.unpriced} 轮待定价</span>}
          </div>
        </>
      ) : (
        <div class="mt-2.5 space-y-2">
          <Skeleton class="h-7 w-28" />
          <Skeleton class="h-3.5 w-36" />
        </div>
      )}
    </div>
  );
}

/** Token 构成：排名横条（单色相）+ 精确数值 */
export function TokenBreakdown({ agg, color = "var(--ink-3)" }: { agg: Agg; color?: string }) {
  const total = agg.tokens || 1;
  return (
    <div class="grid gap-2.5">
      {TOKEN_PARTS.map((p) => {
        const v = agg[p.key];
        return (
          <div class="grid grid-cols-[52px_minmax(0,1fr)_auto] items-center gap-3 text-[12.5px]">
            <span class="text-ink-3">{p.label}</span>
            <RankBar ratio={v / total} color={color} height={6} />
            <span class="min-w-[112px] text-right">
              <b class="font-semibold">{fmtInt(v)}</b>
              <span class="ml-1.5 inline-block w-[44px] text-ink-3">{fmtPct(v / total)}</span>
            </span>
          </div>
        );
      })}
    </div>
  );
}
