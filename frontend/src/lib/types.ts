export type Tool = "codex" | "claude_code" | "deepseek_harness" | "antigravity";

/** hub.py empty() / add() 产生的聚合桶 */
export interface Agg {
  tokens: number;
  cost_usd: number;
  unpriced: number;
  events: number;
  saved: number;
  off_peak: number;
  peak: number;
  input_tokens: number;
  output_tokens: number;
  cache_read_tokens: number;
  cache_write_tokens: number;
}

export type NodeStatus = "online" | "delayed" | "offline";

export interface NodeInfo {
  machine_id: string;
  display_name: string;
  os: string | null;
  last_seen_at: string | null;
  last_sync_count: number;
  event_count: number;
  sync_seconds: number;
  normal_seconds: number;
  offline_seconds: number;
  status: NodeStatus;
}

export interface NodesResponse {
  nodes: NodeInfo[];
  server_time: string;
}

export interface QuotaWindow {
  used_percent: number;
  resets_at: string | null;
  expired: boolean;
  cost_usd: number | null;
  unpriced: number;
  estimated: number | null;
}

export interface QuotaGroup {
  name: string;
  "5h"?: QuotaWindow;
  "7d"?: QuotaWindow;
}

export interface ToolQuota {
  recorded_at: string;
  machine_id: string;
  name?: string;
  "5h"?: QuotaWindow;
  "7d"?: QuotaWindow;
  groups?: QuotaGroup[];
}

export interface Summary {
  timezone: string;
  date: string;
  total: Agg;
  today: Agg;
  month: Agg;
  daily: Record<string, Agg>;
  monthly: Record<string, Agg>;
  tool: Record<string, Agg>;
  machine_id: Record<string, Agg>;
  model: Record<string, Agg>;
  quota_month: Record<string, { cost_usd: number; unpriced: number }>;
  quotas: Partial<Record<Tool, ToolQuota>>;
  refresh_at: number;
  nodes: NodeInfo[];
  server_time: string;
}

export interface WindowRecord {
  starts_at: string;
  resets_at: string;
  recorded_at: string;
  used_percent: number;
  cost_usd: number;
  unpriced: number;
  events: number;
  current: boolean;
  clipped: boolean;
  estimated: number | null;
}

export interface WindowHistory {
  records: WindowRecord[];
  count: number;
  cost_usd: number;
  average: number | null;
  unpriced: number;
  estimated_count: number;
  estimated_total: number | null;
  estimated_average: number | null;
}

export interface SubGroup {
  name: string;
  cost_usd: number;
  unpriced: number;
  "5h": WindowHistory;
  "7d": WindowHistory;
}

export interface Subscription {
  day: number;
  start: string;
  end: string;
  next_reset: string;
  total: Agg;
  groups: SubGroup[];
  tiers: Record<string, Agg>;
}

export interface Detail {
  selected_tool: Tool;
  date: string;
  timezone: string;
  total: Agg;
  daily: Record<string, Agg>;
  weekly: Record<string, Agg>;
  monthly: Record<string, Agg>;
  model: Record<string, Agg>;
  week_start: string;
  week_end: string;
  today: Agg;
  week: Agg;
  month: Agg;
  subscription: Subscription;
  quotas: Partial<Record<Tool, ToolQuota>>;
  refresh_at: number;
  server_time: string;
  nodes: NodeInfo[];
}

export interface SessionRow extends Agg {
  tool: Tool;
  session_id: string;
  machine_id: string;
  model: string;
  project_name: string;
  timestamp: string;
  tiers: string[];
  hit_rate: number;
}

export interface EventRow {
  id: string;
  tool: Tool;
  machine_id: string;
  session_id: string;
  event_id: string;
  project_name: string;
  model: string;
  timestamp: string;
  input_tokens: number;
  output_tokens: number;
  cache_read_tokens: number;
  cache_write_tokens: number;
  pricing_tier: string;
  cost_usd: number | null;
}

export interface PriceEntry {
  model_pattern: string;
  source: string;
  alias: string | null;
  input_per_1m: number | null;
  output_per_1m: number | null;
  cache_read_per_1m: number | null;
  cache_write_per_1m: number | null;
  supports_peak_pricing: number | boolean;
  updated_at: string;
}

export interface PricingResponse {
  prices: Record<string, PriceEntry>;
  models: string[];
}

export interface PriceUpdate {
  model_pattern: string;
  alias: string | null;
  supports_peak_pricing: boolean;
  input_per_1m?: number;
  output_per_1m?: number;
  cache_read_per_1m?: number;
  cache_write_per_1m?: number;
}

/* ───────────── 订阅档位与历史订阅月（GET tools/{tool}/subscription） ───────────── */

export interface Plan {
  id: number;
  tool: Tool;
  plan_name: string;
  monthly_fee_usd: number;
  effective_from: string;
  note: string;
  created_at: string;
}

export type WindowKey = "5h" | "7d";

export interface WindowStats {
  windows: number;
  samples: number;
  normalized_samples: number;
  median: number | null;
  mean: number | null;
  per_dollar: number | null;
  per_20: number | null;
  mom: number | null;
  mom_base: string | null;
  nerf_warning: boolean;
}

export interface HistoryGroup {
  name: string;
  cost_usd: number;
  unpriced: number;
  "5h": WindowStats;
  "7d": WindowStats;
}

export interface HistoryMonth {
  start: string;
  end: string;
  next_reset: string;
  current: boolean;
  days: number;
  elapsed_ratio: number;
  plan: Plan | null;
  plan_assumed: boolean;
  plan_changes: Plan[];
  fee_usd: number;
  events: number;
  tokens: number;
  cost_usd: number;
  unpriced: number;
  roi: number | null;
  projected_roi: number | null;
  groups: HistoryGroup[];
  nerf_warning: boolean;
}

export interface CompareWindow {
  median: number | null;
  samples: number;
  normalized_samples: number;
  per_dollar: number | null;
  per_20: number | null;
  mom: number | null;
  nerf_warning: boolean;
  period_start: string;
  current: boolean;
}

export interface CompareRow {
  tool: Tool;
  plan: Plan | null;
  start: string;
  end: string;
  fee_usd: number;
  cost_usd: number;
  roi: number | null;
  projected_roi: number | null;
  elapsed_ratio: number;
  nerf_warning: boolean;
  groups: { name: string; "5h": CompareWindow | null; "7d": CompareWindow | null }[];
}

export interface SubscriptionView {
  tool: Tool;
  day: number;
  /** 按生效日期倒序 */
  plans: Plan[];
  current_plan: Plan | null;
  baseline_fee: number;
  nerf_threshold: number;
  min_samples: Record<WindowKey, number>;
  /** 订阅月倒序，第一项为当前订阅月 */
  months: HistoryMonth[];
  compare: CompareRow;
}
