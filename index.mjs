// magpie-qwen4-qoder-cli 3.x — 直接转发型 Magpie Provider 插件。
//
// 不再为每条请求启动 qwen CLI 进程，而是复用 Qwen Code 的 Qoder 登录凭证
// （~/.qwen/qoder_oauth_creds.json），把 Chat Completions 请求翻译成
// OpenAI Responses 后直接发给 Qwen Code 的 Qoder 网关，走 Qwen Code 自己的
// 限时免费额度。设计对齐 dsh-qwencode（DSH 的 qwencode 插件）：
//
//   - 原生工具调用（Responses function tools），不再是 prompt 注入 JSON
//   - 原生逐 token 流式：正文 / 思考（reasoning_content）/ 工具参数增量
//   - 真实 usage（上游 input/output tokens），不再估算
//   - token 过期前自动刷新并原子写回，与 qwen CLI 共用同一份凭证
//   - 模型目录实时拉取（qcode catalog），思考档位按模型钳制
//   - 错误脱敏；不监听任何端口；不记录 prompt
//
// Provider id: qwen4-qoder。旧模型 id qwen4-max 保留为别名（→ qmodel_latest）。
// 工具与文件仍由 Magpie/外层 Agent（如 DSH）执行，插件只做协议/鉴权适配。

import { Buffer } from 'node:buffer'
import { QoderAuth } from './src/qoder-auth.mjs'
import { fetchChatContextWindows, fetchModelCatalog } from './src/catalog.mjs'
import {
  catalogCacheKey,
  loadAnyCatalogModels,
  loadCatalogModels,
  saveCatalogModels,
} from './src/catalog-cache.mjs'
import { createForwarder } from './src/forward.mjs'
import { fetchQuotaUsage } from './src/usage.mjs'
import { AccountAuthRegistry } from './src/accounts.mjs'
import { acpCatalogProbeModels, acpLaunchFor, fetchAcpModels, isAcpEnabled, isHttpModel } from './src/acp.mjs'
import { createAcpForwarder } from './src/acp-forward.mjs'
import {
  ALIAS_MODEL,
  BUILTIN_MODELS,
  DUMMY_BASE,
  PROVIDER,
  PROVIDER_NAME,
  SESSION_HEADER,
  magpieModelsFromCatalog,
  staticMagpieModels,
} from './src/models.mjs'

const ICON =
  'data:image/svg+xml;base64,PHN2ZyB4bWxucz0iaHR0cDovL3d3dy53My5vcmcvMjAwMC9zdmciIHZpZXdCb3g9IjE3LjUgMjcuNyAxMzUuNiAxMzUuNiI+CiAgPHBhdGggZmlsbD0iIzA4MkRGRiIgZD0iTTEzMC4wNiw0My42NmgtMzMuMzdjMC0xLjQyLS4zNy0yLjg0LTEuMS00LjExbC00LjQ3LTcuNzRjLTEuNDctMi41NC00LjE4LTQuMTEtNy4xMi00LjExaC04LjkzYy0yLjk0LDAtNS42NSwxLjU3LTcuMTIsNC4xMWwtMTMuNjgsMjMuNjljLTEuNDcsMi41NC0xLjQ3LDUuNjcsMCw4LjIybDQuNDcsNy43NGMxLjQ3LDIuNTQsNC4xOCw0LjExLDcuMTIsNC4xMWg2NC4xOWMyLjk0LDAsNS42NS0xLjU3LDcuMTItNC4xMWw0LjQ3LTcuNzRjMS40Ny0yLjU0LDEuNDctNS42NywwLTguMjJsLTQuNDctNy43NGMtMS40Ny0yLjU0LTQuMTgtNC4xMS03LjEyLTQuMTFaIiAvPgogIDxwYXRoIGZpbGw9IiMwODJERkYiIGQ9Ik0xOS43NSw4My42NmwxNi42OCwyOC45Yy0xLjIzLjcxLTIuMjcsMS43NC0zLjAxLDMuMDFsLTQuNDcsNy43NGMtMS40NywyLjU0LTEuNDcsNS42NywwLDguMjJsNC40Nyw3Ljc0YzEuNDcsMi41NCw0LjE4LDQuMTEsNy4xMiw0LjExaDI3LjM1YzIuOTQsMCw1LjY1LTEuNTcsNy4xMi00LjExbDQuNDctNy43NGMxLjQ3LTIuNTQsMS40Ny01LjY3LDAtOC4yMmwtMzIuMS01NS41OWMtMS40Ny0yLjU0LTQuMTgtNC4xMS03LjEyLTQuMTFoLTguOTNjLTIuOTQsMC01LjY1LDEuNTctNy4xMiw0LjExbC00LjQ3LDcuNzRjLTEuNDcsMi41NC0xLjQ3LDUuNjcsMCw4LjIyWiIgLz4KICA8cGF0aCBmaWxsPSIjMDgyREZGIiBkPSJNMTA5LjU1LDE1OS4xOWwxNi42OC0yOC45YzEuMjMuNzEsMi42NCwxLjEsNC4xMSwxLjFoOC45M2MyLjk0LDAsNS42NS0xLjU3LDcuMTItNC4xMWw0LjQ3LTcuNzRjMS40Ny0yLjU0LDEuNDctNS42NywwLTguMjJsLTEzLjY4LTIzLjY5Yy0xLjQ3LTIuNTQtNC4xOC00LjExLTcuMTItNC4xMWgtOC45M2MtMi45NCwwLTUuNjUsMS41Ny03LjEyLDQuMTFsLTMyLjEsNTUuNTljLTEuNDcsMi41NC0xLjQ3LDUuNjcsMCw4LjIybDQuNDcsNy43NGMxLjQ3LDIuNTQsNC4xOCw0LjExLDcuMTIsNC4xMWg4LjkzYzIuOTQsMCw1LjY1LTEuNTcsNy4xMi00LjExWiIgLz4KPC9zdmc+Cg=='

function envNumber(name, fallback, min = 1) {
  const value = Number(process.env[name])
  return Number.isFinite(value) && value >= min ? value : fallback
}

const MAX_CONCURRENCY = Math.max(1, Math.trunc(envNumber('MAGPIE_QWEN_CONCURRENCY', 4)))
const CATALOG_TIMEOUT_MS = envNumber('MAGPIE_QWEN_CATALOG_TIMEOUT_MS', 5_000)

/** 与 qwen CLI 共用同一份凭证；刷新/写回逻辑见 src/qoder-auth.mjs。 */
const auth = new QoderAuth({
  region: process.env.MAGPIE_QWEN_REGION,
  credentialPath: process.env.MAGPIE_QWEN_CREDS || undefined,
})

const forwarder = createForwarder({
  auth,
  region: process.env.MAGPIE_QWEN_REGION,
  gatewayBaseUrl: process.env.MAGPIE_QWEN_GATEWAY || undefined,
  defaultEffort: process.env.MAGPIE_QWEN_DEFAULT_EFFORT || 'high',
  autoConfirmPaid: process.env.MAGPIE_QWEN_AUTO_CONFIRM_PAID === '1',
  keepaliveMs: envNumber('MAGPIE_QWEN_KEEPALIVE_MS', 15_000),
  upstreamIdleTimeoutMs: envNumber('MAGPIE_QWEN_UPSTREAM_IDLE_MS', 600_000),
  debug: ['1', 'true'].includes(String(process.env.MAGPIE_QWEN_DEBUG ?? '').trim().toLowerCase()),
})

const acpForwarder = createAcpForwarder({
  bin: process.env.QODERCLI_BIN || undefined,
  initTimeoutMs: envNumber('MAGPIE_QWEN_ACP_INIT_TIMEOUT_MS', 15_000),
  requestTimeoutMs: envNumber('MAGPIE_QWEN_ACP_REQUEST_TIMEOUT_MS', 30_000),
  promptTimeoutMs: envNumber('MAGPIE_QWEN_ACP_PROMPT_TIMEOUT_MS', 300_000),
  keepaliveMs: envNumber('MAGPIE_QWEN_KEEPALIVE_MS', 15_000),
  debug: ['1', 'true'].includes(String(process.env.MAGPIE_QWEN_DEBUG ?? '').trim().toLowerCase()),
})

/** 目录缓存与 single-flight 刷新；TTL 内直接复用，避免每次列模型都打网关。 */
/** 每个 Magpie 账号（type=api，key 为 Qoder PAT）各自的 jobToken 与地域。 */
const accountAuths = new AccountAuthRegistry({
  timeoutMs: envNumber('MAGPIE_QWEN_PAT_TIMEOUT_MS', 15_000),
})

const CATALOG_TTL_MS = 5 * 60 * 1000
let catalogModels = null
let catalogAt = 0
let catalogPromise = null
/** 每个账号（令牌指纹）自己的模型目录缓存。 */
const accountCatalogs = new Map()
let acpCatalogModels = null
let acpCatalogAt = 0
let acpCatalogPromise = null
/** 每个账号自己的 ACP 目录缓存：不同地域/套餐的可用模型与上下文窗口不一样。 */
const accountAcpCatalogs = new Map()

function acpCatalogSlot(authLike) {
  if (!authLike || typeof authLike.cacheKey !== 'string') return null
  let slot = accountAcpCatalogs.get(authLike.cacheKey)
  if (!slot) {
    slot = { models: null, at: 0, promise: null }
    accountAcpCatalogs.set(authLike.cacheKey, slot)
  }
  return slot
}

function catalogSlot(authLike) {
  if (!authLike || typeof authLike.cacheKey !== 'string') return null
  let slot = accountCatalogs.get(authLike.cacheKey)
  if (!slot) {
    slot = { models: null, at: 0, promise: null }
    accountCatalogs.set(authLike.cacheKey, slot)
  }
  return slot
}

/** 读取某账号（或默认路径）的内存/磁盘 HTTP 目录；命中磁盘时回填内存但保持 at=0 以便后续刷新。 */
function cachedHttpCatalogModels(authLike, options = {}) {
  const slot = catalogSlot(authLike)
  if (slot) {
    if (slot.models && slot.models.length > 0) return slot.models
    const persisted = loadCatalogModels('http', catalogCacheKey(authLike), options)
    if (persisted && persisted.length > 0) {
      slot.models = persisted
      return persisted
    }
    return null
  }
  if (catalogModels && catalogModels.length > 0) return catalogModels
  const persisted = loadCatalogModels('http', catalogCacheKey(null), options)
  if (persisted && persisted.length > 0) {
    catalogModels = persisted
    forwarder.setModels(persisted)
    return persisted
  }
  return null
}

/** 读取某账号（或默认路径）的内存/磁盘 ACP 目录；命中磁盘时回填内存但保持 at=0 以便后续刷新。 */
function cachedAcpCatalogModels(authLike, options = {}) {
  const slot = acpCatalogSlot(authLike)
  if (slot) {
    if (slot.models && slot.models.length > 0) return slot.models
    const persisted = loadCatalogModels('acp', catalogCacheKey(authLike), options)
    if (persisted && persisted.length > 0) {
      slot.models = persisted
      return persisted
    }
    return null
  }
  if (acpCatalogModels && acpCatalogModels.length > 0) return acpCatalogModels
  const persisted = loadCatalogModels('acp', catalogCacheKey(null), options)
  if (persisted && persisted.length > 0) {
    acpCatalogModels = persisted
    return persisted
  }
  return null
}

/** 某个账号已经拉到的目录（内存或磁盘缓存）。 */
function accountCatalogModels(authLike, options = {}) {
  return authLike && typeof authLike.cacheKey === 'string'
    ? cachedHttpCatalogModels(authLike, options)
    : null
}

/** 插件启动 config(cfg) 阶段的初始模型表：优先磁盘缓存，从未拉取过才退回内置表。 */
function initialMagpieModels(options = {}) {
  if (isAcpEnabled()) {
    const persistedAcp = acpCatalogModels ?? loadAnyCatalogModels('acp', options)
    if (persistedAcp && persistedAcp.length > 0) {
      return magpieModelsFromCatalog(persistedAcp) ?? staticMagpieModels()
    }
  }
  const persistedHttp = catalogModels ?? loadAnyCatalogModels('http', options)
  if (persistedHttp && persistedHttp.length > 0) {
    return magpieModelsFromCatalog(persistedHttp) ?? staticMagpieModels()
  }
  return staticMagpieModels()
}

/** 仅用于单测模拟冷启动：清空进程内目录缓存。 */
function resetCatalogMemory() {
  catalogModels = null
  catalogAt = 0
  catalogPromise = null
  accountCatalogs.clear()
  acpCatalogModels = null
  acpCatalogAt = 0
  acpCatalogPromise = null
  accountAcpCatalogs.clear()
  forwarder.setModels(BUILTIN_MODELS)
}

async function refreshCatalog(authLike = null, options = {}) {
  const slot = catalogSlot(authLike)
  const cacheKey = catalogCacheKey(authLike)
  const cacheOpts = options.cachePath ? { cachePath: options.cachePath } : {}
  const logger = options.logger ?? console
  if (!options.force) {
    if (slot) {
      if (slot.models && Date.now() - slot.at < CATALOG_TTL_MS) return slot.models
      if (slot.promise) return slot.promise
    } else if (catalogModels && Date.now() - catalogAt < CATALOG_TTL_MS) {
      return catalogModels
    } else if (catalogPromise) {
      return catalogPromise
    }
  }

  const targetAuth = options.auth ?? authLike ?? auth
  const fetchImpl = options.fetchImpl
  const promise = (async () => {
    try {
      // 先换/读令牌：无论默认全局 auth 还是 PAT 账号，都要先确定地域再算网关地址。
      if (targetAuth && typeof targetAuth.getAccessToken === 'function') await targetAuth.getAccessToken()
      const models = await fetchModelCatalog({
        auth: targetAuth,
        gatewayBaseUrl: forwarder.gatewayBaseUrlFor(targetAuth),
        timeoutMs: CATALOG_TIMEOUT_MS,
        ...(fetchImpl ? { fetchImpl } : {}),
      })
      if (models.length > 0) {
        if (slot) {
          slot.models = models
          slot.at = Date.now()
        } else {
          catalogModels = models
          catalogAt = Date.now()
          forwarder.setModels(models)
        }
        saveCatalogModels('http', cacheKey, models, { ...cacheOpts, logger })
        return models
      }
    } catch (error) {
      const persisted = cachedHttpCatalogModels(authLike, cacheOpts)
      if (persisted && persisted.length > 0) {
        logger.warn?.(`[${PROVIDER}] 模型目录拉取失败，沿用已持久化目录：${error?.message ?? error}`)
        return persisted
      }
      logger.warn?.(`[${PROVIDER}] 模型目录拉取失败，沿用内置模型表：${error?.message ?? error}`)
      return null
    }
    return cachedHttpCatalogModels(authLike, cacheOpts)
  })().finally(() => {
    if (slot) {
      if (slot.promise === promise) slot.promise = null
    } else if (catalogPromise === promise) {
      catalogPromise = null
    }
  })
  if (slot) slot.promise = promise
  else catalogPromise = promise
  return promise
}

async function refreshAcpCatalog(authLike = null, options = {}) {
  const enabled = options.enabled ?? isAcpEnabled()
  if (!enabled) return null
  const slot = acpCatalogSlot(authLike)
  const cacheKey = catalogCacheKey(authLike)
  const cacheOpts = options.cachePath ? { cachePath: options.cachePath } : {}
  if (!options.force) {
    if (slot) {
      if (slot.models && Date.now() - slot.at < CATALOG_TTL_MS) return slot.models
      if (slot.promise) return slot.promise
    } else if (acpCatalogModels && Date.now() - acpCatalogAt < CATALOG_TTL_MS) {
      return acpCatalogModels
    } else if (acpCatalogPromise) {
      return acpCatalogPromise
    }
  }
  const existingModels = cachedHttpCatalogModels(authLike, cacheOpts)
    ?? cachedHttpCatalogModels(null, cacheOpts)
    ?? undefined
  const fetchModels = options.fetchAcpModelsImpl ?? fetchAcpModels
  const logger = options.logger ?? console
  const promise = (async () => {
    try {
      const launch = (options.bin && options.env)
        ? { bin: options.bin, env: options.env }
        : await acpLaunchFor(authLike, options.baseEnv ?? process.env)
      // ACP 的 availableModels 不带上下文窗口：用同一账号的 chat 目录给 ACP-only
      // 模型（dfmodel 等）补真实 max_input_tokens；拉不到就回退 200k 兜底。
      const contextAuth = options.auth ?? authLike ?? auth
      let contextWindows
      try {
        contextWindows = await fetchChatContextWindows({
          auth: contextAuth,
          gatewayBaseUrl: forwarder.gatewayBaseUrlFor(contextAuth),
          timeoutMs: CATALOG_TIMEOUT_MS,
          ...(options.fetchImpl ? { fetchImpl: options.fetchImpl } : {}),
          logger,
        })
      } catch (error) {
        logger.warn?.(`[${PROVIDER}] chat 目录拉取失败，ACP 模型上下文沿用兜底值：${error?.message ?? error}`)
      }
      const models = await fetchModels({
        bin: options.bin || launch.bin,
        env: options.env ?? launch.env,
        initTimeoutMs: envNumber('MAGPIE_QWEN_ACP_INIT_TIMEOUT_MS', 15_000),
        requestTimeoutMs: envNumber('MAGPIE_QWEN_ACP_REQUEST_TIMEOUT_MS', 30_000),
        existingModels,
        contextWindows,
        probeModels: options.probeModels ?? acpCatalogProbeModels(existingModels),
        logger,
        ...(options.spawnImpl ? { spawnImpl: options.spawnImpl } : {}),
      })
      if (models.length > 0) {
        if (slot) {
          slot.models = models
          slot.at = Date.now()
        } else {
          acpCatalogModels = models
          acpCatalogAt = Date.now()
        }
        saveCatalogModels('acp', cacheKey, models, { ...cacheOpts, logger })
        return models
      }
      const persisted = cachedAcpCatalogModels(authLike, cacheOpts)
      if (persisted && persisted.length > 0) {
        logger.warn?.(`[${PROVIDER}] ACP 返回的模型目录为空，沿用已持久化目录`)
        return persisted
      }
      logger.warn?.(`[${PROVIDER}] ACP 返回的模型目录为空，回退到现有模型目录`)
    } catch (error) {
      const persisted = cachedAcpCatalogModels(authLike, cacheOpts)
      if (persisted && persisted.length > 0) {
        logger.warn?.(`[${PROVIDER}] ACP 模型目录拉取失败（${error?.message ?? error}），沿用已持久化目录`)
        return persisted
      }
      logger.warn?.(`[${PROVIDER}] ACP 模型目录拉取失败（${error?.message ?? error}），回退到现有模型目录`)
    }
    return null
  })().finally(() => {
    if (slot) {
      if (slot.promise === promise) slot.promise = null
    } else if (acpCatalogPromise === promise) {
      acpCatalogPromise = null
    }
  })
  if (slot) slot.promise = promise
  else acpCatalogPromise = promise
  return promise
}

/** 构造 provider.models() 回调（可注入刷新实现便于单测冷启动与不返回场景）。 */
function createProviderModels({
  refreshHttp = refreshCatalog,
  refreshAcp = refreshAcpCatalog,
  acpEnabled = () => isAcpEnabled(),
  cachePath,
} = {}) {
  const cacheOpts = cachePath ? { cachePath } : {}
  return async function models(provider, { auth: account } = {}) {
    const fallback = provider?.models ?? staticMagpieModels()
    const accountAuth = account && account.type === 'api' ? accountAuths.for(account) : null
    if (acpEnabled()) {
      const cachedAcp = cachedAcpCatalogModels(accountAuth, cacheOpts)
      if (cachedAcp && cachedAcp.length > 0) {
        // 冷启动已有持久化 ACP 目录：立即返回完整目录避免 Magpie 摘牌，同时后台单飞刷新。
        refreshAcp(accountAuth, cacheOpts).catch(() => {})
        return magpieModelsFromCatalog(cachedAcp) ?? fallback
      }
      try {
        const acpModels = await refreshAcp(accountAuth, cacheOpts)
        if (acpModels && acpModels.length > 0) {
          return magpieModelsFromCatalog(acpModels) ?? fallback
        }
      } catch {
        // ACP 拉取异常时继续回退到 HTTP 目录或兜底表。
      }
    }
    const cachedHttp = cachedHttpCatalogModels(accountAuth, cacheOpts)
    if (cachedHttp && cachedHttp.length > 0) {
      refreshHttp(accountAuth, cacheOpts).catch(() => {})
      return magpieModelsFromCatalog(cachedHttp) ?? fallback
    }
    try {
      const httpModels = await refreshHttp(accountAuth, cacheOpts)
      return magpieModelsFromCatalog(
        httpModels
          ?? cachedHttpCatalogModels(accountAuth, cacheOpts)
          ?? cachedHttpCatalogModels(null, cacheOpts),
      ) ?? fallback
    } catch {
      return magpieModelsFromCatalog(
        cachedHttpCatalogModels(accountAuth, cacheOpts)
          ?? cachedHttpCatalogModels(null, cacheOpts),
      ) ?? fallback
    }
  }
}

/** 解析请求体并按模型决定走 HTTP 腿还是 ACP 腿（可注入依赖便于单测）。 */
export function createRouterFetch({
  httpForwarder = forwarder,
  acp = acpForwarder,
  acpEnabled = () => isAcpEnabled(),
  getAcpModels = () => cachedAcpCatalogModels(null),
} = {}) {
  return async function routerFetch(input, init = {}, context = {}) {
    if (!acpEnabled()) return httpForwarder.fetch(input, init, context)

    const url = typeof input === 'string'
      ? input
      : input instanceof URL
        ? input.href
        : typeof input?.url === 'string'
          ? input.url
          : ''
    if (/\/models(?:\?|$)/.test(url)) {
      return httpForwarder.fetch(input, init, { ...context, models: getAcpModels() ?? context.models })
    }
    if (!/\/chat\/completions(?:\?|$)/.test(url)) {
      return httpForwarder.fetch(input, init, context)
    }

    const isRequest = typeof Request !== 'undefined' && input instanceof Request
    let raw = init.body
    if (raw == null && isRequest) raw = await input.text()
    if (raw instanceof Uint8Array || raw instanceof ArrayBuffer) {
      raw = new TextDecoder().decode(raw)
    } else if (raw && typeof raw === 'object' && typeof raw.getReader === 'function') {
      const reader = raw.getReader()
      const chunks = []
      for (;;) {
        const { done, value } = await reader.read()
        if (done) break
        chunks.push(Buffer.from(value))
      }
      raw = Buffer.concat(chunks).toString('utf8')
    }
    let body = {}
    if (typeof raw === 'string' && raw.trim()) {
      try {
        body = JSON.parse(raw)
      } catch {
        return new Response(JSON.stringify({ error: { message: '请求体不是合法 JSON', type: 'qoder_error', code: 'invalid_json' } }), {
          status: 400,
          headers: { 'content-type': 'application/json; charset=utf-8' },
        })
      }
    } else if (raw && typeof raw === 'object') {
      body = raw
    }

    const signal = init.signal ?? (isRequest ? input.signal : undefined)
    if (isHttpModel(body?.model)) {
      let sessionHint = ''
      try {
        const headers = new Headers(isRequest ? input.headers : undefined)
        new Headers(init.headers ?? {}).forEach((value, key) => headers.set(key, value))
        sessionHint = headers.get(SESSION_HEADER) ?? ''
      } catch {
        // 头解析失败不影响转发。
      }
      return httpForwarder.chat(body, { signal, sessionHint, requestAuth: context.auth, models: context.models })
    }
    return acp.chat(body, { signal, auth: context.auth })
  }
}

const routeFetch = createRouterFetch()

/** Magpie 1.x 插件入口（default.server）。 */
export async function QwenCodeDirectPlugin() {
  // 冷启动先回填已持久化的默认目录（同步无网络），再后台拉一次新鲜目录。
  cachedHttpCatalogModels(null)
  refreshCatalog(null).catch(() => {})
  return {
    // magpie 把会话 id（DSH 的 x-deepseek-harness-session-id 等）在这里告知；
    // 放进内部头传给 loader 的 fetch，用于稳定的上游 X-Session-Id（前缀缓存）。
    async 'chat.headers'(input, output) {
      if (input?.model?.providerID !== PROVIDER && input?.provider?.info?.id !== PROVIDER) return
      const session = String(input?.sessionID ?? '').trim()
      // magpie 自造的 "magpie-<24hex>" 不算具名会话。
      if (!session || /^magpie-[0-9a-f]{24}$/.test(session)) return
      if (output?.headers) output.headers[SESSION_HEADER] = session.slice(0, 128)
    },

    config(cfg) {
      cfg.provider ??= {}
      cfg.provider[PROVIDER] ??= {
        name: PROVIDER_NAME,
        npm: '@ai-sdk/openai-compatible',
        api: DUMMY_BASE,
        models: initialMagpieModels(),
      }
    },

    auth: {
      provider: PROVIDER,
      icon: ICON,
      maxConcurrency: MAX_CONCURRENCY,
      methods: [
        {
          type: 'api',
          label: 'Qwen Code local sign-in (Qoder)',
          placeholder: 'local',
        },
      ],
      async loader(getAuth) {
        const account = await getAuth()
        if (!account || account.type !== 'api') return {}
        // PAT 账号用自己的 jobToken 与地域；本地登录账号回退到全局 QoderAuth。
        const accountAuth = accountAuths.for(account)
        return {
          baseURL: DUMMY_BASE,
          apiKey: account.key || 'local',
          headers: {},
          fetch: (input, init) => routeFetch(input, init, {
            auth: accountAuth ?? undefined,
            models: accountCatalogModels(accountAuth) ?? undefined,
          }),
        }
      },
      async usage(getAuth) {
        const account = await getAuth()
        if (!account || account.type !== 'api') {
          return { error: 'Add an account with any value (for example: local)', signIn: 'kept' }
        }
        // 额度按账号查：PAT 换自己的 jobToken，按自己的地域打 /api/v2/quota/usage。
        const accountAuth = accountAuths.for(account) ?? auth
        // PAT 账号要先换令牌才知道地域：账号页标签与额度主机都依赖它。
        try {
          await accountAuth.getAccessToken()
        } catch {
          // 换取失败交给下面的额度查询报错，这里只负责让地域尽快就绪。
        }
        const status = accountAuth.status()
        const base = {
          user: status.userName || status.userId || (status.region ? `Qoder ${status.region}` : 'local Qwen Code'),
          signIn: 'kept',
        }
        // 没有凭证时不查额度：直接把原因告诉 Magpie。
        if (!status.hasAccount) {
          return { ...base, plan: 'Qwen Code limited-free (direct)', error: status.error, windows: [], resets: [] }
        }
        // 额度来自 Qoder 的 /api/v2/quota/usage（Qwen Code 免费额度也走这个池）。
        // 查询失败不冒充“没有额度”：带 error 让人能看见原因，窗口留空。
        try {
          const quota = await fetchQuotaUsage({
            auth: accountAuth,
            timeoutMs: envNumber('MAGPIE_QWEN_QUOTA_TIMEOUT_MS', 8_000),
          })
          return { ...base, plan: quota.plan ?? 'Qwen Code limited-free (direct)', ...quota }
        } catch (error) {
          return {
            ...base,
            plan: 'Qwen Code limited-free (direct)',
            error: `额度查询失败：${error?.message ?? error}`,
            windows: [],
            resets: [],
          }
        }
      },
    },
    provider: {
      id: PROVIDER,
      models: createProviderModels(),
    },
  }
}

/** 兼容旧导入名（0.x 叫 QwenCodeCliPlugin）。 */
export const QwenCodeCliPlugin = QwenCodeDirectPlugin

export const _internal = {
  PROVIDER,
  ALIAS_MODEL,
  auth,
  forwarder,
  acpForwarder,
  accountAuths,
  refreshCatalog,
  refreshAcpCatalog,
  createProviderModels,
  createRouterFetch,
  initialMagpieModels,
  resetCatalogMemory,
  get catalogModels() {
    return catalogModels
  },
  get catalogAt() {
    return catalogAt
  },
  get acpCatalogModels() {
    return acpCatalogModels
  },
  MAX_CONCURRENCY,
}

export default { id: PROVIDER, server: QwenCodeDirectPlugin }