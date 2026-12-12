import { Globe, RefreshCw, Server } from "lucide-preact";
import type { ComponentChildren } from "preact";
import { fmtAgo, fmtDayLabel, weekday } from "../lib/format";
import { hubDate, machineFilter, nodes, serverNow, timezone } from "../lib/store";
import { OsIcon } from "./icons";
import { Spinner } from "./ui";

export function PageHeader({
  title,
  eyebrow,
  meta,
  actions,
}: {
  title: string;
  eyebrow?: ComponentChildren;
  meta?: ComponentChildren;
  actions?: ComponentChildren;
}) {
  return (
    <div class="flex flex-col gap-3 pt-6 pb-5 sm:flex-row sm:items-end sm:justify-between sm:pt-8">
      <div class="min-w-0">
        {eyebrow && <div class="eyebrow mb-1.5 flex items-center gap-1.5">{eyebrow}</div>}
        <h1 class="m-0 text-[22px] leading-tight font-semibold tracking-[-0.02em] sm:text-[24px]">{title}</h1>
        {meta && <div class="mt-1.5 flex flex-wrap items-center gap-x-3 gap-y-1 text-[12.5px] text-ink-3 sm:gap-x-2">{meta}</div>}
      </div>
      {actions && <div class="flex flex-wrap items-center gap-2">{actions}</div>}
    </div>
  );
}

/** 日期 · 时区 · 更新时间（数据刷新中显示转圈） */
export function DataMeta({
  fetchedAt,
  fetching,
  onRefresh,
  extra,
}: {
  fetchedAt?: number;
  fetching?: boolean;
  onRefresh?: () => void;
  extra?: ComponentChildren;
}) {
  const date = hubDate.value;
  const age = fetchedAt ? (serverNow.value - fetchedAt) / 1000 : null;
  return (
    <>
      {date && (
        <span class="font-medium text-ink-2">
          {fmtDayLabel(date, true)} {weekday(date)}
        </span>
      )}
      <span class="hidden text-ink-4 sm:inline" aria-hidden="true">·</span>
      <span class="inline-flex items-center gap-1">
        <Globe size={12} /> {timezone.value}
      </span>
      {extra}
      {onRefresh && (
        <>
          <span class="hidden text-ink-4 sm:inline" aria-hidden="true">·</span>
          <button
            type="button"
            class="inline-flex items-center gap-1 rounded-md px-1 py-0.5 text-ink-3 transition-colors hover:bg-surface-3 hover:text-ink"
            onClick={onRefresh}
            title="立即刷新"
          >
            {fetching ? <Spinner size={12} /> : <RefreshCw size={12} />}
            {fetching ? "刷新中" : age != null ? `${fmtAgo(Math.max(0, age))}更新` : "刷新"}
          </button>
        </>
      )}
    </>
  );
}

/** 节点筛选（原生 select 便于移动端操作，前置图标跟随所选节点的系统） */
export function NodeSelect({ value, onChange, allLabel = "全部节点" }: { value: string; onChange: (v: string) => void; allLabel?: string }) {
  const list = nodes.value;
  const cur = list.find((n) => n.machine_id === value);
  return (
    <label class="relative inline-flex items-center">
      <span class="pointer-events-none absolute left-2.5 flex text-ink-3">
        {cur ? <OsIcon os={cur.os} size={13} /> : <Server size={13} />}
      </span>
      <select
        class="field !pl-8"
        aria-label="按节点筛选"
        value={value}
        onChange={(e) => onChange((e.target as HTMLSelectElement).value)}
      >
        <option value="">{allLabel}</option>
        {list.map((n) => (
          <option value={n.machine_id}>
            {n.display_name}
            {n.display_name !== n.machine_id ? ` (${n.machine_id})` : ""}
          </option>
        ))}
      </select>
    </label>
  );
}

export function MachineFilter() {
  return <NodeSelect value={machineFilter.value} onChange={(v) => (machineFilter.value = v)} />;
}

export function SectionTitle({ children, aside }: { children: ComponentChildren; aside?: ComponentChildren }) {
  return (
    <div class="mt-8 mb-3 flex flex-wrap items-end justify-between gap-2">
      <h2 class="m-0 text-[15px] font-semibold tracking-tight">{children}</h2>
      {aside && <div class="flex flex-wrap items-center gap-2">{aside}</div>}
    </div>
  );
}

/** 卡片底部的统计条（区间合计 / 均值 / 峰值 / 命中率） */
export function StatStrip({ items }: { items: { label: string; value: ComponentChildren; hint?: ComponentChildren }[] }) {
  return (
    <div class="grid grid-cols-2 gap-x-4 gap-y-3 border-t border-line pt-4 sm:grid-cols-4">
      {items.map((x) => (
        <div class="min-w-0">
          <div class="text-[11.5px] text-ink-3">{x.label}</div>
          <div class="mt-0.5 truncate text-[15px] font-semibold tracking-tight">{x.value}</div>
          {x.hint && <div class="truncate text-[11.5px] text-ink-3">{x.hint}</div>}
        </div>
      ))}
    </div>
  );
}
