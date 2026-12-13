import { Check, Copy, Inbox, LoaderCircle, RotateCcw, TriangleExclamationPoint, X } from "lucide-preact";
import type { ComponentChildren, JSX, RefObject } from "preact";
import { createPortal } from "preact/compat";
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "preact/hooks";
import { fmtAgo, fmtCompact, fmtCountdown, moneyParts } from "../lib/format";
import { serverNow } from "../lib/store";
import { toast } from "./toast";

/* ───────────── 数字 ───────────── */

/** 金额：$287 大号，.40 缩小降权；null 显示「待定价」 */
export function Money({
  value,
  class: cls = "",
  inline = false,
}: {
  value: number | null | undefined;
  class?: string;
  inline?: boolean;
}) {
  if (value == null || Number.isNaN(value))
    return <span class={`font-medium text-warn ${cls}`}>待定价</span>;
  const p = moneyParts(value);
  return (
    <span class={`money ${inline ? "money-inline" : ""} ${cls}`}>
      {p.sign}
      <span class="cur">$</span>
      <span class="int">{p.int}</span>
      <span class="dec">{p.dec}</span>
    </span>
  );
}

/** Token 数：紧凑格式 + 弱化单位 */
export function Tokens({
  value,
  unit = "Token",
  class: cls = "",
}: {
  value: number;
  unit?: string | false;
  class?: string;
}) {
  return (
    <span class={`whitespace-nowrap ${cls}`} title={value.toLocaleString("en-US") + " Token"}>
      {fmtCompact(value)}
      {unit && <span class="unit">{unit}</span>}
    </span>
  );
}

/* ───────────── 分段控件（滑动指示器） ───────────── */

export interface SegOption<T extends string> {
  value: T;
  label: ComponentChildren;
  icon?: ComponentChildren;
  title?: string;
}

export function Seg<T extends string>({
  value,
  options,
  onChange,
  size = "md",
  label,
  class: cls = "",
}: {
  value: T;
  options: SegOption<T>[];
  onChange: (v: T) => void;
  size?: "md" | "lg";
  label: string;
  class?: string;
}) {
  const wrap = useRef<HTMLDivElement>(null);
  const [ind, setInd] = useState<{ x: number; w: number } | null>(null);
  const measure = useCallback(() => {
    const el = wrap.current?.querySelector<HTMLElement>('[aria-pressed="true"]');
    if (el) setInd({ x: el.offsetLeft, w: el.offsetWidth });
  }, []);
  useLayoutEffect(measure, [value, options.length, measure]);
  useEffect(() => {
    const ro = new ResizeObserver(measure);
    if (wrap.current) ro.observe(wrap.current);
    document.fonts?.ready.then(measure).catch(() => {});
    return () => ro.disconnect();
  }, [measure]);
  return (
    <div ref={wrap} class={`seg ${size === "lg" ? "seg-lg" : ""} ${cls}`} role="group" aria-label={label}>
      {ind && <span class="seg-ind" style={{ transform: `translateX(${ind.x}px)`, width: ind.w }} />}
      {options.map((o) => (
        <button
          type="button"
          class="seg-item"
          aria-pressed={o.value === value}
          title={o.title}
          onClick={() => onChange(o.value)}
        >
          {o.icon}
          {o.label}
        </button>
      ))}
    </div>
  );
}

/* ───────────── 卡片 ───────────── */

export function CardHeader({
  icon,
  title,
  subtitle,
  actions,
  class: cls = "",
}: {
  icon?: ComponentChildren;
  title: ComponentChildren;
  subtitle?: ComponentChildren;
  actions?: ComponentChildren;
  class?: string;
}) {
  return (
    <div class={`flex flex-wrap items-center justify-between gap-x-4 gap-y-2.5 ${cls}`}>
      <div class="flex min-w-0 items-center gap-2.5">
        {icon && <span class="grid h-7 w-7 flex-none place-items-center rounded-lg border border-line bg-surface-2 text-ink-2">{icon}</span>}
        <div class="min-w-0">
          <h2 class="title m-0 truncate">{title}</h2>
          {subtitle && <div class="mt-px truncate text-[12px] text-ink-3">{subtitle}</div>}
        </div>
      </div>
      {actions && <div class="flex flex-wrap items-center gap-2">{actions}</div>}
    </div>
  );
}

export function Skeleton({ class: cls = "", style }: { class?: string; style?: JSX.CSSProperties }) {
  return <div class={`skeleton ${cls}`} style={style} aria-hidden="true" />;
}

export function Spinner({ size = 14, class: cls = "" }: { size?: number; class?: string }) {
  return <LoaderCircle size={size} class={`anim-spin ${cls}`} aria-hidden="true" />;
}

export function Empty({
  icon,
  title,
  desc,
  action,
  compact = false,
}: {
  icon?: ComponentChildren;
  title: string;
  desc?: ComponentChildren;
  action?: ComponentChildren;
  compact?: boolean;
}) {
  return (
    <div class={`flex flex-col items-center justify-center text-center ${compact ? "py-8" : "py-14"}`}>
      <div class="relative mb-3.5 grid h-12 w-12 place-items-center rounded-2xl border border-line bg-surface-2 text-ink-3">
        <span class="absolute -inset-1.5 rounded-[20px] border border-dashed border-line-2" />
        {icon ?? <Inbox size={20} strokeWidth={1.7} />}
      </div>
      <div class="text-[13.5px] font-semibold text-ink">{title}</div>
      {desc && <div class="mt-1 max-w-[340px] text-[12.5px] leading-relaxed text-ink-3">{desc}</div>}
      {action && <div class="mt-4">{action}</div>}
    </div>
  );
}

export function ErrorState({ error, onRetry }: { error: Error; onRetry?: () => void }) {
  return (
    <Empty
      icon={<TriangleExclamationPoint size={20} strokeWidth={1.8} class="text-warn" />}
      title="数据加载失败"
      desc={error.message}
      action={
        onRetry && (
          <button class="btn btn-sm" onClick={onRetry}>
            <RotateCcw size={13} /> 重试
          </button>
        )
      }
    />
  );
}

/* ───────────── 实时时间 ───────────── */

/** 倒计时（每秒跳动，以 Hub 时钟为准） */
export function Countdown({ to, done = "已到期" }: { to: string; done?: string }) {
  const left = (Date.parse(to) - serverNow.value) / 1000;
  return <span>{left > 0 ? fmtCountdown(left) : done}</span>;
}

export function Ago({ at }: { at: string }) {
  const age = (serverNow.value - Date.parse(at)) / 1000;
  return <span>{fmtAgo(age)}</span>;
}

/* ───────────── 复制 ───────────── */

export async function copyText(text: string): Promise<boolean> {
  try {
    if (navigator.clipboard && window.isSecureContext) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {
    /* 回退到 execCommand */
  }
  // Tailscale 直连为 http，非安全上下文没有 Clipboard API
  const ta = document.createElement("textarea");
  ta.value = text;
  ta.setAttribute("readonly", "");
  ta.style.cssText = "position:fixed;top:-1000px;opacity:0";
  document.body.appendChild(ta);
  ta.select();
  let ok = false;
  try {
    ok = document.execCommand("copy");
  } catch {
    ok = false;
  }
  ta.remove();
  return ok;
}

export function CopyButton({ text, label = "复制", what = "内容", preview }: { text: string; label?: string; what?: string; preview?: string }) {
  const [done, setDone] = useState(false);
  return (
    <button
      type="button"
      class="btn btn-sm"
      onClick={async () => {
        const ok = await copyText(text);
        if (ok) {
          setDone(true);
          const shown = preview ?? text;
          toast.success(`已复制${what}`, shown.length > 64 ? shown.slice(0, 64) + "…" : shown);
          setTimeout(() => setDone(false), 1600);
        } else toast.error("复制失败", "浏览器拒绝访问剪贴板，请手动选择文本复制");
      }}
    >
      {done ? <Check size={13} class="text-good" /> : <Copy size={13} />}
      {done ? "已复制" : label}
    </button>
  );
}

/* ───────────── 浮层定位 ───────────── */

function usePlacement(
  anchor: RefObject<HTMLElement>,
  panel: RefObject<HTMLElement>,
  open: boolean,
  align: "start" | "end" | "center",
  gap = 8,
) {
  const [pos, setPos] = useState<{ top: number; left: number; up: boolean } | null>(null);
  const place = useCallback(() => {
    const a = anchor.current?.getBoundingClientRect();
    const p = panel.current;
    if (!a || !p) return;
    const w = p.offsetWidth;
    const h = p.offsetHeight;
    let left = align === "start" ? a.left : align === "end" ? a.right - w : a.left + a.width / 2 - w / 2;
    left = Math.max(8, Math.min(left, innerWidth - w - 8));
    const below = a.bottom + gap;
    let top = below;
    let up = false;
    if (below + h > innerHeight - 8) {
      if (a.top - gap - h > 8) {
        up = true;
        top = a.top - gap - h;
      } else {
        // 上下都放不下：贴住视口底边，保证整块浮层（含底部按钮）可见
        top = Math.max(8, innerHeight - 8 - h);
      }
    }
    setPos({ top, left, up });
  }, [anchor, panel, align, gap]);
  useLayoutEffect(() => {
    if (!open) {
      setPos(null);
      return;
    }
    place();
    const raf = requestAnimationFrame(place);
    addEventListener("resize", place);
    addEventListener("scroll", place, true);
    return () => {
      cancelAnimationFrame(raf);
      removeEventListener("resize", place);
      removeEventListener("scroll", place, true);
    };
  }, [open, place]);
  return pos;
}

/** 锚定浮层：门户渲染到 body，点击外部 / Esc 关闭 */
export function Popover({
  anchor,
  open,
  onClose,
  align = "end",
  children,
  class: cls = "",
  onMouseEnter,
  onMouseLeave,
  label,
}: {
  anchor: RefObject<HTMLElement>;
  open: boolean;
  onClose: () => void;
  align?: "start" | "end" | "center";
  children: ComponentChildren;
  class?: string;
  onMouseEnter?: () => void;
  onMouseLeave?: () => void;
  label?: string;
}) {
  const panel = useRef<HTMLDivElement>(null);
  const pos = usePlacement(anchor, panel, open, align);
  useEffect(() => {
    if (!open) return;
    const down = (e: PointerEvent) => {
      const t = e.target as Node;
      if (panel.current?.contains(t) || anchor.current?.contains(t)) return;
      onClose();
    };
    const key = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        onClose();
        anchor.current?.focus();
      }
    };
    document.addEventListener("pointerdown", down, true);
    document.addEventListener("keydown", key);
    return () => {
      document.removeEventListener("pointerdown", down, true);
      document.removeEventListener("keydown", key);
    };
  }, [open, onClose, anchor]);
  if (!open) return null;
  return createPortal(
    <div
      ref={panel}
      role="dialog"
      aria-label={label}
      class={`anim-pop fixed z-[70] rounded-xl border border-line-2 bg-surface shadow-pop ${cls}`}
      style={{
        top: pos?.top ?? -9999,
        left: pos?.left ?? -9999,
        transformOrigin: pos?.up ? "bottom" : "top",
        visibility: pos ? "visible" : "hidden",
      }}
      onMouseEnter={onMouseEnter}
      onMouseLeave={onMouseLeave}
    >
      {children}
    </div>,
    document.body,
  );
}

/* ───────────── 侧滑抽屉 ───────────── */

export function Drawer({
  open,
  onClose,
  children,
  label,
  width = 600,
}: {
  open: boolean;
  onClose: () => void;
  children: ComponentChildren;
  label: string;
  width?: number;
}) {
  const [state, setState] = useState<"closed" | "open" | "closing">(open ? "open" : "closed");
  const panel = useRef<HTMLDivElement>(null);
  const restore = useRef<HTMLElement | null>(null);
  useEffect(() => {
    if (open) {
      restore.current = document.activeElement as HTMLElement;
      setState("open");
    } else if (state === "open") {
      setState("closing");
      const t = setTimeout(() => setState("closed"), 220);
      restore.current?.focus?.();
      return () => clearTimeout(t);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open]);
  useEffect(() => {
    if (state !== "open") return;
    const prev = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    panel.current?.focus();
    const key = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose();
    };
    document.addEventListener("keydown", key);
    return () => {
      document.body.style.overflow = prev;
      document.removeEventListener("keydown", key);
    };
  }, [state, onClose]);
  if (state === "closed") return null;
  return createPortal(
    <div class="fixed inset-0 z-[60]">
      <div class="drawer-overlay absolute inset-0 bg-[var(--overlay)] backdrop-blur-[2px]" data-state={state} onClick={onClose} />
      <div
        ref={panel}
        tabIndex={-1}
        role="dialog"
        aria-modal="true"
        aria-label={label}
        data-state={state}
        class="drawer-panel absolute right-0 bottom-0 flex max-h-[92dvh] w-full flex-col overflow-hidden rounded-t-2xl border border-line-2 bg-surface shadow-pop outline-none md:top-0 md:max-h-none md:rounded-none md:rounded-l-2xl md:border-y-0 md:border-r-0"
        style={{ maxWidth: `min(${width}px, 100vw)` }}
      >
        {children}
      </div>
    </div>,
    document.body,
  );
}

export function CloseButton({ onClick, label = "关闭" }: { onClick: () => void; label?: string }) {
  return (
    <button type="button" class="btn btn-ghost btn-icon" aria-label={label} onClick={onClick}>
      <X size={17} />
    </button>
  );
}

/* ───────────── 杂项 ───────────── */

export function Divider({ class: cls = "" }: { class?: string }) {
  return <div class={`h-px bg-line ${cls}`} />;
}

/** 可选的数据区域淡化（筛选切换时保留旧数据） */
export function Dim({ on, children, class: cls = "" }: { on: boolean; children: ComponentChildren; class?: string }) {
  return <div class={`transition-opacity duration-200 ${on ? "opacity-55" : ""} ${cls}`}>{children}</div>;
}

/** 开关（与分段控件同高） */
export function Toggle({ on, onChange, children, disabled }: { on: boolean; onChange: (v: boolean) => void; children: ComponentChildren; disabled?: boolean }) {
  return (
    <button type="button" role="switch" aria-checked={on} class="switch-chip" disabled={disabled} onClick={() => onChange(!on)}>
      <span class="switch-track" aria-hidden="true">
        <span class="switch-knob" />
      </span>
      {children}
    </button>
  );
}

/** 表单字段：标签 + 控件 + 说明 */
export function Field({ label, hint, children }: { label: ComponentChildren; hint?: ComponentChildren; children: ComponentChildren }) {
  return (
    <label class="grid gap-1 text-[11.5px] text-ink-3">
      {label}
      {children}
      {hint && <span class="leading-relaxed text-ink-4">{hint}</span>}
    </label>
  );
}
