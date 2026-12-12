/**
 * Qoder / Qwen Code 模型目录。
 *
 * Qwen Code 1.0 在登录后会请求：
 *   GET {gatewayBaseUrl}/api/v3/model/list?categories=qcode
 * 返回的 `qcode` 数组里每个模型带 display_name、max_input_tokens、is_vl、
 * is_reasoning、is_free 与 thinking_config（实际支持的思考档位）。
 *
 * 插件以这份目录为准；拉取失败时才退回 src/models.mjs 的内置模型表。
 * 这样 Qwen 上新模型、调整上下文或思考档位时不需要升级插件。
 */
import { sanitizeText } from './forward.mjs'

/** 目录接口路径（与 qwen-code 1.0.0-preview.2 一致）。 */
export const CATALOG_PATH = '/api/v3/model/list?categories=qcode'

/**
 * 聊天模型目录路径。
 *
 * `categories=qcode` 只有 3 个 HTTP 模型；ACP-only 模型（dfmodel 等）不在其中，
 * 它们的 `max_input_tokens` 只有 chat 目录会返回，用来给 ACP 模型补真实上下文。
 */
export const CHAT_CATALOG_PATH = '/api/v3/model/list?categories=chat'

/** 思考档位的展示顺序；Qoder 的键与 OpenAI effort 值同名。 */
const EFFORT_ORDER = ['minimal', 'low', 'medium', 'high', 'xhigh', 'max']

/** 目录没有输出上限时的保守默认值（Qwen 目录目前不返回该字段）。 */
const DEFAULT_MAX_OUTPUT = 128_000

/** 正整数，否则 undefined。 */
function positive(value) {
  const number = Number(value)
  return Number.isFinite(number) && number > 0 ? Math.trunc(number) : undefined
}

/**
 * 取目录行能给的最大上下文窗口。
 *
 * `max_input_tokens` 是 HTTP chat 端的标注，CN 目录里常被「未来客户端版本」的行占位
 * （`minimal_version.vsc = 999.999.999`），实测偏小：dmodel 标 96k、dfmodel 标 180k，
 * 但 ACP 腿 450k/260k tokens 都能正常应答。`context_config` 是 Qoder 客户端给该模型的
 * 可选窗口档（1M/400K/200K），取最大档才和客户端里看到的上限一致。
 */
function largestContextWindow(row) {
  const candidates = [row?.max_input_tokens]
  const config = row?.context_config
  if (config && typeof config === 'object' && !Array.isArray(config)) {
    for (const value of Object.values(config)) {
      if (value && typeof value === 'object') candidates.push(value.token_count ?? value.tokens)
    }
  }
  let best
  for (const candidate of candidates) {
    const window = positive(candidate)
    if (window && (!best || window > best)) best = window
  }
  return best
}

/**
 * 从 thinking_config 推导 DSH 的 reasoningEfforts 映射。
 * `off` 映射到 Responses 协议的 `none`；`disabled` 不存在时不给 off。
 * @param {Record<string, any>} row
 * @returns {Record<string, string>}
 */
export function reasoningEffortsFrom(row) {
  const efforts = {}
  const thinking = row && typeof row === 'object' ? row.thinking_config : undefined
  if (thinking && typeof thinking === 'object' && thinking.disabled && typeof thinking.disabled === 'object') {
    efforts.off = 'none'
  }
  const enabled = thinking && typeof thinking === 'object' ? thinking.enabled : undefined
  const levels = enabled && typeof enabled === 'object' ? enabled.efforts : undefined
  if (levels && typeof levels === 'object' && !Array.isArray(levels)) {
    for (const level of EFFORT_ORDER) {
      if (Object.hasOwn(levels, level)) efforts[level] = level
    }
  }
  // 目录说它是推理模型，但没给档位表（旧目录/新字段）：给出保守的通用档位，
  // 至少让用户能开/关；具体档位是否被上游接受由上游决定。
  if (Object.keys(efforts).length === 0 && row?.is_reasoning === true) {
    efforts.off = 'none'
    efforts.low = 'low'
    efforts.medium = 'medium'
    efforts.high = 'high'
    efforts.xhigh = 'xhigh'
  }
  return efforts
}

/**
 * 把目录里的一行转成插件的模型条目；不可用/非 OpenAI 形状的行返回 undefined。
 * @param {Record<string, any>} row
 * @returns {Record<string, any> | undefined}
 */
export function modelFromCatalogRow(row) {
  if (!row || typeof row !== 'object' || Array.isArray(row)) return undefined
  if (typeof row.key !== 'string' || row.key.length === 0) return undefined
  // 防御恶意/异常目录：保留键不能当模型 id（避免原型写入）。
  if (row.key === '__proto__' || row.key === 'constructor' || row.key === 'prototype') return undefined
  if (row.enable === false) return undefined
  if (typeof row.format === 'string' && row.format !== 'openai') return undefined

  const id = row.key
  const name = typeof row.display_name === 'string' && row.display_name.length > 0 ? row.display_name : id
  // max_input_tokens 是模型真实输入上限；context_config 是账号计划里可选的
  // 上下文预设（可能对 180K 的模型也列出 1M），不能拿它当模型上限。
  const contextWindow = positive(row.max_input_tokens)
    ?? positive(row.context_config?.['1M']?.token_count)
    ?? 1_000_000
  const maxTokens = positive(row.max_output_tokens)
    ?? positive(row.max_tokens)
    ?? DEFAULT_MAX_OUTPUT
  const input = row.is_vl === true ? ['text', 'image'] : ['text']
  const reasoningEfforts = reasoningEffortsFrom(row)
  const traits = []
  if (row.is_free === true) traits.push('免费额度模型')
  if (reasoningEfforts.off) traits.push('可关闭思考')
  if (Object.keys(reasoningEfforts).some((level) => level !== 'off')) traits.push('支持思考档位')

  const model = {
    id,
    name,
    contextWindow,
    maxTokens,
    input,
    reasoningEfforts,
  }
  if (traits.length > 0) model.description = `${name}（${traits.join('，')}）`
  if (row.is_free === true) model.isFree = true
  const priceFactor = Number(row.price_factor)
  if (Number.isFinite(priceFactor)) model.priceFactor = priceFactor
  return model
}

/**
 * 解析目录响应。只取 `qcode` 数组；任何异常形状都返回空数组，由调用方决定回退。
 * @param {unknown} payload
 * @returns {Array<Record<string, any>>}
 */
export function modelsFromCatalog(payload) {
  const rows = payload && typeof payload === 'object' && Array.isArray(payload.qcode) ? payload.qcode : []
  const seen = new Set()
  const models = []
  for (const row of rows) {
    const model = modelFromCatalogRow(row)
    if (!model || seen.has(model.id)) continue
    seen.add(model.id)
    models.push(model)
  }
  return models
}

/**
 * 从 `categories=chat` 目录提取「模型 id → 真实输入上限」。
 *
 * ACP 的 `session/new` 只返回模型 id/名称/描述，没有上下文窗口；qcode 目录又只有
 * 3 个 HTTP 模型。dfmodel 等 ACP-only 模型的 `max_input_tokens` 只有 chat 目录
 * 能拿到，这里解析成 Map 供 src/acp.mjs 给 ACP 模型补真值。
 * @param {unknown} payload
 * @returns {Map<string, number>}
 */
export function contextWindowsFromChatCatalog(payload) {
  const rows = payload && typeof payload === 'object' && Array.isArray(payload.chat) ? payload.chat : []
  const windows = new Map()
  for (const row of rows) {
    if (!row || typeof row !== 'object' || Array.isArray(row)) continue
    if (typeof row.key !== 'string' || row.key.length === 0) continue
    // 与模型目录同一套防御：保留键不能当模型 id。
    if (row.key === '__proto__' || row.key === 'constructor' || row.key === 'prototype') continue
    if (row.enable === false) continue
    if (typeof row.format === 'string' && row.format !== 'openai') continue
    // ACP 腿的可用窗口取目录里能给出的最大档（context_config 最大档；缺失才用 max_input_tokens）。
    const window = largestContextWindow(row)
    if (window) windows.set(row.key, window)
  }
  return windows
}

/**
 * 用当前 Qoder 凭证 GET 一个目录端点并解析 JSON。
 * @param {string} path
 * @param {{
 *   auth: { getAccessToken: (options?: {forceRefresh?: boolean}) => Promise<string> },
 *   gatewayBaseUrl: string,
 *   clientType?: string,
 *   clientVersion?: string,
 *   fetchImpl?: typeof fetch,
 *   timeoutMs?: number,
 *   label: string,
 * }} options
 * @returns {Promise<unknown>}
 */
async function requestCatalog(path, options) {
  const {
    auth,
    gatewayBaseUrl,
    clientType = '13',
    clientVersion = '1.0.0-preview.2',
    fetchImpl = fetch,
    timeoutMs = 5_000,
    label,
  } = options ?? {}
  if (!auth || typeof auth.getAccessToken !== 'function') throw new Error('缺少 Qoder 凭证管理器')
  if (typeof gatewayBaseUrl !== 'string' || gatewayBaseUrl.length === 0) throw new Error('缺少 Qoder 网关地址')

  const send = async (forceRefresh) => {
    const token = await auth.getAccessToken(forceRefresh ? { forceRefresh: true } : undefined)
    const url = `${String(gatewayBaseUrl).replace(/\/+$/, '')}${path}`
    const signal = AbortSignal.timeout(Math.max(1_000, Number(timeoutMs) || 5_000))
    return fetchImpl(url, {
      method: 'GET',
      headers: {
        Authorization: `Bearer ${token}`,
        Accept: 'application/json',
        'Cosy-ClientType': String(clientType),
        'Cosy-Version': String(clientVersion),
      },
      signal,
    })
  }
  let response = await send(false)
  // 缓存令牌可能被上游中途作废（TOKEN_EXPIRE）：与推理路径一致，401 强制刷新后重试一次。
  if (response.status === 401) {
    try {
      await response.body?.cancel()
    } catch {
      // 忽略
    }
    response = await send(true)
  }
  if (!response.ok) {
    const detail = await response.text().catch(() => '')
    // 上游错误体可能回显 token 片段；脱敏并截断后才允许进日志/错误消息。
    throw new Error(`Qoder ${label}返回 HTTP ${response.status}${detail ? `：${sanitizeText(detail).slice(0, 300)}` : ''}`)
  }
  try {
    return await response.json()
  } catch {
    throw new Error(`Qoder ${label}返回了非法 JSON`)
  }
}

/**
 * 用当前 Qoder 凭证拉取模型目录。
 * @param {{
 *   auth: { getAccessToken: (options?: {forceRefresh?: boolean}) => Promise<string> },
 *   gatewayBaseUrl: string,
 *   clientType?: string,
 *   clientVersion?: string,
 *   fetchImpl?: typeof fetch,
 *   timeoutMs?: number,
 *   logger?: {warn?: Function, info?: Function},
 * }} options
 * @returns {Promise<Array<Record<string, any>>>}
 */
export async function fetchModelCatalog(options) {
  const { logger } = options ?? {}
  const payload = await requestCatalog(CATALOG_PATH, { ...options, label: '模型目录' })
  const models = modelsFromCatalog(payload)
  if (models.length === 0) {
    logger?.warn?.('[magpie-qwen4] Qoder 模型目录为空，沿用内置模型表')
  }
  return models
}

/**
 * 用当前 Qoder 凭证拉取 chat 目录的上下文上限表。
 *
 * 失败/为空时返回空 Map —— 调用方回退到 `DEFAULT_ACP_CONTEXT_WINDOW`，
 * 不能因为补上下文失败而弄断 ACP 模型目录。
 * @param {{
 *   auth: { getAccessToken: (options?: {forceRefresh?: boolean}) => Promise<string> },
 *   gatewayBaseUrl: string,
 *   clientType?: string,
 *   clientVersion?: string,
 *   fetchImpl?: typeof fetch,
 *   timeoutMs?: number,
 *   logger?: {warn?: Function, info?: Function},
 * }} options
 * @returns {Promise<Map<string, number>>}
 */
export async function fetchChatContextWindows(options) {
  const { logger } = options ?? {}
  const payload = await requestCatalog(CHAT_CATALOG_PATH, { ...options, label: 'chat 目录' })
  const windows = contextWindowsFromChatCatalog(payload)
  if (windows.size === 0) {
    logger?.warn?.('[magpie-qwen4] Qoder chat 目录为空，ACP 模型上下文沿用兜底值')
  }
  return windows
}
