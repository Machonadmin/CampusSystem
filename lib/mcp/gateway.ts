import { AsyncLocalStorage } from 'node:async_hooks'
import { NextRequest } from 'next/server'
import type { ApiRouteEntry, HttpMethod } from './gateway-types'

/**
 * «שער» חיבור Claude (решение владельца 08.12.2026): через Claude сотрудник
 * может всё, что может на экранах системы, — «אותן יכולות בדיוק כמו בהרשאות».
 *
 * Как и остальные инструменты (lib/mcp/tools.ts), шлюз вызывает СУЩЕСТВУЮЩИЙ
 * обработчик маршрута в том же процессе. Сессию сотрудника маршрут берёт из
 * cookie, которую подложил middleware по ключу, поэтому каждую проверку прав
 * делает сам маршрут — ровно как при нажатии кнопки на экране.
 *
 * Чего через шлюз нет никогда (GATEWAY_DENIED_PREFIXES): вход/пароли и
 * «צפייה כמשתמש», ключи и подключения, сам MCP, служебные (cron, debug,
 * dev-login, agent), портал студентки, push-подписки браузера.
 *
 * Ключ «только чтение»: шлюз пишет только через инструмент system_action,
 * а он помечен write — MCP-сервер отклоняет его для такого ключа.
 */

export const GATEWAY_DENIED_PREFIXES: readonly string[] = [
  '/api/auth',
  '/api/oauth',          // и /api/oauth-consent
  '/api/settings/api-keys',
  '/api/mcp',
  '/api/cron',
  '/api/debug',
  '/api/dev-login',
  '/api/agent',
  '/api/portal',
  '/api/push',
]

export function isDeniedPath(path: string): boolean {
  return GATEWAY_DENIED_PREFIXES.some(p => path === p || path.startsWith(p + '/') || path.startsWith(p + '-'))
}

export class GatewayInputError extends Error {}

const SEGMENT_RE = /^[A-Za-z0-9._~%@:-]+$/

/** Разобрать и проверить путь, который прислал Claude. */
export function normalizePath(raw: string): string {
  let path = raw.trim()
  const q = path.indexOf('?')
  if (q >= 0) throw new GatewayInputError('Put query parameters in "query", not in "path"')
  if (!path.startsWith('/')) path = '/' + path
  if (!path.startsWith('/api/')) throw new GatewayInputError('"path" must start with /api/')
  if (path.length > 300) throw new GatewayInputError('"path" is too long')
  path = path.replace(/\/+$/, '')
  const segs = path.split('/').slice(1)
  for (const s of segs) {
    if (!s || s === '.' || s === '..' || !SEGMENT_RE.test(s)) throw new GatewayInputError(`Invalid path segment "${s}"`)
  }
  return path
}

export interface RouteMatch {
  entry: ApiRouteEntry
  params: Record<string, string>
}

/**
 * Найти маршрут по фактическому пути. Из нескольких совпадений берём самый
 * «конкретный» (больше статических сегментов) — как сам Next.
 */
export function matchRoute(catalog: readonly ApiRouteEntry[], path: string): RouteMatch | null {
  const segs = path.split('/').slice(1)
  let best: { m: RouteMatch; score: number } | null = null
  for (const entry of catalog) {
    const pat = entry.path.split('/').slice(1)
    if (pat.length !== segs.length) continue
    const params: Record<string, string> = {}
    let score = 0
    let ok = true
    for (let i = 0; i < pat.length; i++) {
      const dyn = /^\[([^\].]+)\]$/.exec(pat[i])
      if (dyn) { params[dyn[1]] = decodeURIComponent(segs[i]) }
      else if (pat[i] === segs[i]) score++
      else { ok = false; break }
    }
    if (ok && (!best || score > best.score)) best = { m: { entry, params }, score }
  }
  return best?.m ?? null
}

/** Отметка «вызов идёт через шлюз Claude» — её не подделать заголовком запроса. */
const gatewayStore = new AsyncLocalStorage<true>()

export function inMcpGateway(): boolean {
  return gatewayStore.getStore() === true
}

const INTERNAL_BASE = 'http://internal.invalid'

export interface GatewayCall {
  method: HttpMethod
  path: string
  query?: Record<string, string>
  body?: unknown
}

/** Выполнить вызов маршрута. Ответ — как вернул маршрут. */
export async function callRoute(catalog: readonly ApiRouteEntry[], call: GatewayCall): Promise<Response> {
  const path = normalizePath(call.path)
  if (isDeniedPath(path)) {
    return Response.json({ error: 'This part of the system is not available through Claude.' }, { status: 403 })
  }
  const match = matchRoute(catalog, path)
  if (!match) return Response.json({ error: `No such system route: ${path}. Use system_map to find routes.` }, { status: 404 })
  if (!match.entry.methods.includes(call.method)) {
    return Response.json({ error: `${call.method} is not supported on ${match.entry.path}. Supported: ${match.entry.methods.join(', ')}` }, { status: 405 })
  }

  const url = new URL(path, INTERNAL_BASE)
  for (const [k, v] of Object.entries(call.query ?? {})) url.searchParams.set(k, v)
  const hasBody = call.method !== 'GET' && call.body !== undefined
  const request = new NextRequest(url, {
    method: call.method,
    ...(hasBody ? { body: JSON.stringify(call.body), headers: { 'content-type': 'application/json' } } : {}),
  })

  const mod = await match.entry.load()
  const handler = mod[call.method]
  if (typeof handler !== 'function') {
    return Response.json({ error: `${call.method} is not supported on ${match.entry.path}` }, { status: 405 })
  }
  const res = await gatewayStore.run(true, () => handler(request, { params: Promise.resolve(match.params) }))
  return res ?? Response.json({ error: 'No response' }, { status: 500 })
}

/** Ответ маршрута → текст для Claude. Файлы (PDF, картинки) не передаём. */
export async function responseText(res: Response): Promise<string> {
  const type = res.headers.get('content-type') ?? ''
  if (!type || type.includes('json') || type.startsWith('text/')) {
    const text = await res.text()
    return text || `HTTP ${res.status}`
  }
  return JSON.stringify({
    status: res.status,
    file: { content_type: type, size: res.headers.get('content-length') },
    note: 'This route returns a file. Files cannot be passed through Claude: open it on the system screen.',
  })
}

/** Карта системы для Claude: без фильтра — разделы и пути, с фильтром — и описания. */
export function systemMap(catalog: readonly ApiRouteEntry[], area: string | undefined, search: string | undefined) {
  const visible = catalog.filter(e => !isDeniedPath(e.path))
  const areaOf = (p: string) => p.split('/')[2] ?? ''
  const a = (area ?? '').trim().replace(/^\/?(api\/)?/, '').replace(/\/+$/, '')
  const needle = (search ?? '').trim().toLowerCase()
  if (!a && !needle) {
    const areas = new Map<string, string[]>()
    for (const e of visible) {
      const list = areas.get(areaOf(e.path)) ?? []
      list.push(`${e.methods.join(',')} ${e.path}`)
      areas.set(areaOf(e.path), list)
    }
    return {
      how_to: 'Call system_map again with "area" (e.g. "education") or "search" to get descriptions. Path parts in [brackets] are ids to fill in.',
      areas: [...areas.entries()].map(([name, routes]) => ({ area: name, routes })),
    }
  }
  const rows = visible.filter(e =>
    (!a || e.path === `/api/${a}` || e.path.startsWith(`/api/${a}/`))
    && (!needle || e.path.toLowerCase().includes(needle) || e.summary.toLowerCase().includes(needle)))
  return {
    total: rows.length,
    routes: rows.slice(0, 150).map(e => ({ path: e.path, methods: e.methods, summary: e.summary })),
  }
}
