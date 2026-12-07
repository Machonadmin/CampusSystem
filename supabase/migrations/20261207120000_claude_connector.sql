-- ═════════════════════════════════════════════════════════════════════
-- «חיבור ל-Claude» — мост для обычного сотрудника (решение владельца 2026-12-07).
--
-- Сотрудник добавляет в Claude «מחבר» (custom connector) с адресом системы,
-- входит своим обычным логином и паролем (OAuth) и дальше работает с данными
-- из чата. Под капотом это тот же «גשר» (api_keys, 20261206120000): каждое
-- подключение — одна строка api_keys с kind='claude'. Ключ доступа живёт час
-- и обновляется по refresh-токену (до 30 дней без использования). Отзыв
-- строки на экране «מפתחות גישה» обрывает подключение сразу.
--
-- Что делает миграция:
--   1. api_keys: вид ключа, клиент OAuth, refresh-токен.
--   2. oauth_clients — зарегистрированные клиенты (Claude регистрируется сам).
--   3. oauth_codes — одноразовые коды входа (10 минут).
--   4. Право claude.connect («חיבור ל-Claude») и раздел на экране «אבטחת מידע».
--      По умолчанию его нет НИ У КОГО; владелец выдаёт людям сам.
--
-- Идемпотентно. Применять ВРУЧНУЮ через Supabase Dashboard SQL Editor.
-- ═════════════════════════════════════════════════════════════════════

-- ── 1. api_keys ──────────────────────────────────────────────────────────────
ALTER TABLE api_keys ADD COLUMN IF NOT EXISTS kind TEXT NOT NULL DEFAULT 'key';
ALTER TABLE api_keys ADD COLUMN IF NOT EXISTS oauth_client_id TEXT;
ALTER TABLE api_keys ADD COLUMN IF NOT EXISTS refresh_hash TEXT;
ALTER TABLE api_keys ADD COLUMN IF NOT EXISTS refresh_expires_at TIMESTAMPTZ;

DO $$ BEGIN
  ALTER TABLE api_keys ADD CONSTRAINT api_keys_kind_check CHECK (kind IN ('key', 'claude'));
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

CREATE UNIQUE INDEX IF NOT EXISTS api_keys_refresh_hash_idx ON api_keys(refresh_hash) WHERE refresh_hash IS NOT NULL;

-- ── 2. Клиенты OAuth ─────────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS oauth_clients (
  client_id      TEXT PRIMARY KEY,
  client_name    TEXT,
  redirect_uris  TEXT[] NOT NULL,
  created_at     TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- ── 3. Одноразовые коды входа ────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS oauth_codes (
  code_hash       TEXT PRIMARY KEY,
  client_id       TEXT NOT NULL REFERENCES oauth_clients(client_id) ON DELETE CASCADE,
  person_id       UUID NOT NULL REFERENCES persons(id) ON DELETE CASCADE,
  redirect_uri    TEXT NOT NULL,
  code_challenge  TEXT NOT NULL,
  expires_at      TIMESTAMPTZ NOT NULL,
  used_at         TIMESTAMPTZ,
  created_at      TIMESTAMPTZ NOT NULL DEFAULT now()
);

ALTER TABLE oauth_clients ENABLE ROW LEVEL SECURITY;
ALTER TABLE oauth_codes   ENABLE ROW LEVEL SECURITY;

-- ── 4. Право «חיבור ל-Claude» ────────────────────────────────────────────────
INSERT INTO module_privileges (
  module, privilege_code, privilege_name, sort_order,
  name_he, name_ru, name_en,
  description_he, description_ru, description_en,
  level, risk, allowed_scopes
) VALUES (
  'claude', 'connect', 'Подключение Claude к системе', 0,
  'חיבור ל-Claude',
  'Подключение к Claude',
  'Connect to Claude',
  'העובד יכול לחבר את Claude למערכת עם השם והסיסמה שלו, ולעבוד בצ''אט: לראות את מה שהוא רואה במערכת ולהוסיף נוכחות, ציונים והערות. מחיקה ושינוי של רשומה קיימת לא אפשריים. כשההרשאה נלקחת, החיבור מפסיק לעבוד תוך שעה לכל היותר.',
  'Сотрудник может подключить Claude к системе своим логином и работать в чате: видеть то, что он видит в системе, и добавлять посещаемость, оценки и заметки. Удалять и менять существующие записи нельзя. Если право снять, подключение перестаёт работать не позже чем через час.',
  'The employee can connect Claude to the system with their own login and work in chat: see what they see in the system and add attendance, grades and notes. Deleting or changing existing records is not possible. When the permission is removed, the connection stops working within an hour.',
  'view', 'sensitive', ARRAY['all']
)
ON CONFLICT (module, privilege_code) DO NOTHING;

INSERT INTO security_tree_nodes (
  name_he, name_ru, name_en,
  description_he, description_ru, description_en,
  module_code, color, sort_order
)
SELECT
  'חיבור ל-Claude', 'Подключение к Claude', 'Connect to Claude',
  'עבודה עם נתוני המערכת מתוך צ''אט עם Claude, בשם העובד ועם ההרשאות שלו.',
  'Работа с данными системы из чата с Claude, от имени сотрудника и с его правами.',
  'Working with the system''s data from a chat with Claude, as the employee and with their permissions.',
  'claude', 'var(--accent)', 0
WHERE NOT EXISTS (
  SELECT 1 FROM security_tree_nodes WHERE module_code = 'claude' AND parent_id IS NULL
);

INSERT INTO security_tree_items (node_id, module, privilege_code, sort_order)
SELECT n.id, mp.module, mp.privilege_code, COALESCE(mp.sort_order, 0)
  FROM module_privileges mp
  JOIN security_tree_nodes n ON n.module_code = 'claude' AND n.parent_id IS NULL
 WHERE mp.module = 'claude'
ON CONFLICT (module, privilege_code) DO UPDATE SET node_id = EXCLUDED.node_id;

-- Самопроверка.
DO $$
DECLARE in_catalog INT; in_tree INT;
BEGIN
  SELECT count(*) INTO in_catalog FROM module_privileges WHERE module = 'claude' AND privilege_code = 'connect';
  SELECT count(*) INTO in_tree
    FROM security_tree_items i JOIN security_tree_nodes n ON n.id = i.node_id
   WHERE n.module_code = 'claude' AND i.module = 'claude' AND i.privilege_code = 'connect';
  IF in_catalog <> 1 OR in_tree <> 1 THEN
    RAISE EXCEPTION 'Право claude.connect не на месте: в каталоге %, в разделе %.', in_catalog, in_tree;
  END IF;
END $$;
