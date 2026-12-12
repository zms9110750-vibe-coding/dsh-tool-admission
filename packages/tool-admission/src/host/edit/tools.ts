/**
 * `config_view` / `config_edit` 两个模型工具，由主入口全局注册。
 *
 * 定义用普通 `ToolDefinition` 字面量而不是 `defineTool`：`defineTool` 是
 * `@deepseek-ai/dsh-tools` 的运行时值，而它属于随 DSH 发行的包，本包只把它当类型依赖；
 * 运行时再 import 会变成同一份包的第二个副本。代价是参数校验要自己写——`execute` 收到的
 * `args` 是未校验的原始值（`ToolExecutionInput.arguments` 的契约就是"工具自己校验"）。
 *
 * 坏图判定不在这一层重做：registry 的写方法已经带「写前影子试算 + 只拒新引入的坏图」，
 * 这里只把 `WouldBreakError` 翻成模型能读的拒绝文本。
 */

import type { JsonSchemaNode, ToolDefinition, ToolRunContext } from '@deepseek-ai/dsh-tools'
import type { ContentBlock } from '@deepseek-ai/dsh-llm'
import type { EdgeState, Mode } from '../../shared/types.js'
import { WouldBreakError } from '../registry/errors.js'
import type {
  ActiveConfig,
  CandidateView,
  ConfigSource,
  ConfigView,
  DirtyState,
  DirtyStateParams,
  GroupView,
  ResetConfigParams,
  SetEdgeParams,
  SetModeParams,
  SetPromptParams,
  SetRefParams,
} from '../registry/types.js'
import { normalizeNameOrThrow, parseReference, readableName, splitReadable } from '../registry/keys.js'
import { isEditingSession } from './marks.js'

/** 本模块实际用到的 registry 面：只读视图 + 五个编辑写方法。 */
export interface EditToolRegistry {
  listGroups(): readonly GroupView[]
  candidates(): readonly CandidateView[]
  listConfigs(group?: string): readonly ConfigView[]
  activeConfigs(session?: string): readonly ActiveConfig[]
  dirtyState(params: DirtyStateParams): DirtyState
  setEdge(params: SetEdgeParams): Promise<void>
  setRef(params: SetRefParams): Promise<void>
  setMode(params: SetModeParams): Promise<void>
  setPrompt(params: SetPromptParams): Promise<void>
  resetConfig(params: ResetConfigParams): Promise<void>
}

/** 注册只需要 `tools.register`：全局注册由主入口（非 scope 的 Host ctx）负责。 */
export interface EditToolContext {
  /** 真实宿主是 cordis `Context`；该成员由 `@deepseek-ai/dsh-tools` 的模块扩充声明。 */
  readonly tools?: { register?(definition: ToolDefinition): () => void }
}

const VIEW = 'config_view'
const EDIT = 'config_edit'

const EDGE_STATES = ['include', 'exclude', 'unset'] as const
const MODES = ['whitelist', 'blacklist'] as const
const SOURCES = ['user', 'registrant', 'provider'] as const
const ACTIONS = ['edge', 'ref', 'mode', 'prompt', 'reset'] as const

type EditAction = (typeof ACTIONS)[number]

// ── 输出形状 ─────────────────────────────────────────────────────────────

/** 脏覆盖的明细：`present/applied` 说明"有没有 / 此刻算不算"，其余字段指到具体条目。 */
type DirtyView = DirtyState

/** 只读视图里的一条配置。`edges`/`refs`/`prompt` 只在看单条配置时出现，列表里只给名字级摘要。 */
interface ConfigOutput {
  readonly key: string
  readonly group: string
  readonly name: string
  readonly display: string
  readonly mode: Mode
  readonly locked: boolean
  readonly source: ConfigSource
  readonly dirty: DirtyView
  readonly edges?: readonly { readonly tool: string; readonly state: EdgeState }[]
  readonly refs?: readonly string[]
  readonly prompt?: string
}

interface ViewOutput {
  readonly groups: readonly GroupView[]
  readonly candidates: readonly CandidateView[]
  readonly active: readonly { readonly group: string; readonly config: string; readonly working: boolean }[]
  readonly configs: readonly ConfigOutput[]
}

interface EditOutput {
  readonly config: string
  readonly field: EditAction
  readonly target?: string
  readonly dirty: DirtyView
}

const DIRTY_SCHEMA: JsonSchemaNode = {
  type: 'object',
  additionalProperties: false,
  required: ['present', 'applied', 'refs', 'edges', 'mode', 'prompt'],
  properties: {
    present: { type: 'boolean' },
    applied: { type: 'boolean' },
    refs: { type: 'array', items: { type: 'string' } },
    edges: { type: 'array', items: { type: 'string' } },
    mode: { type: 'boolean' },
    prompt: { type: 'boolean' },
  },
}

const CONFIG_SCHEMA: JsonSchemaNode = {
  type: 'object',
  additionalProperties: false,
  required: ['key', 'group', 'name', 'display', 'mode', 'locked', 'source', 'dirty'],
  properties: {
    key: { type: 'string' },
    group: { type: 'string' },
    name: { type: 'string' },
    display: { type: 'string' },
    mode: { type: 'string', enum: [...MODES] },
    locked: { type: 'boolean' },
    source: { type: 'string', enum: [...SOURCES] },
    dirty: DIRTY_SCHEMA,
    edges: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['tool', 'state'],
        properties: {
          tool: { type: 'string' },
          state: { type: 'string', enum: ['include', 'exclude'] },
        },
      },
    },
    refs: { type: 'array', items: { type: 'string' } },
    prompt: { type: 'string' },
  },
}

const VIEW_OUTPUT: JsonSchemaNode = {
  type: 'object',
  additionalProperties: false,
  required: ['groups', 'candidates', 'active', 'configs'],
  properties: {
    groups: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['id', 'display', 'owner', 'editable', 'working'],
        properties: {
          id: { type: 'string' },
          display: { type: 'object', additionalProperties: true },
          owner: { type: 'string' },
          editable: { type: 'boolean' },
          working: { type: 'boolean' },
        },
      },
    },
    candidates: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['group', 'name', 'display'],
        properties: {
          group: { type: 'string' },
          name: { type: 'string' },
          display: { type: 'string' },
        },
      },
    },
    active: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['group', 'config', 'working'],
        properties: {
          group: { type: 'string' },
          config: { type: 'string' },
          working: { type: 'boolean' },
        },
      },
    },
    configs: { type: 'array', items: CONFIG_SCHEMA },
  },
}

const EDIT_OUTPUT: JsonSchemaNode = {
  type: 'object',
  additionalProperties: false,
  required: ['config', 'field', 'dirty'],
  properties: {
    config: { type: 'string' },
    field: { type: 'string', enum: [...ACTIONS] },
    target: { type: 'string' },
    dirty: DIRTY_SCHEMA,
  },
}

const VIEW_PARAMETERS: Record<string, unknown> = {
  type: 'object',
  additionalProperties: false,
  properties: {
    group: { type: 'string', description: '可选：只看这个组。' },
    config: {
      type: 'string',
      description: '可选：只看这一条配置，写作「组/配置」。不能和 group 同时给。',
    },
  },
}

const EDIT_PARAMETERS: Record<string, unknown> = {
  type: 'object',
  additionalProperties: false,
  required: ['config', 'action'],
  properties: {
    config: { type: 'string', description: '要改的配置，写作「组/配置」。' },
    action: {
      type: 'string',
      enum: [...ACTIONS],
      description: 'edge=工具边，ref=引用，mode=模式，prompt=拒绝话术，reset=重置回基线。',
    },
    tool: { type: 'string', description: 'action=edge 时必填：工具名。' },
    state: {
      type: 'string',
      enum: [...EDGE_STATES],
      description: 'action=edge 时必填：include=包含，exclude=排除，unset=撤回这一条的覆盖、回到基线（基线本来有这条边就还是基线）。',
    },
    ref: { type: 'string', description: 'action=ref 时必填：被引用的配置，写作「组/配置」。' },
    included: { type: 'boolean', description: 'action=ref 时必填：true=包含，false=撤回你加的那条引用（注册方在基线里给的引用撤不掉）。' },
    mode: {
      type: 'string',
      enum: [...MODES],
      description: 'action=mode 时必填：whitelist=白名单，blacklist=黑名单。',
    },
    prompt: { type: 'string', description: 'action=prompt 时必填：拒绝话术；空串等于没写。' },
  },
}

// ── 参数校验 ─────────────────────────────────────────────────────────────

type JsonRecord = Record<string, unknown>

type ParsedEdit =
  | { readonly action: 'edge'; readonly group: string; readonly name: string; readonly key: string; readonly tool: string; readonly state: EdgeState }
  | { readonly action: 'ref'; readonly group: string; readonly name: string; readonly key: string; readonly ref: string; readonly included: boolean }
  | { readonly action: 'mode'; readonly group: string; readonly name: string; readonly key: string; readonly mode: Mode }
  | { readonly action: 'prompt'; readonly group: string; readonly name: string; readonly key: string; readonly prompt: string }
  | { readonly action: 'reset'; readonly group: string; readonly name: string; readonly key: string }

/** 每个 action 额外接受的字段；不在表里的字段一律拒绝。 */
const ACTION_FIELDS: Record<EditAction, readonly string[]> = {
  edge: ['tool', 'state'],
  ref: ['ref', 'included'],
  mode: ['mode'],
  prompt: ['prompt'],
  reset: [],
}

const VIEW_KEYS = new Set(['group', 'config'])
const EDIT_KEYS = new Set(['config', 'action', 'tool', 'state', 'ref', 'included', 'mode', 'prompt'])

function plainRecord(args: unknown, tool: string): JsonRecord {
  if (args === undefined) return {}
  if (typeof args !== 'object' || args === null || Array.isArray(args)) {
    throw new Error(`${tool} 的参数必须是一个对象。`)
  }
  return args as JsonRecord
}

/** 字段存在且不是 `undefined` 才算"给了"：model 传 `undefined` 等价于没传。 */
function has(record: JsonRecord, key: string): boolean {
  return Object.hasOwn(record, key) && record[key] !== undefined
}

function optionalString(record: JsonRecord, key: string, tool: string): string | undefined {
  if (!has(record, key)) return undefined
  return nonEmptyString(record, key, tool)
}

function nonEmptyString(record: JsonRecord, key: string, tool: string): string {
  const value = record[key]
  if (typeof value !== 'string' || value.trim() === '') {
    throw new Error(`${tool} 的参数「${key}」必须是非空字符串。`)
  }
  return value
}

function oneOf<T extends string>(
  record: JsonRecord,
  key: string,
  allowed: readonly T[],
  tool: string,
): T {
  const value = record[key]
  if (typeof value !== 'string' || !(allowed as readonly string[]).includes(value)) {
    throw new Error(`${tool} 的参数「${key}」只能是 ${allowed.join(' / ')}。`)
  }
  return value as T
}

function booleanOf(record: JsonRecord, key: string, tool: string): boolean {
  const value = record[key]
  if (typeof value !== 'boolean') throw new Error(`${tool} 的参数「${key}」必须是布尔值。`)
  return value
}

/** 话术允许空串（等于"没说"），所以不能复用非空字符串校验。 */
function promptOf(record: JsonRecord, tool: string): string {
  const value = record['prompt']
  if (typeof value !== 'string') {
    throw new Error(`${tool} 的参数「prompt」必须是字符串；空串等于没写。`)
  }
  return value
}

function parseViewArgs(args: unknown): { readonly group?: string; readonly config?: string } {
  const record = plainRecord(args, VIEW)
  for (const key of Object.keys(record)) {
    if (!VIEW_KEYS.has(key)) {
      throw new Error(`${VIEW} 不接受参数「${key}」；只接受 group 与 config。`)
    }
  }
  const group = optionalString(record, 'group', VIEW)
  const config = optionalString(record, 'config', VIEW)
  if (group !== undefined && config !== undefined) {
    throw new Error(`${VIEW} 的 group 与 config 只能给一个。`)
  }
  return { ...(group === undefined ? {} : { group }), ...(config === undefined ? {} : { config }) }
}

function parseEditArgs(args: unknown): ParsedEdit {
  const record = plainRecord(args, EDIT)
  for (const key of Object.keys(record)) {
    if (!EDIT_KEYS.has(key)) throw new Error(`${EDIT} 不接受参数「${key}」。`)
  }
  const rawConfig = nonEmptyString(record, 'config', EDIT)
  const action = oneOf(record, 'action', ACTIONS, EDIT)
  const allowed = ACTION_FIELDS[action]
  for (const key of Object.keys(record)) {
    if (key === 'config' || key === 'action') continue
    if (allowed.includes(key)) continue
    const accepts = allowed.length === 0 ? '它不需要额外字段' : `它只接受 ${allowed.join('、')}`
    throw new Error(`${EDIT} 的 action=${action} 不接受字段「${key}」；${accepts}。`)
  }

  const parts = splitReadable(rawConfig)
  if (parts === undefined) throw new Error(`配置标识必须是「组/配置」：${rawConfig}`)
  const name = normalizeNameOrThrow(parts.name)
  const base = { group: parts.group, name, key: readableName(parts.group, name) }

  switch (action) {
    case 'edge':
      return {
        action,
        ...base,
        tool: nonEmptyString(record, 'tool', EDIT),
        state: oneOf(record, 'state', EDGE_STATES, EDIT),
      }
    case 'ref':
      return {
        action,
        ...base,
        ref: parseReference(nonEmptyString(record, 'ref', EDIT)),
        included: booleanOf(record, 'included', EDIT),
      }
    case 'mode':
      return { action, ...base, mode: oneOf(record, 'mode', MODES, EDIT) }
    case 'prompt':
      return { action, ...base, prompt: promptOf(record, EDIT) }
    case 'reset':
      return { action, ...base }
  }
}

// ── 只读视图 ─────────────────────────────────────────────────────────────

/** 复制一份脏明细：`refs`/`edges` 是可变的数组，不把 registry 的内部引用交出去。 */
function projectDirty(state: DirtyState): DirtyView {
  return {
    present: state.present,
    applied: state.applied,
    refs: [...state.refs],
    edges: [...state.edges],
    mode: state.mode,
    prompt: state.prompt,
  }
}

function summaryOf(entry: ConfigView): ConfigOutput {
  return {
    key: entry.key,
    group: entry.group,
    name: entry.name,
    display: entry.display,
    mode: entry.mode,
    locked: entry.locked,
    source: entry.source,
    dirty: projectDirty(entry.dirty),
  }
}

function detailOf(entry: ConfigView): ConfigOutput {
  return {
    ...summaryOf(entry),
    edges: entry.edges.map((edge) => ({ tool: edge.tool, state: edge.state })),
    refs: [...entry.refs],
    prompt: entry.prompt,
  }
}

function viewOf(
  registry: EditToolRegistry,
  args: { readonly group?: string; readonly config?: string },
  sessionId: string | undefined,
): ViewOutput {
  const groups = registry.listGroups().map((group) => ({
    id: group.id,
    display: { ...group.display },
    owner: group.owner,
    editable: group.editable,
    working: group.working,
  }))
  const candidates = registry
    .candidates()
    .map((candidate) => ({ group: candidate.group, name: candidate.name, display: candidate.display }))
  const active = registry.activeConfigs(sessionId).map((item) => ({
    group: item.group,
    config: item.config.key,
    working: item.working,
  }))

  let configs: ConfigOutput[]
  if (args.config !== undefined) {
    const parts = splitReadable(args.config)
    if (parts === undefined) throw new Error(`配置标识必须是「组/配置」：${args.config}`)
    const name = normalizeNameOrThrow(parts.name)
    const key = readableName(parts.group, name)
    const entry = registry.listConfigs(parts.group).find((candidate) => candidate.key === key)
    if (entry === undefined) throw new Error(`配置不存在：${key}`)
    configs = [detailOf(entry)]
  } else if (args.group !== undefined) {
    if (!groups.some((group) => group.id === args.group)) throw new Error(`组不存在：${args.group}`)
    configs = registry.listConfigs(args.group).map(summaryOf)
  } else {
    configs = registry.listConfigs().map(summaryOf)
  }

  return { groups, candidates, active, configs }
}

// ── 编辑 ─────────────────────────────────────────────────────────────────

/** 编辑门槛：没有会话、子 AI、非编辑会话一律拒绝（默认拒绝，判断不到也拒绝）。 */
function requireEditingSession(exec: ToolRunContext): void {
  const agent = exec.agent
  if (agent === undefined) {
    throw new Error('config_edit 只能在编辑会话里调用：这次调用没有会话上下文。')
  }
  if (agent.session.header.origin === 'subagent') {
    throw new Error('子 AI 不能编辑工具准入配置：只有编辑会话的主 agent 可以改。')
  }
  if (!isEditingSession(agent.session.id)) {
    throw new Error('config_edit 只能在「工具准入编辑」预设的编辑会话里调用；普通会话不能改配置。')
  }
}

function applyEdit(registry: EditToolRegistry, edit: ParsedEdit): Promise<void> {
  switch (edit.action) {
    case 'edge':
      return registry.setEdge({ group: edit.group, config: edit.name, tool: edit.tool, state: edit.state })
    case 'ref':
      return registry.setRef({ group: edit.group, config: edit.name, ref: edit.ref, included: edit.included })
    case 'mode':
      return registry.setMode({ group: edit.group, config: edit.name, mode: edit.mode })
    case 'prompt':
      return registry.setPrompt({ group: edit.group, config: edit.name, prompt: edit.prompt })
    case 'reset':
      return registry.resetConfig({ group: edit.group, config: edit.name })
  }
}

function targetOf(edit: ParsedEdit): string | undefined {
  switch (edit.action) {
    case 'edge':
      return edit.tool
    case 'ref':
      return edit.ref
    case 'mode':
    case 'prompt':
    case 'reset':
      return undefined
  }
}

/**
 * `WouldBreakError` → 模型能读的拒绝文本。
 * 判定本身在 registry 里，这里只负责把「哪两个配置冲突」讲清楚，不改判定。
 */
function describeWouldBreak(error: WouldBreakError): string {
  if (error.reason === 'cycle') {
    const cycle = error.conflict.cycle ?? []
    const walk = cycle.length > 0 ? cycle.join(' → ') : '（未给出环）'
    const at = cycle.findIndex((key) => key === error.config)
    const next = at >= 0 ? cycle[at + 1] : cycle[1]
    const other = next ?? error.config
    return `拒绝这次编辑：改「${error.config}」会让引用成环 ${walk}。冲突的两个配置是「${error.config}」与「${other}」；先删掉环上的一条引用再改。`
  }
  const level = error.conflict.level
  const include = error.conflict.include ?? []
  const exclude = error.conflict.exclude ?? []
  const left = include[0] ?? error.config
  const right = exclude[0] ?? error.config
  return `拒绝这次编辑：改「${error.config}」会让第 ${level ?? '?'} 层出现同层冲突——「${left}」包含、「${right}」排除，同一个工具不能在同一层既包含又排除。冲突的两个配置是「${left}」与「${right}」。`
}

function modelError(error: unknown): unknown {
  if (!(error instanceof WouldBreakError)) return error
  return new Error(describeWouldBreak(error))
}

// ── 渲染 ─────────────────────────────────────────────────────────────────

function textBlock(text: string): ContentBlock[] {
  return [{ type: 'text', text }]
}

function displayName(display: Readonly<Record<string, string>>): string {
  return display.zh ?? display.en ?? Object.values(display)[0] ?? ''
}

function modeLabel(mode: Mode): string {
  return mode === 'whitelist' ? '白名单' : '黑名单'
}

function sourceLabel(source: ConfigSource): string {
  switch (source) {
    case 'user':
      return '用户'
    case 'registrant':
      return '注册方'
    case 'provider':
      return '动态来源'
  }
}

function dirtyLabel(dirty: DirtyView): string {
  if (!dirty.present) return '无'
  return dirty.applied ? '有（生效）' : '有（锁住，未生效）'
}

function renderView(value: ViewOutput): string {
  const lines: string[] = []
  lines.push(`组（${value.groups.length}）`)
  for (const group of value.groups) {
    const shown = displayName(group.display)
    lines.push(
      `- ${group.id}${shown === '' || shown === group.id ? '' : `（${shown}）`}  锁：${group.editable ? '可编辑' : '锁住'}  在工作：${group.working ? '是' : '否'}  归属：${group.owner}`,
    )
  }
  lines.push('')
  lines.push(`候选（${value.candidates.length}）`)
  if (value.candidates.length === 0) lines.push('- （无）')
  for (const candidate of value.candidates) lines.push(`- ${candidate.group}/${candidate.name}`)
  lines.push('')
  lines.push(`当前激活（${value.active.length}）`)
  if (value.active.length === 0) lines.push('- （无）')
  for (const item of value.active) {
    lines.push(`- ${item.config}${item.working ? '' : '（所在组不工作，不参与判定）'}`)
  }
  lines.push('')
  lines.push(`配置（${value.configs.length}）`)
  if (value.configs.length === 0) lines.push('- （无）')
  for (const config of value.configs) {
    lines.push(
      `- ${config.key}  模式：${modeLabel(config.mode)}  锁：${config.locked ? '锁住' : '可编辑'}  来源：${sourceLabel(config.source)}  脏数据：${dirtyLabel(config.dirty)}`,
    )
    if (config.edges !== undefined) {
      const include = config.edges.filter((edge) => edge.state === 'include').map((edge) => edge.tool)
      const exclude = config.edges.filter((edge) => edge.state === 'exclude').map((edge) => edge.tool)
      lines.push(`  包含：${include.length === 0 ? '（无）' : include.join('、')}`)
      lines.push(`  排除：${exclude.length === 0 ? '（无）' : exclude.join('、')}`)
      lines.push('  其余工具：无关')
    }
    if (config.refs !== undefined) {
      lines.push(`  引用：${config.refs.length === 0 ? '（无）' : config.refs.join('、')}`)
    }
    if (config.prompt !== undefined) {
      lines.push(`  话术：${config.prompt.trim() === '' ? '（未写）' : config.prompt}`)
    }
  }
  return lines.join('\n')
}

function renderEdit(value: EditOutput): string {
  switch (value.field) {
    case 'edge':
      return `已改「${value.config}」的工具边「${value.target ?? ''}」；脏数据：${dirtyLabel(value.dirty)}。`
    case 'ref':
      return `已改「${value.config}」的引用「${value.target ?? ''}」；脏数据：${dirtyLabel(value.dirty)}。`
    case 'mode':
      return `已改「${value.config}」的模式；脏数据：${dirtyLabel(value.dirty)}。`
    case 'prompt':
      return `已改「${value.config}」的拒绝话术；脏数据：${dirtyLabel(value.dirty)}。`
    case 'reset':
      return `已重置「${value.config}」：脏数据已清，回到基线。`
  }
}

// ── 工具定义与注册 ───────────────────────────────────────────────────────

export function createConfigViewTool(registry: EditToolRegistry) {
  return {
    name: VIEW,
    description:
      '查看工具准入配置：组、配置、显式工具边（包含/排除，其余为无关）、引用、模式、候选、当前激活、锁与脏数据。只读，不改变任何状态。',
    parameters: VIEW_PARAMETERS,
    output: {
      schema: VIEW_OUTPUT,
      render: (_args, value) => textBlock(renderView(value as unknown as ViewOutput)),
    },
    async execute(args, exec) {
      return viewOf(registry, parseViewArgs(args), exec.agent?.session.id)
    },
  } satisfies ToolDefinition
}

export function createConfigEditTool(registry: EditToolRegistry) {
  return {
    name: EDIT,
    description:
      '修改一条工具准入配置：工具边、引用、模式、拒绝话术，或把一条配置重置回基线。一次只改一项；锁住的配置拒绝；会让图成环或同层冲突的编辑会被拒绝，并指出冲突的配置。',
    parameters: EDIT_PARAMETERS,
    output: {
      schema: EDIT_OUTPUT,
      render: (_args, value) => textBlock(renderEdit(value as unknown as EditOutput)),
    },
    async execute(args, exec) {
      // 先过会话门槛再看参数：普通会话不该从参数错误里得到"这个工具存在且能改"的反馈。
      requireEditingSession(exec)
      const edit = parseEditArgs(args)
      try {
        await applyEdit(registry, edit)
      } catch (error) {
        throw modelError(error)
      }
      const dirty = projectDirty(registry.dirtyState({ group: edit.group, config: edit.name }))
      const target = targetOf(edit)
      return {
        config: edit.key,
        field: edit.action,
        ...(target === undefined ? {} : { target }),
        dirty,
      }
    },
  } satisfies ToolDefinition
}

/** 全局注册两个工具；调用方（主入口）用自己的 effect 管卸载。 */
export function registerEditTools(ctx: EditToolContext, registry: EditToolRegistry): () => void {
  const tools = ctx.tools
  const register = tools?.register
  if (typeof register !== 'function') {
    throw new Error('registerEditTools 需要一个带 tools 服务的 Host 上下文（缺 ctx.tools）')
  }
  const offView = register.call(tools, createConfigViewTool(registry))
  const offEdit = register.call(tools, createConfigEditTool(registry))
  let disposed = false
  return () => {
    if (disposed) return
    disposed = true
    offView()
    offEdit()
  }
}

