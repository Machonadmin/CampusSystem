import { NextRequest, NextResponse } from 'next/server'
import { getSession } from '@/lib/auth/session'
import { isApiKeySession } from '@/lib/auth/jwt'
import { handleMcpBody } from '@/lib/mcp/server'
import { mcpWwwAuthenticate, publicOrigin } from '@/lib/oauth/core'

/**
 * POST /api/mcp — MCP-сервер «חיבור ל-Claude» (Streamable HTTP, только JSON).
 *
 * Сюда доходит только запрос с ключом (csk_…): middleware проверил ключ,
 * записал его в журнал и подложил сессию сотрудника. Без ключа middleware уже
 * ответил 401 с WWW-Authenticate; здесь та же проверка ещё раз — на случай,
 * если запрос пришёл с обычной cookie браузера.
 */

export const dynamic = 'force-dynamic'
export const maxDuration = 60

function unauthorized(request: NextRequest) {
  return NextResponse.json(
    { error: 'unauthorized' },
    { status: 401, headers: { 'WWW-Authenticate': mcpWwwAuthenticate(publicOrigin(request)) } },
  )
}

export async function POST(request: NextRequest) {
  const session = await getSession()
  if (!session || !isApiKeySession(session)) return unauthorized(request)

  let body: unknown
  try {
    body = await request.json()
  } catch {
    return NextResponse.json({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } }, { status: 400 })
  }

  const result = await handleMcpBody(body, { readOnly: !!session.read_only })
  if (result === null) return new NextResponse(null, { status: 202 })
  return NextResponse.json(result, { headers: { 'Cache-Control': 'no-store' } })
}

/** Потока событий от сервера нет: Claude работает только POST'ом. */
export async function GET() {
  return new NextResponse(null, { status: 405, headers: { Allow: 'POST' } })
}

export async function DELETE() {
  return new NextResponse(null, { status: 405, headers: { Allow: 'POST' } })
}
