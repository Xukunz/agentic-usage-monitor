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
  /** 采集端版本；旧版采集端不上报，为 null */
  collector_version?: string | null;
}

export interface NodesResponse {
  nodes: NodeInfo[];
  server_time: string;
  /** Hub 托管的最新采集端版本 */
  collector_latest?: string;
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

/* ───────────── 模型生成速率（hub.SpeedAcc） ───────────── */

export interface SpeedRow {
  tool: Tool;
  model: string;
  /** 加权平均：Σ输出 Token ÷ Σ耗时（秒） */
  rate: number;
  /** 有效轮次单轮速率的中位数 */
  median: number;
  samples: number;
  output_tokens: number;
  seconds: number;
}

export interface SpeedStats {
  models: SpeedRow[];
  min_output_tokens: number;
  rate_range: [number, number];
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
  speed?: SpeedStats;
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
  /** 按量计费（如 DeepSeek Harness）：没有订阅刷新日与档位，按自然月统计 */
  metered: boolean;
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
  speed?: SpeedStats;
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
  /** 单轮生成耗时（请求发出 → 响应完成，毫秒）；旧日志或旧采集端为 null */
  duration_ms?: number | null;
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
  /** 全局基准定价只有管理员可以修改与重算 */
  editable: boolean;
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
  samples: number;
  normalized_samples: number;
  median: number | null;
  mean: number | null;
  per_dollar: number | null;
  per_20: number | null;
  /** 标准样本 / 近似样本（含差分推算）数 */
  standard: number;
  approx: number;
  mom: number | null;
  mom_base: string | null;
  nerf_warning: boolean;
}

/** 订阅月内的窗口统计：默认剔除异常窗口，all 为包含异常的对照 */
export interface MonthWindowStats extends WindowStats {
  windows: number;
  excluded: number;
  anomalies: number;
  all: WindowStats;
}

export type EstimationMode = "standard" | "approx" | "delta_approx";
export type AnomalyType = "mid_window_reset" | "outlier";

export interface HistoryWindow {
  start: string;
  /** 实际结束时刻（中途重置时早于 reset） */
  end: string;
  reset: string;
  current: boolean;
  day: string;
  used_percent: number | null;
  snapshots: number;
  fee_usd: number;
  cost_usd: number | null;
  events: number;
  unpriced: number;
  value: number | null;
  per_dollar: number | null;
  per_20: number | null;
  estimation_mode: EstimationMode | null;
  basis: string | null;
  delta: { from: string; to: string; pct: number } | null;
  anomaly_type: AnomalyType | null;
  anomaly_reason: string | null;
  excluded: boolean;
}

export interface PointStats {
  value: number;
  per_dollar: number | null;
  per_20: number | null;
  mode: EstimationMode;
  samples: number;
  total: number;
  standard: number;
  anomalies: number;
  /** 默认视图里这一点只有被剔除的异常窗口，仅作展示 */
  ghost?: boolean;
}

export interface SeriesPoint {
  /** 5h：YYYY-MM-DD；7d：窗口开始时刻 */
  key: string;
  windows: HistoryWindow[];
  clean: PointStats | null;
  all: PointStats | null;
}

export interface Level {
  value: number | null;
  per_dollar: number | null;
  per_20: number | null;
}

export interface Trend {
  recent: number;
  prior: number;
  since: string | null;
  recent_value: Level;
  baseline: Level;
  change: number | null;
  nerf_warning: boolean;
  low_sample: boolean;
}

export interface Series {
  points: SeriesPoint[];
  trend: { clean: Trend; all: Trend };
  windows: number;
  valued: number;
  standard: number;
  approx: number;
  resets: number;
  outliers: number;
  excluded: number;
}

export interface GranularGroup {
  name: string;
  "5h": Series;
  "7d": Series;
}

export interface WindowRules {
  standard_pct: number;
  approx_pct: Record<WindowKey, number>;
  priced_ratio: number;
  delta_pct: number;
  reset_drop: number;
  outlier_band: [number, number];
  outlier_min: number;
  recent: Record<WindowKey, [number, number]>;
  low_sample: number;
  nerf_threshold: number;
}

export interface HistoryGroup {
  name: string;
  cost_usd: number;
  unpriced: number;
  "5h": MonthWindowStats;
  "7d": MonthWindowStats;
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
  nerf_warning_all: boolean;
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
  trend: Trend;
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
  metered: boolean;
  /** 按生效日期倒序 */
  plans: Plan[];
  current_plan: Plan | null;
  baseline_fee: number;
  nerf_threshold: number;
  min_samples: Record<WindowKey, number>;
  rules: WindowRules;
  /** 订阅月倒序，第一项为当前订阅月 */
  months: HistoryMonth[];
  /** 细粒度序列：5h 按天、周按每个 7d 窗口 */
  granular: GranularGroup[];
  compare: CompareRow;
}

/* ───────────── 账号 ───────────── */

export type Role = "admin" | "user";

export interface User {
  id: number;
  username: string;
  display_name: string;
  role: Role;
  show_in_leaderboard: boolean;
  share_roi: boolean;
  created_at: string;
}

export interface MeResponse {
  user: User;
  via: "session" | "api_key";
  /** 管理员仍在使用自动生成的初始密码 */
  initial_password: boolean;
}

export interface AdminUser extends User {
  events: number;
  last_event_at: string | null;
  nodes: number;
  last_seen_at: string | null;
}

export type InviteStatus = "open" | "used" | "expired";

export interface Invite {
  code: string;
  created_at: string;
  expires_at: string | null;
  used_at: string | null;
  used_by: string | null;
  created_by: string | null;
  status: InviteStatus;
}

/* ───────────── 站内排行榜 ───────────── */

export type LbSort = "cost" | "roi" | "tokens";
export type LbTool = "all" | Tool;

export interface LbToolUsage {
  cost_usd: number;
  tokens: number;
}

export interface LbEntry {
  /** 成员标识的不可逆短哈希，仅作列表 key */
  key: string;
  display_name: string;
  month: string;
  total_cost_usd: number;
  total_tokens: number;
  by_tool: Partial<Record<Tool, LbToolUsage>>;
  monthly_fee_usd: number | null;
  roi: number | null;
  /** 最近一次采集端心跳 */
  updated_at: string | null;
  /** 该月最后一条用量记录 */
  last_active_at: string | null;
  /** 当前排序口径下的数值；未参与排名时为 null */
  value: number | null;
  rank: number | null;
  gap_to_first?: number;
  /** 好友观看页没有「我」 */
  is_me?: boolean;
  gap_to_self?: number | null;
}

export interface LeaderboardView {
  month: string;
  current_month: string;
  months: string[];
  sort: LbSort;
  tool: LbTool;
  members: number;
  entries: LbEntry[];
  unranked: LbEntry[];
  me: { display_name: string; listed: boolean; share_roi: boolean };
  /** 好友免登录观看链接，仅管理员可见 */
  board: { enabled: boolean; token: string | null } | null;
  server_time: string;
  timezone: string;
}

/* ───────────── 好友免登录只读榜单（GET leaderboard/public，凭观看密钥） ───────────── */

export interface PublicBoard {
  month: string;
  current_month: string;
  months: string[];
  sort: LbSort;
  tool: LbTool;
  members: number;
  entries: LbEntry[];
  unranked: LbEntry[];
  server_time: string;
}
