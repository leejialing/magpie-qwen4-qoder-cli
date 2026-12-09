/**
 * 每个 Magpie 账号（type=api，key 为 Qoder 个人访问令牌）的凭证与地域。
 *
 * Qoder PAT 不能直接当 Bearer 打网关：必须先换 jobToken（24 小时有效）。
 * 三个账号可能属于不同地域，必须用对应地域的 openapi 主机换取：
 *
 *   POST {openApiBaseUrl}/api/v1/jobToken/exchange
 *   { "personal_token": "pt-…" }
 *   → { token, created_at, expires_at, expires_in, refresh_token, … }
 *
 * 换取本身就暴露了地域：international 与 cn 依次尝试，第一个 200 即地域。
 * 结果按令牌指纹缓存，进程内不重复探测；jobToken 到期前 5 分钟自动重换。
 *
 * 不落盘、不打印令牌：缓存只在内存，指纹只用于做 Map 键。
 */
import { createHash } from 'node:crypto'
import { QODER_REGIONS, normalizeRegion } from './qoder-auth.mjs'

/** jobToken 换取路径。 */
export const JOB_TOKEN_PATH = '/api/v1/jobToken/exchange'

/** 地域探测顺序：多数账号是国际区，先试它省一次请求。 */
export const REGION_PROBE_ORDER = ['global', 'cn']

/** 到期前多久重换令牌。 */
const REFRESH_SKEW_MS = 5 * 60 * 1000

/** 默认超时。 */
const DEFAULT_TIMEOUT_MS = 15_000

/** Qoder PAT 的形态：pt- 开头。 */
export function isPersonalAccessToken(value) {
  return typeof value === 'string' && /^pt-[A-Za-z0-9_-]{4,}$/.test(value.trim())
}

/** 令牌指纹：只用来做缓存键，不可逆推原值。 */
export function tokenFingerprint(token) {
  return createHash('sha256').update(String(token)).digest('hex').slice(0, 16)
}

/** 秒 / 毫秒 / ISO 字符串 → 毫秒时间戳；无效返回 undefined。 */
export function parseExpiryMs(value) {
  if (typeof value === 'string' && value.trim() !== '' && !/^\d+(\.\d+)?$/.test(value.trim())) {
    const parsed = Date.parse(value)
    return Number.isFinite(parsed) ? parsed : undefined
  }
  const number = typeof value === 'number' ? value : Number(value)
  if (!Number.isFinite(number) || number <= 0) return undefined
  return Math.trunc(number < 1e12 ? number * 1000 : number)
}

/**
 * 一个账号的凭证管理器。接口与 QoderAuth 兼容（getAccessToken / region / account / status），
 * 所以 catalog、usage、forwarder 不需要为它写单独的代码路径。
 */
export class QoderPatAuth {
  /**
   * @param {{ personalToken: string, region?: string, fetchImpl?: typeof fetch, timeoutMs?: number, logger?: {warn?: Function} }} options
   */
  constructor(options = {}) {
    const personalToken = typeof options.personalToken === 'string' ? options.personalToken.trim() : ''
    if (!isPersonalAccessToken(personalToken)) throw new Error('不是有效的 Qoder 个人访问令牌（应以 pt- 开头）')
    this.personalToken = personalToken
    this.cacheKey = tokenFingerprint(personalToken)
    this.region = options.region ? normalizeRegion(options.region) : null
    this.fetchImpl = options.fetchImpl ?? fetch
    this.timeoutMs = Number.isFinite(Number(options.timeoutMs)) && Number(options.timeoutMs) > 0
      ? Number(options.timeoutMs)
      : DEFAULT_TIMEOUT_MS
    this.logger = options.logger ?? console
    this.token = null
    this.expiresAt = 0
    this.pending = null
    this.lastStatus = null
  }

  /** 与 QoderAuth 同形状：catalog / usage / forwarder 都只读这几个字段。 */
  get account() {
    return { type: 'api', key: this.personalToken, region: this.region ?? undefined }
  }

  /** 账号页展示用：PAT 账号没有用户信息，只报地域。 */
  status() {
    return {
      hasAccount: true,
      region: this.region ?? undefined,
      userName: this.region ? `Qoder PAT (${this.region})` : 'Qoder PAT',
      userId: undefined,
      error: undefined,
    }
  }

  /**
   * 取当前 jobToken；内存里有未过期的就直接用，否则换一次。
   * @param {{ forceRefresh?: boolean }} [options]
   * @returns {Promise<string>}
   */
  async getAccessToken(options = {}) {
    const forceRefresh = options.forceRefresh === true
    if (!forceRefresh && this.token && Date.now() < this.expiresAt - REFRESH_SKEW_MS) return this.token
    if (this.pending) return this.pending
    this.pending = this.exchange().finally(() => {
      this.pending = null
    })
    return this.pending
  }

  /**
   * 依次在地域主机上换 jobToken；第一个 200 决定账号地域。
   * 全部失败时抛出带 code 的错误，消息里只带状态码，不带令牌。
   */
  async exchange() {
    const order = this.region ? [this.region] : REGION_PROBE_ORDER
    let failure = null
    for (const region of order) {
      const endpoints = QODER_REGIONS[region]
      const url = `${endpoints.openApiBaseUrl}${JOB_TOKEN_PATH}`
      let response
      try {
        response = await this.fetchImpl(url, {
          method: 'POST',
          headers: { 'content-type': 'application/json', accept: 'application/json' },
          body: JSON.stringify({ personal_token: this.personalToken }),
          signal: AbortSignal.timeout(this.timeoutMs),
        })
      } catch (error) {
        failure = { region, status: 0, message: `网络错误：${error?.message ?? error}` }
        continue
      }
      if (response.ok) {
        const body = await response.json()
        const token = typeof body?.token === 'string' ? body.token : ''
        if (!token) {
          failure = { region, status: response.status, message: '换取响应里没有 token' }
          continue
        }
        const expiresAt = parseExpiryMs(body.expires_at ?? body.expiresAt)
          ?? (Number.isFinite(Number(body.expires_in)) ? Date.now() + Number(body.expires_in) * 1000 : undefined)
        this.region = region
        this.token = token
        this.expiresAt = expiresAt ?? Date.now() + 24 * 60 * 60 * 1000
        this.lastStatus = null
        return token
      }
      // 地域不对时 international 回 401、cn 回 400；只记状态，跳到下一个地域。
      failure = { region, status: response.status, message: `HTTP ${response.status}` }
      try {
        await response.body?.cancel()
      } catch {
        // 忽略
      }
    }
    this.lastStatus = failure?.status
    throw Object.assign(
      new Error(`Qoder 个人访问令牌换取 jobToken 失败（${failure?.region ?? 'unknown'}：${failure?.message ?? '未知错误'}）`),
      { code: 'pat_exchange_failed', status: failure?.status },
    )
  }
}

/**
 * 账号 → 凭证管理器的注册表：同一个 PAT 只建一个实例，jobToken 与地域只在进程内缓存。
 */
export class AccountAuthRegistry {
  /** @param {{ fetchImpl?: typeof fetch, timeoutMs?: number, logger?: {warn?: Function} }} [options] */
  constructor(options = {}) {
    this.options = options
    this.byFingerprint = new Map()
  }

  /**
   * 取该账号的凭证管理器；不是 PAT（例如本地登录账号）时返回 null，调用方回退到全局凭证。
   * @param {{ key?: string, type?: string } | null | undefined} account
   * @returns {QoderPatAuth | null}
   */
  for(account) {
    const key = typeof account?.key === 'string' ? account.key.trim() : ''
    if (!isPersonalAccessToken(key)) return null
    const fingerprint = tokenFingerprint(key)
    let auth = this.byFingerprint.get(fingerprint)
    if (!auth) {
      auth = new QoderPatAuth({ personalToken: key, ...this.options })
      this.byFingerprint.set(fingerprint, auth)
    }
    return auth
  }
}
