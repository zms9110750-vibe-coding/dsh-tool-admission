/**
 * 子代理准入的两个模型可见面：
 *
 * - `delegate(name, prompt)`：只派发**已登记规则**的名字；内部走 `ctx.subagents.startActivation`，
 *   并在调用前预占 `childId`，让规则层能在 `agent/created` 里严格按 childId 完成绑定。
 *   原生 `subagent` 工具保留不动。
 * - `list_agents` 的结果增强：只对**调用方**（非子代理）追加「已命中 / 等待使用」两段文本，
 *   不改工具 schema，也不碰其它工具的结果。
 */

import { randomUUID } from 'node:crypto'
import type { ContentBlock } from '@deepseek-ai/dsh-llm'
import type { JsonSchemaNode, ToolDefinition, ToolRunContext } from '@deepseek-ai/dsh-tools'
import type { ConfigView } from '../registry/types.js'
import type { SubagentRuleRecord } from '../storage/schema.js'
import type { SubagentRuleView, SubagentsLike } from './rules.js'

const DELEGATE = 'delegate'
const LIST_AGENTS = 'list_agents'

// ── 参数校验 ─────────────────────────────────────────────────────────────

type JsonRecord = Record<string, unknown>

function plainRecord(args: unknown): JsonRecord {
  if (args === undefined || args === null) return {}
  if (typeof args !== 'object' || Array.isArray(args)) {
    throw new Error(`${DELEGATE} 的参数必须是一个对象。`)
  }
  return args as JsonRecord
}

function nonEmptyString(record: JsonRecord, key: string): string {
  const value = record[key]
  if (typeof value !== 'string' || value.trim() === '') {
    throw new Error(`${DELEGATE} 的参数「${key}」必须是非空字符串。`)
  }
  return value
}

function parseDelegateArgs(args: unknown): { readonly name: string; readonly prompt: string } {
  const record = plainRecord(args)
  for (const key of Object.keys(record)) {
    if (key !== 'name' && key !== 'prompt') {
      throw new Error(`${DELEGATE} 不接受参数「${key}」；只接受 name 与 prompt。`)
    }
  }
  return { name: nonEmptyString(record, 'name'), prompt: nonEmptyString(record, 'prompt') }
}

// ── `delegate` 工具 ──────────────────────────────────────────────────────

const DELEGATE_PARAMETERS: Record<string, unknown> = {
  type: 'object',
  additionalProperties: false,
  required: ['name', 'prompt'],
  properties: {
    name: {
      type: 'string',
      description:
        '要派发的子代理名字。必须先登记规则：1-32 位小写字母/数字/连字符、字母开头、不能是 lead。',
    },
    prompt: {
      type: 'string',
      description: '子代理的完整初始任务。它不共享当前会话的上下文，所以要把需要的信息写全。',
    },
  },
}

const DELEGATE_OUTPUT: JsonSchemaNode = {
  type: 'object',
  additionalProperties: false,
  required: ['kind', 'name'],
  properties: {
    kind: { type: 'string', const: 'activation' },
    name: { type: 'string' },
  },
}

/** 规则层在工具执行时的最小面。 */
export interface DelegateRulePort {
  get(name: string): SubagentRuleRecord | undefined
  reserve(childId: string, name: string): void
  release(childId: string): void
}

/** 注册与执行只需要 `tools.register` 与按服务名取宿主服务。 */
export interface DelegateToolContext {
  readonly tools?: { register?(definition: ToolDefinition): () => void }
  get(name: string): unknown
}

/** `startActivation` 只声明本层用到的字段；真实现由 `@deepseek-ai/dsh-subagent` 提供。 */
export interface DelegateSubagents {
  getProvider?(name: string): unknown
  startActivation(request: {
    readonly provider: string
    readonly childId: string
    readonly label: string
    readonly name: string
    readonly prompt: readonly ContentBlock[]
    readonly parent: unknown
    readonly signal: AbortSignal
    readonly delivery: 'parent'
  }): Promise<{ readonly name: string }>
}

export function createDelegateTool(
  rules: DelegateRulePort,
  ctx: DelegateToolContext,
  provider: string,
): ToolDefinition {
  return {
    name: DELEGATE,
    description:
      '把任务派发给一个已登记准入规则的子代理。名字必须已在「子代理规则」里登记，否则拒绝派发、'
      + '不创建子代理。启动后立即返回 started subagent <name>；结果由运行时自动投递。',
    parameters: DELEGATE_PARAMETERS,
    output: {
      schema: DELEGATE_OUTPUT,
      render: (_args, value) => {
        const name = (value as { name?: unknown }).name
        return [{ type: 'text', text: `started subagent ${typeof name === 'string' ? name : ''}` }]
      },
    },
    isConcurrencySafe: () => true,
    async execute(args, exec) {
      const parsed = parseDelegateArgs(args)
      // 「先登记再派」是硬约束：没有规则就报错，绝不偷偷起一个不受约束的子代理。
      if (rules.get(parsed.name) === undefined) {
        throw new Error(
          `没有登记名为「${parsed.name}」的子代理规则；先在「子代理规则」里登记名字与准入配置，再派发。`,
        )
      }
      const parent = exec.agent
      if (parent === undefined) {
        throw new Error(`${DELEGATE} 需要调用它的 agent（exec.agent 为空）。`)
      }
      const subagents = ctx.get('subagents') as DelegateSubagents | undefined
      if (typeof subagents?.startActivation !== 'function') {
        throw new Error('宿主没有 subagents 服务，无法派发子代理。')
      }
      if (typeof subagents.getProvider === 'function' && subagents.getProvider(provider) === undefined) {
        throw new Error(`没有名为「${provider}」的 subagent provider；检查插件配置 subagentProvider。`)
      }

      // 预占 childId：`agent/created` 里按它把名字/规则精确对上，绑定严格先于首次工具调用。
      const childId = randomUUID()
      rules.reserve(childId, parsed.name)
      try {
        const started = await subagents.startActivation({
          provider,
          childId,
          label: parsed.name,
          name: parsed.name,
          prompt: [{ type: 'text', text: parsed.prompt }],
          parent,
          signal: exec.signal,
          delivery: 'parent',
        })
        return { kind: 'activation' as const, name: started.name }
      } finally {
        rules.release(childId)
      }
    },
  } satisfies ToolDefinition
}

/** 全局注册 `delegate`；调用方（主入口）用自己的 effect 管卸载。 */
export function registerDelegateTool(
  ctx: DelegateToolContext,
  rules: DelegateRulePort,
  provider: string,
): () => void {
  const tools = ctx.tools
  const register = tools?.register
  if (typeof register !== 'function') {
    throw new Error('registerDelegateTool 需要一个带 tools 服务的 Host 上下文（缺 ctx.tools）')
  }
  return register.call(tools, createDelegateTool(rules, ctx, provider))
}

// ── `list_agents` 结果增强 ───────────────────────────────────────────────

/** `tools/post-execute` 里本层用到的字段。 */
export interface PostExecuteExec {
  readonly name?: unknown
  readonly agent?: {
    readonly session?: { readonly header?: { readonly origin?: unknown } }
  }
}

export interface PostExecuteResult {
  readonly content?: readonly ContentBlock[]
  readonly isError?: unknown
}

/** 只声明 `accept`/`block`：本层要么原样透传，要么追加文本后接受。 */
export type PostExecuteDecision =
  | {
    readonly kind: 'accept'
    readonly content?: readonly ContentBlock[]
    readonly additionalContexts?: readonly unknown[]
  }
  | { readonly kind: 'block'; readonly feedback: readonly ContentBlock[] }

/** `list_agents` 增强需要的宿主表面。 */
export interface ListAgentsNoticeContext {
  on(
    event: 'tools/post-execute',
    listener: (
      exec: PostExecuteExec,
      result: PostExecuteResult,
      next: () => Promise<unknown>,
    ) => Promise<unknown>,
  ): () => void
}

/** 规则视图 → 一行里的配置文字。 */
function configText(rule: SubagentRuleView, configs: readonly ConfigView[]): string {
  if (rule.config === null) return '未激活        （规则存在，config 为 null）'
  const found = configs.find((view) => view.key === rule.config)
  return found?.display ?? rule.config
}

/** 生成追加给模型的文本；没有规则时返回 undefined（不加噪声）。 */
export function renderRulesNotice(
  rules: readonly SubagentRuleView[],
  configs: readonly ConfigView[],
): string | undefined {
  if (rules.length === 0) return undefined
  const hit = rules.filter((rule) => rule.online > 0)
  const waiting = rules.filter((rule) => rule.online === 0)
  const lines: string[] = ['子代理准入规则：']
  const section = (title: string, items: readonly SubagentRuleView[], waitingSection: boolean): void => {
    lines.push(`  ${title}：`)
    if (items.length === 0) {
      lines.push('    （无）')
      return
    }
    for (const rule of items) {
      const suffix = waitingSection ? '          （规则已登记，暂无同名子代理）' : ''
      lines.push(`    ${rule.name.padEnd(12)} → ${configText(rule, configs)}${suffix}`)
    }
  }
  section('已命中', hit, false)
  section('等待使用', waiting, true)
  return lines.join('\n')
}

/**
 * 挂 `tools/post-execute`：只在工具名是 `list_agents` 且调用方不是子代理时，把规则文本
 * 追加到结果内容末尾。其它工具、其它调用方原样交给后续监听器。
 */
export function installListAgentsNotice(
  ctx: ListAgentsNoticeContext,
  rules: { list(): readonly SubagentRuleView[] },
  configs: () => readonly ConfigView[],
): () => void {
  return ctx.on('tools/post-execute', async (exec, result, next) => {
    // 必须先走完后续监听器：waterfall 里不调 next() 等于否决，调用两次会抛错。
    const decision = (await next()) as PostExecuteDecision
    try {
      if (exec?.name !== LIST_AGENTS) return decision
      // 子代理自己的 `list_agents` 不追加：避免递归噪声。判断不到也按"不是子代理"处理。
      if (exec.agent?.session?.header?.origin === 'subagent') return decision
      // 被拦截的结果不追加：那段文本是"给调用方看的规则说明"，塞进错误结果只会更乱。
      if (decision.kind !== 'accept') return decision

      const text = renderRulesNotice(rules.list(), configs())
      if (text === undefined) return decision
      const base = decision.content ?? result.content ?? []
      return { ...decision, content: [...base, { type: 'text', text }] }
    } catch {
      // 增强失败一律退回原结果：列表工具本身不能被这段附带信息搞坏。
      return decision
    }
  })
}
