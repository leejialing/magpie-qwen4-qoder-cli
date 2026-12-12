import test from 'node:test'
import assert from 'node:assert/strict'
import { fetchQuotaUsage, formatAmount, quotaWindows, regionHeaders, toEpochMs } from '../src/usage.mjs'

const NOW = 1_700_000_000_000

/** 线上真实响应（global 区，2026-12 抓取）的字段形状。 */
function payload(overrides = {}) {
  return {
    userId: 'u-1',
    userType: 'personal_professional_trial',
    usageType: 'credits',
    totalUsagePercentage: 0.01,
    isQuotaExceeded: false,
    expiresAt: NOW + 30 * 24 * 3600 * 1000,
    upgradeUrl: 'https://qoder.com/pricing?client=qoder',
    userQuota: { total: 300, used: 2, remaining: 298, percentage: 0.01, unit: 'credits' },
    addOnQuota: { total: 100, used: 0, remaining: 100, percentage: 0, unit: 'credits' },
    isPlanQuotaProrated: false,
    ...overrides,
  }
}

test('formatAmount 去掉浮点尾巴', () => {
  assert.equal(formatAmount(300), '300')
  assert.equal(formatAmount(300.0), '300')
  assert.equal(formatAmount(5.25), '5.25')
  assert.equal(formatAmount(0), '0')
  assert.equal(formatAmount(NaN), '')
  assert.equal(formatAmount('300'), '')
})

test('toEpochMs 区分秒 / 毫秒 / ISO', () => {
  assert.equal(toEpochMs(NOW), NOW)
  assert.equal(toEpochMs(Math.floor(NOW / 1000)), NOW)
  assert.equal(toEpochMs('2023-11-14T22:13:20.000Z'), NOW)
  assert.equal(toEpochMs(undefined), undefined)
  assert.equal(toEpochMs(0), undefined)
  assert.equal(toEpochMs('not a date'), undefined)
})

test('quotaWindows：两个 credits 池合成 Total credits，各池 aside', () => {
  const out = quotaWindows(payload())
  assert.equal(out.plan, 'personal_professional_trial')
  assert.equal(out.until, new Date(NOW + 30 * 24 * 3600 * 1000).toISOString())
  assert.equal(out.windows.length, 3)
  const [total, user, addOn] = out.windows
  assert.equal(total.name, 'Total credits')
  assert.equal(total.amount, 2)
  assert.equal(total.limit, 400)
  assert.equal(total.display, '2 / 400 credits')
  assert.equal(total.resetsAt, out.until)
  assert.equal(user.aside, true)
  assert.equal(addOn.aside, true)
  assert.equal(user.display, '2 / 300 credits')
  assert.equal(user.resetsAt, out.until, '套餐池随套餐周期重置')
  assert.equal(addOn.resetsAt, undefined, '加量包不重置')
})

test('quotaWindows：只有一个池时不再造 Total', () => {
  const out = quotaWindows(payload({ addOnQuota: undefined }))
  assert.equal(out.windows.length, 1)
  assert.equal(out.windows[0].name, 'Credits')
  assert.equal(out.windows[0].aside, undefined)
})

test('regionHeaders 只在 global 账号带 X-Qoder-Region', () => {
  assert.deepEqual(regionHeaders('global'), { 'X-Qoder-Region': '2' })
  assert.deepEqual(regionHeaders('cn'), {})
  assert.deepEqual(regionHeaders(undefined), {}, '缺省 region 归一成 cn')
})

test('quotaWindows：snake_case 与 cap 字段同样认', () => {
  const out = quotaWindows({
    user_type: 'personal_standard',
    expires_at: Math.floor(NOW / 1000),
    user_quota: { total: 50, used: 10, unit: 'credits' },
  })
  assert.equal(out.plan, 'Free', '免费版显示成 Free，不暴露内部 id')
  assert.equal(out.until, new Date(NOW).toISOString())
  assert.equal(out.windows[0].amount, 10)
  assert.equal(out.windows[0].limit, 50)
})

test('quotaWindows：remaining 无 used 时反推已用', () => {
  const out = quotaWindows({ userQuota: { total: 100, remaining: 25, unit: 'credits' } })
  assert.equal(out.windows[0].amount, 75)
})

test('quotaWindows：used 超出 total 时夹到区间内', () => {
  const out = quotaWindows({ userQuota: { total: 10, used: 99, unit: 'credits' } })
  assert.equal(out.windows[0].amount, 10)
  assert.equal(out.windows[0].used, 100)
})

test('quotaWindows：全是 0 额度的池报 0 credits left', () => {
  const out = quotaWindows({ userQuota: { total: 0, used: 0, unit: 'credits' } })
  assert.equal(out.windows.length, 1)
  assert.equal(out.windows[0].display, '0 credits left')
  assert.equal(out.windows[0].used, 100)
})

test('quotaWindows：没有池也没有窗口，不编数字', () => {
  assert.deepEqual(quotaWindows({ userType: 'personal_standard' }).windows, [])
})

test('quotaWindows：非法响应抛错', () => {
  assert.throws(() => quotaWindows(null))
  assert.throws(() => quotaWindows([]))
})

test('fetchQuotaUsage：先读凭证再定地域，冷启动不打到 cn 网关', async () => {
  const calls = []
  // 复刻 QoderAuth 的冷启动行为：未读凭证前 region 是缺省 cn，
  // 读 account 时才纠正成账号实际地域 global。
  const auth = {
    _region: 'cn',
    get region() {
      return this._region
    },
    get account() {
      this._region = 'global'
      return { region: 'global' }
    },
    async getAccessToken() {
      return 'tok-1'
    },
  }
  const out = await fetchQuotaUsage({
    auth,
    fetchImpl: async (url, init) => {
      calls.push({ url, init })
      return new Response(JSON.stringify(payload()), { status: 200, headers: { 'Content-Type': 'application/json' } })
    },
  })
  assert.equal(calls.length, 1)
  assert.equal(calls[0].url, 'https://openapi.qoder.sh/api/v2/quota/usage')
  assert.equal(calls[0].init.headers.Authorization, 'Bearer tok-1')
  assert.equal(calls[0].init.headers['X-Qoder-Region'], '2')
  assert.equal(out.windows[0].name, 'Total credits')
})

test('fetchQuotaUsage：cn 账号不带 region 头，走 cn 端点', async () => {
  const calls = []
  await fetchQuotaUsage({
    auth: { region: 'cn', account: { region: 'cn' }, getAccessToken: async () => 'tok' },
    fetchImpl: async (url, init) => {
      calls.push({ url, init })
      return new Response(JSON.stringify(payload()), { status: 200 })
    },
  })
  assert.equal(calls[0].url, 'https://openapi.qoder.com.cn/api/v2/quota/usage')
  assert.equal(calls[0].init.headers['X-Qoder-Region'], undefined)
})

test('fetchQuotaUsage：401 抛 invalid_grant，其他状态码抛普通错误', async () => {
  const auth = { region: 'global', account: { region: 'global' }, getAccessToken: async () => 'tok' }
  await assert.rejects(
    fetchQuotaUsage({ auth, fetchImpl: async () => new Response('', { status: 401 }) }),
    (error) => error.code === 'invalid_grant',
  )
  await assert.rejects(
    fetchQuotaUsage({ auth, fetchImpl: async () => new Response('', { status: 500 }) }),
    /HTTP 500/,
  )
})

test('fetchQuotaUsage：非法 JSON 抛错', async () => {
  await assert.rejects(
    fetchQuotaUsage({
      auth: { region: 'global', account: { region: 'global' }, getAccessToken: async () => 'tok' },
      fetchImpl: async () => new Response('<html>', { status: 200 }),
    }),
    /非法 JSON/,
  )
})

test('quotaWindows：企业账号 orgResourcePackage(cap) + dedicatedResourcePackages 汇总 Total credits，resetsAt 用包自身 expiresAt', () => {
  const pkgExpires = 1_797_523_139_000
  const planExpires = 1_797_782_400_000
  const out = quotaWindows({
    userType: 'enterprise',
    expiresAt: planExpires,
    orgResourcePackage: { used: 1, remaining: 2999, cap: 3000, unit: 'credits', available: true },
    dedicatedResourcePackages: [
      {
        id: '01a25465-test',
        name: 'act-20261201-362',
        total: 1000,
        used: 0,
        remaining: 1000,
        unit: 'credits',
        expiresAt: pkgExpires,
        available: true,
        status: 'QUOTA_DETAIL_STATUS_ACTIVE',
        displayLabels: [
          {
            dimension: 'title',
            value: 'qbot model series',
            valueI18n: { 'zh-CN': 'Qoder Bot 专属积分', 'en-US': 'Qoder Bot Dedicated Credits' },
          },
        ],
      },
    ],
  })

  assert.equal(out.plan, 'enterprise')
  assert.equal(out.until, new Date(planExpires).toISOString())
  assert.equal(out.windows.length, 3)
  const [total, shared, dedicated] = out.windows
  assert.equal(total.name, 'Total credits')
  assert.equal(total.amount, 1)
  assert.equal(total.limit, 4000)
  assert.equal(total.display, '1 / 4000 credits')
  assert.equal(shared.name, 'Shared credits')
  assert.equal(shared.display, '1 / 3000 credits')
  assert.equal(shared.aside, true)
  assert.equal(dedicated.name, 'Qoder Bot 专属积分')
  assert.equal(dedicated.amount, 0)
  assert.equal(dedicated.limit, 1000)
  assert.equal(dedicated.display, '0 / 1000 credits')
  assert.equal(dedicated.aside, true)
  assert.equal(dedicated.resetsAt, new Date(pkgExpires).toISOString(), '专属包 resetsAt 用包自己的 expiresAt，不用外层套餐 expiresAt')
})

test('quotaWindows：dedicatedResourcePackages 跳过 available:false 与非 ACTIVE 状态，缺失 status 按可用处理', () => {
  const out = quotaWindows({
    userType: 'enterprise',
    dedicated_resource_packages: [
      { name: 'disabled-pkg', total: 500, used: 0, available: false, status: 'QUOTA_DETAIL_STATUS_ACTIVE' },
      { name: 'expired-pkg', total: 500, used: 0, available: true, status: 'QUOTA_DETAIL_STATUS_EXPIRED' },
      {
        name: 'en-fallback',
        cap: 200,
        remaining: 150,
        display_labels: [{ dimension: 'title', value_i18n: { 'en-US': 'English Title' } }],
      },
      { name: 'name-fallback', total: 100, used: 10 },
      { total: 50, used: 5 },
    ],
  })

  // 3 个有效包 + 1 个 Total credits
  assert.equal(out.windows.length, 4)
  assert.equal(out.windows[0].name, 'Total credits')
  assert.equal(out.windows[0].amount, 65)
  assert.equal(out.windows[0].limit, 350)
  assert.equal(out.windows[1].name, 'English Title')
  assert.equal(out.windows[1].display, '50 / 200 credits')
  assert.equal(out.windows[2].name, 'name-fallback')
  assert.equal(out.windows[3].name, 'Credits')
})

test('fetchQuotaUsage：PAT 冷启动先 getAccessToken 探测地域，再决定 openapi 主机与头', async () => {
  const calls = []
  const patLikeAuth = {
    region: null,
    get account() {
      return { region: this.region ?? undefined }
    },
    async getAccessToken() {
      this.region = 'global'
      return 'job-tok-global'
    },
  }
  const out = await fetchQuotaUsage({
    auth: patLikeAuth,
    fetchImpl: async (url, init) => {
      calls.push({ url, init })
      return new Response(JSON.stringify(payload()), { status: 200 })
    },
  })
  assert.equal(calls.length, 1)
  assert.equal(calls[0].url, 'https://openapi.qoder.sh/api/v2/quota/usage')
  assert.equal(calls[0].init.headers['X-Qoder-Region'], '2')
  assert.equal(calls[0].init.headers.Authorization, 'Bearer job-tok-global')
  assert.equal(out.plan, 'personal_professional_trial')
})

test('fetchQuotaUsage：401 强制刷新 token 后重试一次', async () => {
  const refreshArgs = []
  const authHeaders = []
  const auth = {
    region: 'global',
    account: { region: 'global' },
    async getAccessToken(args) {
      refreshArgs.push(args)
      return authHeaders.length === 0 ? 'tok-old' : 'tok-new'
    },
  }
  const out = await fetchQuotaUsage({
    auth,
    fetchImpl: async (url, init) => {
      authHeaders.push(init.headers.Authorization)
      return authHeaders.length === 1
        ? new Response('', { status: 401 })
        : new Response(JSON.stringify(payload()), { status: 200 })
    },
  })
  assert.deepEqual(refreshArgs, [undefined, { forceRefresh: true }])
  assert.deepEqual(authHeaders, ['Bearer tok-old', 'Bearer tok-new'])
  assert.equal(out.plan, 'personal_professional_trial')
})

test('fetchQuotaUsage：持续 401 只重试一次，403 不刷新 token', async () => {
  let fetches = 0
  let refreshes = 0
  const auth = {
    region: 'global',
    account: { region: 'global' },
    async getAccessToken(args) {
      if (args?.forceRefresh) refreshes += 1
      return 'tok'
    },
  }
  await assert.rejects(
    fetchQuotaUsage({ auth, fetchImpl: async () => { fetches += 1; return new Response('', { status: 401 }) } }),
    (error) => error.code === 'invalid_grant',
  )
  assert.equal(fetches, 2)
  assert.equal(refreshes, 1)
  await assert.rejects(
    fetchQuotaUsage({ auth, fetchImpl: async () => { fetches += 1; return new Response('', { status: 403 }) } }),
    (error) => error.code === 'invalid_grant',
  )
  assert.equal(fetches, 3, '403 不重试')
  assert.equal(refreshes, 1)
})
