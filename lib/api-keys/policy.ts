/**
 * «גשר» — личные ключи доступа к API. Чистые функции без Next/сети: их
 * использует middleware (Edge) и экран выдачи ключей, и их легко тестировать.
 *
 * Ключ работает от имени сотрудника и с его правами (middleware выписывает
 * на один запрос обычную сессию этого человека). Здесь — ограничения ключа
 * СВЕРХ прав человека: что ключ не может сделать никогда, даже если сам
 * человек в системе это может.
 */

/** Префикс ключа — чтобы его было видно в логах и не спутать с другими токенами. */
export const API_KEY_PREFIX = 'csk_'

/** 32 случайных байта в base64url = 43 символа. */
const API_KEY_RE = /^csk_[A-Za-z0-9_-]{43}$/

/** Достать ключ из заголовка `Authorization: Bearer csk_…`. Не ключ → null. */
export function parseApiKey(authorization: string | null | undefined): string | null {
  if (!authorization) return null
  const m = /^Bearer\s+(\S+)$/i.exec(authorization.trim())
  if (!m) return null
  return API_KEY_RE.test(m[1]) ? m[1] : null
}

function toBase64Url(bytes: Uint8Array): string {
  let bin = ''
  for (const b of bytes) bin += String.fromCharCode(b)
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
}

/** Новый ключ: csk_ + 32 случайных байта. Показывается один раз, в базе — только хэш. */
export function generateApiKey(): string {
  const bytes = new Uint8Array(32)
  crypto.getRandomValues(bytes)
  return API_KEY_PREFIX + toBase64Url(bytes)
}

/** SHA-256 ключа в hex — то, что хранится в api_keys.key_hash. */
export async function hashApiKey(key: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(key))
  return [...new Uint8Array(digest)].map(b => b.toString(16).padStart(2, '0')).join('')
}

/** Видимая часть ключа для списка ключей: «csk_AbCd…». */
export function apiKeyDisplayPrefix(key: string): string {
  return key.slice(0, API_KEY_PREFIX.length + 4)
}

/**
 * Маршруты, которыми ключ С ПРАВОМ ДОБАВЛЕНИЯ может добавлять данные (POST).
 * Только добавление новых записей: посещаемость и оценки (по ключу — только
 * тем, у кого записи ещё нет: lib/api-keys/no-overwrite.ts), заметка к уроку,
 * отзыв о студентке, запись общения, случай отсутствия, новый контакт. Права
 * самого человека (может ли он вообще писать в этот урок/эту студентку)
 * проверяет маршрут.
 */
export const API_KEY_CREATE_ROUTES: readonly RegExp[] = [
  /^\/api\/education\/lessons\/[^/]+\/attendance$/,
  /^\/api\/education\/assessments\/[^/]+\/grades$/,
  /^\/api\/education\/lessons\/[^/]+\/notes$/,
  /^\/api\/education\/journeys\/[^/]+\/evaluations$/,
  /^\/api\/education\/journeys\/[^/]+\/communications$/,
  /^\/api\/education\/absences$/,
  /^\/api\/contacts$/,
]

/** Маршруты, недоступные ключу вообще (даже на чтение). */
const API_KEY_FORBIDDEN_PREFIXES = [
  '/api/settings/api-keys', // ключ не управляет ключами
  '/api/auth/',
  '/api/oauth-consent',     // ключ не выдаёт новых подключений
]

/** MCP-сервер «חיבור ל-Claude»: сам решает, что можно (lib/mcp/tools.ts). */
export const MCP_ENDPOINT = '/api/mcp'
/** То же, только чтение (ChatGPT на Plus/Pro): app/api/mcp/read. */
export const MCP_READ_ENDPOINT = '/api/mcp/read'

export type ApiKeyDecision =
  | { ok: true }
  | { ok: false; reason: 'not_api' | 'forbidden_route' | 'delete_forbidden' | 'read_only' | 'not_allowed_for_key' }

/** Можно ли выполнить этот запрос ключом. */
export function apiKeyRequestDecision(method: string, pathname: string, canWrite: boolean): ApiKeyDecision {
  if (!pathname.startsWith('/api/')) return { ok: false, reason: 'not_api' }
  if (API_KEY_FORBIDDEN_PREFIXES.some(p => pathname.startsWith(p))) return { ok: false, reason: 'forbidden_route' }

  const m = method.toUpperCase()
  if (m === 'GET' || m === 'HEAD' || m === 'OPTIONS') return { ok: true }
  // MCP работает POST'ом и для чтения. Что из этого пишет, решает сам MCP-сервер:
  // пишущие действия — только у ключа с добавлением, и только добавление.
  if (m === 'POST' && (pathname === MCP_ENDPOINT || pathname === MCP_READ_ENDPOINT)) return { ok: true }
  if (m === 'DELETE') return { ok: false, reason: 'delete_forbidden' }
  if (!canWrite) return { ok: false, reason: 'read_only' }
  if (m === 'POST' && API_KEY_CREATE_ROUTES.some(re => re.test(pathname))) return { ok: true }
  return { ok: false, reason: 'not_allowed_for_key' }
}
