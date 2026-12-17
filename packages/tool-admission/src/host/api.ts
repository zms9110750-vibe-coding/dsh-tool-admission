/**
 * 工具准入的 Host HTTP 协议层：信封、逐 op 校验、快照组装与错误映射。
 *
 * 与传输解耦：这里只收 `Request`、回 `Response`，不认识 cordis、不注册路由，
 * 便于直接对 handler 做单测；路由与生命周期在 `http.ts`。
 *
 * 两条不变量：
 * 1. handler 永不抛：所有失败都折成 `{ ok: false, error }`。宿主 webserver 对未捕获的
 *    handler rejection 只回 400 空体，面板会拿到没有 JSON 的响应。
 * 2. 错误码只认结构（`kind`），不认中文消息前缀——注册表正在把错误类型化，
 *    消息文案随时可改，前缀匹配是不能背的债。
 */

import { z } from 'zod'
import type { Mode } from '../shared/types.js'
import { dshPresetSchema } from './storage/schema.js'
import { normalizeConfigName } from '../shared/name.js'
import type { DshPreset } from '../shared/types.js'
import { RegistryError } from './registry/errors.js'
import { readableName } from './registry/keys.js'
import type { SubagentRuleView } from './subagent/rules.js'
import type {
  ActiveConfig,
  CandidateView,
  ConfigEdgeView,
  ConfigView,
  GroupView,
  Registry,
  WouldBreakConflict,
} from './registry.js'

/** 单次请求体上限：面板的写请求只有配置字段，1 MiB 足够，且远小于平台默认的 300 MiB。 */
export const MAX_BODY_BYTES = 1024 * 1024

/** 存储降级的原因码；由 host 入口在打开存储时判定。 */
export type DegradedCode = 'storage-open-failed' | 'repository-init-failed'

/** 存储降级信息：`active` 为真时改动只在内存里，面板应提示"改动不会保存"。 */
export interface DegradedView {
  readonly active: boolean
  readonly code?: DegradedCode
  /** 给人看的补充原因；不含本机路径。 */
  readonly detail?: string
}

/**
 * 宿主侧的 UI 策略（准入数据之外的东西单独成组，不混进 `groups`/`configs`/`tools`）。
 *
 * `showSwitcher` 是输入区那个「工具 ▾」可候选切换器的开关：有些部署整套配置都给外部 mod 用、
 * 用户自己不开任何用户配置，切换器永远停在"未启用"。浏览器侧拿不到行配置（boot 行只有
 * inject/external/immediately），所以这个值只能由宿主读行配置、经快照下发。
 */
export interface UiView {
  readonly showSwitcher: boolean
}

/** 一张图坏在哪；与注册表的坏图试算同形，由 `brokenOf` 钩子注入。 */
export interface BrokenView {
  readonly reason: 'cycle' | 'same-level-conflict'
  readonly cycle?: readonly string[]
  readonly level?: number
  readonly include?: readonly string[]
  readonly exclude?: readonly string[]
}

/**
 * 坏图判定钩子：入参是「组/配置」，返回该配置的坏图现场。
 *
 * 判定本身由注册表提供（`registry.healthOf()`）；HTTP 层只负责把它折成面板要的字段，
 * 不重写环/同层冲突的算法。缺省时快照不带 `broken`。
 */
export type BrokenOf = (root: string) => BrokenView | undefined

/**
 * 工具目录项（线协议形状）。
 *
 * 只带 DSH 真有的字段：`ToolDefinition`（= `ToolSchema` + 执行/展示回调）里只有
 * `name / description / parameters`，既没有 `readOnly`/`destructive`/`idempotent`/`openWorld`
 * 之类的注解，也没有"所属插件"身份（`@deepseek-ai/dsh-tools` 的 `ToolRegistrationOptions`
 * 只有 `when`）。所以这四项筛选与来源分组在数据层就不存在，不在这里伪造。
 * `mcpServer` 由命名约定 `mcp__<server>__<tool>` 解析；非 MCP 或前缀解析失败时缺省。
 *
 * 目录本身是 per-agent-scope 的：取值由 host 入口的 `listTools` 钩子按会话提供。
 */
export interface ToolInfo {
  readonly name: string
  readonly description?: string
  /** MCP 服务器名（`mcp__<server>__<tool>` 的 `<server>`）；非 MCP 时缺省。 */
  readonly mcpServer?: string
}

/** 生效视图里的一条激活配置；`edges` 转成数组，避免 Map 序列化成 `{}`。 */
export interface ActiveConfigView {
  readonly group: string
  readonly working: boolean
  readonly config: {
    readonly key: string
    readonly mode: Mode
    readonly edges: readonly ConfigEdgeView[]
    readonly refs: readonly string[]
  }
}

/** 面板一次拉取的全量状态。读同步组装，等价于注册表某一瞬间的一致视图。 */
export interface Snapshot {
  /** 进程内单调计数器，重启归零；面板只能拿它比较"变没变"，不能当跨重启版本号。 */
  readonly revision: number
  readonly session?: string
  /**
   * 该会话是否**整体豁免**准入（子代理会话的绑定）。
   * 与 `active: []` 的"没启用配置"不同：豁免不套任何配置，连组默认也不套。
   */
  readonly exempt: boolean
  readonly degraded: DegradedView
  readonly groups: readonly GroupView[]
  readonly configs: readonly ConfigView[]
  readonly candidates: readonly CandidateView[]
  readonly active: readonly ActiveConfigView[]
  /**
   * 工具目录；`toolsUnavailable` 为真时为空数组，表示面板应显示"不可用"而不是"没有工具"。
   * 看的是**可见**工具（`definitions`），不是"本次可用"：`when` 条件项要等 `resolve()` 才知道本步是否启用。
   */
  readonly tools: readonly ToolInfo[]
  /** 没有 session / 没有活动 agent / 取数失败时为真。 */
  readonly toolsUnavailable: boolean
  /** 这次列的是谁的视角：当前会话的 agent，或"没有视角"（不做全局兜底）。 */
  readonly toolsScope: 'session' | 'none'
  /** 宿主 UI 策略；面板据此决定显示什么（不是准入数据）。 */
  readonly ui: UiView
  /** 坏图视图，键为「组/配置」；没有坏图或未提供 `brokenOf` 时缺省。 */
  readonly broken?: Readonly<Record<string, BrokenView>>
  /**
   * 权限项注入层当前能不能用。
   *
   * 不可用时面板不能把已登记的配置从插件切换器里藏掉——DSH 那边没有这一项，
   * 藏了就等于两个入口都没有。缺省视为可用（老宿主行为不变）。
   */
  readonly dshPresets?: { readonly ready: boolean; readonly reason?: string }
}

/** 协议层错误码；`not-found`/`locked`/`invalid`/`storage`/`would-break` 与注册表 `kind` 同名。 */
export type ApiErrorCode =
  | 'invalid-request'
  | 'unknown-op'
  | 'payload-too-large'
  | 'method-not-allowed'
  | 'not-found'
  | 'locked'
  | 'invalid'
  | 'storage'
  | 'would-break'
  | 'in-use'
  | 'internal'

/** 失败信封里的错误对象；面板按 `code` 本地化，`field` 做表单内联。 */
export interface ApiError {
  readonly code: ApiErrorCode
  readonly message: string
  /** 出错字段的路径，如 `session`、`edges.shell`。 */
  readonly field?: string
  readonly group?: string
  readonly name?: string
  /** 具体是哪个工具边或哪条引用。 */
  readonly target?: string
  /** 补充原因；不给原始底层错误文本。 */
  readonly detail?: string
  /** `would-break` 时带冲突现场，面板据此高亮冲突两端。 */
  readonly conflict?: WouldBreakConflict
}

/** `createToolAdmissionApi` 的依赖；全部是注入项，便于单测与宿主接线。 */
export interface ToolAdmissionApiOptions {
  readonly registry: Registry
  readonly getRevision: () => number
  readonly degraded?: DegradedView
  /** 坏图判定；缺省时快照不带 `broken`。 */
  readonly brokenOf?: BrokenOf
  /** 工具目录；缺省时 `tools` 为空、`toolsUnavailable` 为真。
   * 入参是快照请求里的 `session`（可能没有）：钩子据此取该会话的 agent 作用域。
   */
  readonly listTools?: (session?: string) => readonly ToolInfo[]
  /** 子代理规则服务；缺省时 `rules` / `addRule` / `removeRule` 三个 op 报"服务不可用"。 */
  readonly rules?: SubagentRulePort
  /** 宿主 UI 策略；缺省按 `{ showSwitcher: true }`（保持既有部署行为不变）。 */
  readonly ui?: UiView
  /**
   * 某个权限项正在被哪些会话使用；`setDshPreset: null`（撤销登记）时用它挡住删除。
   * 缺省时不做占用检查（保持既有单测/宿主接线可用）。
   */
  readonly presetOccupants?: (key: string) => {
    readonly list: readonly {
      readonly id: string
      readonly label: string
      readonly child: boolean
    }[]
    /** 读不全时必须是 false：调用方据此拒绝删除，而不是当成"没占用"。 */
    readonly reliable: boolean
  }
  /**
   * 删除权限项之前，把仍指着它的会话降级（兜底）。
   * 返回 `-1` 表示找不到可用的只读项，此时不允许删除。
   */
  readonly presetDemote?: (key: string) => number
  /** 注入层能不能用；快照用它决定面板是继续隐藏还是把配置留在切换器里。 */
  readonly presetReadiness?: () => { readonly ready: boolean; readonly reason?: string }
  /** 内部错误留痕；不改变响应内容。 */
  readonly onError?: (error: unknown) => void
}

/** HTTP 层用到的子代理规则面；实现见 `./subagent/rules.js`。 */
export interface SubagentRulePort {
  list(): readonly SubagentRuleView[]
  upsert(params: {
    readonly name: string
    readonly config: string | null
    readonly note?: string | null
  }): Promise<SubagentRuleView>
  /** 批量 upsert（只写提交的键，不删未提交的）；整批校验通过才落库。 */
  setAll(entries: readonly {
    readonly name: string
    readonly config: string | null
  }[]): Promise<readonly SubagentRuleView[]>
  remove(name: string): Promise<boolean>
}

const sessionSchema = z.string().min(1).max(200)
const groupSchema = z.string().min(1).max(200)
const nameSchema = z.string().min(1).max(200)
const toolSchema = z.string().min(1).max(200)
const refSchema = z.string().min(1).max(400)
const modeSchema = z.enum(['whitelist', 'blacklist'])
const edgeStateSchema = z.enum(['include', 'exclude', 'unset'])

const snapshotRequest = z.strictObject({
  op: z.literal('snapshot'),
  session: sessionSchema.optional(),
})

const pingRequest = z.strictObject({
  op: z.literal('ping'),
  revision: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER),
})

const toolsRequest = z.strictObject({
  op: z.literal('tools'),
  session: sessionSchema.optional(),
})

/**
 * 只读的界面策略。没有参数：界面开关来自 Host 行配置，与任何会话无关。
 *
 * 存在的理由：浏览器侧要在**注册之前**决定输入区切换器注不注册，而 boot 行
 * 不下发行配置；整张快照太重（要算配置、图、工具目录），这个 op 只回 `{ ui }`。
 */
const uiRequest = z.strictObject({
  op: z.literal('ui'),
})

/**
 * 写请求的公共骨架：`session` 只用于"写完回哪一份快照"，不参与写本身
 * （只有 `setActive` 把它当会话覆盖的键）。面板带上它，回包就和当前视图同视角。
 */
const writeBase = {
  session: sessionSchema.optional(),
  group: groupSchema,
  name: nameSchema,
}

const addConfigRequest = z.strictObject({
  op: z.literal('addConfig'),
  session: sessionSchema.optional(),
  group: groupSchema,
  name: nameSchema,
  mode: modeSchema.optional(),
  edges: z.record(toolSchema, edgeStateSchema).optional(),
  refs: z.array(refSchema).max(200).optional(),
  prompt: z.string().max(20_000).optional(),
  listed: z.boolean().optional(),
})

const setListedRequest = z.strictObject({
  op: z.literal('setListed'),
  ...writeBase,
  listed: z.boolean(),
})

/**
 * 登记/清除这条配置的 DSH 权限项。
 *
 * `preset: null` 就是清除（键名沿用面板的 `preset`，不叫 `dshPreset`：写请求里的
 * 字段描述的是"要设成什么值"，不是配置行上的字段名）。非法取值由 `dshPresetSchema`
 * 就地折成 `invalid-request`，不需要 handler 再判一遍。
 */
const setDshPresetRequest = z.strictObject({
  op: z.literal('setDshPreset'),
  ...writeBase,
  preset: dshPresetSchema.nullable(),
})

const renameConfigRequest = z.strictObject({
  op: z.literal('renameConfig'),
  ...writeBase,
  newName: nameSchema,
})

const removeConfigRequest = z.strictObject({
  op: z.literal('removeConfig'),
  ...writeBase,
})

const clearRefOverrideRequest = z.strictObject({
  op: z.literal('clearRefOverride'),
  ...writeBase,
  ref: refSchema,
})

const clearEdgeOverrideRequest = z.strictObject({
  op: z.literal('clearEdgeOverride'),
  ...writeBase,
  tool: toolSchema,
})

const setWorkingRequest = z.strictObject({
  op: z.literal('setWorking'),
  session: sessionSchema.optional(),
  group: groupSchema,
  working: z.boolean(),
})

const setActiveRequest = z.strictObject({
  op: z.literal('setActive'),
  session: sessionSchema.optional(),
  group: groupSchema,
  name: nameSchema.nullable(),
})

const resetConfigRequest = z.strictObject({
  op: z.literal('resetConfig'),
  ...writeBase,
})

const setEdgeRequest = z.strictObject({
  op: z.literal('setEdge'),
  ...writeBase,
  tool: toolSchema,
  state: edgeStateSchema,
})

const setRefRequest = z.strictObject({
  op: z.literal('setRef'),
  ...writeBase,
  ref: refSchema,
  included: z.boolean(),
})

const setModeRequest = z.strictObject({
  op: z.literal('setMode'),
  ...writeBase,
  mode: modeSchema,
})

const setPromptRequest = z.strictObject({
  op: z.literal('setPrompt'),
  ...writeBase,
  prompt: z.string().max(20_000),
})

/** 子代理规则名：DSH 的名字规则（小写、1-32 位、字母开头、字母/数字/连字符）。 */
const ruleNameSchema = z.string().min(1).max(32)

/** 只读：列出全部子代理规则（含在线数）。 */
const rulesRequest = z.strictObject({
  op: z.literal('rules'),
})

/**
 * 新增/覆盖一条规则。同名即覆盖（默认语义）。
 * `config` 必填但可为 `null`（登记但不激活）；`note` 可选。
 */
const addRuleRequest = z.strictObject({
  op: z.literal('addRule'),
  name: ruleNameSchema,
  config: z.string().max(400).nullable(),
  note: z.string().max(2000).nullable().optional(),
})

const removeRuleRequest = z.strictObject({
  op: z.literal('removeRule'),
  name: ruleNameSchema,
})

/**
 * 批量写规则：`rules` 是整张表的键子集，只 upsert 提交的键（不删未提交的）。
 * 键是子代理名字，值是「组/配置」或 `null`（登记但不激活）。
 */
const setRulesRequest = z.strictObject({
  op: z.literal('setRules'),
  rules: z.record(ruleNameSchema, z.string().max(400).nullable()),
})

const writeRequests = [
  addConfigRequest,
  setListedRequest,
  setDshPresetRequest,
  renameConfigRequest,
  removeConfigRequest,
  clearRefOverrideRequest,
  clearEdgeOverrideRequest,
  setWorkingRequest,
  setActiveRequest,
  resetConfigRequest,
  setEdgeRequest,
  setRefRequest,
  setModeRequest,
  setPromptRequest,
  addRuleRequest,
  removeRuleRequest,
  setRulesRequest,
] as const

const requestSchema = z.discriminatedUnion('op', [
  snapshotRequest,
  pingRequest,
  toolsRequest,
  uiRequest,
  rulesRequest,
  ...writeRequests,
])

type RequestInput = z.infer<typeof requestSchema>
type WriteInput = Exclude<
  RequestInput,
  { op: 'snapshot' } | { op: 'ping' } | { op: 'tools' } | { op: 'ui' } | { op: 'rules' }
>

const OP_NAMES: readonly string[] = [
  'snapshot',
  'ping',
  'tools',
  'ui',
  'rules',
  'addConfig',
  'setListed',
  'setDshPreset',
  'renameConfig',
  'removeConfig',
  'clearRefOverride',
  'clearEdgeOverride',
  'setWorking',
  'setActive',
  'resetConfig',
  'setEdge',
  'setRef',
  'setMode',
  'setPrompt',
  'addRule',
  'removeRule',
  'setRules',
]

/** 与注册表 `RegistryErrorKind` 对齐的状态码；新增 kind 必须在这里显式登记。 */
const KIND_STATUS: Readonly<Record<string, number>> = {
  'not-found': 404,
  locked: 409,
  invalid: 400,
  storage: 500,
  'would-break': 409,
  'in-use': 409,
}

/** 把注册表错误折成 HTTP 状态与面板可显示的字段；未知形状一律 500 且不泄露原文。 */
export function mapRegistryError(
  error: unknown,
  context: { group?: string; name?: string; target?: string } = {},
): { status: number; error: ApiError } {
  const kind = readKind(error)
  const status = kind === undefined ? undefined : KIND_STATUS[kind]
  if (kind === undefined || status === undefined) {
    return { status: 500, error: { code: 'internal', message: '内部错误' } }
  }

  if (kind === 'storage') {
    // 落库错误可能带本机路径，只留一句能显示的，原文由 onError 进日志。
    return { status, error: { code: 'storage', message: '写入失败，未生效' } }
  }

  const details = { ...contextOf(context), ...detailsOf(error) }
  if (kind === 'would-break') {
    const conflict = readConflict(error)
    return {
      status,
      error: {
        code: 'would-break',
        message: messageOf(error, '这次编辑会造出坏图'),
        ...details,
        ...(conflict === undefined ? {} : { conflict }),
      },
    }
  }

  return {
    status,
    error: {
      code: kind as ApiErrorCode,
      message: messageOf(error, '请求失败'),
      ...details,
    },
  }
}

/** 建一个纯 handler：`Request → Response`，不依赖任何宿主服务。 */
export function createToolAdmissionApi(
  options: ToolAdmissionApiOptions,
): (request: Request) => Promise<Response> {
  const degraded = options.degraded ?? { active: false }
  // 默认值在这里给：options.ui 必须可选，既有的调用方与测试不必被迫补字段。
  const ui = options.ui ?? { showSwitcher: true }

  return async (request) => {
    try {
      if (request.method !== 'POST') {
        return fail(405, {
          code: 'method-not-allowed',
          message: '只接受 POST',
        }, { allow: 'POST' })
      }

      const declared = request.headers.get('content-length')
      if (declared !== null && Number(declared) > MAX_BODY_BYTES) {
        return fail(413, { code: 'payload-too-large', message: '请求体过大' })
      }

      let text: string
      try {
        text = await request.text()
      } catch {
        return fail(400, { code: 'invalid-request', message: '读不到请求体' })
      }
      // 部署未必带 content-length（分块体、或桥接层没转写），按实际字节再挡一次。
      if (new TextEncoder().encode(text).byteLength > MAX_BODY_BYTES) {
        return fail(413, { code: 'payload-too-large', message: '请求体过大' })
      }

      let raw: unknown
      try {
        raw = JSON.parse(text)
      } catch {
        return fail(400, { code: 'invalid-request', message: '请求体不是合法的 JSON' })
      }
      if (!isRecord(raw)) {
        return fail(400, { code: 'invalid-request', message: '请求体必须是 JSON 对象' })
      }

      const op = raw.op
      if (typeof op !== 'string') {
        return fail(400, { code: 'invalid-request', message: '缺少操作名', field: 'op' })
      }
      if (!OP_NAMES.includes(op)) {
        return fail(400, {
          code: 'unknown-op',
          message: `未知操作：${op.slice(0, 64)}`,
          field: 'op',
        })
      }

      const parsed = requestSchema.safeParse(raw)
      if (!parsed.success) {
        const issue = parsed.error.issues[0]
        return fail(400, {
          code: 'invalid-request',
          message: '请求字段不合法',
          ...(issue === undefined ? {} : { field: fieldOf(issue), detail: issue.message }),
        })
      }

      switch (parsed.data.op) {
        case 'snapshot':
          return ok(buildSnapshot(options, degraded, ui, parsed.data.session))
        case 'ping':
          return ok({ revision: options.getRevision(), changed: options.getRevision() !== parsed.data.revision })
        case 'ui':
          // 只回界面策略：不碰注册表、不列工具，专供首屏那一次 bootstrap。
          return ok({ ui })
        case 'tools':
          // `ui` 包在 case 里：它不属于工具目录本身，不塞进 readTools 的返回。
          return ok({
            ...readTools(options, parsed.data.session),
            ui,
            exempt: readExempt(options, parsed.data.session),
          })
        case 'rules':
          return readRules(options)
        default:
          return await handleWrite(options, degraded, ui, parsed.data)
      }
    } catch (error) {
      options.onError?.(error)
      return fail(500, { code: 'internal', message: '内部错误' })
    }
  }
}

/**
 * 写 op：每个请求一次注册表调用，成功后回全量快照（v1 不做增量）。
 *
 * 写路径上的错误都是 `RegistryError`，统一按 `kind` 映射；`context` 只在错误本身
 * 没带定位字段时补位（注册表的错误通常自带 `group/name/target`）。
 */
async function handleWrite(
  options: ToolAdmissionApiOptions,
  degraded: DegradedView,
  ui: UiView,
  request: WriteInput,
): Promise<Response> {
  const context = writeContext(request)
  try {
    switch (request.op) {
      case 'addConfig': {
        if (request.group !== 'user') {
          // 外部组归注册方所有：面板只能在用户组新建配置。
          throw new RegistryError('invalid', `只能在用户组新建配置：${request.group}`, {
            field: 'group',
            group: request.group,
          })
        }
        const result = await options.registry.userGroup().addConfig({
          name: request.name,
          ...(request.mode === undefined ? {} : { mode: request.mode }),
          ...(request.edges === undefined ? {} : { edges: request.edges }),
          ...(request.refs === undefined ? {} : { refs: request.refs }),
          ...(request.prompt === undefined ? {} : { message: request.prompt }),
          ...(request.listed === undefined ? {} : { listed: request.listed }),
        })
        return ok({
          snapshot: buildSnapshot(options, degraded, ui, request.session),
          created: result.created,
          key: result.key,
        })
      }
      case 'setListed':
        await options.registry.setListed({ group: request.group, name: request.name, listed: request.listed })
        break
      case 'setDshPreset': {
        const key = presetKeyOf(request.group, request.name)
        const current = currentPresetOf(options, key)
        // 撤销一个没登记的配置是 no-op，不该走占用检查（否则会因为"找不到只读项"而 409）。
        if (request.preset === null) {
          if (current !== undefined) {
            assertPresetUnused(options, key, request.group, request.name)
            // 兜底：把还指着它的会话切到只读。找不到只读项时只是没兜底，不阻止删除——
            // 走到这里已经确认没有占用，挡住正常撤销只会让开关关不掉。
            options.presetDemote?.(key)
          }
        } else if (
          current !== undefined
          && (current.sandbox !== request.preset.sandbox || current.approval !== request.preset.approval)
        ) {
          // 只有真的改旋钮才需要挡；值没变的保存是 no-op。
          assertPresetUnused(options, key, request.group, request.name, '无法修改')
        }
        await options.registry.setDshPreset({
          group: request.group,
          name: request.name,
          preset: request.preset,
        })
        break
      }
      case 'renameConfig': {
        // 改名会换 key：DSH 表里旧 key 被删、新 key 另起，在线会话记录的还是旧 key。
        const key = presetKeyOf(request.group, request.name)
        if (currentPresetOf(options, key) !== undefined) {
          assertPresetUnused(options, key, request.group, request.name, '无法改名')
        }
        await options.registry.renameConfig({
          group: request.group,
          name: request.name,
          newName: request.newName,
        })
        break
      }
      case 'removeConfig': {
        const key = presetKeyOf(request.group, request.name)
        if (currentPresetOf(options, key) !== undefined) {
          assertPresetUnused(options, key, request.group, request.name, '无法删除')
        }
        await options.registry.removeConfig({ group: request.group, name: request.name })
        break
      }
      case 'clearRefOverride':
        await options.registry.clearRefOverride({
          group: request.group,
          name: request.name,
          ref: request.ref,
        })
        break
      case 'clearEdgeOverride':
        await options.registry.clearEdgeOverride({
          group: request.group,
          name: request.name,
          tool: request.tool,
        })
        break
      case 'setWorking':
        await options.registry.setWorking({ group: request.group, working: request.working })
        break
      case 'setActive':
        await options.registry.setActive({
          group: request.group,
          config: request.name,
          ...(request.session === undefined ? {} : { session: request.session }),
        })
        break
      case 'resetConfig':
        await options.registry.resetConfig({ group: request.group, config: request.name })
        break
      case 'setEdge':
        await options.registry.setEdge({
          group: request.group,
          config: request.name,
          tool: request.tool,
          state: request.state,
        })
        break
      case 'setRef':
        await options.registry.setRef({
          group: request.group,
          config: request.name,
          ref: request.ref,
          included: request.included,
        })
        break
      case 'setMode':
        await options.registry.setMode({ group: request.group, config: request.name, mode: request.mode })
        break
      case 'setPrompt':
        await options.registry.setPrompt({
          group: request.group,
          config: request.name,
          prompt: request.prompt,
        })
        break
      case 'addRule': {
        const rule = await requireRules(options).upsert({
          name: request.name,
          config: request.config,
          ...(request.note === undefined ? {} : { note: request.note }),
        })
        return ok({ rule, rules: requireRules(options).list() })
      }
      case 'removeRule': {
        const removed = await requireRules(options).remove(request.name)
        return ok({ removed, rules: requireRules(options).list() })
      }
      case 'setRules': {
        const rules = await requireRules(options).setAll(
          Object.entries(request.rules).map(([name, config]) => ({ name, config })),
        )
        return ok({ rules })
      }
    }
    return ok({ snapshot: buildSnapshot(options, degraded, ui, request.session) })
  } catch (error) {
    const mapped = mapRegistryError(error, context)
    // 只有服务端故障值得留痕；用户输入错误（400/409）是正常路径。
    if (mapped.status >= 500) options.onError?.(error)
    return fail(mapped.status, mapped.error)
  }
}

/**
 * 「组/配置」的可读键。
 *
 * 配置名里的 `\` 与 `/` 等价，registry 写入时按规范化后的名字拼 key；这里必须先做同一套
 * 规范化再拼，否则 `a\b` 这类请求会算出 `user/a\b`、查不到 `user/a/b`，占用保护被整条绕过。
 */
function presetKeyOf(group: string, name: string): string {
  const normalized = normalizeConfigName(name)
  return readableName(group, normalized.ok ? normalized.name : name)
}

/** 这条配置现在登记的权限项；没有登记（或配置不存在）返回 undefined。 */
function currentPresetOf(options: ToolAdmissionApiOptions, key: string): DshPreset | undefined {
  try {
    return options.registry.listConfigs().find(config => config.key === key)?.dshPreset
  } catch {
    // 读不到就当"可能登记过"：调用方据此走占用检查，而不是直接放行。
    return { sandbox: 'read-only', approval: 'ask' }
  }
}

/**
 * 有会话正指着这一项时，拒绝改动它的身份（改名、删除、撤登记、改旋钮）。
 *
 * 读不全（`reliable === false`）同样拒绝：这类操作会让在线会话静默失去工具边，
 * 宁可挡住让人先确认，也不能在"不知道"的情况下放行。
 */
function assertPresetUnused(
  options: ToolAdmissionApiOptions,
  key: string,
  group: string,
  name: string,
  prefix = '无法删除',
): void {
  if (options.presetOccupants === undefined) return
  const probe = options.presetOccupants(key)
  if (!probe.reliable) {
    throw new RegistryError('in-use', `${prefix}：读不到会话的权限状态，无法确认没有人在用这一项。`, { group, name })
  }
  if (probe.list.length === 0) return
  const mains = probe.list.filter(one => !one.child)
  const names = (mains.length > 0 ? mains : probe.list).map(one => one.label).join('、')
  throw new RegistryError(
    'in-use',
    mains.length > 0
      ? `${prefix}：主会话正在使用这个权限项（${names}）。先把它们的权限切走，再回来。`
      : `${prefix}：子代理会话正在使用这个权限项（${names}）。`,
    { group, name },
  )
}

/** 出错时的定位补位；注册表错误自带的字段会覆盖这里。 */
function writeContext(
  request: WriteInput,
): { group?: string; name?: string; target?: string } {
  const name = 'name' in request && request.name !== null ? request.name : undefined
  const base: { group?: string; name?: string; target?: string } = {
    ...('group' in request ? { group: request.group } : {}),
    ...(name === undefined ? {} : { name }),
  }
  switch (request.op) {
    case 'setEdge':
    case 'clearEdgeOverride':
      return { ...base, target: request.tool }
    case 'setRef':
    case 'clearRefOverride':
      return { ...base, target: request.ref }
    case 'renameConfig':
      return { ...base, target: request.newName }
    default:
      return base
  }
}

/** 会话是否整体豁免；没有 session 或判定失败一律 false（面板按"未豁免"显示）。 */
function readExempt(options: ToolAdmissionApiOptions, session: string | undefined): boolean {
  if (session === undefined) return false
  try {
    return options.registry.isSessionExempt(session) === true
  } catch {
    return false
  }
}

/**
 * 子代理规则服务缺失时按服务端故障处理（不是用户输入错误）。 */
function requireRules(options: ToolAdmissionApiOptions): SubagentRulePort {
  const rules = options.rules
  if (rules === undefined) throw new Error('子代理规则服务不可用')
  return rules
}

/** 只读 `rules` op：规则服务缺失也折成信封错误，不抛。 */
function readRules(options: ToolAdmissionApiOptions): Response {
  try {
    return ok({ rules: requireRules(options).list() })
  } catch (error) {
    options.onError?.(error)
    return fail(500, { code: 'internal', message: '子代理规则服务不可用' })
  }
}

// ── 快照 ────────────────────────────────────────────────────────────────

function buildSnapshot(
  options: ToolAdmissionApiOptions,
  degraded: DegradedView,
  ui: UiView,
  session: string | undefined,
): Snapshot {
  const configs = options.registry.listConfigs()
  const tools = readTools(options, session)
  const broken = options.brokenOf === undefined ? undefined : readBroken(configs, options.brokenOf)

  return {
    revision: options.getRevision(),
    ...(session === undefined ? {} : { session }),
    exempt: readExempt(options, session),
    degraded,
    groups: options.registry.listGroups(),
    configs,
    candidates: options.registry.candidates(),
    active: options.registry.activeConfigs(session).map(activeView),
    tools: tools.tools,
    toolsUnavailable: tools.toolsUnavailable,
    toolsScope: tools.toolsScope,
    ui,
    ...(broken === undefined ? {} : { broken }),
    ...(options.presetReadiness === undefined ? {} : { dshPresets: options.presetReadiness() }),
  }
}

function activeView(active: ActiveConfig): ActiveConfigView {
  const edges: ConfigEdgeView[] = []
  for (const [tool, state] of active.config.edges) {
    // `unset` 按定义不是一条边；resolve 之后理论上也不会出现，仍然挡一道。
    if (state !== 'include' && state !== 'exclude') continue
    edges.push({ tool, state })
  }
  edges.sort((a, b) => (a.tool < b.tool ? -1 : a.tool > b.tool ? 1 : 0))

  return {
    group: active.group,
    working: active.working,
    config: {
      key: active.config.key,
      mode: active.config.mode,
      edges,
      refs: [...active.config.refs],
    },
  }
}

/**
 * 逐配置算坏图。
 *
 * 只算"有引用"的配置：没有引用的配置自成一层，既成不了环，也不会有同层冲突。
 * 判定函数由注册表提供（`brokenOf`），这里只做字段折形。
 */
function readBroken(
  configs: readonly ConfigView[],
  brokenOf: BrokenOf,
): Record<string, BrokenView> | undefined {
  const broken: Record<string, BrokenView> = {}
  let found = false
  for (const view of configs) {
    if (view.refs.length === 0) continue
    const state = brokenOf(view.key)
    if (state === undefined) continue
    broken[view.key] = state
    found = true
  }
  return found ? broken : undefined
}

/**
 * 工具目录：钩子缺失或抛错都只是"不可用"，不影响快照其余字段。
 *
 * `toolsScope` 只说"这次是谁的视角"：有 session 且真的取到了目录才是 `session`；
 * 没有 session、钩子缺失、取数失败一律 `none`——**不做全局兜底**（全局视图只有 root 层
 * 那几个工具，把它当成某个会话的工具表正是上一版的误报来源）。
 *
 * 钩子拿不到 agent 时按约定返回空数组，而"空数组"在线上和"取不到"是同一件事：都算不可用，
 * 面板显示"不可用"而不是"没有工具"（活动会话至少会有几个内置工具，真空只可能来自没有 agent）。
 */
function readTools(options: ToolAdmissionApiOptions, session: string | undefined): {
  tools: readonly ToolInfo[]
  toolsUnavailable: boolean
  toolsScope: 'session' | 'none'
} {
  const none = { tools: [], toolsUnavailable: true, toolsScope: 'none' } as const
  if (session === undefined || options.listTools === undefined) return none
  try {
    const tools = options.listTools(session)
    if (!Array.isArray(tools) || tools.length === 0) return none
    return { tools, toolsUnavailable: false, toolsScope: 'session' }
  } catch (error) {
    options.onError?.(error)
    return none
  }
}

// ── 小工具 ──────────────────────────────────────────────────────────────

function ok(data: unknown): Response {
  return json({ ok: true, data }, 200)
}

function fail(status: number, error: ApiError, headers?: Record<string, string>): Response {
  return json({ ok: false, error }, status, headers)
}

function json(value: unknown, status: number, headers?: Record<string, string>): Response {
  return new Response(JSON.stringify(value), {
    status,
    headers: {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'no-store',
      ...headers,
    },
  })
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function readKind(error: unknown): string | undefined {
  const kind = (error as { kind?: unknown } | null | undefined)?.kind
  return typeof kind === 'string' ? kind : undefined
}

function readConflict(error: unknown): WouldBreakConflict | undefined {
  const conflict = (error as { conflict?: unknown } | null | undefined)?.conflict
  return isRecord(conflict) ? (conflict as WouldBreakConflict) : undefined
}

/**
 * 注册表错误自带的定位字段（`RegistryError.details`）。
 *
 * `name` 要注意：`RegistryError` 用实例的 `name` 存配置名，没给配置名时退回类名
 * `'RegistryError'`，这两种都不是配置名。
 */
function detailsOf(error: unknown): { field?: string; group?: string; name?: string; target?: string } {
  const source = error as {
    field?: unknown
    group?: unknown
    name?: unknown
    target?: unknown
  } | null | undefined
  const details: { field?: string; group?: string; name?: string; target?: string } = {}

  if (typeof source?.field === 'string' && source.field !== '') details.field = source.field
  if (typeof source?.group === 'string' && source.group !== '') details.group = source.group
  if (typeof source?.target === 'string' && source.target !== '') details.target = source.target

  const name = source?.name
  if (typeof name === 'string' && name !== '' && name !== 'RegistryError' && name !== 'Error') {
    details.name = name
  }
  return details
}

function messageOf(error: unknown, fallback: string): string {
  const message = (error as { message?: unknown } | null | undefined)?.message
  return typeof message === 'string' && message !== '' ? message : fallback
}

function contextOf(context: { group?: string; name?: string; target?: string }): Partial<ApiError> {
  return {
    ...(context.group === undefined ? {} : { group: context.group }),
    ...(context.name === undefined ? {} : { name: context.name }),
    ...(context.target === undefined ? {} : { target: context.target }),
  }
}

function fieldOf(issue: {
  readonly code?: string
  readonly path?: readonly PropertyKey[]
  readonly keys?: readonly string[]
} | undefined): string | undefined {
  if (issue === undefined) return undefined
  // 严格对象拒收多余字段时 Zod 给的是 `unrecognized_keys`，真正的字段名在 `keys` 里。
  if (issue.code === 'unrecognized_keys') {
    const key = issue.keys?.[0]
    return key === undefined ? undefined : key
  }
  const path = issue.path
  if (path === undefined || path.length === 0) return undefined
  return path.map((segment) => String(segment)).join('.')
}
