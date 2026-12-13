import {
  Activity,
  CalendarDays,
  CalendarRange,
  ChartColumn,
  ChevronDown,
  ChevronRight,
  Gauge,
  Infinity as InfinityIcon,
  ChartPie,
  Moon,
  Sun,
  Table2,
  Zap,
} from "lucide-preact";
import { useMemo, useState } from "preact/hooks";
import { FillBarChart, SegmentBar, RankBar, SparkArea, Sparkbars, type BarSeries } from "../components/charts";
import { DataMeta, MachineFilter, PageHeader, SectionTitle, StatStrip } from "../components/common";
import { ValueCompare } from "../components/subscription";
import { BrandIcon, BrandTile, OsIcon } from "../components/icons";
import { Delta, KpiCard, metric, metricAxis, metricExact, metricShort, metricValue, MetricToggle, type Metric } from "../components/kpi";
import { QuotaRow, RefreshQuotaButton } from "../components/quota";
import { CardHeader, Dim, Empty, ErrorState, Money, Seg, Skeleton, Tokens } from "../components/ui";
import {
  addDays,
  addMonths,
  daysBetween,
  daysInMonth,
  dayKey,
  fmtAgo,
  fmtCompact,
  fmtDayLabel,
  fmtDuration,
  fmtInt,
  fmtMonthLabel,
  fmtPct,
  fmtRate,
  fmtShortDay,
  fmtUsd,
  hubDayFraction,
  weekday,
} from "../lib/format";
import { useApi, useApis } from "../lib/query";
import { machineFilter, navigate, nodeNames, nodeOs, serverNow, timezone } from "../lib/store";
import {
  addAgg,
  CHART_ORDER,
  emptyAgg,
  hitRate,
  modelFamily,
  poolLabel,
  QUOTA_TOOLS,
  savingRate,
  TOOL_META,
  TOOLS,
  isTool,
} from "../lib/tools";
import type { Agg, Detail, SpeedRow, Summary, Tool, ToolQuota } from "../lib/types";

const enc = encodeURIComponent;
export const summaryKey = (m: string) => (m ? `summary?machine_id=${enc(m)}` : "summary");
export const detailKey = (t: Tool, m: string) => `tools/${t}/detail` + (m ? `?machine_id=${enc(m)}` : "");

/* ───────────── KPI ───────────── */

function KpiRow({ s, m }: { s: Summary | undefined; m: Metric }) {
  const tz = timezone.value;
  const at = serverNow.value;
  const pick = (a: Agg | undefined) => metricValue(a, m);
  const calc = useMemo(() => {
    if (!s) return null;
    const today = s.date;
    const last14 = Array.from({ length: 14 }, (_, i) => pick(s.daily[addDays(today, i - 13)]));
    const month = today.slice(0, 7);
    const dom = Number(today.slice(8));
    const monthDays = Array.from({ length: dom }, (_, i) => pick(s.daily[`${month}-${String(i + 1).padStart(2, "0")}`]));
    const prevMonth = addMonths(month + "-01", -1);
    const prevDays = Math.min(dom, daysInMonth(prevMonth + "-01"));
    let prevSame = 0;
    for (let d = 1; d <= prevDays; d++) prevSame += pick(s.daily[`${prevMonth}-${String(d).padStart(2, "0")}`]);
    const keys = Object.keys(s.daily).sort();
    const first = keys[0] ?? today;
    const span = Math.max(1, daysBetween(first, today) + 1);
    const cumulative: number[] = [];
    let acc = 0;
    const step = Math.max(1, Math.ceil(span / 60));
    for (let i = 0; i < span; i++) {
      acc += pick(s.daily[addDays(first, i)]);
      if (i % step === 0 || i === span - 1) cumulative.push(acc);
    }
    return { last14, monthDays, prevSame, first, span, cumulative, dom, month };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [s, m]);

  // 本月线性外推：已过天数按 Hub 时区精确到秒
  let projection: number | null = null;
  if (s && calc) {
    const frac = dayKey(at, tz) === s.date ? hubDayFraction(at, tz) : 1;
    // 月初头几个小时样本太少，外推无意义
    if (calc.dom > 1 || frac > 0.25) projection = (pick(s.month) / (calc.dom - 1 + frac)) * daysInMonth(s.date);
  }
  const yesterday = s ? pick(s.daily[addDays(s.date, -1)]) : 0;

  return (
    <div class="grid gap-3 md:grid-cols-3 md:gap-4">
      <KpiCard
        icon={<CalendarDays size={15} />}
        label="今日"
        sub={s ? `${fmtShortDay(s.date)} ${weekday(s.date)}` : undefined}
        agg={s?.today}
        m={m}
        accent="var(--deepseek)"
        chart={calc && <Sparkbars values={calc.last14} label="近 14 日" color="var(--ink)" />}
        foot={
          s && (
            <>
              <span class="text-[12px] text-ink-3">
                昨日全天 <b class="font-semibold text-ink-2">{metricShort(yesterday, m)}</b>
              </span>
              <span class="ml-auto text-[11.5px] text-ink-4">近 14 日走势</span>
            </>
          )
        }
      />
      <KpiCard
        icon={<CalendarRange size={15} />}
        label="本月"
        sub={s ? fmtMonthLabel(s.date) : undefined}
        agg={s?.month}
        m={m}
        accent="var(--codex)"
        chart={calc && <Sparkbars values={calc.monthDays} label="本月逐日" color="var(--ink)" />}
        foot={
          s &&
          calc && (
            <>
              <Delta cur={pick(s.month)} prev={calc.prevSame} label="较上月同期" />
              {projection != null && (
                <span class="ml-auto text-[12px] text-ink-3" title="按本月已过时间线性外推">
                  预计全月 <b class="font-semibold text-ink-2">{metricShort(projection, m)}</b>
                </span>
              )}
            </>
          )
        }
      />
      <KpiCard
        icon={<InfinityIcon size={15} />}
        label="历史累计"
        agg={s?.total}
        m={m}
        accent="var(--agy)"
        chart={calc && <SparkArea values={calc.cumulative} label="累计走势" color="var(--ink)" />}
        foot={
          s &&
          calc && (
            <>
              <span class="text-[12px] text-ink-3">
                自 <b class="font-semibold text-ink-2">{calc.first}</b> 起
              </span>
              <span class="ml-auto text-[12px] text-ink-3">
                日均 <b class="font-semibold text-ink-2">{metricShort(pick(s.total) / calc.span, m)}</b>
              </span>
            </>
          )
        }
      />
    </div>
  );
}

/* ───────────── 趋势 ───────────── */

type Range = "7" | "14" | "30";

function TrendCard({ s, details, ready, m }: { s: Summary | undefined; details: (Detail | undefined)[]; ready: boolean; m: Metric }) {
  const [range, setRange] = useState<Range>("14");
  const [table, setTable] = useState(false);
  const n = Number(range);
  const series: BarSeries[] = CHART_ORDER.map((t) => ({ key: t, name: TOOL_META[t].name, color: TOOL_META[t].color }));
  const byTool = (t: Tool) => details[TOOLS.indexOf(t)];
  const keys = s ? Array.from({ length: n }, (_, i) => addDays(s.date, i - n + 1)) : [];
  const points = keys.map((k) => ({
    key: k,
    label: fmtShortDay(k),
    values: CHART_ORDER.map((t) => metricValue(byTool(t)?.daily[k], m)),
  }));
  const rangeTotals = CHART_ORDER.map((_, j) => points.reduce((a, p) => a + p.values[j], 0));
  const grand = rangeTotals.reduce((a, b) => a + b, 0);
  const dayTotals = points.map((p) => p.values.reduce((a, b) => a + b, 0));
  const peakIdx = dayTotals.reduce((best, v, i) => (v > dayTotals[best] ? i : best), 0);
  const span = emptyAgg();
  keys.forEach((k) => addAgg(span, s?.daily[k]));

  const tooltip = (i: number) => {
    const p = points[i];
    const total = p.values.reduce((a, b) => a + b, 0);
    const day = s?.daily[p.key];
    return (
      <div>
        <div class="flex items-center justify-between text-[12px] text-ink-3">
          <span>
            {fmtDayLabel(p.key)} {weekday(p.key)}
          </span>
          {p.key === s?.date && <span class="chip !h-[18px] !px-1.5 !text-[10.5px]">今天</span>}
        </div>
        <div class="mt-0.5 text-[20px] font-semibold tracking-tight">{metricExact(total, m)}</div>
        <div class="mt-2 grid gap-1.5">
          {CHART_ORDER.map((t, j) => (
            <div class="flex items-center gap-2 text-[12.5px]">
              <span class="h-[3px] w-3 flex-none rounded-full" style={{ background: TOOL_META[t].color }} />
              <BrandIcon tool={t} size={12} />
              <span class="min-w-0 flex-1 truncate text-ink-3">{TOOL_META[t].short}</span>
              <b class="font-semibold">{m === "cost" ? fmtUsd(p.values[j]) : fmtCompact(p.values[j])}</b>
              <span class="w-11 text-right text-[11.5px] text-ink-3">{total ? fmtPct(p.values[j] / total) : "—"}</span>
            </div>
          ))}
        </div>
        <div class="mt-2.5 flex items-center justify-between gap-2 border-t border-line pt-2 text-[11.5px] text-ink-3">
          <span class="inline-flex items-center gap-1">
            <Zap size={11} /> 命中 {day ? fmtPct(hitRate(day)) : "—"}
          </span>
          <span>{fmtInt(day?.events ?? 0)} 轮</span>
          <span>{m === "cost" ? fmtCompact(day?.tokens ?? 0) + " Token" : fmtUsd(day?.cost_usd ?? 0)}</span>
        </div>
      </div>
    );
  };

  return (
    <div class="card flex h-full flex-col p-4 sm:p-5">
      <CardHeader
        icon={<ChartColumn size={15} />}
        title="用量趋势"
        subtitle={`按工具堆叠 · ${m === "cost" ? "API 等价美金" : "Token"} · 近 ${n} 天`}
        actions={
          <>
            <Seg<Range>
              label="时间范围"
              value={range}
              onChange={setRange}
              options={[
                { value: "7", label: "7 天" },
                { value: "14", label: "14 天" },
                { value: "30", label: "30 天" },
              ]}
            />
            <button
              type="button"
              class="btn btn-icon btn-sm"
              aria-pressed={table}
              aria-label={table ? "显示图表" : "显示数据表"}
              title={table ? "显示图表" : "显示数据表"}
              onClick={() => setTable((v) => !v)}
            >
              {table ? <ChartColumn size={14} /> : <Table2 size={14} />}
            </button>
          </>
        }
      />
      <div class="mt-4 flex flex-wrap gap-x-4 gap-y-2">
        {CHART_ORDER.map((t, j) => (
          <span class="inline-flex items-center gap-1.5 text-[12px]">
            <span class="h-2.5 w-2.5 rounded-[3px]" style={{ background: TOOL_META[t].color }} />
            <span class="text-ink-2">{TOOL_META[t].name}</span>
            <b class="font-semibold">{ready ? metricShort(rangeTotals[j], m) : "—"}</b>
          </span>
        ))}
        <span class="ml-auto text-[12px] text-ink-3">
          合计 <b class="font-semibold text-ink">{ready ? metricShort(grand, m) : "—"}</b>
        </span>
      </div>
      <div class="mt-3 flex flex-1 flex-col">
        {!s || !ready ? (
          <Skeleton class="h-[272px] w-full rounded-xl" />
        ) : table ? (
          <div class="max-h-[272px] overflow-auto rounded-lg border border-line">
            <table class="tbl">
              <thead>
                <tr>
                  <th>日期</th>
                  {CHART_ORDER.map((t) => (
                    <th>{TOOL_META[t].short}</th>
                  ))}
                  <th>合计</th>
                </tr>
              </thead>
              <tbody>
                {[...points].reverse().map((p) => (
                  <tr>
                    <td>
                      {p.key} <span class="text-ink-3">{weekday(p.key)}</span>
                    </td>
                    {p.values.map((v) => (
                      <td>{metricShort(v, m)}</td>
                    ))}
                    <td class="font-semibold">{metricShort(p.values.reduce((a, b) => a + b, 0), m)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        ) : (
          <FillBarChart
            points={points}
            series={series}
            axisFormat={metricAxis(m)}
            tooltip={tooltip}
            highlightKey={s.date}
            ariaLabel={`近 ${n} 天按工具堆叠的${m === "cost" ? "API 等价费用" : "Token 用量"}，合计 ${metricExact(grand, m)}`}
          />
        )}
      </div>
      {s && ready && (
        <div class="pt-4">
          <StatStrip
            items={[
              { label: `近 ${n} 天合计`, value: metricShort(grand, m), hint: m === "cost" ? `${fmtCompact(span.tokens)} Token` : fmtUsd(span.cost_usd) },
              { label: "日均", value: metricShort(grand / n, m), hint: `${fmtInt(span.events)} 轮` },
              { label: "峰值日", value: metricShort(dayTotals[peakIdx] ?? 0, m), hint: grand > 0 ? `${fmtDayLabel(keys[peakIdx])} ${weekday(keys[peakIdx])}` : "—" },
              { label: "缓存命中率", value: fmtPct(hitRate(span)), hint: span.unpriced > 0 ? `${fmtInt(span.unpriced)} 轮待定价` : "缓存读 / 全部输入" },
            ]}
          />
        </div>
      )}
    </div>
  );
}

/* ───────────── 分布 ───────────── */

type DimKey = "tool" | "model" | "machine_id";

function Distribution({ s, m }: { s: Summary | undefined; m: Metric }) {
  const [dim, setDim] = useState<DimKey>("tool");
  const names = nodeNames.value;
  const os = nodeOs.value;
  const total = s ? metricValue(s.total, m) : 0;
  const rows = s
    ? Object.entries(s[dim])
        .map(([k, a]) => ({ k, a, v: metricValue(a, m) }))
        .sort((x, y) => y.v - x.v || y.a.tokens - x.a.tokens)
    : [];
  const maxV = rows[0]?.v || 1;
  const t = s?.total;
  const dshHasTiers = !!t && t.peak + t.off_peak > 0;

  return (
    <div class="card flex flex-col p-4 sm:p-5">
      <CardHeader
        icon={<ChartPie size={15} />}
        title="历史分布"
        subtitle={`全部历史 · 按${m === "cost" ? "美金" : " Token"}`}
        actions={
          <Seg<DimKey>
            label="拆分维度"
            value={dim}
            onChange={setDim}
            options={[
              { value: "tool", label: "工具" },
              { value: "model", label: "模型" },
              { value: "machine_id", label: "节点" },
            ]}
          />
        }
      />
      {!s ? (
        <div class="mt-5 space-y-3">
          <Skeleton class="h-7 w-full" />
          {[0, 1, 2, 3].map(() => (
            <Skeleton class="h-10 w-full" />
          ))}
        </div>
      ) : rows.length === 0 ? (
        <Empty compact title="暂无用量记录" desc="采集端上报后会在这里显示占比。" />
      ) : dim === "tool" ? (
        <div class="mt-4">
          <SegmentBar
            label="四家占比"
            parts={CHART_ORDER.map((tool) => ({
              key: tool,
              label: TOOL_META[tool].name,
              value: metricValue(s.tool[tool], m),
              color: TOOL_META[tool].color,
            }))}
          />
          <div class="mt-3 grid">
            {rows.map(({ k, a, v }) =>
              isTool(k) ? (
                <button
                  type="button"
                  class="group -mx-2 flex items-center gap-3 rounded-lg px-2 py-2 text-left transition-colors hover:bg-surface-2"
                  onClick={() => navigate("detail", k)}
                  title={`查看 ${TOOL_META[k].name} 详情`}
                >
                  <BrandTile tool={k} size={30} />
                  <div class="min-w-0 flex-1">
                    <div class="flex items-center justify-between gap-2">
                      <span class="truncate text-[13px] font-medium">{TOOL_META[k].name}</span>
                      <b class="text-[13.5px] font-semibold">{metricShort(v, m)}</b>
                    </div>
                    <div class="mt-0.5 flex items-center justify-between gap-2 text-[12px] text-ink-3">
                      <span>
                        {m === "cost" ? fmtCompact(a.tokens) + " Token" : fmtUsd(a.cost_usd)} · {fmtInt(a.events)} 轮
                      </span>
                      <span class="font-medium text-ink-2">{fmtPct(total ? v / total : 0)}</span>
                    </div>
                  </div>
                  <ChevronRight size={14} class="flex-none text-ink-4 transition-transform group-hover:translate-x-0.5 group-hover:text-ink-2" />
                </button>
              ) : null,
            )}
          </div>
        </div>
      ) : (
        <div class="mt-3 -mr-2 max-h-[330px] overflow-auto pr-2">
          {rows.map(({ k, a, v }) => {
            const fam = dim === "model" ? modelFamily(k) : null;
            const color = fam ? TOOL_META[fam].color : "var(--ink-3)";
            return (
              <div class="py-2">
                <div class="flex items-center justify-between gap-3 text-[12.5px]">
                  <span class="flex min-w-0 items-center gap-2">
                    {dim === "model" ? (
                      fam ? <BrandIcon tool={fam} size={12} /> : <span class="h-2 w-2 rounded-full bg-ink-4" />
                    ) : (
                      <OsIcon os={os[k]} size={13} />
                    )}
                    <span class={`truncate ${dim === "model" ? "font-mono text-[12px]" : "font-medium"}`} title={k}>
                      {dim === "machine_id" ? names[k] ?? k : k}
                    </span>
                  </span>
                  <span class="flex-none">
                    <b class="font-semibold">{metricShort(v, m)}</b>
                    <span class="ml-2 inline-block w-11 text-right text-ink-3">{fmtPct(total ? v / total : 0)}</span>
                  </span>
                </div>
                <div class="mt-1.5">
                  <RankBar ratio={v / maxV} color={color} height={5} />
                </div>
                {a.unpriced > 0 && <div class="mt-1 text-[11.5px] text-warn">{fmtInt(a.unpriced)} 轮待定价</div>}
              </div>
            );
          })}
        </div>
      )}
      {s && t && dshHasTiers && (
        <div class="mt-auto pt-4">
          <SavingBadge t={t} />
        </div>
      )}
    </div>
  );
}

function SavingBadge({ t }: { t: Agg }) {
  const base = 2 * t.off_peak + t.peak;
  const rate = savingRate(t);
  return (
    <div
      class="relative overflow-hidden rounded-xl border p-3.5"
      style={{
        borderColor: "color-mix(in oklab, var(--deepseek) 28%, transparent)",
        background: "linear-gradient(135deg, color-mix(in oklab, var(--deepseek) 10%, var(--surface)), var(--surface) 70%)",
      }}
    >
      <div class="flex items-center gap-2 text-[12.5px] font-medium text-ink-2">
        <span class="grid h-6 w-6 place-items-center rounded-md" style={{ background: "color-mix(in oklab, var(--deepseek) 16%, transparent)", color: "var(--deepseek)" }}>
          <Moon size={13} strokeWidth={2.1} />
        </span>
        DeepSeek 谷时累计节省
        <BrandIcon tool="deepseek_harness" size={13} class="ml-auto" />
      </div>
      <div class="mt-2 flex items-end gap-2.5">
        <Money value={t.saved} class="text-[26px] leading-none font-semibold" />
        <span class="chip tone-info mb-0.5">节省 {fmtPct(rate)}</span>
      </div>
      <div class="mt-3 flex items-center gap-2 text-[11.5px] text-ink-3">
        <Sun size={12} class="text-[var(--peak)]" />
        峰时 {fmtUsd(t.peak)}
        <span class="text-ink-4">·</span>
        <Moon size={12} class="text-[var(--offpeak)]" />
        谷时 {fmtUsd(t.off_peak)}
      </div>
      <div class="mt-1 text-[11.5px] text-ink-3">对比峰谷模型全部按峰价计费 {fmtUsd(base)}</div>
    </div>
  );
}

/* ───────────── 模型生成速率 ───────────── */

/** 少于这么多有效轮次时标注「样本少」 */
const FEW_SAMPLES = 10;
const SPEED_ROWS = 8;

function SpeedItem({ r, top }: { r: SpeedRow; top: number }) {
  const [open, setOpen] = useState(false);
  const meta = TOOL_META[r.tool];
  return (
    <li
      class="relative -mx-2 rounded-lg px-2 py-2 outline-none transition-colors hover:bg-surface-2 focus-visible:bg-surface-2"
      tabIndex={0}
      aria-label={`${r.model}（${meta.name}）加权平均 ${fmtRate(r.rate)} tok/s，中位数 ${fmtRate(r.median)} tok/s，${r.samples} 轮有效样本`}
      onPointerEnter={(ev) => ev.pointerType === "mouse" && setOpen(true)}
      onPointerLeave={(ev) => ev.pointerType === "mouse" && setOpen(false)}
      onPointerUp={(ev) => ev.pointerType !== "mouse" && setOpen((o) => !o)}
      onFocus={(ev) => (ev.currentTarget as HTMLElement).matches(":focus-visible") && setOpen(true)}
      onBlur={() => setOpen(false)}
    >
      <div class="flex items-center justify-between gap-3 text-[12.5px]">
        <span class="flex min-w-0 items-center gap-2">
          <BrandIcon tool={r.tool} size={12} />
          <span class="truncate font-mono text-[12px]">{r.model}</span>
          {r.samples < FEW_SAMPLES && <span class="chip !h-[18px] flex-none !px-1.5 !text-[10.5px] text-ink-3">样本少</span>}
        </span>
        <span class="flex flex-none items-baseline tabular-nums">
          <b class="text-[13.5px] font-semibold">{fmtRate(r.rate)}</b>
          <span class="ml-1 text-[11px] text-ink-3">tok/s</span>
          <span class="ml-2 inline-block w-[58px] text-right text-[11.5px] text-ink-3">{fmtInt(r.samples)} 轮</span>
        </span>
      </div>
      <div class="mt-1.5">
        <RankBar ratio={top > 0 ? r.rate / top : 0} color={meta.color} height={5} />
      </div>
      {open && (
        <div class="chart-tip speed-tip" role="tooltip">
          <div class="flex items-center gap-1.5 text-[12px] font-semibold">
            <BrandIcon tool={r.tool} size={12} />
            {meta.name}
          </div>
          <div class="mt-0.5 truncate font-mono text-[11.5px] text-ink-2">{r.model}</div>
          <div class="mt-2 grid gap-1 border-t border-line pt-2 text-[12px]">
            {(
              [
                ["加权平均", `${fmtRate(r.rate)} tok/s`],
                ["中位数", `${fmtRate(r.median)} tok/s`],
                ["有效样本", `${fmtInt(r.samples)} 轮`],
                ["总输出", `${fmtCompact(r.output_tokens)} Token`],
                ["总生成耗时", fmtDuration(r.seconds)],
              ] as const
            ).map(([k, v]) => (
              <div class="flex justify-between gap-3">
                <span class="text-ink-3">{k}</span>
                <b class="font-semibold tabular-nums">{v}</b>
              </div>
            ))}
          </div>
        </div>
      )}
    </li>
  );
}

function SpeedCard({ s }: { s: Summary | undefined }) {
  const [all, setAll] = useState(false);
  const sp = s?.speed;
  const rows = sp?.models ?? [];
  const top = rows.reduce((a, r) => Math.max(a, r.rate), 0);
  const samples = rows.reduce((a, r) => a + r.samples, 0);
  const shown = all ? rows : rows.slice(0, SPEED_ROWS);
  return (
    <div class="card mt-3 p-4 sm:p-5 md:mt-4">
      <CardHeader
        icon={<Gauge size={15} />}
        title="模型平均速率"
        subtitle="tok/s · 输出 Token ÷ 生成耗时（请求发出 → 响应完成，含首字延迟）"
        actions={sp && rows.length > 0 ? <span class="text-[12px] text-ink-3">{fmtInt(samples)} 轮有效样本</span> : undefined}
      />
      {!s ? (
        <div class="mt-4 grid gap-x-8 gap-y-3 lg:grid-cols-2">
          {[0, 1, 2, 3].map(() => (
            <Skeleton class="h-9 w-full" />
          ))}
        </div>
      ) : rows.length === 0 ? (
        <Empty compact icon={<Gauge size={19} strokeWidth={1.7} />} title="暂无速率样本" desc="采集端会随每轮用量上报生成耗时；历史日志可运行一次 collector.py --backfill-durations 回填。" />
      ) : (
        <>
          <ul class="m-0 mt-3 grid list-none gap-x-8 p-0 lg:grid-cols-2">
            {shown.map((r) => (
              <SpeedItem key={`${r.tool}:${r.model}`} r={r} top={top} />
            ))}
          </ul>
          <div class="mt-2 flex flex-wrap items-center justify-between gap-2 text-[11.5px] text-ink-3">
            <span>
              只统计输出 ≥ {sp!.min_output_tokens} Token、单轮 {sp!.rate_range[0]}–{fmtInt(sp!.rate_range[1])} tok/s 的轮次；悬停查看中位数与总量。
            </span>
            {rows.length > SPEED_ROWS && (
              <button type="button" class="btn btn-ghost btn-sm" onClick={() => setAll((x) => !x)}>
                {all ? "收起" : `显示全部 ${rows.length} 个模型`}
              </button>
            )}
          </div>
        </>
      )}
    </div>
  );
}

/* ───────────── 账号额度 ───────────── */

function QuotaCard({ tool, q, month, wide }: { tool: Tool; q: ToolQuota | undefined; month?: { cost_usd: number; unpriced: number }; wide?: boolean }) {
  const meta = TOOL_META[tool];
  const groups = q?.groups?.length ? q.groups : q ? [{ name: "", "5h": q["5h"], "7d": q["7d"] }] : [];
  const age = q ? (serverNow.value - Date.parse(q.recorded_at)) / 1000 : 0;
  const names = nodeNames.value;
  return (
    <div class={`card flex flex-col p-4 sm:p-5 ${wide ? "md:col-span-2" : ""}`}>
      <div class="flex items-center gap-3">
        <BrandTile tool={tool} size={34} />
        <div class="min-w-0 flex-1">
          <div class="truncate text-[14px] font-semibold">{meta.name}</div>
          <div class="text-[12px] text-ink-3">{meta.vendor} · 账号额度</div>
        </div>
        <div class="text-right">
          <div class="text-[11.5px] text-ink-3">本月等价</div>
          <Money value={month?.cost_usd ?? 0} class="text-[15px] font-semibold" />
        </div>
      </div>
      {!q ? (
        <Empty compact icon={<Gauge size={19} strokeWidth={1.7} />} title="暂无额度快照" desc="在线采集端查询到额度后会显示 5 小时与周窗口。" />
      ) : (
        <div class={`mt-2 grid flex-1 ${groups.length > 1 ? "gap-x-6 md:grid-cols-2" : ""}`}>
          {groups.map((g) => (
            <div class="min-w-0">
              {g.name && (
                <div class="mt-2 -mb-1 flex items-center gap-2 text-[12px] font-semibold text-ink-2">
                  <span class="h-1.5 w-1.5 rounded-full" style={{ background: meta.color }} />
                  {poolLabel(g.name)}
                  <span class="font-normal text-ink-3">额度池</span>
                </div>
              )}
              <div class="divide-y divide-line">
                <QuotaRow label="5 小时窗口" w={g["5h"]} brand={meta.color} />
                <QuotaRow label="每周窗口" w={g["7d"]} brand={meta.color} />
              </div>
            </div>
          ))}
        </div>
      )}
      {q && (
        <div class="mt-auto flex items-center justify-between gap-2 border-t border-line pt-3 text-[11.5px] text-ink-3">
          <span class="inline-flex min-w-0 items-center gap-1.5 truncate">
            <OsIcon os={nodeOs.value[q.machine_id]} size={11} />
            {names[q.machine_id] ?? q.machine_id}
          </span>
          <span>{fmtAgo(age)}采集</span>
        </div>
      )}
    </div>
  );
}

function QuotaSection({ s, refetchKey }: { s: Summary | undefined; refetchKey: string }) {
  return (
    <>
      <SectionTitle
        aside={
          s ? (
            <RefreshQuotaButton refreshAt={s.refresh_at} refetch={[refetchKey]} />
          ) : (
            <Skeleton class="h-8 w-32" />
          )
        }
      >
        账号额度
        <span class="ml-2 text-[12.5px] font-normal text-ink-3">跨节点合计 · 不受节点筛选影响 · 低于 20% 预警</span>
      </SectionTitle>
      <div class="grid gap-3 md:grid-cols-2 md:gap-4 xl:grid-cols-4">
        {s
          ? QUOTA_TOOLS.map((t) => (
              <QuotaCard tool={t} q={s.quotas[t]} month={s.quota_month[t]} wide={t === "antigravity"} />
            ))
          : [0, 1, 2].map((i) => (
              <div class={`card p-5 ${i === 2 ? "md:col-span-2" : ""}`}>
                <Skeleton class="h-9 w-40" />
                <Skeleton class="mt-6 h-3 w-full" />
                <Skeleton class="mt-3 h-3 w-2/3" />
                <Skeleton class="mt-7 h-3 w-full" />
                <Skeleton class="mt-3 h-3 w-1/2" />
              </div>
            ))}
      </div>
    </>
  );
}

/* ───────────── 明细表 ───────────── */

function HistoryTable({ s }: { s: Summary | undefined }) {
  const [open, setOpen] = useState(false);
  const [kind, setKind] = useState<"daily" | "monthly">("daily");
  if (!s) return null;
  const rows = Object.entries(s[kind]).sort((a, b) => (a[0] < b[0] ? 1 : -1));
  return (
    <div class="card mt-4 overflow-hidden">
      <div class="flex flex-wrap items-center justify-between gap-2 px-4 py-3 sm:px-5">
        <button type="button" class="flex items-center gap-2 text-[13.5px] font-semibold" aria-expanded={open} onClick={() => setOpen((o) => !o)}>
          <ChevronDown size={16} class={`text-ink-3 transition-transform duration-200 ${open ? "" : "-rotate-90"}`} />
          每日与每月统计
          <span class="font-normal text-ink-3">· 图表的数据表视图</span>
        </button>
        {open && (
          <Seg
            label="统计粒度"
            value={kind}
            onChange={setKind}
            options={[
              { value: "daily", label: "按日" },
              { value: "monthly", label: "按月" },
            ]}
          />
        )}
      </div>
      {open && (
        <div class="max-h-[420px] overflow-auto border-t border-line">
          <table class="tbl">
            <thead>
              <tr>
                <th>{kind === "daily" ? "日期" : "月份"}</th>
                <th>轮次</th>
                <th>输入</th>
                <th>输出</th>
                <th>缓存读</th>
                <th>缓存写</th>
                <th>Token</th>
                <th>命中率</th>
                <th>API 等价</th>
              </tr>
            </thead>
            <tbody>
              {rows.map(([k, a]) => (
                <tr>
                  <td>
                    <span class="font-medium">{k}</span>
                    {kind === "daily" && <span class="ml-1.5 text-ink-3">{weekday(k)}</span>}
                  </td>
                  <td>{fmtInt(a.events)}</td>
                  <td class="text-ink-2">{fmtInt(a.input_tokens)}</td>
                  <td class="text-ink-2">{fmtInt(a.output_tokens)}</td>
                  <td class="text-ink-2">{fmtInt(a.cache_read_tokens)}</td>
                  <td class="text-ink-2">{fmtInt(a.cache_write_tokens)}</td>
                  <td>
                    <Tokens value={a.tokens} unit={false} />
                  </td>
                  <td>{fmtPct(hitRate(a))}</td>
                  <td class="font-semibold">
                    {fmtUsd(a.cost_usd)}
                    {a.unpriced > 0 && <div class="text-[11px] font-normal text-warn">{a.unpriced} 轮待定价</div>}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}

/* ───────────── 页面 ───────────── */

export function Overview() {
  const machine = machineFilter.value;
  const m = metric.value;
  const q = useApi<Summary>(summaryKey(machine), { refreshMs: 60_000 });
  const det = useApis<Detail>(
    TOOLS.map((t) => detailKey(t, machine)),
    { refreshMs: 60_000 },
  );
  const s = q.data;
  return (
    <>
      <PageHeader
        title="用量概览"
        eyebrow={
          <>
            <Activity size={13} /> 全局汇总 · 四家工具
          </>
        }
        meta={<DataMeta fetchedAt={q.fetchedAt} fetching={q.fetching} onRefresh={() => void q.reload()} />}
        actions={
          <>
            <MetricToggle />
            <MachineFilter />
          </>
        }
      />
      {!s && q.error ? (
        <div class="card">
          <ErrorState error={q.error} onRetry={() => void q.reload()} />
        </div>
      ) : (
        <Dim on={q.stale}>
          <KpiRow s={s} m={m} />
          <div class="mt-3 grid gap-3 md:mt-4 md:gap-4 lg:grid-cols-[minmax(0,1.9fr)_minmax(330px,1fr)]">
            <Dim on={det.stale} class="h-full">
              <TrendCard s={s} details={det.data} ready={det.ready} m={m} />
            </Dim>
            <Distribution s={s} m={m} />
          </div>
          <SpeedCard s={s} />
          <ValueCompare />
          <QuotaSection s={s} refetchKey={summaryKey(machine)} />
          <HistoryTable s={s} />
        </Dim>
      )}
    </>
  );
}
