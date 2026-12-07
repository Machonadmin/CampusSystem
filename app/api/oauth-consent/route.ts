import { NextRequest, NextResponse } from 'next/server'
import { getSession } from '@/lib/auth/session'
import { isApiKeySession, isReadOnlySession } from '@/lib/auth/jwt'
import { publicOrigin } from '@/lib/oauth/core'
import { checkAuthorizeRequest, issueAuthCode, redirectWith } from '@/lib/oauth/authorize'
import { canConnectClaude } from '@/lib/oauth/grant'

/**
 * POST /api/oauth-consent — сотрудник на странице /oauth/authorize нажал
 * «אישור» или «ביטול». Вошедший сотрудник (cookie), с правом claude.connect.
 * Body: { params: string (query страницы), approve: boolean }.
 * Ответ: { redirect } — куда вернуть браузер (в Claude, с кодом или отказом).
 */
export async function POST(request: NextRequest) {
  try {
    const session = await getSession()
    if (!session || session.principal === 'student' || isApiKeySession(session) || isReadOnlySession(session)) {
      return NextResponse.json({ error: 'forbidden' }, { status: 403 })
    }
    const body = await request.json().catch(() => ({})) as { params?: string; approve?: boolean }
    const check = await checkAuthorizeRequest(new URLSearchParams(body.params ?? ''))
    if (!check.ok) return NextResponse.json({ error: check.error }, { status: 400 })

    const issuer = publicOrigin(request)
    if (body.approve !== true) {
      return NextResponse.json({ redirect: redirectWith(check.req, issuer, { error: 'access_denied' }) })
    }
    if (!(await canConnectClaude(session.person_id))) {
      return NextResponse.json({ error: 'no_permission' }, { status: 403 })
    }
    const code = await issueAuthCode(check.req, session.person_id)
    return NextResponse.json({ redirect: redirectWith(check.req, issuer, { code }) })
  } catch (e) {
    console.error('[oauth-consent]', (e as { message?: string })?.message ?? e)
    return NextResponse.json({ error: 'server_error' }, { status: 500 })
  }
}
