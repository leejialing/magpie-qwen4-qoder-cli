import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { CATALOG_PATH, CHAT_CATALOG_PATH, contextWindowsFromChatCatalog, fetchChatContextWindows, fetchModelCatalog, modelsFromCatalog, reasoningEffortsFrom } from '../src/catalog.mjs'
import { _internal } from '../index.mjs'

const cacheTmpDir = mkdtempSync(path.join(os.tmpdir(), 'magpie-qwen4-cat-cache-'))
const prevCatalogCacheEnv = process.env.MAGPIE_QWEN_CATALOG_CACHE
process.env.MAGPIE_QWEN_CATALOG_CACHE = path.join(cacheTmpDir, 'catalog-cache.json')
test.after(() => {
  if (prevCatalogCacheEnv === undefined) delete process.env.MAGPIE_QWEN_CATALOG_CACHE
  else process.env.MAGPIE_QWEN_CATALOG_CACHE = prevCatalogCacheEnv
  rmSync(cacheTmpDir, { recursive: true, force: true })
})

const payload = {
  qcode: [
    {
      key: 'qmodel_latest',
      display_name: 'Qwen4-Max',
      format: 'openai',
      enable: true,
      status: 'idle',
      is_vl: true,
      is_reasoning: true,
      max_input_tokens: 1_000_000,
      price_factor: 0.4,
      thinking_config: {
        disabled: {},
        enabled: { efforts: { xhigh: {}, high: { is_default: true }, low: {} }, is_default: true },
      },
    },
    {
      key: 'qmodel_38max',
      display_name: 'Qwen3.8-Max',
      format: 'openai',
      enable: true,
      is_vl: true,
      is_reasoning: true,
      max_input_tokens: 180_000,
      thinking_config: {
        disabled: {},
        enabled: { efforts: { xhigh: {}, low: {}, medium: { is_default: true } } },
      },
    },
    {
      key: 'qfmodel',
      display_name: 'Qwen3.8-Flash',
      format: 'openai',
      enable: true,
      is_vl: true,
      is_reasoning: true,
      is_free: true,
      max_input_tokens: 180_000,
      thinking_config: {
        disabled: {},
        enabled: { efforts: { xhigh: {}, low: {}, medium: { is_default: true } } },
      },
    },
    { key: 'disabled-model', enable: false, format: 'openai' },
    { key: 'other-format', enable: true, format: 'anthropic' },
    { not_a_model: true },
  ],
}

test('目录映射保留真实上下文、视觉能力与思考档位', () => {
  const models = modelsFromCatalog(payload)
  assert.deepEqual(models.map((model) => model.id), ['qmodel_latest', 'qmodel_38max', 'qfmodel'])

  const latest = models[0]
  assert.equal(latest.name, 'Qwen4-Max')
  assert.equal(latest.contextWindow, 1_000_000)
  assert.equal(latest.maxTokens, 128_000)
  assert.deepEqual(latest.input, ['text', 'image'])
  assert.deepEqual(latest.reasoningEfforts, { off: 'none', low: 'low', high: 'high', xhigh: 'xhigh' })

  const max38 = models[1]
  assert.equal(max38.contextWindow, 180_000)
  assert.deepEqual(max38.reasoningEfforts, { off: 'none', low: 'low', medium: 'medium', xhigh: 'xhigh' })

  const flash = models[2]
  assert.equal(flash.contextWindow, 180_000)
  assert.equal(flash.isFree, true)
  assert.match(flash.description, /免费额度模型/)
})

test('目录缺 thinking_config 时给推理模型保守档位', () => {
  assert.deepEqual(reasoningEffortsFrom({ is_reasoning: true }), {
    off: 'none',
    low: 'low',
    medium: 'medium',
    high: 'high',
    xhigh: 'xhigh',
  })
  assert.deepEqual(reasoningEffortsFrom({ is_reasoning: false }), {})
  assert.deepEqual(reasoningEffortsFrom({ thinking_config: { enabled: { efforts: { low: {} } } } }), { low: 'low' })
})

test('modelsFromCatalog 对异常输入返回空数组', () => {
  assert.deepEqual(modelsFromCatalog(null), [])
  assert.deepEqual(modelsFromCatalog({ qcode: 'nope' }), [])
  assert.deepEqual(modelsFromCatalog({}), [])
})

test('fetchModelCatalog 带 Qoder 鉴权头并解析目录', async () => {
  const seen = []
  const models = await fetchModelCatalog({
    auth: { getAccessToken: async () => 'token-1' },
    gatewayBaseUrl: 'https://gateway.example.test/qsvr/',
    clientType: '13',
    clientVersion: '1.0.0-preview.2',
    fetchImpl: async (url, init) => {
      seen.push({ url, headers: init.headers })
      return new Response(JSON.stringify(payload), { status: 200, headers: { 'Content-Type': 'application/json' } })
    },
  })
  assert.equal(seen.length, 1)
  assert.equal(seen[0].url, `https://gateway.example.test/qsvr${CATALOG_PATH}`)
  assert.equal(seen[0].headers.Authorization, 'Bearer token-1')
  assert.equal(seen[0].headers['Cosy-ClientType'], '13')
  assert.equal(seen[0].headers['Cosy-Version'], '1.0.0-preview.2')
  assert.equal(models.length, 3)
})

test('fetchModelCatalog 在上游失败时抛错', async () => {
  await assert.rejects(() => fetchModelCatalog({
    auth: { getAccessToken: async () => 'token-1' },
    gatewayBaseUrl: 'https://gateway.example.test/qsvr',
    fetchImpl: async () => new Response('nope', { status: 503 }),
  }), /HTTP 503/)
})

test('fetchModelCatalog 错误体脱敏：token 片段不进错误消息/日志', async () => {
  await assert.rejects(() => fetchModelCatalog({
    auth: { getAccessToken: async () => 'token-1' },
    gatewayBaseUrl: 'https://gateway.example.test/qsvr',
    fetchImpl: async () => new Response('invalid token: dt-abcdef123456789', { status: 401 }),
  }), (error) => {
    assert.match(error.message, /HTTP 401/)
    assert.equal(error.message.includes('dt-abcdef123456789'), false)
    assert.match(error.message, /\[REDACTED\]/)
    return true
  })
})

test('目录保留键 __proto__ 被过滤，不能当模型 id', () => {
  const models = modelsFromCatalog({ qcode: [
    { key: '__proto__', enable: true, format: 'openai', display_name: 'evil' },
    { key: 'qfmodel', enable: true, format: 'openai', display_name: 'Flash', is_free: true },
  ] })
  assert.deepEqual(models.map((m) => m.id), ['qfmodel'])
})

test('chat 目录解析出 ACP 模型的可用上下文上限（取最大可选档）', () => {
  const windows = contextWindowsFromChatCatalog({
    chat: [
      { key: 'dfmodel', enable: true, format: 'openai', max_input_tokens: 180_000, context_config: { '1M': { token_count: 1_000_000 }, '200K': { token_count: 200_000, is_default: true }, '400K': { token_count: 400_000 } } },
      { key: 'auto', enable: true, format: 'openai', context_config: { '1M': { token_count: 1_000_000 } } },
      { key: 'max-only', enable: true, format: 'openai', max_input_tokens: 96_000 },
      { key: 'disabled-model', enable: false, format: 'openai', max_input_tokens: 1_000_000 },
      { key: 'other-format', enable: true, format: 'anthropic', max_input_tokens: 1_000_000 },
      { key: '__proto__', enable: true, format: 'openai', max_input_tokens: 1_000_000 },
      { key: 'no-window', enable: true, format: 'openai' },
      { key: 'bad-window', enable: true, format: 'openai', max_input_tokens: -1 },
    ],
  })
  assert.deepEqual([...windows], [
    ['dfmodel', 1_000_000],
    ['auto', 1_000_000],
    ['max-only', 96_000],
  ])
  assert.deepEqual([...contextWindowsFromChatCatalog(null)], [])
  assert.deepEqual([...contextWindowsFromChatCatalog({ chat: 'nope' })], [])
})

test('fetchChatContextWindows 打 chat 目录并返回窗口表', async () => {
  const seen = []
  const windows = await fetchChatContextWindows({
    auth: { getAccessToken: async () => 'token-1' },
    gatewayBaseUrl: 'https://gateway.example.test/qsvr/',
    fetchImpl: async (url, init) => {
      seen.push({ url, headers: init.headers })
      return new Response(JSON.stringify({ chat: [
        { key: 'dfmodel', enable: true, format: 'openai', max_input_tokens: 1_000_000 },
      ] }), { status: 200, headers: { 'Content-Type': 'application/json' } })
    },
  })
  assert.equal(seen.length, 1)
  assert.equal(seen[0].url, `https://gateway.example.test/qsvr${CHAT_CATALOG_PATH}`)
  assert.equal(seen[0].headers.Authorization, 'Bearer token-1')
  assert.equal(windows.get('dfmodel'), 1_000_000)
})

test('fetchChatContextWindows 在上游失败时抛错（调用方回退兜底）', async () => {
  await assert.rejects(() => fetchChatContextWindows({
    auth: { getAccessToken: async () => 'token-1' },
    gatewayBaseUrl: 'https://gateway.example.test/qsvr',
    fetchImpl: async () => new Response('nope', { status: 503 }),
  }), /HTTP 503/)
})

test('ACP 目录按账号缓存：cn 与 global 各拿自己的窗口，不互相污染', async () => {
  const { refreshAcpCatalog } = _internal
  const fetchImpl = async (_url, init) => {
    const token = String(init?.headers?.Authorization ?? '').replace(/^Bearer /, '')
    const maxInput = token === 'global' ? 1_000_000 : 180_000
    return new Response(JSON.stringify({ chat: [
      { key: 'dfmodel', enable: true, format: 'openai', max_input_tokens: maxInput },
    ] }), { status: 200, headers: { 'Content-Type': 'application/json' } })
  }
  const fetchAcpModelsImpl = async ({ contextWindows }) => [
    { id: 'dfmodel', contextWindow: contextWindows?.get('dfmodel') },
  ]
  const mkAuth = (region) => ({
    region,
    cacheKey: `test-acp-${region}`,
    getAccessToken: async () => region,
  })
  const common = { bin: '/bin/true', env: {}, fetchImpl, fetchAcpModelsImpl, logger: { warn() {} } }

  const cn = await refreshAcpCatalog(mkAuth('cn'), common)
  const global = await refreshAcpCatalog(mkAuth('global'), common)
  assert.equal(cn[0].contextWindow, 180_000)
  assert.equal(global[0].contextWindow, 1_000_000)

  // 第二次调用命中各自账号的缓存（不再打 chat 目录）。
  let hits = 0
  const countingFetch = async () => { hits += 1; return new Response('{}', { status: 500 }) }
  const again = await refreshAcpCatalog(mkAuth('cn'), { ...common, fetchImpl: countingFetch })
  assert.equal(hits, 0)
  assert.equal(again[0].contextWindow, 180_000)
})

test('refreshCatalog(null)：冷启动先换令牌/读 account 纠正地域，直接打 global 网关不先发 cn 请求', async () => {
  const seenUrls = []
  const coldAuth = {
    _region: 'cn',
    get region() {
      return this._region
    },
    get account() {
      this._region = 'global'
      return { region: 'global' }
    },
    async getAccessToken() {
      void this.account
      return 'tok-global-cold'
    },
  }
  const models = await _internal.refreshCatalog(null, {
    force: true,
    auth: coldAuth,
    fetchImpl: async (url) => {
      seenUrls.push(String(url))
      return new Response(JSON.stringify(payload), { status: 200, headers: { 'Content-Type': 'application/json' } })
    },
  })
  assert.equal(seenUrls.length, 1, '不应先发一次 cn 请求')
  assert.equal(seenUrls[0], `https://api2.qoder.sh/qsvr${CATALOG_PATH}`)
  assert.equal(models?.length, 3)
})

test('refreshCatalog(null)：auth 仅在 getAccessToken 后才确定地域时也打到正确网关', async () => {
  const seenUrls = []
  const asyncRegionAuth = {
    region: 'cn',
    account: { region: 'cn' },
    async getAccessToken() {
      this.region = 'global'
      this.account = { region: 'global' }
      return 'tok-async-global'
    },
  }
  const models = await _internal.refreshCatalog(null, {
    force: true,
    auth: asyncRegionAuth,
    fetchImpl: async (url) => {
      seenUrls.push(String(url))
      return new Response(JSON.stringify(payload), { status: 200, headers: { 'Content-Type': 'application/json' } })
    },
  })
  assert.equal(seenUrls.length, 1)
  assert.equal(seenUrls[0], `https://api2.qoder.sh/qsvr${CATALOG_PATH}`)
  assert.equal(models?.length, 3)
})

test('fetchModelCatalog：401 强制刷新 token 后重试一次', async () => {
  const refreshArgs = []
  const authHeaders = []
  const auth = {
    async getAccessToken(args) {
      refreshArgs.push(args)
      return authHeaders.length === 0 ? 'token-old' : 'token-new'
    },
  }
  const models = await fetchModelCatalog({
    auth,
    gatewayBaseUrl: 'https://gateway.example.test/qsvr',
    fetchImpl: async (url, init) => {
      authHeaders.push(init.headers.Authorization)
      return authHeaders.length === 1
        ? new Response('', { status: 401 })
        : new Response(JSON.stringify(payload), { status: 200, headers: { 'Content-Type': 'application/json' } })
    },
  })
  assert.deepEqual(refreshArgs, [undefined, { forceRefresh: true }])
  assert.deepEqual(authHeaders, ['Bearer token-old', 'Bearer token-new'])
  assert.equal(models.length, 3)
})
