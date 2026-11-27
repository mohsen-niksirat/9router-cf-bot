-- 9Router CF Bot — Initial D1 Schema (SQLite)

CREATE TABLE IF NOT EXISTS users (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  tg_id INTEGER UNIQUE NOT NULL,
  name TEXT DEFAULT '',
  username TEXT DEFAULT '',
  active_combo_id INTEGER,
  active_key_id INTEGER,
  wizard_state TEXT DEFAULT 'idle',
  wizard_data TEXT,
  chat_session_active INTEGER DEFAULT 0,
  current_task_id TEXT,
  stream_mode INTEGER DEFAULT 1,
  created_at INTEGER DEFAULT (unixepoch())
);
CREATE INDEX IF NOT EXISTS idx_users_tg ON users(tg_id);

CREATE TABLE IF NOT EXISTS user_providers (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER NOT NULL,
  name TEXT NOT NULL,
  slug TEXT NOT NULL,
  base_url TEXT NOT NULL,
  default_model TEXT,
  models TEXT,
  is_builtin INTEGER DEFAULT 0,
  created_at INTEGER DEFAULT (unixepoch())
);
CREATE INDEX IF NOT EXISTS idx_prov_user ON user_providers(user_id);
CREATE INDEX IF NOT EXISTS idx_prov_slug ON user_providers(user_id, slug);

CREATE TABLE IF NOT EXISTS user_keys (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER NOT NULL,
  provider_slug TEXT NOT NULL,
  api_key_enc TEXT NOT NULL,
  label TEXT,
  status TEXT DEFAULT 'active',
  failure_count INTEGER DEFAULT 0,
  cooldown_until INTEGER DEFAULT 0,
  sort_order INTEGER DEFAULT 0,
  total_tokens INTEGER DEFAULT 0,
  last_used_at INTEGER DEFAULT 0,
  created_at INTEGER DEFAULT (unixepoch())
);
CREATE INDEX IF NOT EXISTS idx_keys_user ON user_keys(user_id);
CREATE INDEX IF NOT EXISTS idx_keys_prov ON user_keys(user_id, provider_slug, status);

CREATE TABLE IF NOT EXISTS combos (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER NOT NULL,
  name TEXT NOT NULL,
  provider_slugs TEXT NOT NULL,
  routing_policy TEXT DEFAULT 'fallback',
  model_overrides TEXT DEFAULT '{}',
  is_default INTEGER DEFAULT 0,
  created_at INTEGER DEFAULT (unixepoch())
);
CREATE INDEX IF NOT EXISTS idx_combos_user ON combos(user_id);

CREATE TABLE IF NOT EXISTS chat_history (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER NOT NULL,
  role TEXT NOT NULL,
  content TEXT NOT NULL,
  provider TEXT,
  model TEXT,
  tokens INTEGER DEFAULT 0,
  created_at INTEGER DEFAULT (unixepoch())
);
CREATE INDEX IF NOT EXISTS idx_hist_user_time ON chat_history(user_id, created_at, id);

CREATE TABLE IF NOT EXISTS token_usage (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER NOT NULL,
  key_id INTEGER,
  provider TEXT NOT NULL,
  model TEXT,
  prompt_tokens INTEGER DEFAULT 0,
  completion_tokens INTEGER DEFAULT 0,
  total_tokens INTEGER DEFAULT 0,
  created_at INTEGER DEFAULT (unixepoch())
);
CREATE INDEX IF NOT EXISTS idx_usage_user ON token_usage(user_id, created_at);

CREATE TABLE IF NOT EXISTS saved_prompts (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER NOT NULL,
  title TEXT NOT NULL,
  prompt TEXT NOT NULL,
  created_at INTEGER DEFAULT (unixepoch())
);
CREATE INDEX IF NOT EXISTS idx_prompts_user ON saved_prompts(user_id);

CREATE TABLE IF NOT EXISTS chat_sessions (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER NOT NULL,
  title TEXT NOT NULL,
  provider TEXT,
  model TEXT,
  task_id TEXT,
  combo_id INTEGER,
  key_id INTEGER,
  message_count INTEGER DEFAULT 0,
  messages_json TEXT,
  created_at INTEGER DEFAULT (unixepoch()),
  updated_at INTEGER DEFAULT (unixepoch())
);
CREATE INDEX IF NOT EXISTS idx_sessions_user ON chat_sessions(user_id, updated_at);

CREATE TABLE IF NOT EXISTS chat_claims (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER NOT NULL,
  fingerprint TEXT NOT NULL,
  created_at INTEGER DEFAULT (unixepoch())
);
CREATE INDEX IF NOT EXISTS idx_claim_user ON chat_claims(user_id, created_at);

CREATE TABLE IF NOT EXISTS media_group_buffer (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  media_group_id TEXT NOT NULL,
  user_id INTEGER NOT NULL,
  chat_id INTEGER NOT NULL,
  file_id TEXT NOT NULL,
  caption TEXT DEFAULT '',
  created_at INTEGER DEFAULT (unixepoch())
);
CREATE INDEX IF NOT EXISTS idx_mg_id ON media_group_buffer(media_group_id);

CREATE TABLE IF NOT EXISTS config (
  key TEXT PRIMARY KEY,
  value TEXT
);
