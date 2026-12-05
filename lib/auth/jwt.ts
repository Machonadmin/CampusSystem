import { SignJWT, jwtVerify, type JWTPayload as JosePayload } from 'jose'
import { AUTH_CONFIG, getJwtSecret } from './config'

export interface SessionPayload extends JosePayload {
  person_id: string
  login_email: string
  full_name: string | null
  roles: string[]
  // Тип принципала. Отсутствие поля ⇒ считаем 'staff' (обратная совместимость
  // со старыми токенами). Студентка ВСЕГДА получает principal:'student' и
  // student_journey_id, а roles:[] — она никогда не имеет ролей сотрудника.
  principal?: 'staff' | 'student'
  student_journey_id?: string
  // Режим «просмотр как пользователь» (только superadmin): токен несёт личность
  // ЦЕЛЕВОГО пользователя (person_id/roles — его), а imp_by/imp_by_name хранят,
  // кто именно смотрит. Пока поле задано — сессия помечена как имперсонация:
  // middleware переводит её в режим ТОЛЬКО ЧТЕНИЕ, а баннер даёт вернуться.
  imp_by?: string
  imp_by_name?: string | null
  // Служебная учётная запись «только чтение» (person_accounts.read_only) —
  // например, тестовый вход для агентов Claude. Middleware блокирует любой
  // изменяющий вызов API так же, как в режиме «צפייה כמשתמש».
  read_only?: boolean
  // «גשר»: сессия выписана middleware на ОДИН запрос по личному ключу API
  // (api_keys.id). Такая сессия никогда не попадает в браузер. Ограничения
  // ключа — lib/api-keys/policy.ts; superadmin в ней не действует.
  api_key_id?: string
}

/** Запрос сделан личным ключом API («גשר»), а не из браузера. */
export function isApiKeySession(session: Pick<SessionPayload, 'api_key_id'> | null | undefined): boolean {
  return !!session?.api_key_id
}

/** Сессия, в которой запрещены любые изменения (имперсонация или read-only аккаунт). */
export function isReadOnlySession(session: Pick<SessionPayload, 'imp_by' | 'read_only'>): boolean {
  return !!session.imp_by || session.read_only === true
}

function getSecret(): Uint8Array {
  return new TextEncoder().encode(getJwtSecret())
}

export async function signToken(
  payload: Omit<SessionPayload, keyof JosePayload>,
  expiresIn: string = AUTH_CONFIG.jwtExpiresIn,
): Promise<string> {
  return new SignJWT(payload)
    .setProtectedHeader({ alg: 'HS256' })
    .setIssuedAt()
    .setExpirationTime(expiresIn)
    .sign(getSecret())
}

export async function verifyToken(token: string): Promise<SessionPayload | null> {
  try {
    const { payload } = await jwtVerify(token, getSecret())
    return payload as SessionPayload
  } catch {
    return null
  }
}
