/**
 * «חיבור ל-Claude»: чистые функции OAuth 2.1 (без Next/сети). Сервер
 * авторизации живёт в самой системе: Claude регистрируется (DCR), сотрудник
 * входит своим логином на /oauth/authorize, Claude получает по коду (PKCE S256)
 * ключ доступа на час и refresh-токен. Ключ доступа — обычный ключ «גשר»
 * (csk_…, api_keys.kind='claude'), поэтому middleware проверяет его так же,
 * как любой ключ: права сотрудника, без удаления, только добавление.
 */

import { generateApiKey } from '@/lib/api-keys/policy'

/** Единственный scope: «работа с системой от имени сотрудника». */
export const OAUTH_SCOPE = 'campus'

export const ACCESS_TOKEN_TTL_S = 60 * 60          // ключ доступа — час
export const REFRESH_TOKEN_TTL_S = 30 * 24 * 3600  // без использования — 30 дней
export const AUTH_CODE_TTL_S = 10 * 60             // код входа — 10 минут

/** Путь MCP-сервера (ресурс, к которому выдаётся доступ). */
export const MCP_PATH = '/api/mcp'

/**
 * Тот же MCP-сервер, но только действия чтения (решение владельца 12.12.2026):
 * ChatGPT на личных подписках (Plus/Pro) не принимает подключение, которое
 * умеет менять данные. По этому адресу ничего записать нельзя.
 */
export const MCP_READ_PATH = '/api/mcp/read'

export function isMcpPath(pathname: string): boolean {
  return pathname === MCP_PATH || pathname === MCP_READ_PATH
}

/**
 * Куда разрешено возвращать код входа. Только сами ИИ-помощники:
 *  • Claude — веб/десктоп/телефон (claude.ai, claude.com) и Claude Code на этом
 *    же компьютере (localhost, порт любой, путь /callback);
 *  • ChatGPT — общий адрес возврата коннекторов и адрес конкретного коннектора
 *    (chatgpt.com/connector/oauth/<id>).
 * Чужой сайт не может получить код, даже если сотрудника заманили на страницу
 * входа по поддельной ссылке.
 */
const CLAUDE_REDIRECTS = new Set([
  'https://claude.ai/api/mcp/auth_callback',
  'https://claude.com/api/mcp/auth_callback',
])
const CHATGPT_STATIC_REDIRECT = 'https://chatgpt.com/connector_platform_oauth_redirect'
const CHATGPT_CONNECTOR_PATH = /^\/connector\/oauth\/[A-Za-z0-9_-]{1,128}$/

export type Assistant = 'Claude' | 'ChatGPT'

/** Какому помощнику принадлежит адрес возврата; null — адрес не разрешён. */
export function assistantForRedirect(uri: string): Assistant | null {
  if (typeof uri !== 'string' || uri.length > 500) return null
  if (CLAUDE_REDIRECTS.has(uri)) return 'Claude'
  if (uri === CHATGPT_STATIC_REDIRECT) return 'ChatGPT'
  let u: URL
  try { u = new URL(uri) } catch { return null }
  if (u.username || u.password || u.hash) return null
  if (u.protocol === 'https:' && u.hostname === 'chatgpt.com' && !u.port && !u.search
    && CHATGPT_CONNECTOR_PATH.test(u.pathname)) return 'ChatGPT'
  if (u.protocol === 'http:' && (u.hostname === 'localhost' || u.hostname === '127.0.0.1')
    && u.pathname === '/callback') return 'Claude'
  return null
}

export function isAllowedRedirectUri(uri: string): boolean {
  return assistantForRedirect(uri) !== null
}

/** Совпадает ли redirect_uri запроса с зарегистрированным (у localhost порт не важен). */
export function redirectMatches(registered: readonly string[], requested: string): boolean {
  if (registered.includes(requested)) return true
  let r: URL
  try { r = new URL(requested) } catch { return false }
  if (r.protocol !== 'http:' || (r.hostname !== 'localhost' && r.hostname !== '127.0.0.1')) return false
  return registered.some(reg => {
    try {
      const g = new URL(reg)
      return g.protocol === 'http:' && g.hostname === r.hostname && g.pathname === r.pathname && g.search === r.search
    } catch { return false }
  })
}

function base64url(bytes: Uint8Array): string {
  let bin = ''
  for (const b of bytes) bin += String.fromCharCode(b)
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
}

function randomToken(prefix: string): string {
  const bytes = new Uint8Array(32)
  crypto.getRandomValues(bytes)
  return prefix + base64url(bytes)
}

export const newClientId = () => randomToken('cli_')
export const newAuthCode = () => randomToken('cac_')
export const newRefreshToken = () => randomToken('csr_')
export const newAccessToken = () => generateApiKey()

/** PKCE S256: base64url(sha256(verifier)) === challenge. */
export async function pkceMatches(verifier: string, challenge: string): Promise<boolean> {
  if (!/^[A-Za-z0-9._~-]{43,128}$/.test(verifier)) return false
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(verifier))
  return base64url(new Uint8Array(digest)) === challenge
}

/** Публичный адрес системы из запроса (на Vercel — настоящий домен). */
export function publicOrigin(request: { headers: { get(n: string): string | null }; nextUrl: { origin: string } }): string {
  const host = request.headers.get('x-forwarded-host')
  const proto = request.headers.get('x-forwarded-proto')
  if (host && /^[A-Za-z0-9.-]+(:\d+)?$/.test(host)) return `${proto === 'http' ? 'http' : 'https'}://${host}`
  return request.nextUrl.origin
}

/** RFC 8414: метаданные сервера авторизации. */
export function authorizationServerMetadata(origin: string) {
  return {
    issuer: origin,
    authorization_endpoint: `${origin}/oauth/authorize`,
    token_endpoint: `${origin}/api/oauth/token`,
    registration_endpoint: `${origin}/api/oauth/register`,
    response_types_supported: ['code'],
    grant_types_supported: ['authorization_code', 'refresh_token'],
    code_challenge_methods_supported: ['S256'],
    token_endpoint_auth_methods_supported: ['none'],
    scopes_supported: [OAUTH_SCOPE],
  }
}

/** RFC 9728: метаданные защищённого ресурса (MCP-сервера). */
export function protectedResourceMetadata(origin: string, path: string = MCP_PATH) {
  return {
    resource: `${origin}${path === MCP_READ_PATH ? MCP_READ_PATH : MCP_PATH}`,
    authorization_servers: [origin],
    scopes_supported: [OAUTH_SCOPE],
    bearer_methods_supported: ['header'],
    resource_name: 'CampusSystem',
  }
}

/** Заголовок 401 для MCP: где искать метаданные (с него Claude начинает вход). */
export function mcpWwwAuthenticate(origin: string, path: string = MCP_PATH): string {
  const suffix = path === MCP_READ_PATH ? MCP_READ_PATH : ''
  return `Bearer resource_metadata="${origin}/.well-known/oauth-protected-resource${suffix}", scope="${OAUTH_SCOPE}"`
}
