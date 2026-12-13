/**
 * 浏览器端的线协议：只描述形状与请求体，不含任何 fetch 与状态。
 *
 * 形状的权威是 `src/host/api.ts`（Host 侧不导出线协议类型给浏览器，浏览器半端
 * 也不能 import 宿主包），所以这里是**手抄的一份**：字段名、可缺省性必须与
 * `api.ts` 的 zod schema 对齐，改线协议时两边一起改。
 *
 * 一个命名约定，容易踩：线上"配置名"的字段是 `name`（`api.ts` 的 `writeBase`），
 * 不是 `config`。`config` 只出现在注册表内部的参数里。所有写请求都在
 * {@link writeBody} 里落地，换字段名只需要改这一处。
 */

export type Mode = 'whitelist' | 'blacklist'
export type EdgeState = 'include' | 'exclude' | 'unset'
export type ConfigSource = 'user' | 'registrant' | 'provider'

/** DSH 的沙箱模式；取值必须与 Host 侧 `shared/types.ts` 的 `SandboxMode` 逐字一致。 */
export type SandboxMode = 'read-only' | 'workspace-write' | 'danger-full-access'

/** DSH 的审批策略；同上，值直接写进 DSH 的权限项，不能自造。 */
export type ApprovalPolicy = 'ask' | 'never'

/** 一条配置登记给 DSH 的权限项；缺省 = 没登记。 */
export interface DshPreset {
  readonly sandbox: SandboxMode
  readonly approval: ApprovalPolicy
}

/** 脏覆盖明细；`refs`/`edges` 是"哪一条有覆盖"，与 `applied` 无关。 */
export interface DirtyState {
  readonly present: boolean
  readonly applied: boolean
  readonly refs: readonly string[]
  readonly edges: readonly string[]
  readonly mode: boolean
  readonly prompt: boolean
}

/** 显式边；`unset` 按定义不是一条边，所以不会出现在这里。 */
export interface ConfigEdgeView {
  readonly tool: string
  readonly state: 'include' | 'exclude'
}

/** 一条配置的生效视图；锁住时已是基线值。 */
export interface ConfigView {
  /** 「组/配置」，与 `evaluate` 的输出一致。 */
  readonly key: string
  readonly group: string
  readonly name: string
  /** 规范化后的完整配置名。 */
  readonly display: string
  readonly mode: Mode
  /** 现在能不能改：组锁或来源锁任一成立。 */
  readonly locked: boolean
  /** 被来源锁住的那一维；面板用它写"此配置被来源锁定"。 */
  readonly lockedBySource: boolean
  readonly edges: readonly ConfigEdgeView[]
  readonly refs: readonly string[]
  readonly prompt: string
  readonly dirty: DirtyState
  readonly source: ConfigSource
  /**
   * 这条配置登记给 DSH 的权限项；缺省 = 没登记（老 Host 也永远不下发它）。
   * 读的一律是 `!== undefined`，不要拿 `null` 当"没有"。
   */
  readonly dshPreset?: DshPreset
}

/** 组的只读视图；`display` 是"语言 → 显示名"。 */
export interface GroupView {
  readonly id: string
  readonly display: Readonly<Record<string, string>>
  readonly owner: string
  readonly editable: boolean
  readonly working: boolean
}

/** 候选：切换列表里能被用户选中的配置。 */
export interface CandidateView {
  readonly group: string
  readonly name: string
  readonly display: string
}

/** 每组的生效配置；`working` 是组的全局开关。 */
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

/**
 * 工具目录项（线协议形状）。
 *
 * 只有名字、说明和 MCP 服务器名：`readOnly` / `destructive` / `idempotent` /
 * `openWorld` 与"所属插件"在 DSH 的工具定义里根本不存在（`ToolDefinition` /
 * `ToolRegistrationOptions` 没有这些字段，`dsh-mcp-client` 也没映射 MCP annotations），
 * 所以面板不做那四项筛选、也不按来源分组。
 */
export interface ToolInfo {
  readonly name: string
  readonly description?: string
  /** MCP 服务器名（`mcp__<server>__<tool>` 的 `<server>`）；非 MCP 时缺省。 */
  readonly mcpServer?: string
}

export interface DegradedView {
  readonly active: boolean
  readonly code?: 'storage-open-failed' | 'repository-init-failed'
  readonly detail?: string
}

/** 一张图坏在哪；`reason` 为 `cycle` 时带链路。 */
export interface BrokenView {
  readonly reason: 'cycle' | 'same-level-conflict'
  readonly cycle?: readonly string[]
  readonly level?: number
  readonly include?: readonly string[]
  readonly exclude?: readonly string[]
}

/** 同源、相对文档的端点；末尾没有斜杠，宿主挂在 `/api/tool-admission`。 */
export const ENDPOINT_PATH = 'api/tool-admission'

/**
 * 面板自己的界面开关，来自 Host 行的 `config`。
 *
 * 整个字段可缺省：老 Host 不下发时按默认处理（`showSwitcher` 缺省 true），
 * 行为与没有这个开关时完全一致。
 */
export interface UiView {
  /** 是否显示输入区的「工具 ▾」切换器；只有显式 false 才隐藏。 */
  readonly showSwitcher?: boolean
}

/** 面板一次拉取的全量状态。 */
export interface Snapshot {
  readonly revision: number
  readonly session?: string
  readonly degraded: DegradedView
  readonly groups: readonly GroupView[]
  readonly configs: readonly ConfigView[]
  readonly candidates: readonly CandidateView[]
  readonly active: readonly ActiveConfigView[]
  readonly tools: readonly ToolInfo[]
  /** 为真时 `tools` 必为空：显示"不可用"，不是"没有工具"。 */
  readonly toolsUnavailable: boolean
  /** 这次列的是谁的视角：当前会话的 agent，或"没有视角"（不做全局兜底）。 */
  readonly toolsScope: 'session' | 'none'
  /**
   * 这个会话是否**整体豁免**准入。
   *
   * 可选字段：Host 只在"带 `session` 且该会话豁免"时下发 `true`；老 Host 根本
   * 没有这个字段，所以读的一律是 `snapshot.exempt === true`。
   *
   * 为什么要单列一个标志：豁免会话的 `active` 也是空数组（不套任何配置，组默认
   * 也不套），光看 `active` 会把"整体豁免"说成"未启用"。
   */
  readonly exempt?: boolean
  /**
   * 权限项注入层当前能不能用。
   *
   * `ready: false` 时不要按 `dshPreset` 过滤切换器：DSH 那边没有这一项，藏了就两个入口都没了。
   * 字段缺省视为可用（老宿主）。
   */
  readonly dshPresets?: { readonly ready: boolean; readonly reason?: string }
  /** 键为「组/配置」；没有坏图时缺省。 */
  readonly broken?: Readonly<Record<string, BrokenView>>
  /**
   * 面板自己的界面开关，来自 Host 行的 `config`。
   *
   * 整个字段可缺省：老 Host 不下发时按默认处理（`showSwitcher` 缺省 true），
   * 行为与没有这个开关时完全一致。
   */
  readonly ui?: UiView
}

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

/** 服务端错误 + 客户端本地的传输错误（`network` 只在这里出现）。 */
export interface ApiError {
  readonly code: ApiErrorCode | 'network'
  readonly message: string
  readonly field?: string
  readonly group?: string
  readonly name?: string
  readonly target?: string
  readonly detail?: string
  readonly conflict?: WouldBreakConflict
}

/** `would-break` 的冲突现场。 */
export interface WouldBreakConflict {
  readonly cycle?: readonly string[]
  readonly level?: number
  readonly include?: readonly string[]
  readonly exclude?: readonly string[]
}

export interface PingData {
  readonly revision: number
  readonly changed: boolean
}

export interface ToolsData {
  readonly tools: readonly ToolInfo[]
  readonly toolsUnavailable: boolean
}

/** `ui` 的回包：整张快照之外唯一被客户端用到的界面策略。 */
export interface UiData {
  readonly ui: UiView
}

/** 写请求的回包：一律带新快照；只有 `addConfig` 多带 `created`/`key`。 */
export interface WriteData {
  readonly snapshot: Snapshot
  readonly created?: boolean
  readonly key?: string
}

/**
 * 一条子代理规则的线协议形状（`src/host/subagent/rules.ts` 的 `SubagentRuleView`）。
 *
 * 规则**不在** `Snapshot` 里：Host 把它单列成 `rules` op，所以它有自己的读与回包。
 */
export interface SubagentRuleView {
  readonly name: string
  /** 「组/配置」可读名；`null` = 规则存在但**不激活**。 */
  readonly config: string | null
  readonly note: string | null
  readonly updated_at: string
  /** 当前在线的同名子会话数；改规则后提示"已切换"用它。 */
  readonly online: number
}

/** `rules` 的回包。 */
export interface RulesData {
  readonly rules: readonly SubagentRuleView[]
}

/**
 * 规则写 op 的回包：**没有 `snapshot`**，只有这一条与全量规则。
 *
 * 所以它不能走 {@link WriteData} 那条路（`store.write` 要靠 `snapshot.revision`
 * 更新状态）；`store.writeRule` 是独立的一条。
 */
export interface RuleWriteData extends RulesData {
  /** `addRule` 独有：刚写入的那一条（`online` 已是重绑后的计数）。 */
  readonly rule?: SubagentRuleView
  /** `removeRule` 独有：删之前存不存在。 */
  readonly removed?: boolean
}

/**
 * 单独刷一次工具目录。
 *
 * 面板主路径不用它：`snapshot` 已经带 `tools` / `toolsUnavailable` / `toolsScope`。
 * 目录是**会话视角**的，这个 op 也一样 —— 不传 `session` 时 Host 一律回
 * `toolsUnavailable: true` + `toolsScope: 'none'`，所以真要调就必须带上当前会话。
 */
export type ReadRequest =
  | { readonly op: 'snapshot'; readonly session?: string }
  | { readonly op: 'ping'; readonly revision: number }
  | { readonly op: 'tools'; readonly session?: string }
  /**
   * 只读的界面策略：只为「输入区切换器该不该注册」这一次 bootstrap 存在。
   * 整张快照太重（要算配置、图、工具目录），这个 op 只回 `{ ui }`。
   */
  | { readonly op: 'ui' }
  /**
   * 子代理规则列表。规则不在快照里（Host 单列这个 op），所以没有 `session`，
   * 换 revision 的 ping 也不会带它——要新数据就显式再拉一次。
   */
  | { readonly op: 'rules' }

/** 写 op 的公共字段；`session` 只决定"回哪一份快照"。 */
export interface WriteBase {
  readonly session?: string
  readonly group: string
  readonly name: string
}

export type WriteRequest =
  | (WriteBase & { readonly op: 'resetConfig' })
  | (WriteBase & { readonly op: 'removeConfig' })
  | (WriteBase & { readonly op: 'setListed'; readonly listed: boolean })
  /**
   * 登记/清除这条配置的 DSH 权限项。`preset: null` = 清除。
   * 字段名叫 `preset` 而不是 `dshPreset`：它描述"设成什么值"，与 Host 请求体逐字一致。
   */
  | (WriteBase & { readonly op: 'setDshPreset'; readonly preset: DshPreset | null })
  | (WriteBase & { readonly op: 'renameConfig'; readonly newName: string })
  | (WriteBase & { readonly op: 'clearRefOverride'; readonly ref: string })
  | (WriteBase & { readonly op: 'clearEdgeOverride'; readonly tool: string })
  | (WriteBase & { readonly op: 'setEdge'; readonly tool: string; readonly state: EdgeState })
  | (WriteBase & { readonly op: 'setRef'; readonly ref: string; readonly included: boolean })
  | (WriteBase & { readonly op: 'setMode'; readonly mode: Mode })
  | (WriteBase & { readonly op: 'setPrompt'; readonly prompt: string })
  | {
      readonly op: 'addConfig'
      readonly session?: string
      readonly group: string
      readonly name: string
      readonly mode?: Mode
      readonly edges?: Readonly<Record<string, EdgeState>>
      readonly refs?: readonly string[]
      readonly prompt?: string
      readonly listed?: boolean
    }
  | { readonly op: 'setWorking'; readonly session?: string; readonly group: string; readonly working: boolean }
  | { readonly op: 'setActive'; readonly session?: string; readonly group: string; readonly name: string | null }
  /**
   * 新增/覆盖一条子代理规则。`config` 必填但可为 `null`（登记但不激活）。
   *
   * **不带 `session`**：Host 的规则写请求是 `strictObject`，多一个字段就 400
   * （和其余写 op 不同，它们都收 `session`）。
   */
  | {
      readonly op: 'addRule'
      readonly name: string
      readonly config: string | null
      readonly note?: string | null
    }
  | { readonly op: 'removeRule'; readonly name: string }

/** 规则写 op；回包形状与其余写 op 不同（见 {@link RuleWriteData}）。 */
export type RuleWriteRequest = Extract<WriteRequest, { readonly op: 'addRule' | 'removeRule' }>

export type RequestBody = ReadRequest | WriteRequest

/** 成功信封。 */
export interface OkEnvelope<T> {
  readonly ok: true
  readonly data: T
}

/** 失败信封。 */
export interface FailEnvelope {
  readonly ok: false
  readonly error: ApiError
}

export type Envelope<T> = OkEnvelope<T> | FailEnvelope

/**
 * 把写请求收敛成线上形状。
 *
 * 现在线上就叫 `name`；如果 Host 改成 `config`，只改这里返回对象的键名与
 * {@link WriteRequest} 的字段，组件不用动。
 * @param request - 组件发出的写请求。
 * @returns 可直接 `JSON.stringify` 的请求体。
 */
export function writeBody(request: WriteRequest): WriteRequest {
  return request
}

/** 判断是不是写请求。 */
export function isWrite(request: RequestBody): request is WriteRequest {
  return !(
    request.op === 'snapshot'
    || request.op === 'ping'
    || request.op === 'tools'
    || request.op === 'ui'
    || request.op === 'rules'
  )
}
