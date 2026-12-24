import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { mkdtempSync, rmSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { PassThrough } from 'node:stream'
import test from 'node:test'

const cacheTmpDir = mkdtempSync(path.join(os.tmpdir(), 'magpie-qwen4-acp-cache-'))
const prevCatalogCacheEnv = process.env.MAGPIE_QWEN_CATALOG_CACHE
process.env.MAGPIE_QWEN_CATALOG_CACHE = path.join(cacheTmpDir, 'catalog-cache.json')
test.after(() => {
  if (prevCatalogCacheEnv === undefined) delete process.env.MAGPIE_QWEN_CATALOG_CACHE
  else process.env.MAGPIE_QWEN_CATALOG_CACHE = prevCatalogCacheEnv
  rmSync(cacheTmpDir, { recursive: true, force: true })
})
import * as acp from '../src/acp.mjs'
const {
  ACP_DESCRIPTION_NOTE,
  AcpClient,
  HTTP_MODELS,
  choosePermissionOption,
  createJsonRpcLineParser,
  fetchAcpModels,
  isAcpEnabled,
  isHttpModel,
  modelFromAcpEntry,
  modelsFromAcpCatalog,
  parseAcpModelDescription,
} = acp
import {
  createAcpForwarder,
  mapAcpStopReason,
  mapAcpUsage,
  messagesToAcpPrompt,
  translateAcpUpdate,
} from '../src/acp-forward.mjs'
import {
  BRIDGE_MCP_PREFIX,
  BRIDGE_SERVER_NAME,
  ToolBridge,
  mcpInputSchema,
  mcpToolName,
  openaiToolsToMcpTools,
  toolResult,
} from '../src/mcp-bridge.mjs'
import {
  SHADOWABLE_NATIVE_TOOLS,
  acpLaunchArgs,
  clientIntent,
  isNativeToolShadowEnabled,
  nativeToolSettings,
  nativeToolShadow,
  toolIntent,
} from '../src/native-tools.mjs'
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

test('choosePermissionOption：优先 allow_once，其次 allow 类，否则返回 null（cancelled）', () => {
  assert.equal(
    choosePermissionOption([
      { optionId: 'proceed_always', kind: 'allow_always' },
      { optionId: 'proceed_once', kind: 'allow_once' },
      { optionId: 'cancel', kind: 'reject_once' },
    ]),
    'proceed_once',
  )
  assert.equal(
    choosePermissionOption([
      { optionId: 'allow_all', kind: 'allow_always' },
      { optionId: 'cancel', kind: 'reject_once' },
    ]),
    'allow_all',
  )
  assert.equal(choosePermissionOption([{ optionId: 'cancel', kind: 'reject_once' }]), null)
  assert.equal(choosePermissionOption([]), null)
  assert.equal(choosePermissionOption(undefined), null)
})

test('parseAcpModelDescription 与 modelsFromAcpCatalog：解析 Vision/倍率、保留 HTTP 元数据、ACP 描述不含纯对话限制', () => {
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
  assert.equal(models[0].contextWindow, 1_000_000)
  assert.ok(models[0].reasoningEfforts.high)
  assert.ok(models[1].description.includes(ACP_DESCRIPTION_NOTE))
  assert.equal(models[1].description.includes('不可见'), false)
  assert.deepEqual(models[1].input, ['text', 'image'])
  assert.equal(models[1].priceFactor, 0.5)
  assert.equal(magpieModel(models[1]).description, models[1].description)
  assert.equal(models[2].isFree, true)
  assert.equal(modelFromAcpEntry({ modelId: 'constructor' }), undefined)
})

test('modelsFromAcpCatalog：ACP-only 模型上下文取 chat 目录真值，existing 优先，缺失才回退 200k', () => {
  const models = modelsFromAcpCatalog([
    { modelId: 'dfmodel', name: 'DeepSeek-Flash', description: '' },
    { modelId: 'dmodel', name: 'DeepSeek-V4-Pro', description: '' },
    { modelId: 'unknown-model', name: 'Unknown', description: '' },
  ], { contextWindows: new Map([['dfmodel', 1_000_000], ['dmodel', 128_000]]) })
  assert.equal(models[0].contextWindow, 1_000_000)
  assert.equal(models[1].contextWindow, 128_000)
  assert.equal(models[2].contextWindow, 200_000)

  // existing（HTTP 目录 / BUILTIN_MODELS）优先于 chat 目录。
  const withExisting = modelsFromAcpCatalog([{ modelId: 'dfmodel', description: '' }], {
    existingModels: [{ id: 'dfmodel', contextWindow: 64_000 }],
    contextWindows: new Map([['dfmodel', 1_000_000]]),
  })
  assert.equal(withExisting[0].contextWindow, 64_000)

  // 普通对象与非法值都不影响兜底。
  assert.equal(modelFromAcpEntry({ modelId: 'dfmodel' }, { contextWindows: { dfmodel: 1_000_000 } }).contextWindow, 1_000_000)
  assert.equal(modelFromAcpEntry({ modelId: 'dfmodel' }, { contextWindows: { dfmodel: -5 } }).contextWindow, 200_000)
  assert.equal(modelFromAcpEntry({ modelId: 'dfmodel' }, { contextWindows: new Map() }).contextWindow, 200_000)
})

test('translateAcpUpdate：ACP tool_call / tool_call_update 通知忽略（工具走 MCP 桥接）', () => {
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

test('mcp-bridge：schema 映射、随机 token 路径鉴权、initialize / tools/list / tools/call', async () => {
  assert.equal(mcpToolName('my.tool/v1'), 'my_tool_v1')
  assert.deepEqual(mcpInputSchema(null), { type: 'object', properties: {}, additionalProperties: true })
  assert.deepEqual(mcpInputSchema({ type: 'string' }), { type: 'object', properties: {}, additionalProperties: true })
  assert.deepEqual(
    mcpInputSchema({ type: 'object', properties: { text: { type: 'string' } }, required: ['text'] }),
    { type: 'object', properties: { text: { type: 'string' } }, required: ['text'] },
  )
  assert.deepEqual(toolResult('hello'), { content: [{ type: 'text', text: 'hello' }] })

  const mapped = openaiToolsToMcpTools([
    {
      type: 'function',
      function: {
        name: 'echo_probe',
        description: 'Echo a string',
        parameters: { type: 'object', properties: { text: { type: 'string' } }, required: ['text'] },
      },
    },
    { type: 'function', function: { name: 'no_schema' } },
  ])
  assert.equal(mapped.length, 2)
  assert.deepEqual(mapped[0].inputSchema, { type: 'object', properties: { text: { type: 'string' } }, required: ['text'] })
  assert.deepEqual(mapped[1].inputSchema, { type: 'object', properties: {}, additionalProperties: true })

  let seenCall = null
  const bridge = new ToolBridge(async (name, args) => {
    seenCall = { name, args }
    return `ECHO:${args.text}`
  })
  bridge.setTools(mapped)
  await bridge.start()
  try {
    assert.equal(bridge.serverEntry.name, 'client-tools')
    assert.equal(bridge.serverEntry.type, 'http')
    assert.match(bridge.url, /^http:\/\/127\.0\.0\.1:\d+\/mcp\/[0-9a-f]{48}$/)

    // 错误路径返回 401。
    const badPath = await fetch(`http://127.0.0.1:${bridge.port}/mcp/wrong`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping' }),
    })
    assert.equal(badPath.status, 401)

    // GET 返回 405。
    const getRes = await fetch(bridge.url, { method: 'GET' })
    assert.equal(getRes.status, 405)

    // server/discover 等未知方法回 -32601。
    const discRes = await fetch(bridge.url, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 'p1', method: 'server/discover' }),
    })
    assert.equal((await discRes.json()).error.code, -32601)

    // initialize + notifications/initialized + tools/list + tools/call。
    const initRes = await fetch(bridge.url, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 0, method: 'initialize', params: {} }),
    })
    const initJson = await initRes.json()
    assert.equal(initJson.result.serverInfo.name, 'client-tools')

    const notifRes = await fetch(bridge.url, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }),
    })
    assert.equal(notifRes.status, 202)

    const listRes = await fetch(bridge.url, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }),
    })
    const listJson = await listRes.json()
    assert.deepEqual(listJson.result.tools.map((t) => t.name), ['echo_probe', 'no_schema'])

    const callRes = await fetch(bridge.url, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 2,
        method: 'tools/call',
        params: { name: 'echo_probe', arguments: { text: 'hello' } },
      }),
    })
    const callJson = await callRes.json()
    assert.deepEqual(seenCall, { name: 'echo_probe', args: { text: 'hello' } })
    assert.deepEqual(callJson.result, { content: [{ type: 'text', text: 'ECHO:hello' }] })
  } finally {
    await bridge.close()
  }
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

test('ACP 转发器（纯文本流式 + 无 options 权限请求）：ACP tool_call 通知不生成 OpenAI tool_calls，不伪造 reasoning_content', async () => {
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

test('ACP + MCP 完整工具回环（流式）：mcpServers 传递、request_permission 回 proceed_once、tools/call → tool_calls、回填续跑', async () => {
  let fakeRef = null
  let sessionMcpServers = null
  let permissionReply = null
  let mcpToolsListed = null
  let mcpToolAnswer = null

  const spawnImpl = () => {
    let promptId = null
    let mcpUrl = null
    fakeRef = makeFakeChild((msg, io) => {
      if (msg.method === 'initialize') {
        io.send({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1 } })
      } else if (msg.method === 'session/new') {
        sessionMcpServers = msg.params.mcpServers
        mcpUrl = sessionMcpServers?.[0]?.url
        io.send({ jsonrpc: '2.0', id: msg.id, result: { sessionId: 'sess-mcp', models: { currentModelId: 'auto' } } })
      } else if (msg.method === 'session/set_model') {
        io.send({ jsonrpc: '2.0', id: msg.id, result: {} })
      } else if (msg.method === 'session/prompt') {
        promptId = msg.id
        // 模拟 CLI 发起 session/request_permission，拿到批准后调本地 MCP server。
        io.send({
          jsonrpc: '2.0',
          id: 500,
          method: 'session/request_permission',
          params: {
            sessionId: 'sess-mcp',
            options: [
              { optionId: 'proceed_always', kind: 'allow_always' },
              { optionId: 'proceed_once', kind: 'allow_once' },
              { optionId: 'cancel', kind: 'reject_once' },
            ],
            toolCall: { title: 'Allow MCP tool client-tools/echo_probe?' },
          },
        })
      } else if (msg.id === 500 && !msg.method) {
        permissionReply = msg.result
        // 权限获批后，假 CLI 真的走 HTTP 调 ToolBridge 的 tools/list 与 tools/call。
        ;(async () => {
          const listRes = await fetch(mcpUrl, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }),
          })
          mcpToolsListed = (await listRes.json()).result.tools

          const callRes = await fetch(mcpUrl, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({
              jsonrpc: '2.0',
              id: 2,
              method: 'tools/call',
              params: { name: 'echo_probe', arguments: { text: 'hello-acp' } },
            }),
          })
          const callJson = await callRes.json()
          mcpToolAnswer = callJson.result.content[0].text

          io.send({
            jsonrpc: '2.0',
            method: 'session/update',
            params: {
              sessionId: 'sess-mcp',
              update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: `Final: ${mcpToolAnswer}` } },
            },
          })
          io.send({
            jsonrpc: '2.0',
            id: promptId,
            result: { stopReason: 'end_turn', usage: { inputTokens: 20, outputTokens: 8, totalTokens: 28 } },
          })
        })().catch((err) => {
          io.send({ jsonrpc: '2.0', id: promptId, error: { code: -32000, message: String(err) } })
        })
      }
    })
    return fakeRef.child
  }

  const tools = [
    {
      type: 'function',
      function: {
        name: 'echo_probe',
        description: 'Echo probe tool',
        parameters: { type: 'object', properties: { text: { type: 'string' } }, required: ['text'] },
      },
    },
  ]
  const forwarder = createAcpForwarder({ spawnImpl, logger: { info() {}, warn() {}, error() {}, debug() {} } })
  try {
    // 第一轮：触发工具调用，响应应返回 tool_calls 与 finish_reason=tool_calls。
    const res1 = await forwarder.chat({
      model: 'dmodel',
      stream: true,
      tools,
      messages: [{ role: 'user', content: 'Call echo_probe with hello-acp' }],
    })
    assert.equal(res1.status, 200)
    const frames1 = await readSse(res1)
    assert.equal(frames1.at(-1), '[DONE]')
    const chunks1 = frames1.filter((f) => f !== '[DONE]')
    const toolChunk = chunks1.find((c) => Array.isArray(c.choices[0].delta.tool_calls))
    assert.ok(toolChunk, '流式响应必须下发 delta.tool_calls')
    const tc = toolChunk.choices[0].delta.tool_calls[0]
    assert.equal(tc.type, 'function')
    assert.equal(tc.function.name, 'echo_probe')
    assert.deepEqual(JSON.parse(tc.function.arguments), { text: 'hello-acp' })
    assert.equal(chunks1.at(-1).choices[0].finish_reason, 'tool_calls')
    // 不应出现旧的“无法透传”提示。
    const text1 = chunks1.map((c) => c.choices[0].delta.content ?? '').join('')
    assert.equal(text1.includes('无法透传'), false)

    // 核对 mcpServers 与 permission 应答。
    assert.equal(sessionMcpServers.length, 1)
    assert.equal(sessionMcpServers[0].name, 'client-tools')
    assert.equal(sessionMcpServers[0].type, 'http')
    assert.deepEqual(permissionReply, { outcome: { outcome: 'selected', optionId: 'proceed_once' } })
    assert.deepEqual(mcpToolsListed.map((t) => t.name), ['echo_probe'])
    // 子进程此时仍在等待工具结果，不能提前杀掉。
    assert.equal(fakeRef.child.killed, false)

    // 第二轮：客户端回填 role=tool 结果，应唤醒挂起的 MCP tools/call 并继续输出最终答案。
    const res2 = await forwarder.chat({
      model: 'dmodel',
      stream: true,
      tools,
      messages: [
        { role: 'user', content: 'Call echo_probe with hello-acp' },
        { role: 'assistant', content: null, tool_calls: [{ id: tc.id, type: 'function', function: tc.function }] },
        { role: 'tool', tool_call_id: tc.id, content: 'ECHO-FROM-CLIENT: hello-acp' },
      ],
    })
    assert.equal(res2.status, 200)
    const frames2 = await readSse(res2)
    assert.equal(frames2.at(-1), '[DONE]')
    const chunks2 = frames2.filter((f) => f !== '[DONE]')
    assert.equal(chunks2.map((c) => c.choices[0].delta.content ?? '').join(''), 'Final: ECHO-FROM-CLIENT: hello-acp')
    assert.equal(chunks2.at(-1).choices[0].finish_reason, 'stop')
    assert.deepEqual(chunks2.at(-1).usage, { prompt_tokens: 20, completion_tokens: 8, total_tokens: 28 })
    assert.equal(mcpToolAnswer, 'ECHO-FROM-CLIENT: hello-acp')
    assert.equal(fakeRef.child.killed, true, '整轮结束后子进程必须被回收')
    assert.equal(forwarder.heldCalls.size, 0)
  } finally {
    forwarder.close()
  }
})

test('ACP + MCP 完整工具回环（非流式）：message.tool_calls 与回填续跑', async () => {
  let fakeRef = null
  const spawnImpl = () => {
    let mcpUrl = null
    fakeRef = makeFakeChild((msg, io) => {
      if (msg.method === 'initialize') io.send({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1 } })
      else if (msg.method === 'session/new') {
        mcpUrl = msg.params.mcpServers?.[0]?.url
        io.send({ jsonrpc: '2.0', id: msg.id, result: { sessionId: 's-agg', models: { currentModelId: 'dmodel' } } })
      } else if (msg.method === 'session/prompt') {
        const promptId = msg.id
        ;(async () => {
          const callRes = await fetch(mcpUrl, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({
              jsonrpc: '2.0',
              id: 1,
              method: 'tools/call',
              params: { name: 'echo_probe', arguments: { text: 'non-stream' } },
            }),
          })
          const text = (await callRes.json()).result.content[0].text
          io.send({
            jsonrpc: '2.0',
            method: 'session/update',
            params: { sessionId: 's-agg', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } } },
          })
          io.send({ jsonrpc: '2.0', id: promptId, result: { stopReason: 'end_turn', usage: { inputTokens: 4, outputTokens: 2, totalTokens: 6 } } })
        })()
      }
    })
    return fakeRef.child
  }

  const tools = [{ type: 'function', function: { name: 'echo_probe', parameters: { type: 'object', properties: { text: { type: 'string' } } } } }]
  const forwarder = createAcpForwarder({ spawnImpl, logger: { info() {}, warn() {}, error() {} } })
  try {
    const res1 = await forwarder.chat({
      model: 'dmodel',
      stream: false,
      tools,
      messages: [{ role: 'user', content: 'run probe' }],
    })
    const body1 = await res1.json()
    assert.equal(body1.choices[0].finish_reason, 'tool_calls')
    assert.equal(body1.choices[0].message.tool_calls.length, 1)
    const tc = body1.choices[0].message.tool_calls[0]
    assert.equal(tc.function.name, 'echo_probe')
    assert.deepEqual(JSON.parse(tc.function.arguments), { text: 'non-stream' })

    const res2 = await forwarder.chat({
      model: 'dmodel',
      stream: false,
      tools,
      messages: [
        { role: 'user', content: 'run probe' },
        { role: 'assistant', content: null, tool_calls: [tc] },
        { role: 'tool', tool_call_id: tc.id, content: 'ECHO:non-stream' },
      ],
    })
    const body2 = await res2.json()
    assert.equal(body2.choices[0].finish_reason, 'stop')
    assert.equal(body2.choices[0].message.content, 'ECHO:non-stream')
    assert.equal(fakeRef.child.killed, true)
  } finally {
    forwarder.close()
  }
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

test('native-tools：同意图匹配、不同意图不注入、allow 开关与不带 tools 时不注入、--settings JSON 结构正确', () => {
  assert.equal(BRIDGE_SERVER_NAME, 'client-tools')
  assert.equal(BRIDGE_MCP_PREFIX, 'mcp__client-tools__')
  assert.deepEqual(SHADOWABLE_NATIVE_TOOLS, ['Read', 'Write', 'Edit', 'MultiEdit', 'Bash', 'Glob', 'Grep', 'WebFetch', 'WebSearch'])
  assert.equal(toolIntent('read_file'), 'read')
  assert.equal(clientIntent('shell'), 'bash')

  // 同意图匹配（read_file→Read、shell→Bash、write_text→Write、grep→Grep），不同意图（echo_probe / run_command）不匹配。
  const shadow = nativeToolShadow([
    { name: 'read_file' },
    { name: 'shell' },
    { name: 'write_text' },
    { name: 'grep' },
    { name: 'echo_probe' },
    { name: 'run_command' },
  ])
  assert.deepEqual(shadow, [
    { native: 'Read', client: 'read_file' },
    { native: 'Write', client: 'write_text' },
    { native: 'Bash', client: 'shell' },
    { native: 'Grep', client: 'grep' },
  ])

  // 生成的 --settings JSON 结构正确：hooks.PreToolUse[].matcher + deny + 指向 mcp__client-tools__<tool>。
  const settingsStr = nativeToolSettings(shadow)
  assert.ok(settingsStr)
  const parsed = JSON.parse(settingsStr)
  assert.ok(Array.isArray(parsed.hooks?.PreToolUse))
  assert.equal(parsed.hooks.PreToolUse.length, 4)
  const bashRule = parsed.hooks.PreToolUse.find((r) => r.matcher === 'Bash')
  assert.ok(bashRule)
  assert.equal(bashRule.hooks[0].type, 'command')
  assert.match(bashRule.hooks[0].command, /permissionDecision.*deny/)
  assert.match(bashRule.hooks[0].command, /mcp__client-tools__shell/)

  // 不带 tools 时不注入 --settings。
  assert.deepEqual(acpLaunchArgs({ tools: [] }), ['--acp'])

  // 不同意图工具（echo_probe / run_command）不注入 --settings。
  assert.deepEqual(acpLaunchArgs({ tools: [{ name: 'echo_probe' }, { name: 'run_command' }] }), ['--acp'])

  // 带 MAGPIE_QWEN_ACP_NATIVE_TOOLS=allow 时不注入 --settings。
  assert.equal(isNativeToolShadowEnabled({ MAGPIE_QWEN_ACP_NATIVE_TOOLS: 'allow' }), false)
  assert.equal(isNativeToolShadowEnabled({}), true)
  assert.deepEqual(
    acpLaunchArgs({ tools: [{ name: 'bash' }], env: { MAGPIE_QWEN_ACP_NATIVE_TOOLS: 'allow' } }),
    ['--acp'],
  )

  // 默认开启且存在同意图工具时注入 --settings <json>。
  const args = acpLaunchArgs({ tools: [{ name: 'bash' }], env: {} })
  assert.equal(args[0], '--acp')
  assert.equal(args[1], '--settings')
  const injected = JSON.parse(args[2])
  assert.equal(injected.hooks.PreToolUse[0].matcher, 'Bash')
  assert.match(injected.hooks.PreToolUse[0].hooks[0].command, /mcp__client-tools__bash/)
})

test('ACP 转发器启动参数：openTurn 显式带 --model <原生 id>，与 --settings / allow 开关组合不重复不冲突', async () => {
  const spawnedArgs = []
  const spawnImpl = (_bin, args) => {
    spawnedArgs.push(args)
    const { child } = makeFakeChild((msg, io) => {
      if (msg.method === 'initialize') io.send({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1 } })
      else if (msg.method === 'session/new') io.send({ jsonrpc: '2.0', id: msg.id, result: { sessionId: 's-args', models: { currentModelId: 'dmodel' } } })
      else if (msg.method === 'session/prompt') io.send({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn', usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 } } })
    })
    return child
  }

  const fw1 = createAcpForwarder({ spawnImpl, env: {}, logger: { info() {}, warn() {}, error() {} } })
  await fw1.chat({
    model: 'qwen4-qoder/dmodel',
    stream: false,
    tools: [{ type: 'function', function: { name: 'bash', parameters: { type: 'object', properties: { command: { type: 'string' } } } } }],
    messages: [{ role: 'user', content: 'hi' }],
  })
  await fw1.chat({ model: 'dmodel', stream: false, messages: [{ role: 'user', content: 'hi' }] })

  const fwAllow = createAcpForwarder({
    spawnImpl,
    env: { MAGPIE_QWEN_ACP_NATIVE_TOOLS: 'allow' },
    logger: { info() {}, warn() {}, error() {} },
  })
  await fwAllow.chat({
    model: 'dmodel',
    stream: false,
    tools: [{ type: 'function', function: { name: 'bash', parameters: { type: 'object', properties: { command: { type: 'string' } } } } }],
    messages: [{ role: 'user', content: 'hi' }],
  })

  assert.equal(spawnedArgs.length, 3)
  assert.equal(spawnedArgs[0][0], '--acp')
  assert.equal(spawnedArgs[0][1], '--model')
  assert.equal(spawnedArgs[0][2], 'dmodel')
  assert.equal(spawnedArgs[0][3], '--settings')
  assert.equal(JSON.parse(spawnedArgs[0][4]).hooks.PreToolUse[0].matcher, 'Bash')
  assert.deepEqual(spawnedArgs[1], ['--acp', '--model', 'dmodel'])
  assert.deepEqual(spawnedArgs[2], ['--acp', '--model', 'dmodel'])

  // acpLaunchArgs 不重复注入 --model，且拒绝自定义 provider 模型 id。
  assert.deepEqual(
    acpLaunchArgs({ baseArgs: ['--acp', '--model', 'preset'], model: 'dmodel' }),
    ['--acp', '--model', 'preset'],
  )
  assert.deepEqual(
    acpLaunchArgs({ baseArgs: ['--acp', '-m', 'preset'], model: 'dmodel' }),
    ['--acp', '-m', 'preset'],
  )
  assert.throws(() => acpLaunchArgs({ model: 'magpie/group/gemini' }), /自定义 provider 模型/)

  // openTurn 绝不把 magpie/* 自定义模型 id 传给 CLI（直接 400 拒绝，不 spawn 子进程）。
  const beforeCount = spawnedArgs.length
  const customRes1 = await fw1.chat({ model: 'magpie/group/gemini', stream: false, messages: [{ role: 'user', content: 'hi' }] })
  const customRes2 = await fw1.chat({ model: 'qwen4-qoder/magpie/group/gemini', stream: false, messages: [{ role: 'user', content: 'hi' }] })
  assert.equal(customRes1.status, 400)
  assert.equal(customRes2.status, 400)
  assert.equal(spawnedArgs.length, beforeCount)
})

test('ACP 目录发现：启动带原生探测 --model，过滤自定义 provider 条目，不可用时按序降级并记录原因', async () => {
  assert.equal(typeof acp.acpCatalogProbeModels, 'function', '应导出 acpCatalogProbeModels')
  const defaultProbes = acp.acpCatalogProbeModels()
  assert.deepEqual(defaultProbes, ['qmodel_latest', 'qmodel_38max', 'qfmodel'])
  assert.deepEqual(
    acp.acpCatalogProbeModels([{ id: 'qfmodel' }, { id: 'magpie/group/gemini' }, { id: 'qmodel_latest' }]),
    ['qmodel_latest', 'qfmodel', 'qmodel_38max'],
  )

  // 1. 过滤 availableModels 里的 magpie/* 自定义模型，并验证首次探测带 --model qmodel_latest。
  const firstRunArgs = []
  const filtered = await fetchAcpModels({
    contextWindows: new Map([['dfmodel', 1_000_000]]),
    spawnImpl: (_bin, args) => {
      firstRunArgs.push(args)
      const { child } = makeFakeChild((msg, io) => {
        if (msg.method === 'initialize') io.send({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1 } })
        else if (msg.method === 'session/new') {
          io.send({
            jsonrpc: '2.0',
            id: msg.id,
            result: {
              sessionId: 's-cat-1',
              models: {
                availableModels: [
                  { modelId: 'qmodel_latest', name: 'Qwen4-Max', description: 'Reasoning · Vision · 0.40x Credit' },
                  { modelId: 'dfmodel', name: 'DeepSeek-Flash', description: 'Reasoning · 0.20x Credit' },
                  { modelId: 'magpie/group/gemini', name: 'Gemini4家族', description: 'Reasoning · Vision' },
                ],
              },
            },
          })
        }
      })
      return child
    },
  })
  assert.deepEqual(firstRunArgs, [['--acp', '--model', 'qmodel_latest']])
  assert.deepEqual(filtered.map((m) => m.id), ['qmodel_latest', 'dfmodel'])
  assert.equal(filtered.find((m) => m.id === 'dfmodel').contextWindow, 1_000_000)

  // 2. 首选探测模型在当前账号/地域不可用时，记录原因并降级到备用原生 id。
  const fallbackArgs = []
  const fallbackWarns = []
  const recovered = await fetchAcpModels({
    logger: { warn: (msg) => fallbackWarns.push(msg) },
    spawnImpl: (_bin, args) => {
      fallbackArgs.push(args)
      const modelIdx = args.indexOf('--model')
      const chosen = modelIdx >= 0 ? args[modelIdx + 1] : null
      const { child } = makeFakeChild((msg, io) => {
        if (msg.method === 'initialize') io.send({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1 } })
        else if (msg.method === 'session/new') {
          if (chosen === 'qmodel_latest') {
            io.send({
              jsonrpc: '2.0',
              id: msg.id,
              error: { code: 500, message: 'Custom Provider access is not allowed for the current account.' },
            })
          } else {
            io.send({
              jsonrpc: '2.0',
              id: msg.id,
              result: {
                sessionId: 's-cat-2',
                models: { availableModels: [{ modelId: 'dfmodel', name: 'DeepSeek-Flash', description: '' }] },
              },
            })
          }
        }
      })
      return child
    },
  })
  assert.deepEqual(fallbackArgs, [
    ['--acp', '--model', 'qmodel_latest'],
    ['--acp', '--model', 'qmodel_38max'],
  ])
  assert.equal(recovered.map((m) => m.id).join(','), 'dfmodel')
  assert.equal(fallbackWarns.length, 1)
  assert.match(fallbackWarns[0], /qmodel_latest/)
  assert.match(fallbackWarns[0], /qmodel_38max/)

  // 3. 所有候选探测模型均失败时，最终降级到不带 --model 并记录每次原因。
  const noModelArgs = []
  const noModelWarns = []
  const bareOk = await fetchAcpModels({
    probeModels: ['qmodel_latest', 'qfmodel'],
    logger: { warn: (msg) => noModelWarns.push(msg) },
    spawnImpl: (_bin, args) => {
      noModelArgs.push(args)
      const hasModel = args.includes('--model')
      const { child } = makeFakeChild((msg, io) => {
        if (msg.method === 'initialize') io.send({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1 } })
        else if (msg.method === 'session/new') {
          if (hasModel) {
            io.send({ jsonrpc: '2.0', id: msg.id, error: { code: 500, message: 'probe rejected' } })
          } else {
            io.send({
              jsonrpc: '2.0',
              id: msg.id,
              result: {
                sessionId: 's-cat-3',
                models: { availableModels: [{ modelId: 'dmodel', name: 'DeepSeek-V4-Pro', description: '' }] },
              },
            })
          }
        }
      })
      return child
    },
  })
  assert.deepEqual(noModelArgs, [
    ['--acp', '--model', 'qmodel_latest'],
    ['--acp', '--model', 'qfmodel'],
    ['--acp'],
  ])
  assert.deepEqual(bareOk.map((m) => m.id), ['dmodel'])
  assert.equal(noModelWarns.length, 2)
  assert.match(noModelWarns[1], /不带 --model/)

  // 4. refreshAcpCatalog 路径也会向子进程传递 --model <原生探测 id>。
  const refreshArgs = []
  const refreshResult = await _internal.refreshAcpCatalog(
    {
      personalToken: 'pt-demo',
      region: 'cn',
      async getAccessToken() {
        return 'jt-cn'
      },
    },
    {
      force: true,
      enabled: true,
      baseEnv: {},
      spawnImpl: (_bin, args) => {
        refreshArgs.push(args)
        const { child } = makeFakeChild((msg, io) => {
          if (msg.method === 'initialize') io.send({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1 } })
          else if (msg.method === 'session/new') {
            io.send({
              jsonrpc: '2.0',
              id: msg.id,
              result: {
                sessionId: 's-refresh',
                models: { availableModels: [{ modelId: 'dfmodel', name: 'DeepSeek-Flash', description: '' }] },
              },
            })
          }
        })
        return child
      },
      logger: { warn() {} },
    },
  )
  assert.deepEqual(refreshArgs, [['--acp', '--model', 'qmodel_latest']])
  assert.deepEqual(refreshResult?.map((m) => m.id), ['dfmodel'])

  // 5. spawn / initialize 失败时直接报错，不做无效重试。
  let failSpawns = 0
  await assert.rejects(
    () => fetchAcpModels({
      spawnImpl: () => {
        failSpawns += 1
        throw new Error('spawn qodercli ENOENT')
      },
      logger: { warn() {} },
    }),
    /ENOENT/,
  )
  assert.equal(failSpawns, 1)
})
