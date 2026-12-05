import { NextRequest, NextResponse } from 'next/server'
import { apiError, serverT } from '@/lib/i18n/api-errors'
import { createServerClient } from '@/lib/supabase/server'
import { getSession } from '@/lib/auth/session'
import { isApiKeySession } from '@/lib/auth/jwt'
import { errorResponse } from '@/lib/api/handler'

/**
 * POST /api/settings/api-keys/[id]/revoke — отозвать ключ «גשר». Действует
 * сразу: middleware и live-session проверяют revoked_at на каждом запросе.
 * Строка не удаляется — журнал запросов по ключу сохраняется.
 */
export async function POST(_request: NextRequest, props: { params: Promise<{ id: string }> }) {
  const params = await props.params
  try {
    const session = await getSession()
    if (!session?.roles.includes('superadmin') || isApiKeySession(session))
      throw Object.assign(new Error(serverT('forbidden')), { status: 403 })

    const sb = createServerClient({ actorPersonId: session.person_id })
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const { data, error } = await (sb as any).from('api_keys')
      .update({ revoked_at: new Date().toISOString(), revoked_by: session.person_id })
      .eq('id', params.id)
      .is('revoked_at', null)
      .select('id')
    if (error) throw error
    if (!data || data.length === 0) return apiError('api_key_not_found', 404)

    return NextResponse.json({ ok: true })
  } catch (err: unknown) {
    return errorResponse(err as { status?: number; message?: string })
  }
}
