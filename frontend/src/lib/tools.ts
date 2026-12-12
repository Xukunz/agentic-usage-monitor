import type { Agg, Tool } from "./types";

/** 界面顺序：导航、切换器、额度卡均按此排列 */
export const TOOLS: Tool[] = ["codex", "claude_code", "deepseek_harness", "antigravity"];

/**
 * 图表堆叠 / 分段顺序。相邻色对经 dataviz 校验器验证（浅色 #FFF、深色 #13161F 两种表面）：
 * 色盲模拟 ΔE ≥ 20、常规视觉 ΔE ≥ 24。按界面顺序堆叠会让钴蓝与星云紫、
 * 翡翠绿与陶土橙相邻，在红绿 / 蓝紫色觉缺陷下几乎无法区分。
 */
export const CHART_ORDER: Tool[] = ["codex", "deepseek_harness", "claude_code", "antigravity"];

export const QUOTA_TOOLS: Tool[] = ["codex", "claude_code", "antigravity"];

export interface ToolMeta {
  name: string;
  short: string;
  vendor: string;
  color: string;
  icon: "codex" | "claude" | "deepseek" | "antigravity";
}

export const TOOL_META: Record<Tool, ToolMeta> = {
  codex: { name: "Codex", short: "Codex", vendor: "OpenAI", color: "var(--codex)", icon: "codex" },
  claude_code: {
    name: "Claude Code",
    short: "Claude",
    vendor: "Anthropic",
    color: "var(--claude)",
    icon: "claude",
  },
  deepseek_harness: {
    name: "DeepSeek Harness",
    short: "DeepSeek",
    vendor: "DeepSeek",
    color: "var(--deepseek)",
    icon: "deepseek",
  },
  antigravity: {
    name: "Antigravity",
    short: "Antigravity",
    vendor: "Google",
    color: "var(--agy)",
    icon: "antigravity",
  },
};

export const isTool = (v: string): v is Tool => (TOOLS as string[]).includes(v);

export const toolName = (t: string) => (isTool(t) ? TOOL_META[t].name : t);

/** Antigravity 额度组 → 展示名 */
export function poolLabel(name: string): string {
  const n = name.toLowerCase();
  if (n === "gemini models") return "Gemini";
  if (n === "claude and gpt models") return "Claude / GPT";
  return name || "账号额度";
}

/** 按模型名推断所属家族，用于全局模型分布的色标（颜色跟随实体，不随排名变化） */
export function modelFamily(model: string): Tool | null {
  const m = model.toLowerCase();
  if (/^(gpt|o\d|codex|chatgpt|openai)/.test(m)) return "codex";
  if (/^(claude|anthropic)/.test(m) || m === "<synthetic>") return "claude_code";
  if (/^(gemini|orchestrator|google)/.test(m)) return "antigravity";
  if (/^(deepseek|v4|mimo)/.test(m)) return "deepseek_harness";
  return null;
}

/** 模型占比专用分类色（dataviz 参考色板，8 槽固定顺序，校验通过；第 9 个起并入「其他」） */
export const MODEL_SLOTS = [
  "var(--m1)",
  "var(--m2)",
  "var(--m3)",
  "var(--m4)",
  "var(--m5)",
  "var(--m6)",
  "var(--m7)",
  "var(--m8)",
];

const modelSlotMemo = new Map<string, Map<string, number>>();

/**
 * 同一工具内模型 → 色槽的稳定分配：首次见到时按当时的排名落位，之后切换节点筛选也不重新着色。
 */
export function modelSlot(tool: string, ranked: string[]): Map<string, number> {
  let memo = modelSlotMemo.get(tool);
  if (!memo) {
    memo = new Map();
    modelSlotMemo.set(tool, memo);
  }
  for (const name of ranked) {
    if (memo.has(name)) continue;
    const used = new Set(memo.values());
    let slot = 0;
    while (used.has(slot) && slot < MODEL_SLOTS.length) slot++;
    memo.set(name, slot < MODEL_SLOTS.length ? slot : -1);
  }
  return memo;
}

export function emptyAgg(): Agg {
  return {
    tokens: 0,
    cost_usd: 0,
    unpriced: 0,
    events: 0,
    saved: 0,
    off_peak: 0,
    peak: 0,
    input_tokens: 0,
    output_tokens: 0,
    cache_read_tokens: 0,
    cache_write_tokens: 0,
  };
}

export function addAgg(a: Agg, b: Partial<Agg> | undefined): Agg {
  if (!b) return a;
  for (const k of Object.keys(a) as (keyof Agg)[]) a[k] += b[k] ?? 0;
  return a;
}

/** README：命中率 = 缓存读 /（输入 + 缓存读 + 缓存写） */
export function hitRate(a: Pick<Agg, "input_tokens" | "cache_read_tokens" | "cache_write_tokens">) {
  const base = a.input_tokens + a.cache_read_tokens + a.cache_write_tokens;
  return base ? a.cache_read_tokens / base : 0;
}

/** README：节省率 = 谷时节省 / 全部峰谷事件按峰价计算的费用 */
export function savingRate(a: Pick<Agg, "saved" | "off_peak" | "peak">) {
  const base = 2 * a.off_peak + a.peak;
  return base ? a.saved / base : 0;
}

export const TOKEN_PARTS = [
  { key: "input_tokens", label: "输入" },
  { key: "output_tokens", label: "输出" },
  { key: "cache_read_tokens", label: "缓存读" },
  { key: "cache_write_tokens", label: "缓存写" },
] as const;
