/**
 * OpenAI Chat Completions ↔ Qoder CLI ACP 转发器。
 *
 * 仅用于 HTTP Responses 通道不支持的 17 个模型（dmodel / smodel / cmodel 等）。
 * 重要约束：ACP 的 session/prompt 不支持 per-request tools，CLI 自己执行工具；
 * 收到 tool_call / tool_call_update 时绝不映射成 OpenAI tool_calls。
 */
import { randomUUID } from 'node:crypto'
import { AcpClient, DEFAULT_ACP_INIT_TIMEOUT_MS, DEFAULT_ACP_PROMPT_TIMEOUT_MS, DEFAULT_ACP_REQUEST_TIMEOUT_MS } from './acp.mjs'
import { sanitizeText } from './forward.mjs'
import { ALIAS_MODEL, PROVIDER, resolveUpstreamModel } from './models.mjs'
import { contentText } from './translate.mjs'

/** 请求里带 tools 时在回复开头给出的可读提示。 */
export const ACP_TOOLS_UNSUPPORTED_NOTICE = '[提示：当前模型通过 Qoder ACP 运行，请求中的客户端工具定义无法透传，工具由 qodercli 自行执行]\n\n'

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
    const text = contentText(msg.content).trim()
    if (text) sections.push(`[${label}]\n${text}`)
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
 * - `tool_call` / `tool_call_update` → 丢弃（绝不映射成 OpenAI `tool_calls`），debug 时记一条日志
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
      log?.(`[${PROVIDER}] ACP ${kind}（由 CLI 自行执行，已忽略）：${update.title ?? update.toolCallId ?? ''}`)
    }
    return null
  }
  return null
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
 *   keepaliveMs?: number,
 *   debug?: boolean,
 *   spawnImpl?: typeof import('node:child_process').spawn,
 *   createClient?: (options: Record<string, any>) => AcpClient,
 *   logger?: { debug?: Function, info?: Function, warn?: Function, error?: Function },
 * }} [userConfig]
 */
export function createAcpForwarder(userConfig = {}) {
  const config = {
    initTimeoutMs: DEFAULT_ACP_INIT_TIMEOUT_MS,
    requestTimeoutMs: DEFAULT_ACP_REQUEST_TIMEOUT_MS,
    promptTimeoutMs: DEFAULT_ACP_PROMPT_TIMEOUT_MS,
    keepaliveMs: 15_000,
    debug: false,
    ...userConfig,
  }
  const logger = config.logger ?? console
  const makeClient = typeof config.createClient === 'function'
    ? config.createClient
    : (opts) => new AcpClient(opts)

  async function openSession(upstreamId, signal) {
    const client = makeClient({
      bin: config.bin,
      args: config.args,
      cwd: config.cwd,
      initTimeoutMs: config.initTimeoutMs,
      requestTimeoutMs: config.requestTimeoutMs,
      promptTimeoutMs: config.promptTimeoutMs,
      spawnImpl: config.spawnImpl,
      logger,
    })
    try {
      await client.initialize({ timeoutMs: config.initTimeoutMs, signal })
      const session = await client.newSession({ cwd: config.cwd, timeoutMs: config.requestTimeoutMs, signal })
      const sessionId = session?.sessionId
      if (!sessionId) throw new Error('ACP session/new 未返回 sessionId')
      if (upstreamId && session?.models?.currentModelId !== upstreamId) {
        await client.setModel(sessionId, upstreamId, { timeoutMs: config.requestTimeoutMs, signal })
      }
      return { client, sessionId }
    } catch (error) {
      client.close()
      throw error
    }
  }

  /** 一次 OpenAI Chat Completions 请求 → ACP session/prompt → Response（流式或聚合）。 */
  async function chat(body, { signal } = {}) {
    const requestedModel = typeof body?.model === 'string' ? body.model : ''
    const upstreamId = resolveUpstreamModel(requestedModel)
    const promptBlocks = messagesToAcpPrompt(body)
    const hasTools = Array.isArray(body?.tools) && body.tools.length > 0
    const model = requestedModel || `${PROVIDER}/${ALIAS_MODEL}`
    const id = `chatcmpl-qwen4-acp-${randomUUID()}`
    const created = Math.floor(Date.now() / 1000)

    const controller = new AbortController()
    const combined = signal && typeof AbortSignal.any === 'function'
      ? AbortSignal.any([controller.signal, signal])
      : controller.signal

    let sessionHandle
    try {
      logger.info?.(`[${PROVIDER}] ACP 转发 model=${upstreamId} stream=${Boolean(body?.stream)} tools=${hasTools ? body.tools.length : 0}`)
      sessionHandle = await openSession(upstreamId, combined)
    } catch (error) {
      const message = sanitizeText(error?.message || String(error))
      const status = error?.code === 'acp_timeout' ? 504 : combined.aborted ? 499 : 502
      logger.error?.(`[${PROVIDER}] ACP 会话初始化失败：${message}`)
      return errorResponse(status, `Qoder ACP 失败：${message}`, error?.code || 'acp_init_failed')
    }

    const { client, sessionId } = sessionHandle

    if (!body?.stream) {
      let content = hasTools ? ACP_TOOLS_UNSUPPORTED_NOTICE : ''
      let reasoning = ''
      try {
        const result = await client.prompt(sessionId, promptBlocks, {
          timeoutMs: config.promptTimeoutMs,
          signal: combined,
          onUpdate: (update) => {
            const translated = translateAcpUpdate(update, { debug: config.debug, logger })
            if (!translated) return
            if (translated.delta.content) content += translated.delta.content
            if (translated.delta.reasoning_content) reasoning += translated.delta.reasoning_content
          },
        })
        const message = { role: 'assistant', content }
        if (reasoning) message.reasoning_content = reasoning
        return jsonResponse({
          id,
          object: 'chat.completion',
          created,
          model,
          choices: [{ index: 0, message, finish_reason: mapAcpStopReason(result?.stopReason) }],
          usage: mapAcpUsage(result?.usage) ?? { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 },
        })
      } catch (error) {
        const message = sanitizeText(error?.message || String(error))
        const status = error?.code === 'acp_timeout' ? 504 : combined.aborted ? 499 : 502
        logger.error?.(`[${PROVIDER}] ACP 推理失败：${message}`)
        return errorResponse(status, `Qoder ACP 推理失败：${message}`, error?.code || 'acp_prompt_failed')
      } finally {
        client.close()
      }
    }

    // 流式：SSE chat.completion.chunk。
    const encoder = new TextEncoder()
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
        const finishStream = () => {
          if (closed) return
          closed = true
          clearInterval(keepalive)
          keepalive = null
          try {
            streamController.close()
          } catch {
            // 已关闭。
          }
        }

        send(chunk({ role: 'assistant' }))
        if (hasTools) send(chunk({ content: ACP_TOOLS_UNSUPPORTED_NOTICE }))

        keepalive = setInterval(() => {
          if (!closed && Date.now() - lastForward >= config.keepaliveMs) send(chunk({}))
        }, Math.max(1_000, config.keepaliveMs))
        keepalive.unref?.()

        ;(async () => {
          try {
            const result = await client.prompt(sessionId, promptBlocks, {
              timeoutMs: config.promptTimeoutMs,
              signal: combined,
              onUpdate: (update) => {
                if (closed) return
                const translated = translateAcpUpdate(update, { debug: config.debug, logger })
                if (translated) send(chunk(translated.delta))
              },
            })
            if (!closed) {
              send(chunk({}, mapAcpStopReason(result?.stopReason), mapAcpUsage(result?.usage)))
              sendRaw('data: [DONE]\n\n')
            }
          } catch (error) {
            if (!closed) {
              const message = sanitizeText(error?.message || String(error))
              send({ error: { message: `Qoder ACP 推理失败：${message}`, type: 'qoder_acp_error' } })
              sendRaw('data: [DONE]\n\n')
            }
          } finally {
            client.close()
            finishStream()
          }
        })()
      },
      cancel() {
        closed = true
        controller.abort()
        clearInterval(keepalive)
        keepalive = null
        client.close()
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

  return { config, chat }
}
