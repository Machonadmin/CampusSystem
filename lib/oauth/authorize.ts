import { createServerClient } from '@/lib/supabase/server'
import { hashApiKey } from '@/lib/api-keys/policy'
import { AUTH_CODE_TTL_S, newAuthCode, redirectMatches } from './core'

/**
 * «חיבור ל-Claude»: проверка запроса на вход (/oauth/authorize) и выдача
 * одноразового кода после согласия сотрудника.
 */

export interface AuthorizeRequest {
  clientId: string
  clientName: string | null
  redirectUri: string
  codeChallenge: string
  state: string | null
}

export type AuthorizeCheck =
  | { ok: true; req: AuthorizeRequest }
  | { ok: false; error: 'invalid_client' | 'invalid_redirect' | 'invalid_request' }

type Params = { get(name: string): string | null }

export async function checkAuthorizeRequest(p: Params): Promise<AuthorizeCheck> {
  const clientId = p.get('client_id') ?? ''
  const redirectUri = p.get('redirect_uri') ?? ''
  if (!clientId) return { ok: false, error: 'invalid_client' }

  const sb = createServerClient()
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const { data, error } = await (sb as any).from('oauth_clients')
    .select('client_name, redirect_uris').eq('client_id', clientId).maybeSingle()
  if (error) throw error
  const client = data as { client_name: string | null; redirect_uris: string[] } | null
  if (!client) return { ok: false, error: 'invalid_client' }
  if (!redirectUri || !redirectMatches(client.redirect_uris, redirectUri)) return { ok: false, error: 'invalid_redirect' }

  const challenge = p.get('code_challenge') ?? ''
  if (p.get('response_type') !== 'code' || p.get('code_challenge_method') !== 'S256'
    || !/^[A-Za-z0-9_-]{43}$/.test(challenge)) {
    return { ok: false, error: 'invalid_request' }
  }
  const state = p.get('state')
  return {
    ok: true,
    req: { clientId, clientName: client.client_name, redirectUri, codeChallenge: challenge, state: state && state.length <= 1000 ? state : null },
  }
}

/** Адрес возврата в Claude с кодом (или с ошибкой, если сотрудник отказался). */
export function redirectWith(req: AuthorizeRequest, issuer: string, params: Record<string, string>): string {
  const u = new URL(req.redirectUri)
  for (const [k, v] of Object.entries(params)) u.searchParams.set(k, v)
  if (req.state !== null) u.searchParams.set('state', req.state)
  u.searchParams.set('iss', issuer)
  return u.toString()
}

export async function issueAuthCode(req: AuthorizeRequest, personId: string): Promise<string> {
  const code = newAuthCode()
  const sb = createServerClient()
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const { error } = await (sb as any).from('oauth_codes').insert({
    code_hash: await hashApiKey(code),
    client_id: req.clientId,
    person_id: personId,
    redirect_uri: req.redirectUri,
    code_challenge: req.codeChallenge,
    expires_at: new Date(Date.now() + AUTH_CODE_TTL_S * 1000).toISOString(),
  })
  if (error) throw error
  return code
}
