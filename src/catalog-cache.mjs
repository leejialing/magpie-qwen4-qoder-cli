/**
 * 模型目录磁盘缓存：解决冷启动（宿主重启后网络/ACP 尚未就绪或拉取失败）时
 * 退回小份内置模型表导致 ACP 模型被 Magpie 暂时摘牌的问题。
 *
 * 约定：
 *   - 同时缓存 HTTP 目录（qcode）与 ACP 目录（availableModels），按账号分桶；
 *   - 账号键只用令牌指纹（accountAuth.cacheKey）或 'default'，绝不落盘任何令牌/凭证；
 *   - 只在拉取到非空目录后原子写回（临时文件 + rename）；
 *   - 缺失、空文件、损坏 JSON 或读写错误一律静默降级，绝不让插件崩溃。
 */
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import path from 'node:path'

export const CATALOG_CACHE_VERSION = 1
export const DEFAULT_ACCOUNT_KEY = 'default'

const RESERVED_KEYS = new Set(['__proto__', 'constructor', 'prototype'])
const VALID_KINDS = new Set(['http', 'acp'])

/** 默认缓存路径：~/.qwen/magpie-qwen4-catalog-cache.json。 */
export function defaultCatalogCachePath() {
  return path.join(homedir(), '.qwen', 'magpie-qwen4-catalog-cache.json')
}

/** 解析生效的缓存文件路径（显式覆盖 > 环境变量 MAGPIE_QWEN_CATALOG_CACHE > 默认路径）。 */
export function resolveCatalogCachePath(overridePath) {
  if (typeof overridePath === 'string' && overridePath.trim()) return overridePath.trim()
  const envPath = typeof process.env.MAGPIE_QWEN_CATALOG_CACHE === 'string'
    ? process.env.MAGPIE_QWEN_CATALOG_CACHE.trim()
    : ''
  return envPath || defaultCatalogCachePath()
}

/** 归一化账号缓存键；PAT 账号用其指纹，本地 OAuth/默认路径用 'default'。 */
export function catalogCacheKey(authLike) {
  if (authLike && typeof authLike.cacheKey === 'string') {
    const trimmed = authLike.cacheKey.trim()
    if (trimmed && !RESERVED_KEYS.has(trimmed)) return trimmed
  }
  return DEFAULT_ACCOUNT_KEY
}

function positiveInt(value) {
  const number = Number(value)
  return Number.isFinite(number) && number > 0 ? Math.trunc(number) : undefined
}

function sanitizeEfforts(raw) {
  const out = {}
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return out
  for (const [key, value] of Object.entries(raw)) {
    if (RESERVED_KEYS.has(key)) continue
    if (typeof value === 'string' && value.length > 0) out[key] = value
  }
  return out
}

/** 只保留白名单模型元数据字段，过滤异常项与原型保留键。 */
export function sanitizeCachedModels(models) {
  if (!Array.isArray(models)) return []
  const seen = new Set()
  const result = []
  for (const entry of models) {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) continue
    const id = typeof entry.id === 'string' ? entry.id.trim() : ''
    if (!id || RESERVED_KEYS.has(id) || seen.has(id)) continue
    seen.add(id)
    const name = typeof entry.name === 'string' && entry.name.trim() ? entry.name.trim() : id
    const input = Array.isArray(entry.input)
      ? entry.input.filter((item) => typeof item === 'string' && item.length > 0)
      : []
    const model = {
      id,
      name,
      contextWindow: positiveInt(entry.contextWindow) ?? 200_000,
      maxTokens: positiveInt(entry.maxTokens) ?? 128_000,
      input: input.length > 0 ? input : ['text'],
      reasoningEfforts: sanitizeEfforts(entry.reasoningEfforts),
    }
    if (typeof entry.description === 'string' && entry.description.length > 0) {
      model.description = entry.description
    }
    if (entry.isFree === true) model.isFree = true
    const priceFactor = Number(entry.priceFactor)
    if (Number.isFinite(priceFactor)) model.priceFactor = priceFactor
    if (typeof entry.via === 'string' && entry.via.length > 0) model.via = entry.via
    result.push(model)
  }
  return result
}

function emptyStore() {
  return {
    version: CATALOG_CACHE_VERSION,
    http: Object.create(null),
    acp: Object.create(null),
  }
}

function sanitizeBucket(raw) {
  const bucket = Object.create(null)
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return bucket
  for (const [key, entry] of Object.entries(raw)) {
    if (!key || RESERVED_KEYS.has(key)) continue
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) continue
    const models = sanitizeCachedModels(entry.models)
    if (models.length === 0) continue
    const updatedAt = Number.isFinite(Number(entry.updatedAt)) && Number(entry.updatedAt) >= 0
      ? Math.trunc(Number(entry.updatedAt))
      : 0
    bucket[key] = { updatedAt, models }
  }
  return bucket
}

/** 读取并校验整份磁盘缓存；任何缺失/损坏都返回空表而不抛错。 */
export function readCatalogCacheStore(options = {}) {
  const filePath = resolveCatalogCachePath(options.cachePath)
  if (!existsSync(filePath)) return emptyStore()
  let text
  try {
    text = readFileSync(filePath, 'utf8')
  } catch {
    return emptyStore()
  }
  if (!text || !text.trim()) return emptyStore()
  let parsed
  try {
    parsed = JSON.parse(text.replace(/^\uFEFF/, ''))
  } catch {
    return emptyStore()
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return emptyStore()
  if (parsed.version !== CATALOG_CACHE_VERSION) return emptyStore()
  return {
    version: CATALOG_CACHE_VERSION,
    http: sanitizeBucket(parsed.http),
    acp: sanitizeBucket(parsed.acp),
  }
}

/**
 * 读取指定通道与账号的持久化模型目录；没有可用缓存返回 null。
 * @param {'http' | 'acp'} kind
 * @param {string} accountKey
 * @param {{ cachePath?: string }} [options]
 * @returns {Array<Record<string, any>> | null}
 */
export function loadCatalogModels(kind, accountKey, options = {}) {
  if (!VALID_KINDS.has(kind)) return null
  const key = typeof accountKey === 'string' && accountKey.trim() && !RESERVED_KEYS.has(accountKey.trim())
    ? accountKey.trim()
    : DEFAULT_ACCOUNT_KEY
  const store = readCatalogCacheStore(options)
  const entry = store[kind][key]
  return entry && entry.models.length > 0 ? entry.models : null
}

/**
 * 读取指定通道下任意一份可用的持久化目录（优先 default，其次最近更新的账号）；
 * 用于 config(cfg) 阶段的初始模型表，尚无账号上下文时避免退回小份静态表。
 * @param {'http' | 'acp'} kind
 * @param {{ cachePath?: string }} [options]
 * @returns {Array<Record<string, any>> | null}
 */
export function loadAnyCatalogModels(kind, options = {}) {
  if (!VALID_KINDS.has(kind)) return null
  const store = readCatalogCacheStore(options)
  const bucket = store[kind]
  if (bucket[DEFAULT_ACCOUNT_KEY]?.models?.length > 0) {
    return bucket[DEFAULT_ACCOUNT_KEY].models
  }
  let best = null
  for (const key of Object.keys(bucket)) {
    const entry = bucket[key]
    if (!entry || entry.models.length === 0) continue
    if (!best || entry.updatedAt > best.updatedAt) best = entry
  }
  return best ? best.models : null
}

/**
 * 原子更新并持久化指定通道与账号的模型目录。
 * 保留其它账号/通道已持久化的条目；写盘失败仅记录告警，不抛错。
 * @param {'http' | 'acp'} kind
 * @param {string} accountKey
 * @param {Array<Record<string, any>>} models
 * @param {{ cachePath?: string, now?: number, logger?: { warn?: Function } }} [options]
 * @returns {boolean}
 */
export function saveCatalogModels(kind, accountKey, models, options = {}) {
  if (!VALID_KINDS.has(kind)) return false
  const sanitized = sanitizeCachedModels(models)
  if (sanitized.length === 0) return false
  const key = typeof accountKey === 'string' && accountKey.trim() && !RESERVED_KEYS.has(accountKey.trim())
    ? accountKey.trim()
    : DEFAULT_ACCOUNT_KEY
  const filePath = resolveCatalogCachePath(options.cachePath)
  const store = readCatalogCacheStore({ cachePath: filePath })
  const now = Number.isFinite(Number(options.now)) ? Math.trunc(Number(options.now)) : Date.now()
  store[kind][key] = { updatedAt: now, models: sanitized }

  const payload = {
    version: CATALOG_CACHE_VERSION,
    http: Object.fromEntries(Object.entries(store.http)),
    acp: Object.fromEntries(Object.entries(store.acp)),
  }
  const text = `${JSON.stringify(payload, null, 2)}\n`
  const dir = path.dirname(filePath)
  const tmpPath = `${filePath}.${process.pid}.${Math.random().toString(16).slice(2)}.tmp`
  try {
    mkdirSync(dir, { recursive: true })
    writeFileSync(tmpPath, text, { encoding: 'utf8', mode: 0o600 })
    try {
      chmodSync(tmpPath, 0o600)
    } catch {
      // Windows 上 chmod 可能无效，忽略。
    }
    renameSync(tmpPath, filePath)
    return true
  } catch (error) {
    try {
      unlinkSync(tmpPath)
    } catch {
      // 忽略清理失败。
    }
    options.logger?.warn?.(`[magpie-qwen4] 写入模型目录缓存失败：${error?.message ?? error}`)
    return false
  }
}
