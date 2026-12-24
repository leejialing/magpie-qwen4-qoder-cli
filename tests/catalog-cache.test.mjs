import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { tokenFingerprint } from '../src/accounts.mjs'
import {
  DEFAULT_ACCOUNT_KEY,
  loadCatalogModels,
  readCatalogCacheStore,
  saveCatalogModels,
} from '../src/catalog-cache.mjs'
import { BUILTIN_MODELS, PROVIDER, staticMagpieModels } from '../src/models.mjs'
import { QwenCodeDirectPlugin, _internal } from '../index.mjs'

const ACP_FULL_MODELS = [
  {
    id: 'qmodel_latest',
    name: 'Qwen4-Max',
    contextWindow: 1_000_000,
    maxTokens: 128_000,
    input: ['text', 'image'],
    reasoningEfforts: { off: 'none', low: 'low', high: 'high', xhigh: 'xhigh' },
  },
  {
    id: 'dfmodel',
    name: 'DeepSeek-V3.2',
    contextWindow: 260_000,
    maxTokens: 128_000,
    input: ['text'],
    reasoningEfforts: {},
    via: 'acp',
  },
  {
    id: 'dmodel',
    name: 'DeepSeek-R1',
    contextWindow: 450_000,
    maxTokens: 128_000,
    input: ['text'],
    reasoningEfforts: {},
    via: 'acp',
  },
  {
    id: 'kmodel_latest',
    name: 'Kimi-K2.5',
    contextWindow: 256_000,
    maxTokens: 128_000,
    input: ['text', 'image'],
    reasoningEfforts: {},
    via: 'acp',
  },
  {
    id: 'gmodel_latest',
    name: 'GLM-5',
    contextWindow: 200_000,
    maxTokens: 128_000,
    input: ['text'],
    reasoningEfforts: {},
    via: 'acp',
  },
  {
    id: 'mmodel_latest',
    name: 'MiniMax-M2.5',
    contextWindow: 200_000,
    maxTokens: 128_000,
    input: ['text'],
    reasoningEfforts: {},
    via: 'acp',
  },
]

const HTTP_CUSTOM_MODELS = [
  {
    id: 'qmodel_latest',
    name: 'Qwen4-Max',
    contextWindow: 1_000_000,
    maxTokens: 128_000,
    input: ['text', 'image'],
    reasoningEfforts: { off: 'none', low: 'low', high: 'high', xhigh: 'xhigh' },
  },
  {
    id: 'qmodel_next',
    name: 'Qwen4-Next',
    contextWindow: 512_000,
    maxTokens: 128_000,
    input: ['text', 'image'],
    reasoningEfforts: { off: 'none', medium: 'medium', high: 'high' },
  },
]

function makeTempCache() {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'magpie-qwen4-catalog-cache-'))
  return {
    dir,
    cachePath: path.join(dir, 'catalog-cache.json'),
    cleanup() {
      rmSync(dir, { recursive: true, force: true })
    },
  }
}

test('冷启动有持久化 ACP 目录且刷新失败或永不返回时，返回完整持久化目录而不退回静态表', async () => {
  const tmp = makeTempCache()
  try {
    const pat = 'pt-cold-start-pat-0001'
    const patKey = tokenFingerprint(pat)
    saveCatalogModels('acp', patKey, ACP_FULL_MODELS, { cachePath: tmp.cachePath })
    saveCatalogModels('acp', DEFAULT_ACCOUNT_KEY, ACP_FULL_MODELS, { cachePath: tmp.cachePath })
    _internal.resetCatalogMemory()

    // 1. 永不返回的刷新：provider.models() 必须立即返回持久化完整目录，且触发后台刷新。
    let bgAcpCalls = 0
    const modelsHang = _internal.createProviderModels({
      acpEnabled: () => true,
      cachePath: tmp.cachePath,
      refreshAcp: () => {
        bgAcpCalls += 1
        return new Promise(() => {})
      },
      refreshHttp: async () => {
        throw new Error('should not fall through to HTTP')
      },
    })
    const patResult = await modelsHang({}, { auth: { type: 'api', key: pat } })
    assert.equal(bgAcpCalls, 1)
    for (const id of ['qmodel_latest', 'dfmodel', 'dmodel', 'kmodel_latest', 'gmodel_latest', 'mmodel_latest', 'qwen4-max']) {
      assert.ok(patResult[id], `missing persisted ACP model ${id}`)
    }
    assert.equal(patResult.dmodel.limit.context, 450_000)

    // 默认非 PAT 账号路径（local）同样命中 default 持久化目录。
    const defaultResult = await modelsHang({}, { auth: { type: 'api', key: 'local' } })
    assert.ok(defaultResult.dfmodel)
    assert.ok(defaultResult.mmodel_latest)
    assert.equal(bgAcpCalls, 2)

    // 2. 直接调 refreshAcpCatalog 且拉取失败时，也回退到持久化目录而非 null。
    _internal.resetCatalogMemory()
    const failedAcp = await _internal.refreshAcpCatalog(
      { cacheKey: patKey, region: 'cn', getAccessToken: async () => 'tok' },
      {
        cachePath: tmp.cachePath,
        bin: '/bin/true',
        env: {},
        fetchImpl: async () => { throw new Error('chat down') },
        fetchAcpModelsImpl: async () => { throw new Error('acp spawn failed') },
        logger: { warn() {} },
      },
    )
    assert.equal(failedAcp?.length, ACP_FULL_MODELS.length)
    assert.ok(failedAcp.some((m) => m.id === 'dfmodel'))
    assert.ok(failedAcp.some((m) => m.id === 'mmodel_latest'))
  } finally {
    _internal.resetCatalogMemory()
    tmp.cleanup()
  }
})

test('ACP 关闭时冷启动命中持久化 HTTP 目录（即使刷新挂起或失败）', async () => {
  const tmp = makeTempCache()
  try {
    const pat = 'pt-http-cold-0002'
    saveCatalogModels('http', tokenFingerprint(pat), HTTP_CUSTOM_MODELS, { cachePath: tmp.cachePath })
    _internal.resetCatalogMemory()

    let bgHttpCalls = 0
    const modelsFn = _internal.createProviderModels({
      acpEnabled: () => false,
      cachePath: tmp.cachePath,
      refreshHttp: () => {
        bgHttpCalls += 1
        return new Promise(() => {})
      },
    })
    const result = await modelsFn({}, { auth: { type: 'api', key: pat } })
    assert.equal(bgHttpCalls, 1)
    assert.ok(result.qmodel_next)
    assert.equal(result.qmodel_next.limit.context, 512_000)
    assert.ok(result['qwen4-max'])

    // 直接调 refreshCatalog 且上游报错时，同样回退到持久化 HTTP 目录。
    _internal.resetCatalogMemory()
    const fallbackHttp = await _internal.refreshCatalog(
      { cacheKey: tokenFingerprint(pat), region: 'cn', getAccessToken: async () => 'tok' },
      {
        cachePath: tmp.cachePath,
        fetchImpl: async () => new Response('down', { status: 503 }),
        logger: { warn() {} },
      },
    )
    assert.equal(fallbackHttp?.length, 2)
    assert.equal(fallbackHttp[1].id, 'qmodel_next')
  } finally {
    _internal.resetCatalogMemory()
    tmp.cleanup()
  }
})

test('无磁盘缓存且刷新失败时，退回内置静态模型表（staticMagpieModels）', async () => {
  const tmp = makeTempCache()
  try {
    _internal.resetCatalogMemory()
    const modelsFn = _internal.createProviderModels({
      acpEnabled: () => true,
      cachePath: tmp.cachePath,
      refreshAcp: async () => null,
      refreshHttp: async () => null,
    })
    const result = await modelsFn({}, { auth: { type: 'api', key: 'pt-never-fetched-0003' } })
    const expectedIds = Object.keys(staticMagpieModels()).sort()
    assert.deepEqual(Object.keys(result).sort(), expectedIds)
    assert.equal(result.dfmodel, undefined)

    // refreshCatalog / refreshAcpCatalog 无缓存且失败时返回 null。
    const httpNull = await _internal.refreshCatalog(null, {
      cachePath: tmp.cachePath,
      auth: { region: 'cn', getAccessToken: async () => 'tok' },
      fetchImpl: async () => new Response('err', { status: 500 }),
      logger: { warn() {} },
    })
    assert.equal(httpNull, null)
    const acpNull = await _internal.refreshAcpCatalog(null, {
      cachePath: tmp.cachePath,
      bin: '/bin/true',
      env: {},
      fetchImpl: async () => { throw new Error('down') },
      fetchAcpModelsImpl: async () => { throw new Error('acp down') },
      logger: { warn() {} },
    })
    assert.equal(acpNull, null)
  } finally {
    _internal.resetCatalogMemory()
    tmp.cleanup()
  }
})

test('成功刷新会写入并覆盖持久化缓存，按账号隔离且不落盘任何令牌', async () => {
  const tmp = makeTempCache()
  try {
    _internal.resetCatalogMemory()
    const patA = 'pt-secret-account-alpha-9999'
    const patB = 'pt-secret-account-beta-8888'
    const keyA = tokenFingerprint(patA)
    const keyB = tokenFingerprint(patB)
    const authA = { cacheKey: keyA, region: 'cn', getAccessToken: async () => 'dt-secret-token-alpha' }
    const authB = { cacheKey: keyB, region: 'global', getAccessToken: async () => 'dt-secret-token-beta' }

    // 1. HTTP 刷新写入账号 A 与默认路径。
    const httpPayload = (extraKey) => ({
      qcode: [
        { key: 'qmodel_latest', display_name: 'Qwen4-Max', format: 'openai', enable: true, max_input_tokens: 1_000_000 },
        { key: extraKey, display_name: extraKey, format: 'openai', enable: true, max_input_tokens: 320_000 },
      ],
    })
    await _internal.refreshCatalog(authA, {
      force: true,
      cachePath: tmp.cachePath,
      fetchImpl: async () => new Response(JSON.stringify(httpPayload('qmodel_a')), { status: 200 }),
      logger: { warn() {} },
    })
    await _internal.refreshCatalog(null, {
      force: true,
      cachePath: tmp.cachePath,
      auth: { region: 'cn', getAccessToken: async () => 'dt-secret-default' },
      fetchImpl: async () => new Response(JSON.stringify(httpPayload('qmodel_default')), { status: 200 }),
      logger: { warn() {} },
    })

    // 2. ACP 刷新写入账号 A（初版）与账号 B，不互相覆盖，也不覆盖 HTTP 桶。
    await _internal.refreshAcpCatalog(authA, {
      force: true,
      cachePath: tmp.cachePath,
      bin: '/bin/true',
      env: {},
      fetchImpl: async () => new Response(JSON.stringify({ chat: [] }), { status: 200 }),
      fetchAcpModelsImpl: async () => [
        { id: 'dfmodel', name: 'DF v1', contextWindow: 180_000, maxTokens: 128_000, input: ['text'], reasoningEfforts: {}, via: 'acp' },
      ],
      logger: { warn() {} },
    })
    await _internal.refreshAcpCatalog(authB, {
      force: true,
      cachePath: tmp.cachePath,
      bin: '/bin/true',
      env: {},
      fetchImpl: async () => new Response(JSON.stringify({ chat: [] }), { status: 200 }),
      fetchAcpModelsImpl: async () => [
        { id: 'gmodel_latest', name: 'GLM-5', contextWindow: 1_000_000, maxTokens: 128_000, input: ['text'], reasoningEfforts: {}, via: 'acp' },
      ],
      logger: { warn() {} },
    })

    // 3. 账号 A 后续成功刷新替换旧缓存。
    await _internal.refreshAcpCatalog(authA, {
      force: true,
      cachePath: tmp.cachePath,
      bin: '/bin/true',
      env: {},
      fetchImpl: async () => new Response(JSON.stringify({ chat: [] }), { status: 200 }),
      fetchAcpModelsImpl: async () => [
        { id: 'dfmodel', name: 'DF v2', contextWindow: 260_000, maxTokens: 128_000, input: ['text'], reasoningEfforts: {}, via: 'acp' },
        { id: 'kmodel_latest', name: 'Kimi-K2.5', contextWindow: 256_000, maxTokens: 128_000, input: ['text', 'image'], reasoningEfforts: {}, via: 'acp' },
      ],
      logger: { warn() {} },
    })

    // 校验磁盘内容：无任何原始令牌，按账号隔离，账号 A 已替换为 v2。
    const rawText = readFileSync(tmp.cachePath, 'utf8')
    assert.ok(!rawText.includes(patA), 'PAT A must not appear in cache file')
    assert.ok(!rawText.includes(patB), 'PAT B must not appear in cache file')
    assert.ok(!rawText.includes('dt-secret-'), 'access token must not appear in cache file')

    const store = readCatalogCacheStore({ cachePath: tmp.cachePath })
    assert.equal(store.http[keyA].models.length, 2)
    assert.equal(store.http[DEFAULT_ACCOUNT_KEY].models[1].id, 'qmodel_default')
    assert.equal(store.acp[keyA].models.length, 2)
    assert.equal(store.acp[keyA].models[0].name, 'DF v2')
    assert.equal(store.acp[keyA].models[0].contextWindow, 260_000)
    assert.equal(store.acp[keyB].models.length, 1)
    assert.equal(store.acp[keyB].models[0].id, 'gmodel_latest')

    // 模拟重启后冷启动读取，应拿到替换后的 v2 列表。
    _internal.resetCatalogMemory()
    const reloadedA = loadCatalogModels('acp', keyA, { cachePath: tmp.cachePath })
    assert.deepEqual(reloadedA.map((m) => m.id), ['dfmodel', 'kmodel_latest'])
  } finally {
    _internal.resetCatalogMemory()
    tmp.cleanup()
  }
})

test('空文件、损坏 JSON、版本不匹配与原型污染键均安全降级不崩溃', async () => {
  const tmp = makeTempCache()
  try {
    const corruptPayloads = [
      '',
      '   \n  ',
      '{not valid json',
      '[]',
      'null',
      JSON.stringify({ version: 999, acp: { default: { models: ACP_FULL_MODELS } } }),
      JSON.stringify({
        version: 1,
        acp: {
          __proto__: { models: ACP_FULL_MODELS },
          default: {
            models: [
              null,
              123,
              { id: '' },
              { id: '__proto__', name: 'bad' },
              { id: 'constructor', name: 'bad' },
            ],
          },
        },
      }),
    ]

    for (const content of corruptPayloads) {
      writeFileSync(tmp.cachePath, content, 'utf8')
      _internal.resetCatalogMemory()
      assert.equal(loadCatalogModels('acp', DEFAULT_ACCOUNT_KEY, { cachePath: tmp.cachePath }), null)
      const modelsFn = _internal.createProviderModels({
        acpEnabled: () => true,
        cachePath: tmp.cachePath,
        refreshAcp: async () => null,
        refreshHttp: async () => null,
      })
      const result = await modelsFn({}, {})
      assert.equal(Object.keys(result).length, BUILTIN_MODELS.length + 1)
      assert.equal(Object.prototype.hasOwnProperty.call({}, 'bad'), false)
    }

    // 损坏文件随后可被一次成功刷新原子覆写恢复。
    writeFileSync(tmp.cachePath, '{broken', 'utf8')
    _internal.resetCatalogMemory()
    const recovered = await _internal.refreshAcpCatalog(null, {
      force: true,
      cachePath: tmp.cachePath,
      bin: '/bin/true',
      env: {},
      fetchImpl: async () => new Response(JSON.stringify({ chat: [] }), { status: 200 }),
      fetchAcpModelsImpl: async () => ACP_FULL_MODELS,
      logger: { warn() {} },
    })
    assert.equal(recovered?.length, ACP_FULL_MODELS.length)
    assert.equal(loadCatalogModels('acp', DEFAULT_ACCOUNT_KEY, { cachePath: tmp.cachePath })?.length, ACP_FULL_MODELS.length)
  } finally {
    _internal.resetCatalogMemory()
    tmp.cleanup()
  }
})

test('QwenCodeDirectPlugin 端到端：MAGPIE_QWEN_CATALOG_CACHE 环境变量生效于 config(cfg) 与 provider.models()', async () => {
  const tmp = makeTempCache()
  const prevCache = process.env.MAGPIE_QWEN_CATALOG_CACHE
  const prevBin = process.env.QODERCLI_BIN
  const prevAcp = process.env.MAGPIE_QWEN_ACP
  const originalFetch = globalThis.fetch
  try {
    const pat = 'pt-e2e-plugin-cold-0004'
    saveCatalogModels('acp', tokenFingerprint(pat), ACP_FULL_MODELS, { cachePath: tmp.cachePath })
    process.env.MAGPIE_QWEN_CATALOG_CACHE = tmp.cachePath
    process.env.QODERCLI_BIN = '/nonexistent/qodercli-cold-test'
    delete process.env.MAGPIE_QWEN_ACP
    globalThis.fetch = async () => { throw new Error('offline during cold start') }
    _internal.resetCatalogMemory()

    const plugin = await QwenCodeDirectPlugin()
    const cfg = {}
    plugin.config(cfg)
    assert.ok(cfg.provider[PROVIDER].models.dfmodel, 'config(cfg) should seed persisted ACP models')
    assert.ok(cfg.provider[PROVIDER].models.mmodel_latest)

    const account = { type: 'api', key: pat }
    const listed = await plugin.provider.models(cfg.provider[PROVIDER], { auth: account })
    for (const id of ['dfmodel', 'dmodel', 'kmodel_latest', 'gmodel_latest', 'mmodel_latest', 'qmodel_latest', 'qwen4-max']) {
      assert.ok(listed[id], `plugin.provider.models missing ${id}`)
    }
    // 等单飞后台刷新在隔离环境（QODERCLI_BIN=/nonexistent、offline fetch）下收尾，避免恢复 env 后误拉真实 CLI。
    const accountAuth = _internal.accountAuths.for(account)
    await Promise.allSettled([
      _internal.refreshAcpCatalog(accountAuth),
      _internal.refreshCatalog(null),
    ])
  } finally {
    globalThis.fetch = originalFetch
    if (prevCache === undefined) delete process.env.MAGPIE_QWEN_CATALOG_CACHE
    else process.env.MAGPIE_QWEN_CATALOG_CACHE = prevCache
    if (prevBin === undefined) delete process.env.QODERCLI_BIN
    else process.env.QODERCLI_BIN = prevBin
    if (prevAcp === undefined) delete process.env.MAGPIE_QWEN_ACP
    else process.env.MAGPIE_QWEN_ACP = prevAcp
    _internal.resetCatalogMemory()
    tmp.cleanup()
  }
})
