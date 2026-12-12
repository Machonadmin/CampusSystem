import { NextRequest, NextResponse } from 'next/server'
import { AUTH_CONFIG } from '@/lib/auth/config'
import { verifyToken, isReadOnlySession } from '@/lib/auth/jwt'
import { PROTECTED_MODULE_CODES, moduleCodeFromSegment } from '@/lib/modules/registry'
import { todayISO } from '@/lib/dates'
import { parseApiKey } from '@/lib/api-keys/policy'
import { handleApiKeyRequest } from '@/lib/api-keys/middleware'
import { isMcpPath, mcpWwwAuthenticate, publicOrigin } from '@/lib/oauth/core'
import { seatsFromRows, structurePrivilegeRows, type SeatRow } from '@/lib/permissions/structure-rules'

const PUBLIC_API_PREFIXES = ['/api/auth/', '/api/dev-login', '/api/public/', '/api/portal/login', '/api/cron/', '/api/agent/', '/api/oauth/']
const PUBLIC_PAGES = ['/login', '/portal/login']

// Модули, чью страницу закрывает право '<module>.access'. Состав берётся из
// реестра модулей (lib/modules/registry.ts) — единственного источника правды;
// раньше этот список жил здесь копией и разошёлся с /api/auth/me и палитрой.
// Реестр импортируется ТОЛЬКО ради констант: подписи в нём — type-only импорт
// translations, поэтому в Edge-бандл ничего лишнего не попадает.
const PROTECTED_MODULES = new Set<string>(PROTECTED_MODULE_CODES)

async function fetchAccessibleModules(roleCodes: string[], personId: string): Promise<string[]> {
  const url = process.env.NEXT_PUBLIC_SUPABASE_URL
  // Fail-closed как в lib/supabase/server.ts: в проде НЕ откатываемся на
  // публичный anon-ключ. При RLS=deny-all anon вернул бы пусто → ложное
  // «нет доступа»; вне прода allow anon-fallback, чтобы локально не требовать
  // секрет. Без ключа возвращаем [] (доступ к модулю закрыт — fail-safe).
  const key = process.env.SUPABASE_SECRET_KEY
    ?? (process.env.NODE_ENV === 'production' ? undefined : process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY)
  if (!url || !key) return []

  const headers = { apikey: key, Authorization: `Bearer ${key}` }
  const set = new Set<string>()

  // Role-based module access.
  if (roleCodes.length > 0) {
    const quotedCodes = roleCodes.map(c => `"${c}"`).join(',')
    const rolesRes = await fetch(`${url}/rest/v1/roles?code=in.(${quotedCodes})&select=id`, { headers })
    if (rolesRes.ok) {
      const roleRows = (await rolesRes.json()) as { id: string }[]
      if (roleRows.length > 0) {
        const quotedIds = roleRows.map(r => `"${r.id}"`).join(',')
        const privsRes = await fetch(
          `${url}/rest/v1/role_privileges?role_id=in.(${quotedIds})&privilege_code=eq.access&select=module`,
          { headers },
        )
        if (privsRes.ok) {
          for (const p of (await privsRes.json()) as { module: string }[]) set.add(p.module)
        }
      }
    }
  }

  // Права «Учёбы» из оргструктуры (глава / заместитель / секретариат) — как в
  // /api/auth/me и lib/education/permissions.ts. Добавляются ДО личных
  // оверрайдов, чтобы личный запрет оставался сильнее. Устойчиво к отсутствию
  // колонки is_deputy (деплой до миграции): тогда читаем без неё.
  try {
    let seatRes = await fetch(
      `${url}/rest/v1/staff_positions?person_id=eq.${personId}&select=department_id,is_head,is_deputy,end_date`,
      { headers },
    )
    if (!seatRes.ok) {
      seatRes = await fetch(
        `${url}/rest/v1/staff_positions?person_id=eq.${personId}&select=department_id,is_head,end_date`,
        { headers },
      )
    }
    if (seatRes.ok) {
      const seats = seatsFromRows((await seatRes.json()) as SeatRow[], todayISO())
      for (const r of structurePrivilegeRows(seats, roleCodes)) {
        if (r.privilege_code === 'access') set.add(r.module)
      }
    }
  } catch { /* fail-closed: без структурных прав */ }

  // Персональные оверрайды доступа к модулю (grant/deny) поверх ролей — как в
  // /api/auth/me. Устойчиво к отсутствию таблицы (просто нет оверрайдов).
  try {
    const pRes = await fetch(
      `${url}/rest/v1/person_privileges?person_id=eq.${personId}&privilege_code=eq.access&select=module,is_granted,expires_at`,
      { headers },
    )
    if (pRes.ok) {
      const now = Date.now()
      for (const r of (await pRes.json()) as { module: string; is_granted: boolean; expires_at: string | null }[]) {
        if (r.expires_at && new Date(r.expires_at).getTime() <= now) continue
        if (r.is_granted) set.add(r.module); else set.delete(r.module)
      }
    }
  } catch { /* нет таблицы — оставляем ролевой список */ }

  return [...set]
}

/**
 * Действующий глава хотя бы одной единицы (staff_positions.is_head, позиция не
 * закрыта) — то же правило, что getHeadedUnitIds. Fail-closed: ошибка → false.
 */
async function isActiveUnitHead(personId: string): Promise<boolean> {
  const url = process.env.NEXT_PUBLIC_SUPABASE_URL
  const key = process.env.SUPABASE_SECRET_KEY
    ?? (process.env.NODE_ENV === 'production' ? undefined : process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY)
  if (!url || !key) return false
  try {
    const res = await fetch(
      `${url}/rest/v1/staff_positions?person_id=eq.${personId}&is_head=eq.true&select=end_date`,
      { headers: { apikey: key, Authorization: `Bearer ${key}` } },
    )
    if (!res.ok) return false
    const today = todayISO()
    return ((await res.json()) as { end_date: string | null }[])
      .some(r => r.end_date === null || r.end_date > today)
  } catch {
    return false
  }
}

export async function middleware(request: NextRequest) {
  const { pathname } = request.nextUrl

  if (PUBLIC_API_PREFIXES.some(p => pathname.startsWith(p))) return NextResponse.next()
  if (PUBLIC_PAGES.some(p => pathname.startsWith(p))) return NextResponse.next()

  // «גשר»: личный ключ API (Authorization: Bearer csk_…) — только для /api/**.
  // Ключ заменяет вход: middleware сам проверяет его, ограничения ключа и
  // подкладывает в запрос сессию сотрудника. См. lib/api-keys/middleware.ts.
  if (pathname.startsWith('/api/')) {
    const apiKey = parseApiKey(request.headers.get('authorization'))
    if (apiKey) return handleApiKeyRequest(request, apiKey)
    // «חיבור ל-Claude»: MCP — только по ключу. Без ключа — 401 с адресом
    // метаданных OAuth, с него Claude начинает вход сотрудника.
    if (isMcpPath(pathname)) {
      return NextResponse.json({ error: 'unauthorized' }, {
        status: 401, headers: { 'WWW-Authenticate': mcpWwwAuthenticate(publicOrigin(request), pathname) },
      })
    }
  }

  const token = request.cookies.get(AUTH_CONFIG.cookieName)?.value

  if (pathname === '/') {
    const s = token ? await verifyToken(token) : null
    if (s) {
      // Студентку — в её портал, сотрудника — в дашборд.
      if (s.principal === 'student') return NextResponse.redirect(new URL('/portal', request.url))
      return NextResponse.redirect(new URL('/dashboard', request.url))
    }
    return NextResponse.redirect(new URL('/login', request.url))
  }

  if (!token) return unauthorized(request)

  const session = await verifyToken(token)
  if (!session) return unauthorized(request)

  // Режим «צפייה כמשתמש» (imp_by задан) — ТОЛЬКО ЧТЕНИЕ: любой изменяющий вызов
  // API блокируется, чтобы владелец, глядя глазами сотрудника, ничего случайно
  // не менял от его имени. Выход из режима — /api/auth/stop-impersonate — уже
  // пропущен выше как публичный префикс (/api/auth/).
  // Тот же замок держит служебный read-only аккаунт (тестовый вход для Claude).
  if (isReadOnlySession(session) && pathname.startsWith('/api/') && !['GET', 'HEAD', 'OPTIONS'].includes(request.method)) {
    const loc = request.cookies.get('campus_locale')?.value
    const lang = loc === 'he' || loc === 'en' ? loc : 'ru'
    return NextResponse.json({ error: READONLY_MSG[lang], code: 'impersonation_readonly' }, { status: 403 })
  }

  // ── Портал студентки (/portal/**; /portal/login публичен и обработан выше) ──
  // Только principal:'student' допускается в /portal. Сотрудников держим ВНЕ
  // портала (→ /dashboard). Это чистая проверка токена, без обращений к БД.
  if (pathname.startsWith('/portal')) {
    if (session.principal !== 'student') {
      return NextResponse.redirect(new URL('/dashboard', request.url))
    }
    const response = NextResponse.next()
    response.headers.set('x-person-id', session.person_id)
    return response
  }

  // Студентку держим ВНЕ /dashboard/**, / и прочих staff-страниц → /portal.
  // Только для страниц: её собственные API-вызовы (/api/**) проходят дальше и
  // ограничиваются own-journey проверкой в самих маршрутах.
  if (session.principal === 'student' && !pathname.startsWith('/api/')) {
    return NextResponse.redirect(new URL('/portal', request.url))
  }

  // Module access guard — only for /dashboard/[moduleCode] page routes
  if (pathname.startsWith('/dashboard/')) {
    // Директория страницы использует дефис ('quality-control'), а код модуля в
    // role_privileges — подчёркивание ('quality_control'). Нормализуем, иначе
    // страница не сматчилась бы с PROTECTED_MODULES / accessible.
    const segment = pathname.split('/')[2]
    const moduleCode = segment ? moduleCodeFromSegment(segment) : undefined

    if (moduleCode && PROTECTED_MODULES.has(moduleCode) && !pathname.startsWith('/api/')) {
      if (!session.roles.includes('superadmin')) {
        const accessible = await fetchAccessibleModules(session.roles, session.person_id)
        // «אבטחת מידע»: глава отдела входит и без data_security.access — в
        // ограниченном режиме. Здесь только пропуск к странице; что именно ему
        // видно, считает сама страница (lib/data-security/head-scope.ts).
        if (!accessible.includes(moduleCode)
          && !(moduleCode === 'data_security' && await isActiveUnitHead(session.person_id))) {
          return NextResponse.redirect(new URL('/dashboard', request.url))
        }
      }
    }
  }

  const response = NextResponse.next()
  response.headers.set('x-person-id', session.person_id)
  return response
}

// Локальная карта перевода для middleware: он выполняется в Edge-runtime, где
// недоступен getCookieLocale() (next/headers), а импорт всех messages/*.json
// раздул бы edge-бандл. Нужна ровно одна строка — 'unauthorized' на 3 языках;
// значения совпадают с неймспейсом errors в messages/*.json.
const UNAUTHORIZED_MSG: Record<string, string> = {
  ru: 'Не авторизован',
  he: 'לא מורשה',
  en: 'Not authorized',
}

// Сообщение режима «צפייה כמשתמש» (read-only). Держим здесь, а не в messages/*,
// т.к. middleware работает в Edge-runtime (см. UNAUTHORIZED_MSG выше).
const READONLY_MSG: Record<string, string> = {
  ru: 'Режим просмотра — изменения недоступны',
  he: 'מצב צפייה בלבד — לא ניתן לבצע שינויים',
  en: 'View-only mode — changes are disabled',
}

function unauthorized(request: NextRequest): NextResponse {
  if (request.nextUrl.pathname.startsWith('/api/')) {
    const loc = request.cookies.get('campus_locale')?.value
    const lang = loc === 'he' || loc === 'en' ? loc : 'ru'
    return NextResponse.json({ error: UNAUTHORIZED_MSG[lang], code: 'unauthorized' }, { status: 401 })
  }
  // Портал студентки → её страница входа; всё остальное → вход сотрудника.
  const loginUrl = new URL(request.nextUrl.pathname.startsWith('/portal') ? '/portal/login' : '/login', request.url)
  loginUrl.searchParams.set('from', request.nextUrl.pathname)
  return NextResponse.redirect(loginUrl)
}

export const config = {
  matcher: ['/', '/dashboard/:path*', '/api/:path*', '/portal/:path*'],
}
