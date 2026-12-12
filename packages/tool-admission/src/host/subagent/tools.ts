/**
 * 子代理准入的两个模型可见面：
 *
 * - `delegate({ rules })`：**只定义规则**（不派发子代理）。一次 upsert 多条
 *   `名字 → 「组/配置」| null`；全部校验通过才落库，返回写后的整张规则表。
 *   子代理的派发仍然由原生 `subagent` 工具负责。
 * - `list_agents` 的结果增强：只对**调用方**（非子代理）追加「已命中 / 等待使用」两段文本，
 *   不改工具 schema，也不碰其它工具的结果。
 */

import type { ContentBlock } from '@deepseek-ai/dsh-llm'
import type { JsonSchemaNode, ToolDefinition } from '@deepseek-ai/dsh-tools'
import type { ConfigView } from '../registry/types.js'
import type { SubagentRuleDraft, SubagentRuleView } from './rules.js'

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

/**
 * `{ rules: { 名字: "组/配置" | null } }` → 草稿列表。
 * 名字/配置的合法性由规则层统一校验（整批校验通过才写）。
 */
function parseRulesTable(args: unknown): SubagentRuleDraft[] {
  const record = plainRecord(args)
  for (const key of Object.keys(record)) {
    if (key !== 'rules') {
      throw new Error(`${DELEGATE} 不接受参数「${key}」；只接受 rules。`)
    }
  }
  const table = record['rules']
  if (typeof table !== 'object' || table === null || Array.isArray(table)) {
    throw new Error(`${DELEGATE} 的参数「rules」必须是对象：{ 名字: "组/配置" | null }。`)
  }
  const entries: SubagentRuleDraft[] = []
  for (const [name, value] of Object.entries(table as Record<string, unknown>)) {
    if (value !== null && typeof value !== 'string') {
      throw new Error(`${DELEGATE} 的 rules「${name}」的值必须是「组/配置」字符串或 null。`)
    }
    entries.push({ name, config: value })
  }
  return entries
}

// ── `delegate` 工具 ──────────────────────────────────────────────────────

const DELEGATE_PARAMETERS: Record<string, unknown> = {
  type: 'object',
  additionalProperties: false,
  required: ['rules'],
  properties: {
    rules: {
      type: 'object',
      additionalProperties: true,
      description:
        '整张规则表：键是子代理名字（1-32 位小写字母/数字/连字符、字母开头、不能是 lead），'
        + '值是「组/配置」或 null（登记但不激活）。只 upsert 这里给出的名字，不会删除其它规则。',
    },
  },
}

const NULLABLE_STRING: JsonSchemaNode = {
  oneOf: [{ type: 'string' }, { type: 'null' }],
}

const RULE_VIEW_SCHEMA: JsonSchemaNode = {
  type: 'object',
  additionalProperties: false,
  required: ['name', 'config', 'note', 'updated_at', 'online'],
  properties: {
    name: { type: 'string' },
    config: NULLABLE_STRING,
    note: NULLABLE_STRING,
    updated_at: { type: 'string' },
    online: { type: 'integer' },
  },
}

const DELEGATE_OUTPUT: JsonSchemaNode = {
  type: 'object',
  additionalProperties: false,
  required: ['rules'],
  properties: {
    rules: { type: 'array', items: RULE_VIEW_SCHEMA },
  },
}

/** 规则层在工具执行时的最小面。 */
export interface DelegateRulePort {
  list(): readonly SubagentRuleView[]
  setAll(entries: readonly SubagentRuleDraft[]): Promise<readonly SubagentRuleView[]>
}

/** 注册只需要 `tools.register`。 */
export interface DelegateToolContext {
  readonly tools?: { register?(definition: ToolDefinition): () => void }
}

function renderRulesTable(rules: readonly SubagentRuleView[]): string {
  if (rules.length === 0) return '子代理规则：空'
  const lines = [`子代理规则（${rules.length}）：`]
  for (const rule of rules) {
    lines.push(`  ${rule.name.padEnd(12)} → ${rule.config ?? '未激活'}`)
  }
  return lines.join('\n')
}

export function createDelegateTool(rules: DelegateRulePort): ToolDefinition {
  return {
    name: DELEGATE,
    description:
      '定义子代理准入规则：把「子代理名字 → 准入配置」一次写进规则表。只写这里给出的名字（upsert），'
      + '不会删除其它规则；名字或配置不合法会整体拒绝、不写半张。值写 null 表示该名字登记但不激活。'
      + '本工具不派发子代理——派发仍用原生 subagent 工具。',
    parameters: DELEGATE_PARAMETERS,
    output: {
      schema: DELEGATE_OUTPUT,
      render: (_args, value) => [
        {
          type: 'text',
          text: renderRulesTable((value as unknown as { rules: readonly SubagentRuleView[] }).rules),
        },
      ],
    },
    isConcurrencySafe: () => false,
    async execute(args, exec) {
      // 设计「不做子代理自己改自己的规则」：子代理会话一律拒绝。
      if (exec.agent?.session?.header?.origin === 'subagent') {
        throw new Error('子 AI 不能修改子代理规则：只有主 agent 可以改。')
      }
      const entries = parseRulesTable(args)
      const written = await rules.setAll(entries)
      return { rules: written }
    },
  } satisfies ToolDefinition
}

/** 全局注册 `delegate`；调用方（主入口）用自己的 effect 管卸载。 */
export function registerDelegateTool(
  ctx: DelegateToolContext,
  rules: DelegateRulePort,
): () => void {
  const tools = ctx.tools
  const register = tools?.register
  if (typeof register !== 'function') {
    throw new Error('registerDelegateTool 需要一个带 tools 服务的 Host 上下文（缺 ctx.tools）')
  }
  return register.call(tools, createDelegateTool(rules))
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
