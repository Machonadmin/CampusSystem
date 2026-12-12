import { describe, it, expect } from 'vitest'
import { parseApiKey, generateApiKey, hashApiKey, apiKeyDisplayPrefix, apiKeyRequestDecision } from './policy'

describe('ключи «גשר»: формат', () => {
  it('новый ключ — csk_ + 43 символа base64url, каждый раз другой', () => {
    const a = generateApiKey()
    const b = generateApiKey()
    expect(a).toMatch(/^csk_[A-Za-z0-9_-]{43}$/)
    expect(a).not.toBe(b)
  })

  it('из заголовка берётся только ключ правильного формата', () => {
    const k = generateApiKey()
    expect(parseApiKey(`Bearer ${k}`)).toBe(k)
    expect(parseApiKey(`bearer ${k}`)).toBe(k)
    expect(parseApiKey(null)).toBeNull()
    expect(parseApiKey('Bearer something-else')).toBeNull()
    expect(parseApiKey(`Basic ${k}`)).toBeNull()
    expect(parseApiKey(`Bearer ${k}x`)).toBeNull()
  })

  it('хэш — SHA-256 hex, одинаковый для одного ключа', async () => {
    const k = generateApiKey()
    const h = await hashApiKey(k)
    expect(h).toMatch(/^[0-9a-f]{64}$/)
    expect(await hashApiKey(k)).toBe(h)
    expect(await hashApiKey(generateApiKey())).not.toBe(h)
  })

  it('в списке видна только начальная часть ключа', () => {
    expect(apiKeyDisplayPrefix('csk_AbCdEfGh')).toBe('csk_AbCd')
  })
})

describe('ключи «גשר»: что разрешено ключу', () => {
  it('чтение разрешено любому ключу', () => {
    expect(apiKeyRequestDecision('GET', '/api/education/students', false)).toEqual({ ok: true })
    expect(apiKeyRequestDecision('GET', '/api/education/students', true)).toEqual({ ok: true })
  })

  it('удаление запрещено всегда, даже ключу с добавлением', () => {
    expect(apiKeyRequestDecision('DELETE', '/api/education/students/x', true)).toEqual({ ok: false, reason: 'delete_forbidden' })
    expect(apiKeyRequestDecision('DELETE', '/api/contacts', true)).toEqual({ ok: false, reason: 'delete_forbidden' })
  })

  it('ключ «только чтение» не пишет ничего', () => {
    expect(apiKeyRequestDecision('POST', '/api/education/lessons/l1/attendance', false)).toEqual({ ok: false, reason: 'read_only' })
  })

  it('ключ с добавлением: только POST по белому списку', () => {
    for (const p of [
      '/api/education/lessons/l1/attendance',
      '/api/education/assessments/a1/grades',
      '/api/education/lessons/l1/notes',
      '/api/education/journeys/j1/evaluations',
      '/api/education/journeys/j1/communications',
      '/api/education/absences',
      '/api/contacts',
    ]) expect(apiKeyRequestDecision('POST', p, true)).toEqual({ ok: true })
  })

  it('ключ с добавлением не меняет существующее и не делает прочих действий', () => {
    expect(apiKeyRequestDecision('PATCH', '/api/contacts/c1', true)).toEqual({ ok: false, reason: 'not_allowed_for_key' })
    expect(apiKeyRequestDecision('PUT', '/api/education/absences', true)).toEqual({ ok: false, reason: 'not_allowed_for_key' })
    expect(apiKeyRequestDecision('POST', '/api/education/journeys/j1/transition', true)).toEqual({ ok: false, reason: 'not_allowed_for_key' })
    expect(apiKeyRequestDecision('POST', '/api/education/lessons/l1/attendance/extra', true)).toEqual({ ok: false, reason: 'not_allowed_for_key' })
  })

  it('ключ не управляет ключами и не ходит в страницы', () => {
    expect(apiKeyRequestDecision('GET', '/api/settings/api-keys', true)).toEqual({ ok: false, reason: 'forbidden_route' })
    expect(apiKeyRequestDecision('POST', '/api/settings/api-keys/k1/revoke', true)).toEqual({ ok: false, reason: 'forbidden_route' })
    expect(apiKeyRequestDecision('GET', '/dashboard', true)).toEqual({ ok: false, reason: 'not_api' })
  })

  it('«חיבור ל-Claude»: MCP работает POST\'ом у любого ключа, но не DELETE; ключ не выдаёт подключений', () => {
    expect(apiKeyRequestDecision('POST', '/api/mcp', false)).toEqual({ ok: true })
    expect(apiKeyRequestDecision('POST', '/api/mcp', true)).toEqual({ ok: true })
    expect(apiKeyRequestDecision('DELETE', '/api/mcp', true)).toEqual({ ok: false, reason: 'delete_forbidden' })
    expect(apiKeyRequestDecision('POST', '/api/mcp/x', true)).toEqual({ ok: false, reason: 'not_allowed_for_key' })
    expect(apiKeyRequestDecision('POST', '/api/oauth-consent', true)).toEqual({ ok: false, reason: 'forbidden_route' })
  })

  it('адрес «только чтение» для ChatGPT: POST любым ключом, без DELETE', () => {
    expect(apiKeyRequestDecision('POST', '/api/mcp/read', false)).toEqual({ ok: true })
    expect(apiKeyRequestDecision('POST', '/api/mcp/read', true)).toEqual({ ok: true })
    expect(apiKeyRequestDecision('DELETE', '/api/mcp/read', true)).toEqual({ ok: false, reason: 'delete_forbidden' })
    expect(apiKeyRequestDecision('POST', '/api/mcp/read/x', true)).toEqual({ ok: false, reason: 'not_allowed_for_key' })
  })
})
