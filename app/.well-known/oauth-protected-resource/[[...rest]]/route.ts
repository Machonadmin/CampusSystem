import { NextRequest, NextResponse } from 'next/server'
import { protectedResourceMetadata, publicOrigin } from '@/lib/oauth/core'

/**
 * RFC 9728 — «חיבור ל-Claude»: какой сервер выдаёт доступ к /api/mcp.
 * Отвечает и на /.well-known/oauth-protected-resource, и на
 * /.well-known/oauth-protected-resource/api/mcp (так ищет Claude без подсказки).
 */
export function GET(request: NextRequest) {
  return NextResponse.json(protectedResourceMetadata(publicOrigin(request)), {
    headers: { 'Cache-Control': 'public, max-age=300', 'Access-Control-Allow-Origin': '*' },
  })
}
