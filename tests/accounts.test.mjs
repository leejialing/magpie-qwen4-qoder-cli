import assert from 'node:assert/strict'
import test from 'node:test'
import {
  AccountAuthRegistry,
  JOB_TOKEN_PATH,
  QoderPatAuth,
  isPersonalAccessToken,
  parseExpiryMs,
  tokenFingerprint,
} from '../src/accounts.mjs'

const PAT = 'pt-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa'
const PAT_CN = 'pt-bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb'

function jsonResponse(status, body) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  })
}

/** 记录每次请求，并按主机返回预设响应。 */
function mockFetch(handlers) {
  const calls = []
  const fetchImpl = async (url, init) => {
    calls.push({ url, body: init?.body })
    for (const [pattern, handler] of handlers) {
      if (String(url).includes(pattern)) return handler(url, init)
    }
    throw new Error(`unexpected url ${url}`)
  }
  return { fetchImpl, calls }
}

test('isPersonalAccessToken 只认 pt- 前缀', () => {
  assert.equal(isPersonalAccessToken(PAT), true)
  assert.equal(isPersonalAccessToken('  pt-abcdefgh  '), true)
  assert.equal(isPersonalAccessToken('local'), false)
  assert.equal(isPersonalAccessToken(''), false)
  assert.equal(isPersonalAccessToken(undefined), false)
})

test('parseExpiryMs 兼容秒、毫秒与 ISO', () => {
  assert.equal(parseExpiryMs('2026-12-09T09:10:35Z'), Date.parse('2026-12-09T09:10:35Z'))
  assert.equal(parseExpiryMs(1765357835), 1765357835000)
  assert.equal(parseExpiryMs(1765357835000), 1765357835000)
  assert.equal(parseExpiryMs(''), undefined)
})

test('international 401 后回落 cn，并记住地域', async () => {
  const { fetchImpl, calls } = mockFetch([
    ['openapi.qoder.sh', () => jsonResponse(401, { code: 'TOKEN_EXPIRE' })],
    ['openapi.qoder.com.cn', () => jsonResponse(200, { token: 'job-cn', expires_in: 86400 })],
  ])
  const auth = new QoderPatAuth({ personalToken: PAT_CN, fetchImpl })
  const token = await auth.getAccessToken()
  assert.equal(token, 'job-cn')
  assert.equal(auth.region, 'cn')
  assert.equal(calls.length, 2)
  assert.ok(calls[0].url.endsWith(JOB_TOKEN_PATH))
  assert.deepEqual(JSON.parse(calls[0].body), { personal_token: PAT_CN })

  // 已有地域后，刷新只打 cn，不再探测 international。
  await auth.getAccessToken({ forceRefresh: true })
  assert.equal(calls.length, 3)
  assert.ok(calls[2].url.includes('openapi.qoder.com.cn'))
})

test('jobToken 在有效期内复用，不重复换取', async () => {
  const { fetchImpl, calls } = mockFetch([
    ['openapi.qoder.sh', () => jsonResponse(200, { token: 'job-global', expires_in: 86400 })],
  ])
  const auth = new QoderPatAuth({ personalToken: PAT, fetchImpl })
  assert.equal(await auth.getAccessToken(), 'job-global')
  assert.equal(await auth.getAccessToken(), 'job-global')
  assert.equal(calls.length, 1)
  assert.equal(auth.region, 'global')
})

test('两个地域都失败时抛 pat_exchange_failed，且消息不含令牌', async () => {
  const { fetchImpl } = mockFetch([
    ['openapi.qoder.sh', () => jsonResponse(401, {})],
    ['openapi.qoder.com.cn', () => jsonResponse(400, {})],
  ])
  const auth = new QoderPatAuth({ personalToken: PAT, fetchImpl })
  await assert.rejects(() => auth.getAccessToken(), (error) => {
    assert.equal(error.code, 'pat_exchange_failed')
    assert.equal(error.message.includes(PAT), false)
    return true
  })
})

test('注册表对同一账号只建一个实例，非 PAT 返回 null', () => {
  const registry = new AccountAuthRegistry({ fetchImpl: async () => jsonResponse(200, { token: 'job' }) })
  const first = registry.for({ type: 'api', key: PAT })
  const second = registry.for({ type: 'api', key: ` ${PAT} ` })
  assert.ok(first instanceof QoderPatAuth)
  assert.equal(first, second)
  assert.equal(registry.for({ type: 'api', key: 'local' }), null)
  assert.equal(registry.for(null), null)
})

test('不同 PAT 的缓存键不同', () => {
  assert.notEqual(tokenFingerprint(PAT), tokenFingerprint(PAT_CN))
  assert.equal(tokenFingerprint(PAT).includes('pt-'), false)
})
