import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { NextRequest } from 'next/server'
import { handleApiKeyRequest } from './middleware'
import { generateApiKey } from './policy'
import { verifyToken } from '@/lib/auth/jwt'

const KEY_ID = '11111111-1111-4111-8111-111111111111'
const PERSON = '22222222-2222-4222-8222-222222222222'

interface FakeDb {
  key?: { can_write: boolean; revoked_at?: string | null; expires_at?: string | null } | null
  account?: boolean
  logOk?: boolean
}

function installFetch(db: FakeDb) {
  const calls: { method: string; url: string; body?: string }[] = []
  vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
    const method = init?.method ?? 'GET'
    calls.push({ method, url, body: init?.body as string | undefined })
    const json = (v: unknown, status = 200) => new Response(JSON.stringify(v), { status })
    if (url.includes('/rest/v1/api_keys?key_hash=')) {
      return json(db.key ? [{ id: KEY_ID, person_id: PERSON, revoked_at: null, expires_at: null, ...db.key }] : [])
    }
    if (url.includes('/rest/v1/api_key_requests')) return new Response(null, { status: db.logOk === false ? 500 : 201 })
    if (url.includes('/rest/v1/api_keys?id=')) return new Response(null, { status: 204 })
    if (url.includes('/rest/v1/person_accounts')) return json(db.account === false ? [] : [{ login_email: 'teacher@example.org' }])
    if (url.includes('/rest/v1/persons')) return json([{ full_name: 'Teacher' }])
    return json([], 404)
  }))
  return calls
}

function req(method: string, path: string, key: string) {
  return new NextRequest(new URL(path, 'https://campus.example'), {
    method,
    headers: { authorization: `Bearer ${key}`, cookie: 'campus_session=browser-token; other=1' },
  })
}

/** Cookie, которую middleware подложил в запрос (Next передаёт её служебным заголовком). */
function forwardedCookie(res: Response): string {
  return res.headers.get('x-middleware-request-cookie') ?? ''
}

describe('handleApiKeyRequest («גשר» в middleware)', () => {
  beforeEach(() => {
    vi.stubEnv('NEXT_PUBLIC_SUPABASE_URL', 'https://db.example')
    vi.stubEnv('SUPABASE_SECRET_KEY', 'service-secret')
  })
  afterEach(() => {
    vi.unstubAllGlobals()
    vi.unstubAllEnvs()
  })

  it('неизвестный ключ → 401, запрос не проходит', async () => {
    installFetch({ key: null })
    const res = await handleApiKeyRequest(req('GET', '/api/education/students', generateApiKey()), generateApiKey())
    expect(res.status).toBe(401)
    expect((await res.json()).code).toBe('api_key_invalid')
  })

  it('отозванный или истёкший ключ → 401', async () => {
    installFetch({ key: { can_write: true, revoked_at: '2026-12-01T00:00:00Z' } })
    expect((await handleApiKeyRequest(req('GET', '/api/x', generateApiKey()), generateApiKey())).status).toBe(401)
    installFetch({ key: { can_write: true, expires_at: '2020-01-01T00:00:00Z' } })
    expect((await handleApiKeyRequest(req('GET', '/api/x', generateApiKey()), generateApiKey())).status).toBe(401)
  })

  it('удаление → 403 и запись в журнал с allowed=false', async () => {
    const calls = installFetch({ key: { can_write: true } })
    const res = await handleApiKeyRequest(req('DELETE', '/api/education/students/s1', generateApiKey()), generateApiKey())
    expect(res.status).toBe(403)
    expect((await res.json()).reason).toBe('delete_forbidden')
    const log = calls.find(c => c.url.includes('api_key_requests'))
    expect(JSON.parse(log!.body!)).toMatchObject({ key_id: KEY_ID, method: 'DELETE', allowed: false })
  })

  it('журнал не записался → запрос не проходит', async () => {
    installFetch({ key: { can_write: true }, logOk: false })
    const res = await handleApiKeyRequest(req('GET', '/api/education/students', generateApiKey()), generateApiKey())
    expect(res.status).toBe(503)
  })

  it('у сотрудника нет активной учётной записи → 401', async () => {
    installFetch({ key: { can_write: false }, account: false })
    const res = await handleApiKeyRequest(req('GET', '/api/education/students', generateApiKey()), generateApiKey())
    expect(res.status).toBe(401)
  })

  it('чтение: в запрос подкладывается короткая сессия сотрудника вместо cookie браузера', async () => {
    installFetch({ key: { can_write: false } })
    const res = await handleApiKeyRequest(req('GET', '/api/education/students', generateApiKey()), generateApiKey())
    expect(res.status).toBe(200)
    const cookie = forwardedCookie(res)
    expect(cookie).not.toContain('browser-token')
    expect(cookie).not.toContain('other=1')
    const token = /campus_session=([^;]+)/.exec(cookie)?.[1]
    expect(token).toBeTruthy()
    const s = await verifyToken(token!)
    expect(s).toMatchObject({ person_id: PERSON, api_key_id: KEY_ID, read_only: true, roles: [] })
    expect((s!.exp! - s!.iat!)).toBeLessThanOrEqual(300)
  })

  it('ключ с добавлением: разрешённое добавление проходит, сессия не read-only', async () => {
    installFetch({ key: { can_write: true } })
    const res = await handleApiKeyRequest(req('POST', '/api/education/lessons/l1/attendance', generateApiKey()), generateApiKey())
    expect(res.status).toBe(200)
    const token = /campus_session=([^;]+)/.exec(forwardedCookie(res))?.[1]
    expect((await verifyToken(token!))?.read_only).toBe(false)
  })
})
