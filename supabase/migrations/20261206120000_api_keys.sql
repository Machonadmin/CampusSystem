-- ═════════════════════════════════════════════════════════════════════
-- «גשר» — личные ключи доступа к API (решение владельца 2026-12-05).
--
-- Ключ выдаётся superadmin'ом конкретному сотруднику (человеку с учётной
-- записью). Запрос с заголовком `Authorization: Bearer <ключ>` работает
-- ОТ ИМЕНИ этого сотрудника и с ЕГО текущими правами — ровно то, что он видит
-- в системе. Ограничения ключа сверх прав человека (middleware.ts,
-- lib/api-keys/policy.ts):
--   • только /api/**, без страниц;
--   • удаление запрещено всегда;
--   • ключ «только чтение» — только GET;
--   • ключ с правом добавления — ещё и добавление по белому списку маршрутов;
--   • роль superadmin в сессии ключа не действует.
--
-- В базе хранится только SHA-256 ключа, сам ключ показывается один раз при
-- создании. Ключ отзывается (revoked_at) — строка не удаляется, чтобы журнал
-- запросов сохранял, чьим ключом что делали.
--
-- Идемпотентно. Применять ВРУЧНУЮ через Supabase Dashboard SQL Editor.
-- ═════════════════════════════════════════════════════════════════════

CREATE TABLE IF NOT EXISTS api_keys (
  id            UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  person_id     UUID NOT NULL REFERENCES persons(id) ON DELETE CASCADE,
  label         TEXT NOT NULL CHECK (char_length(btrim(label)) BETWEEN 1 AND 200),
  key_hash      TEXT NOT NULL UNIQUE CHECK (key_hash ~ '^[0-9a-f]{64}$'),
  key_prefix    TEXT NOT NULL,
  can_write     BOOLEAN NOT NULL DEFAULT false,
  expires_at    TIMESTAMPTZ,
  revoked_at    TIMESTAMPTZ,
  revoked_by    UUID REFERENCES persons(id) ON DELETE SET NULL,
  last_used_at  TIMESTAMPTZ,
  created_by    UUID REFERENCES persons(id) ON DELETE SET NULL,
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS api_keys_person_idx ON api_keys(person_id);

-- Журнал запросов по ключам: что и когда вызывали. Изменения данных при этом
-- пишутся и в audit_log (автор = сотрудник ключа), как обычно.
CREATE TABLE IF NOT EXISTS api_key_requests (
  id          BIGSERIAL PRIMARY KEY,
  key_id      UUID NOT NULL REFERENCES api_keys(id) ON DELETE CASCADE,
  method      TEXT NOT NULL,
  path        TEXT NOT NULL,
  allowed     BOOLEAN NOT NULL,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS api_key_requests_key_idx ON api_key_requests(key_id, created_at DESC);

ALTER TABLE api_keys         ENABLE ROW LEVEL SECURITY;
ALTER TABLE api_key_requests ENABLE ROW LEVEL SECURITY;
