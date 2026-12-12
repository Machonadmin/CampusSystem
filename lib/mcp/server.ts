import { ALL_MCP_TOOLS, MAX_RESULT_CHARS, ToolInputError, toolList, type McpTool } from './tools'

/**
 * «חיבור ל-Claude»: протокол MCP (JSON-RPC 2.0) поверх Streamable HTTP, только
 * JSON-ответы, без потоков и без состояния между запросами. Чистая логика без
 * Next: маршрут app/api/mcp/route.ts лишь передаёт сюда тело запроса.
 */

export const SUPPORTED_PROTOCOL_VERSIONS = ['2025-11-25', '2025-06-18', '2025-03-26'] as const
export const DEFAULT_PROTOCOL_VERSION = '2025-06-18'

const INSTRUCTIONS =
  'CampusSystem: the college management system. You act as the signed-in employee and can do exactly what they can do on the system screens, no more. '
  + 'Prefer the dedicated tools (lessons, groups, students, attendance, grades, notes, evaluations, tracks). For anything else, find the route with system_map, read with system_read, and act with system_action: '
  + 'the system checks the employee\'s permissions on every call, as on the screen; a 403 means the employee is not allowed. '
  + 'Login, passwords, access keys and connections are not available here. '
  + 'Before adding, changing or deleting anything, show the employee exactly what you are about to do and ask for confirmation. Deleting cannot be undone.'

/** Адрес «только чтение» (/api/mcp/read): пишущих действий в списке нет. */
const READ_ONLY_INSTRUCTIONS =
  'CampusSystem: the college management system. This connection is READ-ONLY: you act as the signed-in employee and can see exactly what they see on the system screens, '
  + 'but nothing can be added, changed or deleted here. Prefer the dedicated tools (lessons, groups, students, attendance, grades, notes, evaluations, tracks); '
  + 'for anything else, find the route with system_map and read it with system_read. A 403 means the employee is not allowed to see it. '
  + 'If the employee wants to change data, tell them to do it on the system screens.'

export interface McpContext {
  /** Ключ без права добавления: пишущие действия отклоняются. */
  readOnly: boolean
  /**
   * Запись в журнал ключа, КАКОЕ действие вызвано (middleware видит только
   * «POST /api/mcp»). false — записать не удалось: пишущее действие тогда не
   * выполняем (как в middleware: без журнала изменений по ключу нет).
   */
  logTool?: (name: string, allowed: boolean, detail?: string) => Promise<boolean>
}

type Id = string | number | null
interface RpcRequest { jsonrpc?: unknown; id?: unknown; method?: unknown; params?: unknown }

const ok = (id: Id, result: unknown) => ({ jsonrpc: '2.0' as const, id, result })
const err = (id: Id, code: number, message: string) => ({ jsonrpc: '2.0' as const, id, error: { code, message } })

function textResult(text: string, isError: boolean) {
  const t = text.length > MAX_RESULT_CHARS
    ? text.slice(0, MAX_RESULT_CHARS) + '\n…[truncated: the result is too long, ask for a narrower query]'
    : text
  return { content: [{ type: 'text', text: t }], isError }
}

async function callTool(params: unknown, ctx: McpContext, tools: readonly McpTool[]) {
  const p = (params ?? {}) as { name?: unknown; arguments?: unknown }
  const tool = typeof p.name === 'string' ? tools.find(t => t.name === p.name) : undefined
  if (!tool) return null
  const allowed = !(tool.write && ctx.readOnly)
  const rawArgs = (p.arguments && typeof p.arguments === 'object' && !Array.isArray(p.arguments))
    ? p.arguments as Record<string, unknown>
    : {}
  const detail = tool.logDetail ? tool.logDetail(rawArgs) : undefined
  const logged = ctx.logTool ? await ctx.logTool(tool.name, allowed, detail) : true
  if (!allowed) {
    return textResult('This access key is read-only: adding data is not allowed.', true)
  }
  if (!logged && tool.write) {
    return textResult('The system log is unavailable right now, so nothing was added. Try again later.', true)
  }
  const args = rawArgs
  let res: Response
  try {
    res = await tool.run(args)
  } catch (e) {
    if (e instanceof ToolInputError) return textResult(`Invalid input: ${e.message}`, true)
    throw e
  }
  const body = await res.text()
  return textResult(body || `HTTP ${res.status}`, !res.ok)
}

/**
 * Одно сообщение JSON-RPC. null — ответа нет (уведомление или ответ клиента).
 */
export async function handleMcpMessage(
  msg: unknown, ctx: McpContext, tools: readonly McpTool[] = ALL_MCP_TOOLS,
): Promise<ReturnType<typeof ok> | ReturnType<typeof err> | null> {
  if (!msg || typeof msg !== 'object' || Array.isArray(msg)) return err(null, -32600, 'Invalid Request')
  const m = msg as RpcRequest
  const hasId = 'id' in m && (typeof m.id === 'string' || typeof m.id === 'number')
  // Уведомления (без id) и ответы клиента на наши запросы — без ответа.
  if (!hasId) {
    if (typeof m.method === 'string' || 'result' in m || 'error' in m) return null
    return err(null, -32600, 'Invalid Request')
  }
  const id = m.id as string | number
  if (m.jsonrpc !== '2.0' || typeof m.method !== 'string') return err(id, -32600, 'Invalid Request')

  switch (m.method) {
    case 'initialize': {
      const requested = (m.params as { protocolVersion?: unknown } | undefined)?.protocolVersion
      const protocolVersion = typeof requested === 'string' && (SUPPORTED_PROTOCOL_VERSIONS as readonly string[]).includes(requested)
        ? requested
        : DEFAULT_PROTOCOL_VERSION
      return ok(id, {
        protocolVersion,
        capabilities: { tools: { listChanged: false } },
        serverInfo: { name: 'campus-system', title: 'CampusSystem', version: '1.0.0' },
        instructions: tools.some(t => t.write) ? INSTRUCTIONS : READ_ONLY_INSTRUCTIONS,
      })
    }
    case 'ping':
      return ok(id, {})
    case 'tools/list':
      return ok(id, { tools: toolList(tools) })
    case 'tools/call': {
      const result = await callTool(m.params, ctx, tools)
      if (!result) return err(id, -32602, 'Unknown tool')
      return ok(id, result)
    }
    default:
      return err(id, -32601, 'Method not found')
  }
}

/** Тело POST: одно сообщение или пакет. null — отвечать нечего (202). */
export async function handleMcpBody(body: unknown, ctx: McpContext, tools: readonly McpTool[] = ALL_MCP_TOOLS) {
  if (Array.isArray(body)) {
    if (body.length === 0) return err(null, -32600, 'Invalid Request')
    const out = []
    for (const msg of body) {
      const r = await handleMcpMessage(msg, ctx, tools)
      if (r) out.push(r)
    }
    return out.length > 0 ? out : null
  }
  return handleMcpMessage(body, ctx, tools)
}
