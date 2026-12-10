/**
 * ACP 通道 native 工具遮蔽（对齐 magpie-codebuddy-cli）：
 *
 * 当客户端请求自带 `tools` 时，把与客户端工具同意图的 qodercli 内置工具
 * （Bash / Read / Write / Edit / MultiEdit / Glob / Grep / WebFetch / WebSearch）
 * 通过 `--settings` 注入 `hooks.PreToolUse` deny hook，引导模型改用
 * `mcp__client-tools__<clientTool>`，避免 CLI 绕过调用方直接执行本地命令或读写文件。
 *
 * 实测确认（qodercli 1.1.106）：`--settings <json>` 会与用户 `~/.qoder/settings.json`
 * 中的 `hooks.PreToolUse` 合并执行，不会覆盖用户的已有 hook。
 *
 * 设置环境变量 `MAGPIE_QWEN_ACP_NATIVE_TOOLS=allow` 可关闭此遮蔽。
 */
import { BRIDGE_MCP_PREFIX, mcpToolName } from './mcp-bridge.mjs'
import { isCustomProviderModel } from './models.mjs'

/** 允许被客户端同意图工具遮蔽的 qodercli 内置工具。 */
export const SHADOWABLE_NATIVE_TOOLS = [
  'Read',
  'Write',
  'Edit',
  'MultiEdit',
  'Bash',
  'Glob',
  'Grep',
  'WebFetch',
  'WebSearch',
]

/** 把工具名归一成意图键（例如 `read_file` 与 `Read` 同为 `read`）。 */
export function toolIntent(name) {
  return String(name ?? '')
    .toLowerCase()
    .replace(/[^a-z0-9]/g, '')
    .replace(/(files?|paths?|text|contents)$/, '')
}

/** 明确的客户端别名（例如 `shell` 等价于 `bash`，但 `run_command` 不做模糊猜测）。 */
const CLIENT_INTENT_ALIASES = new Map([['shell', 'bash']])

/** 计算客户端工具的规范意图。 */
export function clientIntent(name) {
  const intent = toolIntent(name)
  return CLIENT_INTENT_ALIASES.get(intent) ?? intent
}

/** 是否启用 ACP native 工具遮蔽（`MAGPIE_QWEN_ACP_NATIVE_TOOLS=allow` 时关闭）。 */
export function isNativeToolShadowEnabled(env = process.env) {
  return String(env?.MAGPIE_QWEN_ACP_NATIVE_TOOLS ?? '').trim().toLowerCase() !== 'allow'
}

/**
 * 找出本次请求客户端工具中与 `SHADOWABLE_NATIVE_TOOLS` 同意图的配对列表。
 * 只做精确意图匹配，避免遮蔽掉客户端并未提供替代品的工具。
 * @param {Array<{ name?: string }>} tools
 * @returns {Array<{ native: string, client: string }>}
 */
export function nativeToolShadow(tools) {
  const byIntent = new Map()
  for (const tool of Array.isArray(tools) ? tools : []) {
    if (typeof tool?.name !== 'string' || !tool.name) continue
    const intent = clientIntent(tool.name)
    if (!byIntent.has(intent)) byIntent.set(intent, tool.name)
  }
  const shadow = []
  for (const native of SHADOWABLE_NATIVE_TOOLS) {
    const client = byIntent.get(toolIntent(native))
    if (client) shadow.push({ native, client })
  }
  return shadow
}

/**
 * 生成传给 `qodercli --acp --settings <json>` 的 `hooks.PreToolUse` 配置串。
 * 无需要遮蔽的工具时返回空字符串。
 * @param {Array<{ native: string, client: string }>} shadow
 * @returns {string}
 */
export function nativeToolSettings(shadow) {
  if (!Array.isArray(shadow) || shadow.length === 0) return ''
  const hooks = shadow.map(({ native, client }) => {
    const mcpName = mcpToolName(client)
    const payload = JSON.stringify({
      hookSpecificOutput: {
        hookEventName: 'PreToolUse',
        permissionDecision: 'deny',
        permissionDecisionReason:
          `${native} is not available in this session: the client provides its own tools. `
          + `Use ${BRIDGE_MCP_PREFIX}${mcpName} instead.`,
      },
    })
    const escaped = payload.replace(/'/g, "'\\''")
    return {
      matcher: native,
      hooks: [{
        type: 'command',
        command: `printf '%s' '${escaped}'`,
      }],
    }
  })
  return JSON.stringify({ hooks: { PreToolUse: hooks } })
}

/** 检查参数列表里是否已经显式带了 `--model` 或 `-m`，避免重复注入冲突。 */
export function hasModelFlag(args) {
  if (!Array.isArray(args)) return false
  return args.some((arg) => {
    const text = String(arg ?? '').trim()
    return text === '--model' || text === '-m' || text.startsWith('--model=') || text.startsWith('-m=')
  })
}

/**
 * 组装 `qodercli` 启动参数：
 * - 传入原生 `model` 时注入 `--model <model>`（若 `baseArgs` 已有 `--model`/`-m` 则不重复）；
 * - 拒绝 `magpie/*` 等自定义 provider 模型 id，防止 CLI 自环回本地网关；
 * - 仅在本次请求带 `tools`、未设置 `MAGPIE_QWEN_ACP_NATIVE_TOOLS=allow` 且存在同意图匹配时注入 `--settings`。
 * @param {{ baseArgs?: string[], model?: string, tools?: Array<{ name?: string }>, env?: Record<string, string | undefined> }} [options]
 * @returns {string[]}
 */
export function acpLaunchArgs({ baseArgs = ['--acp'], model = '', tools = [], env = process.env } = {}) {
  const args = [...baseArgs]
  const normalizedModel = typeof model === 'string' ? model.trim() : ''
  if (normalizedModel) {
    if (isCustomProviderModel(normalizedModel)) {
      throw new Error(`拒绝把自定义 provider 模型 ${normalizedModel} 传给 qodercli --model`)
    }
    if (!hasModelFlag(args)) args.push('--model', normalizedModel)
  }
  if (!Array.isArray(tools) || tools.length === 0) return args
  if (!isNativeToolShadowEnabled(env)) return args
  const settings = nativeToolSettings(nativeToolShadow(tools))
  if (settings) args.push('--settings', settings)
  return args
}
