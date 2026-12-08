import type { SupabaseClient } from '@supabase/supabase-js'
import { createServerClient } from '@/lib/supabase/server'
import { hasPrivilege } from '@/lib/auth/module-privileges'
import type { SessionPayload } from '@/lib/auth/jwt'
import { hashApiKey, apiKeyDisplayPrefix } from '@/lib/api-keys/policy'
import {
  ACCESS_TOKEN_TTL_S, REFRESH_TOKEN_TTL_S, OAUTH_SCOPE,
  newAccessToken, newRefreshToken,
} from './core'

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type AnyClient = SupabaseClient<any, any, any>

/**
 * «חיבור ל-Claude»: может ли человек сейчас держать подключение — активная
 * учётная запись сотрудника и право claude.connect (superadmin — всегда).
 * Проверяется при входе, при выдаче ключа и при каждом обновлении.
 */
export async function canConnectClaude(personId: string): Promise<boolean> {
  const sb = createServerClient() as unknown as AnyClient
  const { data: account, error } = await sb.from('person_accounts')
    .select('login_email').eq('person_id', personId).eq('is_active', true).limit(1).maybeSingle()
  if (error) throw error
  if (!account) return false

  const { data: prRows, error: prErr } = await sb.from('person_roles').select('role_id').eq('person_id', personId)
  if (prErr) throw prErr
  const roleIds = ((prRows ?? []) as { role_id: string }[]).map(r => r.role_id)
  let roles: string[] = []
  if (roleIds.length > 0) {
    const { data: roleRows, error: rErr } = await sb.from('roles').select('code').in('id', roleIds)
    if (rErr) throw rErr
    roles = ((roleRows ?? []) as { code: string }[]).map(r => r.code)
  }

  const session: SessionPayload = {
    person_id: personId,
    login_email: (account as { login_email: string }).login_email,
    full_name: null,
    roles,
    principal: 'staff',
  }
  return hasPrivilege(session, 'claude', 'connect')
}

export interface IssuedTokens {
  access_token: string
  token_type: 'Bearer'
  expires_in: number
  refresh_token: string
  scope: string
}

function issued(access: string, refresh: string): IssuedTokens {
  return { access_token: access, token_type: 'Bearer', expires_in: ACCESS_TOKEN_TTL_S, refresh_token: refresh, scope: OAUTH_SCOPE }
}

const inSeconds = (s: number) => new Date(Date.now() + s * 1000).toISOString()

/** Подпись подключения в списке ключей: помощник (по адресу возврата) и, если отличается, имя клиента. */
export function connectionLabel(assistant: string, clientName: string | null): string {
  const name = clientName?.trim().slice(0, 80)
  return name && name !== assistant ? `${assistant} (${name})` : assistant
}

/**
 * Новое подключение: строка api_keys kind='claude' (видна и отзывается на экране
 * «מפתחות גישה»). kind='claude' — исторически внутреннее имя вида «подключение
 * ИИ-помощника по OAuth»; для ChatGPT тот же вид, помощник виден в подписи.
 */
export async function createConnection(personId: string, clientId: string, label: string): Promise<IssuedTokens> {
  const sb = createServerClient({ actorPersonId: personId }) as unknown as AnyClient
  const access = newAccessToken()
  const refresh = newRefreshToken()
  const { error } = await sb.from('api_keys').insert({
    person_id: personId,
    label,
    kind: 'claude',
    oauth_client_id: clientId,
    key_hash: await hashApiKey(access),
    key_prefix: apiKeyDisplayPrefix(access),
    can_write: true,
    expires_at: inSeconds(ACCESS_TOKEN_TTL_S),
    refresh_hash: await hashApiKey(refresh),
    refresh_expires_at: inSeconds(REFRESH_TOKEN_TTL_S),
    created_by: personId,
  })
  if (error) throw error
  return issued(access, refresh)
}

export type RefreshResult =
  | { ok: true; tokens: IssuedTokens }
  | { ok: false }

/**
 * Обновление: старый refresh-токен перестаёт работать в том же запросе, что
 * выдаёт новый (ротация). Отозванное подключение, чужой клиент, истёкший
 * токен или снятое право → отказ (invalid_grant).
 */
export async function refreshConnection(refreshToken: string, clientId: string): Promise<RefreshResult> {
  const sb = createServerClient() as unknown as AnyClient
  const oldHash = await hashApiKey(refreshToken)
  const { data, error } = await sb.from('api_keys')
    .select('id, person_id, oauth_client_id, revoked_at, refresh_expires_at')
    .eq('refresh_hash', oldHash).eq('kind', 'claude').maybeSingle()
  if (error) throw error
  const row = data as {
    id: string; person_id: string; oauth_client_id: string | null
    revoked_at: string | null; refresh_expires_at: string | null
  } | null
  if (!row || row.revoked_at || row.oauth_client_id !== clientId) return { ok: false }
  if (!row.refresh_expires_at || Date.parse(row.refresh_expires_at) <= Date.now()) return { ok: false }

  if (!(await canConnectClaude(row.person_id))) {
    // Право сняли или учётную запись отключили — подключение закрывается.
    const { error: rErr } = await sb.from('api_keys')
      .update({ revoked_at: new Date().toISOString() }).eq('id', row.id).is('revoked_at', null)
    if (rErr) throw rErr
    return { ok: false }
  }

  const access = newAccessToken()
  const refresh = newRefreshToken()
  const { data: upd, error: uErr } = await sb.from('api_keys')
    .update({
      key_hash: await hashApiKey(access),
      key_prefix: apiKeyDisplayPrefix(access),
      expires_at: inSeconds(ACCESS_TOKEN_TTL_S),
      refresh_hash: await hashApiKey(refresh),
      refresh_expires_at: inSeconds(REFRESH_TOKEN_TTL_S),
    })
    .eq('id', row.id).eq('refresh_hash', oldHash).is('revoked_at', null)
    .select('id')
  if (uErr) throw uErr
  // Два обновления одновременно: выиграло другое — этот токен уже недействителен.
  if (!upd || (upd as unknown[]).length === 0) return { ok: false }
  return { ok: true, tokens: issued(access, refresh) }
}
