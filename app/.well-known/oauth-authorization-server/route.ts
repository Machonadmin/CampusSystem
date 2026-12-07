import { NextRequest, NextResponse } from 'next/server'
import { authorizationServerMetadata, publicOrigin } from '@/lib/oauth/core'

/** RFC 8414 — «חיבור ל-Claude»: где входить и где получать ключ. */
export function GET(request: NextRequest) {
  return NextResponse.json(authorizationServerMetadata(publicOrigin(request)), {
    headers: { 'Cache-Control': 'public, max-age=300', 'Access-Control-Allow-Origin': '*' },
  })
}
