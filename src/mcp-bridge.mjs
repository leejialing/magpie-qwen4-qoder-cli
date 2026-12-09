/**
 * 客户端工具的本地 MCP 桥接服务（每个 ACP 会话一个实例）。
 *
 * Qoder CLI (`qodercli --acp`) 在 `session/new` 里接收 `mcpServers`：
 * 把本次 OpenAI 请求的 `body.tools` 映射为 MCP 工具列表（`tools/list`），
 * 当模型调用工具时，CLI 经 `session/request_permission` 获批后回调这里的 `tools/call`。
 * `onCall` 挂起直到外层客户端执行工具并在下一轮请求中回填结果。
 *
 * 安全约束：仅监听 127.0.0.1 随机端口，URL 路径携带随机 48 位十六进制 token，
 * 且用 timingSafeEqual 校验；会话结束时立即销毁所有 socket 并关闭服务。
 */
import { createServer } from 'node:http'
import { Buffer } from 'node:buffer'
import { randomBytes, timingSafeEqual } from 'node:crypto'

const PROTOCOL_VERSION = '2025-06-18'
const MAX_BODY_BYTES = 8 * 1024 * 1024
const TOOL_NAME_LIMIT = 64
/** 默认 MCP server 名称（与 magpie-codebuddy-cli 一致，避免与用户 ~/.qoder/settings.json 里的 magpie hub 重名）。 */
export const BRIDGE_SERVER_NAME = 'client-tools'
/** qodercli 暴露给模型的 MCP 工具名前缀。 */
export const BRIDGE_MCP_PREFIX = `mcp__${BRIDGE_SERVER_NAME}__`

/** 把客户端工具名归一成 MCP 允许的字符集 `[A-Za-z0-9_-]`（最多 64 字符）。 */
export function mcpToolName(name) {
  const cleaned = String(name ?? '')
    .replace(/[^A-Za-z0-9_-]/g, '_')
    .slice(0, TOOL_NAME_LIMIT)
  return cleaned || 'tool'
}

/** 把 OpenAI function.parameters 转成 MCP 要求的顶层 object JSON Schema。 */
export function mcpInputSchema(schema) {
  if (!schema || typeof schema !== 'object' || Array.isArray(schema)) {
    return { type: 'object', properties: {}, additionalProperties: true }
  }
  const out = { ...schema }
  if (out.type !== 'object') {
    return { type: 'object', properties: {}, additionalProperties: true }
  }
  if (!out.properties || typeof out.properties !== 'object' || Array.isArray(out.properties)) {
    out.properties = {}
  }
  if (!Array.isArray(out.required)) delete out.required
  return out
}

/**
 * 把 OpenAI Chat Completions 的 `body.tools` 转成 ToolBridge.setTools 接受的格式。
 * 兼容 `{ type: 'function', function: { name, description, parameters } }` 与扁平格式。
 * @param {unknown} tools
 * @returns {Array<{ name: string, description: string, inputSchema: Record<string, any> }>}
 */
export function openaiToolsToMcpTools(tools) {
  if (!Array.isArray(tools)) return []
  const out = []
  for (const item of tools) {
    if (!item || typeof item !== 'object') continue
    const fn = item.type === 'function' && item.function && typeof item.function === 'object'
      ? item.function
      : item
    const name = typeof fn.name === 'string' ? fn.name.trim() : ''
    if (!name) continue
    out.push({
      name,
      description: typeof fn.description === 'string' ? fn.description : '',
      inputSchema: mcpInputSchema(fn.parameters ?? fn.inputSchema),
    })
  }
  return out
}

/** 工具执行结果转成 MCP tools/call 响应内容。 */
export function toolResult(value) {
  if (value && typeof value === 'object' && !Array.isArray(value) && Array.isArray(value.content)) {
    return { content: value.content, ...(value.isError ? { isError: true } : {}) }
  }
  const text = typeof value === 'string' ? value : JSON.stringify(value ?? null)
  return { content: [{ type: 'text', text }] }
}

function timingSafeEqualsString(provided, expected) {
  if (typeof provided !== 'string' || typeof expected !== 'string') return false
  const a = Buffer.from(provided)
  const b = Buffer.from(expected)
  return a.length === b.length && timingSafeEqual(a, b)
}

function readBody(req) {
  return new Promise((resolve) => {
    let size = 0
    const chunks = []
    req.on('data', (chunk) => {
      size += chunk.length
      if (size > MAX_BODY_BYTES) {
        resolve(null)
        req.destroy()
        return
      }
      chunks.push(chunk)
    })
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')))
    req.on('error', () => resolve(null))
  })
}

/**
 * 单会话 MCP HTTP 桥接服务器。
 * `onCall(clientName, args, meta)` 返回 Promise，resolve 的值会作为 MCP 工具结果回传给 qodercli。
 */
export class ToolBridge {
  #server = null
  #sockets = new Set()
  #token = randomBytes(24).toString('hex')
  #tools = new Map()
  #onCall
  #closed = false
  #name

  /**
   * @param {(name: string, args: Record<string, any>, meta: { progressToken?: unknown }) => Promise<unknown>} onCall
   * @param {{ name?: string }} [options]
   */
  constructor(onCall, options = {}) {
    this.#onCall = onCall
    this.#name = typeof options.name === 'string' && options.name.trim() ? options.name.trim() : BRIDGE_SERVER_NAME
  }
  get token() {
    return this.#token
  }

  get port() {
    const address = this.#server?.address()
    return address && typeof address === 'object' ? address.port : 0
  }

  get path() {
    return `/mcp/${this.#token}`
  }

  get url() {
    return this.port ? `http://127.0.0.1:${this.port}${this.path}` : ''
  }

  /** 传给 ACP `session/new` 的 `mcpServers` 条目（name 默认 `client-tools`）。 */
  get serverEntry() {
    return {
      name: this.#name,
      type: 'http',
      url: this.url,
      headers: [{ name: 'X-Bridge-Token', value: this.#token }],
    }
  }

  /** 设置本次会话暴露给模型的工具列表（`[{ name, description, inputSchema }]`）。 */
  setTools(tools) {
    this.#tools.clear()
    for (const tool of tools ?? []) {
      if (!tool || typeof tool.name !== 'string' || !tool.name) continue
      const mapped = mcpToolName(tool.name)
      if (this.#tools.has(mapped)) continue
      this.#tools.set(mapped, {
        name: mapped,
        clientName: tool.name,
        description: typeof tool.description === 'string' ? tool.description : '',
        inputSchema: mcpInputSchema(tool.inputSchema),
      })
    }
  }

  /** 启动本地 HTTP 服务（127.0.0.1 随机端口）。 */
  async start() {
    if (this.#server) return this
    const server = createServer((req, res) => {
      this.#handle(req, res).catch(() => {
        try {
          if (!res.headersSent) {
            res.writeHead(500, { 'Content-Type': 'application/json' })
            res.end(JSON.stringify({ jsonrpc: '2.0', error: { code: -32603, message: 'bridge failure' }, id: null }))
          } else {
            res.end()
          }
        } catch {
          // 忽略写回错误。
        }
      })
    })
    server.on('connection', (socket) => {
      this.#sockets.add(socket)
      socket.on('close', () => this.#sockets.delete(socket))
    })
    server.keepAliveTimeout = 30_000
    this.#server = server
    await new Promise((resolve, reject) => {
      server.once('error', reject)
      server.listen(0, '127.0.0.1', () => {
        server.removeListener('error', reject)
        resolve()
      })
    })
    return this
  }

  /** 关闭服务并销毁所有活动连接。 */
  async close() {
    if (this.#closed) return
    this.#closed = true
    for (const socket of this.#sockets) {
      try {
        socket.destroy()
      } catch {
        // 忽略
      }
    }
    this.#sockets.clear()
    const server = this.#server
    this.#server = null
    if (!server) return
    await new Promise((resolve) => {
      server.close(() => resolve())
      const timer = setTimeout(resolve, 1000)
      timer.unref?.()
    })
  }

  #authorised(req, pathname) {
    // 路径必须精确匹配 /mcp/<token>；若请求同时带 X-Bridge-Token 头，也必须一致。
    if (!timingSafeEqualsString(pathname, this.path)) return false
    const header = req.headers['x-bridge-token']
    if (header !== undefined) {
      const provided = Array.isArray(header) ? header[0] : header
      if (!timingSafeEqualsString(provided, this.#token)) return false
    }
    return true
  }

  async #handle(req, res) {
    const remote = req.socket?.remoteAddress ?? ''
    if (remote !== '127.0.0.1' && remote !== '::1' && remote !== '::ffff:127.0.0.1') {
      res.writeHead(403)
      res.end()
      return
    }
    const pathname = (req.url ?? '/').split('?', 1)[0]
    if (!this.#authorised(req, pathname)) {
      res.writeHead(401)
      res.end()
      return
    }
    if (req.method !== 'POST') {
      res.writeHead(405, { Allow: 'POST' })
      res.end()
      return
    }

    const body = await readBody(req)
    if (body === null) {
      res.writeHead(413)
      res.end()
      return
    }
    let message
    try {
      message = JSON.parse(body)
    } catch {
      res.writeHead(400, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'parse error' } }))
      return
    }

    const batch = Array.isArray(message) ? message : [message]
    const replies = []
    for (const item of batch) {
      const reply = await this.#dispatch(item)
      if (reply) replies.push(reply)
    }
    if (replies.length === 0) {
      res.writeHead(202)
      res.end()
      return
    }
    const payload = JSON.stringify(replies.length === 1 ? replies[0] : replies)
    res.writeHead(200, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) })
    res.end(payload)
  }

  async #dispatch(message) {
    if (!message || typeof message !== 'object') return null
    const method = typeof message.method === 'string' ? message.method : ''
    const id = message.id
    const params = message.params && typeof message.params === 'object' ? message.params : {}

    // 通知（无 id）不回响应体。
    if (id === undefined) return null

    if (method === 'initialize') {
      return {
        jsonrpc: '2.0',
        id,
        result: {
          protocolVersion: PROTOCOL_VERSION,
          capabilities: { tools: { listChanged: false } },
          serverInfo: { name: this.#name, version: '1.0.0' },
        },
      }
    }
    if (method === 'ping') return { jsonrpc: '2.0', id, result: {} }
    if (method === 'tools/list') {
      return {
        jsonrpc: '2.0',
        id,
        result: {
          tools: [...this.#tools.values()].map((tool) => ({
            name: tool.name,
            description: tool.description || tool.name,
            inputSchema: tool.inputSchema,
          })),
        },
      }
    }
    if (method === 'tools/call') {
      const name = typeof params.name === 'string' ? params.name : ''
      const tool = this.#tools.get(name)
      if (!tool) {
        return { jsonrpc: '2.0', id, result: { content: [{ type: 'text', text: `Unknown tool: ${name}` }], isError: true } }
      }
      const args = params.arguments && typeof params.arguments === 'object' ? params.arguments : {}
      try {
        const value = await this.#onCall(tool.clientName, args, { progressToken: params._meta?.progressToken })
        return { jsonrpc: '2.0', id, result: toolResult(value) }
      } catch (error) {
        return {
          jsonrpc: '2.0',
          id,
          result: { content: [{ type: 'text', text: String(error?.message ?? error) }], isError: true },
        }
      }
    }
    return { jsonrpc: '2.0', id, error: { code: -32601, message: `Method not found: ${method}` } }
  }
}
