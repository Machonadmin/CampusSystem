import { NextRequest, NextResponse } from 'next/server'
import { handleMcpPost } from '@/lib/mcp/http'
import { READ_ONLY_MCP_TOOLS } from '@/lib/mcp/tools'

/**
 * POST /api/mcp/read — тот же MCP-сервер, но только чтение (решение владельца
 * 12.12.2026). Для ChatGPT на личных подписках (Plus/Pro), которые не
 * принимают подключение с пишущими действиями. Пишущих действий нет ни в
 * списке, ни при вызове: даже ключ с правом добавления здесь ничего не меняет.
 */

export const dynamic = 'force-dynamic'
export const maxDuration = 60

export async function POST(request: NextRequest) {
  return handleMcpPost(request, { tools: READ_ONLY_MCP_TOOLS, readOnly: true })
}

/** Потока событий от сервера нет: работа только POST'ом. */
export async function GET() {
  return new NextResponse(null, { status: 405, headers: { Allow: 'POST' } })
}

export async function DELETE() {
  return new NextResponse(null, { status: 405, headers: { Allow: 'POST' } })
}
