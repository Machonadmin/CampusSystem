import { describe, it, expect, vi } from 'vitest'

vi.mock('./tools', async () => {
  class ToolInputError extends Error {}
  const tools = [
    { name: 'read_it', title: 'Read', description: 'r', inputSchema: { type: 'object' }, write: false,
      run: async () => Response.json({ hello: 'world' }) },
    { name: 'add_it', title: 'Add', description: 'a', inputSchema: { type: 'object' }, write: true,
      run: async () => Response.json({ error: 'exists' }, { status: 409 }) },
    { name: 'bad_input', title: 'Bad', description: 'b', inputSchema: { type: 'object' }, write: false,
      run: async () => { throw new ToolInputError('"x" is required') } },
    { name: 'big', title: 'Big', description: 'g', inputSchema: { type: 'object' }, write: false,
      run: async () => new Response('x'.repeat(200_000)) },
  ]
  return {
    MCP_TOOLS: tools,
    ALL_MCP_TOOLS: tools,
    MAX_RESULT_CHARS: 100_000,
    ToolInputError,
    toolList: (t: typeof tools) => t.map(x => ({ name: x.name, title: x.title, annotations: { readOnlyHint: !x.write, destructiveHint: false } })),
  }
})

import { handleMcpMessage, handleMcpBody, DEFAULT_PROTOCOL_VERSION } from './server'

const rw = { readOnly: false }
const call = (name: string, ctx = rw) =>
  handleMcpMessage({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: {} } }, ctx)

describe('MCP protocol', () => {
  it('initialize echoes a supported version, else the default', async () => {
    const a = await handleMcpMessage({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-11-25' } }, rw)
    expect((a as { result: { protocolVersion: string } }).result.protocolVersion).toBe('2025-11-25')
    const b = await handleMcpMessage({ jsonrpc: '2.0', id: 2, method: 'initialize', params: { protocolVersion: '1999-01-01' } }, rw)
    const res = (b as { result: { protocolVersion: string; capabilities: unknown } }).result
    expect(res.protocolVersion).toBe(DEFAULT_PROTOCOL_VERSION)
    expect(res.capabilities).toEqual({ tools: { listChanged: false } })
  })

  it('notifications get no answer; a batch of only notifications → null', async () => {
    expect(await handleMcpMessage({ jsonrpc: '2.0', method: 'notifications/initialized' }, rw)).toBeNull()
    expect(await handleMcpBody([{ jsonrpc: '2.0', method: 'notifications/initialized' }], rw)).toBeNull()
  })

  it('ping, tools/list, unknown method', async () => {
    expect(await handleMcpMessage({ jsonrpc: '2.0', id: 'a', method: 'ping' }, rw)).toEqual({ jsonrpc: '2.0', id: 'a', result: {} })
    const list = await handleMcpMessage({ jsonrpc: '2.0', id: 1, method: 'tools/list' }, rw) as { result: { tools: { name: string }[] } }
    expect(list.result.tools.map(t => t.name)).toEqual(['read_it', 'add_it', 'bad_input', 'big'])
    const unk = await handleMcpMessage({ jsonrpc: '2.0', id: 1, method: 'resources/list' }, rw) as { error: { code: number } }
    expect(unk.error.code).toBe(-32601)
  })

  it('invalid requests', async () => {
    expect((await handleMcpMessage('x', rw) as { error: { code: number } }).error.code).toBe(-32600)
    expect((await handleMcpMessage({ id: 1, method: 'ping' }, rw) as { error: { code: number } }).error.code).toBe(-32600)
    expect((await handleMcpBody([], rw) as { error: { code: number } }).error.code).toBe(-32600)
  })

  it('tools/call: result, route error, unknown tool, bad input', async () => {
    const ok = await call('read_it') as { result: { content: { text: string }[]; isError: boolean } }
    expect(ok.result.isError).toBe(false)
    expect(JSON.parse(ok.result.content[0].text)).toEqual({ hello: 'world' })

    const conflict = await call('add_it') as { result: { isError: boolean } }
    expect(conflict.result.isError).toBe(true)

    const unk = await call('nope') as { error: { code: number } }
    expect(unk.error.code).toBe(-32602)

    const bad = await call('bad_input') as { result: { isError: boolean; content: { text: string }[] } }
    expect(bad.result.isError).toBe(true)
    expect(bad.result.content[0].text).toContain('"x" is required')
  })

  it('read-only key cannot use writing tools', async () => {
    const r = await call('add_it', { readOnly: true }) as { result: { isError: boolean; content: { text: string }[] } }
    expect(r.result.isError).toBe(true)
    expect(r.result.content[0].text).toContain('read-only')
    const ok = await call('read_it', { readOnly: true }) as { result: { isError: boolean } }
    expect(ok.result.isError).toBe(false)
  })

  it('long results are truncated', async () => {
    const r = await call('big') as { result: { content: { text: string }[] } }
    expect(r.result.content[0].text.length).toBeLessThan(100_200)
    expect(r.result.content[0].text).toContain('truncated')
  })

  it('logs which tool was called; without a log nothing is added', async () => {
    const seen: [string, boolean][] = []
    const ok = { readOnly: false, logTool: async (n: string, a: boolean) => { seen.push([n, a]); return true } }
    await call('read_it', ok)
    await call('add_it', { ...ok, readOnly: true })
    expect(seen).toEqual([['read_it', true], ['add_it', false]])

    const broken = { readOnly: false, logTool: async () => false }
    const r = await call('read_it', broken) as { result: { isError: boolean } }
    expect(r.result.isError).toBe(false)
    const w = await call('add_it', broken) as { result: { isError: boolean; content: { text: string }[] } }
    expect(w.result.isError).toBe(true)
    expect(w.result.content[0].text).toContain('nothing was added')
  })
})
