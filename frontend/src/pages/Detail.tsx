import {
  CalendarClock,
  CalendarDays,
  CalendarRange,
  ChartColumn,
  ChevronDown,
  CircleQuestionMark,
  Equal,
  Gauge,
  Hourglass,
  Infinity as InfinityIcon,
  Layers,
  Moon,
  Pencil,
  Sun,
  Table2,
  Zap,
} from "lucide-preact";
import type { ComponentChildren } from "preact";
import { useRef, useState } from "preact/hooks";
import { FillBarChart, SegmentBar, type Part } from "../components/charts";
import { DataMeta, MachineFilter, PageHeader, SectionTitle, StatStrip } from "../components/common";
import { BrandIcon, BrandTile, OsIcon } from "../components/icons";
import { metric, metricAxis, metricExact, metricShort, metricValue, MetricToggle, MiniKpi, TokenBreakdown, type Metric } from "../components/kpi";
import { QuotaGauge, RefreshQuotaButton } from "../components/quota";
import { fmtX, PlanTag, subKey, SubscriptionHistory } from "../components/subscription";
import { toast } from "../components/toast";
import { CardHeader, Countdown, Dim, Empty, ErrorState, Money, Popover, Seg, Skeleton, Spinner, Tokens } from "../components/ui";
import { api, ApiError } from "../lib/api";
import {
  addDays,
  addMonths,
  daysBetween,
  fmtAgo,
  fmtClock,
  fmtCompact,
  fmtCountdown,
  fmtDateTime,
  fmtDayLabel,
  fmtInt,
  fmtMonthLabel,
  fmtPct,
  fmtPercent,
  fmtRate,
  fmtShortDay,
  fmtUsd,
  hubDayFraction,
  weekday,
} from "../lib/format";
import { invalidateAll, useApi, useApis } from "../lib/query";
import { machineFilter, navigate, nodeNames, nodeOs, serverNow, timezone } from "../lib/store";
import { addAgg, emptyAgg, hitRate, MODEL_SLOTS, modelSlot, poolLabel, savingRate, TOOL_META, TOOLS } from "../lib/tools";
import type { Agg, Detail, SubGroup, Subscription, SubscriptionView, Tool, ToolQuota, WindowHistory, WindowRecord } from "../lib/types";
import { detailKey } from "./Overview";

/* ───────────── 工具切换器 ───────────── */

function ToolSwitcher({ tool, details, m }: { tool: Tool; details: (Detail | undefined)[]; m: Metric }) {
  return (
    <div class="grid grid-cols-2 gap-2.5 md:grid-cols-4 md:gap-3" role="tablist" aria-label="选择工具">
      {TOOLS.map((t, i) => {
        const meta = TOOL_META[t];
        const d = details[i];
        const on = t === tool;
        return (
          <button
            type="button"
            role="tab"
            aria-selected={on}
            onClick={() => navigate("detail", t)}
            class={`group relative flex items-center gap-3 overflow-hidden rounded-xl border px-3 py-3 text-left transition-[border-color,box-shadow,background-color,transform] duration-200 sm:px-3.5 ${
              on
                ? "border-transparent shadow-raise"
                : "border-line bg-surface hover:-translate-y-px hover:border-line-2 hover:shadow-card"
            }`}
            style={
              on
                ? {
                    background: `linear-gradient(135deg, color-mix(in oklab, ${meta.color} 13%, var(--surface)), var(--surface) 75%)`,
                    boxShadow: `0 0 0 1.5px ${meta.color}, var(--sh-raise)`,
                  }
                : undefined
            }
          >
            <BrandTile tool={t} size={36} />
            <div class="min-w-0 flex-1">
              <div class="truncate text-[13.5px] font-semibold">
                <span class="sm:hidden">{meta.short}</span>
                <span class="hidden sm:inline">{meta.name}</span>
              </div>
              <div class="mt-0.5 flex items-center gap-1.5 text-[12px] text-ink-3">
                <span class="hidden sm:inline">本月</span>
                {d ? <b class="font-semibold text-ink-2">{metricShort(metricValue(d.month, m), m)}</b> : <Skeleton class="h-3.5 w-14" />}
              </div>
            </div>
            {on && <span class="absolute top-2.5 right-2.5 h-1.5 w-1.5 rounded-full" style={{ background: meta.color }} />}
          </button>
        );
      })}
    </div>
  );
}

/* ───────────── 订阅刷新日 ───────────── */

function RefreshDayTag({ tool, day }: { tool: Tool; day: number }) {
  const anchor = useRef<HTMLButtonElement>(null);
  const [open, setOpen] = useState(false);
  const [pick, setPick] = useState(day);
  const [busy, setBusy] = useState(false);
  const close = () => setOpen(false);
  const save = async () => {
    if (pick === day) return close();
    setBusy(true);
    try {
      await api(`tools/${tool}/subscription`, { day: pick });
      toast.success("订阅刷新日已保存", `${TOOL_META[tool].name} 改为每月 ${pick} 日刷新，订阅月统计已重算。`);
      setOpen(false);
      invalidateAll();
    } catch (e) {
      toast.error("保存失败", (e as ApiError).message);
    } finally {
      setBusy(false);
    }
  };
  return (
    <>
      <button
        ref={anchor}
        type="button"
        class="chip group cursor-pointer gap-1.5 transition-colors hover:border-line-3 hover:text-ink"
        aria-haspopup="dialog"
        aria-expanded={open}
        onClick={() => {
          setPick(day);
          setOpen((o) => !o);
        }}
        title="修改订阅刷新日"
      >
        <CalendarClock size={12} />
        每月 <b class="font-semibold text-ink">{day}</b> 日刷新
        <Pencil size={11} class="text-ink-4 transition-colors group-hover:text-ink-2" />
      </button>
      <Popover anchor={anchor} open={open} onClose={close} align="start" class="w-[300px] p-4" label="修改订阅刷新日">
        <div class="text-[13.5px] font-semibold">订阅刷新日</div>
        <p class="mt-1 mb-3 text-[12px] leading-relaxed text-ink-3">
          每月该日 00:00（{timezone.value}）开始新的订阅月；当月没有该日期时取月末。
        </p>
        <div class="grid grid-cols-7 gap-1" role="radiogroup" aria-label="选择日期">
          {Array.from({ length: 31 }, (_, i) => i + 1).map((d) => (
            <button
              type="button"
              role="radio"
              aria-checked={pick === d}
              class={`relative h-8 rounded-md text-[12.5px] font-medium transition-colors ${
                pick === d ? "bg-inverse text-inverse-ink" : "text-ink-2 hover:bg-surface-3 hover:text-ink"
              }`}
              onClick={() => setPick(d)}
              onDblClick={() => {
                setPick(d);
                void save();
              }}
            >
              {d}
              {d === day && pick !== d && <span class="absolute bottom-1 left-1/2 h-1 w-1 -translate-x-1/2 rounded-full bg-ink-3" />}
            </button>
          ))}
        </div>
        {pick > 28 && <div class="mt-2.5 text-[11.5px] text-ink-3">2 月等短月将在月末（28 / 29 / 30 日）刷新。</div>}
        <div class="mt-4 flex items-center justify-end gap-2">
          <button type="button" class="btn btn-sm btn-ghost" onClick={close}>
            取消
          </button>
          <button type="button" class="btn btn-sm btn-primary" disabled={busy} onClick={() => void save()}>
            {busy && <Spinner size={12} />}
            {pick === day ? "未修改" : `保存为每月 ${pick} 日`}
          </button>
        </div>
      </Popover>
    </>
  );
}

/* ───────────── 订阅月 ───────────── */

function periodProgress(sub: Subscription, today: string, at: number, tz: string) {
  const days = daysBetween(sub.start, sub.end) + 1;
  const elapsed = Math.min(days, Math.max(0, daysBetween(sub.start, today) + hubDayFraction(at, tz)));
  return { days, elapsed, ratio: days ? elapsed / days : 0 };
}

function WindowStat({ label, h }: { label: string; h: WindowHistory }) {
  return (
    <div class="rounded-lg border border-line bg-surface px-3 py-2.5">
      <div class="flex items-center justify-between gap-2 text-[11.5px] text-ink-3">
        <span>{label}</span>
        <span>{h.count} 个窗口</span>
      </div>
      <div class="mt-1 flex items-baseline justify-between gap-2">
        <span class="text-[11.5px] text-ink-3">平均</span>
        {h.average != null ? <Money value={h.average} class="text-[15px] font-semibold" /> : <span class="text-[13px] text-ink-3">—</span>}
      </div>
      <div class="flex items-baseline justify-between gap-2">
        <span class="text-[11.5px] text-ink-3">推算满额均值</span>
        <span class="text-[12.5px] font-semibold text-ink-2">{h.estimated_average != null ? fmtUsd(h.estimated_average) : "—"}</span>
      </div>
    </div>
  );
}

function SubscriptionCard({ d, tool, view }: { d: Detail; tool: Tool; view: SubscriptionView | undefined }) {
  const sub = d.subscription;
  const cur = view?.months[0];
  const tz = timezone.value;
  const at = serverNow.value;
  const meta = TOOL_META[tool];
  const p = periodProgress(sub, d.date, at, tz);
  const avg = p.elapsed > 0.2 ? sub.total.cost_usd / p.elapsed : null;
  // 按量计费的工具没有档位与订阅刷新日，按自然月统计
  const metered = sub.metered;
  return (
    <div class="card flex flex-col p-4 sm:p-5">
      <CardHeader
        icon={<CalendarRange size={15} />}
        title={metered ? "本月等效美金" : "本订阅月等效美金"}
        subtitle={metered ? "按量计费 · 自然月 · 账号级统计" : "账号级统计 · 不受节点筛选影响"}
        actions={
          metered ? undefined : (
            <>
              <PlanTag tool={tool} view={view} />
              <RefreshDayTag tool={tool} day={sub.day} />
            </>
          )
        }
      />
      <div class="mt-4 flex flex-wrap items-end justify-between gap-x-4 gap-y-2">
        <div>
          <Money value={sub.total.cost_usd} class="text-[32px] leading-none font-semibold tracking-[-0.03em]" />
          <div class="mt-2 flex flex-wrap items-center gap-x-2.5 gap-y-1 text-[12.5px] text-ink-3">
            <Tokens value={sub.total.tokens} class="font-medium text-ink-2" />
            <span>{fmtInt(sub.total.events)} 轮</span>
            <span class="inline-flex items-center gap-1">
              <Zap size={12} /> 命中 <b class="font-semibold text-ink-2">{fmtPct(hitRate(sub.total))}</b>
            </span>
            {sub.total.unpriced > 0 && <span class="text-warn">{sub.total.unpriced} 轮待定价</span>}
          </div>
        </div>
        <div class="flex gap-3 text-[12px] text-ink-3 sm:block sm:text-right">
          <div>日均 {avg != null ? <b class="font-semibold text-ink-2">{fmtUsd(avg)}</b> : "—"}</div>
          <div>
            按此推算整月 {avg != null ? <b class="font-semibold text-ink-2">{fmtUsd(avg * p.days)}</b> : "—"}
          </div>
          {cur && cur.fee_usd > 0 && (
            <div title="本订阅月等价美金 ÷ 档位月费">
              回本 <b class="font-semibold text-ink-2">{fmtX(cur.roi)}</b>
              {cur.projected_roi != null && <span class="text-ink-4"> · 预计 {fmtX(cur.projected_roi)}</span>}
            </div>
          )}
        </div>
      </div>

      <div class="mt-4">
        <div class="flex items-center justify-between gap-2 text-[12px] text-ink-3">
          <span>
            {fmtDayLabel(sub.start)} → {fmtDayLabel(sub.end)}
            <span class="ml-1.5 text-ink-4">共 {p.days} 天</span>
          </span>
          <span>
            第 <b class="font-semibold text-ink-2">{Math.min(p.days, Math.floor(p.elapsed) + 1)}</b> 天
          </span>
        </div>
        <div class="mt-1.5 h-1.5 overflow-hidden rounded-full bg-surface-3">
          <div class="bar-grow-x h-full rounded-full" style={{ width: `${p.ratio * 100}%`, background: meta.color }} />
        </div>
        <div class="mt-1.5 flex items-center gap-1 text-[12px] text-ink-3">
          <Hourglass size={12} />
          <b class="font-semibold text-ink-2">
            <Countdown to={sub.next_reset} done="即将刷新" />
          </b>
          {metered ? "后进入下个月" : "后进入新订阅月"}
        </div>
      </div>

      {tool === "deepseek_harness" && (
        <div class="mt-auto pt-4">
          <PeakSchedule />
        </div>
      )}

      {sub.groups.length > 0 && (
        <div class="mt-4 grid gap-3 border-t border-line pt-4">
          {sub.groups.map((g) => (
            <div>
              {sub.groups.length > 1 && (
                <div class="mb-2 flex items-center justify-between gap-2 text-[12.5px]">
                  <span class="inline-flex items-center gap-2 font-semibold text-ink-2">
                    <span class="h-1.5 w-1.5 rounded-full" style={{ background: meta.color }} />
                    {poolLabel(g.name)} 额度池
                  </span>
                  <span>
                    <Money value={g.cost_usd} inline class="font-semibold" />
                    {g.unpriced > 0 && <span class="ml-1.5 text-[11.5px] text-warn">{g.unpriced} 轮待定价</span>}
                  </span>
                </div>
              )}
              <div class="grid grid-cols-2 gap-2">
                <WindowStat label="5 小时窗口" h={g["5h"]} />
                <WindowStat label="每周窗口" h={g["7d"]} />
              </div>
            </div>
          ))}
          <p class="m-0 text-[11.5px] leading-relaxed text-ink-3">
            平均 = 本订阅月内各窗口的已用美金均值；推算满额 = 已用美金 ÷ 已用百分比，仅统计使用率 ≥ 5% 且无未定价记录的完整窗口。
          </p>
        </div>
      )}
    </div>
  );
}

/* ───────────── 实时额度 ───────────── */

function QuotaPanel({ d, tool, refetch }: { d: Detail; tool: Tool; refetch: string }) {
  const q: ToolQuota | undefined = d.quotas[tool];
  const meta = TOOL_META[tool];
  const groups = q?.groups?.length ? q.groups : q ? [{ name: "", "5h": q["5h"], "7d": q["7d"] }] : [];
  const age = q ? (serverNow.value - Date.parse(q.recorded_at)) / 1000 : 0;
  return (
    <div class="card flex flex-col p-4 sm:p-5">
      <CardHeader
        icon={<Gauge size={15} />}
        title="实时额度"
        subtitle={
          q ? (
            <span class="inline-flex items-center gap-1.5">
              <OsIcon os={nodeOs.value[q.machine_id]} size={11} />
              {nodeNames.value[q.machine_id] ?? q.machine_id} · {fmtAgo(age)}采集
            </span>
          ) : (
            "等待采集端上报额度快照"
          )
        }
        actions={<RefreshQuotaButton refreshAt={d.refresh_at} refetch={[refetch]} />}
      />
      {groups.length === 0 ? (
        <Empty compact icon={<Gauge size={19} strokeWidth={1.7} />} title="暂无额度快照" desc="在线采集端每次心跳会附带额度；也可以点击「手动刷新额度」。" />
      ) : (
        <div class={`mt-4 grid flex-1 gap-4 ${groups.length > 1 ? "md:grid-cols-2" : ""}`}>
          {groups.map((g) => (
            <div class="min-w-0">
              {g.name && (
                <div class="mb-2 flex items-center gap-2 text-[12.5px] font-semibold text-ink-2">
                  <span class="h-1.5 w-1.5 rounded-full" style={{ background: meta.color }} />
                  {poolLabel(g.name)}
                  <span class="font-normal text-ink-3">额度池</span>
                </div>
              )}
              <div class={`grid gap-3 ${groups.length > 1 ? "" : "sm:grid-cols-2"}`}>
                <QuotaGauge label="5 小时窗口" w={g["5h"]} brand={meta.color} hours={5} />
                <QuotaGauge label="每周窗口" w={g["7d"]} brand={meta.color} hours={168} />
              </div>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

/* ───────────── 窗口历史 ───────────── */

function windowSpan(r: WindowRecord, tz: string) {
  const a = fmtDateTime(r.starts_at, tz, false);
  const sameDay = a.slice(0, 5) === fmtDateTime(r.resets_at, tz, false).slice(0, 5);
  return `${a} → ${sameDay ? fmtClock(r.resets_at, tz, false) : fmtDateTime(r.resets_at, tz, false)}`;
}

function RecordsTable({ h }: { h: WindowHistory }) {
  const tz = timezone.value;
  if (!h.records.length) return <div class="py-6 text-center text-[12.5px] text-ink-3">本订阅月暂无窗口记录</div>;
  return (
    <div class="max-h-[320px] overflow-auto rounded-lg border border-line">
      <table class="tbl">
        <thead>
          <tr>
            <th class="l">窗口时段</th>
            <th class="l">状态</th>
            <th>已用</th>
            <th>轮次</th>
            <th>已用美金</th>
            <th>推算满额</th>
          </tr>
        </thead>
        <tbody>
          {h.records.map((r) => (
            <tr>
              <td class="l whitespace-nowrap">{windowSpan(r, tz)}</td>
              <td class="l">
                <span class="inline-flex flex-wrap gap-1">
                  {r.current ? <span class="chip tone-info">进行中</span> : <span class="chip">已结束</span>}
                  {r.clipped && (
                    <span class="chip" title="窗口跨越订阅月边界，只统计与本订阅月重合的时段">
                      仅计重合时段
                    </span>
                  )}
                </span>
              </td>
              <td>{fmtPercent(r.used_percent)}</td>
              <td>{fmtInt(r.events)}</td>
              <td class="font-semibold">
                {fmtUsd(r.cost_usd)}
                {r.unpriced > 0 && <div class="text-[11px] font-normal text-warn">{r.unpriced} 轮待定价</div>}
              </td>
              <td>{r.estimated != null ? fmtUsd(r.estimated) : <span class="text-ink-4">—</span>}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

function WindowHistoryCard({ groups, tool }: { groups: SubGroup[]; tool: Tool }) {
  const [open, setOpen] = useState(false);
  const [win, setWin] = useState<"5h" | "7d">("5h");
  const [pool, setPool] = useState(0);
  const g = groups[Math.min(pool, groups.length - 1)];
  if (!g) return null;
  const h = g[win];
  const total = groups.reduce((a, x) => a + x["5h"].count + x["7d"].count, 0);
  return (
    <div class="card mt-4 overflow-hidden">
      <div class="flex flex-wrap items-center justify-between gap-2 px-4 py-3 sm:px-5">
        <button type="button" class="flex items-center gap-2 text-[13.5px] font-semibold" aria-expanded={open} onClick={() => setOpen((o) => !o)}>
          <ChevronDown size={16} class={`text-ink-3 transition-transform duration-200 ${open ? "" : "-rotate-90"}`} />
          本订阅月窗口历史
          <span class="font-normal text-ink-3">· {total} 条记录</span>
        </button>
        {open && (
          <div class="flex flex-wrap items-center gap-2">
            {groups.length > 1 && (
              <Seg
                label="额度池"
                value={String(pool)}
                onChange={(v) => setPool(Number(v))}
                options={groups.map((x, i) => ({ value: String(i), label: poolLabel(x.name) }))}
              />
            )}
            <Seg
              label="窗口类型"
              value={win}
              onChange={setWin}
              options={[
                { value: "5h", label: "5 小时" },
                { value: "7d", label: "每周" },
              ]}
            />
          </div>
        )}
      </div>
      {open && (
        <div class="border-t border-line px-4 py-4 sm:px-5">
          <div class="mb-3 grid grid-cols-2 gap-2 sm:grid-cols-4">
            {[
              ["窗口数", `${h.count} 个`],
              ["合计已用", fmtUsd(h.cost_usd)],
              ["平均 / 窗口", h.average != null ? fmtUsd(h.average) : "—"],
              ["推算满额均值", h.estimated_average != null ? `${fmtUsd(h.estimated_average)}（${h.estimated_count} 个）` : "—"],
            ].map(([k, v]) => (
              <div class="rounded-lg border border-line bg-surface-2 px-3 py-2">
                <div class="text-[11.5px] text-ink-3">{k}</div>
                <div class="mt-0.5 text-[14px] font-semibold">{v}</div>
              </div>
            ))}
          </div>
          <RecordsTable h={h} />
          <div class="mt-2 flex items-center gap-1.5 text-[11.5px] text-ink-3">
            <BrandIcon tool={tool} size={11} />
            同一重置时刻取最新观测；相邻窗口重叠时由后一个窗口计入，边界事件不重复统计。
          </div>
        </div>
      )}
    </div>
  );
}

/* ───────────── DeepSeek 峰谷 ───────────── */

/** 与 pricing.tier 相同：UTC 工作日 01–04 点、06–10 点为峰时（法定节假日由 Hub 判定，前端未知） */
function isPeak(t: number) {
  const d = new Date(t);
  const wd = d.getUTCDay();
  const h = d.getUTCHours();
  return wd !== 0 && wd !== 6 && ((h >= 1 && h < 4) || (h >= 6 && h < 10));
}

function nextSwitch(at: number) {
  const cur = isPeak(at);
  let t = Math.floor(at / 3600000) * 3600000;
  for (let i = 0; i < 24 * 8; i++) {
    t += 3600000;
    if (isPeak(t) !== cur) return t;
  }
  return null;
}

const TIERS: { key: string; label: string; color: string; icon: ComponentChildren }[] = [
  { key: "peak", label: "峰时", color: "var(--peak)", icon: <Sun size={13} /> },
  { key: "off_peak", label: "谷时", color: "var(--offpeak)", icon: <Moon size={13} /> },
  { key: "standard", label: "标准价", color: "var(--ink-4)", icon: <Equal size={13} /> },
  { key: "unknown", label: "日历缺失", color: "var(--m-other)", icon: <CircleQuestionMark size={13} /> },
];

function PeakSchedule() {
  const tz = timezone.value;
  const at = serverNow.value;
  const start = at - hubDayFraction(at, tz) * 86400000;
  const hours = Array.from({ length: 24 }, (_, i) => isPeak(start + i * 3600000 + 60000));
  const nowIdx = Math.floor(hubDayFraction(at, tz) * 24);
  const peakNow = isPeak(at);
  const sw = nextSwitch(at);
  return (
    <div class="rounded-xl border border-line bg-surface-2 p-3.5">
      <div class="flex flex-wrap items-center justify-between gap-2">
        <span class="text-[12.5px] font-medium text-ink-2">今日时段 · {tz}</span>
        <span class={`chip ${peakNow ? "" : "tone-info"}`} style={peakNow ? { color: "var(--peak)", borderColor: "color-mix(in oklab, var(--peak) 35%, transparent)" } : undefined}>
          {peakNow ? <Sun size={12} /> : <Moon size={12} />}
          当前{peakNow ? "峰时 · 2 倍价" : "谷时 · 半价"}
        </span>
      </div>
      <div class="mt-3 grid grid-cols-[repeat(24,minmax(0,1fr))] gap-[2px]" role="img" aria-label={`今日峰时：${hours.map((p, i) => (p ? i + "点" : "")).filter(Boolean).join("、") || "无"}`}>
        {hours.map((p, i) => (
          <div class="relative">
            <div
              class="h-5 rounded-[3px]"
              style={{
                background: p ? "var(--peak)" : "color-mix(in oklab, var(--offpeak) 26%, var(--surface-3))",
                opacity: i < nowIdx ? 0.55 : 1,
              }}
              title={`${String(i).padStart(2, "0")}:00 ${p ? "峰时" : "谷时"}`}
            />
            {i === nowIdx && <div class="absolute -top-1 -bottom-1 left-1/2 w-[2px] -translate-x-1/2 rounded-full bg-ink" />}
          </div>
        ))}
      </div>
      <div class="mt-1.5 flex justify-between text-[10.5px] text-ink-4">
        <span>0</span>
        <span>6</span>
        <span>12</span>
        <span>18</span>
        <span>24</span>
      </div>
      <div class="mt-2 flex flex-wrap items-center justify-between gap-2 text-[11.5px] text-ink-3">
        <span>{sw ? <>{fmtCountdown((sw - at) / 1000)} 后切换为{peakNow ? "谷时" : "峰时"}</> : "本周内无峰时"}</span>
        <span>中国法定节假日全天按谷时计（由 Hub 判定）</span>
      </div>
    </div>
  );
}

function PeakValleyCard({ d }: { d: Detail }) {
  const [scope, setScope] = useState<"period" | "total">("period");
  const sub = d.subscription;
  const t: Agg = scope === "period" ? sub.total : d.total;
  const base = 2 * t.off_peak + t.peak;
  const standard = Math.max(0, t.cost_usd - t.peak - t.off_peak);
  const costOf = (k: string) => (k === "peak" ? t.peak : k === "off_peak" ? t.off_peak : k === "standard" ? standard : 0);
  const rows = TIERS.filter((x) => x.key !== "unknown" || (scope === "period" && sub.tiers.unknown)).map((x) => ({
    ...x,
    cost: costOf(x.key),
    agg: scope === "period" ? sub.tiers[x.key] : undefined,
  }));
  const parts: Part[] = rows.map((r) => ({ key: r.key, label: r.label, value: r.cost, color: r.color, ink: r.key === "peak" ? "var(--peak-ink)" : undefined }));
  const sum = rows.reduce((a, r) => a + r.cost, 0) || 1;
  return (
    <div class="card flex flex-col p-4 sm:p-5">
      <CardHeader
        icon={<Moon size={15} />}
        title="峰谷价分布"
        subtitle="峰时 2 倍价 · 谷时原价 · 标准价模型不参与节省"
        actions={
          <Seg
            label="统计范围"
            value={scope}
            onChange={setScope}
            options={[
              { value: "period", label: "本月" },
              { value: "total", label: "历史累计" },
            ]}
          />
        }
      />
      <div
        class="mt-4 rounded-xl border p-3.5"
        style={{
          borderColor: "color-mix(in oklab, var(--deepseek) 28%, transparent)",
          background: "linear-gradient(135deg, color-mix(in oklab, var(--deepseek) 10%, var(--surface)), var(--surface) 70%)",
        }}
      >
        <div class="text-[12px] text-ink-3">谷时节省</div>
        <div class="mt-1 flex flex-wrap items-end gap-2.5">
          <Money value={t.saved} class="text-[30px] leading-none font-semibold tracking-[-0.03em]" />
          <span class="chip tone-info mb-0.5">节省 {fmtPct(savingRate(t))}</span>
        </div>
        <div class="mt-2 text-[12px] text-ink-3">
          峰谷模型全部按峰价需 <b class="font-semibold text-ink-2">{fmtUsd(base)}</b>，实际 <b class="font-semibold text-ink-2">{fmtUsd(t.peak + t.off_peak)}</b>
        </div>
      </div>
      <div class="mt-4">
        <SegmentBar parts={parts} height={26} label="费用按计价时段分布" />
      </div>
      <div class="mt-3 grid gap-1">
        {rows.map((r) => (
          <div class="flex items-center gap-3 py-1.5">
            <span class="grid h-6 w-6 flex-none place-items-center rounded-md" style={{ color: r.color === "var(--ink-4)" ? "var(--ink-3)" : r.color, background: `color-mix(in oklab, ${r.color} 14%, transparent)` }}>
              {r.icon}
            </span>
            <div class="min-w-0 flex-1">
              <div class="flex items-center justify-between gap-2 text-[13px]">
                <span class="font-medium">{r.label}</span>
                <span>
                  <b class="font-semibold">{fmtUsd(r.cost)}</b>
                  <span class="ml-2 inline-block w-11 text-right text-[12px] text-ink-3">{fmtPct(r.cost / sum)}</span>
                </span>
              </div>
              {r.agg && (
                <div class="text-[11.5px] text-ink-3">
                  {fmtInt(r.agg.events)} 轮 · {fmtCompact(r.agg.tokens)} Token
                </div>
              )}
            </div>
          </div>
        ))}
      </div>
    </div>
  );
}

/* ───────────── 趋势 ───────────── */

type Gran = "day" | "week" | "month";

function ToolTrend({ d, tool, m }: { d: Detail; tool: Tool; m: Metric }) {
  const [gran, setGran] = useState<Gran>("day");
  const [table, setTable] = useState(false);
  const meta = TOOL_META[tool];
  const thisMonth = d.date.slice(0, 7);
  const keys =
    gran === "day"
      ? Array.from({ length: 14 }, (_, i) => addDays(d.date, i - 13))
      : gran === "week"
        ? Array.from({ length: 12 }, (_, i) => addDays(d.week_start, 7 * (i - 11)))
        : Array.from({ length: 12 }, (_, i) => addMonths(thisMonth + "-01", i - 11));
  const src = gran === "day" ? d.daily : gran === "week" ? d.weekly : d.monthly;
  const label = (k: string) => (gran === "month" ? `${Number(k.slice(5))}月` : fmtShortDay(k));
  const long = (k: string) =>
    gran === "day" ? `${fmtDayLabel(k)} ${weekday(k)}` : gran === "week" ? `${fmtShortDay(k)} – ${fmtShortDay(addDays(k, 6))} 当周` : fmtMonthLabel(k);
  const current = gran === "day" ? d.date : gran === "week" ? d.week_start : thisMonth;
  const points = keys.map((k) => ({ key: k, label: label(k), values: [metricValue(src[k], m)] }));
  const sum = points.reduce((a, p) => a + p.values[0], 0);
  const unit = gran === "day" ? "近 14 天" : gran === "week" ? "近 12 周" : "近 12 个月";
  const per = gran === "day" ? "日均" : gran === "week" ? "周均" : "月均";
  const range = emptyAgg();
  keys.forEach((k) => addAgg(range, src[k]));
  const peakIdx = points.reduce((best, p, i) => (p.values[0] > points[best].values[0] ? i : best), 0);

  const tooltip = (i: number) => {
    const k = keys[i];
    const a = src[k];
    return (
      <div>
        <div class="flex items-center justify-between text-[12px] text-ink-3">
          <span>{long(k)}</span>
          {k === current && <span class="chip !h-[18px] !px-1.5 !text-[10.5px]">{gran === "day" ? "今天" : gran === "week" ? "本周" : "本月"}</span>}
        </div>
        <div class="mt-0.5 flex items-center gap-2">
          <BrandIcon tool={tool} size={14} />
          <span class="text-[20px] font-semibold tracking-tight">{metricExact(points[i].values[0], m)}</span>
        </div>
        {a ? (
          <>
            <div class="mt-1 text-[12px] text-ink-3">
              {m === "cost" ? `${fmtCompact(a.tokens)} Token` : fmtUsd(a.cost_usd)} · {fmtInt(a.events)} 轮 · 命中 {fmtPct(hitRate(a))}
            </div>
            <div class="mt-2 grid grid-cols-2 gap-x-3 gap-y-1 border-t border-line pt-2 text-[11.5px]">
              {(
                [
                  ["输入", a.input_tokens],
                  ["输出", a.output_tokens],
                  ["缓存读", a.cache_read_tokens],
                  ["缓存写", a.cache_write_tokens],
                ] as const
              ).map(([n, v]) => (
                <div class="flex justify-between gap-2">
                  <span class="text-ink-3">{n}</span>
                  <b class="font-semibold">{fmtCompact(v)}</b>
                </div>
              ))}
            </div>
            {a.unpriced > 0 && <div class="mt-1.5 text-[11.5px] text-warn">{a.unpriced} 轮待定价</div>}
          </>
        ) : (
          <div class="mt-1 text-[12px] text-ink-3">无用量记录</div>
        )}
      </div>
    );
  };

  return (
    <div class="card flex h-full flex-col p-4 sm:p-5">
      <CardHeader
        icon={<ChartColumn size={15} />}
        title={`${meta.name} 用量趋势`}
        subtitle={
          <>
            {unit}合计 <b class="font-semibold text-ink-2">{metricExact(sum, m)}</b>
          </>
        }
        actions={
          <>
            <Seg<Gran>
              label="统计粒度"
              value={gran}
              onChange={setGran}
              options={[
                { value: "day", label: "14 天" },
                { value: "week", label: "12 周" },
                { value: "month", label: "12 月" },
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
      <div class="mt-4 flex flex-1 flex-col">
        {table ? (
          <div class="max-h-[272px] overflow-auto rounded-lg border border-line">
            <table class="tbl">
              <thead>
                <tr>
                  <th class="l">{gran === "day" ? "日期" : gran === "week" ? "周（周一起）" : "月份"}</th>
                  <th>轮次</th>
                  <th>Token</th>
                  <th>命中率</th>
                  <th>API 等价</th>
                </tr>
              </thead>
              <tbody>
                {[...keys].reverse().map((k) => {
                  const a = src[k];
                  return (
                    <tr>
                      <td class="l">{long(k)}</td>
                      <td>{fmtInt(a?.events ?? 0)}</td>
                      <td>{fmtCompact(a?.tokens ?? 0)}</td>
                      <td>{a ? fmtPct(hitRate(a)) : "—"}</td>
                      <td class="font-semibold">{fmtUsd(a?.cost_usd ?? 0)}</td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        ) : (
          <FillBarChart
            points={points}
            series={[{ key: tool, name: meta.name, color: meta.color }]}
            axisFormat={metricAxis(m)}
            tooltip={tooltip}
            highlightKey={current}
            ariaLabel={`${meta.name}${unit}${m === "cost" ? "API 等价费用" : "Token 用量"}，合计 ${metricExact(sum, m)}`}
          />
        )}
      </div>
      <div class="pt-4">
        <StatStrip
          items={[
            { label: `${unit}合计`, value: metricShort(sum, m), hint: m === "cost" ? `${fmtCompact(range.tokens)} Token` : fmtUsd(range.cost_usd) },
            { label: per, value: metricShort(sum / keys.length, m), hint: `${fmtInt(range.events)} 轮` },
            { label: "峰值", value: metricShort(points[peakIdx]?.values[0] ?? 0, m), hint: sum > 0 ? long(keys[peakIdx]) : "—" },
            { label: "缓存命中率", value: fmtPct(hitRate(range)), hint: range.unpriced > 0 ? `${fmtInt(range.unpriced)} 轮待定价` : "缓存读 / 全部输入" },
          ]}
        />
      </div>
    </div>
  );
}

/* ───────────── 模型占比 ───────────── */

function ModelShare({ d, tool, m }: { d: Detail; tool: Tool; m: Metric }) {
  const rows = Object.entries(d.model)
    .map(([name, a]) => ({ name, a, v: metricValue(a, m) }))
    .sort((x, y) => y.v - x.v || y.a.tokens - x.a.tokens);
  // 色槽按历史 Token 排名首次分配后固定，切换度量或节点不会重新着色
  const slots = modelSlot(tool, [...rows].sort((x, y) => y.a.tokens - x.a.tokens).map((r) => r.name));
  const color = (name: string) => {
    const s = slots.get(name) ?? -1;
    return s >= 0 ? MODEL_SLOTS[s] : "var(--m-other)";
  };
  const ink = (name: string) => {
    const s = slots.get(name) ?? -1;
    return s === 2 ? "var(--m3-ink)" : s === 3 ? "var(--m4-ink)" : "#fff";
  };
  const total = rows.reduce((a, r) => a + r.v, 0);
  // 有有效样本的模型附带平均生成速率（hub.SpeedAcc：加权平均，悬停看中位数）
  const speed = new Map((d.speed?.models ?? []).map((r) => [r.model, r]));
  return (
    <div class="card flex flex-col p-4 sm:p-5">
      <CardHeader icon={<Layers size={15} />} title="模型占比" subtitle={`历史累计 · ${rows.length} 个模型`} />
      {rows.length === 0 ? (
        <Empty compact title="暂无模型记录" />
      ) : (
        <>
          <div class="mt-4">
            <SegmentBar
              height={12}
              label="模型占比"
              parts={rows.map((r) => ({ key: r.name, label: r.name, value: r.v, color: color(r.name), ink: ink(r.name) }))}
            />
          </div>
          <div class="mt-3 -mr-2 grid max-h-[300px] overflow-auto pr-2">
            {rows.map((r) => (
              <div class="flex items-start gap-2.5 border-b border-line py-2.5 last:border-b-0">
                <span class="mt-1 h-2.5 w-2.5 flex-none rounded-[3px]" style={{ background: color(r.name) }} />
                <div class="min-w-0 flex-1">
                  <div class="flex items-center justify-between gap-2">
                    <span class="truncate font-mono text-[12px] font-medium" title={r.name}>
                      {r.name}
                    </span>
                    <b class="flex-none text-[13px] font-semibold">{metricShort(r.v, m)}</b>
                  </div>
                  <div class="mt-0.5 flex items-center justify-between gap-2 text-[11.5px] text-ink-3">
                    <span class="flex min-w-0 flex-wrap items-center gap-x-1.5">
                      <span>
                        {m === "cost" ? `${fmtCompact(r.a.tokens)} Token` : fmtUsd(r.a.cost_usd)} · {fmtInt(r.a.events)} 轮
                        {r.a.unpriced > 0 && <span class="text-warn"> · {r.a.unpriced} 轮待定价</span>}
                      </span>
                      {speed.has(r.name) && (
                        <span
                          class="chip !h-[18px] !gap-1 !px-1.5 !text-[10.5px] tabular-nums"
                          title={`加权平均 ${fmtRate(speed.get(r.name)!.rate)} tok/s · 中位数 ${fmtRate(speed.get(r.name)!.median)} tok/s · ${fmtInt(speed.get(r.name)!.samples)} 轮有效样本`}
                        >
                          <Gauge size={10} />
                          {fmtRate(speed.get(r.name)!.rate)} tok/s
                        </span>
                      )}
                    </span>
                    <span class="font-medium text-ink-2">{fmtPct(total ? r.v / total : 0)}</span>
                  </div>
                </div>
              </div>
            ))}
          </div>
        </>
      )}
      <div class="mt-auto border-t border-line pt-4">
        <div class="mb-2.5 text-[12.5px] font-medium text-ink-2">Token 构成 · 历史累计</div>
        <TokenBreakdown agg={d.total} color={TOOL_META[tool].color} />
      </div>
    </div>
  );
}

/* ───────────── 页面 ───────────── */

function DetailBody({ d, tool, m, refetch, view }: { d: Detail; tool: Tool; m: Metric; refetch: string; view: SubscriptionView | undefined }) {
  const dsh = tool === "deepseek_harness";
  return (
    <div key={tool} class="anim-fade">
      <div class="mt-4 grid grid-cols-2 gap-3 lg:grid-cols-4 md:gap-4">
        <MiniKpi icon={<CalendarDays size={14} />} label="今日" sub={`${fmtShortDay(d.date)} ${weekday(d.date)}`} agg={d.today} m={m} />
        <MiniKpi icon={<CalendarRange size={14} />} label="本周" sub={`${fmtShortDay(d.week_start)}–${fmtShortDay(d.week_end)}`} agg={d.week} m={m} />
        <MiniKpi icon={<CalendarClock size={14} />} label="本月" sub={fmtMonthLabel(d.date)} agg={d.month} m={m} />
        <MiniKpi icon={<InfinityIcon size={14} />} label="历史累计" agg={d.total} m={m} />
      </div>

      <SectionTitle>{dsh ? "峰谷价与本月消耗" : "实时额度与订阅月"}</SectionTitle>
      <div class={`grid gap-3 md:gap-4 ${dsh ? "lg:grid-cols-2" : "lg:grid-cols-[minmax(0,5fr)_minmax(0,7fr)]"}`}>
        <SubscriptionCard d={d} tool={tool} view={view} />
        {dsh ? <PeakValleyCard d={d} /> : <QuotaPanel d={d} tool={tool} refetch={refetch} />}
      </div>
      {!dsh && <WindowHistoryCard groups={d.subscription.groups} tool={tool} />}

      {!d.subscription.metered && (
        <>
          <SectionTitle>历史订阅月 · 防削减对比</SectionTitle>
          <SubscriptionHistory tool={tool} view={view} />
        </>
      )}

      <SectionTitle>用量走势与模型</SectionTitle>
      <div class="grid gap-3 md:gap-4 lg:grid-cols-[minmax(0,1.75fr)_minmax(320px,1fr)]">
        <ToolTrend d={d} tool={tool} m={m} />
        <ModelShare d={d} tool={tool} m={m} />
      </div>
    </div>
  );
}

export function DetailPage({ tool }: { tool: Tool }) {
  const machine = machineFilter.value;
  const m = metric.value;
  const key = detailKey(tool, machine);
  const q = useApi<Detail>(key, { refreshMs: 60_000 });
  const all = useApis<Detail>(TOOLS.map((t) => detailKey(t, machine)));
  // 按量计费的工具（DeepSeek Harness）没有订阅档位与防削减对比，不请求订阅数据
  const sv = useApi<SubscriptionView>(tool === "deepseek_harness" ? null : subKey(tool), { refreshMs: 120_000 });
  const view = sv.data && sv.data.tool === tool ? sv.data : undefined;
  // 切换工具时 useApi 会保留上一家的数据：只渲染与当前工具一致的数据
  const d = q.data && q.data.selected_tool === tool ? q.data : undefined;
  return (
    <>
      <PageHeader
        title="各家详情"
        eyebrow={
          <>
            <Layers size={13} /> 单工具深度视图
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
      <ToolSwitcher tool={tool} details={all.data} m={m} />
      {!d && q.error ? (
        <div class="card mt-4">
          <ErrorState error={q.error} onRetry={() => void q.reload()} />
        </div>
      ) : !d ? (
        <DetailSkeleton />
      ) : (
        <Dim on={q.stale}>
          <DetailBody d={d} tool={tool} m={m} refetch={key} view={view} />
        </Dim>
      )}
    </>
  );
}

function DetailSkeleton() {
  return (
    <div class="mt-4">
      <div class="grid grid-cols-2 gap-3 lg:grid-cols-4 md:gap-4">
        {[0, 1, 2, 3].map(() => (
          <div class="card p-4">
            <Skeleton class="h-4 w-20" />
            <Skeleton class="mt-3 h-7 w-28" />
            <Skeleton class="mt-2 h-3.5 w-36" />
          </div>
        ))}
      </div>
      <div class="mt-8 grid gap-4 lg:grid-cols-[5fr_7fr]">
        <div class="card p-5">
          <Skeleton class="h-7 w-48" />
          <Skeleton class="mt-6 h-9 w-40" />
          <Skeleton class="mt-6 h-2 w-full" />
          <Skeleton class="mt-6 h-16 w-full" />
        </div>
        <div class="card p-5">
          <Skeleton class="h-7 w-40" />
          <div class="mt-5 grid gap-3 sm:grid-cols-2">
            <Skeleton class="h-40 w-full" />
            <Skeleton class="h-40 w-full" />
          </div>
        </div>
      </div>
    </div>
  );
}
