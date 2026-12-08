import { describe, it, expect } from 'vitest'
import { GatewayInputError, isDeniedPath, matchRoute, normalizePath, systemMap, callRoute, inMcpGateway } from './gateway'
import type { ApiRouteEntry } from './gateway-types'

const entry = (path: string, methods: ApiRouteEntry['methods'], load: ApiRouteEntry['load'] = async () => ({})): ApiRouteEntry =>
  ({ path, methods, summary: `about ${path}`, load })

describe('MCP gateway', () => {
  it('normalizePath accepts real paths and refuses tricks', () => {
    expect(normalizePath('api/persons/')).toBe('/api/persons')
    expect(() => normalizePath('/api/persons?x=1')).toThrow(GatewayInputError)
    expect(() => normalizePath('/api/../auth')).toThrow(GatewayInputError)
    expect(() => normalizePath('/settings')).toThrow(GatewayInputError)
    expect(() => normalizePath('/api/a//b')).toThrow(GatewayInputError)
  })

  it('denied areas', () => {
    for (const p of ['/api/auth/login', '/api/auth/impersonate', '/api/oauth/token', '/api/oauth-consent', '/api/settings/api-keys/1/revoke', '/api/mcp', '/api/cron/reminders', '/api/portal/me', '/api/agent/feedback'])
      expect(isDeniedPath(p)).toBe(true)
    for (const p of ['/api/persons', '/api/settings/security', '/api/education/students', '/api/authors'])
      expect(isDeniedPath(p)).toBe(false)
  })

  it('matchRoute prefers static segments and fills params', () => {
    const cat = [entry('/api/x/[id]', ['GET']), entry('/api/x/new', ['GET']), entry('/api/x/[id]/y/[yid]', ['PATCH'])]
    expect(matchRoute(cat, '/api/x/new')!.entry.path).toBe('/api/x/new')
    expect(matchRoute(cat, '/api/x/42')!.params).toEqual({ id: '42' })
    expect(matchRoute(cat, '/api/x/1/y/2')!.params).toEqual({ id: '1', yid: '2' })
    expect(matchRoute(cat, '/api/x')).toBeNull()
  })

  it('callRoute passes method, query, body and params, and marks the call as gateway', async () => {
    let seen: Record<string, unknown> = {}
    const cat = [entry('/api/x/[id]', ['PATCH'], async () => ({
      PATCH: async (req: Request, ctx: { params: Promise<{ id: string }> }) => {
        seen = { method: req.method, q: new URL(req.url).searchParams.get('a'), body: await req.json(), id: (await ctx.params).id, gw: inMcpGateway() }
        return Response.json({ ok: true })
      },
    }))]
    const res = await callRoute(cat, { method: 'PATCH', path: '/api/x/7', query: { a: 'b' }, body: { n: 1 } })
    expect(res.status).toBe(200)
    expect(seen).toEqual({ method: 'PATCH', q: 'b', body: { n: 1 }, id: '7', gw: true })
    expect(inMcpGateway()).toBe(false)
    expect((await callRoute(cat, { method: 'DELETE', path: '/api/x/7' })).status).toBe(405)
  })

  it('systemMap: areas without filter, descriptions with filter, denied hidden', () => {
    const cat = [entry('/api/persons', ['GET']), entry('/api/education/students', ['GET']), entry('/api/auth/login', ['POST'])]
    const all = systemMap(cat, undefined, undefined) as { areas: Array<{ area: string }> }
    expect(all.areas.map(a => a.area).sort()).toEqual(['education', 'persons'])
    const edu = systemMap(cat, 'education', undefined) as { routes: Array<{ path: string; summary: string }> }
    expect(edu.routes).toEqual([{ path: '/api/education/students', methods: ['GET'], summary: 'about /api/education/students' }])
  })
})
