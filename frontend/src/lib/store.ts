import { computed, signal } from "@preact/signals";
import { api } from "./api";
import { isTool } from "./tools";
import type { NodeInfo, NodeStatus, NodesResponse, Tool } from "./types";

/* ───────────── 路由（hash，不改变网关可见的路径） ───────────── */

export type Page = "overview" | "detail" | "leaderboard" | "sessions" | "pricing";
export interface Route {
  page: Page;
  tool: Tool;
}

const LAST_TOOL = "kedu:tool";

function readLastTool(): Tool {
  try {
    const t = localStorage.getItem(LAST_TOOL) || "";
    return isTool(t) ? t : "codex";
  } catch {
    return "codex";
  }
}

function parseHash(): Route {
  const [page, tool] = location.hash.replace(/^#\/?/, "").split("/");
  const p: Page = (["overview", "detail", "leaderboard", "sessions", "pricing"] as Page[]).includes(page as Page)
    ? (page as Page)
    : "overview";
  return { page: p, tool: tool && isTool(tool) ? tool : readLastTool() };
}

export const route = signal<Route>(parseHash());

window.addEventListener("hashchange", () => {
  const next = parseHash();
  const cur = route.peek();
  if (next.page !== cur.page) window.scrollTo({ top: 0 });
  route.value = next;
});

export function navigate(page: Page, tool?: Tool) {
  const t = tool ?? route.peek().tool;
  if (page === "detail") {
    try {
      localStorage.setItem(LAST_TOOL, t);
    } catch {
      /* ignore */
    }
  }
  const hash = page === "detail" ? `#/detail/${t}` : `#/${page}`;
  if (location.hash !== hash) location.hash = hash;
  else route.value = { page, tool: t };
}

/* ───────────── 主题 ───────────── */

export const theme = signal<"light" | "dark">(
  document.documentElement.classList.contains("dark") ? "dark" : "light",
);

function applyTheme(next: "light" | "dark") {
  document.documentElement.classList.toggle("dark", next === "dark");
  document
    .querySelector('meta[name="theme-color"]')
    ?.setAttribute("content", next === "dark" ? "#0B0D12" : "#F6F7F9");
  theme.value = next;
}

export function setTheme(next: "light" | "dark", origin?: { x: number; y: number }) {
  try {
    localStorage.setItem("theme", next);
  } catch {
    /* ignore */
  }
  const doc = document as Document & {
    startViewTransition?: (cb: () => void) => { ready: Promise<void> };
  };
  const reduce = matchMedia("(prefers-reduced-motion: reduce)").matches;
  if (!doc.startViewTransition || reduce || !origin) {
    applyTheme(next);
    return;
  }
  const { x, y } = origin;
  const r = Math.hypot(Math.max(x, innerWidth - x), Math.max(y, innerHeight - y));
  const t = doc.startViewTransition(() => applyTheme(next));
  t.ready
    .then(() => {
      document.documentElement.animate(
        { clipPath: [`circle(0px at ${x}px ${y}px)`, `circle(${r}px at ${x}px ${y}px)`] },
        {
          duration: 560,
          easing: "cubic-bezier(.22,.8,.24,1)",
          pseudoElement: "::view-transition-new(root)",
        },
      );
    })
    .catch(() => {});
}

// 未手动选择主题时跟随系统
matchMedia("(prefers-color-scheme: dark)").addEventListener("change", (e) => {
  try {
    if (localStorage.getItem("theme")) return;
  } catch {
    /* ignore */
  }
  applyTheme(e.matches ? "dark" : "light");
});

/* ───────────── 全局筛选 ───────────── */

/** 用量概览 / 各家详情共享的节点筛选 */
export const machineFilter = signal("");

/* ───────────── 服务器时钟与节点心跳 ───────────── */

/** 服务器时间 − 本地时间（毫秒），倒计时与相对时间均以 Hub 为准 */
export const clockOffset = signal(0);
export const timezone = signal("America/New_York");
export const hubDate = signal("");

/** 每秒跳动一次，供倒计时 / 相对时间订阅 */
export const now = signal(Date.now());
let ticking = false;
export function startClock() {
  if (ticking) return;
  ticking = true;
  const tick = () => {
    now.value = Date.now();
    setTimeout(tick, 1000 - (Date.now() % 1000) + 5);
  };
  tick();
}

export const serverNow = computed(() => now.value + clockOffset.value);

export const nodes = signal<NodeInfo[]>([]);
export const nodesStale = signal(false);
export const nodesLoaded = signal(false);
/** Hub 托管的最新采集端版本（来自 /api/nodes） */
export const collectorLatest = signal<string | null>(null);

function versionParts(v: string) {
  return v.split(/[.+-]/).map((x) => (/^\d+$/.test(x) ? Number(x) : 0));
}

/** 节点的采集端是否落后于 Hub 托管的版本；旧版采集端不上报版本号，视为需要升级 */
export function collectorOutdated(version: string | null | undefined, latest: string | null) {
  if (!latest) return false;
  if (!version) return true;
  const a = versionParts(version);
  const b = versionParts(latest);
  for (let i = 0; i < Math.max(a.length, b.length); i++) {
    const d = (a[i] ?? 0) - (b[i] ?? 0);
    if (d) return d < 0;
  }
  return false;
}
let lastNodeTime = 0;

export function ingestNodes(list: NodeInfo[] | undefined, serverTime: string | undefined) {
  if (!list || !serverTime) return;
  const t = Date.parse(serverTime);
  if (!Number.isFinite(t) || t < lastNodeTime) return;
  lastNodeTime = t;
  clockOffset.value = t - Date.now();
  if (JSON.stringify(list) !== JSON.stringify(nodes.peek())) nodes.value = list;
  nodesLoaded.value = true;
}

/** 与 hub.node_list 相同的判定，按本地时钟每秒推进 */
export function liveStatus(n: NodeInfo, at: number): { status: NodeStatus; age: number | null } {
  if (!n.last_seen_at) return { status: "offline", age: null };
  const age = Math.max(0, (at - Date.parse(n.last_seen_at)) / 1000);
  const status: NodeStatus =
    age > n.offline_seconds ? "offline" : age >= n.normal_seconds ? "delayed" : "online";
  return { status, age };
}

let polling = false;
export async function pollNodes(blocked: () => boolean) {
  if (polling || document.hidden || blocked()) return;
  polling = true;
  try {
    const r = await api<NodesResponse>("nodes");
    ingestNodes(r.nodes, r.server_time);
    if (r.collector_latest) collectorLatest.value = r.collector_latest;
    nodesStale.value = false;
  } catch {
    nodesStale.value = true;
  } finally {
    polling = false;
  }
}

export const nodeNames = computed(() =>
  Object.fromEntries(nodes.value.map((n) => [n.machine_id, n.display_name])),
);
export const nodeOs = computed(() =>
  Object.fromEntries(nodes.value.map((n) => [n.machine_id, n.os])),
);

/** 分钟粒度的服务器时间：列表中的相对时间只需每分钟重渲染一次 */
export const minuteNow = computed(() => Math.floor(serverNow.value / 60000) * 60000);
