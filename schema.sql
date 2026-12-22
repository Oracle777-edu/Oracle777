-- Схема таблиц миграции на D1. Использует собственный префикс mlp_ и НИЧЕГО не удаляет.
-- Существующие таблицы ml_registry_archive_v1 и ml_legacy_profiles_archive_v1 не затрагиваются.
-- В файле нет триггеров, поэтому его можно безопасно применять через wrangler d1 execute --file.

CREATE TABLE IF NOT EXISTS mlp_profiles (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL DEFAULT '',
  data_json TEXT NOT NULL DEFAULT '{}',
  original_json TEXT,               -- точная копия записи из снапшота (не меняется при PATCH/progress)
  original_sha256 TEXT,             -- SHA-256 hex от строки original_json
  revision INTEGER NOT NULL DEFAULT 1,
  claimed_at TEXT,                  -- NULL у перенесённых из TextDB, пока владелец не привязал их кодом
  xp_epoch TEXT NOT NULL DEFAULT '',-- ISO-время старта учёта XP после снапшота (защита от двойного начисления истории)
  xp_base INTEGER NOT NULL DEFAULT 0,
  progress_xp INTEGER NOT NULL DEFAULT 0,
  xp INTEGER NOT NULL DEFAULT 0,
  questions INTEGER NOT NULL DEFAULT 0,
  correct INTEGER NOT NULL DEFAULT 0,
  tests INTEGER NOT NULL DEFAULT 0,
  german_cards INTEGER NOT NULL DEFAULT 0,
  fsp_tests INTEGER NOT NULL DEFAULT 0,
  tasks_done INTEGER NOT NULL DEFAULT 0,
  accuracy INTEGER NOT NULL DEFAULT 0,
  level INTEGER NOT NULL DEFAULT 1,
  title TEXT NOT NULL DEFAULT 'Стажёр',
  tier TEXT NOT NULL DEFAULT 'bronze',
  day_key TEXT NOT NULL DEFAULT '',
  day_xp INTEGER NOT NULL DEFAULT 0,
  premium_until INTEGER NOT NULL DEFAULT 0, -- секунды Unix, авторитетно на сервере
  mock_until INTEGER NOT NULL DEFAULT 0,    -- секунды Unix, авторитетно на сервере
  premium_lifetime INTEGER NOT NULL DEFAULT 0,
  blocked INTEGER NOT NULL DEFAULT 0,
  intro_seen INTEGER NOT NULL DEFAULT 0,
  recovery_hash TEXT,               -- SHA-256 личного recoveryKey (меняется при каждом восстановлении)
  source TEXT NOT NULL DEFAULT 'new', -- 'legacy' | 'legacy-post' | 'new'
  last_sync_source TEXT NOT NULL DEFAULT 'import',
  last_seen TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

-- Ключи индекса строго совпадают с ORDER BY xp DESC, accuracy DESC, id ASC в /v1/leaderboard:
-- SQLite читает ровно LIMIT строк из индекса БЕЗ временного B-tree и БЕЗ полного сканирования таблицы
-- (иначе при 500–1000 профилях каждый опрос рейтинга съедал бы весь объём таблицы в rows_read лимита D1 Free).
CREATE INDEX IF NOT EXISTS idx_mlp_profiles_xp ON mlp_profiles(xp DESC, accuracy DESC, id ASC);
CREATE INDEX IF NOT EXISTS idx_mlp_profiles_last_seen ON mlp_profiles(last_seen DESC);

-- Секретные Bearer-токены устройств: в таблице ТОЛЬКО SHA-256(hex) токена.
CREATE TABLE IF NOT EXISTS mlp_tokens (
  token_hash TEXT PRIMARY KEY,
  profile_id TEXT NOT NULL REFERENCES mlp_profiles(id) ON DELETE CASCADE,
  label TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL,
  revoked_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_mlp_tokens_profile ON mlp_tokens(profile_id);

-- Одноразовые коды привязки и восстановления, выдаваемые админом: в таблице ТОЛЬКО SHA-256.
CREATE TABLE IF NOT EXISTS mlp_codes (
  code_hash TEXT PRIMARY KEY,
  profile_id TEXT NOT NULL REFERENCES mlp_profiles(id) ON DELETE CASCADE,
  purpose TEXT NOT NULL,            -- 'claim' | 'recover'
  expires_at INTEGER NOT NULL,      -- секунды Unix
  used_at TEXT,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_mlp_codes_profile ON mlp_codes(profile_id, purpose);

-- Журнал событий прогресса для идемпотентности: PK (profile_id, event_id) не даёт дважды начислить XP за один результат.
CREATE TABLE IF NOT EXISTS mlp_progress_events (
  profile_id TEXT NOT NULL REFERENCES mlp_profiles(id) ON DELETE CASCADE,
  event_id TEXT NOT NULL,
  kind TEXT NOT NULL DEFAULT 'activity',
  xp_delta INTEGER NOT NULL,
  attempts INTEGER NOT NULL DEFAULT 0,
  correct INTEGER NOT NULL DEFAULT 0,
  tests INTEGER NOT NULL DEFAULT 0,
  german_cards INTEGER NOT NULL DEFAULT 0,
  german_tests INTEGER NOT NULL DEFAULT 0,
  fsp_tests INTEGER NOT NULL DEFAULT 0,
  tasks_done INTEGER NOT NULL DEFAULT 0,
  occurred_at TEXT,
  received_day TEXT NOT NULL,
  created_at TEXT NOT NULL,
  applied INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (profile_id, event_id)
) WITHOUT ROWID;

CREATE INDEX IF NOT EXISTS idx_mlp_progress_unapplied ON mlp_progress_events(profile_id, applied);

-- Неизменяемые снимки из TextDB (бэкапы). В legacy-таблицы архива из прошлых CI не пишем.
CREATE TABLE IF NOT EXISTS mlp_snapshots (
  snapshot_id TEXT PRIMARY KEY,
  source_url TEXT NOT NULL,
  sha256 TEXT NOT NULL,
  byte_size INTEGER NOT NULL,
  profile_count INTEGER NOT NULL,
  registry_json TEXT NOT NULL,     -- точный текст ответа TextDB (байт-в-байт JSON тела)
  created_at TEXT NOT NULL,
  note TEXT NOT NULL DEFAULT ''
);

-- Прошлое импортированное состояние каждой записи из TextDB (база для 3-way слияния старых вкладок).
CREATE TABLE IF NOT EXISTS mlp_legacy_sync (
  profile_id TEXT PRIMARY KEY,
  last_json TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

-- Второстепенные легаси-документы TextDB (заявки на оплату, реквизиты, объявления, гранты,
-- визиты/фидбеки устройств), переехавшие в D1 после закрытия второго облака.
-- Значение — JSON-документ целиком (как в TextDB /api/data/<key>).
CREATE TABLE IF NOT EXISTS mlp_kv (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS mlp_config (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);

INSERT OR IGNORE INTO mlp_config(key, value) VALUES ('cutover_state', 'pre');
INSERT OR IGNORE INTO mlp_config(key, value) VALUES ('legacy_bridge_enabled', '0');
