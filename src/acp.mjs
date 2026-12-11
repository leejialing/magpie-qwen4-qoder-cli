/**
 * Qoder CLI ACP（JSON-RPC over stdio）通道：
 *
 * Qoder HTTP 网关（/api/v1/responses）只放行 qcode 分类的 3 个模型
 * （qmodel_latest / qmodel_38max / qfmodel）；其余 17 个模型走 `qodercli --acp`。
 *
 * 工具调用通过本地 MCP 桥接（src/mcp-bridge.mjs）经 `session/new` 的 `mcpServers`
 * 透传给 qodercli，CLI 经 `session/request_permission` 获批后回调 `tools/call`，
 * 由插件转回 OpenAI `tool_calls` 交由外层客户端执行并回填。
 */
import { spawn } from 'node:child_process'
import os from 'node:os'
import { BUILTIN_MODELS, DEFAULT_UPSTREAM_MODEL, isCustomProviderModel, resolveUpstreamModel } from './models.mjs'
import { acpLaunchArgs, hasModelFlag } from './native-tools.mjs'

/** 走现有 HTTP Responses 腿的 3 个 qcode 模型（保留原生工具调用与逐 token 思考）。 */
export const HTTP_MODELS = new Set(['qmodel_latest', 'qmodel_38max', 'qfmodel'])

/** ACP 通道的能力标注，写进模型 description（两条腿均支持工具调用，差别在 HTTP 腿具备逐 token 思考流与档位钳制）。 */
export const ACP_DESCRIPTION_NOTE = 'ACP 通道（支持工具调用）'

/** 默认超时配置。 */
export const DEFAULT_ACP_INIT_TIMEOUT_MS = 15_000
export const DEFAULT_ACP_REQUEST_TIMEOUT_MS = 30_000
export const DEFAULT_ACP_PROMPT_TIMEOUT_MS = 300_000

/** ACP 模型没有显式上下文/输出上限时的保守默认值。 */
const DEFAULT_ACP_CONTEXT_WINDOW = 200_000
const DEFAULT_ACP_MAX_TOKENS = 128_000

/** 单行 JSON-RPC 缓冲上限（16MB），避免异常子进程输出撑爆内存。 */
const MAX_LINE_BUFFER_BYTES = 16 * 1024 * 1024

/**
 * 让 ACP 子进程使用当前账号的 Qoder PAT。
 *
 * qodercli 的 `QODER_PERSONAL_ACCESS_TOKEN` 会覆盖它自己的设备登录态；PAT 账号
 * （`personalToken`/`account.key` 为 `pt-…`）走自己的额度与地域，本地 OAuth
 * 账号才回退到 qodercli 已保存的登录。返回新对象，不修改 baseEnv。
 *
 * @param {{ personalToken?: unknown, key?: unknown, account?: { key?: unknown } } | null | undefined} authLike
 * @param {Record<string, string | undefined>} [baseEnv]
 * @returns {Record<string, string | undefined>}
 */
export function acpEnvFor(authLike, baseEnv = process.env) {
  // QoderPatAuth 暴露 personalToken，Magpie 的原始账号对象暴露 key；
  // 本地 OAuth 的 QoderAuth（带 credentialPath）没有 pt- 令牌，且读取 account 会触发读盘。
  if (typeof authLike?.credentialPath === 'string' && !authLike?.personalToken && !authLike?.key) {
    return baseEnv
  }
  let accountKey
  try {
    accountKey = authLike?.account?.key
  } catch {
    accountKey = undefined
  }
  const candidates = [authLike?.personalToken, authLike?.key, accountKey]
  const key = candidates.find((value) => typeof value === 'string' && value.trim().startsWith('pt-'))?.trim() ?? ''
  if (!key) return baseEnv
  // CN 版 CLI 的环境变量带品牌前缀（QODERCN_），国际版是 QODER_；两个都注入，互不干扰。
  // 只设 QODER_PERSONAL_ACCESS_TOKEN 会让 qoderclicn 的 ACP 回落到设备登录态，PAT 形同虚设。
  return { ...baseEnv, QODER_PERSONAL_ACCESS_TOKEN: key, QODERCN_PERSONAL_ACCESS_TOKEN: key }
}

/**
 * 解析 ACP 子进程启动配置（可执行文件与环境变量）。
 *
 * - 若 `authLike` 不是本地 OAuth 且提供 `getAccessToken`，先调用它以解析/缓存地域
 *   （`QoderPatAuth` 内部单飞缓存，不会多发请求）；换取失败时兜底回退，不抛错。
 * - `bin` 优先级：显式 `baseEnv.QODERCLI_BIN` > cn 地域的 `baseEnv.QODERCLI_CN_BIN || 'qoderclicn'` > `'qodercli'`。
 * - 本地 OAuth 账号（无 `pt-` 令牌）沿用 `'qodercli'` 与已保存的设备登录态。
 *
 * @param {{
 *   personalToken?: unknown,
 *   key?: unknown,
 *   region?: unknown,
 *   credentialPath?: unknown,
 *   account?: { key?: unknown, region?: unknown },
 *   getAccessToken?: () => Promise<unknown>,
 * } | null | undefined} authLike
 * @param {Record<string, string | undefined>} [baseEnv]
 * @returns {Promise<{ bin: string, env: Record<string, string | undefined> }>}
 */
export async function acpLaunchFor(authLike, baseEnv = process.env) {
  const env = acpEnvFor(authLike, baseEnv)
  const hasPat = env !== baseEnv && typeof env?.QODER_PERSONAL_ACCESS_TOKEN === 'string'
  // 本地 OAuth 的 QoderAuth 实例默认 region 为 cn，但没有 pt- 令牌，保持走 qodercli 设备登录。
  const isLocalOAuth = !hasPat && typeof authLike?.credentialPath === 'string'

  if (!isLocalOAuth && typeof authLike?.getAccessToken === 'function') {
    try {
      await authLike.getAccessToken()
    } catch {
      // 换取失败时回退默认二进制，不在构造启动配置阶段抛错。
    }
  }

  const explicitBin = typeof baseEnv?.QODERCLI_BIN === 'string' ? baseEnv.QODERCLI_BIN.trim() : ''
  const cnBin = typeof baseEnv?.QODERCLI_CN_BIN === 'string' ? baseEnv.QODERCLI_CN_BIN.trim() : ''
  const rawRegion = isLocalOAuth
    ? ''
    : (typeof authLike?.region === 'string'
      ? authLike.region
      : typeof authLike?.account?.region === 'string'
        ? authLike.account.region
        : '')
  const region = rawRegion.trim().toLowerCase()
  const bin = explicitBin || (region === 'cn' ? (cnBin || 'qoderclicn') : 'qodercli')
  return { bin, env }
}


/**
 * 为 ACP `session/request_permission` 选择批准选项：
 * 优先 `kind === 'allow_once'`；其次第一个 `kind` 以 `allow` 开头的选项；都没有则返回 null（由调用方回 cancelled）。
 * @param {unknown} options
 * @returns {string | null}
 */
export function choosePermissionOption(options) {
  if (!Array.isArray(options) || options.length === 0) return null
  const allowOnce = options.find(
    (opt) => opt && typeof opt === 'object' && opt.kind === 'allow_once' && typeof opt.optionId === 'string' && opt.optionId,
  )
  if (allowOnce) return allowOnce.optionId
  const anyAllow = options.find(
    (opt) => opt && typeof opt === 'object' && typeof opt.kind === 'string' && opt.kind.startsWith('allow') && typeof opt.optionId === 'string' && opt.optionId,
  )
  if (anyAllow) return anyAllow.optionId
  return null
}
/** 是否启用 ACP 腿（MAGPIE_QWEN_ACP=0 时整体关掉，退回纯 HTTP）。 */
export function isAcpEnabled(env = process.env) {
  return String(env?.MAGPIE_QWEN_ACP ?? '').trim() !== '0'
}

/** 请求的模型是否应该走现有 HTTP 腿（含 qwen4-max → qmodel_latest 别名）。 */
export function isHttpModel(requestedModel) {
  return HTTP_MODELS.has(resolveUpstreamModel(requestedModel))
}

/**
 * JSON-RPC NDJSON 行缓冲解析器：
 * - 处理任意分片、多行同块、\r\n 换行；
 * - 静默忽略空行与非 JSON 噪声行（qodercli 可能在启动时打配置告警）；
 * - 超过缓冲上限时抛出错误。
 *
 * @param {(message: Record<string, any>) => void} onMessage
 * @param {{ maxBufferBytes?: number }} [options]
 */
export function createJsonRpcLineParser(onMessage, options = {}) {
  const maxBytes = Number.isFinite(Number(options.maxBufferBytes)) && Number(options.maxBufferBytes) > 0
    ? Number(options.maxBufferBytes)
    : MAX_LINE_BUFFER_BYTES
  let buffer = ''

  function emitLine(rawLine) {
    const line = rawLine.trim()
    if (!line || !line.startsWith('{')) return
    let parsed
    try {
      parsed = JSON.parse(line)
    } catch {
      return
    }
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      onMessage(parsed)
    }
  }

  return {
    push(chunk) {
      const text = typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8')
      buffer += text
      if (Buffer.byteLength(buffer, 'utf8') > maxBytes) {
        buffer = ''
        throw new Error(`ACP JSON-RPC 行缓冲超过 ${maxBytes} 字节上限`)
      }
      let newlineIndex
      while ((newlineIndex = buffer.indexOf('\n')) >= 0) {
        const line = buffer.slice(0, newlineIndex)
        buffer = buffer.slice(newlineIndex + 1)
        emitLine(line)
      }
    },
    flush() {
      if (!buffer) return
      const rest = buffer
      buffer = ''
      emitLine(rest)
    },
    reset() {
      buffer = ''
    },
  }
}

/**
 * 解析 ACP availableModels 里的 description（如 "Reasoning · Vision · New · 0.50x Credit"）。
 * 解析不了的字段直接跳过，不抛错。
 * @param {unknown} description
 */
export function parseAcpModelDescription(description) {
  const text = typeof description === 'string' ? description.trim() : ''
  if (!text) return { vision: false, reasoning: false, priceFactor: undefined, isFree: false }
  const vision = /\bvision\b/i.test(text)
  const reasoning = /\breasoning\b/i.test(text)
  const creditMatch = /(\d+(?:\.\d+)?)\s*x\s*credit\b/i.exec(text)
  let priceFactor
  if (creditMatch) {
    const parsed = Number(creditMatch[1])
    if (Number.isFinite(parsed) && parsed >= 0) priceFactor = parsed
  }
  return {
    vision,
    reasoning,
    priceFactor,
    isFree: priceFactor === 0,
  }
}

/**
 * 从 chat 目录的窗口表里取模型真值（Map 或普通对象都接受）；取不到返回 undefined。
 * @param {Map<string, number> | Record<string, number> | null | undefined} contextWindows
 * @param {string} id
 * @returns {number | undefined}
 */
function catalogContextWindow(contextWindows, id) {
  if (!contextWindows) return undefined
  const raw = contextWindows instanceof Map ? contextWindows.get(id) : contextWindows[id]
  const number = Number(raw)
  return Number.isFinite(number) && number > 0 ? Math.trunc(number) : undefined
}

/**
 * 把 ACP `session/new` 返回的单个 availableModels 条目转成插件内部模型条目（与 magpieModel 兼容）。
 *
 * - HTTP 腿的 3 个模型（qmodel_latest / qmodel_38max / qfmodel）优先合并 existingById
 *   （HTTP 目录或 BUILTIN_MODELS），保住真实 contextWindow / reasoningEfforts / isFree；
 * - ACP-only 模型（dfmodel 等）的上下文先看 `options.contextWindows`（chat 目录真值），
 *   没有再退回 200k 兜底；
 * - 其余 ACP 模型在 description 里标注 ACP 通道能力。
 *
 * @param {Record<string, any>} entry
 * @param {{ httpModels?: Set<string>, existingById?: Map<string, Record<string, any>>, contextWindows?: Map<string, number> | Record<string, number> }} [options]
 */
export function modelFromAcpEntry(entry, options = {}) {
  if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return undefined
  const id = typeof entry.modelId === 'string' ? entry.modelId.trim() : ''
  if (!id || id === '__proto__' || id === 'constructor' || id === 'prototype' || isCustomProviderModel(id)) return undefined

  const httpModels = options.httpModels ?? HTTP_MODELS
  const existing = options.existingById?.get(id)
  const name = typeof entry.name === 'string' && entry.name.trim() ? entry.name.trim() : (existing?.name ?? id)
  const rawDescription = typeof entry.description === 'string' ? entry.description.trim() : ''
  const traits = parseAcpModelDescription(rawDescription)

  if (httpModels.has(id) && existing) {
    return {
      ...existing,
      id,
      name: existing.name || name,
      ...(traits.priceFactor !== undefined && existing.priceFactor === undefined ? { priceFactor: traits.priceFactor } : {}),
    }
  }

  const input = traits.vision ? ['text', 'image'] : ['text']
  const isHttp = httpModels.has(id)
  const description = isHttp
    ? (rawDescription || name)
    : (rawDescription ? `${rawDescription} · ${ACP_DESCRIPTION_NOTE}` : ACP_DESCRIPTION_NOTE)

  const model = {
    id,
    name,
    contextWindow: existing?.contextWindow
      ?? catalogContextWindow(options.contextWindows, id)
      ?? DEFAULT_ACP_CONTEXT_WINDOW,
    maxTokens: existing?.maxTokens ?? DEFAULT_ACP_MAX_TOKENS,
    input,
    reasoningEfforts: existing?.reasoningEfforts ?? {},
    description,
    ...(isHttp ? {} : { via: 'acp' }),
  }
  if (traits.isFree || existing?.isFree) model.isFree = true
  if (traits.priceFactor !== undefined) model.priceFactor = traits.priceFactor
  return model
}

/**
 * 把 ACP `session/new` 返回的 availableModels 列表转成插件模型表。
 * @param {unknown} availableModels
 * @param {{ existingModels?: Array<Record<string, any>>, httpModels?: Set<string>, contextWindows?: Map<string, number> | Record<string, number> }} [options]
 */
export function modelsFromAcpCatalog(availableModels, options = {}) {
  if (!Array.isArray(availableModels)) return []
  const existingById = new Map()
  for (const model of BUILTIN_MODELS) existingById.set(model.id, model)
  for (const model of options.existingModels ?? []) {
    if (model && typeof model.id === 'string') existingById.set(model.id, model)
  }

  const seen = new Set()
  const models = []
  for (const entry of availableModels) {
    const model = modelFromAcpEntry(entry, {
      httpModels: options.httpModels,
      existingById,
      contextWindows: options.contextWindows,
    })
    if (!model || seen.has(model.id)) continue
    seen.add(model.id)
    models.push(model)
  }
  return models
}

/**
 * `qodercli --acp` JSON-RPC over stdio 客户端。
 * 负责子进程启停、行缓冲、请求超时、服务端反向请求应答（防死锁）与退出回收（不留孤儿）。
 */
export class AcpClient {
  /**
   * @param {{
   *   bin?: string,
   *   args?: string[],
   *   cwd?: string,
   *   env?: Record<string, string | undefined>,
   *   initTimeoutMs?: number,
   *   requestTimeoutMs?: number,
   *   promptTimeoutMs?: number,
   *   spawnImpl?: typeof spawn,
   *   logger?: { debug?: Function, info?: Function, warn?: Function, error?: Function },
   * }} [options]
   */
  constructor(options = {}) {
    this.bin = options.bin || process.env.QODERCLI_BIN || 'qodercli'
    this.args = Array.isArray(options.args) ? options.args : ['--acp']
    this.cwd = options.cwd || os.tmpdir()
    this.env = options.env
    this.initTimeoutMs = Number(options.initTimeoutMs) > 0 ? Number(options.initTimeoutMs) : DEFAULT_ACP_INIT_TIMEOUT_MS
    this.requestTimeoutMs = Number(options.requestTimeoutMs) > 0 ? Number(options.requestTimeoutMs) : DEFAULT_ACP_REQUEST_TIMEOUT_MS
    this.promptTimeoutMs = Number(options.promptTimeoutMs) > 0 ? Number(options.promptTimeoutMs) : DEFAULT_ACP_PROMPT_TIMEOUT_MS
    this.spawnImpl = options.spawnImpl ?? spawn
    this.logger = options.logger ?? console

    this.child = null
    this.closed = false
    this.nextId = 1
    this.pending = new Map()
    this.notificationListeners = new Set()
    this.stderrChunks = []
    this.killTimer = null
    this.parser = createJsonRpcLineParser((msg) => this._handleMessage(msg))
  }

  /** 启动子进程（幂等）。 */
  start() {
    if (this.child) return
    if (this.closed) throw new Error('ACP 客户端已关闭')
    let child
    try {
      child = this.spawnImpl(this.bin, this.args, {
        cwd: this.cwd,
        env: this.env ?? process.env,
        stdio: ['pipe', 'pipe', 'pipe'],
      })
    } catch (error) {
      this.closed = true
      throw new Error(`启动 ${this.bin} 失败：${error?.message ?? error}`)
    }
    this.child = child

    child.stdout?.on('data', (chunk) => {
      try {
        this.parser.push(chunk)
      } catch (error) {
        this._failAll(error)
        this.close()
      }
    })

    child.stderr?.on('data', (chunk) => {
      const text = typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8')
      if (this.stderrChunks.length < 32) this.stderrChunks.push(text.slice(0, 1024))
    })

    child.on('error', (error) => {
      this._failAll(new Error(`ACP 子进程（${this.bin}）启动/运行失败：${error?.message ?? error}`))
      this.close()
    })

    child.on('exit', (code, signal) => {
      if (this.killTimer) {
        clearTimeout(this.killTimer)
        this.killTimer = null
      }
      this.parser.flush()
      if (this.pending.size > 0) {
        const detail = this._stderrTail()
        const suffix = detail ? `（${detail}）` : ''
        this._failAll(new Error(`ACP 子进程意外退出（code=${code ?? 'null'}, signal=${signal ?? 'null'}）${suffix}`))
      }
      this.closed = true
    })
  }

  _stderrTail() {
    return this.stderrChunks.join('').trim().slice(-300)
  }

  _writeJson(payload) {
    if (this.closed || !this.child?.stdin || this.child.stdin.destroyed) {
      throw new Error('ACP 子进程输入流已关闭')
    }
    this.child.stdin.write(`${JSON.stringify(payload)}\n`)
  }

  _handleMessage(msg) {
    // 响应：有 id 且无 method。
    if (msg.id !== undefined && msg.id !== null && typeof msg.method !== 'string') {
      const entry = this.pending.get(msg.id)
      if (!entry) return
      this.pending.delete(msg.id)
      entry.cleanup()
      if (msg.error) {
        const code = msg.error.code ?? 'acp_error'
        const message = msg.error.message || JSON.stringify(msg.error)
        entry.reject(Object.assign(new Error(`ACP 错误（${code}）：${message}`), { rpcCode: code, rpcError: msg.error }))
      } else {
        entry.resolve(msg.result)
      }
      return
    }

    // 服务端反向请求（如 session/request_permission）：立即应答，防止子进程挂死。
    if (msg.id !== undefined && msg.id !== null && typeof msg.method === 'string') {
      this._handleServerRequest(msg)
      return
    }

    // 通知（如 session/update）。
    if (typeof msg.method === 'string') {
      for (const listener of this.notificationListeners) {
        try {
          listener(msg)
        } catch (error) {
          this.logger?.warn?.(`[qwen4-qoder] ACP 通知处理异常：${error?.message ?? error}`)
        }
      }
    }
  }

  _handleServerRequest(msg) {
    try {
      if (msg.method === 'session/request_permission') {
        const optionId = choosePermissionOption(msg.params?.options)
        const result = optionId
          ? { outcome: { outcome: 'selected', optionId } }
          : { outcome: { outcome: 'cancelled' } }
        this._writeJson({
          jsonrpc: '2.0',
          id: msg.id,
          result,
        })
        return
      }
      this._writeJson({
        jsonrpc: '2.0',
        id: msg.id,
        error: { code: -32601, message: `Unsupported client method: ${msg.method}` },
      })
    } catch {
      // 子进程已退出时忽略回写错误。
    }
  }

  _failAll(error) {
    for (const [id, entry] of this.pending.entries()) {
      this.pending.delete(id)
      entry.cleanup()
      entry.reject(error)
    }
  }

  /** 注册通知回调，返回取消订阅函数。 */
  onNotification(listener) {
    this.notificationListeners.add(listener)
    return () => this.notificationListeners.delete(listener)
  }

  /** 发 JSON-RPC 通知（不等待响应）。 */
  notify(method, params) {
    this.start()
    this._writeJson({ jsonrpc: '2.0', method, params })
  }

  /** 发 JSON-RPC 请求并等待结果，支持超时与 AbortSignal。 */
  request(method, params, options = {}) {
    this.start()
    const timeoutMs = Number(options.timeoutMs) > 0 ? Number(options.timeoutMs) : this.requestTimeoutMs
    const signal = options.signal
    if (signal?.aborted) {
      return Promise.reject(Object.assign(new Error('ACP 请求已中止'), { name: 'AbortError' }))
    }
    const id = this.nextId++
    return new Promise((resolve, reject) => {
      let timer = null
      const onAbort = () => {
        if (!this.pending.has(id)) return
        this.pending.delete(id)
        cleanup()
        reject(Object.assign(new Error('ACP 请求已中止'), { name: 'AbortError' }))
      }
      const cleanup = () => {
        if (timer) clearTimeout(timer)
        timer = null
        signal?.removeEventListener('abort', onAbort)
      }
      timer = setTimeout(() => {
        if (!this.pending.has(id)) return
        this.pending.delete(id)
        cleanup()
        reject(Object.assign(new Error(`ACP ${method} 超时（${timeoutMs}ms）`), { code: 'acp_timeout' }))
      }, timeoutMs)
      timer.unref?.()
      signal?.addEventListener('abort', onAbort, { once: true })

      this.pending.set(id, { resolve, reject, cleanup })
      try {
        this._writeJson({ jsonrpc: '2.0', id, method, params })
      } catch (error) {
        this.pending.delete(id)
        cleanup()
        reject(error)
      }
    })
  }

  /** ACP initialize 握手。 */
  initialize(options = {}) {
    return this.request(
      'initialize',
      { protocolVersion: 1, clientCapabilities: {} },
      { timeoutMs: options.timeoutMs ?? this.initTimeoutMs, signal: options.signal },
    )
  }

  /** ACP session/new，返回 { sessionId, models, modes, ... }。 */
  newSession(options = {}) {
    return this.request(
      'session/new',
      { cwd: options.cwd || this.cwd, mcpServers: Array.isArray(options.mcpServers) ? options.mcpServers : [] },
      { timeoutMs: options.timeoutMs ?? this.requestTimeoutMs, signal: options.signal },
    )
  }

  /** ACP session/set_model 切换当前会话模型。 */
  setModel(sessionId, modelId, options = {}) {
    return this.request(
      'session/set_model',
      { sessionId, modelId },
      { timeoutMs: options.timeoutMs ?? this.requestTimeoutMs, signal: options.signal },
    )
  }

  /** ACP session/prompt，流式转发 session/update 通知直到返回 stopReason/usage。 */
  async prompt(sessionId, promptBlocks, options = {}) {
    const unsubscribe = typeof options.onUpdate === 'function'
      ? this.onNotification((msg) => {
          if (msg.method !== 'session/update') return
          if (msg.params?.sessionId && msg.params.sessionId !== sessionId) return
          if (msg.params?.update) options.onUpdate(msg.params.update)
        })
      : () => {}
    try {
      return await this.request(
        'session/prompt',
        { sessionId, prompt: promptBlocks },
        { timeoutMs: options.timeoutMs ?? this.promptTimeoutMs, signal: options.signal },
      )
    } finally {
      unsubscribe()
    }
  }

  /** 关闭并回收子进程（不留孤儿）。 */
  close() {
    if (this.closed && !this.child) return
    this.closed = true
    this._failAll(new Error('ACP 客户端已关闭'))
    this.notificationListeners.clear()

    const child = this.child
    this.child = null
    if (!child) return

    try {
      child.stdin?.end()
    } catch {
      // 忽略
    }
    if (child.exitCode === null && child.signalCode === null && !child.killed) {
      try {
        child.kill('SIGTERM')
      } catch {
        // 忽略
      }
      this.killTimer = setTimeout(() => {
        if (child.exitCode === null && child.signalCode === null) {
          try {
            child.kill('SIGKILL')
          } catch {
            // 忽略
          }
        }
      }, 1500)
      this.killTimer.unref?.()
    }
  }
}

/**
 * 计算 ACP 目录探测使用的原生模型候选列表：
 * 1. 若调用方已有当前账号/地域的 HTTP 目录（`/api/v3/model/list?categories=qcode`），优先其中的原生模型（主模型优先）；
 * 2. 兜底使用内置模型表（`BUILTIN_MODELS`）中跨地域（cn / global）均存在的 `HTTP_MODELS` 原生 id，避免硬编码单地域模型。
 * @param {Array<Record<string, any>>} [existingModels]
 * @returns {string[]}
 */
export function acpCatalogProbeModels(existingModels) {
  const ids = []
  const seen = new Set()
  const add = (raw) => {
    const id = typeof raw === 'string' ? raw.trim() : ''
    if (!id || seen.has(id) || isCustomProviderModel(id)) return
    seen.add(id)
    ids.push(id)
  }
  const existingList = Array.isArray(existingModels) ? existingModels : []
  if (existingList.some((m) => m?.id === DEFAULT_UPSTREAM_MODEL)) add(DEFAULT_UPSTREAM_MODEL)
  for (const model of existingList) add(model?.id)
  add(DEFAULT_UPSTREAM_MODEL)
  for (const model of BUILTIN_MODELS) {
    if (HTTP_MODELS.has(model.id)) add(model.id)
  }
  return ids
}

/**
 * 通过短生命周期的 `qodercli --acp --model <probeModel>` 拉取完整模型列表。
 * 显式指定原生探测模型可绕开用户 `settings.json` 中自定义 provider 默认模型在 cn 账号下的 500 报错；
 * 若当前探测模型在该账号/地域不可用或返回空目录，会记录原因并依次降级到备用原生 id，最后重试不带 `--model`。
 * 无论成功还是失败都会回收子进程。
 *
 * @param {{
 *   bin?: string,
 *   args?: string[],
 *   cwd?: string,
 *   env?: Record<string, string | undefined>,
 *   initTimeoutMs?: number,
 *   requestTimeoutMs?: number,
 *   existingModels?: Array<Record<string, any>>,
 *   probeModels?: string[],
 *   contextWindows?: Map<string, number> | Record<string, number>,
 *   spawnImpl?: typeof spawn,
 *   logger?: { debug?: Function, info?: Function, warn?: Function, error?: Function },
 *   signal?: AbortSignal,
 * }} [options]
 */
export async function fetchAcpModels(options = {}) {
  const logger = options.logger ?? console
  const baseArgs = Array.isArray(options.args) ? [...options.args] : ['--acp']
  const hasExplicitModel = hasModelFlag(baseArgs)
  const rawProbes = Array.isArray(options.probeModels)
    ? options.probeModels
    : acpCatalogProbeModels(options.existingModels)
  const probes = hasExplicitModel
    ? []
    : rawProbes
        .map((m) => (typeof m === 'string' ? m.trim() : ''))
        .filter((m) => m && !isCustomProviderModel(m))

  const attempts = hasExplicitModel
    ? [{ probeModel: null, args: baseArgs }]
    : [
        ...probes.map((probeModel) => ({
          probeModel,
          args: acpLaunchArgs({ baseArgs, model: probeModel }),
        })),
        { probeModel: null, args: baseArgs },
      ]

  for (let i = 0; i < attempts.length; i += 1) {
    const { probeModel, args } = attempts[i]
    const hasNext = i < attempts.length - 1
    const client = new AcpClient({ ...options, args })
    let initialized = false
    try {
      await client.initialize({ timeoutMs: options.initTimeoutMs, signal: options.signal })
      initialized = true
      const session = await client.newSession({ cwd: options.cwd, timeoutMs: options.requestTimeoutMs, signal: options.signal })
      const available = session?.models?.availableModels
      const models = modelsFromAcpCatalog(available, {
        existingModels: options.existingModels,
        contextWindows: options.contextWindows,
      })
      if (models.length > 0 || !hasNext) {
        return models
      }
      const nextLabel = attempts[i + 1].probeModel ? `--model ${attempts[i + 1].probeModel}` : '不带 --model'
      logger.warn?.(`[qwen4-qoder] ACP 目录探测（${probeModel ? `--model ${probeModel}` : '无 --model'}）返回空目录，降级重试（${nextLabel}）`)
    } catch (error) {
      if (!initialized || error?.code === 'acp_timeout' || options.signal?.aborted || error?.name === 'AbortError' || !hasNext) {
        throw error
      }
      const nextLabel = attempts[i + 1].probeModel ? `--model ${attempts[i + 1].probeModel}` : '不带 --model'
      logger.warn?.(`[qwen4-qoder] ACP 目录探测（${probeModel ? `--model ${probeModel}` : '无 --model'}）失败（${error?.message ?? error}），降级重试（${nextLabel}）`)
    } finally {
      client.close()
    }
  }
  return []
}
