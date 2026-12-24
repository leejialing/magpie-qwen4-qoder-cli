import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { PassThrough } from 'node:stream'
import test from 'node:test'
import { acpEnvFor, acpLaunchFor, createJsonRpcLineParser } from '../src/acp.mjs'
import { createAcpForwarder } from '../src/acp-forward.mjs'
import { QoderPatAuth } from '../src/accounts.mjs'
import { QoderAuth } from '../src/qoder-auth.mjs'
import { _internal } from '../index.mjs'

const cacheTmpDir = mkdtempSync(path.join(os.tmpdir(), 'magpie-qwen4-acp-env-cache-'))
const prevCatalogCacheEnv = process.env.MAGPIE_QWEN_CATALOG_CACHE
process.env.MAGPIE_QWEN_CATALOG_CACHE = path.join(cacheTmpDir, 'catalog-cache.json')
test.after(() => {
  if (prevCatalogCacheEnv === undefined) delete process.env.MAGPIE_QWEN_CATALOG_CACHE
  else process.env.MAGPIE_QWEN_CATALOG_CACHE = prevCatalogCacheEnv
  rmSync(cacheTmpDir, { recursive: true, force: true })
})

/** 构造可控的假子进程；记录 spawn 时的 env 并应答 ACP 握手。 */
function makeFakeChild(onRequest) {
  const child = new EventEmitter()
  child.stdin = new PassThrough()
  child.stdout = new PassThrough()
  child.stderr = new PassThrough()
  child.exitCode = null
  child.signalCode = null
  child.killed = false
  child.kill = (sig = 'SIGTERM') => {
    child.killed = true
    child.signalCode = sig
    queueMicrotask(() => child.emit('exit', null, sig))
    return true
  }
  const parser = createJsonRpcLineParser((msg) => {
    onRequest?.(msg, { send: (obj) => child.stdout.write(`${JSON.stringify(obj)}\n`) })
  })
  child.stdin.on('data', (chunk) => parser.push(chunk))
  return child
}

test('ACP 子进程环境：PAT 账号注入 QODER_PERSONAL_ACCESS_TOKEN，本地账号沿用 baseEnv', () => {
  const base = { PATH: '/bin' }
  const withPat = acpEnvFor({ type: 'api', key: 'pt-demo' }, base)
  assert.equal(withPat.QODER_PERSONAL_ACCESS_TOKEN, 'pt-demo')
  assert.equal(withPat.QODERCN_PERSONAL_ACCESS_TOKEN, 'pt-demo', 'CN 版 CLI 只认品牌前缀变量')
  assert.equal(withPat.PATH, '/bin')
  assert.equal(base.QODER_PERSONAL_ACCESS_TOKEN, undefined, '不得修改传入的 baseEnv')
  // 账号注册表给的是 QoderPatAuth：令牌在 personalToken / account.key 上，没有顶层 key。
  assert.equal(acpEnvFor({ personalToken: 'pt-registry' }, base).QODER_PERSONAL_ACCESS_TOKEN, 'pt-registry')
  assert.equal(acpEnvFor({ account: { key: 'pt-account' } }, base).QODER_PERSONAL_ACCESS_TOKEN, 'pt-account')
  assert.equal(acpEnvFor({ type: 'api', key: 'local' }, base), base)
  assert.equal(acpEnvFor(null, base), base)
})

test('ACP 转发器把当前账号的 PAT 交给子进程（HTTP/ACP 共用同一账号额度）', async () => {
  const spawnedEnv = []
  const spawnImpl = (_bin, _args, opts) => {
    spawnedEnv.push(opts?.env ?? {})
    return makeFakeChild((msg, io) => {
      if (msg.method === 'initialize') io.send({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1 } })
      else if (msg.method === 'session/new') io.send({ jsonrpc: '2.0', id: msg.id, result: { sessionId: 's-env', models: { currentModelId: 'dmodel' } } })
      else if (msg.method === 'session/prompt') io.send({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn', usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 } } })
    })
  }

  const fw = createAcpForwarder({ spawnImpl, env: { BASE: '1' }, logger: { info() {}, warn() {}, error() {} } })
  const body = { model: 'dmodel', stream: false, messages: [{ role: 'user', content: 'hi' }] }
  await fw.chat(body, { auth: { type: 'api', key: 'pt-account-token' } })
  await fw.chat(body, { auth: { type: 'api', key: 'local' } })

  assert.equal(spawnedEnv.length, 2)
  assert.equal(spawnedEnv[0].QODER_PERSONAL_ACCESS_TOKEN, 'pt-account-token')
  assert.equal(spawnedEnv[0].QODERCN_PERSONAL_ACCESS_TOKEN, 'pt-account-token')
  assert.equal(spawnedEnv[0].BASE, '1')
  assert.equal(spawnedEnv[1].QODER_PERSONAL_ACCESS_TOKEN, undefined)
})

test('acpLaunchFor：cn/global 地域选二进制、env 覆盖、换取失败兜底与本地 OAuth 不变', async () => {
  // cn 地域在 getAccessToken() 后才确定（复用 QoderPatAuth 单飞缓存，不额外发请求）
  let exchangeCalls = 0
  const cnPat = new QoderPatAuth({
    personalToken: 'pt-cn-demo',
    fetchImpl: async (url) => {
      exchangeCalls += 1
      if (String(url).includes('openapi.qoder.sh')) {
        return new Response('', { status: 401 })
      }
      return new Response(JSON.stringify({ token: 'jt-cn', expires_in: 3600 }), { status: 200 })
    },
  })
  const cnFirst = await acpLaunchFor(cnPat, { PATH: '/usr/bin' })
  const cnSecond = await acpLaunchFor(cnPat, { PATH: '/usr/bin' })
  assert.equal(cnFirst.bin, 'qoderclicn')
  assert.equal(cnSecond.bin, 'qoderclicn')
  assert.equal(cnFirst.env.QODER_PERSONAL_ACCESS_TOKEN, 'pt-cn-demo')
  assert.equal(exchangeCalls, 2, '只做一次 global->cn 探测，二次调用走缓存')

  // global 地域用 qodercli
  const globalPat = {
    personalToken: 'pt-global-demo',
    region: null,
    async getAccessToken() {
      this.region = 'global'
      return 'jt-global'
    },
  }
  const globalLaunch = await acpLaunchFor(globalPat, {})
  assert.equal(globalLaunch.bin, 'qodercli')
  assert.equal(globalLaunch.env.QODER_PERSONAL_ACCESS_TOKEN, 'pt-global-demo')

  // QODERCLI_CN_BIN 与 QODERCLI_BIN 优先级：QODERCLI_BIN 压倒一切
  assert.equal(
    (await acpLaunchFor(cnPat, { QODERCLI_CN_BIN: '/opt/bin/qoderclicn' })).bin,
    '/opt/bin/qoderclicn',
  )
  assert.equal(
    (await acpLaunchFor(cnPat, { QODERCLI_BIN: '/custom/qodercli', QODERCLI_CN_BIN: '/opt/bin/qoderclicn' })).bin,
    '/custom/qodercli',
  )
  assert.equal(
    (await acpLaunchFor(globalPat, { QODERCLI_CN_BIN: '/opt/bin/qoderclicn' })).bin,
    'qodercli',
  )

  // 换取失败不抛错，回退默认二进制
  const failingPat = {
    personalToken: 'pt-broken',
    region: null,
    async getAccessToken() {
      throw new Error('HTTP 400')
    },
  }
  const fallback = await acpLaunchFor(failingPat, {})
  assert.equal(fallback.bin, 'qodercli')
  assert.equal(fallback.env.QODER_PERSONAL_ACCESS_TOKEN, 'pt-broken')

  // 本地 OAuth（无 pt- 令牌，含带默认 region=cn 的 QoderAuth）保持 qodercli + 原 env
  const base = { PATH: '/bin' }
  const localLaunch = await acpLaunchFor({ type: 'api', key: 'local' }, base)
  assert.equal(localLaunch.bin, 'qodercli')
  assert.equal(localLaunch.env, base)
  const tmpDir = mkdtempSync(path.join(os.tmpdir(), 'qoder-oauth-test-'))
  try {
    const credFile = path.join(tmpDir, 'creds.json')
    writeFileSync(credFile, JSON.stringify({
      accounts: {
        cn: { accessToken: 'at-demo', refreshToken: 'rt-demo', region: 'cn' },
      },
    }))
    const qoderOAuth = new QoderAuth({ credentialPath: credFile })
    const oauthLaunch = await acpLaunchFor(qoderOAuth, base)
    assert.equal(oauthLaunch.bin, 'qodercli')
    assert.equal(oauthLaunch.env, base)
  } finally {
    rmSync(tmpDir, { recursive: true, force: true })
  }
})

test('ACP 转发器按账号地域选择子进程二进制（cn → qoderclicn，global → qodercli，config.bin 优先）', async () => {
  const launches = []
  const spawnImpl = (bin, _args, opts) => {
    launches.push({ bin, env: opts?.env ?? {} })
    return makeFakeChild((msg, io) => {
      if (msg.method === 'initialize') io.send({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1 } })
      else if (msg.method === 'session/new') io.send({ jsonrpc: '2.0', id: msg.id, result: { sessionId: 's-bin', models: { currentModelId: 'dmodel' } } })
      else if (msg.method === 'session/prompt') io.send({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn', usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 } } })
    })
  }

  const cnAuth = {
    personalToken: 'pt-cn-fw',
    region: null,
    async getAccessToken() {
      this.region = 'cn'
      return 'jt-cn'
    },
  }
  const globalAuth = {
    personalToken: 'pt-global-fw',
    region: null,
    async getAccessToken() {
      this.region = 'global'
      return 'jt-global'
    },
  }

  const fw = createAcpForwarder({ spawnImpl, env: { BASE: '1' }, logger: { info() {}, warn() {}, error() {} } })
  const body = { model: 'dmodel', stream: false, messages: [{ role: 'user', content: 'hi' }] }
  await fw.chat(body, { auth: cnAuth })
  await fw.chat(body, { auth: globalAuth })

  const fwOverride = createAcpForwarder({
    bin: '/forced/qodercli',
    spawnImpl,
    env: { BASE: '1' },
    logger: { info() {}, warn() {}, error() {} },
  })
  await fwOverride.chat(body, { auth: cnAuth })

  assert.equal(launches.length, 3)
  assert.equal(launches[0].bin, 'qoderclicn')
  assert.equal(launches[0].env.QODER_PERSONAL_ACCESS_TOKEN, 'pt-cn-fw')
  assert.equal(launches[1].bin, 'qodercli')
  assert.equal(launches[1].env.QODER_PERSONAL_ACCESS_TOKEN, 'pt-global-fw')
  assert.equal(launches[2].bin, '/forced/qodercli')
  assert.equal(launches[2].env.QODER_PERSONAL_ACCESS_TOKEN, 'pt-cn-fw')
})

test('refreshAcpCatalog 按 cn/global 地域传对应 bin，并保留 options.bin/env 注入点', async () => {
  const calls = []
  const cnAuth = {
    personalToken: 'pt-cn-cat',
    region: null,
    async getAccessToken() {
      this.region = 'cn'
      return 'jt-cn'
    },
  }
  const globalAuth = {
    personalToken: 'pt-global-cat',
    region: null,
    async getAccessToken() {
      this.region = 'global'
      return 'jt-global'
    },
  }

  await _internal.refreshAcpCatalog(cnAuth, {
    force: true,
    enabled: true,
    baseEnv: {},
    fetchAcpModelsImpl: async (opts) => {
      calls.push({ bin: opts.bin, env: opts.env })
      return []
    },
    logger: { warn() {} },
  })

  await _internal.refreshAcpCatalog(globalAuth, {
    force: true,
    enabled: true,
    baseEnv: {},
    fetchAcpModelsImpl: async (opts) => {
      calls.push({ bin: opts.bin, env: opts.env })
      return []
    },
    logger: { warn() {} },
  })

  await _internal.refreshAcpCatalog(cnAuth, {
    force: true,
    enabled: true,
    bin: '/injected/bin',
    env: { CUSTOM: 'yes' },
    fetchAcpModelsImpl: async (opts) => {
      calls.push({ bin: opts.bin, env: opts.env })
      return []
    },
    logger: { warn() {} },
  })

  assert.equal(calls.length, 3)
  assert.equal(calls[0].bin, 'qoderclicn')
  assert.equal(calls[0].env.QODER_PERSONAL_ACCESS_TOKEN, 'pt-cn-cat')
  assert.equal(calls[1].bin, 'qodercli')
  assert.equal(calls[1].env.QODER_PERSONAL_ACCESS_TOKEN, 'pt-global-cat')
  assert.equal(calls[2].bin, '/injected/bin')
  assert.deepEqual(calls[2].env, { CUSTOM: 'yes' })
})
