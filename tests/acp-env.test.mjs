import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { PassThrough } from 'node:stream'
import test from 'node:test'
import { acpEnvFor, createJsonRpcLineParser } from '../src/acp.mjs'
import { createAcpForwarder } from '../src/acp-forward.mjs'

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
  assert.equal(spawnedEnv[0].BASE, '1')
  assert.equal(spawnedEnv[1].QODER_PERSONAL_ACCESS_TOKEN, undefined)
})
