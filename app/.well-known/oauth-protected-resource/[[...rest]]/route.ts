import { NextRequest, NextResponse } from 'next/server'
import { MCP_READ_PATH, protectedResourceMetadata, publicOrigin } from '@/lib/oauth/core'

/**
 * RFC 9728 — «חיבור ל-Claude»: какой сервер выдаёт доступ к /api/mcp.
 * Отвечает и на /.well-known/oauth-protected-resource, и на
 * /.well-known/oauth-protected-resource/api/mcp (так ищет Claude без подсказки).
 * …/api/mcp/read — адрес «только чтение» (ChatGPT на Plus/Pro).
 */
export function GET(request: NextRequest) {
  const suffix = request.nextUrl.pathname.replace(/^\/\.well-known\/oauth-protected-resource/, '')
  const path = suffix === MCP_READ_PATH ? MCP_READ_PATH : undefined
  return NextResponse.json(protectedResourceMetadata(publicOrigin(request), path), {
    headers: { 'Cache-Control': 'public, max-age=300', 'Access-Control-Allow-Origin': '*' },
  })
}
