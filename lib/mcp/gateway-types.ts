/** Один маршрут системы в карте «שער» (lib/mcp/api-catalog.generated.ts). */
export type HttpMethod = 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE'

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export type RouteHandler = (request: any, ctx?: any) => Promise<Response | undefined> | Response | undefined

export interface ApiRouteEntry {
  /** Шаблон пути, напр. /api/education/journeys/[id]/track */
  path: string
  methods: HttpMethod[]
  /** Первый комментарий файла маршрута (как правило, по-русски). */
  summary: string
  load: () => Promise<Partial<Record<HttpMethod, RouteHandler>> & Record<string, unknown>>
}
