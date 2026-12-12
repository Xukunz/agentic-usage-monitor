import type { ComponentChildren } from "preact";
import { useEffect, useMemo, useRef, useState } from "preact/hooks";

/* ───────────── 工具函数 ───────────── */

function niceStep(raw: number): number {
  const p = 10 ** Math.floor(Math.log10(raw));
  const f = raw / p;
  const n = f <= 1 ? 1 : f <= 2 ? 2 : f <= 2.5 ? 2.5 : f <= 5 ? 5 : 10;
  return n * p;
}

export function niceTicks(max: number, count = 4): number[] {
  if (!(max > 0)) return [0, 1];
  const step = niceStep(max / count);
  const top = Math.ceil(max / step - 1e-9) * step;
  const out: number[] = [];
  for (let v = 0; v <= top + step * 1e-6; v += step) out.push(Number(v.toPrecision(12)));
  return out;
}

function useWidth<T extends HTMLElement>() {
  const ref = useRef<T>(null);
  const [w, setW] = useState(0);
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    setW(el.clientWidth);
    const ro = new ResizeObserver(() => setW(el.clientWidth));
    ro.observe(el);
    return () => ro.disconnect();
  }, []);
  return [ref, w] as const;
}

/** 圆角柱顶（数据端 4px 圆角，基线端直角） */
function topRounded(x: number, y: number, w: number, h: number, r: number) {
  const rr = Math.max(0, Math.min(r, w / 2, h));
  return `M${x},${y + h}V${y + rr}Q${x},${y} ${x + rr},${y}H${x + w - rr}Q${x + w},${y} ${x + w},${y + rr}V${y + h}Z`;
}

/* ───────────── 柱状 / 堆叠柱状图 ───────────── */

export interface BarSeries {
  key: string;
  name: string;
  color: string;
}

export interface BarPoint {
  key: string;
  /** 横轴短标签 */
  label: string;
  values: number[];
}

/** 单根柱的数据可信度：approx 为近似推算（浅色斜纹），anomaly 为异常 / 已剔除（虚线框、半透明、警示角标） */
export type BarVariant = "approx" | "anomaly" | undefined;

let patternSeq = 0;

export function BarChart({
  points,
  series,
  axisFormat,
  tooltip,
  height = 248,
  highlightKey,
  ariaLabel,
  emptyText = "该时段暂无用量",
  variant,
  reference,
}: {
  points: BarPoint[];
  series: BarSeries[];
  axisFormat: (v: number) => string;
  tooltip: (index: number) => ComponentChildren;
  height?: number;
  highlightKey?: string;
  ariaLabel: string;
  emptyText?: string;
  /** 每根柱的可信度样式 */
  variant?: (index: number) => BarVariant;
  /** 水平虚线参考线（如历史基准） */
  reference?: { value: number; label: string } | null;
}) {
  const [wrap, w] = useWidth<HTMLDivElement>();
  const [hover, setHover] = useState<number | null>(null);
  const tipRef = useRef<HTMLDivElement>(null);
  const [tipH, setTipH] = useState(0);
  const hatchId = useMemo(() => `bar-hatch-${++patternSeq}`, []);

  const totals = points.map((p) => p.values.reduce((a, b) => a + b, 0));
  const refValue = reference && reference.value > 0 ? reference.value : 0;
  const max = Math.max(0, ...totals, refValue * 1.08);
  const ticks = niceTicks(max, 4);
  const top = ticks[ticks.length - 1] || 1;
  const padL = Math.max(...ticks.map((t) => axisFormat(t).length)) * 6.4 + 12;
  const padR = 6;
  const padT = 10;
  const padB = 28;
  const plotW = Math.max(10, w - padL - padR);
  const plotH = height - padT - padB;
  const band = plotW / Math.max(1, points.length);
  const barW = Math.min(24, Math.max(3, band * 0.6));
  const y = (v: number) => padT + plotH - (v / top) * plotH;
  const maxLabels = Math.max(2, Math.floor(plotW / 44));
  const every = Math.max(1, Math.ceil(points.length / maxLabels));

  // 触屏：点击图表外清除悬停
  useEffect(() => {
    if (hover === null) return;
    const down = (e: PointerEvent) => {
      if (!wrap.current?.contains(e.target as Node)) setHover(null);
    };
    document.addEventListener("pointerdown", down);
    return () => document.removeEventListener("pointerdown", down);
  }, [hover, wrap]);

  useEffect(() => {
    if (tipRef.current) setTipH(tipRef.current.offsetHeight);
  }, [hover]);

  const cols = useMemo(
    () =>
      points.map((p, i) => {
        const cx = padL + band * (i + 0.5);
        const x = cx - barW / 2;
        let acc = 0;
        const segs: { y: number; h: number; color: string }[] = [];
        p.values.forEach((v, j) => {
          if (!(v > 0)) return;
          const y0 = y(acc);
          acc += v;
          const y1 = y(acc);
          segs.push({ y: y1, h: y0 - y1, color: series[j]?.color ?? "var(--ink-4)" });
        });
        // 段间 2px 表面间隙：除最底一段外，每段底边上移 2px
        const visible = segs.filter((s) => s.h >= 0.6);
        const shaped = visible.map((s, k) => (k === 0 ? s : { ...s, h: Math.max(1, s.h - 2) }));
        return { cx, x, segs: shaped, kind: variant?.(i) };
      }),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [points, series, w, top, height, variant],
  );

  const tipW = Math.min(250, Math.max(180, w - 24));
  let tipLeft = 0;
  if (hover !== null) {
    const cx = cols[hover]?.cx ?? 0;
    tipLeft = cx + 16 + tipW > w ? cx - 16 - tipW : cx + 16;
    tipLeft = Math.max(4, Math.min(tipLeft, w - tipW - 4));
  }
  const tipTop = Math.max(0, Math.min(padT, height - tipH - 4));

  const onKey = (e: KeyboardEvent) => {
    if (!points.length) return;
    if (e.key === "ArrowRight") setHover((h) => Math.min(points.length - 1, (h ?? -1) + 1));
    else if (e.key === "ArrowLeft") setHover((h) => Math.max(0, (h ?? points.length) - 1));
    else if (e.key === "Escape") setHover(null);
    else return;
    e.preventDefault();
  };

  return (
    <div
      ref={wrap}
      class="relative w-full select-none outline-none"
      style={{ height }}
      tabIndex={0}
      role="img"
      aria-label={ariaLabel}
      onKeyDown={onKey}
      onFocus={() => setHover((h) => h ?? points.length - 1)}
      onBlur={() => setHover(null)}
      onPointerLeave={(e) => {
        if (e.pointerType === "mouse") setHover(null);
      }}
    >
      {w > 0 && (
        <svg class={`chart-svg block ${hover !== null ? "chart-dim" : ""}`} width={w} height={height}>
          {variant && (
            <defs>
              <pattern id={hatchId} width="5" height="5" patternUnits="userSpaceOnUse" patternTransform="rotate(45)">
                <line x1="0" y1="0" x2="0" y2="5" stroke="var(--surface)" stroke-width="1.6" stroke-opacity="0.55" />
              </pattern>
            </defs>
          )}
          {ticks.map((t) => (
            <g>
              <line
                x1={padL}
                x2={w - padR}
                y1={Math.round(y(t)) + 0.5}
                y2={Math.round(y(t)) + 0.5}
                stroke={t === 0 ? "var(--axis)" : "var(--grid)"}
                stroke-width="1"
              />
              <text x={padL - 10} y={y(t) + 3.5} text-anchor="end">
                {axisFormat(t)}
              </text>
            </g>
          ))}
          {hover !== null && cols[hover] && (
            <rect
              x={cols[hover].cx - Math.min(band * 0.46, 26)}
              width={Math.min(band * 0.92, 52)}
              y={padT - 4}
              height={plotH + 4}
              rx="6"
              fill="var(--hover-band)"
            />
          )}
          {cols.map((c, i) => (
            <g
              class="chart-col bar-grow"
              data-active={hover === i ? "" : undefined}
              style={{ animationDelay: `${Math.min(i * 14, 360)}ms` }}
            >
              {c.segs.map((s, k) => {
                const d =
                  k === c.segs.length - 1
                    ? topRounded(c.x, s.y, barW, s.h, 4)
                    : `M${c.x},${s.y}h${barW}v${s.h}h${-barW}Z`;
                if (c.kind === "anomaly")
                  return (
                    <path
                      d={d}
                      fill={s.color}
                      fill-opacity="0.18"
                      stroke={s.color}
                      stroke-opacity="0.85"
                      stroke-width="1.2"
                      stroke-dasharray="3 2.5"
                    />
                  );
                if (c.kind === "approx")
                  return (
                    <g>
                      <path d={d} fill={s.color} fill-opacity="0.6" />
                      <path d={d} fill={`url(#${hatchId})`} />
                    </g>
                  );
                return <path d={d} fill={s.color} />;
              })}
              {c.kind === "anomaly" && c.segs.length > 0 && (
                <g aria-hidden="true">
                  <path
                    d={`M${c.cx - 5},${c.segs[c.segs.length - 1].y - 3}l5,-8.5l5,8.5Z`}
                    fill="var(--warn-fill)"
                    stroke="var(--surface)"
                    stroke-width="1"
                    stroke-linejoin="round"
                  />
                  <text
                    x={c.cx}
                    y={c.segs[c.segs.length - 1].y - 4.2}
                    text-anchor="middle"
                    style={{ fontSize: "7px", fontWeight: 700, fill: "#fff" }}
                  >
                    !
                  </text>
                </g>
              )}
            </g>
          ))}
          {refValue > 0 && (
            <g class="pointer-events-none">
              <line
                x1={padL}
                x2={w - padR}
                y1={Math.round(y(refValue)) + 0.5}
                y2={Math.round(y(refValue)) + 0.5}
                stroke="var(--ink-2)"
                stroke-opacity="0.75"
                stroke-width="1.2"
                stroke-dasharray="5 4"
              />
              <text
                x={w - padR - 2}
                y={y(refValue) - 4}
                text-anchor="end"
                style={{ fill: "var(--ink-2)", fontWeight: 600, paintOrder: "stroke", stroke: "var(--surface)", strokeWidth: 3 }}
              >
                {reference?.label}
              </text>
            </g>
          )}
          {points.map((p, i) =>
            // 从最新一期往回等距取标签，保证「今天 / 本周 / 本月」总是可见
            (points.length - 1 - i) % every === 0 ? (
              <text
                x={Math.min(cols[i]?.cx ?? 0, w - padR - p.label.length * 3.4)}
                y={height - 9}
                text-anchor="middle"
                style={
                  p.key === highlightKey || hover === i
                    ? { fill: "var(--ink)", fontWeight: 600 }
                    : undefined
                }
              >
                {p.label}
              </text>
            ) : null,
          )}
          {cols.map((c, i) => (
            <rect
              x={c.cx - band / 2}
              width={band}
              y={0}
              height={height}
              fill="transparent"
              onPointerEnter={() => setHover(i)}
              onPointerMove={() => hover !== i && setHover(i)}
              onPointerDown={() => setHover(i)}
            />
          ))}
        </svg>
      )}
      {w > 0 && max === 0 && (
        <div class="pointer-events-none absolute inset-0 grid place-items-center pb-6 text-[12.5px] text-ink-3">
          {emptyText}
        </div>
      )}
      {hover !== null && points[hover] && (
        <div ref={tipRef} class="chart-tip" style={{ left: tipLeft, top: tipTop, width: tipW }}>
          {tooltip(hover)}
        </div>
      )}
    </div>
  );
}

/**
 * 撑满父级剩余高度的柱状图：父级为 flex 列且被网格行拉伸时，图表随之变高，
 * 卡片底部不再留白；高度不足时退回 min。
 */
export function FillBarChart({ min = 272, ...props }: Omit<Parameters<typeof BarChart>[0], "height"> & { min?: number }) {
  const ref = useRef<HTMLDivElement>(null);
  const [h, setH] = useState(min);
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    const update = () => setH(Math.max(min, Math.floor(el.clientHeight)));
    update();
    const ro = new ResizeObserver(update);
    ro.observe(el);
    return () => ro.disconnect();
  }, [min]);
  return (
    <div ref={ref} class="relative flex-1" style={{ minHeight: min }}>
      <div class="absolute inset-x-0 top-0">
        <BarChart {...props} height={h} />
      </div>
    </div>
  );
}

/* ───────────── 迷你图 ───────────── */

export function Sparkbars({
  values,
  highlight,
  color = "var(--ink)",
  height = 34,
  label,
}: {
  values: number[];
  highlight?: number;
  color?: string;
  height?: number;
  label: string;
}) {
  const [ref, w] = useWidth<HTMLDivElement>();
  const max = Math.max(0, ...values) || 1;
  const n = values.length;
  const gap = 2;
  const bw = n ? Math.max(2, (w - gap * (n - 1)) / n) : 0;
  return (
    <div ref={ref} class="w-full" style={{ height }} role="img" aria-label={label}>
      {w > 0 && (
        <svg width={w} height={height} class="block">
          {values.map((v, i) => {
            const h = Math.max(v > 0 ? 2 : 1, (v / max) * (height - 2));
            const hi = i === (highlight ?? n - 1);
            return (
              <path
                d={topRounded(i * (bw + gap), height - h, bw, h, 1.5)}
                fill={hi ? color : "var(--ink-4)"}
                opacity={hi ? 1 : v > 0 ? 0.55 : 0.3}
              >
                <title>{label}</title>
              </path>
            );
          })}
        </svg>
      )}
    </div>
  );
}

export function SparkArea({
  values,
  color = "var(--ink)",
  height = 34,
  label,
}: {
  values: number[];
  color?: string;
  height?: number;
  label: string;
}) {
  const [ref, w] = useWidth<HTMLDivElement>();
  const max = Math.max(0, ...values) || 1;
  const min = Math.min(...values, 0);
  const n = values.length;
  const pts = values.map((v, i) => [
    n > 1 ? (i / (n - 1)) * (w - 6) + 3 : w / 2,
    height - 4 - ((v - min) / (max - min || 1)) * (height - 8),
  ]);
  const line = pts.map((p, i) => (i ? "L" : "M") + p[0].toFixed(1) + "," + p[1].toFixed(1)).join("");
  const id = useMemo(() => "sa" + Math.random().toString(36).slice(2, 8), []);
  return (
    <div ref={ref} class="w-full" style={{ height }} role="img" aria-label={label}>
      {w > 0 && n > 0 && (
        <svg width={w} height={height} class="block overflow-visible">
          <defs>
            <linearGradient id={id} x1="0" y1="0" x2="0" y2="1">
              <stop offset="0" stop-color={color} stop-opacity="0.18" />
              <stop offset="1" stop-color={color} stop-opacity="0" />
            </linearGradient>
          </defs>
          <path d={`${line}L${pts[n - 1][0]},${height}L${pts[0][0]},${height}Z`} fill={`url(#${id})`} />
          <path d={line} fill="none" stroke={color} stroke-width="2" stroke-linejoin="round" stroke-linecap="round" />
          <circle cx={pts[n - 1][0]} cy={pts[n - 1][1]} r="3.5" fill={color} stroke="var(--surface)" stroke-width="2" />
        </svg>
      )}
    </div>
  );
}

/* ───────────── 额度分段表 ───────────── */

export type MeterTone = "brand" | "warn" | "bad" | "muted";

export function meterTone(remaining: number, expired = false): MeterTone {
  if (expired) return "muted";
  if (remaining < 10) return "bad";
  if (remaining < 20) return "warn";
  return "brand";
}

export function Meter({
  percent,
  tone,
  brand,
  cells = 28,
  height = 10,
  label,
}: {
  percent: number;
  tone: MeterTone;
  brand: string;
  cells?: number;
  height?: number;
  label: string;
}) {
  const fill =
    tone === "warn"
      ? "var(--warn-fill)"
      : tone === "bad"
        ? "var(--bad-fill)"
        : tone === "muted"
          ? "var(--ink-4)"
          : brand;
  const track = `color-mix(in oklab, ${fill} 16%, var(--surface-3))`;
  const p = Math.max(0, Math.min(100, percent));
  const per = 100 / cells;
  return (
    <div
      class="meter"
      style={{ height, "--track": track }}
      role="meter"
      aria-label={label}
      aria-valuemin={0}
      aria-valuemax={100}
      aria-valuenow={Math.round(p)}
    >
      {Array.from({ length: cells }, (_, i) => {
        const f = Math.max(0, Math.min(1, (p - i * per) / per));
        return (
          <i
            style={
              f >= 1
                ? { background: fill }
                : f > 0
                  ? { background: `linear-gradient(90deg, ${fill} ${f * 100}%, ${track} ${f * 100}%)` }
                  : undefined
            }
          />
        );
      })}
    </div>
  );
}

/* ───────────── 分段占比条 ───────────── */

export interface Part {
  key: string;
  label: string;
  value: number;
  color: string;
  /** 段内文字颜色（白或近黑，按填充亮度选择） */
  ink?: string;
}

export function SegmentBar({
  parts,
  height = 28,
  label,
  format = (share: number) => (share * 100).toFixed(share < 0.1 ? 1 : 0) + "%",
  onHover,
}: {
  parts: Part[];
  height?: number;
  label: string;
  format?: (share: number, part: Part) => string;
  onHover?: (key: string | null) => void;
}) {
  const [ref, w] = useWidth<HTMLDivElement>();
  const total = parts.reduce((a, p) => a + Math.max(0, p.value), 0);
  const visible = parts.filter((p) => p.value > 0);
  const tall = height >= 20;
  const gap = 2;
  const usable = Math.max(0, w - gap * Math.max(0, visible.length - 1));
  return (
    <div
      ref={ref}
      class="flex w-full overflow-hidden"
      style={{ height, gap, borderRadius: tall ? 6 : height }}
      role="img"
      aria-label={`${label}：${visible.map((p) => `${p.label} ${format(p.value / (total || 1), p)}`).join("，")}`}
      onPointerLeave={() => onHover?.(null)}
    >
      {total === 0 ? (
        <div class="h-full w-full rounded-[inherit] bg-surface-3" />
      ) : (
        visible.map((p, i) => {
          const share = p.value / total;
          const pw = share * usable;
          const text = format(share, p);
          const fits = tall && pw > text.length * 7 + 14;
          return (
            <div
              class="bar-grow-x relative flex h-full min-w-[2px] items-center transition-[filter] duration-150 hover:brightness-110"
              style={{
                flex: `${share} 1 0`,
                background: p.color,
                borderRadius: tall ? 4 : height,
                animationDelay: `${i * 60}ms`,
              }}
              title={`${p.label} · ${(share * 100).toFixed(1)}%`}
              onPointerEnter={() => onHover?.(p.key)}
            >
              {fits && (
                <span
                  class="px-2 text-[11.5px] font-semibold tracking-tight"
                  style={{ color: p.ink ?? "#fff" }}
                >
                  {text}
                </span>
              )}
            </div>
          );
        })
      )}
    </div>
  );
}

/** 排名列表中的细横条（单一色相） */
export function RankBar({ ratio, color, height = 6 }: { ratio: number; color: string; height?: number }) {
  return (
    <div class="w-full overflow-hidden rounded-full bg-surface-3" style={{ height }}>
      <div
        class="bar-grow-x h-full rounded-full"
        style={{ width: `${Math.max(ratio > 0 ? 1.5 : 0, Math.min(1, ratio) * 100)}%`, background: color }}
      />
    </div>
  );
}
