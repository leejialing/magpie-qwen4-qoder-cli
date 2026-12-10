/**
 * OpenAI Chat Completions ↔ Qoder CLI ACP 转发器（含本地 MCP 工具桥接）。
 *
 * 用于 HTTP Responses 通道不支持的 17 个模型（dmodel / smodel / cmodel 等）：
 * - 当请求携带 `body.tools` 时，为本次会话启动一次性本地 `ToolBridge`（127.0.0.1 随机端口 + 随机 token 路径），
 *   通过 `session/new` 的 `mcpServers: [bridge.serverEntry]`（name: `client-tools`）交给 qodercli；
 * - 模型决定调工具时，qodercli 发 `session/request_permission` → 客户端回 `allow_once`（如 `proceed_once`）→
 *   qodercli 回调 MCP `tools/call` → 插件挂起该 MCP 调用并把 OpenAI `tool_calls`（`finish_reason: "tool_calls"`）
 *   返回给调用方；
 * - 调用方执行工具并在下一轮请求带回 `role: "tool"` 结果时，插件按 `tool_call_id` 唤醒挂起的 MCP 调用，
 *   让 qodercli 在同一会话中继续生成直至 `end_turn`，结束后立即关闭子进程与 MCP 桥接。
 */
import { randomUUID } from 'node:crypto'
import {
  AcpClient,
  DEFAULT_ACP_INIT_TIMEOUT_MS,
  DEFAULT_ACP_PROMPT_TIMEOUT_MS,
  DEFAULT_ACP_REQUEST_TIMEOUT_MS,
  acpLaunchFor,
} from './acp.mjs'
import { sanitizeText } from './forward.mjs'
import { BRIDGE_SERVER_NAME, ToolBridge, openaiToolsToMcpTools } from './mcp-bridge.mjs'
import { acpLaunchArgs } from './native-tools.mjs'
import { ALIAS_MODEL, PROVIDER, isCustomProviderModel, newCallId, resolveUpstreamModel } from './models.mjs'
import { contentText } from './translate.mjs'

/** 同时挂起的客户端工具调用上限。 */
const HELD_LIMIT = 256
/** 单次 MCP tools/call 挂起等待客户端结果的软超时（防 qodercli MCP 客户端先超时）。 */
const DEFAULT_TOOL_DEADLINE_MS = 120_000
/** 工具返回后等待客户端下一轮请求的最长时间（超时自动回收子进程与 MCP 服务）。 */
const DEFAULT_TOOL_RESULT_TIMEOUT_MS = 300_000

function stillRunningText(call) {
  return (
    `The tool ${call.name} is still running on the client. Its result will be sent in a follow-up message. ` +
    'Do not call it again; end this turn and wait for the result.'
  )
}

/** 解析 data:<mime>;base64,<data> URL，用于 ACP image prompt 块。 */
function parseBase64DataUrl(url) {
  const match = /^data:([^;,]+);base64,([A-Za-z0-9+/=\s]+)$/.exec(String(url ?? '').trim())
  if (!match) return null
  return { mimeType: match[1].trim(), data: match[2].replace(/\s+/g, '') }
}

/** 从 OpenAI content 里提取内联 base64 图片（ACP image 块）。 */
function extractAcpImages(content) {
  const images = []
  if (!Array.isArray(content)) return images
  for (const part of content) {
    if (!part || typeof part !== 'object') continue
    if (part.type !== 'image_url' && part.type !== 'input_image' && part.type !== 'image') continue
    let url = null
    if (typeof part.image_url === 'string') url = part.image_url
    else if (part.image_url && typeof part.image_url.url === 'string') url = part.image_url.url
    else if (typeof part.url === 'string') url = part.url
    else if (typeof part.image === 'string') url = part.image
    else if (part.source?.type === 'base64' && typeof part.source.data === 'string') {
      images.push({ type: 'image', mimeType: part.source.media_type || 'image/png', data: part.source.data })
      continue
    }
    const parsed = parseBase64DataUrl(url)
    if (parsed) images.push({ type: 'image', mimeType: parsed.mimeType, data: parsed.data })
  }
  return images
}

/**
 * 把 OpenAI Chat Completions 的 messages 转成 ACP `session/prompt` 的 prompt 内容块数组。
 * - 单条纯 user 消息直接透传原文，不额外加角色前缀；
 * - 多轮对话或含 system/assistant/tool 消息时，按角色拼接保留完整上下文；
 * - data URL 图片转换成 ACP `{ type: 'image', mimeType, data }` 块。
 *
 * @param {Record<string, any>} body
 * @returns {Array<Record<string, any>>}
 */
export function messagesToAcpPrompt(body) {
  const messages = Array.isArray(body?.messages) ? body.messages : []
  if (messages.length === 0) return [{ type: 'text', text: '' }]

  const images = []
  for (const msg of messages) {
    images.push(...extractAcpImages(msg?.content))
  }

  if (messages.length === 1 && messages[0]?.role === 'user') {
    const text = contentText(messages[0].content)
    return [{ type: 'text', text }, ...images]
  }

  const sections = []
  for (const msg of messages) {
    if (!msg || typeof msg !== 'object') continue
    const role = String(msg.role ?? 'user').trim().toLowerCase()
    const label = role === 'system' || role === 'developer'
      ? 'System'
      : role === 'assistant'
        ? 'Assistant'
        : role === 'tool'
          ? 'Tool'
          : 'User'
    const parts = []
    const text = contentText(msg.content).trim()
    if (text) parts.push(text)
    if (role === 'assistant' && Array.isArray(msg.tool_calls) && msg.tool_calls.length > 0) {
      for (const tc of msg.tool_calls) {
        const name = tc?.function?.name ?? tc?.name ?? 'tool'
        const args = tc?.function?.arguments ?? ''
        parts.push(`[tool_call ${name}(${args})]`)
      }
    }
    if (parts.length > 0) sections.push(`[${label}]\n${parts.join('\n')}`)
  }

  const combined = sections.join('\n\n')
  return [{ type: 'text', text: combined }, ...images]
}

/** ACP stopReason → OpenAI finish_reason。 */
export function mapAcpStopReason(stopReason) {
  switch (stopReason) {
    case 'max_tokens':
      return 'length'
    case 'refusal':
    case 'content_filter':
      return 'content_filter'
    case 'end_turn':
    case 'cancelled':
    default:
      return 'stop'
  }
}

/** ACP usage → OpenAI usage。缺失时返回 null。 */
export function mapAcpUsage(usage) {
  if (!usage || typeof usage !== 'object') return null
  const promptTokens = Number(usage.inputTokens ?? usage.input_tokens ?? 0)
  const completionTokens = Number(usage.outputTokens ?? usage.output_tokens ?? 0)
  const rawTotal = Number(usage.totalTokens ?? usage.total_tokens)
  const cached = Number(usage.cachedReadTokens ?? usage.cached_read_tokens ?? 0)
  const safePrompt = Number.isFinite(promptTokens) && promptTokens >= 0 ? Math.trunc(promptTokens) : 0
  const safeCompletion = Number.isFinite(completionTokens) && completionTokens >= 0 ? Math.trunc(completionTokens) : 0
  const safeTotal = Number.isFinite(rawTotal) && rawTotal >= 0 ? Math.trunc(rawTotal) : safePrompt + safeCompletion
  const mapped = {
    prompt_tokens: safePrompt,
    completion_tokens: safeCompletion,
    total_tokens: safeTotal,
  }
  if (Number.isFinite(cached) && cached > 0) {
    mapped.prompt_tokens_details = { cached_tokens: Math.trunc(cached) }
  }
  return mapped
}

/**
 * 把单条 ACP `session/update` 里的 `update` 对象翻译成 OpenAI delta。
 *
 * 规则：
 * - `agent_message_chunk` → `{ delta: { content } }`
 * - `agent_thought_chunk` → `{ delta: { reasoning_content } }`（仅在 ACP 真实下发思考块时透传，绝不伪造）
 * - `tool_call` / `tool_call_update` → 忽略（客户端工具走 MCP `tools/call` 桥接，不走 ACP 事件），debug 时记一条日志
 * - 其余更新事件 → 忽略（返回 null）
 *
 * @param {Record<string, any>} update
 * @param {{ debug?: boolean, logger?: { debug?: Function, info?: Function } }} [options]
 * @returns {{ delta: Record<string, string> } | null}
 */
export function translateAcpUpdate(update, options = {}) {
  if (!update || typeof update !== 'object') return null
  const kind = update.sessionUpdate
  if (kind === 'agent_message_chunk') {
    const text = update.content?.type === 'text' && typeof update.content.text === 'string' ? update.content.text : ''
    return text ? { delta: { content: text } } : null
  }
  if (kind === 'agent_thought_chunk') {
    const text = update.content?.type === 'text' && typeof update.content.text === 'string' ? update.content.text : ''
    return text ? { delta: { reasoning_content: text } } : null
  }
  if (kind === 'tool_call' || kind === 'tool_call_update') {
    if (options.debug) {
      const log = options.logger?.debug ?? options.logger?.info
      log?.(`[${PROVIDER}] ACP ${kind}（通知已忽略，客户端工具走 MCP 桥接）：${update.title ?? update.toolCallId ?? ''}`)
    }
    return null
  }
  return null
}

/**
 * 提取请求末尾连续的 `role === 'tool'` 消息，并与当前 `heldCalls` 匹配。
 * 若全部末尾工具消息都命中同一个未结束的 turn，返回 `{ turn, results }`；否则返回 null。
 */
function matchHeldTurn(body, heldCalls) {
  const messages = Array.isArray(body?.messages) ? body.messages : []
  if (messages.length === 0 || heldCalls.size === 0) return null

  const trailing = []
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const msg = messages[i]
    if (!msg || msg.role !== 'tool') break
    trailing.unshift(msg)
  }
  if (trailing.length === 0) return null

  const results = []
  let targetTurn = null
  for (const msg of trailing) {
    const id = String(msg.tool_call_id ?? '').trim()
    if (!id) return null
    const call = heldCalls.get(id)
    if (!call) return null
    if (call.delivered) {
      heldCalls.delete(id)
      return null
    }
    if (!targetTurn) targetTurn = call.turn
    else if (targetTurn !== call.turn) return null
    results.push({ call, value: contentText(msg.content) })
  }

  if (!targetTurn || targetTurn.finished) return null
  return { turn: targetTurn, results }
}

function errorResponse(status, message, code = 'acp_error') {
  return new Response(JSON.stringify({ error: { message, type: 'qoder_acp_error', code } }), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8' },
  })
}

function jsonResponse(value, status = 200) {
  return new Response(JSON.stringify(value), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8' },
  })
}

/**
 * 创建 ACP 转发器。
 * @param {{
 *   bin?: string,
 *   args?: string[],
 *   cwd?: string,
 *   initTimeoutMs?: number,
 *   requestTimeoutMs?: number,
 *   promptTimeoutMs?: number,
 *   toolDeadlineMs?: number,
 *   toolResultTimeoutMs?: number,
 *   keepaliveMs?: number,
 *   debug?: boolean,
 *   spawnImpl?: typeof import('node:child_process').spawn,
 *   createClient?: (options: Record<string, any>) => AcpClient,
 *   createBridge?: (onCall: Function) => ToolBridge,
 *   logger?: { debug?: Function, info?: Function, warn?: Function, error?: Function },
 * }} [userConfig]
 */
export function createAcpForwarder(userConfig = {}) {
  const config = {
    initTimeoutMs: DEFAULT_ACP_INIT_TIMEOUT_MS,
    requestTimeoutMs: DEFAULT_ACP_REQUEST_TIMEOUT_MS,
    promptTimeoutMs: DEFAULT_ACP_PROMPT_TIMEOUT_MS,
    toolDeadlineMs: DEFAULT_TOOL_DEADLINE_MS,
    toolResultTimeoutMs: DEFAULT_TOOL_RESULT_TIMEOUT_MS,
    keepaliveMs: 15_000,
    debug: false,
    ...userConfig,
  }
  const logger = config.logger ?? console
  const makeClient = typeof config.createClient === 'function'
    ? config.createClient
    : (opts) => new AcpClient(opts)
  const makeBridge = typeof config.createBridge === 'function'
    ? config.createBridge
    : (onCall) => new ToolBridge(onCall, { name: BRIDGE_SERVER_NAME })
  /** 挂起等待客户端回填的 MCP 工具调用（callId → call）。 */
  const heldCalls = new Map()
  /** 所有尚未结束的会话轮次（用于 close() 统一清理）。 */
  const activeTurns = new Set()

  function createTurn({ client, bridge, sessionId }) {
    const events = []
    let waiter = null

    const turn = {
      client,
      bridge,
      sessionId,
      events,
      finished: false,
      streaming: false,
      toolTimer: null,
      promptPromise: null,
      push(event) {
        if (waiter) {
          const resolve = waiter
          waiter = null
          resolve(event)
        } else {
          events.push(event)
        }
      },
      next(timeoutMs, signal) {
        if (events.length > 0) return Promise.resolve(events.shift())
        if (signal?.aborted) {
          return Promise.reject(Object.assign(new Error('ACP 请求已中止'), { name: 'AbortError' }))
        }
        return new Promise((resolve, reject) => {
          let settled = false
          let timer = null
          const done = (fn, val) => {
            if (settled) return
            settled = true
            clearTimeout(timer)
            signal?.removeEventListener('abort', onAbort)
            if (waiter === onEvent) waiter = null
            fn(val)
          }
          const onEvent = (event) => done(resolve, event)
          const onAbort = () => done(reject, Object.assign(new Error('ACP 请求已中止'), { name: 'AbortError' }))
          waiter = onEvent
          if (timeoutMs > 0) {
            timer = setTimeout(() => {
              done(reject, Object.assign(new Error(`ACP 等待事件超时（${timeoutMs}ms）`), { code: 'acp_timeout' }))
            }, timeoutMs)
            timer.unref?.()
          }
          signal?.addEventListener('abort', onAbort, { once: true })
        })
      },
      drainToolCalls() {
        const extra = []
        while (events.length > 0 && events[0].type === 'tool-call') {
          extra.push(events.shift().call)
        }
        return extra
      },
    }
    activeTurns.add(turn)
    return turn
  }

  function onToolCall(turn, clientName, args) {
    if (!turn || turn.finished) {
      return Promise.reject(new Error('ACP 会话已结束，无法执行工具调用'))
    }
    for (const [oldId, old] of heldCalls) {
      if (old.delivered) heldCalls.delete(oldId)
    }
    if (heldCalls.size >= HELD_LIMIT) {
      return Promise.reject(new Error('挂起的 ACP 客户端工具调用过多'))
    }
    const id = newCallId()
    let resolveFn
    let rejectFn
    const promise = new Promise((resolve, reject) => {
      resolveFn = resolve
      rejectFn = reject
    })
    const call = {
      id,
      name: clientName,
      args: args && typeof args === 'object' ? args : {},
      turn,
      clientSeen: false,
      settled: false,
      delivered: false,
      resolve: resolveFn,
      reject: rejectFn,
      deadline: null,
    }
    heldCalls.set(id, call)
    turn.push({ type: 'tool-call', call })

    call.deadline = setTimeout(() => {
      if (call.settled) return
      call.settled = true
      call.resolve(stillRunningText(call))
    }, config.toolDeadlineMs)
    call.deadline.unref?.()
    return promise
  }

  function finishTurn(turn) {
    if (!turn || turn.finished) return
    turn.finished = true
    turn.streaming = false
    clearTimeout(turn.toolTimer)
    turn.toolTimer = null
    activeTurns.delete(turn)

    for (const [id, call] of heldCalls) {
      if (call.turn !== turn) continue
      clearTimeout(call.deadline)
      if (!call.settled) {
        call.settled = true
        call.reject(new Error('ACP 会话已结束'))
      }
      heldCalls.delete(id)
    }
    turn.client.close()
    if (turn.bridge) void turn.bridge.close().catch(() => {})
  }

  function retireTurn(turn) {
    if (!turn || turn.finished) return
    try {
      turn.client.notify('session/cancel', { sessionId: turn.sessionId })
    } catch {
      // 子进程已退出时忽略取消通知失败。
    }
    finishTurn(turn)
  }

  function waitForTools(turn) {
    clearTimeout(turn.toolTimer)
    if (!turn || turn.finished) return
    turn.toolTimer = setTimeout(() => {
      if (!turn.finished && !turn.streaming) retireTurn(turn)
    }, config.toolResultTimeoutMs)
    turn.toolTimer.unref?.()
  }

  function resumeTurn(turn) {
    clearTimeout(turn.toolTimer)
    turn.toolTimer = null
  }

  function trackPrompt(turn, promise) {
    turn.promptPromise = promise
    void promise.then((result) => {
      if (turn.finished || turn.promptPromise !== promise) return
      turn.push({ type: 'turn-end', result })
    }).catch((error) => {
      if (turn.finished || turn.promptPromise !== promise) return
      turn.push({ type: 'turn-error', error })
    })
  }

  function runPrompt(turn, promptBlocks) {
    return turn.client.prompt(turn.sessionId, promptBlocks, {
      timeoutMs: config.promptTimeoutMs,
      onUpdate: (update) => {
        if (turn.finished) return
        const translated = translateAcpUpdate(update, { debug: config.debug, logger })
        if (translated) turn.push({ type: 'delta', delta: translated.delta })
      },
    })
  }

  function continueTurn(turn, results) {
    resumeTurn(turn)
    const late = []
    for (const { call, value } of results) {
      call.delivered = true
      clearTimeout(call.deadline)
      heldCalls.delete(call.id)
      if (!call.settled) {
        call.settled = true
        call.resolve(value)
      } else {
        late.push(`[the result of the tool call ${call.name} you asked for earlier]\n${value}\n[end of tool result]`)
      }
    }
    if (late.length > 0) {
      // 超时兜底文本可能已经让上一个 prompt 结束：清除旧的 turn-end，待其完成后在同一会话里续发真实结果。
      turn.events = turn.events.filter((event) => event.type !== 'turn-end')
      const prev = turn.promptPromise ?? Promise.resolve()
      const followUp = prev
        .catch(() => {})
        .then(() => runPrompt(turn, [{ type: 'text', text: late.join('\n\n') }]))
      trackPrompt(turn, followUp)
    }
  }

  async function openTurn(upstreamId, tools, signal, authLike) {
    if (!upstreamId || isCustomProviderModel(upstreamId)) {
      throw Object.assign(
        new Error(`不支持通过 qodercli ACP 调用自定义 provider 模型：${upstreamId || '(empty)'}`),
        { status: 400, code: 'invalid_model' },
      )
    }
    const mcpTools = openaiToolsToMcpTools(tools)
    // PAT 账号把自己的令牌与地域对应二进制交给子进程，ACP 与 HTTP 两条腿共用同一账号额度/地域。
    const launch = await acpLaunchFor(authLike, config.env ?? process.env)
    const childBin = config.bin || launch.bin
    const childEnv = launch.env
    let bridge = null
    const owner = { turn: null }
    if (mcpTools.length > 0) {
      bridge = makeBridge((clientName, args) => onToolCall(owner.turn, clientName, args))
      bridge.setTools(mcpTools)
      await bridge.start()
    }

    const launchArgs = acpLaunchArgs({
      baseArgs: Array.isArray(config.args) ? config.args : ['--acp'],
      model: upstreamId,
      tools: mcpTools,
      env: childEnv,
    })
    const client = makeClient({
      bin: childBin,
      args: launchArgs,
      cwd: config.cwd,
      env: childEnv,
      initTimeoutMs: config.initTimeoutMs,
      requestTimeoutMs: config.requestTimeoutMs,
      promptTimeoutMs: config.promptTimeoutMs,
      spawnImpl: config.spawnImpl,
      logger,
    })

    try {
      await client.initialize({ timeoutMs: config.initTimeoutMs, signal })
      const mcpServers = bridge ? [bridge.serverEntry] : []
      const session = await client.newSession({
        cwd: config.cwd,
        mcpServers,
        timeoutMs: config.requestTimeoutMs,
        signal,
      })
      const sessionId = session?.sessionId
      if (!sessionId) throw new Error('ACP session/new 未返回 sessionId')
      if (upstreamId && session?.models?.currentModelId !== upstreamId) {
        await client.setModel(sessionId, upstreamId, { timeoutMs: config.requestTimeoutMs, signal })
      }
      const turn = createTurn({ client, bridge, sessionId })
      owner.turn = turn
      return turn
    } catch (error) {
      client.close()
      if (bridge) await bridge.close().catch(() => {})
      throw error
    }
  }

  /** 非流式消费 turn 直到 tool-call 或 turn-end。 */
  async function consumeAggregate(turn, { id, created, model, signal }) {
    turn.streaming = true
    let content = ''
    let reasoning = ''
    try {
      for (;;) {
        const event = await turn.next(config.promptTimeoutMs, signal)
        if (event.type === 'delta') {
          if (event.delta.content) content += event.delta.content
          if (event.delta.reasoning_content) reasoning += event.delta.reasoning_content
          continue
        }
        if (event.type === 'tool-call') {
          const calls = [event.call, ...turn.drainToolCalls()].filter((c) => !c.clientSeen)
          if (calls.length === 0) continue
          for (const c of calls) c.clientSeen = true
          turn.streaming = false
          waitForTools(turn)
          const message = {
            role: 'assistant',
            content: content || null,
            ...(reasoning ? { reasoning_content: reasoning } : {}),
            tool_calls: calls.map((c) => ({
              id: c.id,
              type: 'function',
              function: { name: c.name, arguments: JSON.stringify(c.args ?? {}) },
            })),
          }
          return jsonResponse({
            id,
            object: 'chat.completion',
            created,
            model,
            choices: [{ index: 0, message, finish_reason: 'tool_calls' }],
            usage: { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 },
          })
        }
        if (event.type === 'turn-end') {
          finishTurn(turn)
          const message = { role: 'assistant', content }
          if (reasoning) message.reasoning_content = reasoning
          return jsonResponse({
            id,
            object: 'chat.completion',
            created,
            model,
            choices: [{ index: 0, message, finish_reason: mapAcpStopReason(event.result?.stopReason) }],
            usage: mapAcpUsage(event.result?.usage) ?? { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 },
          })
        }
        if (event.type === 'turn-error') {
          throw event.error
        }
      }
    } catch (error) {
      retireTurn(turn)
      const message = sanitizeText(error?.message || String(error))
      const status = error?.code === 'acp_timeout' ? 504 : signal?.aborted ? 499 : 502
      logger.error?.(`[${PROVIDER}] ACP 推理失败：${message}`)
      return errorResponse(status, `Qoder ACP 推理失败：${message}`, error?.code || 'acp_prompt_failed')
    }
  }

  /** 流式消费 turn 直到 tool-call 或 turn-end。 */
  function consumeStream(turn, { id, created, model, signal }) {
    turn.streaming = true
    const encoder = new TextEncoder()
    const controller = new AbortController()
    const combined = signal && typeof AbortSignal.any === 'function'
      ? AbortSignal.any([controller.signal, signal])
      : controller.signal
    let keepalive = null
    let closed = false
    let lastForward = Date.now()

    const stream = new ReadableStream({
      start(streamController) {
        const sendRaw = (text) => {
          try {
            streamController.enqueue(encoder.encode(text))
            lastForward = Date.now()
          } catch {
            // 流已关闭。
          }
        }
        const chunk = (delta, finish = null, usage = null) => ({
          id,
          object: 'chat.completion.chunk',
          created,
          model,
          choices: [{ index: 0, delta, finish_reason: finish }],
          ...(usage ? { usage } : {}),
        })
        const send = (value) => sendRaw(`data: ${JSON.stringify(value)}\n\n`)
        const closeStream = () => {
          if (closed) return
          closed = true
          turn.streaming = false
          clearInterval(keepalive)
          keepalive = null
          try {
            streamController.close()
          } catch {
            // 已关闭。
          }
        }

        send(chunk({ role: 'assistant' }))
        keepalive = setInterval(() => {
          if (!closed && Date.now() - lastForward >= config.keepaliveMs) send(chunk({}))
        }, Math.max(1_000, config.keepaliveMs))
        keepalive.unref?.()

        ;(async () => {
          try {
            for (;;) {
              if (closed) return
              const event = await turn.next(config.promptTimeoutMs, combined)
              if (closed) return
              if (event.type === 'delta') {
                send(chunk(event.delta))
                continue
              }
              if (event.type === 'tool-call') {
                const calls = [event.call, ...turn.drainToolCalls()].filter((c) => !c.clientSeen)
                if (calls.length === 0) continue
                for (const c of calls) c.clientSeen = true
                send(chunk({
                  tool_calls: calls.map((c, index) => ({
                    index,
                    id: c.id,
                    type: 'function',
                    function: { name: c.name, arguments: JSON.stringify(c.args ?? {}) },
                  })),
                }))
                send(chunk({}, 'tool_calls'))
                sendRaw('data: [DONE]\n\n')
                closeStream()
                waitForTools(turn)
                return
              }
              if (event.type === 'turn-end') {
                send(chunk({}, mapAcpStopReason(event.result?.stopReason), mapAcpUsage(event.result?.usage)))
                sendRaw('data: [DONE]\n\n')
                finishTurn(turn)
                closeStream()
                return
              }
              if (event.type === 'turn-error') {
                throw event.error
              }
            }
          } catch (error) {
            retireTurn(turn)
            if (!closed) {
              const message = sanitizeText(error?.message || String(error))
              send({ error: { message: `Qoder ACP 推理失败：${message}`, type: 'qoder_acp_error' } })
              sendRaw('data: [DONE]\n\n')
              closeStream()
            }
          }
        })()
      },
      cancel() {
        if (closed) return
        closed = true
        turn.streaming = false
        controller.abort()
        clearInterval(keepalive)
        keepalive = null
        retireTurn(turn)
      },
    })

    return new Response(stream, {
      status: 200,
      headers: {
        'content-type': 'text/event-stream; charset=utf-8',
        'cache-control': 'no-cache, no-store',
        connection: 'keep-alive',
        'x-accel-buffering': 'no',
      },
    })
  }

  /** 一次 OpenAI Chat Completions 请求 → ACP session/prompt（或续跑挂起的工具轮次）→ Response。 */
  async function chat(body, { signal, auth } = {}) {
    const requestedModel = typeof body?.model === 'string' ? body.model : ''
    const upstreamId = resolveUpstreamModel(requestedModel)
    const model = requestedModel || `${PROVIDER}/${ALIAS_MODEL}`
    const id = `chatcmpl-qwen4-acp-${randomUUID()}`
    const created = Math.floor(Date.now() / 1000)

    // 检查是否是对挂起工具调用的回填：若是，直接唤醒同一会话的 MCP tools/call 并继续消费。
    const matched = matchHeldTurn(body, heldCalls)
    if (matched) {
      logger.info?.(`[${PROVIDER}] ACP 续跑工具回填 model=${upstreamId} results=${matched.results.length} stream=${Boolean(body?.stream)}`)
      continueTurn(matched.turn, matched.results)
      return body?.stream
        ? consumeStream(matched.turn, { id, created, model, signal })
        : consumeAggregate(matched.turn, { id, created, model, signal })
    }

    const promptBlocks = messagesToAcpPrompt(body)
    const tools = Array.isArray(body?.tools) ? body.tools : []
    let turn
    try {
      logger.info?.(`[${PROVIDER}] ACP 转发 model=${upstreamId} stream=${Boolean(body?.stream)} tools=${tools.length}`)
      turn = await openTurn(upstreamId, tools, signal, auth)
    } catch (error) {
      const message = sanitizeText(error?.message || String(error))
      const status = Number.isInteger(error?.status)
        ? error.status
        : error?.code === 'acp_timeout' ? 504 : signal?.aborted ? 499 : 502
      logger.error?.(`[${PROVIDER}] ACP 会话初始化失败：${message}`)
      return errorResponse(status, `Qoder ACP 失败：${message}`, error?.code || 'acp_init_failed')
    }

    trackPrompt(turn, runPrompt(turn, promptBlocks))
    return body?.stream
      ? consumeStream(turn, { id, created, model, signal })
      : consumeAggregate(turn, { id, created, model, signal })
  }

  /** 清理所有未结束的会话与挂起调用（测试/进程退出用）。 */
  function close() {
    for (const turn of [...activeTurns]) {
      retireTurn(turn)
    }
  }

  return { config, chat, close, heldCalls }
}
