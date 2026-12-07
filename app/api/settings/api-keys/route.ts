import { NextRequest, NextResponse } from 'next/server'
import { apiError, serverT } from '@/lib/i18n/api-errors'
import { createServerClient } from '@/lib/supabase/server'
import { getSession } from '@/lib/auth/session'
import { isApiKeySession } from '@/lib/auth/jwt'
import { errorResponse } from '@/lib/api/handler'
import { generateApiKey, hashApiKey, apiKeyDisplayPrefix } from '@/lib/api-keys/policy'

/**
 * «גשר» — личные ключи доступа к API. Выдаёт и видит только superadmin
 * из браузера (сам ключ этим маршрутом пользоваться не может: policy.ts).
 *
 * GET  — список ключей (без самих ключей: в базе только хэш).
 * POST — новый ключ { person_id, label, can_write?, expires_at? }. Ответ
 *        содержит ключ ОДИН раз — потом его не узнать.
 */

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

async function guard() {
  const session = await getSession()
  if (!session?.roles.includes('superadmin') || isApiKeySession(session))
    throw Object.assign(new Error(serverT('forbidden')), { status: 403 })
  return session
}

interface KeyRow {
  id: string
  person_id: string
  label: string
  key_prefix: string
  can_write: boolean
  expires_at: string | null
  revoked_at: string | null
  last_used_at: string | null
  created_at: string
  kind: 'key' | 'claude'
  refresh_expires_at: string | null
}

export async function GET() {
  try {
    await guard()
    const sb = createServerClient()
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const { data, error } = await (sb as any).from('api_keys')
      .select('id, person_id, label, key_prefix, can_write, expires_at, revoked_at, last_used_at, created_at, kind, refresh_expires_at')
      .order('created_at', { ascending: false })
    if (error) throw error
    const rows = (data ?? []) as KeyRow[]

    const personIds = [...new Set(rows.map(r => r.person_id))]
    const { data: persons, error: pErr } = personIds.length
      ? await sb.from('persons').select('id, full_name, hebrew_name').in('id', personIds)
      : { data: [] as { id: string; full_name: string | null; hebrew_name: string | null }[], error: null }
    if (pErr) throw pErr
    const nameOf = new Map((persons ?? []).map(p => [p.id, p.hebrew_name || p.full_name || '']))

    return NextResponse.json({ keys: rows.map(r => ({ ...r, person_name: nameOf.get(r.person_id) ?? '' })) })
  } catch (err: unknown) {
    return errorResponse(err as { status?: number; message?: string })
  }
}

export async function POST(request: NextRequest) {
  try {
    const session = await guard()
    const body = await request.json().catch(() => ({})) as {
      person_id?: string
      label?: string
      can_write?: boolean
      expires_at?: string | null
    }

    const personId = body.person_id?.trim() ?? ''
    const label = body.label?.trim() ?? ''
    if (!UUID_RE.test(personId)) return apiError('api_key_person_required', 400)
    if (!label || label.length > 200) return apiError('api_key_label_required', 400)
    let expiresAt: string | null = null
    if (body.expires_at) {
      const t = Date.parse(body.expires_at)
      if (Number.isNaN(t) || t <= Date.now()) return apiError('api_key_expiry_invalid', 400)
      expiresAt = new Date(t).toISOString()
    }

    const sb = createServerClient({ actorPersonId: session.person_id })

    // Ключ — только сотруднику с активной учётной записью.
    const { data: account, error: aErr } = await sb.from('person_accounts')
      .select('id').eq('person_id', personId).eq('is_active', true).limit(1).maybeSingle()
    if (aErr) throw aErr
    if (!account) return apiError('api_key_person_no_account', 400)

    const key = generateApiKey()
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const { data, error } = await (sb as any).from('api_keys').insert({
      person_id: personId,
      label,
      key_hash: await hashApiKey(key),
      key_prefix: apiKeyDisplayPrefix(key),
      can_write: body.can_write === true,
      expires_at: expiresAt,
      created_by: session.person_id,
    }).select('id').single()
    if (error) throw error

    return NextResponse.json({ id: (data as { id: string }).id, key }, { status: 201 })
  } catch (err: unknown) {
    return errorResponse(err as { status?: number; message?: string })
  }
}
