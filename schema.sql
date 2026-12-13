PRAGMA journal_mode=WAL;
CREATE TABLE IF NOT EXISTS usage_events(
 id TEXT PRIMARY KEY, tool TEXT, machine_id TEXT, session_id TEXT, event_id TEXT,
 project_name TEXT, model TEXT, timestamp TEXT, input_tokens INTEGER, output_tokens INTEGER,
 cache_read_tokens INTEGER, cache_write_tokens INTEGER, pricing_tier TEXT, cost_usd REAL,
 duration_ms REAL);
CREATE INDEX IF NOT EXISTS by_tool ON usage_events(tool,timestamp);
CREATE INDEX IF NOT EXISTS by_session ON usage_events(session_id);
CREATE INDEX IF NOT EXISTS by_time ON usage_events(timestamp);
CREATE INDEX IF NOT EXISTS by_model ON usage_events(model);
CREATE TABLE IF NOT EXISTS quota_snapshots(
 id TEXT PRIMARY KEY,tool TEXT,machine_id TEXT,recorded_at TEXT,
 window_5h_used_pct REAL,window_5h_resets_at TEXT,window_7d_used_pct REAL,window_7d_resets_at TEXT,quota_group TEXT NOT NULL DEFAULT '');
CREATE INDEX IF NOT EXISTS latest ON quota_snapshots(tool,recorded_at DESC);
CREATE TABLE IF NOT EXISTS agent_heartbeats(machine_id TEXT PRIMARY KEY,os TEXT,last_seen_at TEXT,last_sync_count INTEGER,status TEXT);
CREATE TABLE IF NOT EXISTS settings(key TEXT PRIMARY KEY,value REAL);
CREATE INDEX IF NOT EXISTS claude_by_message ON usage_events(event_id) WHERE tool='claude_code';
CREATE INDEX IF NOT EXISTS by_machine ON usage_events(machine_id);
CREATE TABLE IF NOT EXISTS agent_intervals(machine_id TEXT PRIMARY KEY, seconds INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS subscription_plans(
 id INTEGER PRIMARY KEY AUTOINCREMENT, tool TEXT NOT NULL, plan_name TEXT NOT NULL,
 monthly_fee_usd REAL NOT NULL DEFAULT 0, effective_from TEXT NOT NULL, note TEXT NOT NULL DEFAULT '',
 created_at TEXT NOT NULL, UNIQUE(tool, effective_from));
CREATE TABLE IF NOT EXISTS leaderboard_config(
 id INTEGER PRIMARY KEY CHECK (id = 1), enabled INTEGER NOT NULL DEFAULT 0,
 mode TEXT NOT NULL DEFAULT 'host' CHECK (mode IN ('host','client')), peer_id TEXT NOT NULL,
 display_name TEXT NOT NULL, room_token TEXT NOT NULL DEFAULT '', remote_hub_url TEXT NOT NULL DEFAULT '',
 sync_interval_sec INTEGER NOT NULL DEFAULT 300, share_roi INTEGER NOT NULL DEFAULT 1,
 last_sync_at TEXT, last_sync_ok INTEGER, last_sync_error TEXT, updated_at TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS leaderboard_entries(
 peer_id TEXT NOT NULL, month TEXT NOT NULL, display_name TEXT NOT NULL, is_self INTEGER NOT NULL DEFAULT 0,
 total_cost_usd REAL NOT NULL DEFAULT 0, total_tokens INTEGER NOT NULL DEFAULT 0, by_tool_json TEXT NOT NULL DEFAULT '{}',
 monthly_fee_usd REAL, roi REAL, updated_at TEXT NOT NULL, PRIMARY KEY(peer_id, month));
CREATE INDEX IF NOT EXISTS leaderboard_by_month ON leaderboard_entries(month);
