import { NextRequest, NextResponse } from 'next/server'
import { createServerClient } from '@/lib/supabase/server'
import { hashApiKey } from '@/lib/api-keys/policy'
import { assistantForRedirect, pkceMatches, redirectMatches } from '@/lib/oauth/core'
import { canConnectClaude, connectionLabel, createConnection, refreshConnection } from '@/lib/oauth/grant'

/**
 * POST /api/oauth/token — «חיבור ל-Claude»: код входа → ключ доступа, и
 * обновление ключа по refresh-токену (с ротацией). Публичный клиент, PKCE S256.
 */
export async function POST(request: NextRequest) {
  const params = await readParams(request)
  const grantType = params.get('grant_type')
  const clientId = params.get('client_id') ?? ''
  try {
    if (grantType === 'authorization_code') return await exchangeCode(params, clientId)
    if (grantType === 'refresh_token') {
      const token = params.get('refresh_token') ?? ''
      if (!token || !clientId) return oauthError('invalid_request', 'refresh_token and client_id are required')
      const res = await refreshConnection(token, clientId)
      if (!res.ok) return oauthError('invalid_grant', 'The refresh token is invalid, expired or revoked')
      return tokens(res.tokens)
    }
    return oauthError('unsupported_grant_type', 'Use authorization_code or refresh_token')
  } catch (e) {
    console.error('[oauth/token]', (e as { message?: string })?.message ?? e)
    return NextResponse.json({ error: 'server_error' }, { status: 500, headers: { 'Cache-Control': 'no-store' } })
  }
}

async function exchangeCode(params: URLSearchParams, clientId: string) {
  const code = params.get('code') ?? ''
  const redirectUri = params.get('redirect_uri') ?? ''
  const verifier = params.get('code_verifier') ?? ''
  if (!code || !clientId || !redirectUri || !verifier) {
    return oauthError('invalid_request', 'code, client_id, redirect_uri and code_verifier are required')
  }

  const sb = createServerClient()
  // Код одноразовый: помечаем использованным атомарно (кто первый — тот и получил).
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const { data, error } = await (sb as any).from('oauth_codes')
    .update({ used_at: new Date().toISOString() })
    .eq('code_hash', await hashApiKey(code))
    .is('used_at', null)
    .select('client_id, person_id, redirect_uri, code_challenge, expires_at')
  if (error) throw error
  const row = ((data ?? []) as {
    client_id: string; person_id: string; redirect_uri: string; code_challenge: string; expires_at: string
  }[])[0]
  if (!row || Date.parse(row.expires_at) <= Date.now()) return oauthError('invalid_grant', 'The code is invalid or expired')
  if (row.client_id !== clientId || !redirectMatches([row.redirect_uri], redirectUri)) {
    return oauthError('invalid_grant', 'The code was issued to another client')
  }
  if (!(await pkceMatches(verifier, row.code_challenge))) return oauthError('invalid_grant', 'PKCE verification failed')
  if (!(await canConnectClaude(row.person_id))) return oauthError('invalid_grant', 'The employee may not connect Claude')

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const { data: client } = await (sb as any).from('oauth_clients').select('client_name').eq('client_id', clientId).maybeSingle()
  const label = connectionLabel(assistantForRedirect(row.redirect_uri) ?? 'AI',
    (client as { client_name: string | null } | null)?.client_name ?? null)
  return tokens(await createConnection(row.person_id, clientId, label))
}

async function readParams(request: NextRequest): Promise<URLSearchParams> {
  const type = request.headers.get('content-type') ?? ''
  if (type.includes('application/json')) {
    const body = await request.json().catch(() => ({})) as Record<string, unknown>
    const p = new URLSearchParams()
    for (const [k, v] of Object.entries(body)) if (typeof v === 'string') p.set(k, v)
    return p
  }
  return new URLSearchParams(await request.text().catch(() => ''))
}

function tokens(body: object) {
  return NextResponse.json(body, { headers: { 'Cache-Control': 'no-store', Pragma: 'no-cache' } })
}

function oauthError(error: string, description: string) {
  return NextResponse.json({ error, error_description: description }, { status: 400, headers: { 'Cache-Control': 'no-store' } })
}
