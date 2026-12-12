import { NextRequest, NextResponse } from 'next/server'
import { AUTH_CONFIG } from '@/lib/auth/config'
import { signToken } from '@/lib/auth/jwt'
import { apiKeyRequestDecision, hashApiKey } from './policy'
import { isMcpPath, mcpWwwAuthenticate, publicOrigin } from '@/lib/oauth/core'

/**
 * «גשר» в middleware (Edge): запрос с `Authorization: Bearer csk_…`.
 *
 * 1. Ищем ключ по SHA-256 в api_keys: не найден, отозван или истёк → 401.
 * 2. Решение по ключу (policy.ts): удаление, изменение, страницы и т.п. → 403.
 * 3. Пишем строку в api_key_requests и last_used_at.
 * 4. Сотрудник ключа должен иметь активную учётную запись.
 * 5. Выписываем ему сессию на 5 минут и подкладываем её В ЗАПРОС как cookie —
 *    дальше любой маршрут видит обычного вошедшего сотрудника с его правами
 *    (getSession, live-session: текущие роли, без superadmin). В ответ
 *    браузеру/клиенту эта сессия не попадает.
 *
 * Fail-closed: нет секрета или ошибка базы → 401/503, запрос не проходит.
 */

const MSG = {
  invalid: { ru: 'Ключ доступа недействителен или отозван', he: 'מפתח הגישה לא תקף או בוטל', en: 'The access key is invalid or revoked' },
  forbidden: { ru: 'Это действие недоступно по ключу доступа', he: 'הפעולה הזו לא מותרת דרך מפתח גישה', en: 'This action is not allowed with an access key' },
  unavailable: { ru: 'Ключи доступа сейчас недоступны', he: 'מפתחות גישה לא זמינים כרגע', en: 'Access keys are unavailable right now' },
} as const

type Lang = 'ru' | 'he' | 'en'

function langOf(request: NextRequest): Lang {
  const loc = request.cookies.get('campus_locale')?.value
  return loc === 'ru' || loc === 'en' ? loc : 'he'
}

function fail(request: NextRequest, status: number, kind: keyof typeof MSG, extra: Record<string, unknown> = {}) {
  const code = kind === 'invalid' ? 'api_key_invalid' : kind === 'forbidden' ? 'api_key_forbidden' : 'api_key_unavailable'
  const res = NextResponse.json({ error: MSG[kind][langOf(request)], code, ...extra }, { status })
  // MCP («חיבור ל-Claude»): по 401 с этим заголовком Claude обновляет ключ
  // или заново проводит сотрудника через вход.
  if (status === 401 && isMcpPath(request.nextUrl.pathname)) {
    res.headers.set('WWW-Authenticate', mcpWwwAuthenticate(publicOrigin(request), request.nextUrl.pathname))
  }
  return res
}

interface KeyRow {
  id: string
  person_id: string
  can_write: boolean
  expires_at: string | null
  revoked_at: string | null
}

export async function handleApiKeyRequest(request: NextRequest, key: string): Promise<NextResponse> {
  const url = process.env.NEXT_PUBLIC_SUPABASE_URL
  const secret = process.env.SUPABASE_SECRET_KEY
  if (!url || !secret) return fail(request, 503, 'unavailable')
  const headers = { apikey: secret, Authorization: `Bearer ${secret}`, 'Content-Type': 'application/json' }

  const hash = await hashApiKey(key)
  let row: KeyRow | undefined
  try {
    const res = await fetch(
      `${url}/rest/v1/api_keys?key_hash=eq.${hash}&select=id,person_id,can_write,expires_at,revoked_at&limit=1`,
      { headers, cache: 'no-store' },
    )
    if (!res.ok) return fail(request, 503, 'unavailable')
    row = ((await res.json()) as KeyRow[])[0]
  } catch {
    return fail(request, 503, 'unavailable')
  }
  if (!row || row.revoked_at || (row.expires_at && Date.parse(row.expires_at) <= Date.now())) {
    return fail(request, 401, 'invalid')
  }

  const { pathname } = request.nextUrl
  const decision = apiKeyRequestDecision(request.method, pathname, row.can_write)

  // Журнал и «последнее использование». Сбой записи журнала не пропускает
  // запрос молча: без журнала изменение по ключу не выполняем.
  try {
    const [logRes] = await Promise.all([
      fetch(`${url}/rest/v1/api_key_requests`, {
        method: 'POST',
        headers: { ...headers, Prefer: 'return=minimal' },
        body: JSON.stringify({ key_id: row.id, method: request.method, path: pathname.slice(0, 500), allowed: decision.ok }),
      }),
      fetch(`${url}/rest/v1/api_keys?id=eq.${row.id}`, {
        method: 'PATCH',
        headers: { ...headers, Prefer: 'return=minimal' },
        body: JSON.stringify({ last_used_at: new Date().toISOString() }),
      }),
    ])
    if (!logRes.ok) return fail(request, 503, 'unavailable')
  } catch {
    return fail(request, 503, 'unavailable')
  }

  if (!decision.ok) return fail(request, 403, 'forbidden', { reason: decision.reason })

  let account: { login_email: string } | undefined
  let fullName: string | null = null
  try {
    const [accRes, personRes] = await Promise.all([
      fetch(`${url}/rest/v1/person_accounts?person_id=eq.${row.person_id}&is_active=eq.true&select=login_email&limit=1`, { headers, cache: 'no-store' }),
      fetch(`${url}/rest/v1/persons?id=eq.${row.person_id}&select=full_name&limit=1`, { headers, cache: 'no-store' }),
    ])
    if (!accRes.ok) return fail(request, 503, 'unavailable')
    account = ((await accRes.json()) as { login_email: string }[])[0]
    if (personRes.ok) fullName = ((await personRes.json()) as { full_name: string | null }[])[0]?.full_name ?? null
  } catch {
    return fail(request, 503, 'unavailable')
  }
  if (!account) return fail(request, 401, 'invalid')

  const token = await signToken({
    person_id: row.person_id,
    login_email: account.login_email,
    full_name: fullName,
    roles: [], // текущие роли подставит live-session (без superadmin)
    principal: 'staff',
    read_only: !row.can_write,
    api_key_id: row.id,
  }, '5m')

  // Только наша сессия и язык: прочие cookie клиента в запрос по ключу не берём.
  const fwd = new Headers(request.headers)
  fwd.delete('authorization')
  fwd.set('cookie', `${AUTH_CONFIG.cookieName}=${token}; campus_locale=${langOf(request)}`)
  const response = NextResponse.next({ request: { headers: fwd } })
  response.headers.set('x-person-id', row.person_id)
  return response
}
