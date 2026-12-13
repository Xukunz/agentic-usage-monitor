import {
  ArrowDownUp,
  Clock,
  Cpu,
  Gauge,
  DollarSign,
  Folder,
  FunnelX,
  Hash,
  ListTree,
  Moon,
  CircleQuestionMark,
  Search,
  SearchX,
  Sun,
  Timer,
  X,
  Zap,
} from "lucide-preact";
import { useEffect, useMemo, useRef, useState } from "preact/hooks";
import { BarChart } from "../components/charts";
import { DataMeta, NodeSelect, PageHeader } from "../components/common";
import { BrandIcon, BrandTile, OsIcon } from "../components/icons";
import { metric, TokenBreakdown, type Metric } from "../components/kpi";
import {
  CloseButton,
  CopyButton,
  Dim,
  Drawer,
  Empty,
  ErrorState,
  Money,
  Seg,
  Skeleton,
  Spinner,
  Tokens,
} from "../components/ui";
import {
  addDays,
  dayKey,
  fmtAgo,
  fmtClock,
  fmtCompact,
  fmtDateTime,
  fmtDuration,
  fmtFullDateTime,
  fmtInt,
  fmtMs,
  fmtPct,
  fmtRate,
  fmtUsd,
  shortId,
} from "../lib/format";
import { useApi } from "../lib/query";
import { hubDate, machineFilter, minuteNow, nodeNames, nodeOs, timezone } from "../lib/store";
import { addAgg, emptyAgg, hitRate, TOOL_META, TOOLS } from "../lib/tools";
import type { Agg, EventRow, SessionRow, Tool } from "../lib/types";

const enc = encodeURIComponent;

/* ───────────── 计价时段标识 ───────────── */

function TierMarks({ tiers, compact = false }: { tiers: string[]; compact?: boolean }) {
  const has = (t: string) => tiers.includes(t);
  if (!has("peak") && !has("off_peak") && !has("unknown"))
    return <span class="text-[12px] text-ink-4">{compact ? "—" : "标准价"}</span>;
  return (
    <span class="inline-flex items-center gap-1">
      {has("peak") && (
        <span class="inline-flex items-center gap-0.5 text-[12px]" style={{ color: "var(--peak)" }} title="含峰时计价轮次（2 倍价）">
          <Sun size={13} strokeWidth={2.1} />
          {!compact && "峰"}
        </span>
      )}
      {has("off_peak") && (
        <span class="inline-flex items-center gap-0.5 text-[12px]" style={{ color: "var(--offpeak)" }} title="含谷时计价轮次">
          <Moon size={13} strokeWidth={2.1} />
          {!compact && "谷"}
        </span>
      )}
      {has("unknown") && (
        <span class="inline-flex items-center text-warn" title="节假日日历缺失，暂未定价">
          <CircleQuestionMark size={13} />
        </span>
      )}
    </span>
  );
}

function TierIcon({ tier }: { tier: string }) {
  if (tier === "peak")
    return (
      <span class="inline-flex items-center gap-0.5" style={{ color: "var(--peak)" }} title="峰时（2 倍价）">
        <Sun size={12} strokeWidth={2.1} />峰
      </span>
    );
  if (tier === "off_peak")
    return (
      <span class="inline-flex items-center gap-0.5" style={{ color: "var(--offpeak)" }} title="谷时">
        <Moon size={12} strokeWidth={2.1} />谷
      </span>
    );
  if (tier === "unknown") return <span class="text-warn">日历缺失</span>;
  return <span class="text-ink-4">标准</span>;
}

function HitBar({ rate }: { rate: number }) {
  return (
    <span class="inline-flex items-center justify-end gap-2" title={`缓存命中率 ${fmtPct(rate)}`}>
      <span class="relative h-1.5 w-10 overflow-hidden rounded-full bg-surface-3">
        <span class="absolute inset-y-0 left-0 rounded-full bg-ink-3" style={{ width: `${Math.min(1, rate) * 100}%` }} />
      </span>
      <span class="w-10 text-right">{fmtPct(rate, rate >= 0.995 || rate === 0 ? 0 : 1)}</span>
    </span>
  );
}

/* ───────────── 列表数据 ───────────── */

interface Row extends SessionRow {
  key: string;
  ts: number;
  day: string;
  hay: string;
}

type Range = "today" | "7" | "30" | "all";
type Sort = "recent" | "cost" | "tokens" | "events";

const PAGE = 80;

/* ───────────── 抽屉：会话详情 ───────────── */

interface Round extends EventRow {
  n: number;
  tokens: number;
  /** 该轮 tok/s；没有耗时记录时为 null */
  rate: number | null;
  /** 是否满足模型均速的抗噪条件（与 hub.speed_sample 一致） */
  valid: boolean;
}

// 与 hub.SPEED_MIN_OUTPUT / SPEED_RANGE 保持一致
const SPEED_MIN_OUTPUT = 20;
const SPEED_RANGE: [number, number] = [0.5, 2000];

function roundRate(e: EventRow): { rate: number | null; valid: boolean } {
  const ms = e.duration_ms;
  if (ms == null || !(ms > 0)) return { rate: null, valid: false };
  const rate = e.output_tokens / (ms / 1000);
  if (!Number.isFinite(rate)) return { rate: null, valid: false };
  return { rate, valid: e.output_tokens >= SPEED_MIN_OUTPUT && rate >= SPEED_RANGE[0] && rate <= SPEED_RANGE[1] };
}

function RateCell({ r }: { r: Round }) {
  if (r.rate == null) return <span class="text-ink-4">—</span>;
  return (
    <span class={r.valid ? "" : "text-ink-4"} title={r.valid ? undefined : "输出过短或速率异常，不计入模型平均速率"}>
      {fmtRate(r.rate)}
    </span>
  );
}

function SessionDrawerBody({ row, onClose }: { row: Row; onClose: () => void }) {
  const tz = timezone.value;
  const meta = TOOL_META[row.tool];
  const key = `sessions?tool=${enc(row.tool)}&session_id=${enc(row.session_id)}&machine_id=${enc(row.machine_id)}`;
  const q = useApi<EventRow[]>(key, { staleMs: 60_000 });
  const [m, setM] = useState<Metric>(metric.peek());
  const [showAll, setShowAll] = useState(false);

  const data = useMemo(() => {
    const ev = Array.isArray(q.data) ? q.data : null;
    if (!ev) return null;
    const asc = [...ev].reverse();
    const rounds: Round[] = asc.map((e, i) => ({
      ...e,
      n: i + 1,
      tokens: e.input_tokens + e.output_tokens + e.cache_read_tokens + e.cache_write_tokens,
      ...roundRate(e),
    }));
    // 会话级速率：有效轮次的 Σ输出 ÷ Σ耗时
    const timed = rounds.filter((r) => r.valid);
    const speedOut = timed.reduce((a, r) => a + r.output_tokens, 0);
    const speedSec = timed.reduce((a, r) => a + (r.duration_ms ?? 0) / 1000, 0);
    const speed = speedSec > 0 ? { rate: speedOut / speedSec, samples: timed.length } : null;
    const withDuration = rounds.filter((r) => r.rate != null).length;
    const total = emptyAgg();
    const models = new Map<string, number>();
    const tiers = new Set<string>();
    let unpriced = 0;
    for (const r of rounds) {
      addAgg(total, {
        input_tokens: r.input_tokens,
        output_tokens: r.output_tokens,
        cache_read_tokens: r.cache_read_tokens,
        cache_write_tokens: r.cache_write_tokens,
        tokens: r.tokens,
        cost_usd: r.cost_usd ?? 0,
        events: 1,
      });
      if (r.cost_usd == null) unpriced++;
      models.set(r.model, (models.get(r.model) ?? 0) + 1);
      tiers.add(r.pricing_tier);
    }
    total.unpriced = unpriced;
    // 轮次过多时合并相邻轮次，保证柱宽可读（≤ 90 根）
    const size = Math.max(1, Math.ceil(rounds.length / 90));
    const buckets: { from: number; to: number; tokens: number; cost: number; items: Round[] }[] = [];
    for (let i = 0; i < rounds.length; i += size) {
      const items = rounds.slice(i, i + size);
      buckets.push({
        from: items[0].n,
        to: items[items.length - 1].n,
        tokens: items.reduce((a, r) => a + r.tokens, 0),
        cost: items.reduce((a, r) => a + (r.cost_usd ?? 0), 0),
        items,
      });
    }
    return { rounds, total, models, tiers: [...tiers], size, buckets, first: rounds[0], last: rounds[rounds.length - 1], speed, withDuration };
  }, [q.data]);

  const multi = data ? data.models.size > 1 : false;
  const shown = data ? (showAll ? [...data.rounds].reverse() : [...data.rounds].reverse().slice(0, 200)) : [];

  return (
    <>
      <div class="flex items-start gap-3 border-b border-line px-5 py-4">
        <BrandTile tool={row.tool} size={40} />
        <div class="min-w-0 flex-1">
          <div class="flex items-center gap-2 text-[12px] text-ink-3">
            <span>{meta.name}</span>
            <span class="text-ink-4">·</span>
            <span class="inline-flex items-center gap-1">
              <OsIcon os={nodeOs.value[row.machine_id]} size={11} />
              {nodeNames.value[row.machine_id] ?? row.machine_id}
            </span>
          </div>
          <h2 class="m-0 mt-0.5 truncate text-[17px] font-semibold tracking-tight" title={row.project_name}>
            {row.project_name || "未命名项目"}
          </h2>
        </div>
        <CloseButton onClick={onClose} />
      </div>
      <div class="flex-1 overflow-y-auto overscroll-contain px-5 pt-4 pb-6">
        <div class="flex items-center gap-2 rounded-lg border border-line bg-surface-2 py-1.5 pr-1.5 pl-3">
          <Hash size={13} class="flex-none text-ink-3" />
          <code class="min-w-0 flex-1 truncate font-mono text-[12px] text-ink-2" title={row.session_id}>
            {row.session_id}
          </code>
          <CopyButton text={row.session_id} label="复制 ID" what="会话 ID" />
        </div>

        {!data && q.error ? (
          <ErrorState error={q.error} onRetry={() => void q.reload()} />
        ) : !data ? (
          <div class="mt-5 space-y-3">
            <div class="grid grid-cols-2 gap-2 sm:grid-cols-4">
              {[0, 1, 2, 3].map(() => (
                <Skeleton class="h-[68px] w-full" />
              ))}
            </div>
            <Skeleton class="h-[200px] w-full" />
            <Skeleton class="h-[140px] w-full" />
          </div>
        ) : (
          <>
            <div class="mt-4 grid grid-cols-2 gap-2 sm:grid-cols-4">
              {[
                ["API 等价", <Money value={data.total.cost_usd} class="text-[18px] font-semibold" />, <DollarSign size={12} />],
                ["Token", <Tokens value={data.total.tokens} unit={false} class="text-[18px] font-semibold" />, <Cpu size={12} />],
                ["轮次", <span class="text-[18px] font-semibold">{fmtInt(data.total.events)}</span>, <ListTree size={12} />],
                ["缓存命中", <span class="text-[18px] font-semibold">{fmtPct(hitRate(data.total))}</span>, <Zap size={12} />],
              ].map(([k, v, icon]) => (
                <div class="rounded-lg border border-line bg-surface-2 px-3 py-2.5">
                  <div class="flex items-center gap-1 text-[11.5px] text-ink-3">
                    {icon}
                    {k}
                  </div>
                  <div class="mt-0.5 leading-tight">{v}</div>
                </div>
              ))}
            </div>
            {data.total.unpriced > 0 && (
              <div class="mt-2 text-[12px] text-warn">{data.total.unpriced} 轮待定价，未计入 API 等价费用。</div>
            )}

            <dl class="mt-4 grid grid-cols-[auto_minmax(0,1fr)] gap-x-4 gap-y-2 text-[12.5px]">
              <dt class="inline-flex items-center gap-1.5 text-ink-3">
                <Clock size={12} /> 时间
              </dt>
              <dd class="m-0">
                {fmtFullDateTime(data.first.timestamp, tz)} → {fmtClock(data.last.timestamp, tz)}
                {dayKey(data.first.timestamp, tz) !== dayKey(data.last.timestamp, tz) && (
                  <span class="text-ink-3">（{fmtDateTime(data.last.timestamp, tz, false).slice(0, 5)}）</span>
                )}
              </dd>
              <dt class="inline-flex items-center gap-1.5 text-ink-3">
                <Timer size={12} /> 持续
              </dt>
              <dd class="m-0">{fmtDuration((Date.parse(data.last.timestamp) - Date.parse(data.first.timestamp)) / 1000)}</dd>
              <dt class="inline-flex items-center gap-1.5 text-ink-3">
                <Cpu size={12} /> 模型
              </dt>
              <dd class="m-0 flex flex-wrap gap-1">
                {[...data.models.entries()]
                  .sort((a, b) => b[1] - a[1])
                  .map(([name, n]) => (
                    <span class="chip chip-mono">
                      {name}
                      {multi && <span class="text-ink-3">×{n}</span>}
                    </span>
                  ))}
              </dd>
              <dt class="inline-flex items-center gap-1.5 text-ink-3">
                <Gauge size={12} /> 速率
              </dt>
              <dd class="m-0">
                {data.speed ? (
                  <>
                    <b class="font-semibold tabular-nums">{fmtRate(data.speed.rate)}</b> tok/s
                    <span class="ml-1.5 text-ink-3">
                      {fmtInt(data.speed.samples)} 轮有效样本{data.withDuration < data.rounds.length ? ` · ${fmtInt(data.rounds.length - data.withDuration)} 轮无耗时记录` : ""}
                    </span>
                  </>
                ) : (
                  <span class="text-ink-3">{data.withDuration ? "有耗时记录，但没有满足统计条件的轮次（输出 ≥ 20 Token）" : "这个会话没有耗时记录"}</span>
                )}
              </dd>
              <dt class="inline-flex items-center gap-1.5 text-ink-3">
                <Folder size={12} /> 项目
              </dt>
              <dd class="m-0 truncate">{row.project_name || "—"}</dd>
              <dt class="inline-flex items-center gap-1.5 text-ink-3">
                <Sun size={12} /> 计价
              </dt>
              <dd class="m-0">
                <TierMarks tiers={data.tiers} />
              </dd>
            </dl>
            {multi && (
              <div class="mt-3 rounded-lg border border-line bg-surface-2 px-3 py-2 text-[12px] text-ink-3">
                该会话使用了 {data.models.size} 个模型；会话列表按模型分行，这里汇总了全部模型的轮次。
              </div>
            )}

            <div class="mt-5">
              <div class="mb-2 text-[12.5px] font-medium text-ink-2">Token 构成</div>
              <TokenBreakdown agg={data.total as Agg} color={TOOL_META[row.tool].color} />
            </div>

            <div class="mt-6">
              <div class="mb-2 flex flex-wrap items-center justify-between gap-2">
                <div class="text-[12.5px] font-medium text-ink-2">
                  逐轮{m === "cost" ? "费用" : " Token"}
                  {data.size > 1 && <span class="ml-1.5 font-normal text-ink-3">每 {data.size} 轮合并为一柱</span>}
                </div>
                <Seg<Metric>
                  label="度量"
                  value={m}
                  onChange={setM}
                  options={[
                    { value: "tokens", label: "Token" },
                    { value: "cost", label: "美金" },
                  ]}
                />
              </div>
              <BarChart
                height={196}
                points={data.buckets.map((b) => ({
                  key: String(b.from),
                  label: String(b.to),
                  values: [m === "cost" ? b.cost : b.tokens],
                }))}
                series={[{ key: row.tool, name: meta.name, color: meta.color }]}
                axisFormat={m === "cost" ? (v) => (v === 0 ? "$0" : "$" + (v < 1 ? v.toFixed(2) : v.toFixed(1))) : fmtCompact}
                ariaLabel={`逐轮${m === "cost" ? "费用" : "Token"}，共 ${data.rounds.length} 轮`}
                tooltip={(i) => {
                  const b = data.buckets[i];
                  const r = b.items[b.items.length - 1];
                  const sum = b.items.reduce(
                    (a, x) => {
                      a[0] += x.input_tokens;
                      a[1] += x.output_tokens;
                      a[2] += x.cache_read_tokens;
                      a[3] += x.cache_write_tokens;
                      return a;
                    },
                    [0, 0, 0, 0],
                  );
                  return (
                    <div>
                      <div class="text-[12px] text-ink-3">
                        {b.from === b.to ? `第 ${b.from} 轮` : `第 ${b.from}–${b.to} 轮`} · {fmtDateTime(r.timestamp, tz)}
                      </div>
                      <div class="mt-0.5 text-[19px] font-semibold tracking-tight">
                        {m === "cost" ? fmtUsd(b.cost) : fmtInt(b.tokens)}
                      </div>
                      <div class="text-[12px] text-ink-3">
                        {m === "cost" ? `${fmtCompact(b.tokens)} Token` : fmtUsd(b.cost)}
                        {b.items.length === 1 && (
                          <>
                            {" · "}
                            <TierIcon tier={r.pricing_tier} />
                          </>
                        )}
                      </div>
                      {multi && b.items.length === 1 && <div class="mt-1 font-mono text-[11.5px] text-ink-2">{r.model}</div>}
                      {b.items.length === 1 && r.rate != null && (
                        <div class="mt-1 inline-flex items-center gap-1 text-[11.5px] text-ink-2">
                          <Gauge size={11} />
                          {fmtMs(r.duration_ms)} · {fmtRate(r.rate)} tok/s
                        </div>
                      )}
                      <div class="mt-2 grid grid-cols-2 gap-x-3 gap-y-1 border-t border-line pt-2 text-[11.5px]">
                        {(["输入", "输出", "缓存读", "缓存写"] as const).map((n, j) => (
                          <div class="flex justify-between gap-2">
                            <span class="text-ink-3">{n}</span>
                            <b class="font-semibold">{fmtCompact(sum[j])}</b>
                          </div>
                        ))}
                      </div>
                    </div>
                  );
                }}
              />
            </div>

            <div class="mt-6">
              <div class="mb-2 flex items-center justify-between gap-2">
                <span class="text-[12.5px] font-medium text-ink-2">逐轮明细</span>
                <span class="text-[11.5px] text-ink-3">最新在前 · 共 {fmtInt(data.rounds.length)} 轮</span>
              </div>
              <div class="max-h-[420px] overflow-auto rounded-lg border border-line">
                <table class="tbl tbl-tight">
                  <thead>
                    <tr>
                      <th class="l">#</th>
                      <th class="l">时间</th>
                      {multi && <th class="l">模型</th>}
                      <th>输入</th>
                      <th>输出</th>
                      <th>缓存读</th>
                      <th>缓存写</th>
                      <th title="请求发出 → 响应完成">耗时</th>
                      <th title="输出 Token ÷ 耗时">tok/s</th>
                      <th class="l">计价</th>
                      <th>美金</th>
                    </tr>
                  </thead>
                  <tbody>
                    {shown.map((r) => (
                      <tr>
                        <td class="l text-ink-3">{r.n}</td>
                        <td class="l whitespace-nowrap" title={fmtFullDateTime(r.timestamp, tz)}>
                          {fmtDateTime(r.timestamp, tz)}
                        </td>
                        {multi && <td class="l font-mono text-[11.5px]">{r.model}</td>}
                        <td>{fmtCompact(r.input_tokens)}</td>
                        <td>{fmtCompact(r.output_tokens)}</td>
                        <td>{fmtCompact(r.cache_read_tokens)}</td>
                        <td>{fmtCompact(r.cache_write_tokens)}</td>
                        <td class="whitespace-nowrap text-ink-2">{fmtMs(r.duration_ms)}</td>
                        <td>
                          <RateCell r={r} />
                        </td>
                        <td class="l text-[12px]">
                          <TierIcon tier={r.pricing_tier} />
                        </td>
                        <td class="font-semibold">{r.cost_usd == null ? <span class="font-medium text-warn">待定价</span> : fmtUsd(r.cost_usd)}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
              {!showAll && data.rounds.length > 200 && (
                <button type="button" class="btn btn-sm mt-2 w-full" onClick={() => setShowAll(true)}>
                  显示全部 {fmtInt(data.rounds.length)} 轮
                </button>
              )}
            </div>
          </>
        )}
      </div>
    </>
  );
}

/* ───────────── 页面 ───────────── */

export function Sessions() {
  const q = useApi<SessionRow[]>("sessions", { refreshMs: 120_000 });
  const tz = timezone.value;
  const today = hubDate.value;
  const at = minuteNow.value;
  const names = nodeNames.value;
  const os = nodeOs.value;

  const [search, setSearch] = useState("");
  const [tool, setTool] = useState<Tool | "">("");
  const [machine, setMachine] = useState(machineFilter.peek());
  const [model, setModel] = useState("");
  const [range, setRange] = useState<Range>("all");
  const [sort, setSort] = useState<Sort>("recent");
  const [limit, setLimit] = useState(PAGE);
  const [sel, setSel] = useState<Row | null>(null);
  const [open, setOpen] = useState(false);
  const sentinel = useRef<HTMLDivElement>(null);

  const rows = useMemo<Row[]>(() => {
    if (!Array.isArray(q.data)) return [];
    return q.data.map((r) => ({
      ...r,
      key: `${r.tool}\u0000${r.session_id}\u0000${r.machine_id}\u0000${r.model}`,
      ts: Date.parse(r.timestamp),
      day: dayKey(r.timestamp, tz),
      hay: `${r.project_name} ${r.session_id} ${r.model}`.toLowerCase(),
    }));
  }, [q.data, tz]);

  const since = range === "today" ? today : range === "7" ? addDays(today, -6) : range === "30" ? addDays(today, -29) : "";
  const needle = search.trim().toLowerCase();
  const base = useMemo(
    () =>
      rows.filter(
        (r) =>
          (!machine || r.machine_id === machine) &&
          (!since || r.day >= since) &&
          (!needle || r.hay.includes(needle)),
      ),
    [rows, machine, since, needle],
  );
  const toolCounts = useMemo(() => {
    const c: Record<string, number> = {};
    for (const r of base) if (!model || r.model === model) c[r.tool] = (c[r.tool] ?? 0) + 1;
    return c;
  }, [base, model]);
  const modelOptions = useMemo(() => {
    const c = new Map<string, number>();
    for (const r of base) if (!tool || r.tool === tool) c.set(r.model, (c.get(r.model) ?? 0) + 1);
    return [...c.entries()].sort((a, b) => b[1] - a[1]);
  }, [base, tool]);
  const filtered = useMemo(() => {
    const out = base.filter((r) => (!tool || r.tool === tool) && (!model || r.model === model));
    const by: Record<Sort, (a: Row, b: Row) => number> = {
      recent: (a, b) => b.ts - a.ts,
      cost: (a, b) => (b.cost_usd || 0) - (a.cost_usd || 0) || b.ts - a.ts,
      tokens: (a, b) => b.tokens - a.tokens || b.ts - a.ts,
      events: (a, b) => b.events - a.events || b.ts - a.ts,
    };
    return out.sort(by[sort]);
  }, [base, tool, model, sort]);
  const totals = useMemo(() => {
    const t = emptyAgg();
    for (const r of filtered) addAgg(t, r);
    return t;
  }, [filtered]);

  // 筛选变化时回到第一页
  useEffect(() => setLimit(PAGE), [tool, machine, model, range, sort, needle]);
  // 无限滚动
  useEffect(() => {
    const el = sentinel.current;
    if (!el) return;
    const io = new IntersectionObserver((es) => {
      if (es.some((e) => e.isIntersecting)) setLimit((l) => l + PAGE);
    }, { rootMargin: "600px" });
    io.observe(el);
    return () => io.disconnect();
  }, [filtered.length > limit]);

  const active = !!(search || tool || machine || model || range !== "all");
  const reset = () => {
    setSearch("");
    setTool("");
    setMachine("");
    setModel("");
    setRange("all");
  };
  const openRow = (r: Row) => {
    setSel(r);
    setOpen(true);
  };
  const visible = filtered.slice(0, limit);

  return (
    <>
      <PageHeader
        title="会话明细"
        eyebrow={
          <>
            <ListTree size={13} /> 按会话 · 模型聚合
          </>
        }
        meta={<DataMeta fetchedAt={q.fetchedAt} fetching={q.fetching} onRefresh={() => void q.reload()} />}
      />

      <div class="card p-3 sm:p-4">
        <div class="flex flex-wrap items-center gap-2">
          <label class="relative min-w-[220px] flex-1">
            <Search size={14} class="pointer-events-none absolute top-1/2 left-3 -translate-y-1/2 text-ink-3" />
            <input
              type="search"
              class="field w-full !pl-9"
              placeholder="搜索项目、会话 ID 或模型"
              value={search}
              onInput={(e) => setSearch((e.target as HTMLInputElement).value)}
              aria-label="搜索会话"
            />
            {search && (
              <button
                type="button"
                class="absolute top-1/2 right-2 grid h-6 w-6 -translate-y-1/2 place-items-center rounded-md text-ink-3 hover:bg-surface-3 hover:text-ink"
                aria-label="清除搜索"
                onClick={() => setSearch("")}
              >
                <X size={13} />
              </button>
            )}
          </label>
          <NodeSelect value={machine} onChange={setMachine} />
          <label class="relative inline-flex items-center">
            <Cpu size={13} class="pointer-events-none absolute left-2.5 text-ink-3" />
            <select class="field max-w-[230px] !pl-8" aria-label="按模型筛选" value={model} onChange={(e) => setModel((e.target as HTMLSelectElement).value)}>
              <option value="">全部模型</option>
              {model && !modelOptions.some(([n]) => n === model) && <option value={model}>{model}</option>}
              {modelOptions.map(([n, c]) => (
                <option value={n}>
                  {n}（{c}）
                </option>
              ))}
            </select>
          </label>
          <label class="relative inline-flex items-center">
            <ArrowDownUp size={13} class="pointer-events-none absolute left-2.5 text-ink-3" />
            <select class="field !pl-8" aria-label="排序" value={sort} onChange={(e) => setSort((e.target as HTMLSelectElement).value as Sort)}>
              <option value="recent">最近活跃</option>
              <option value="cost">费用最高</option>
              <option value="tokens">Token 最多</option>
              <option value="events">轮次最多</option>
            </select>
          </label>
        </div>
        <div class="mt-3 flex flex-wrap items-center justify-between gap-2">
          <div class="no-scrollbar -mx-1 flex max-w-full items-center gap-1.5 overflow-x-auto px-1">
            <button type="button" class={`chip h-8 cursor-pointer px-3 ${tool === "" ? "!border-transparent !bg-inverse !text-inverse-ink" : "hover:text-ink"}`} onClick={() => setTool("")}>
              全部工具
              <span class="opacity-60">{Object.values(toolCounts).reduce((a, b) => a + b, 0)}</span>
            </button>
            {TOOLS.map((t) => (
              <button
                type="button"
                aria-pressed={tool === t}
                class={`chip h-8 cursor-pointer gap-1.5 px-3 ${tool === t ? "!text-ink" : "hover:text-ink"}`}
                style={tool === t ? { borderColor: TOOL_META[t].color, background: `color-mix(in oklab, ${TOOL_META[t].color} 10%, var(--surface))` } : undefined}
                onClick={() => setTool(tool === t ? "" : t)}
              >
                <BrandIcon tool={t} size={13} />
                {TOOL_META[t].short}
                <span class="opacity-60">{toolCounts[t] ?? 0}</span>
              </button>
            ))}
          </div>
          <div class="flex items-center gap-2">
            <Seg<Range>
              label="时间范围"
              value={range}
              onChange={setRange}
              options={[
                { value: "today", label: "今天" },
                { value: "7", label: "7 天" },
                { value: "30", label: "30 天" },
                { value: "all", label: "全部" },
              ]}
            />
            {active && (
              <button type="button" class="btn btn-sm btn-ghost" onClick={reset} title="清除全部筛选">
                <FunnelX size={13} /> 清除
              </button>
            )}
          </div>
        </div>
      </div>

      <div class="mt-3 mb-2 flex flex-wrap items-center gap-x-3 gap-y-1 px-1 text-[12.5px] text-ink-3">
        {q.data ? (
          <>
            <span>
              <b class="font-semibold text-ink">{fmtInt(filtered.length)}</b> 个会话
            </span>
            <span class="text-ink-4">·</span>
            <span>{fmtInt(totals.events)} 轮</span>
            <span class="text-ink-4">·</span>
            <span>{fmtCompact(totals.tokens)} Token</span>
            <span class="text-ink-4">·</span>
            <span>
              API 等价 <b class="font-semibold text-ink">{fmtUsd(totals.cost_usd)}</b>
            </span>
            {totals.unpriced > 0 && <span class="text-warn">{fmtInt(totals.unpriced)} 轮待定价</span>}
          </>
        ) : (
          <Skeleton class="h-4 w-72" />
        )}
      </div>

      {!q.data && q.error ? (
        <div class="card">
          <ErrorState error={q.error} onRetry={() => void q.reload()} />
        </div>
      ) : !q.data ? (
        <div class="card overflow-hidden">
          {Array.from({ length: 8 }, () => (
            <div class="flex items-center gap-3 border-b border-line px-4 py-3.5 last:border-b-0">
              <Skeleton class="h-8 w-8 rounded-lg" />
              <div class="flex-1 space-y-2">
                <Skeleton class="h-3.5 w-1/3" />
                <Skeleton class="h-3 w-1/4" />
              </div>
              <Skeleton class="h-4 w-20" />
            </div>
          ))}
        </div>
      ) : filtered.length === 0 ? (
        <div class="card">
          <Empty
            icon={<SearchX size={20} strokeWidth={1.7} />}
            title={rows.length ? "没有符合条件的会话" : "暂无会话记录"}
            desc={rows.length ? "试试放宽时间范围或清除筛选条件。" : "采集端上报用量后会在这里按会话聚合显示。"}
            action={
              active && (
                <button class="btn btn-sm" onClick={reset}>
                  <FunnelX size={13} /> 清除筛选
                </button>
              )
            }
          />
        </div>
      ) : (
        <Dim on={q.stale}>
          {/* 桌面：表格 */}
          <div class="card hidden overflow-hidden md:block">
            <table class="tbl">
              <thead>
                <tr>
                  <th class="l">会话</th>
                  <th class="l">节点</th>
                  <th class="l">模型</th>
                  <th class="l">最近活跃</th>
                  <th>轮次</th>
                  <th>Token</th>
                  <th>缓存命中</th>
                  <th class="l">计价</th>
                  <th>API 等价</th>
                </tr>
              </thead>
              <tbody>
                {visible.map((r) => (
                  <tr
                    class={`row-link ${open && sel?.key === r.key ? "row-active" : ""}`}
                    tabIndex={0}
                    onClick={() => openRow(r)}
                    onKeyDown={(e) => {
                      if (e.key === "Enter" || e.key === " ") {
                        e.preventDefault();
                        openRow(r);
                      }
                    }}
                    aria-label={`查看会话 ${r.project_name} 详情`}
                  >
                    <td class="l max-w-[280px]">
                      <div class="flex items-center gap-2.5">
                        <BrandIcon tool={r.tool} size={16} />
                        <div class="min-w-0">
                          <div class="truncate font-medium" title={r.project_name}>
                            {r.project_name || "未命名项目"}
                          </div>
                          <div class="truncate font-mono text-[11px] text-ink-3" title={r.session_id}>
                            {shortId(r.session_id)}
                          </div>
                        </div>
                      </div>
                    </td>
                    <td class="l">
                      <span class="inline-flex items-center gap-1.5 whitespace-nowrap text-ink-2">
                        <OsIcon os={os[r.machine_id]} size={12} />
                        {names[r.machine_id] ?? r.machine_id}
                      </span>
                    </td>
                    <td class="l">
                      <span class="chip chip-mono max-w-[200px] truncate" title={r.model}>
                        {r.model}
                      </span>
                    </td>
                    <td class="l whitespace-nowrap">
                      <div>{fmtAgo((at - r.ts) / 1000)}</div>
                      <div class="text-[11px] text-ink-3">{fmtDateTime(r.timestamp, tz, false)}</div>
                    </td>
                    <td>{fmtInt(r.events)}</td>
                    <td>
                      <Tokens value={r.tokens} unit={false} />
                    </td>
                    <td>
                      <HitBar rate={r.hit_rate} />
                    </td>
                    <td class="l">
                      <TierMarks tiers={r.tiers} compact />
                    </td>
                    <td class="font-semibold">
                      {r.unpriced > 0 && r.cost_usd === 0 ? <span class="font-medium text-warn">待定价</span> : fmtUsd(r.cost_usd)}
                      {r.unpriced > 0 && r.cost_usd > 0 && <div class="text-[11px] font-normal text-warn">{r.unpriced} 轮待定价</div>}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>

          {/* 移动端：卡片 */}
          <div class="grid gap-2 md:hidden">
            {visible.map((r) => (
              <button type="button" class="card w-full p-3.5 text-left active:scale-[0.995]" onClick={() => openRow(r)}>
                <div class="flex items-start gap-3">
                  <BrandTile tool={r.tool} size={32} />
                  <div class="min-w-0 flex-1">
                    <div class="flex items-center justify-between gap-2">
                      <span class="truncate text-[13.5px] font-semibold">{r.project_name || "未命名项目"}</span>
                      <span class="flex-none text-[14px] font-semibold">{fmtUsd(r.cost_usd)}</span>
                    </div>
                    <div class="mt-0.5 flex items-center justify-between gap-2 text-[11.5px] text-ink-3">
                      <span class="inline-flex min-w-0 items-center gap-1 truncate">
                        <OsIcon os={os[r.machine_id]} size={11} />
                        {names[r.machine_id] ?? r.machine_id} · {fmtAgo((at - r.ts) / 1000)}
                      </span>
                      <TierMarks tiers={r.tiers} compact />
                    </div>
                  </div>
                </div>
                <div class="mt-2.5 flex items-center justify-between gap-2">
                  <span class="chip chip-mono max-w-[55%] truncate">{r.model}</span>
                  <span class="flex items-center gap-2.5 text-[12px] text-ink-3">
                    <span>{fmtInt(r.events)} 轮</span>
                    <span>{fmtCompact(r.tokens)}</span>
                    <span class="inline-flex items-center gap-0.5">
                      <Zap size={11} />
                      {fmtPct(r.hit_rate, 0)}
                    </span>
                  </span>
                </div>
              </button>
            ))}
          </div>

          {filtered.length > limit ? (
            <div ref={sentinel} class="mt-3 flex justify-center">
              <button type="button" class="btn btn-sm" onClick={() => setLimit((l) => l + PAGE)}>
                <Spinner size={12} /> 加载更多（剩余 {fmtInt(filtered.length - limit)}）
              </button>
            </div>
          ) : (
            filtered.length > PAGE && <div class="mt-4 text-center text-[12px] text-ink-4">已显示全部 {fmtInt(filtered.length)} 个会话</div>
          )}
        </Dim>
      )}

      <Drawer open={open} onClose={() => setOpen(false)} label="会话详情" width={640}>
        {sel && <SessionDrawerBody key={sel.key} row={sel} onClose={() => setOpen(false)} />}
      </Drawer>
    </>
  );
}
