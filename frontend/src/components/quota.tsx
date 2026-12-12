import { signal } from "@preact/signals";
import { CircleCheck, Gauge, Hourglass, RefreshCw, TriangleExclamationPoint } from "lucide-preact";
import { useState } from "preact/hooks";
import { api, ApiError } from "../lib/api";
import { fmtCountdown, fmtDateTime, fmtDuration, fmtPct, fmtPercent, fmtUsd } from "../lib/format";
import { fetchKey } from "../lib/query";
import { serverNow, timezone } from "../lib/store";
import type { QuotaWindow } from "../lib/types";
import { Meter, meterTone, type MeterTone } from "./charts";
import { toast } from "./toast";
import { Money, Spinner } from "./ui";

export interface WindowView {
  remaining: number;
  done: boolean;
  left: number | null;
  tone: MeterTone;
}

export function windowView(w: QuotaWindow, at: number): WindowView {
  const left = w.resets_at ? (Date.parse(w.resets_at) - at) / 1000 : null;
  const done = w.expired || (left !== null && left <= 0);
  const remaining = done ? 100 : Math.max(0, Math.min(100, 100 - w.used_percent));
  return { remaining, done, left, tone: done ? "brand" : meterTone(remaining) };
}

export function HealthChip({ v }: { v: WindowView }) {
  if (v.done)
    return (
      <span class="chip tone-good">
        <CircleCheck size={12} /> 已刷新
      </span>
    );
  if (v.tone === "bad")
    return (
      <span class="chip tone-bad">
        <TriangleExclamationPoint size={12} /> 额度告急
      </span>
    );
  if (v.tone === "warn")
    return (
      <span class="chip tone-warn">
        <TriangleExclamationPoint size={12} /> 额度偏低
      </span>
    );
  return null;
}

function spendText(w: QuotaWindow, v: WindowView, verbose: boolean) {
  if (w.cost_usd == null) return null;
  if (v.done) return <span>已刷新，等待新快照</span>;
  let est = null;
  if (w.estimated != null)
    est = (
      <span>
        推算满额 <b class="font-semibold text-ink">{fmtUsd(w.estimated)}</b>
      </span>
    );
  else if (verbose)
    est = <span class="text-ink-3">{w.unpriced ? "有未定价记录，暂不推算" : "使用不足 5%，暂不推算"}</span>;
  return (
    <>
      <span>
        已用 <b class="font-semibold text-ink">{fmtUsd(w.cost_usd)}</b>
        {w.unpriced ? <span class="text-warn"> · {w.unpriced} 轮待定价</span> : null}
      </span>
      {est && <span class="text-ink-4">·</span>}
      {est}
    </>
  );
}

/** 紧凑额度行（概览卡片） */
export function QuotaRow({ label, w, brand }: { label: string; w: QuotaWindow | undefined; brand: string }) {
  const tz = timezone.value;
  if (!w)
    return (
      <div class="py-3">
        <div class="flex items-center justify-between text-[12.5px]">
          <span class="font-medium text-ink-2">{label}</span>
          <span class="text-ink-3">暂无快照</span>
        </div>
      </div>
    );
  const v = windowView(w, serverNow.value);
  return (
    <div class="py-3">
      <div class="mb-2 flex items-center justify-between gap-2">
        <span class="text-[12.5px] font-medium text-ink-2">{label}</span>
        <div class="flex items-center gap-2">
          <HealthChip v={v} />
          <span class="text-[15px] font-semibold tracking-tight">
            {fmtPercent(v.remaining)}
            <span class="unit">剩余</span>
          </span>
        </div>
      </div>
      <Meter percent={v.remaining} tone={v.tone} brand={brand} cells={30} height={8} label={`${label}剩余 ${fmtPercent(v.remaining)}`} />
      <div class="mt-2 flex flex-wrap items-center justify-between gap-x-3 gap-y-1 text-[12px] text-ink-3">
        <span class="inline-flex items-center gap-1" title={w.resets_at ? `重置于 ${fmtDateTime(w.resets_at, tz)}` : undefined}>
          <Hourglass size={12} />
          {w.resets_at ? (
            v.done ? (
              "已到重置时间"
            ) : (
              <>
                <b class="font-semibold text-ink-2">{fmtCountdown(v.left ?? 0)}</b> 后重置
              </>
            )
          ) : (
            "未提供重置时间"
          )}
        </span>
        <span class="flex flex-wrap items-center gap-x-1.5">{spendText(w, v, false)}</span>
      </div>
    </div>
  );
}

/** 消耗节奏：时间进度 vs 额度消耗，按当前速度外推到重置时刻 */
function Pace({ w, hours, at, brand }: { w: QuotaWindow; hours: number; at: number; brand: string }) {
  if (!w.resets_at) return null;
  const len = hours * 3600_000;
  const start = Date.parse(w.resets_at) - len;
  const elapsed = Math.min(1, Math.max(0, (at - start) / len));
  const used = Math.min(1, Math.max(0, w.used_percent / 100));
  let tone: "warn" | "bad" | "" = "";
  let text: string;
  if (used >= 1) {
    tone = "bad";
    text = "额度已用尽，等待重置";
  } else if (elapsed < 0.03 || used === 0) {
    text = used === 0 ? "本窗口尚未消耗额度" : "窗口刚开始，节奏待观察";
  } else {
    const projected = used / elapsed;
    if (projected > 1) {
      const left = ((1 - used) / used) * (at - start);
      tone = "warn";
      text = `按当前速度约 ${fmtDuration(left / 1000)}后用尽，早于重置`;
    } else text = `按当前速度，重置时约用掉 ${fmtPct(projected, 0)}`;
  }
  const bar = (v: number, color: string) => (
    <span class="relative h-1 overflow-hidden rounded-full bg-surface-3">
      <span class="absolute inset-y-0 left-0 rounded-full" style={{ width: `${v * 100}%`, background: color }} />
    </span>
  );
  return (
    <div class="mt-3 rounded-lg border border-line bg-surface px-3 py-2">
      <div class="grid grid-cols-[auto_minmax(0,1fr)_auto] items-center gap-x-2.5 gap-y-1.5 text-[11.5px] text-ink-3">
        <span>时间进度</span>
        {bar(elapsed, "var(--ink-4)")}
        <span class="w-9 text-right font-medium text-ink-2">{fmtPct(elapsed, 0)}</span>
        <span>额度消耗</span>
        {bar(used, tone === "" ? brand : tone === "warn" ? "var(--warn-fill)" : "var(--bad-fill)")}
        <span class="w-9 text-right font-medium text-ink-2">{fmtPct(used, 0)}</span>
      </div>
      <div class={`mt-1.5 flex items-center gap-1.5 text-[12px] ${tone === "warn" ? "text-warn" : tone === "bad" ? "text-bad" : "text-ink-2"}`}>
        {tone ? <TriangleExclamationPoint size={12} /> : <Gauge size={12} class="text-ink-3" />}
        {text}
      </div>
    </div>
  );
}

/** 大号额度仪表（各家详情） */
export function QuotaGauge({ label, w, brand, hours }: { label: string; w: QuotaWindow | undefined; brand: string; hours?: number }) {
  const tz = timezone.value;
  if (!w)
    return (
      <div class="card-inset flex min-h-[148px] flex-col justify-center p-4">
        <div class="text-[12.5px] font-medium text-ink-2">{label}</div>
        <div class="mt-1 text-[13px] text-ink-3">暂无额度快照</div>
      </div>
    );
  const v = windowView(w, serverNow.value);
  const pct = fmtPercent(v.remaining).replace("%", "");
  return (
    <div class="card-inset p-4">
      <div class="flex items-center justify-between gap-2">
        <span class="text-[12.5px] font-medium text-ink-2">{label}</span>
        <HealthChip v={v} />
      </div>
      <div class="mt-2 flex items-end justify-between gap-3">
        <div class="text-[34px] leading-none font-semibold tracking-[-0.03em]">
          {pct}
          <span class="text-[17px] font-medium text-ink-3">%</span>
          <span class="ml-1.5 text-[12px] font-medium tracking-normal text-ink-3">剩余</span>
        </div>
        <div class="text-right">
          <div class="inline-flex items-center gap-1 text-[11.5px] text-ink-3">
            <Hourglass size={12} /> {w.resets_at ? "距离重置" : "重置时间"}
          </div>
          <div class="text-[17px] font-semibold tracking-tight">
            {w.resets_at ? (v.done ? "已刷新" : fmtCountdown(v.left ?? 0)) : "未提供"}
          </div>
        </div>
      </div>
      <div class="mt-3">
        <Meter percent={v.remaining} tone={v.tone} brand={brand} cells={36} height={12} label={`${label}剩余 ${fmtPercent(v.remaining)}`} />
      </div>
      <div class="mt-2.5 flex flex-wrap items-center justify-between gap-x-3 gap-y-1 text-[12px] text-ink-3">
        <span>
          已用 {fmtPercent(v.done ? 0 : w.used_percent)}
          {w.resets_at && <> · {fmtDateTime(w.resets_at, tz, false)} 重置</>}
        </span>
      </div>
      {hours && !v.done && <Pace w={w} hours={hours} at={serverNow.value} brand={brand} />}
      {w.cost_usd != null && (
        <div class="mt-3 grid grid-cols-2 gap-2">
          <div class="rounded-lg border border-line bg-surface px-3 py-2">
            <div class="text-[11.5px] text-ink-3">本窗口已用</div>
            <Money value={v.done ? 0 : w.cost_usd} class="text-[17px] font-semibold" />
            {w.unpriced > 0 && <div class="text-[11px] text-warn">{w.unpriced} 轮待定价</div>}
          </div>
          <div class="rounded-lg border border-line bg-surface px-3 py-2">
            <div class="text-[11.5px] text-ink-3">推算满额价值</div>
            {w.estimated != null && !v.done ? (
              <Money value={w.estimated} class="text-[17px] font-semibold" />
            ) : (
              <div class="pt-1 text-[12px] leading-snug text-ink-3">
                {v.done ? "等待新快照" : w.unpriced ? "有未定价记录" : "使用不足 5%"}
              </div>
            )}
          </div>
        </div>
      )}
    </div>
  );
}

/* ───────────── 手动刷新额度 ───────────── */

/** 刷新冷却截止（秒，Unix），POST 成功后本地立即更新 */
const localRefreshAt = signal(0);

export function RefreshQuotaButton({ refreshAt, refetch }: { refreshAt: number; refetch: string[] }) {
  const [busy, setBusy] = useState(false);
  const until = Math.max(refreshAt, localRefreshAt.value);
  const cool = Math.ceil(until - serverNow.value / 1000);
  const cooling = cool > 0;
  return (
    <button
      type="button"
      class="btn"
      disabled={busy || cooling}
      title={cooling ? "手动刷新最短间隔 5 分钟" : "请求在线采集端立即查询账号额度"}
      onClick={async () => {
        setBusy(true);
        try {
          const r = await api<{ next_at: number }>("refresh", {});
          localRefreshAt.value = r.next_at;
          toast.success("已提交额度刷新", "在线采集端将在下一次心跳时查询额度，约 1 分钟内更新。");
          setTimeout(() => refetch.forEach((k) => void fetchKey(k)), 65_000);
        } catch (e) {
          const err = e as ApiError;
          if (err.status === 429) {
            toast.error("刷新冷却中", "手动刷新最短间隔 5 分钟，请稍后再试。");
            refetch.forEach((k) => void fetchKey(k));
          } else toast.error("刷新请求失败", err.message);
        } finally {
          setBusy(false);
        }
      }}
    >
      {busy ? <Spinner size={14} /> : <RefreshCw size={14} />}
      {busy ? "提交中" : cooling ? `冷却 ${fmtCountdown(cool)}` : "手动刷新额度"}
    </button>
  );
}
