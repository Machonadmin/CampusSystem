import { NextRequest, NextResponse } from 'next/server'
import { handleMcpPost } from '@/lib/mcp/http'
import { ALL_MCP_TOOLS } from '@/lib/mcp/tools'

/**
 * POST /api/mcp — MCP-сервер «חיבור לעוזר AI» (Streamable HTTP, только JSON).
 * Вся обработка — lib/mcp/http.ts. Только чтение: /api/mcp/read.
 */

export const dynamic = 'force-dynamic'
export const maxDuration = 60

export async function POST(request: NextRequest) {
  return handleMcpPost(request, { tools: ALL_MCP_TOOLS, readOnly: false })
}

/** Потока событий от сервера нет: Claude работает только POST'ом. */
export async function GET() {
  return new NextResponse(null, { status: 405, headers: { Allow: 'POST' } })
}

export async function DELETE() {
  return new NextResponse(null, { status: 405, headers: { Allow: 'POST' } })
}
