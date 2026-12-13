import { CircleArrowUp, Layers, LayoutDashboard, ListTree, Moon, Sun, Tags, Trophy, WifiOff, type LucideIcon } from "lucide-preact";
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "preact/hooks";
import { fmtAgoShort, fmtFullDateTime, fmtInt } from "../lib/format";
import {
  collectorLatest,
  collectorOutdated,
  liveStatus,
  navigate,
  nodes,
  nodesLoaded,
  nodesStale,
  route,
  serverNow,
  setTheme,
  theme,
  timezone,
  type Page,
} from "../lib/store";
import type { NodeInfo, NodeStatus } from "../lib/types";
import { LogoMark, OsIcon } from "./icons";
import { Popover } from "./ui";
import { accountPanel, collectorOs, UserMenu } from "./UserMenu";

export const NAV: { page: Page; label: string; icon: LucideIcon }[] = [
  { page: "overview", label: "用量概览", icon: LayoutDashboard },
  { page: "detail", label: "各家详情", icon: Layers },
  { page: "leaderboard", label: "排行榜", icon: Trophy },
  { page: "sessions", label: "会话明细", icon: ListTree },
  { page: "pricing", label: "定价管理", icon: Tags },
];

const STATUS_LABEL: Record<NodeStatus, string> = { online: "正常", delayed: "同步延迟", offline: "离线" };
const STATUS_TONE: Record<NodeStatus, string> = { online: "tone-good", delayed: "tone-warn", offline: "tone-bad" };

/* ───────────── 导航 ───────────── */

function NavSegmented() {
  const wrap = useRef<HTMLElement>(null);
  const active = route.value.page;
  const [ind, setInd] = useState<{ x: number; w: number } | null>(null);
  const measure = useCallback(() => {
    const el = wrap.current?.querySelector<HTMLElement>('[aria-current="page"]');
    if (el) setInd({ x: el.offsetLeft, w: el.offsetWidth });
  }, []);
  useLayoutEffect(measure, [active, measure]);
  useEffect(() => {
    const ro = new ResizeObserver(measure);
    if (wrap.current) ro.observe(wrap.current);
    document.fonts?.ready.then(measure).catch(() => {});
    return () => ro.disconnect();
  }, [measure]);
  return (
    <nav ref={wrap} class="seg seg-lg" aria-label="主导航">
      {ind && <span class="seg-ind" style={{ transform: `translateX(${ind.x}px)`, width: ind.w }} />}
      {NAV.map(({ page, label, icon: Icon }) => (
        <button
          type="button"
          class="seg-item"
          aria-current={active === page ? "page" : undefined}
          onClick={() => navigate(page)}
        >
          <Icon size={15} strokeWidth={1.9} />
          {label}
        </button>
      ))}
    </nav>
  );
}

export function MobileTabBar() {
  const active = route.value.page;
  return (
    <nav
      class="glass pb-safe fixed inset-x-0 bottom-0 z-40 border-t border-line md:hidden"
      aria-label="主导航"
    >
      <div class="mx-auto grid h-[58px] max-w-md grid-cols-5">
        {NAV.map(({ page, label, icon: Icon }) => {
          const on = active === page;
          return (
            <button
              type="button"
              class={`relative flex flex-col items-center justify-center gap-1 text-[11px] font-medium transition-colors ${on ? "text-ink" : "text-ink-3"}`}
              aria-current={on ? "page" : undefined}
              onClick={() => navigate(page)}
            >
              <span
                class={`absolute top-0 h-[2px] w-8 rounded-full bg-ink transition-all duration-300 ${on ? "opacity-100" : "scale-x-0 opacity-0"}`}
              />
              <span
                class={`grid h-7 w-12 place-items-center rounded-full transition-colors duration-200 ${on ? "bg-surface-3" : ""}`}
              >
                <Icon size={19} strokeWidth={on ? 2.1 : 1.8} />
              </span>
              {label}
            </button>
          );
        })}
      </div>
    </nav>
  );
}

/* ───────────── 节点状态 ───────────── */

/** 打开「接入采集端」抽屉，并按节点系统切到对应的升级命令 */
function openUpgrade(n: NodeInfo) {
  collectorOs.value = /windows/i.test(n.os ?? "") ? "windows" : "linux";
  accountPanel.value = "collector";
}

function NodeDetails({ n }: { n: NodeInfo }) {
  const tz = timezone.value;
  const { status, age } = liveStatus(n, serverNow.value);
  const latest = collectorLatest.value;
  const outdated = !!n.last_seen_at && collectorOutdated(n.collector_version, latest);
  const rows: [string, string][] = [
    ["节点 ID", n.machine_id],
    ["系统", n.os || "—"],
    ["最后心跳", n.last_seen_at ? fmtFullDateTime(n.last_seen_at, tz) : "从未上报"],
    ["距今", age == null ? "—" : `${fmtInt(age)} 秒`],
    ["上次同步", `${fmtInt(n.last_sync_count)} 条`],
    ["累计入库", `${fmtInt(n.event_count)} 条`],
    ["采集间隔", `${n.sync_seconds} 秒`],
    ["采集端版本", n.collector_version ? `v${n.collector_version}` : n.last_seen_at ? "旧版（未上报版本）" : "—"],
  ];
  return (
    <div class="w-[290px] p-3.5">
      <div class="mb-3 flex items-center gap-2.5">
        <span class="grid h-8 w-8 place-items-center rounded-lg border border-line bg-surface-2">
          <OsIcon os={n.os} size={16} />
        </span>
        <div class="min-w-0 flex-1">
          <div class="truncate text-[13.5px] font-semibold">{n.display_name}</div>
          <div class="text-[11.5px] text-ink-3">采集节点</div>
        </div>
        <span class={`chip ${n.last_seen_at ? STATUS_TONE[status] : "tone-bad"}`}>
          <span class="dot" data-s={status} />
          {n.last_seen_at ? STATUS_LABEL[status] : "未接入"}
        </span>
      </div>
      <dl class="m-0 grid gap-1.5 rounded-lg border border-line bg-surface-2 p-2.5 text-[12.5px]">
        {rows.map(([k, v]) => (
          <div class="flex items-baseline justify-between gap-3">
            <dt class="flex-none text-ink-3">{k}</dt>
            <dd class={`m-0 text-right font-medium break-all ${k === "节点 ID" ? "font-mono text-[12px]" : ""}`}>{v}</dd>
          </div>
        ))}
      </dl>
      {outdated && (
        <button
          type="button"
          class="mt-2.5 flex w-full items-center gap-2 rounded-lg border border-line bg-surface-2 px-2.5 py-2 text-left text-[12px] transition-colors hover:border-line-2 hover:bg-surface"
          onClick={() => openUpgrade(n)}
        >
          <span class="chip tone-info flex-none">
            <CircleArrowUp size={12} /> 有新版本
          </span>
          <span class="min-w-0 flex-1 text-ink-3">v{latest} 可用，点此复制一键升级命令</span>
        </button>
      )}
      <p class="m-0 mt-2.5 text-[11.5px] leading-relaxed text-ink-3">
        心跳距今 &lt; {n.normal_seconds} 秒为正常，超过 {n.offline_seconds} 秒或从未上报为离线。
      </p>
    </div>
  );
}

function NodePill({ n, compact }: { n: NodeInfo; compact: boolean }) {
  const btn = useRef<HTMLButtonElement>(null);
  const [open, setOpen] = useState(false);
  const [pinned, setPinned] = useState(false);
  const timer = useRef<number>();
  const { status, age } = liveStatus(n, serverNow.value);
  const hoverable = typeof matchMedia !== "undefined" && matchMedia("(hover: hover)").matches;
  const enter = () => {
    if (!hoverable) return;
    clearTimeout(timer.current);
    timer.current = window.setTimeout(() => setOpen(true), 90);
  };
  const leave = () => {
    if (!hoverable || pinned) return;
    clearTimeout(timer.current);
    timer.current = window.setTimeout(() => setOpen(false), 140);
  };
  const close = useCallback(() => {
    setOpen(false);
    setPinned(false);
  }, []);
  return (
    <>
      <button
        ref={btn}
        type="button"
        class={`group flex h-8 items-center gap-2 rounded-full border px-2.5 text-[12.5px] transition-colors ${open ? "border-line-3 bg-surface" : "border-line bg-surface/60 hover:border-line-2 hover:bg-surface"}`}
        aria-haspopup="dialog"
        aria-expanded={open}
        aria-label={`${n.display_name}：${n.last_seen_at ? STATUS_LABEL[status] : "未接入"}`}
        onMouseEnter={enter}
        onMouseLeave={leave}
        onClick={() => {
          if (open && pinned) close();
          else {
            setOpen(true);
            setPinned(true);
          }
        }}
      >
        <OsIcon os={n.os} size={13} />
        <span class="dot" data-s={status} data-live={status === "online" ? "" : undefined} />
        <span class="max-w-[120px] truncate font-medium">{n.display_name}</span>
        {n.last_seen_at && collectorOutdated(n.collector_version, collectorLatest.value) && (
          <CircleArrowUp size={12} class="flex-none text-info" aria-label="采集端有新版本" />
        )}
        {!compact && (
          <span class="text-ink-3">{age == null ? "未接入" : fmtAgoShort(age)}</span>
        )}
      </button>
      <Popover anchor={btn} open={open} onClose={close} onMouseEnter={enter} onMouseLeave={leave} label={`${n.display_name} 节点详情`}>
        <NodeDetails n={n} />
      </Popover>
    </>
  );
}

function NodeSummaryPill() {
  const btn = useRef<HTMLButtonElement>(null);
  const [open, setOpen] = useState(false);
  const at = serverNow.value;
  const list = nodes.value;
  const states = list.map((n) => liveStatus(n, at).status);
  const online = states.filter((s) => s === "online").length;
  const worst: NodeStatus = states.includes("offline") ? "offline" : states.includes("delayed") ? "delayed" : "online";
  return (
    <>
      <button
        ref={btn}
        type="button"
        class="flex h-8 items-center gap-2 rounded-full border border-line bg-surface/60 px-2.5 text-[12.5px] font-medium"
        aria-haspopup="dialog"
        aria-expanded={open}
        aria-label="采集节点状态"
        onClick={() => setOpen((o) => !o)}
      >
        <span class="dot" data-s={worst} data-live={worst === "online" ? "" : undefined} />
        <span>
          {online}/{list.length}
        </span>
        <span class="text-ink-3">在线</span>
      </button>
      <Popover anchor={btn} open={open} onClose={() => setOpen(false)} label="采集节点">
        <div class="max-h-[70dvh] divide-y divide-line overflow-auto">
          {list.map((n) => (
            <NodeDetails n={n} />
          ))}
        </div>
      </Popover>
    </>
  );
}

function NodeCluster() {
  const list = nodes.value;
  if (!nodesLoaded.value)
    return <div class="skeleton h-8 w-40 rounded-full" aria-label="正在读取节点状态" />;
  if (!list.length) return <span class="chip">暂无节点</span>;
  return (
    <div class="flex items-center gap-1.5">
      {nodesStale.value && (
        <span class="chip tone-warn" title="节点状态更新失败，将在 15 秒后重试">
          <WifiOff size={12} />
          <span class="hidden xl:inline">状态更新失败</span>
        </span>
      )}
      <div class="hidden items-center gap-1.5 lg:flex">
        {list.map((n) => (
          <NodePill n={n} compact={list.length > 2} />
        ))}
      </div>
      <div class="lg:hidden">
        <NodeSummaryPill />
      </div>
    </div>
  );
}

/* ───────────── 顶栏 ───────────── */

export function ThemeToggle() {
  const dark = theme.value === "dark";
  return (
    <button
      type="button"
      class="btn btn-ghost btn-icon relative overflow-hidden"
      aria-label={dark ? "切换到浅色模式" : "切换到深色模式"}
      title={dark ? "浅色模式" : "深色模式"}
      onClick={(e) => setTheme(dark ? "light" : "dark", { x: e.clientX, y: e.clientY })}
    >
      <Sun
        size={17}
        class={`absolute transition-all duration-500 ${dark ? "scale-100 rotate-0 opacity-100" : "scale-50 -rotate-90 opacity-0"}`}
      />
      <Moon
        size={16}
        class={`absolute transition-all duration-500 ${dark ? "scale-50 rotate-90 opacity-0" : "scale-100 rotate-0 opacity-100"}`}
      />
    </button>
  );
}

export function Header() {
  return (
    <header class="glass sticky top-0 z-50 border-b border-line">
      <div class="mx-auto flex h-14 max-w-[1320px] items-center gap-3 px-4 sm:px-6 lg:px-8">
        <a
          href="#/overview"
          class="flex flex-none items-center gap-2.5 text-ink no-underline"
          onClick={(e) => {
            e.preventDefault();
            navigate("overview");
          }}
        >
          <LogoMark size={28} />
          <span class="flex flex-col leading-none">
            <span class="text-[15px] font-semibold tracking-tight">刻度</span>
            <span class="mt-[3px] hidden text-[10.5px] font-medium tracking-wide text-ink-3 sm:block">
              LLM 用量遥测
            </span>
          </span>
        </a>
        <div class="hidden flex-1 justify-center md:flex">
          <NavSegmented />
        </div>
        <div class="flex flex-1 items-center justify-end gap-1.5 md:flex-none">
          <NodeCluster />
          <span class="mx-1 hidden h-5 w-px bg-line-2 sm:block" />
          <ThemeToggle />
          <UserMenu />
        </div>
      </div>
    </header>
  );
}
