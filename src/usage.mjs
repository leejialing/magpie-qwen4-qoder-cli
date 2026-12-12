/**
 * Qoder 额度查询（Magpie 账号页 / quota 卡片用）。
 *
 *   GET {openApiBaseUrl}/api/v2/quota/usage   Bearer <access token>
 *
 * 与 Qwen Code / Qoder 客户端同一个接口：返回 userQuota / addOnQuota /
 * orgResourcePackage 三个 credits 池。国际区（global）需要 `X-Qoder-Region: 2`，
 * 否则网关回 404 Region Not Found。
 *
 * 只读：不刷新凭证（刷新由 QoderAuth 负责），失败时不回传原始响应体。
 */
import { QoderAuthError, normalizeRegion, regionEndpoints } from './qoder-auth.mjs'

/** 额度接口路径。 */
export const QUOTA_PATH = '/api/v2/quota/usage'

/** 默认超时：额度是展示用的，不值得长时间等待。 */
const DEFAULT_TIMEOUT_MS = 8_000

/** 池名 → 展示名。顺序即展示顺序。 */
const POOLS = [
  ['userQuota', 'user_quota', 'Credits'],
  ['addOnQuota', 'add_on_quota', 'Add-on credits'],
  ['orgResourcePackage', 'org_resource_package', 'Shared credits'],
]

/**
 * 国际区请求头。global 账号的请求一律带 `X-Qoder-Region: 2`：
 * 不打这个头，网关（api.qoder.sh / openapi.qoder.sh）会回 404 Region Not Found；
 * cn 账号带反而会被拒，所以只按 region 判断，不看域名。
 * @param {string} region
 * @returns {Record<string, string>}
 */
export function regionHeaders(region) {
  return normalizeRegion(region) === 'global' ? { 'X-Qoder-Region': '2' } : {}
}

/** 数字格式化：去掉浮点尾巴（300.0 → 300），保留小数。 */
export function formatAmount(value) {
  if (typeof value !== 'number' || !Number.isFinite(value)) return ''
  return String(Number(value.toFixed(4)))
}

/** 秒 / 毫秒 / ISO 字符串 → 毫秒时间戳；无效返回 undefined。 */
export function toEpochMs(value) {
  if (typeof value === 'string' && value.trim() !== '' && !/^\d+(\.\d+)?$/.test(value.trim())) {
    const parsed = Date.parse(value)
    return Number.isFinite(parsed) ? parsed : undefined
  }
  const number = typeof value === 'number' ? value : Number(value)
  if (!Number.isFinite(number) || number <= 0) return undefined
  return Math.trunc(number < 1e12 ? number * 1000 : number)
}

/** 校验并解析单个池的额度数值（兼容 total / cap 与 used / remaining）。 */
function parsePoolAmounts(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined
  const total = value.total ?? value.cap
  const used = value.used ?? (typeof value.remaining === 'number' && typeof total === 'number' ? total - value.remaining : undefined)
  if (typeof total !== 'number' || typeof used !== 'number') return undefined
  if (!Number.isFinite(total) || !Number.isFinite(used) || total <= 0) return undefined
  return {
    total,
    used: Math.min(Math.max(used, 0), total),
    unit: typeof value.unit === 'string' && value.unit ? value.unit : 'credits',
  }
}

/** 取对象里的池（兼容 camelCase / snake_case）。 */
function pickPool(source, camel, snake) {
  const value = source[camel] !== undefined ? source[camel] : source[snake]
  return parsePoolAmounts(value)
}

/** 专属积分包的展示名：displayLabels[dimension=title] zh-CN → en-US → name → Credits。 */
function dedicatedPackageName(pkg) {
  const labels = pkg.displayLabels ?? pkg.display_labels
  if (Array.isArray(labels)) {
    const title = labels.find((item) => item && typeof item === 'object' && item.dimension === 'title')
    const i18n = title?.valueI18n ?? title?.value_i18n
    if (i18n && typeof i18n === 'object') {
      const zh = typeof i18n['zh-CN'] === 'string' ? i18n['zh-CN'].trim() : ''
      if (zh) return zh
      const en = typeof i18n['en-US'] === 'string' ? i18n['en-US'].trim() : ''
      if (en) return en
    }
  }
  const name = typeof pkg.name === 'string' ? pkg.name.trim() : ''
  return name || 'Credits'
}

/** 专属积分包是否可用：available === false 或 status 非 ACTIVE（status 缺失视为可用）跳过。 */
function isDedicatedPackageActive(pkg) {
  if (!pkg || typeof pkg !== 'object' || Array.isArray(pkg)) return false
  if (pkg.available === false) return false
  if (typeof pkg.status === 'string' && pkg.status !== '' && pkg.status !== 'QUOTA_DETAIL_STATUS_ACTIVE') return false
  return true
}

/**
 * 额度响应 → Magpie 的 usage() 结果。
 *
 * 多个池同单位时给出「Total credits」并让各池 aside：路由只认总额，
 * 单独一个池见底不代表账号不可用。
 * @param {Record<string, any>} payload
 * @returns {{ plan?: string, until?: string, windows: Array<Record<string, any>> }}
 */
export function quotaWindows(payload) {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
    throw new Error('额度响应格式未知')
  }
  const out = { windows: [] }
  const userType = payload.userType ?? payload.user_type
  // 与社区 qoder-auth 插件一致：免费版在 Magpie 里显示成 Free 而不是内部 id。
  if (typeof userType === 'string' && userType) out.plan = userType === 'personal_standard' ? 'Free' : userType

  const expiresAt = toEpochMs(payload.expiresAt ?? payload.expires_at)
  if (expiresAt !== undefined) out.until = new Date(expiresAt).toISOString()

  const pools = []
  for (const [camel, snake, name] of POOLS) {
    const pool = pickPool(payload, camel, snake)
    if (!pool) continue
    const window = {
      name,
      used: (100 * pool.used) / pool.total,
      display: `${formatAmount(pool.used)} / ${formatAmount(pool.total)} ${pool.unit}`,
      amount: pool.used,
      limit: pool.total,
      unit: pool.unit,
    }
    // 套餐自带的 credits 随套餐周期重置；加量包不会。
    if (camel === 'userQuota' && expiresAt !== undefined) window.resetsAt = new Date(expiresAt).toISOString()
    out.windows.push(window)
    pools.push({ window, ...pool })
  }

  const dedicated = payload.dedicatedResourcePackages ?? payload.dedicated_resource_packages
  if (Array.isArray(dedicated)) {
    for (const pkg of dedicated) {
      if (!isDedicatedPackageActive(pkg)) continue
      const pool = parsePoolAmounts(pkg)
      if (!pool) continue
      const window = {
        name: dedicatedPackageName(pkg),
        used: (100 * pool.used) / pool.total,
        display: `${formatAmount(pool.used)} / ${formatAmount(pool.total)} ${pool.unit}`,
        amount: pool.used,
        limit: pool.total,
        unit: pool.unit,
      }
      // 专属包的到期时间用包自己的 expiresAt，不套用外层套餐周期。
      const pkgExpiresAt = toEpochMs(pkg.expiresAt ?? pkg.expires_at)
      if (pkgExpiresAt !== undefined) window.resetsAt = new Date(pkgExpiresAt).toISOString()
      out.windows.push(window)
      pools.push({ window, ...pool })
    }
  }

  if (pools.length > 1 && pools.every((pool) => pool.unit === pools[0].unit)) {
    const used = pools.reduce((sum, pool) => sum + pool.used, 0)
    const total = pools.reduce((sum, pool) => sum + pool.total, 0)
    for (const pool of pools) pool.window.aside = true
    const sum = {
      name: 'Total credits',
      used: (100 * used) / total,
      display: `${formatAmount(used)} / ${formatAmount(total)} ${pools[0].unit}`,
      amount: used,
      limit: total,
      unit: pools[0].unit,
    }
    if (out.until && pools.some((pool) => pool.window.resetsAt)) sum.resetsAt = out.until
    out.windows.unshift(sum)
  }

  // 账号有池但全是 0 额度：Qoder 客户端也按「没额度了」显示。
  if (out.windows.length === 0) {
    const hasZeroPool = POOLS.some(([camel, snake]) => {
      const value = payload[camel] ?? payload[snake]
      return value && typeof value === 'object' && !Array.isArray(value) && (value.total ?? value.cap) === 0
    })
    if (hasZeroPool) out.windows.push({ name: 'Credits', used: 100, display: '0 credits left' })
  }

  return out
}

/**
 * 读一次额度。用 QoderAuth 现有的 access token（必要时由它刷新）。
 * @param {{
 *   auth: { getAccessToken: Function, account?: any, region?: string },
 *   region?: string,
 *   openApiBaseUrl?: string,
 *   fetchImpl?: typeof fetch,
 *   timeoutMs?: number,
 * }} options
 * @returns {Promise<Record<string, any>>} quotaWindows() 的结果
 */
export async function fetchQuotaUsage(options) {
  const { auth, fetchImpl = fetch, timeoutMs = DEFAULT_TIMEOUT_MS } = options ?? {}
  if (!auth || typeof auth.getAccessToken !== 'function') throw new Error('缺少 Qoder 凭证管理器')
  // 先换/读令牌再定地域：PAT 账号换取 jobToken 后才知道地域，
  // QoderAuth 读 account 时也会把缺省值纠正成账号实际地域。刷新后地域可能变化，每次重算。
  const request = async (forceRefresh) => {
    const token = await auth.getAccessToken(forceRefresh ? { forceRefresh: true } : undefined)
    const account = auth.account
    const region = normalizeRegion(options?.region ?? auth.region ?? account?.region)
    const base = String(
      options?.openApiBaseUrl ?? regionEndpoints(region).openApiBaseUrl,
    ).replace(/\/+$/, '')
    return fetchImpl(`${base}${QUOTA_PATH}`, {
      method: 'GET',
      headers: {
        ...regionHeaders(region),
        Authorization: `Bearer ${token}`,
        Accept: 'application/json',
        'Cosy-ClientType': '13',
      },
      signal: AbortSignal.timeout(Math.max(1_000, Number(timeoutMs) || DEFAULT_TIMEOUT_MS)),
    })
  }
  let response = await request(false)
  // 缓存里的 jobToken 可能被上游中途作废（TOKEN_EXPIRE）：与推理路径一致，401 强制刷新后重试一次。
  if (response.status === 401) {
    try {
      await response.body?.cancel()
    } catch {
      // 忽略
    }
    response = await request(true)
  }
  if (response.status === 401 || response.status === 403) {
    throw new QoderAuthError('invalid_grant', `Qoder 拒绝了额度查询（HTTP ${response.status}）。`, {
      status: response.status,
    })
  }
  if (!response.ok) {
    throw new Error(`Qoder 额度查询失败：HTTP ${response.status}`)
  }
  let payload
  try {
    payload = await response.json()
  } catch {
    throw new Error('Qoder 额度接口返回了非法 JSON')
  }
  return quotaWindows(payload)
}
