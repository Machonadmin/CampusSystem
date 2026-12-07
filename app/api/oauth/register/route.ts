import { NextRequest, NextResponse } from 'next/server'
import { createServerClient } from '@/lib/supabase/server'
import { isAllowedRedirectUri, newClientId } from '@/lib/oauth/core'

/**
 * POST /api/oauth/register — регистрация клиента (RFC 7591, DCR). Claude
 * регистрируется сам при подключении. Публичный клиент без секрета; принимаем
 * только адреса возврата самого Claude (lib/oauth/core.ts), иначе 400.
 */
export async function POST(request: NextRequest) {
  const body = await request.json().catch(() => null) as {
    redirect_uris?: unknown
    client_name?: unknown
    token_endpoint_auth_method?: unknown
  } | null
  if (!body || typeof body !== 'object') return oauthError('invalid_client_metadata', 'JSON body required')

  const uris = Array.isArray(body.redirect_uris) ? body.redirect_uris : []
  if (uris.length === 0 || uris.length > 5 || !uris.every(u => typeof u === 'string' && isAllowedRedirectUri(u))) {
    return oauthError('invalid_redirect_uri', 'Only Claude redirect URIs are accepted')
  }
  if (body.token_endpoint_auth_method !== undefined && body.token_endpoint_auth_method !== 'none') {
    return oauthError('invalid_client_metadata', 'Only public clients (token_endpoint_auth_method=none)')
  }
  const name = typeof body.client_name === 'string' ? body.client_name.trim().slice(0, 100) || null : null

  const clientId = newClientId()
  const sb = createServerClient()
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const { error } = await (sb as any).from('oauth_clients').insert({
    client_id: clientId, client_name: name, redirect_uris: uris,
  })
  if (error) {
    console.error('[oauth/register]', error.message)
    return NextResponse.json({ error: 'server_error' }, { status: 500 })
  }

  return NextResponse.json({
    client_id: clientId,
    client_id_issued_at: Math.floor(Date.now() / 1000),
    client_name: name ?? undefined,
    redirect_uris: uris,
    token_endpoint_auth_method: 'none',
    grant_types: ['authorization_code', 'refresh_token'],
    response_types: ['code'],
  }, { status: 201, headers: { 'Cache-Control': 'no-store' } })
}

function oauthError(error: string, description: string) {
  return NextResponse.json({ error, error_description: description }, { status: 400 })
}
