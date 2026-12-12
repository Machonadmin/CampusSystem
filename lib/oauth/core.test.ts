import { describe, it, expect } from 'vitest'
import {
  isAllowedRedirectUri, assistantForRedirect, redirectMatches, pkceMatches, authorizationServerMetadata,
  protectedResourceMetadata, mcpWwwAuthenticate, publicOrigin, newAccessToken, isMcpPath,
} from './core'
import { parseApiKey } from '@/lib/api-keys/policy'

describe('isAllowedRedirectUri', () => {
  it('allows Claude callbacks and loopback /callback', () => {
    expect(isAllowedRedirectUri('https://claude.ai/api/mcp/auth_callback')).toBe(true)
    expect(isAllowedRedirectUri('https://claude.com/api/mcp/auth_callback')).toBe(true)
    expect(isAllowedRedirectUri('http://localhost:33418/callback')).toBe(true)
    expect(isAllowedRedirectUri('http://127.0.0.1:5000/callback')).toBe(true)
  })
  it('refuses anything else', () => {
    expect(isAllowedRedirectUri('https://evil.example/api/mcp/auth_callback')).toBe(false)
    expect(isAllowedRedirectUri('https://claude.ai.evil.example/api/mcp/auth_callback')).toBe(false)
    expect(isAllowedRedirectUri('https://claude.ai/other')).toBe(false)
    expect(isAllowedRedirectUri('http://localhost:1/other')).toBe(false)
    expect(isAllowedRedirectUri('https://localhost/callback')).toBe(false)
    expect(isAllowedRedirectUri('http://user:pw@localhost/callback')).toBe(false)
    expect(isAllowedRedirectUri('http://localhost.evil.example/callback')).toBe(false)
    expect(isAllowedRedirectUri('not a url')).toBe(false)
  })
})

describe('assistantForRedirect (ChatGPT)', () => {
  it('allows ChatGPT connector callbacks and names the assistant', () => {
    expect(assistantForRedirect('https://chatgpt.com/connector_platform_oauth_redirect')).toBe('ChatGPT')
    expect(assistantForRedirect('https://chatgpt.com/connector/oauth/abc_DEF-123')).toBe('ChatGPT')
    expect(assistantForRedirect('https://claude.ai/api/mcp/auth_callback')).toBe('Claude')
    expect(assistantForRedirect('http://localhost:1234/callback')).toBe('Claude')
  })
  it('refuses look-alikes', () => {
    expect(assistantForRedirect('https://chatgpt.com.evil.example/connector_platform_oauth_redirect')).toBeNull()
    expect(assistantForRedirect('https://evil.example/connector/oauth/abc')).toBeNull()
    expect(assistantForRedirect('http://chatgpt.com/connector/oauth/abc')).toBeNull()
    expect(assistantForRedirect('https://chatgpt.com/connector/oauth/abc/extra')).toBeNull()
    expect(assistantForRedirect('https://chatgpt.com/connector/oauth/abc?x=1')).toBeNull()
    expect(assistantForRedirect('https://chatgpt.com:8443/connector/oauth/abc')).toBeNull()
    expect(assistantForRedirect('https://user@chatgpt.com/connector/oauth/abc')).toBeNull()
    expect(assistantForRedirect('https://chatgpt.com/other')).toBeNull()
  })
})

describe('redirectMatches', () => {
  it('exact match for web callbacks, any port for loopback', () => {
    const reg = ['https://claude.ai/api/mcp/auth_callback', 'http://localhost:1234/callback']
    expect(redirectMatches(reg, 'https://claude.ai/api/mcp/auth_callback')).toBe(true)
    expect(redirectMatches(reg, 'https://claude.com/api/mcp/auth_callback')).toBe(false)
    expect(redirectMatches(reg, 'http://localhost:9999/callback')).toBe(true)
    expect(redirectMatches(reg, 'http://127.0.0.1:9999/callback')).toBe(false)
  })
})

describe('pkceMatches', () => {
  it('checks S256 (RFC 7636 appendix B vector)', async () => {
    const verifier = 'dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk'
    expect(await pkceMatches(verifier, 'E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM')).toBe(true)
    expect(await pkceMatches(verifier, 'E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cX')).toBe(false)
    expect(await pkceMatches('short', 'x')).toBe(false)
  })
})

describe('metadata', () => {
  it('points to this system', () => {
    const as = authorizationServerMetadata('https://campus.example')
    expect(as.issuer).toBe('https://campus.example')
    expect(as.token_endpoint).toBe('https://campus.example/api/oauth/token')
    expect(as.code_challenge_methods_supported).toEqual(['S256'])
    const pr = protectedResourceMetadata('https://campus.example')
    expect(pr.resource).toBe('https://campus.example/api/mcp')
    expect(pr.authorization_servers).toEqual(['https://campus.example'])
    expect(mcpWwwAuthenticate('https://campus.example'))
      .toBe('Bearer resource_metadata="https://campus.example/.well-known/oauth-protected-resource", scope="campus"')
  })
  it('publicOrigin uses forwarded host only when it looks like a host', () => {
    const r = (h: Record<string, string>) => ({ headers: { get: (n: string) => h[n] ?? null }, nextUrl: { origin: 'http://internal:3000' } })
    expect(publicOrigin(r({ 'x-forwarded-host': 'campus.example', 'x-forwarded-proto': 'https' }))).toBe('https://campus.example')
    expect(publicOrigin(r({ 'x-forwarded-host': 'evil.example/"x' }))).toBe('http://internal:3000')
    expect(publicOrigin(r({}))).toBe('http://internal:3000')
  })
  it('access token is a regular bridge key', () => {
    const tok = newAccessToken()
    expect(parseApiKey(`Bearer ${tok}`)).toBe(tok)
  })

  it('read-only MCP address has its own resource and metadata URL', () => {
    expect(isMcpPath('/api/mcp')).toBe(true)
    expect(isMcpPath('/api/mcp/read')).toBe(true)
    expect(isMcpPath('/api/mcp/other')).toBe(false)
    expect(protectedResourceMetadata('https://campus.example', '/api/mcp/read').resource).toBe('https://campus.example/api/mcp/read')
    expect(protectedResourceMetadata('https://campus.example', '/evil').resource).toBe('https://campus.example/api/mcp')
    expect(mcpWwwAuthenticate('https://campus.example', '/api/mcp/read'))
      .toBe('Bearer resource_metadata="https://campus.example/.well-known/oauth-protected-resource/api/mcp/read", scope="campus"')
    expect(mcpWwwAuthenticate('https://campus.example', '/api/mcp'))
      .toBe('Bearer resource_metadata="https://campus.example/.well-known/oauth-protected-resource", scope="campus"')
  })
})
