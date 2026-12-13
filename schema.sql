PRAGMA journal_mode=WAL;
-- 账号：id=1 为初始管理员；旧版单用户库升级时，全部历史数据都归到 id=1
CREATE TABLE IF NOT EXISTS users(
 id INTEGER PRIMARY KEY AUTOINCREMENT, username TEXT NOT NULL UNIQUE COLLATE NOCASE, display_name TEXT NOT NULL,
 password_hash TEXT NOT NULL, role TEXT NOT NULL DEFAULT 'user' CHECK (role IN ('admin','user')),
 ingest_token TEXT NOT NULL UNIQUE, show_in_leaderboard INTEGER NOT NULL DEFAULT 1, share_roi INTEGER NOT NULL DEFAULT 1,
 created_at TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS user_sessions(
 session_token_hash TEXT PRIMARY KEY, user_id INTEGER NOT NULL, expires_at TEXT NOT NULL, created_at TEXT NOT NULL);
CREATE INDEX IF NOT EXISTS sessions_by_user ON user_sessions(user_id);
CREATE TABLE IF NOT EXISTS invite_codes(
 code TEXT PRIMARY KEY, created_by INTEGER NOT NULL, used_by INTEGER, used_at TEXT, expires_at TEXT, created_at TEXT NOT NULL);
-- 个人数据：每行都带 user_id，所有读写都按当前用户过滤
CREATE TABLE IF NOT EXISTS usage_events(
 id TEXT PRIMARY KEY, tool TEXT, machine_id TEXT, session_id TEXT, event_id TEXT,
 project_name TEXT, model TEXT, timestamp TEXT, input_tokens INTEGER, output_tokens INTEGER,
 cache_read_tokens INTEGER, cache_write_tokens INTEGER, pricing_tier TEXT, cost_usd REAL,
 duration_ms REAL, user_id INTEGER NOT NULL DEFAULT 1);
CREATE INDEX IF NOT EXISTS by_user_tool ON usage_events(user_id,tool,timestamp);
CREATE INDEX IF NOT EXISTS by_user_time ON usage_events(user_id,timestamp);
CREATE INDEX IF NOT EXISTS by_user_session ON usage_events(user_id,session_id);
CREATE INDEX IF NOT EXISTS by_user_machine ON usage_events(user_id,machine_id);
CREATE INDEX IF NOT EXISTS by_time ON usage_events(timestamp);
CREATE INDEX IF NOT EXISTS by_model ON usage_events(model);
CREATE INDEX IF NOT EXISTS claude_by_user_message ON usage_events(user_id,event_id) WHERE tool='claude_code';
CREATE TABLE IF NOT EXISTS quota_snapshots(
 id TEXT PRIMARY KEY,tool TEXT,machine_id TEXT,recorded_at TEXT,
 window_5h_used_pct REAL,window_5h_resets_at TEXT,window_7d_used_pct REAL,window_7d_resets_at TEXT,quota_group TEXT NOT NULL DEFAULT '',
 user_id INTEGER NOT NULL DEFAULT 1);
CREATE INDEX IF NOT EXISTS quota_by_user ON quota_snapshots(user_id,tool,recorded_at DESC);
CREATE TABLE IF NOT EXISTS agent_heartbeats(
 user_id INTEGER NOT NULL DEFAULT 1, machine_id TEXT NOT NULL, os TEXT, last_seen_at TEXT, last_sync_count INTEGER, status TEXT,
 collector_version TEXT,
 PRIMARY KEY(user_id, machine_id));
CREATE TABLE IF NOT EXISTS agent_intervals(
 user_id INTEGER NOT NULL DEFAULT 1, machine_id TEXT NOT NULL, seconds INTEGER NOT NULL, PRIMARY KEY(user_id, machine_id));
-- 每个用户自己的设置（订阅刷新日、刷新额度请求时刻等）
CREATE TABLE IF NOT EXISTS settings(
 user_id INTEGER NOT NULL DEFAULT 1, key TEXT NOT NULL, value REAL, PRIMARY KEY(user_id, key));
CREATE TABLE IF NOT EXISTS subscription_plans(
 id INTEGER PRIMARY KEY AUTOINCREMENT, user_id INTEGER NOT NULL DEFAULT 1, tool TEXT NOT NULL, plan_name TEXT NOT NULL,
 monthly_fee_usd REAL NOT NULL DEFAULT 0, effective_from TEXT NOT NULL, note TEXT NOT NULL DEFAULT '',
 created_at TEXT NOT NULL, UNIQUE(user_id, tool, effective_from));
-- 站点级：好友免登录观看链接（enabled + room_token），peer_id 作为榜单匿名 key 的盐
CREATE TABLE IF NOT EXISTS leaderboard_config(
 id INTEGER PRIMARY KEY CHECK (id = 1), enabled INTEGER NOT NULL DEFAULT 0,
 mode TEXT NOT NULL DEFAULT 'host' CHECK (mode IN ('host','client')), peer_id TEXT NOT NULL,
 display_name TEXT NOT NULL, room_token TEXT NOT NULL DEFAULT '', remote_hub_url TEXT NOT NULL DEFAULT '',
 sync_interval_sec INTEGER NOT NULL DEFAULT 300, share_roi INTEGER NOT NULL DEFAULT 1,
 last_sync_at TEXT, last_sync_ok INTEGER, last_sync_error TEXT, updated_at TEXT NOT NULL);
