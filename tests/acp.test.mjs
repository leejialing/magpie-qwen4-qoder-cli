import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { PassThrough } from 'node:stream'
import test from 'node:test'
import {
  ACP_DESCRIPTION_NOTE,
  AcpClient,
  HTTP_MODELS,
  createJsonRpcLineParser,
  fetchAcpModels,
  isAcpEnabled,
  isHttpModel,
  modelFromAcpEntry,
  modelsFromAcpCatalog,
  parseAcpModelDescription,
} from '../src/acp.mjs'
import {
  ACP_TOOLS_UNSUPPORTED_NOTICE,
  createAcpForwarder,
  mapAcpStopReason,
  mapAcpUsage,
  messagesToAcpPrompt,
  translateAcpUpdate,
} from '../src/acp-forward.mjs'
import { magpieModel } from '../src/models.mjs'
import { QwenCodeDirectPlugin, _internal, createRouterFetch } from '../index.mjs'

/** 构造可控的假子进程（stdio PassThrough + kill 追踪）。 */
function makeFakeChild(onRequest) {
  const child = new EventEmitter()
  child.stdin = new PassThrough()
  child.stdout = new PassThrough()
  child.stderr = new PassThrough()
  child.exitCode = null
  child.signalCode = null
  child.killed = false
  child.killSignals = []
  child.kill = (sig = 'SIGTERM') => {
    child.killed = true
    child.killSignals.push(sig)
    child.signalCode = sig
    queueMicrotask(() => child.emit('exit', null, sig))
    return true
  }

  const received = []
  const parser = createJsonRpcLineParser((msg) => {
    received.push(msg)
    onRequest?.(msg, {
      send(obj) {
        child.stdout.write(`${JSON.stringify(obj)}\n`)
      },
      sendRaw(text) {
        child.stdout.write(text)
      },
      child,
    })
  })
  child.stdin.on('data', (chunk) => parser.push(chunk))
  return { child, received }
}

/** 读完 SSE 响应，返回 data 帧数组。 */
async function readSse(response) {
  const reader = response.body.getReader()
  const decoder = new TextDecoder()
  let text = ''
  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    text += decoder.decode(value, { stream: true })
  }
  const frames = []
  for (const raw of text.split('\n\n')) {
    const line = raw.split('\n').find((l) => l.startsWith('data:'))
    if (!line) continue
    const data = line.slice(5).trim()
    if (data === '[DONE]') frames.push('[DONE]')
    else frames.push(JSON.parse(data))
  }
  return frames
}

test('createJsonRpcLineParser：处理拆包、多行同块、CRLF 与非 JSON 启动告警', () => {
  const messages = []
  const parser = createJsonRpcLineParser((msg) => messages.push(msg))
  parser.push('Skipped invalid MCP server "foo": bad type\n')
  parser.push('{"jsonrpc":"2.0","id":1,"res')
  assert.equal(messages.length, 0)
  parser.push('ult":{"ok":true}}\r\n{"jsonrpc":"2.0","method":"session/update","params":{"x":2}}\n   \n{bad json\n')
  assert.deepEqual(messages, [
    { jsonrpc: '2.0', id: 1, result: { ok: true } },
    { jsonrpc: '2.0', method: 'session/update', params: { x: 2 } },
  ])
})

test('createJsonRpcLineParser：超过缓冲上限抛错', () => {
  const parser = createJsonRpcLineParser(() => {}, { maxBufferBytes: 32 })
  assert.throws(() => parser.push('a'.repeat(40)), /行缓冲超过/)
})

test('parseAcpModelDescription 与 modelsFromAcpCatalog：解析 Vision/倍率、保留 HTTP 元数据、给 ACP 模型加能力标注', () => {
  assert.deepEqual(parseAcpModelDescription('Reasoning · Vision · New · 0.50x Credit'), {
    vision: true,
    reasoning: true,
    priceFactor: 0.5,
    isFree: false,
  })
  assert.deepEqual(parseAcpModelDescription('Reasoning · Vision · New · 0.00x Credit'), {
    vision: true,
    reasoning: true,
    priceFactor: 0,
    isFree: true,
  })
  assert.deepEqual(parseAcpModelDescription('weird unparseable text'), {
    vision: false,
    reasoning: false,
    priceFactor: undefined,
    isFree: false,
  })

  const models = modelsFromAcpCatalog([
    { modelId: 'qmodel_latest', name: 'Qwen4-Max', description: 'Reasoning · Vision · New · 0.40x Credit' },
    { modelId: 'dmodel', name: 'DeepSeek-V4-Pro', description: 'Reasoning · Vision · New · 0.50x Credit' },
    { modelId: 'mmodel_latest', name: 'MiniMax-M4', description: 'Reasoning · Vision · New · 0.00x Credit' },
    { modelId: '__proto__', name: 'Evil', description: '' },
  ])

  assert.deepEqual(models.map((m) => m.id), ['qmodel_latest', 'dmodel', 'mmodel_latest'])
  // HTTP 腿模型保留 BUILTIN_MODELS 的 1M 上下文与思考档位。
  assert.equal(models[0].contextWindow, 1_000_000)
  assert.ok(models[0].reasoningEfforts.high)
  // ACP 腿模型带明确说明，并能通过 magpieModel 暴露。
  assert.ok(models[1].description.includes(ACP_DESCRIPTION_NOTE))
  assert.deepEqual(models[1].input, ['text', 'image'])
  assert.equal(models[1].priceFactor, 0.5)
  assert.equal(magpieModel(models[1]).description, models[1].description)
  assert.equal(models[2].isFree, true)
  assert.equal(modelFromAcpEntry({ modelId: 'constructor' }), undefined)
})

test('translateAcpUpdate：tool_call / tool_call_update 绝不映射成 OpenAI tool_calls', () => {
  assert.deepEqual(
    translateAcpUpdate({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'hello' } }),
    { delta: { content: 'hello' } },
  )
  assert.deepEqual(
    translateAcpUpdate({ sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'hmm' } }),
    { delta: { reasoning_content: 'hmm' } },
  )

  const debugLogs = []
  const toolCallResult = translateAcpUpdate(
    {
      sessionUpdate: 'tool_call',
      toolCallId: 'tc-1',
      title: 'Run shell',
      kind: 'execute',
      rawInput: { command: 'date' },
    },
    { debug: true, logger: { debug: (msg) => debugLogs.push(msg) } },
  )
  assert.equal(toolCallResult, null)
  assert.equal(debugLogs.length, 1)

  assert.equal(
    translateAcpUpdate({
      sessionUpdate: 'tool_call_update',
      toolCallId: 'tc-1',
      status: 'completed',
      rawOutput: 'Wed',
    }),
    null,
  )
  assert.equal(translateAcpUpdate({ sessionUpdate: 'available_commands_update', availableCommands: [] }), null)
})

test('messagesToAcpPrompt / mapAcpStopReason / mapAcpUsage', () => {
  assert.deepEqual(messagesToAcpPrompt({ messages: [{ role: 'user', content: 'say ok' }] }), [
    { type: 'text', text: 'say ok' },
  ])
  const multi = messagesToAcpPrompt({
    messages: [
      { role: 'system', content: 'be concise' },
      {
        role: 'user',
        content: [
          { type: 'text', text: 'what is this?' },
          { type: 'image_url', image_url: { url: 'data:image/png;base64,AAAA' } },
        ],
      },
    ],
  })
  assert.equal(multi.length, 2)
  assert.equal(multi[0].text, '[System]\nbe concise\n\n[User]\nwhat is this?')
  assert.deepEqual(multi[1], { type: 'image', mimeType: 'image/png', data: 'AAAA' })

  assert.equal(mapAcpStopReason('end_turn'), 'stop')
  assert.equal(mapAcpStopReason('max_tokens'), 'length')
  assert.equal(mapAcpStopReason('refusal'), 'content_filter')
  assert.deepEqual(mapAcpUsage({ inputTokens: 12, outputTokens: 4, totalTokens: 16, cachedReadTokens: 3 }), {
    prompt_tokens: 12,
    completion_tokens: 4,
    total_tokens: 16,
    prompt_tokens_details: { cached_tokens: 3 },
  })
  assert.equal(mapAcpUsage(null), null)
})

test('ACP 转发器（流式 + 假子进程）：含 tool_call 时 OpenAI chunk 不含 tool_calls，不伪造 reasoning_content，结束后回收子进程', async () => {
  let fakeRef = null
  const spawnImpl = () => {
    fakeRef = makeFakeChild((msg, io) => {
      if (msg.method === 'initialize') {
        io.sendRaw('Skipped invalid MCP server "demo"\n')
        io.send({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1 } })
      } else if (msg.method === 'session/new') {
        io.send({ jsonrpc: '2.0', id: msg.id, result: { sessionId: 'sess-1', models: { currentModelId: 'auto' } } })
      } else if (msg.method === 'session/set_model') {
        io.send({ jsonrpc: '2.0', id: msg.id, result: {} })
      } else if (msg.method === 'session/prompt') {
        // 模拟 CLI 自己执行了工具并请求权限，再输出文本。
        io.send({
          jsonrpc: '2.0',
          method: 'session/update',
          params: {
            sessionId: 'sess-1',
            update: { sessionUpdate: 'tool_call', toolCallId: 'tc-1', kind: 'execute', rawInput: { command: 'date' } },
          },
        })
        io.send({
          jsonrpc: '2.0',
          method: 'session/update',
          params: {
            sessionId: 'sess-1',
            update: { sessionUpdate: 'tool_call_update', toolCallId: 'tc-1', status: 'completed' },
          },
        })
        // 服务端反向权限请求：客户端应自动回复取消，不能挂死。
        io.send({ jsonrpc: '2.0', id: 99, method: 'session/request_permission', params: { sessionId: 'sess-1' } })
        io.send({
          jsonrpc: '2.0',
          method: 'session/update',
          params: {
            sessionId: 'sess-1',
            update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'ok' } },
          },
        })
        io.send({
          jsonrpc: '2.0',
          id: msg.id,
          result: { stopReason: 'end_turn', usage: { inputTokens: 10, outputTokens: 2, totalTokens: 12 } },
        })
      }
    })
    return fakeRef.child
  }

  const forwarder = createAcpForwarder({ spawnImpl, logger: { info() {}, warn() {}, error() {}, debug() {} } })
  const response = await forwarder.chat({
    model: 'dmodel',
    stream: true,
    messages: [{ role: 'user', content: 'say ok' }],
  })
  assert.equal(response.status, 200)
  const frames = await readSse(response)
  assert.equal(frames.at(-1), '[DONE]')
  const chunks = frames.filter((f) => f !== '[DONE]')
  assert.equal(chunks.map((c) => c.choices[0].delta.content ?? '').join(''), 'ok')
  // 绝不含 tool_calls，也绝不伪造 reasoning_content。
  for (const chunk of chunks) {
    assert.equal('tool_calls' in chunk.choices[0].delta, false)
    assert.equal('reasoning_content' in chunk.choices[0].delta, false)
  }
  assert.equal(chunks.at(-1).choices[0].finish_reason, 'stop')
  assert.deepEqual(chunks.at(-1).usage, { prompt_tokens: 10, completion_tokens: 2, total_tokens: 12 })
  assert.equal(fakeRef.child.killed, true, '流结束后子进程必须被回收')
  assert.ok(fakeRef.received.some((m) => m.method === 'session/set_model' && m.params.modelId === 'dmodel'))
  assert.ok(fakeRef.received.some((m) => m.id === 99 && m.result?.outcome?.outcome === 'cancelled'))
})

test('ACP 转发器（带 tools 请求 + 非流式）：开头给出可读提示且不返回 tool_calls', async () => {
  const spawnImpl = () => {
    const { child } = makeFakeChild((msg, io) => {
      if (msg.method === 'initialize') io.send({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1 } })
      else if (msg.method === 'session/new') io.send({ jsonrpc: '2.0', id: msg.id, result: { sessionId: 's2', models: { currentModelId: 'dmodel' } } })
      else if (msg.method === 'session/prompt') {
        io.send({
          jsonrpc: '2.0',
          method: 'session/update',
          params: { sessionId: 's2', update: { sessionUpdate: 'tool_call', toolCallId: 't1', kind: 'execute' } },
        })
        io.send({
          jsonrpc: '2.0',
          method: 'session/update',
          params: { sessionId: 's2', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'done' } } },
        })
        io.send({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn', usage: { inputTokens: 5, outputTokens: 1, totalTokens: 6 } } })
      }
    })
    return child
  }
  const forwarder = createAcpForwarder({ spawnImpl, logger: { info() {}, warn() {}, error() {} } })
  const response = await forwarder.chat({
    model: 'dmodel',
    stream: false,
    tools: [{ type: 'function', function: { name: 'bash', parameters: {} } }],
    messages: [{ role: 'user', content: 'hi' }],
  })
  assert.equal(response.status, 200)
  const body = await response.json()
  assert.equal(body.choices[0].message.content, `${ACP_TOOLS_UNSUPPORTED_NOTICE}done`)
  assert.equal('tool_calls' in body.choices[0].message, false)
})

test('fetchAcpModels 与超时/启动失败回退', async () => {
  let fake = null
  const models = await fetchAcpModels({
    spawnImpl: () => {
      fake = makeFakeChild((msg, io) => {
        if (msg.method === 'initialize') io.send({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1 } })
        else if (msg.method === 'session/new') {
          io.send({
            jsonrpc: '2.0',
            id: msg.id,
            result: {
              sessionId: 's3',
              models: {
                availableModels: [
                  { modelId: 'qmodel_latest', name: 'Qwen4-Max', description: 'Reasoning · Vision · 0.40x Credit' },
                  { modelId: 'dmodel', name: 'DeepSeek-V4-Pro', description: 'Reasoning · Vision · 0.50x Credit' },
                ],
              },
            },
          })
        }
      })
      return fake.child
    },
  })
  assert.deepEqual(models.map((m) => m.id), ['qmodel_latest', 'dmodel'])
  assert.equal(fake.child.killed, true)

  // initialize 超时：抛 acp_timeout 且回收子进程。
  let slowFake = null
  const client = new AcpClient({
    initTimeoutMs: 30,
    spawnImpl: () => {
      slowFake = makeFakeChild(() => {})
      return slowFake.child
    },
  })
  await assert.rejects(() => client.initialize(), (err) => err.code === 'acp_timeout')
  client.close()
  assert.equal(slowFake.child.killed, true)

  // refreshAcpCatalog 失败时打 warn 并返回 null，不让插件启动失败。
  const warnings = []
  const fallback = await _internal.refreshAcpCatalog(null, {
    force: true,
    enabled: true,
    fetchAcpModelsImpl: async () => {
      throw new Error('spawn qodercli ENOENT')
    },
    logger: { warn: (msg) => warnings.push(msg) },
  })
  assert.equal(fallback, null)
  assert.equal(warnings.length, 1)
  assert.match(warnings[0], /ENOENT/)
})

test('路由分流：HTTP 3 模型（含 qwen4-max 别名）走 HTTP 腿，其余走 ACP 腿；MAGPIE_QWEN_ACP=0 退回纯 HTTP', async () => {
  assert.deepEqual([...HTTP_MODELS].sort(), ['qfmodel', 'qmodel_38max', 'qmodel_latest'])
  assert.equal(isHttpModel('qwen4-max'), true)
  assert.equal(isHttpModel('qwen4-qoder/qmodel_latest'), true)
  assert.equal(isHttpModel('qmodel_38max'), true)
  assert.equal(isHttpModel('qfmodel'), true)
  assert.equal(isHttpModel('dmodel'), false)
  assert.equal(isAcpEnabled({}), true)
  assert.equal(isAcpEnabled({ MAGPIE_QWEN_ACP: '1' }), true)
  assert.equal(isAcpEnabled({ MAGPIE_QWEN_ACP: '0' }), false)

  const hits = []
  const httpForwarder = {
    async chat(body) {
      hits.push(`http:${body.model}`)
      return new Response('ok')
    },
    async fetch(_input, init) {
      const parsed = init?.body ? JSON.parse(init.body) : {}
      hits.push(`http-fetch:${parsed.model ?? 'models'}`)
      return new Response('ok')
    },
  }
  const acp = {
    async chat(body) {
      hits.push(`acp:${body.model}`)
      return new Response('ok')
    },
  }

  let enabled = true
  const router = createRouterFetch({ httpForwarder, acp, acpEnabled: () => enabled })
  await router('http://127.0.0.1:9/v1/chat/completions', { body: JSON.stringify({ model: 'qwen4-max' }) })
  await router('http://127.0.0.1:9/v1/chat/completions', { body: JSON.stringify({ model: 'qfmodel' }) })
  await router('http://127.0.0.1:9/v1/chat/completions', { body: JSON.stringify({ model: 'dmodel' }) })
  enabled = false
  await router('http://127.0.0.1:9/v1/chat/completions', { body: JSON.stringify({ model: 'dmodel' }) })

  assert.deepEqual(hits, [
    'http:qwen4-max',
    'http:qfmodel',
    'acp:dmodel',
    'http-fetch:dmodel',
  ])
})

test('plugin.auth.usage：按账号读 plan，企业账号显示 enterprise 而不是 personal_professional_trial', async () => {
  const originalFetch = globalThis.fetch
  const enterprisePat = 'pt-enterprise00000000000000000000'
  const trialPat = 'pt-trial0000000000000000000000000'
  globalThis.fetch = async (url, init) => {
    const u = String(url)
    if (u.includes('/api/v3/model/list')) {
      return new Response(JSON.stringify({ qcode: [] }), { status: 200 })
    }
    if (u.includes('openapi.qoder.sh') && init?.method === 'POST') {
      const body = JSON.parse(init.body)
      if (body.personal_token === trialPat) {
        return new Response(JSON.stringify({ token: 'job-trial', expires_in: 3600 }), { status: 200 })
      }
      return new Response('', { status: 401 })
    }
    if (u.includes('openapi.qoder.com.cn') && init?.method === 'POST') {
      return new Response(JSON.stringify({ token: 'job-ent', expires_in: 3600 }), { status: 200 })
    }
    if (u.includes('/api/v2/quota/usage')) {
      if (init.headers.Authorization === 'Bearer job-ent') {
        return new Response(JSON.stringify({
          userType: 'enterprise',
          orgResourcePackage: { used: 1, remaining: 2999, cap: 3000, unit: 'credits', available: true },
          dedicatedResourcePackages: [
            {
              name: 'act-1',
              total: 1000,
              used: 0,
              unit: 'credits',
              available: true,
              status: 'QUOTA_DETAIL_STATUS_ACTIVE',
              displayLabels: [{ dimension: 'title', valueI18n: { 'zh-CN': 'Qoder Bot 专属积分' } }],
            },
          ],
        }), { status: 200 })
      }
      return new Response(JSON.stringify({
        userType: 'personal_professional_trial',
        userQuota: { total: 300, used: 3, unit: 'credits' },
      }), { status: 200 })
    }
    throw new Error(`unexpected url ${u}`)
  }
  try {
    const plugin = await QwenCodeDirectPlugin()
    const entUsage = await plugin.auth.usage(async () => ({ type: 'api', key: enterprisePat }))
    const trialUsage = await plugin.auth.usage(async () => ({ type: 'api', key: trialPat }))
    assert.equal(entUsage.plan, 'enterprise')
    assert.equal(entUsage.user, 'Qoder PAT (cn)')
    assert.equal(entUsage.windows[0].name, 'Total credits')
    assert.equal(entUsage.windows[0].display, '1 / 4000 credits')
    assert.equal(entUsage.windows[2].name, 'Qoder Bot 专属积分')

    assert.equal(trialUsage.plan, 'personal_professional_trial')
    assert.equal(trialUsage.user, 'Qoder PAT (global)')
    assert.equal(trialUsage.windows[0].display, '3 / 300 credits')
  } finally {
    globalThis.fetch = originalFetch
  }
})
