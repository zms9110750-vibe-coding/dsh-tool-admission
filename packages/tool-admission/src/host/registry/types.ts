/**
 * 注册表对外的公开契约：只描述形状。
 * 这里刻意不 import 存储层的行类型：调用方（面板、host 入口、外部 mod）
 * 应该只看到「组 / 配置 / 可读名」，看不到 U+001F 复合键与表结构。
 */

import type { ConfigNode, DshPreset, EdgeState, Mode } from '../../shared/types.js'
import type { WouldBreakConflict, WouldBreakReason } from './errors.js'

/** 配置的来源。只有 `user` 的配置是用户自建、改动直接写自身；其余两类有基线。 */
export type ConfigSource = 'user' | 'registrant' | 'provider'

/** 事件里出现的变化种类；一次成功写只发一条。 */
export type RegistryChangeKind =
  | 'group-registered'
  | 'config-added'
  | 'config-edited'
  | 'config-renamed'
  | 'config-removed'
  | 'locked'
  | 'activated'
  | 'exempt-changed'
  | 'working-changed'
  | 'config-reset'
  | 'provider-registered'

/** 编辑方法改的是哪一类条目；`target` 指明具体是哪个工具边、哪条引用或哪个新名字。 */
export type ConfigField = 'edges' | 'refs' | 'mode' | 'prompt' | 'listed' | 'dshPreset'

/**
 * `tool-admission/changed` 的载荷。
 * 订阅方只需要知道"哪条配置变了"就能重画，所以编辑类事件统一成 `config-edited` + `field`，
 * 而不是一个字段一种 kind。
 *
 * `locked` 同时承载两种锁：组级只带 `group` + `editable`；配置级带 `group` + `config` +
 * `sourceLocked`。面板只轮询 revision、不解析 kind，所以两者合一足够。
 */
export interface RegistryChange {
  readonly kind: RegistryChangeKind
  readonly group?: string
  /** 「组/配置」可读名；`group-registered` 等不以配置为单位的事件没有它。 */
  readonly config?: string
  readonly session?: string
  readonly working?: boolean
  readonly editable?: boolean
  /** 配置级锁的当前状态；只有配置锁变化的事件带它。 */
  readonly sourceLocked?: boolean
  readonly field?: ConfigField
  /** 改的是哪条边（工具名）或哪条引用（「组/配置」）。 */
  readonly target?: string
  /** provider 一次提交带来的配置数。 */
  readonly count?: number
}

/**
 * 注册表只依赖宿主上下文里的一小块：`emit`。
 * 用结构类型而不是 cordis 的 `Context`，单测可以直接传一个记录器。
 */
export interface RegistryContext {
  emit(event: 'tool-admission/changed', change: RegistryChange): void
  /**
   * 一条配置被删除/改名之后的级联钩子（指向它的外部数据要跟着清理）。
   *
   * 在写队列**之外**被 await：钩子内部可以安全地再走 `setActive` / `setSessionExempt`
   * 这类同样入队的写，不会和当前这次删除/改名互相等待。
   * 钩子失败不会让已经落库的删除/改名失败。
   */
  configGone?(config: string, kind: 'removed' | 'renamed'): Promise<void> | void
}

/** 组的只读视图；`display` 是"语言 → 显示名"，缺语言时由界面回退到 `id`。 */
export interface GroupView {
  readonly id: string
  readonly display: Readonly<Record<string, string>>
  readonly owner: string
  readonly editable: boolean
  readonly working: boolean
}

/** 候选：切换列表里能被用户选中的配置。`display` 就是规范化后的完整配置名。 */
export interface CandidateView {
  readonly group: string
  readonly name: string
  readonly display: string
}

/** 生效视图里的一条显式边。`无关` 按定义没有这条边，所以不出现 `unset`。 */
export interface ConfigEdgeView {
  readonly tool: string
  readonly state: 'include' | 'exclude'
}

/**
 * 一条配置的生效视图：脏层已盖、锁住时回到基线（由 `dirty.applied` 与两个锁字段说明）。
 * 给 `config_view` 工具与面板共用；`edges`/`refs` 只列**显式**条目。
 */
export interface ConfigView {
  /** 「组/配置」可读名，与 `evaluate` 的输出一致。 */
  readonly key: string
  readonly group: string
  readonly name: string
  /** 规范化后的完整配置名，与 `candidates()` 一致。 */
  readonly display: string
  readonly mode: Mode
  /**
   * 现在能不能改内容：组被锁或来源锁住任一成立即为真。
   * 面板的禁用态只读这一个字段，所以老的 UI 不用改也能正确只读。
   */
  readonly locked: boolean
  /**
   * 这条配置是否被它的来源（注册方）锁住。
   * 只存内存、不落库：进程重启后由注册方在注册载荷里重新声明。
   */
  readonly lockedBySource: boolean
  readonly edges: readonly ConfigEdgeView[]
  readonly refs: readonly string[]
  readonly prompt: string
  readonly dirty: DirtyState
  readonly source: ConfigSource
  /**
   * 注册给 DSH 的权限项；缺省 = 没注册。
   *
   * 只描述"这条配置登记了什么"，不代表已经把它写进 DSH：落盘与生效是两件事，
   * 视图只回答存了什么，免得面板显示的东西和存储对不上。
   */
  readonly dshPreset?: DshPreset
}

/** 组的激活快照；`working` 是组的全局开关，不工作的组也会出现在这里，由调用方决定怎么用。 */
export interface ActiveConfig {
  readonly group: string
  readonly config: ConfigNode
  readonly working: boolean
}

/** 责任链上拦下的一条配置；没写话术时 `message` 缺省，由话术层用兜底。 */
export interface AdmissionDenial {
  readonly config: string
  readonly message?: string
}

/**
 * 脏覆盖的明细。
 * `present` = 库里有脏行；`applied` = 此刻是否真的盖在基线上（组锁或来源锁成立时为假）。
 * `refs`/`edges` 列出"哪一条"有覆盖（面板要画到具体行上），与 `applied` 无关——
 * 锁住时覆盖仍在、仍可重置，只是不参与解析。
 *
 * 覆盖只记"用户改成了什么"，不记墓碑：把基线边改成「无关」= 删除那条脏行（回到没改过），
 * 所以正常情况下这里不会出现 `unset` / `included:false`；旧库里遗留的墓碑在读入时被忽略。
 */
export interface DirtyState {
  readonly present: boolean
  readonly applied: boolean
  /** 有覆盖的引用目标（用户后加的引用），「组/配置」。 */
  readonly refs: string[]
  /** 有覆盖的工具名（改成 include / exclude 的那些）。 */
  readonly edges: string[]
  readonly mode: boolean
  readonly prompt: boolean
}

/** 新建配置的结果：面板要区分"新建了"与"命中已有、原样保留"，并拿到可读名。 */
export interface AddConfigResult {
  readonly created: boolean
  readonly key: string
}

/** 坏图快照：给 HTTP/面板用，判定与 `evaluate` 同源。 */
export interface GraphHealth {
  readonly broken: boolean
  readonly reason?: WouldBreakReason
  readonly detail?: WouldBreakConflict
}

export interface RegisterGroupParams {
  readonly id: string
  readonly display?: Readonly<Record<string, string>>
  /** 缺省 `registrant`；用户组固定为 `user`。 */
  readonly owner?: string
}

/** 注册方与用户建配置时共用的字段；`listed` 只在用户组句柄上可用。 */
export interface ConfigDraft {
  readonly name: string
  readonly mode?: Mode
  readonly edges?: Readonly<Record<string, EdgeState>>
  readonly refs?: readonly string[]
  /** 拒绝时说的话；空串等于没写。 */
  readonly message?: string
  /**
   * 配置级锁：注册方对自己提交的每条配置声明"这条锁不锁"。
   * 只对已有基线、有脏层的外部配置有意义（用户组声明会被 `invalid` 拒掉）；
   * 只存内存，重启后要重新声明。锁住时用户不能改内容，但重置与单条撤回照旧可用。
   */
  readonly locked?: boolean
}

export interface AddConfigParams extends ConfigDraft {
  readonly group: string
}

export interface UserConfigDraft extends ConfigDraft {
  /** 只有用户配置能进候选列表。 */
  readonly listed?: boolean
}

/**
 * 锁的入口只有组级一项（用户/UI 操作）；传 `config` 会被拒。
 * 配置级锁不是这里设的：它由注册方在 `addConfig` / `provide()` 的载荷里逐条声明，只存内存。
 */
export interface LockParams {
  readonly group: string
  readonly editable: boolean
}

export interface SetActiveParams {
  /** 给了就是会话覆盖；没给就写组的默认激活。 */
  readonly session?: string
  readonly group: string
  /** `null` = 取消该层选择（有会话则回落组默认）。 */
  readonly config: string | null
}

export interface SetWorkingParams {
  readonly group: string
  readonly working: boolean
}

export interface ResetConfigParams {
  readonly group: string
  readonly config: string
}

export interface DirtyStateParams {
  readonly group: string
  readonly config: string
}

/**
 * 改一条边的生效值。
 * 外部配置写的是覆盖层：`unset` = 「无关」= 没改过 = 删掉那条脏行（回到基线/无数据），
 * 不是墓碑；用户配置改的是自己的基线（`unset` 就是删掉基线行）。
 */
export interface SetEdgeParams {
  readonly group: string
  readonly config: string
  readonly tool: string
  readonly state: EdgeState
}

/**
 * 改一条引用。外部配置 `included:false` = 删掉那条脏引用（回到没改过），
 * 所以它撤不掉基线里的引用，只能撤回用户自己加的那条。
 */
export interface SetRefParams {
  readonly group: string
  readonly config: string
  /** 被引用的配置，写作「组/配置」。 */
  readonly ref: string
  readonly included: boolean
}

export interface SetModeParams {
  readonly group: string
  readonly config: string
  readonly mode: Mode
}

export interface SetPromptParams {
  readonly group: string
  readonly config: string
  readonly prompt: string
}

/** 删掉一条引用的覆盖，回到基线；锁不挡，只删这一条。 */
export interface ClearRefOverrideParams {
  readonly group: string
  readonly name: string
  /** 被引用的配置，写作「组/配置」。 */
  readonly ref: string
}

/** 删掉一条工具边的覆盖（旧库里可能还有 `unset` 墓碑）；锁不挡，只删这一条。 */
export interface ClearEdgeOverrideParams {
  readonly group: string
  readonly name: string
  readonly tool: string
}

/** 候选开关：只对用户配置有效。 */
export interface SetListedParams {
  readonly group: string
  readonly name: string
  readonly listed: boolean
}

/**
 * 登记这条配置对应的 DSH 权限项；只对用户配置有效。
 *
 * `preset: null` 表示清除登记（回到普通配置），不另开一个 `clearDshPreset`：
 * 两者写的是同一个字段、同一条校验路径，分两个 op 只会让面板多一个必须记住的分支。
 */
export interface SetDshPresetParams {
  readonly group: string
  readonly name: string
  readonly preset: DshPreset | null
}

/** 改名：只允许用户配置，新名走与建配置同一套规范化与重名校验。 */
export interface RenameConfigParams {
  readonly group: string
  readonly name: string
  readonly newName: string
}

/** 删配置：只允许用户配置；引用、脏数据、会话/组激活一起级联清理。 */
export interface RemoveConfigParams {
  readonly group: string
  readonly name: string
}

/** provider 提交的一条配置；只给覆写，没提到的工具/引用就是"无关"。 */
export interface ProviderConfig {
  readonly name: string
  readonly edges?: Readonly<Record<string, EdgeState>>
  readonly refs?: readonly string[]
  /**
   * 这条配置锁不锁。整组提交是完整快照：**没声明 = 不锁**，
   * 所以每次提交都会重建该组的锁集合（不再给的旧配置也顺带解锁）。
   */
  readonly locked?: boolean
}

/** `provide()` 同步返回的整组数据。`group` 若给，必须等于注册时的 `name`。 */
export interface ProviderPayload {
  readonly group?: string
  readonly configs: readonly ProviderConfig[]
}

export interface ProviderRegistration {
  readonly name: string
  provide(): ProviderPayload
}

/** `registerGroup` 的返回值：绑定了组的建配置与加锁入口。 */
export interface RegistrarGroupHandle {
  readonly id: string
  addConfig(draft: ConfigDraft): Promise<AddConfigResult>
  lock(editable: boolean): Promise<void>
}

/** 用户组句柄：只有这里能设 `listed`（候选）。 */
export interface UserGroupHandle {
  readonly id: string
  addConfig(draft: UserConfigDraft): Promise<AddConfigResult>
  lock(editable: boolean): Promise<void>
}
