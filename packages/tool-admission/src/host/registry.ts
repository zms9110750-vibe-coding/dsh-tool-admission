/**
 * 注册表：把 Repository 的持久化与 `shared/graph` 的纯算法接成协同接口。
 *
 * 三条不变量：
 * 1. 读同步：状态在构造时一次性读进内存；写路径固定「先落库、再改内存、再 emit」，
 *    落库失败时内存与事件都不动。
 * 2. 对外只出现可读名（`组/配置`）：U+001F 复合键只在 keys.ts 与存储调用处出现。
 * 3. 单个配置的失败只影响它自己：坏图、坏行、求值抛错都只让它不表态。
 *
 * 脏数据的覆盖层只有一层：外部配置被用户改过的条目写 `dirty_edges` / `dirty_refs` /
 * `dirty_configs`，锁住时这些行仍在库里但不参与解析——锁的是"现在请用我的定义"，
 * 不是"删掉你以前改的"（注册与权限 v0.1-1）。
 *
 * 两类锁：
 * - 组级锁由用户/面板操作（`lock({group, editable})`），落在 `groups.editable`。
 * - 配置级锁由注册方在注册载荷里逐条声明（`locked`），**只存内存**（`sourceLocks`），
 *   进程重启后由注册方重新声明。两者任一成立即"不能改内容"，重置/单条撤回不受影响。
 *
 * 「无关」= 没改过：外部配置把某条边/引用设成"无关"就是删掉那条脏行、回到基线
 * （基线有就还是基线，基线没有就真的没有数据），不再写 `unset` / `included:false` 墓碑。
 * 代价是"基线有边、用户想强制无关"无法表达——这是产品裁决，不是缺漏。
 * 面板的三态循环因此对基线边退化成两态（第三次点击落回基线值），这是接受的观感。
 */

import type { ConfigNode, DshPreset, EdgeState, Mode } from '../shared/types.js'
import { evaluate as evaluateGraph, resolveScope as resolveScopeGraph } from '../shared/graph.js'
import type { ToolAdmissionRepository } from './storage.js'
import { dshPresetSchema } from './storage/schema.js'
import type { ConfigRecord, DirtyConfigRecord, GroupRecord } from './storage/schema.js'
import type { ProviderDraft } from './registry/provider.js'
import { validateProviderPayload } from './registry/provider.js'
import { brokenState, reverseReach } from './registry/graph-health.js'
import type { BrokenState } from './registry/graph-health.js'
import { WouldBreakError, RegistryError } from './registry/errors.js'
import type { WouldBreakConflict } from './registry/errors.js'
import {
  assertEdgeState,
  assertGroupId,
  assertMode,
  assertToolName,
  fromStorageKey,
  normalizeNameOrThrow,
  parseReference,
  readableName,
  splitReadable,
  storageKeyOf,
  USER_GROUP,
} from './registry/keys.js'
import type {
  ActiveConfig,
  AdmissionDenial,
  AddConfigParams,
  AddConfigResult,
  CandidateView,
  ClearEdgeOverrideParams,
  ClearRefOverrideParams,
  ConfigEdgeView,
  ConfigSource,
  ConfigView,
  DirtyState,
  DirtyStateParams,
  GraphHealth,
  GroupView,
  LockParams,
  ProviderRegistration,
  RegisterGroupParams,
  RegistrarGroupHandle,
  RegistryChange,
  RegistryContext,
  RemoveConfigParams,
  RenameConfigParams,
  ResetConfigParams,
  SetActiveParams,
  SetDshPresetParams,
  SetEdgeParams,
  SetListedParams,
  SetModeParams,
  SetPromptParams,
  SetRefParams,
  SetWorkingParams,
  UserConfigDraft,
  UserGroupHandle,
} from './registry/types.js'

// 公开契约跟着类一起导出，host 入口与面板只 import 一次。
export * from './registry/types.js'
export * from './registry/errors.js'

/** 解析后的配置：图节点、生效模式、生效话术。 */
interface ResolvedConfig {
  readonly node: ConfigNode
  readonly mode: Mode
  readonly prompt: string
}

/** 一条旧库墓碑（读入时已当"没改过"，这里只记着待删的存储键）。 */
interface StaleTombstones {
  /** 配置的存储键（U+001F 复合键）。 */
  readonly config: string
  /** `dirty_edges` 里 `state==='unset'` 的工具名。 */
  readonly edges: readonly string[]
  /** `dirty_refs` 里 `included===false` 的被引用存储键。 */
  readonly refs: readonly string[]
}

/** 字符串排序：不用 localeCompare，避免不同机器给出不同顺序。 */
function byText(a: string, b: string): number {
  if (a < b) return -1
  if (a > b) return 1
  return 0
}

export class Registry {
  private readonly repository: ToolAdmissionRepository
  private readonly ctx: RegistryContext | undefined

  private readonly groups = new Map<string, GroupRecord>()
  /** 可读名 → 基线配置行。 */
  private readonly configs = new Map<string, ConfigRecord>()
  /** 可读名 → 基线边（不含 `unset`：无关就是没有行）。 */
  private readonly baselineEdges = new Map<string, Map<string, EdgeState>>()
  /** 可读名 → 基线引用（全是可读名）。 */
  private readonly baselineRefs = new Map<string, Set<string>>()
  private readonly dirtyEdges = new Map<string, Map<string, EdgeState>>()
  private readonly dirtyRefs = new Map<string, Map<string, boolean>>()
  private readonly dirtyConfigs = new Map<string, DirtyConfigRecord>()
  /**
   * 配置级锁：可读名集合。**刻意不落库**——它是注册方每次提交时对"这条锁不锁"的声明，
   * 天然是内存态，重启后要重新声明。
   *
   * 放独立一行而不是塞进 `ConfigRecord`：`putConfig` 会把整条 record 原样写进 `configs`
   * 表（存储域的 put 不做 schema 校验），塞进 record 就等于埋一个"哪天顺手写盘"的坑。
   * `reload()` 只清存储派生的索引，不动这张表。
   */
  private readonly sourceLocks = new Set<string>()
  /** 旧库里遗留的墓碑行（`unset` 脏边 / 删除脏引用），`ready` 里尽力清掉。 */
  private readonly staleTombstones: StaleTombstones[] = []
  /** 组 → 默认激活的可读名。 */
  private readonly groupStates = new Map<string, string>()
  /** 会话 → 组 → 激活的可读名。 */
  private readonly sessionStates = new Map<string, Map<string, string>>()
  /**
   * 整体豁免准入的会话（只可能是子代理会话，`lead` 永远不进来）。
   *
   * 与"没有激活配置"是两回事：没有激活配置时会回落到组默认，而豁免是**任何配置都不套**。
   * 存在 `session_state` 的 `exempt` 行里（`config` 为 null），这里只是它的内存镜像。
   */
  private readonly exemptSessions = new Set<string>()

  /** 有效配置缓存与求值图缓存；任何写成功后一起作废。 */
  private resolvedCache: Map<string, ResolvedConfig> | undefined
  private tableCache: Map<string, ConfigNode> | undefined

  /**
   * 写队列的队尾。
   * 「await 落库 → 改内存」中间一旦插进另一次写，内存与库就会分叉；
   * 队列让所有改状态的写串行，读不受影响（仍然同步读内存）。
   */
  private writeTail: Promise<void> = Promise.resolve()

  /**
   * 用户组的补建结果。构造是同步的，而补建要落库，所以单列一个 Promise。
   * `Registry.open` 已经等过它；直接 new 的调用方要自己 await。
   */
  readonly ready: Promise<void>

  constructor(repository: ToolAdmissionRepository, ctx?: RegistryContext) {
    this.repository = repository
    this.ctx = ctx
    this.load()
    this.ready = this.enqueue(async () => {
      await this.ensureUserGroupNow()
      await this.cleanupTombstonesNow()
    })
    // 没 await ready 的调用方不该在存储写失败时看到 unhandled rejection；
    // 需要错误的人仍然能从 ready 上拿到。
    void this.ready.catch(() => {})
  }

  /** 建好并通过 `ready` 之后再交出去，避免调用方拿到一个还没有用户组的实例。 */
  static async open(
    repository: ToolAdmissionRepository,
    ctx?: RegistryContext,
  ): Promise<Registry> {
    const registry = new Registry(repository, ctx)
    await registry.ready
    return registry
  }

  // ── 只读（同步，读内存） ──────────────────────────────────────────────

  listGroups(): readonly GroupView[] {
    return [...this.groups.values()]
      .sort((a, b) => byText(a.id, b.id))
      .map((group) => ({
        id: group.id,
        display: { ...group.display },
        owner: group.owner,
        editable: group.editable,
        working: group.working,
      }))
  }

  /**
   * 候选 = 用户配置里 `listed` 为真的那些。
   * 外部配置永远不进候选：它的激活由注册方自己决定（协同接口 v0.1-16「为什么外部配置不能设候选」）。
   * `display` 用规范化后的完整配置名——切换器列的是"能激活哪套配置"，用户靠配置名认它。
   */
  candidates(): readonly CandidateView[] {
    const out: CandidateView[] = []
    for (const record of this.configs.values()) {
      if (record.source !== 'user' || record.listed !== true) continue
      out.push({ group: record.group, name: record.name, display: record.name })
    }
    return out.sort(
      (a, b) => byText(a.group, b.group) || byText(a.name, b.name),
    )
  }

  /**
   * 该组（省略则全部）配置的**生效**视图：脏层已盖、锁住时回到基线。
   *
   * 和 `evaluate` 共用 `resolve` / `compute` 这同一份合并逻辑——视图若另算一套，
   * 迟早会出现"面板显示包含、判定却排除"。`group` 不存在时返回空数组：
   * 面板在组被删/切换的竞态里不该抛。
   *
   * `locked` 是"现在能不能改"的合并位（组锁或来源锁），`lockedBySource` 单独标出
   * 来源锁，让面板能写"此配置被来源锁定"。
   */
  listConfigs(group?: string): readonly ConfigView[] {
    if (group !== undefined && !this.groups.has(group)) return []

    const out: ConfigView[] = []
    for (const record of this.configs.values()) {
      if (group !== undefined && record.group !== group) continue
      const key = readableName(record.group, record.name)
      const resolved = this.resolve(key)
      if (resolved === undefined) continue

      const edges: ConfigEdgeView[] = []
      for (const [tool, state] of resolved.node.edges) {
        // `unset` 不进视图：按定义它就没有这条边。
        if (state !== 'include' && state !== 'exclude') continue
        edges.push({ tool, state })
      }
      edges.sort((a, b) => byText(a.tool, b.tool))

      const lockedBySource = this.isSourceLocked(key)
      out.push({
        key,
        group: record.group,
        name: record.name,
        display: record.name,
        mode: resolved.mode,
        locked: lockedBySource || !this.isEditable(record.group),
        lockedBySource,
        edges,
        refs: [...resolved.node.refs].sort(byText),
        prompt: resolved.prompt,
        dirty: this.dirtyState({ group: record.group, config: record.name }),
        source: this.normalizeSource(record.source),
        // 键缺失才是"没注册"：写成 `dshPreset: undefined` 会让线协议上多一个 null/undefined，
        // 面板就得同时判 `=== undefined` 和 `=== null` 两种"没有"。
        ...(record.dshPreset === undefined ? {} : { dshPreset: record.dshPreset }),
      })
    }

    return out.sort((a, b) => byText(a.group, b.group) || byText(a.name, b.name))
  }

  /**
   * 脏覆盖的明细。
   * `present/applied` 是"有没有 / 此刻算不算"；`refs/edges/mode/prompt` 是"哪几条"，
   * 与锁无关——锁住时覆盖仍然存在、仍然可重置，只是不参与解析。
   */
  dirtyState(params: DirtyStateParams): DirtyState {
    const key = readableName(params.group, params.config)
    const record = this.configs.get(key)
    if (record === undefined) {
      return { present: false, applied: false, refs: [], edges: [], mode: false, prompt: false }
    }
    const present = this.hasDirty(key)
    const applied =
      present &&
      record.source !== 'user' &&
      this.isEditable(params.group) &&
      !this.isSourceLocked(key)
    const patch = this.dirtyConfigs.get(key)
    return {
      present,
      applied,
      refs: [...(this.dirtyRefs.get(key)?.keys() ?? [])].sort(byText),
      edges: [...(this.dirtyEdges.get(key)?.keys() ?? [])].sort(byText),
      mode: patch?.mode !== undefined,
      prompt: patch?.prompt !== undefined,
    }
  }

  /**
   * 以该配置为根、沿「包含」引用可达的配置集合（含自身），跨组。
   * 未知配置返回空集合：悬空引用不是错误，但"算一个不存在的配置"没有意义。
   */
  resolveScope(config: string): Set<string> {
    const parts = splitReadable(config)
    if (parts === undefined) return new Set()
    const name = normalizeNameOrThrow(parts.name)
    const key = readableName(parts.group, name)
    if (!this.configs.has(key)) return new Set()
    return resolveScopeGraph(key, this.graph())
  }

  /**
   * 所有有激活配置的组，带 `working` 标记。
   * 会话覆盖优先、没有覆盖回落组默认；不工作的组也返回，由 `evaluate` 自己过滤。
   * 整体豁免的会话没有任何激活配置（组默认也不套），所以直接返回空数组。
   */
  activeConfigs(session?: string): readonly ActiveConfig[] {
    if (session !== undefined && this.exemptSessions.has(session)) return []
    const out: ActiveConfig[] = []
    const groups = [...this.groups.values()].sort((a, b) => byText(a.id, b.id))
    for (const group of groups) {
      const override = session === undefined ? undefined : this.sessionStates.get(session)?.get(group.id)
      const selected = override ?? this.groupStates.get(group.id)
      if (selected === undefined) continue
      const record = this.configs.get(selected)
      if (record === undefined) continue
      const resolved = this.resolve(selected)
      if (resolved === undefined) continue
      out.push({ group: group.id, config: resolved.node, working: group.working })
    }
    return out
  }

  /**
   * 责任链求值：对每个「在工作」的组里激活的配置各算一遍，**不短路**。
   *
   * - 空数组：没有激活配置、全部配置都放行、或全部不表态（坏图/坏行/求值抛错）；
   *   空数组就是"这一层不拦"，上层据此放行。
   * - 一条 / 多条：每个 `denied` 的配置各一条，带它自己的话术；没写话术则只有 `config`。
   * - 坏图：该配置不表态，其余配置继续算；坏图信息属于面板，不进口径。
   */
  evaluate(session: string | undefined, toolName: string): readonly AdmissionDenial[] {
    const denials: AdmissionDenial[] = []
    // 整体豁免：不套任何配置，哪怕组默认里还有一条在工作。
    if (session !== undefined && this.exemptSessions.has(session)) return denials
    const graph = this.graph()
    for (const active of this.activeConfigs(session)) {
      if (!active.working) continue
      try {
        const result = evaluateGraph(active.config.key, graph, toolName)
        if (result.kind !== 'denied') continue
        const resolved = this.resolve(active.config.key)
        const prompt = resolved?.prompt ?? ''
        denials.push(
          prompt.trim() === ''
            ? { config: active.config.key }
            : { config: active.config.key, message: prompt },
        )
      } catch {
        // 单个配置判定失败只让它不表态，不能连累同一条链上的其它配置。
      }
    }
    return denials
  }

  /**
   * 只按**指定配置**判定一次，不看各组的激活状态。
   *
   * 给「会话的 DSH 权限项就是这条配置」那条路用：权限项互斥，选中它就不再走组责任链。
   * 未知配置返回空数组（不表态），坏图/坏行同样只是不表态。
   */
  evaluatePinned(config: string, toolName: string): readonly AdmissionDenial[] {
    const denials: AdmissionDenial[] = []
    if (!this.configs.has(config)) return denials
    try {
      const graph = this.graph()
      const result = evaluateGraph(config, graph, toolName)
      if (result.kind !== 'denied') return denials
      const resolved = this.resolve(config)
      const prompt = resolved?.prompt ?? ''
      denials.push(
        prompt.trim() === ''
          ? { config }
          : { config, message: prompt },
      )
    } catch {
      // 单条配置判定失败只让它不表态，不能因此放行整条链。
    }
    return denials
  }

  /**
   * 某个配置当前的图坏不坏（含脏、锁后按锁算）。
   * 判定直接复用 `brokenState`：与 `evaluate`、`assertGraphIntact` 是同一份代码，
   * HTTP 快照不该自己再算一遍。未知/非法标识返回 `{ broken: false }`，不抛。
   */
  healthOf(config: string): GraphHealth {
    const parts = splitReadable(config)
    if (parts === undefined) return { broken: false }
    let name: string
    try {
      name = normalizeNameOrThrow(parts.name)
    } catch {
      return { broken: false }
    }
    const key = readableName(parts.group, name)
    if (!this.configs.has(key)) return { broken: false }
    const broken = brokenState(key, this.graph())
    if (broken === undefined) return { broken: false }
    return { broken: true, reason: broken.reason, detail: this.conflictOf(broken) }
  }

  // ── 写（异步：先落库、再改内存、再 emit） ────────────────────────────

  /** 建组并返回绑定句柄。保留 id `user` 与重名都拒。 */
  async registerGroup(params: RegisterGroupParams): Promise<RegistrarGroupHandle> {
    return this.enqueue(() => this.registerGroupNow(params))
  }

  private async registerGroupNow(params: RegisterGroupParams): Promise<RegistrarGroupHandle> {
    assertGroupId(params.id)
    if (this.groups.has(params.id)) {
      throw new RegistryError('invalid', `组 id 已存在：${params.id}`, { field: 'id', group: params.id })
    }

    const record: GroupRecord = {
      id: params.id,
      display: params.display === undefined ? {} : { ...params.display },
      owner: params.owner ?? 'registrant',
      editable: true,
      working: true,
    }
    await this.repository.putGroup(record)
    this.groups.set(record.id, record)
    this.changed({ kind: 'group-registered', group: record.id })
    return this.handleOf(record.id)
  }

  /**
   * 注册方建配置：只写基线，不接受候选。同名已存在时内容保留原样，返回 `created:false`。
   * 面板"新建后立刻进入改名"需要 key，也要区分新建与命中已有。
   *
   * `locked` 是"声明即事实"：命中已有配置时不动内容，但以本次声明重置来源锁
   * （注册方每次提交都在说"这条锁不锁"）。
   */
  async addConfig(params: AddConfigParams): Promise<AddConfigResult> {
    return this.createConfig({ ...params, listed: false })
  }

  /**
   * 锁只有组级一项（用户/面板入口）；传了 `config` 直接拒。
   * 配置级锁不在这里：它只能由注册方在 `addConfig` / `provide()` 里声明，且只存内存。
   * 用户组不能锁。
   *
   * 锁会让脏数据失效、露出基线图，因此它确实可能改变"实际生效"的图；
   * 但这是注册方的行为而不是内容编辑，故意不参与坏图检查——否则连锁都锁不上。
   */
  async lock(params: LockParams): Promise<void> {
    return this.enqueue(() => this.lockNow(params))
  }

  private async lockNow(params: LockParams): Promise<void> {
    if ('config' in params) {
      throw new RegistryError('invalid', '锁只支持组级，不接受 config；配置级锁由注册方在注册载荷里声明', { field: 'config', group: params.group })
    }
    const group = this.requireGroup(params.group)
    if (group.id === USER_GROUP) {
      throw new RegistryError('invalid', `组 '${USER_GROUP}' 不能锁`, { field: 'editable', group: group.id })
    }
    if (group.editable === params.editable) return

    await this.repository.putGroup({ ...group, editable: params.editable })
    this.groups.set(group.id, { ...group, editable: params.editable })
    // 锁决定脏数据是否生效，图必须重算。
    this.invalidate()
    this.changed({ kind: 'locked', group: group.id, editable: params.editable })
  }

  /** 给了 `session` 就写会话覆盖，否则写组默认；`config: null` 删掉该层选择。 */
  async setActive(params: SetActiveParams): Promise<void> {
    return this.enqueue(() => this.setActiveNow(params))
  }

  private async setActiveNow(params: SetActiveParams): Promise<void> {
    this.requireGroup(params.group)
    const value = params.config === null ? null : this.requireConfig(params.group, params.config).key
    const { session, group } = params

    if (session === undefined) {
      const current = this.groupStates.get(group) ?? null
      if (current === value) return
      await this.repository.setGroupState(group, value === null ? null : storageKeyOf(value))
      if (value === null) this.groupStates.delete(group)
      else this.groupStates.set(group, value)
      this.changed({
        kind: 'activated',
        group,
        ...(value === null ? {} : { config: value }),
      })
      return
    }

    const current = this.sessionStates.get(session)?.get(group) ?? null
    const currentlyExempt = this.exemptSessions.has(session)
    // 豁免是"独立的一层"：即使这一组没有显式选择，显式激活/取消也要能把它清掉。
    if (current === value && !currentlyExempt) return
    await this.repository.setSessionState(session, group, value === null ? null : storageKeyOf(value))
    if (value === null) {
      const byGroup = this.sessionStates.get(session)
      byGroup?.delete(group)
      if (byGroup !== undefined && byGroup.size === 0) this.sessionStates.delete(session)
    } else {
      this.nested(this.sessionStates, session).set(group, value)
    }
    if (currentlyExempt) {
      // 具体配置优先于豁免。同一 (session, user) 的行已被上面的写入覆盖或删除；
      // 改的是别的组时，豁免行还在，得显式删掉。
      if (group !== USER_GROUP) await this.repository.setSessionState(session, USER_GROUP, null)
      this.exemptSessions.delete(session)
    }
    this.changed({
      kind: 'activated',
      group,
      session,
      ...(value === null ? {} : { config: value }),
    })
  }

  /**
   * 该会话是否整体豁免准入。豁免会话不套任何配置（组默认也不套）。
   * `lead` 的会话不会进来：写入方只有子代理规则层，它只绑子会话。
   */
  isSessionExempt(session: string): boolean {
    return this.exemptSessions.has(session)
  }

  /** 当前带豁免投影的会话快照；子代理规则层启动回放时用来清理新库没有的豁免。 */
  listExemptSessions(): readonly string[] {
    return [...this.exemptSessions]
  }

  /**
   * 用**外部权威**（`subagents.db`）的绑定重建某个会话的会话级投影。
   *
   * 只写 `session_state`（准入判定同步读的内存索引）；权威数据不在这里。
   * 先清掉该会话的全部旧投影，再按新绑定写一行，保证"新库没有的投影"被收敛掉。
   */
  async replaceSessionBinding(
    session: string,
    binding: { readonly config: string } | { readonly exempt: true },
  ): Promise<void> {
    return this.enqueue(() => this.replaceSessionBindingNow(session, binding))
  }

  private async replaceSessionBindingNow(
    session: string,
    binding: { readonly config: string } | { readonly exempt: true },
  ): Promise<void> {
    await this.repository.deleteSessionStates(session)
    if ('exempt' in binding) {
      await this.repository.setSessionExempt(session, USER_GROUP)
      this.sessionStates.delete(session)
      this.exemptSessions.add(session)
      this.changed({ kind: 'exempt-changed', group: USER_GROUP, session })
      return
    }
    const parts = splitReadable(binding.config)
    if (parts === undefined || !this.configs.has(binding.config)) {
      throw new RegistryError('not-found', `配置不存在：${binding.config}`, {
        field: 'config',
        target: binding.config,
      })
    }
    await this.repository.setSessionState(session, parts.group, storageKeyOf(binding.config))
    this.sessionStates.delete(session)
    this.nested(this.sessionStates, session).set(parts.group, binding.config)
    this.exemptSessions.delete(session)
    this.changed({ kind: 'activated', group: parts.group, session, config: binding.config })
  }

  /** 清掉某个会话的全部外部绑定投影（权威库里已经没有它了）。 */
  async clearSessionBinding(session: string): Promise<void> {
    return this.enqueue(() => this.clearSessionBindingNow(session))
  }

  private async clearSessionBindingNow(session: string): Promise<void> {
    const had = this.sessionStates.has(session) || this.exemptSessions.has(session)
    await this.repository.deleteSessionStates(session)
    this.sessionStates.delete(session)
    this.exemptSessions.delete(session)
    if (had) this.changed({ kind: 'activated', group: USER_GROUP, session })
  }

  async setWorking(params: SetWorkingParams): Promise<void> {
    return this.enqueue(() => this.setWorkingNow(params))
  }

  private async setWorkingNow(params: SetWorkingParams): Promise<void> {
    const group = this.requireGroup(params.group)
    if (group.working === params.working) return

    await this.repository.putGroup({ ...group, working: params.working })
    this.groups.set(group.id, { ...group, working: params.working })
    this.changed({ kind: 'working-changed', group: group.id, working: params.working })
  }

  /**
   * 清该配置四类脏数据、回基线。锁不挡重置：撤回自己的改动不是改配置内容。
   *
   * 重置会把"用户用脏引用修掉的环"放回基线图，所以它同样改变实际生效的图；
   * 但「重置不解环」是会议明写的语义，故意不参与坏图检查。
   */
  async resetConfig(params: ResetConfigParams): Promise<void> {
    return this.enqueue(() => this.resetConfigNow(params))
  }

  private async resetConfigNow(params: ResetConfigParams): Promise<void> {
    const { key, record } = this.requireConfig(params.group, params.config)
    // 用户配置没有基线也没有脏数据层，重置没有可清的东西。
    if (record.source === 'user' || !this.hasDirty(key)) return

    await this.repository.clearDirty(storageKeyOf(key))
    this.dirtyEdges.delete(key)
    this.dirtyRefs.delete(key)
    this.dirtyConfigs.delete(key)
    this.invalidate()
    this.changed({ kind: 'config-reset', group: params.group, config: key })
  }

  /**
   * 删掉**一条引用**的脏覆盖，回到基线。锁不挡——和「重置」一样是撤回自己的改动。
   * 用户配置没有覆盖层（改动直接写基线），这里是 no-op；只删这一条，不碰同配置其它覆盖。
   */
  async clearRefOverride(params: ClearRefOverrideParams): Promise<void> {
    return this.enqueue(() => this.clearRefOverrideNow(params))
  }

  private async clearRefOverrideNow(params: ClearRefOverrideParams): Promise<void> {
    const { key, record } = this.requireConfig(params.group, params.name)
    if (record.source === 'user') return
    const target = parseReference(params.ref)
    if (!(await this.revertRef(key, target))) return
    this.invalidate()
    this.changed({
      kind: 'config-edited',
      group: params.group,
      config: key,
      field: 'refs',
      target,
    })
  }

  /**
   * 删掉**一条工具边**的脏覆盖，回到基线。锁不挡。
   * 旧库里可能还有 `unset` 墓碑行，这也是唯一能单条撤掉它们的地方；
   * 新写入不再产生墓碑（见 `setEdgeNow`）。
   */
  async clearEdgeOverride(params: ClearEdgeOverrideParams): Promise<void> {
    return this.enqueue(() => this.clearEdgeOverrideNow(params))
  }

  private async clearEdgeOverrideNow(params: ClearEdgeOverrideParams): Promise<void> {
    const { key, record } = this.requireConfig(params.group, params.name)
    if (record.source === 'user') return
    assertToolName(params.tool)
    if (!(await this.revertEdge(key, params.tool))) return
    this.invalidate()
    this.changed({
      kind: 'config-edited',
      group: params.group,
      config: key,
      field: 'edges',
      target: params.tool,
    })
  }

  // ── 内部：撤回一条覆盖（reset 的单条版） ──────────────────────────────

  /**
   * 撤回一条工具边的覆盖：删脏行 + 清内存索引。
   * 返回是否真的删了（没有脏行就是 no-op，调用方据此决定要不要发事件）。
   * 撤回不是编辑，所以**不做坏图试算**：它可能把基线里本来就不好的图放回来，
   * 这与 `resetConfig` 的既有裁决一致（会议：重置不解环）。
   */
  private async revertEdge(key: string, tool: string): Promise<boolean> {
    if (!(this.dirtyEdges.get(key)?.has(tool) ?? false)) return false
    await this.repository.deleteDirtyEdge(storageKeyOf(key), tool)
    const edges = this.dirtyEdges.get(key)
    edges?.delete(tool)
    if (edges !== undefined && edges.size === 0) this.dirtyEdges.delete(key)
    return true
  }

  /** 撤回一条引用覆盖；理由与 {@link revertEdge} 相同。 */
  private async revertRef(key: string, target: string): Promise<boolean> {
    if (!(this.dirtyRefs.get(key)?.has(target) ?? false)) return false
    await this.repository.deleteDirtyRef(storageKeyOf(key), storageKeyOf(target))
    const refs = this.dirtyRefs.get(key)
    refs?.delete(target)
    if (refs !== undefined && refs.size === 0) this.dirtyRefs.delete(key)
    return true
  }

  /**
   * 改一条工具边的实际生效值：外部配置写覆盖层，用户配置写自身。
   * 锁住（组锁或来源锁）一律拒绝——锁只挡内容编辑，不挡激活/重置/单条撤回。
   * 写之前先过坏图试算：引入新的成环/同层冲突就整次拒绝。
   *
   * 外部配置的 `unset` 是「无关 = 没改过」：删掉那条脏行，回到基线/无数据，
   * 不是写一块"我要它无关，不管基线"的墓碑。
   * 副作用（已确认接受）：基线有 include/exclude 的边再也无法被抹成无关；
   * 面板的三态循环对这类边退化成两态（第三次点击落回基线值）。
   */
  async setEdge(params: SetEdgeParams): Promise<void> {
    return this.enqueue(() => this.setEdgeNow(params))
  }

  private async setEdgeNow(params: SetEdgeParams): Promise<void> {
    const { key, record } = this.requireConfig(params.group, params.config)
    this.requireContentEditable(record)
    assertToolName(params.tool)
    assertEdgeState(params.state)

    const storage = storageKeyOf(key)
    if (record.source === 'user') {
      const current = this.baselineEdges.get(key)?.get(params.tool) ?? 'unset'
      if (current === params.state) return
      this.assertGraphIntact(this.projectEdge(key, params.tool, params.state), [key])
      await this.repository.putEdge(storage, params.tool, params.state)
      this.applyBaselineEdge(key, params.tool, params.state)
    } else if (params.state === 'unset') {
      // 没有脏行 = 没改过：这条命令是 no-op，不发事件。
      if (!(await this.revertEdge(key, params.tool))) return
    } else {
      const current = this.dirtyEdges.get(key)?.get(params.tool)
      // 覆盖只看存没存过：没有脏行时即使值等于基线也要落一行，
      // 否则"用户显式写了一个和基线一样的值"会被静默吞掉，单条撤回也没有可达状态。
      if (current === params.state) return
      this.assertGraphIntact(this.projectEdge(key, params.tool, params.state), [key])
      await this.repository.putDirtyEdge(storage, params.tool, params.state)
      this.nested(this.dirtyEdges, key).set(params.tool, params.state)
    }
    this.invalidate()
    this.changed({
      kind: 'config-edited',
      group: params.group,
      config: key,
      field: 'edges',
      target: params.tool,
    })
  }

  /**
   * 改一条引用；用户配置直接增删基线引用，外部配置写覆盖层。
   * 引用是唯一能造出环的编辑，所以 `included:true` 必须先过坏图试算；
   * `included:false` 对覆盖来说是撤回（删脏行），与 `resetConfig` 同理不试算——
   * 它也可能把基线里被撤回掉的环放回来，这是会议接受的语义。
   */
  async setRef(params: SetRefParams): Promise<void> {
    return this.enqueue(() => this.setRefNow(params))
  }

  private async setRefNow(params: SetRefParams): Promise<void> {
    const { key, record } = this.requireConfig(params.group, params.config)
    this.requireContentEditable(record)
    const target = parseReference(params.ref)
    const storage = storageKeyOf(key)

    if (record.source === 'user') {
      const current = this.baselineRefs.get(key)?.has(target) ?? false
      if (current === params.included) return
      this.assertGraphIntact(this.projectRef(key, target, params.included), [key])
      if (params.included) {
        await this.repository.putRef(storage, storageKeyOf(target))
        this.nestedSet(this.baselineRefs, key).add(target)
      } else {
        await this.repository.deleteRef(storage, storageKeyOf(target))
        const refs = this.baselineRefs.get(key)
        refs?.delete(target)
        if (refs !== undefined && refs.size === 0) this.baselineRefs.delete(key)
      }
    } else if (!params.included) {
      // 「无关」= 没改过：撤掉用户自己加的那条引用。基线引用撤不掉——
      // 它不是"改过"，要抹掉它只能改注册方给的数据（产品裁决）。
      if (!(await this.revertRef(key, target))) return
    } else {
      const current = this.dirtyRefs.get(key)?.get(target)
      if (current === true) return
      this.assertGraphIntact(this.projectRef(key, target, true), [key])
      await this.repository.putDirtyRef(storage, storageKeyOf(target), true)
      this.nested(this.dirtyRefs, key).set(target, true)
    }
    this.invalidate()
    this.changed({
      kind: 'config-edited',
      group: params.group,
      config: key,
      field: 'refs',
      target,
    })
  }

  /**
   * 改模式；外部配置写 `dirty_configs.mode`，用户配置写自身。
   *
   * 模式只影响"该根没有任何显式边"时的默认符号，不改变图结构：
   * 环只由引用产生，同层冲突只由同一层的显式边产生。因此它不参与坏图检查。
   */
  async setMode(params: SetModeParams): Promise<void> {
    return this.enqueue(() => this.setModeNow(params))
  }

  private async setModeNow(params: SetModeParams): Promise<void> {
    const { key, record } = this.requireConfig(params.group, params.config)
    this.requireContentEditable(record)
    assertMode(params.mode)
    const storage = storageKeyOf(key)

    if (record.source === 'user') {
      if (record.mode === params.mode) return
      await this.repository.putConfig({ ...record, mode: params.mode })
      this.configs.set(key, { ...record, mode: params.mode })
    } else {
      const patch = this.dirtyConfigs.get(key)
      if (patch?.mode === params.mode) return
      const next = this.mergeDirtyConfig(patch, storage, { mode: params.mode })
      await this.repository.putDirtyConfig(next)
      this.dirtyConfigs.set(key, next)
    }
    this.invalidate()
    this.changed({
      kind: 'config-edited',
      group: params.group,
      config: key,
      field: 'mode',
    })
  }

  /** 改话术；空串是合法值（等于"没说"），所以不做"清字段"处理。话术不改图，不过坏图检查。 */
  async setPrompt(params: SetPromptParams): Promise<void> {
    return this.enqueue(() => this.setPromptNow(params))
  }

  private async setPromptNow(params: SetPromptParams): Promise<void> {
    const { key, record } = this.requireConfig(params.group, params.config)
    this.requireContentEditable(record)
    const storage = storageKeyOf(key)

    if (record.source === 'user') {
      if (record.prompt === params.prompt) return
      await this.repository.putConfig({ ...record, prompt: params.prompt })
      this.configs.set(key, { ...record, prompt: params.prompt })
    } else {
      const patch = this.dirtyConfigs.get(key)
      if (patch?.prompt === params.prompt) return
      const next = this.mergeDirtyConfig(patch, storage, { prompt: params.prompt })
      await this.repository.putDirtyConfig(next)
      this.dirtyConfigs.set(key, next)
    }
    this.invalidate()
    this.changed({
      kind: 'config-edited',
      group: params.group,
      config: key,
      field: 'prompt',
    })
  }

  /** 候选开关：只有用户配置有候选，外部配置抛 `invalid`。 */
  async setListed(params: SetListedParams): Promise<void> {
    return this.enqueue(() => this.setListedNow(params))
  }

  private async setListedNow(params: SetListedParams): Promise<void> {
    const { key, record } = this.requireConfig(params.group, params.name)
    if (record.source !== 'user') {
      throw new RegistryError('invalid', `外部配置不能设候选：${key}`, {
        field: 'listed',
        group: params.group,
        name: record.name,
      })
    }
    if ((record.listed === true) === params.listed) return

    await this.repository.putConfig({ ...record, listed: params.listed })
    this.configs.set(key, { ...record, listed: params.listed })
    this.changed({
      kind: 'config-edited',
      group: params.group,
      config: key,
      field: 'listed',
    })
  }

  /**
   * 登记/清除这条配置对应的 DSH 权限项。`preset: null` 是清除。
   *
   * 只写 `configs` 这一行（与 `setListed` / `setMode` 同一条路），因为它是配置自己的属性，
   * 不是外部配置那种"覆盖层"语义。清除时**删掉键**而不是写 `null`：行里的"没有"用键缺失表达，
   * 这样落库的 JSON 与旧行逐字同形，将来反序列化不用分两种情况。
   *
   * 不更新 `dirty_configs`、不动图缓存：这个字段不参与准入判定（这一片只做存取）。
   * 仍然发一条 `config-edited`，让面板照常按 revision 重拉。
   */
  async setDshPreset(params: SetDshPresetParams): Promise<void> {
    return this.enqueue(() => this.setDshPresetNow(params))
  }

  private async setDshPresetNow(params: SetDshPresetParams): Promise<void> {
    const { key, record } = this.requireConfig(params.group, params.name)
    if (record.source !== 'user') {
      throw new RegistryError('invalid', `外部配置不能登记 DSH 权限项：${key}`, {
        field: 'dshPreset',
        group: params.group,
        name: record.name,
      })
    }

    const next: ConfigRecord = { ...record }
    if (params.preset === null) {
      if (record.dshPreset === undefined) return
      delete next.dshPreset
    } else {
      const preset = this.normalizeDshPreset(params.preset, key)
      const current = record.dshPreset
      if (
        current !== undefined
        && current.sandbox === preset.sandbox
        && current.approval === preset.approval
      ) {
        return
      }
      next.dshPreset = preset
    }

    await this.repository.putConfig(next)
    this.configs.set(key, next)
    this.changed({
      kind: 'config-edited',
      group: params.group,
      config: key,
      field: 'dshPreset',
    })
  }

  /**
   * 运行时复查权限项取值。
   * 类型只在编译期；HTTP 请求体与将来的外部调用都可能是 JS，`kind:'invalid'` 才能让
   * HTTP 层回 400 而不是 500，所以不做成 `schema.parse`（那会被 `enqueue` 折成 `storage`）。
   */
  private normalizeDshPreset(preset: DshPreset, key: string): DshPreset {
    const parsed = dshPresetSchema.safeParse(preset)
    if (!parsed.success) {
      const issue = parsed.error.issues[0]
      throw new RegistryError('invalid', `权限项取值非法：${issue?.message ?? '形状不对'}`, {
        field: issue === undefined ? 'dshPreset' : `dshPreset.${issue.path.map(String).join('.')}`,
        target: key,
      })
    }
    return parsed.data
  }

  /**
   * 用户配置改名。只允许用户配置；新名走与建配置同一套规范化与重名判断。
   *
   * 引用搬移是**有序尽力而为**，存储域没有跨表事务：
   * 1. 先写新配置行 + 它自己的边与出边引用；
   * 2. 再搬「指向旧 key」的引用（基线 + 脏墓碑）；
   * 3. 再搬组默认激活与会话覆盖；
   * 4. 最后才删旧配置（此时级联只清旧配置自己的行）。
   *
   * 因此**旧配置在任何一个失败点都仍然可用**：它最后才被删，失败时内存也不提交，
   * 读到的还是改名前的状态。失败后库里可能新旧并存、部分引用已指向新 key；
   * 重开以库为准，**用同一参数重跑一次即收敛**（写入是覆盖式、删除是幂等）。
   */
  async renameConfig(params: RenameConfigParams): Promise<void> {
    const key = await this.enqueue(() => this.renameConfigNow(params))
    // 钩子在写队列之外 await：它内部可能再走 setActive/setSessionExempt，不能与这次写互等。
    await this.configGone(key, 'renamed')
  }

  private async renameConfigNow(params: RenameConfigParams): Promise<string> {
    const { key, record } = this.requireConfig(params.group, params.name)
    if (record.source !== 'user') {
      throw new RegistryError('invalid', `外部配置不能改名：${key}`, {
        field: 'name',
        group: params.group,
        name: record.name,
      })
    }
    const newName = normalizeNameOrThrow(params.newName)
    const newKey = readableName(params.group, newName)
    if (newKey === key) return key
    if (this.configs.has(newKey)) {
      throw new RegistryError('invalid', `配置已存在：${newKey}`, {
        field: 'name',
        group: params.group,
        name: newName,
        target: newKey,
      })
    }

    const oldStorage = storageKeyOf(key)
    const newStorage = storageKeyOf(newKey)
    const renamed: ConfigRecord = { ...record, name: newName }

    // 1. 先建新：旧配置到此为止还完整可用。
    await this.repository.putConfig(renamed)
    for (const [tool, state] of this.baselineEdges.get(key) ?? []) {
      await this.repository.putEdge(newStorage, tool, state)
    }
    for (const ref of this.baselineRefs.get(key) ?? []) {
      const target = ref === key ? newKey : ref
      await this.repository.putRef(newStorage, storageKeyOf(target))
    }

    // 2. 搬指向旧 key 的引用（别人的基线引用与脏墓碑）。
    const incomingBaseline: string[] = []
    for (const [owner, refs] of this.baselineRefs) {
      if (owner !== key && refs.has(key)) incomingBaseline.push(owner)
    }
    for (const owner of incomingBaseline) {
      const ownerStorage = storageKeyOf(owner)
      await this.repository.putRef(ownerStorage, newStorage)
      await this.repository.deleteRef(ownerStorage, oldStorage)
    }

    const incomingDirty: Array<{ owner: string; included: boolean }> = []
    for (const [owner, refs] of this.dirtyRefs) {
      if (owner === key) continue
      const included = refs.get(key)
      if (included !== undefined) incomingDirty.push({ owner, included })
    }
    for (const entry of incomingDirty) {
      const ownerStorage = storageKeyOf(entry.owner)
      await this.repository.putDirtyRef(ownerStorage, newStorage, entry.included)
      await this.repository.deleteDirtyRef(ownerStorage, oldStorage)
    }

    // 3. 搬激活：组默认与会话覆盖都从旧 key 换到新 key。
    if (this.groupStates.get(params.group) === key) {
      await this.repository.setGroupState(params.group, newStorage)
    }
    for (const [session, byGroup] of this.sessionStates) {
      if (byGroup.get(params.group) !== key) continue
      await this.repository.setSessionState(session, params.group, newStorage)
    }

    // 4. 最后删旧；此时已无反向引用与激活指向它，级联只剩自己的行。
    await this.repository.deleteConfig(params.group, record.name)

    // 来源锁只存在内存里，`reload()` 不会带它走，改名时跟着搬。
    // （改名只允许用户配置，而用户配置不能声明锁；这条是防御性写法。）
    if (this.sourceLocks.delete(key)) this.sourceLocks.add(newKey)

    // 一切落库成功后才让内存与库对齐。
    this.reload()
    this.changed({ kind: 'config-renamed', group: params.group, config: key, target: newKey })
    return key
  }

  /**
   * 删用户配置。只允许用户配置；引用、脏数据、组默认激活、会话覆盖都由
   * `repository.deleteConfig` 的级联一起清掉（删后不会留下指向不存在配置的状态）。
   * 走完整重载对齐内存，避免在这里复制一份级联逻辑。
   */
  async removeConfig(params: RemoveConfigParams): Promise<void> {
    const key = await this.enqueue(() => this.removeConfigNow(params))
    await this.configGone(key, 'removed')
  }

  private async removeConfigNow(params: RemoveConfigParams): Promise<string> {
    const { key, record } = this.requireConfig(params.group, params.name)
    if (record.source !== 'user') {
      throw new RegistryError('invalid', `外部配置不能删除：${key}`, {
        field: 'source',
        group: params.group,
        name: record.name,
      })
    }

    await this.repository.deleteConfig(params.group, record.name)
    // 来源锁在内存里，级联删除管不到它（删的只是用户配置，这里是防御性清理）。
    this.sourceLocks.delete(key)
    this.reload()
    this.changed({ kind: 'config-removed', group: params.group, config: key })
    return key
  }

  /** 删除/改名后的级联钩子；失败只意味着外部数据没清干净，不该反过来否定这次写。 */
  private async configGone(config: string, kind: 'removed' | 'renamed'): Promise<void> {
    const hook = this.ctx?.configGone
    if (hook === undefined) return
    try {
      await hook(config, kind)
    } catch {
      // 钩子内部自己留痕；注册表这里没有 logger，也不该让写结果回滚。
    }
  }

  /**
   * 动态来源整组提交：`provide` 同步调用，名字全校验通过后才写，按 `(组, 配置名)` 对基线合并。
   * 单个配置的 edges / refs 是完整替换（没提到的就是「无关」）；payload 没有 `mode`，
   * 已有配置保留原模式、新配置用白名单。脏数据一行不碰。
   *
   * 来源锁也随这份快照重建：没声明 `locked` 的配置一律解锁（含 provider 不再给的旧配置）。
   *
   * 整组算影子、整组校验；任何一条配置会引入坏图就整组拒收。
   * 落库分条走，但内存改动攒到最后一次性提交——读者不该看到半组。
   */
  async registerProvider(registration: ProviderRegistration): Promise<void> {
    return this.enqueue(() => this.registerProviderNow(registration))
  }

  private async registerProviderNow(registration: ProviderRegistration): Promise<void> {
    this.requireGroup(registration.name)

    let payload: unknown
    try {
      payload = registration.provide()
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error)
      throw new RegistryError('invalid', `provider '${registration.name}' 抛错：${reason}`, {
        group: registration.name,
        target: registration.name,
      })
    }
    // 先全量校验：名字非法或形状不对时整个组都不动，不允许半截落库。
    const drafts = validateProviderPayload(registration.name, payload)

    const overlay = new Map<string, ConfigNode>()
    const touched: string[] = []
    for (const draft of drafts) {
      const key = readableName(registration.name, draft.name)
      touched.push(key)
      overlay.set(key, this.projectProviderDraft(registration.name, draft))
    }
    if (touched.length > 0) this.assertGraphIntact(overlay, touched)

    const commits: Array<() => void> = []
    for (const draft of drafts) {
      await this.writeProviderDraft(registration.name, draft, commits)
    }
    for (const commit of commits) commit()

    // 来源锁随整组快照重建：先清后置。没声明 = 不锁，所以 provider 不再给的旧配置
    // （它们仍留在库里）也顺带解锁——provider 已经不再替它们说话了。
    const declared = new Set<string>()
    for (const draft of drafts) {
      if (draft.locked) declared.add(readableName(registration.name, draft.name))
    }
    const lockChanges = this.rebuildSourceLocks(registration.name, declared)

    this.invalidate()
    for (const key of lockChanges) {
      this.changed({
        kind: 'locked',
        group: registration.name,
        config: key,
        sourceLocked: declared.has(key),
      })
    }
    this.changed({
      kind: 'provider-registered',
      group: registration.name,
      count: drafts.length,
    })
  }

  /**
   * 重建某个组的来源锁，返回真正变化的配置。
   * 快照语义：组内所有配置里，只有 `declared` 里的那些锁住，其余一律解锁。
   */
  private rebuildSourceLocks(group: string, declared: ReadonlySet<string>): string[] {
    const changed: string[] = []
    for (const [key, record] of this.configs) {
      if (record.group !== group) continue
      const want = declared.has(key)
      if (this.sourceLocks.has(key) === want) continue
      if (want) this.sourceLocks.add(key)
      else this.sourceLocks.delete(key)
      changed.push(key)
    }
    return changed.sort(byText)
  }

  /** 用户组句柄：只有这里能设候选（`listed`）。组由构造流程补建。 */
  userGroup(): UserGroupHandle {
    this.requireGroup(USER_GROUP)
    return {
      id: USER_GROUP,
      addConfig: async (draft: UserConfigDraft) => {
        return this.createConfig({
          group: USER_GROUP,
          name: draft.name,
          mode: draft.mode,
          edges: draft.edges,
          refs: draft.refs,
          message: draft.message,
          // 用户组不能声明来源锁，交给 createConfig 统一拒（`invalid`）。
          locked: draft.locked,
          listed: draft.listed ?? false,
        })
      },
      lock: async (editable) => {
        await this.lock({ group: USER_GROUP, editable })
      },
    }
  }

  // ── 内部：装配 ────────────────────────────────────────────────────────

  private load(): void {
    // 旧墓碑只在启动时收集一次；`reload()` 会重跑本方法，先清掉避免重复堆积。
    this.staleTombstones.length = 0
    for (const group of this.repository.listGroups()) this.groups.set(group.id, group)

    for (const record of this.repository.listConfigs()) {
      const key = readableName(record.group, record.name)
      const storage = storageKeyOf(key)
      this.configs.set(key, record)

      const edges = new Map<string, EdgeState>()
      for (const edge of this.repository.listEdges(storage)) {
        if (edge.state === 'unset') continue
        edges.set(edge.tool, edge.state)
      }
      if (edges.size > 0) this.baselineEdges.set(key, edges)

      const refs = new Set<string>()
      for (const ref of this.repository.listRefs(storage)) {
        const readable = fromStorageKey(ref.ref)
        if (readable !== undefined) refs.add(readable)
      }
      if (refs.size > 0) this.baselineRefs.set(key, refs)

      const dirty = this.repository.listDirty(storage)
      // 旧库里的墓碑（`state:'unset'` 的脏边、`included:false` 的脏引用）在新语义下
      // 没有含义了——「无关」= 没改过。这里当"没改过"忽略，并记下待删的键交给 `ready`。
      const staleTools: string[] = []
      const staleRefs: string[] = []
      if (dirty.edges.length > 0) {
        const byTool = new Map<string, EdgeState>()
        for (const edge of dirty.edges) {
          if (edge.state === 'unset') {
            staleTools.push(edge.tool)
            continue
          }
          byTool.set(edge.tool, edge.state)
        }
        if (byTool.size > 0) this.dirtyEdges.set(key, byTool)
      }
      if (dirty.refs.length > 0) {
        const byRef = new Map<string, boolean>()
        for (const row of dirty.refs) {
          if (!row.included) {
            staleRefs.push(row.ref)
            continue
          }
          const readable = fromStorageKey(row.ref)
          if (readable !== undefined) byRef.set(readable, row.included)
        }
        if (byRef.size > 0) this.dirtyRefs.set(key, byRef)
      }
      if (staleTools.length > 0 || staleRefs.length > 0) {
        this.staleTombstones.push({ config: storage, edges: staleTools, refs: staleRefs })
      }

      const patch = this.repository.getDirtyConfig(storage)
      if (patch !== undefined) this.dirtyConfigs.set(key, patch)
    }

    for (const row of this.repository.listGroupStates()) {
      if (row.activeConfig === null) continue
      const readable = fromStorageKey(row.activeConfig)
      if (readable !== undefined) this.groupStates.set(row.group, readable)
    }
    for (const row of this.repository.listSessionStates()) {
      if (row.config === null) {
        // 豁免投影（权威在 `subagents.db`）：不指向配置，判定时整体短路。
        this.exemptSessions.add(row.session)
        continue
      }
      const readable = fromStorageKey(row.config)
      if (readable === undefined) continue
      this.nested(this.sessionStates, row.session).set(row.group, readable)
    }
  }

  /** 补建用户组；已存在就不动。它是初始化而不是用户动作，所以不发事件。 */
  private async ensureUserGroupNow(): Promise<void> {
    if (this.groups.has(USER_GROUP)) return
    const record: GroupRecord = {
      id: USER_GROUP,
      display: { zh: '用户' },
      owner: 'user',
      editable: true,
      working: true,
    }
    await this.repository.putGroup(record)
    this.groups.set(USER_GROUP, record)
  }

  /**
   * 清掉旧库墓碑（尽力而为，只在启动时跑一次）。
   * 这些行读入时已当"没改过"，留着只是占地方；清不掉也不该让插件起不来——
   * 读路径不依赖它们，所以失败就吞掉，下次启动再试。
   */
  private async cleanupTombstonesNow(): Promise<void> {
    for (const entry of this.staleTombstones) {
      for (const tool of entry.edges) {
        try {
          await this.repository.deleteDirtyEdge(entry.config, tool)
        } catch {
          // 尽力而为：删不掉就留着，反正读路径已经忽略它们。
        }
      }
      for (const ref of entry.refs) {
        try {
          await this.repository.deleteDirtyRef(entry.config, ref)
        } catch {
          // 同上。
        }
      }
    }
  }

  /** 懒建求值图；写成功后整体作废，避免"锁了但图没重算"这种不一致。 */
  private graph(): ReadonlyMap<string, ConfigNode> {
    if (this.tableCache !== undefined) return this.tableCache
    const table = new Map<string, ConfigNode>()
    for (const key of this.configs.keys()) {
      const resolved = this.resolve(key)
      if (resolved !== undefined) table.set(key, resolved.node)
    }
    this.tableCache = table
    return table
  }

  private resolve(key: string): ResolvedConfig | undefined {
    const cached = this.resolvedCache?.get(key)
    if (cached !== undefined) return cached
    const record = this.configs.get(key)
    if (record === undefined) return undefined
    const resolved = this.compute(record)
    if (this.resolvedCache === undefined) this.resolvedCache = new Map()
    this.resolvedCache.set(key, resolved)
    return resolved
  }

  /**
   * 把基线 + 脏覆盖层合成生效值。
   * 只有"外部配置、组未锁、也没被来源锁住"才盖脏层；用户配置的改动本来就写在基线上，
   * 没有覆盖层。两种锁都不挡"脏行存在"，只是不参与解析（重置仍然能清）。
   */
  private compute(record: ConfigRecord): ResolvedConfig {
    const key = readableName(record.group, record.name)
    const applyDirty =
      record.source !== 'user' && this.isEditable(record.group) && !this.isSourceLocked(key)

    const edges = new Map<string, EdgeState>(this.baselineEdges.get(key) ?? [])
    const refs = new Set<string>(this.baselineRefs.get(key) ?? [])
    let mode = record.mode
    let prompt = record.prompt

    if (applyDirty) {
      for (const [tool, state] of this.dirtyEdges.get(key) ?? []) {
        if (state === 'unset') edges.delete(tool)
        else edges.set(tool, state)
      }
      for (const [ref, included] of this.dirtyRefs.get(key) ?? []) {
        if (included) refs.add(ref)
        else refs.delete(ref)
      }
      const patch = this.dirtyConfigs.get(key)
      if (patch?.mode !== undefined) mode = patch.mode
      if (patch?.prompt !== undefined) prompt = patch.prompt
    }

    return { node: { key, mode, edges, refs: [...refs] }, mode, prompt }
  }

  private invalidate(): void {
    this.resolvedCache = undefined
    this.tableCache = undefined
  }

  // ── 内部：写 ──────────────────────────────────────────────────────────

  /** 建配置（含用户组句柄那条路）：入队，同一入口，不绕过写队列。 */
  private createConfig(params: AddConfigParams & { listed: boolean }): Promise<AddConfigResult> {
    return this.enqueue(() => this.createConfigNow(params))
  }

  private async createConfigNow(
    params: AddConfigParams & { listed: boolean },
  ): Promise<AddConfigResult> {
    this.requireGroup(params.group)
    const name = normalizeNameOrThrow(params.name)
    const key = readableName(params.group, name)
    // 用户组没有基线/脏层两层结构，来源锁在那里没有意义（也等不到重新声明），直接拒。
    if (params.locked === true && this.sourceOf(params.group) === 'user') {
      throw new RegistryError('invalid', `用户配置不能声明来源锁：${key}`, {
        field: 'locked',
        group: params.group,
        name,
      })
    }
    const existing = this.configs.get(key)
    // 同级同名已存在：内容保留原样，不覆盖注册方或前一次的定义（注册与权限 v0.1-1）；
    // 但锁声明"声明即事实"——注册方每次提交都在说这条锁不锁。
    if (existing !== undefined) {
      if (params.locked !== undefined && this.declareSourceLock(existing, params.locked)) {
        this.changed({
          kind: 'locked',
          group: params.group,
          config: key,
          sourceLocked: params.locked,
        })
      }
      return { created: false, key }
    }

    const mode = params.mode ?? 'whitelist'
    assertMode(mode)
    const edges = this.normalizeEdges(params.edges)
    const refs = this.normalizeRefs(params.refs)

    // 新配置可能让原本悬空的引用"接通"并造出环，所以带 edges/refs 时也要试算。
    if (edges.size > 0 || refs.size > 0) {
      this.assertGraphIntact(
        new Map([[key, { key, mode, edges: new Map(edges), refs: [...refs] }]]),
        [key],
      )
    }

    const record: ConfigRecord = {
      group: params.group,
      name,
      mode,
      candidates: [],
      prompt: params.message ?? '',
      source: this.sourceOf(params.group),
      listed: params.listed,
    }

    const storage = storageKeyOf(key)
    await this.repository.putConfig(record)
    for (const [tool, state] of edges) await this.repository.putEdge(storage, tool, state)
    for (const ref of refs) await this.repository.putRef(storage, storageKeyOf(ref))

    this.configs.set(key, record)
    if (edges.size > 0) this.baselineEdges.set(key, edges)
    if (refs.size > 0) this.baselineRefs.set(key, refs)
    // 新配置自带 `config-added`，面板重拉快照就能看到 `lockedBySource`，不用再发一条锁事件。
    if (params.locked === true) this.sourceLocks.add(key)
    this.invalidate()
    this.changed({ kind: 'config-added', group: params.group, config: key })
    return { created: true, key }
  }

  /** provider 提交后的生效节点投影：新基线（完整替换）+ 仍然生效的脏覆盖层。 */
  private projectProviderDraft(group: string, draft: ProviderDraft): ConfigNode {
    const key = readableName(group, draft.name)
    const record = this.configs.get(key)
    if (record === undefined) {
      return { key, mode: 'whitelist', edges: new Map(draft.edges), refs: [...draft.refs] }
    }

    // 脏层是否生效要按**这次提交之后**的锁算：这条声明 locked 的配置，注册完成后
    // 脏层就不盖了，影子图必须同口径，否则会按"改过的图"误判好坏。
    const applyDirty =
      record.source !== 'user' && this.isEditable(group) && !draft.locked
    const edges = new Map(draft.edges)
    const refs = new Set(draft.refs)
    let mode = record.mode
    if (applyDirty) {
      for (const [tool, state] of this.dirtyEdges.get(key) ?? []) {
        if (state === 'unset') edges.delete(tool)
        else edges.set(tool, state)
      }
      for (const [ref, included] of this.dirtyRefs.get(key) ?? []) {
        if (included) refs.add(ref)
        else refs.delete(ref)
      }
      const patch = this.dirtyConfigs.get(key)
      if (patch?.mode !== undefined) mode = patch.mode
    }

    return { key, mode, edges, refs: [...refs] }
  }

  /**
   * provider 的一条配置落库：只写基线，不碰脏数据；内存改动攒进 `commits`。
   * 攒起来是为了整组写完再一次性提交，读者不会看到半组。
   */
  private async writeProviderDraft(
    group: string,
    draft: ProviderDraft,
    commits: Array<() => void>,
  ): Promise<void> {
    const key = readableName(group, draft.name)
    const storage = storageKeyOf(key)
    const existing = this.configs.get(key)

    // 新配置落一行基线；已存在的按名字合并，只动基线，不动它的模式/话术与脏数据。
    if (existing === undefined) {
      const record: ConfigRecord = {
        group,
        name: draft.name,
        mode: 'whitelist',
        candidates: [],
        prompt: '',
        source: 'provider',
        listed: false,
      }
      await this.repository.putConfig(record)
      commits.push(() => {
        this.configs.set(key, record)
      })
    }

    // 边：完整替换——这次没提到的工具就是「无关」。
    const currentEdges = this.baselineEdges.get(key) ?? new Map<string, EdgeState>()
    for (const tool of currentEdges.keys()) {
      if (draft.edges.has(tool)) continue
      await this.repository.putEdge(storage, tool, 'unset')
    }
    for (const [tool, state] of draft.edges) {
      await this.repository.putEdge(storage, tool, state)
    }

    // 引用：同样完整替换。
    const currentRefs = this.baselineRefs.get(key) ?? new Set<string>()
    for (const ref of currentRefs) {
      if (draft.refs.has(ref)) continue
      await this.repository.deleteRef(storage, storageKeyOf(ref))
    }
    for (const ref of draft.refs) await this.repository.putRef(storage, storageKeyOf(ref))

    commits.push(() => {
      if (draft.edges.size > 0) this.baselineEdges.set(key, new Map(draft.edges))
      else this.baselineEdges.delete(key)
      if (draft.refs.size > 0) this.baselineRefs.set(key, new Set(draft.refs))
      else this.baselineRefs.delete(key)
    })
  }

  private mergeDirtyConfig(
    patch: DirtyConfigRecord | undefined,
    storage: string,
    change: { mode?: Mode; prompt?: string },
  ): DirtyConfigRecord {
    const next: DirtyConfigRecord = { config: storage }
    const mode = change.mode ?? patch?.mode
    const prompt = change.prompt ?? patch?.prompt
    if (mode !== undefined) next.mode = mode
    if (prompt !== undefined) next.prompt = prompt
    return next
  }

  private normalizeEdges(raw: Readonly<Record<string, EdgeState>> | undefined): Map<string, EdgeState> {
    const edges = new Map<string, EdgeState>()
    if (raw === undefined) return edges
    for (const [tool, state] of Object.entries(raw)) {
      assertToolName(tool)
      assertEdgeState(state)
      if (state === 'unset') continue
      edges.set(tool, state)
    }
    return edges
  }

  private normalizeRefs(raw: readonly string[] | undefined): Set<string> {
    const refs = new Set<string>()
    for (const ref of raw ?? []) refs.add(parseReference(ref))
    return refs
  }

  private handleOf(group: string): RegistrarGroupHandle {
    return {
      id: group,
      addConfig: async (draft) => {
        return this.createConfig({ ...draft, group, listed: false })
      },
      lock: async (editable) => {
        await this.lock({ group, editable })
      },
    }
  }

  // ── 内部：写队列 ──────────────────────────────────────────────────────

  /**
   * 所有改状态的写入队；读不排队，仍同步读内存。
   *
   * 队列不是可选的：一次写里「await 落库 → 改内存」中间如果插进另一次写，
   * 内存与库就会分叉（后落库的先改内存）。队尾只保留"完成"状态，
   * 一次失败不毒化后面的写；调用方拿自己那次的 rejection。
   */
  private enqueue<T>(task: () => Promise<T>): Promise<T> {
    const run = this.writeTail.then(task, task)
    this.writeTail = run.then(
      () => undefined,
      () => undefined,
    )
    // 存储端口失败原样冒出来是普通 Error；HTTP 层要按 kind 映射，所以在这里补成 `storage`。
    // 已经是 RegistryError 的（校验/锁/坏图）原样透传，消息与字段都不动。
    return run.catch((error: unknown) => {
      if (error instanceof RegistryError) throw error
      const message = error instanceof Error ? error.message : String(error)
      throw new RegistryError('storage', message)
    })
  }

  /** 整表重载：改名/删除这类"库已改完、内存要跟着对齐"的操作走它，避免复制级联逻辑。 */
  private reload(): void {
    this.groups.clear()
    this.configs.clear()
    this.baselineEdges.clear()
    this.baselineRefs.clear()
    this.dirtyEdges.clear()
    this.dirtyRefs.clear()
    this.dirtyConfigs.clear()
    this.groupStates.clear()
    this.sessionStates.clear()
    this.exemptSessions.clear()
    this.invalidate()
    this.load()
  }

  // ── 内部：坏图试算 ────────────────────────────────────────────────────

  /**
   * 在影子表上试算这次编辑：只有「编辑前不坏、编辑后坏」才拒绝。
   *
   * 编辑前已经坏了就放行——三步环删一条仍成环，如果一律拒绝，用户永远修不回去。
   * 受影响范围 = 被改配置自身 + 前后两张表里能反向走到它的根（引用是反向边）。
   * 影子表只复制外层 Map，被改的节点是投影出来的新节点，内存索引一个字节不动；
   * 抛错发生在任何 `put*` 之前，所以库也不动。
   */
  private assertGraphIntact(
    overlay: ReadonlyMap<string, ConfigNode>,
    touched: readonly string[],
  ): void {
    const before = this.graph()
    const after = new Map(before)
    for (const [key, node] of overlay) after.set(key, node)

    const roots = new Set<string>()
    for (const key of touched) {
      for (const root of reverseReach([key], before)) roots.add(root)
      for (const root of reverseReach([key], after)) roots.add(root)
    }

    const touchedSet = new Set(touched)
    const ordered = [...touched].sort(byText)
    for (const root of [...roots].sort(byText)) {
      if (!touchedSet.has(root)) ordered.push(root)
    }

    for (const root of ordered) {
      // 编辑前就坏：允许继续改，图上继续标红。
      if (brokenState(root, before) !== undefined) continue
      const broken = brokenState(root, after)
      if (broken === undefined) continue
      throw new WouldBreakError(
        broken.reason,
        this.attributeBreak(touched, broken),
        this.conflictOf(broken),
      )
    }
  }

  /** 归因到触发坏图的那条提交配置；归不了因就按名字序取第一条。 */
  private attributeBreak(touched: readonly string[], broken: BrokenState): string {
    const touchedSet = new Set(touched)
    const candidates =
      broken.reason === 'cycle'
        ? broken.cycle ?? []
        : [...(broken.include ?? []), ...(broken.exclude ?? [])]
    const hit = candidates.filter((key) => touchedSet.has(key)).sort(byText)[0]
    return hit ?? [...touched].sort(byText)[0] ?? ''
  }

  private conflictOf(broken: BrokenState): WouldBreakConflict {
    if (broken.reason === 'cycle') {
      return broken.cycle === undefined ? {} : { cycle: broken.cycle }
    }
    return {
      ...(broken.level === undefined ? {} : { level: broken.level }),
      ...(broken.include === undefined ? {} : { include: broken.include }),
      ...(broken.exclude === undefined ? {} : { exclude: broken.exclude }),
    }
  }

  /** setEdge 的影子投影：在生效节点上改一条边。 */
  private projectEdge(key: string, tool: string, state: EdgeState): ReadonlyMap<string, ConfigNode> {
    const resolved = this.resolve(key)
    if (resolved === undefined) {
      throw new RegistryError('not-found', `配置不存在：${key}`, { field: 'name', target: key })
    }
    const edges = new Map(resolved.node.edges)
    if (state === 'unset') edges.delete(tool)
    else edges.set(tool, state)
    return new Map([
      [key, { key, mode: resolved.node.mode, edges, refs: resolved.node.refs }],
    ])
  }

  /** setRef 的影子投影：在生效节点上增删一条引用。 */
  private projectRef(
    key: string,
    target: string,
    included: boolean,
  ): ReadonlyMap<string, ConfigNode> {
    const resolved = this.resolve(key)
    if (resolved === undefined) {
      throw new RegistryError('not-found', `配置不存在：${key}`, { field: 'name', target: key })
    }
    const refs = new Set(resolved.node.refs)
    if (included) refs.add(target)
    else refs.delete(target)
    return new Map([
      [key, { key, mode: resolved.node.mode, edges: resolved.node.edges, refs: [...refs] }],
    ])
  }

  // ── 内部：小工具 ──────────────────────────────────────────────────────

  private requireGroup(group: string): GroupRecord {
    const record = this.groups.get(group)
    if (record === undefined) {
      throw new RegistryError('not-found', `组不存在：${group}`, { group })
    }
    return record
  }

  private requireConfig(group: string, rawName: string): { key: string; record: ConfigRecord } {
    const name = normalizeNameOrThrow(rawName)
    const key = readableName(group, name)
    const record = this.configs.get(key)
    if (record === undefined) {
      throw new RegistryError('not-found', `配置不存在：${key}`, { group, name })
    }
    return { key, record }
  }

  /**
   * 内容编辑的统一闸门：来源锁与组锁任一成立都拒。
   * 只想"撤回自己的改动"的入口（重置、单条撤回）**不走这里**——锁不挡重置。
   */
  private requireContentEditable(record: ConfigRecord): void {
    const key = readableName(record.group, record.name)
    if (this.isSourceLocked(key)) {
      throw new RegistryError('locked', `配置被来源锁定，不能改配置内容：${key}`, {
        field: 'config',
        group: record.group,
        name: record.name,
      })
    }
    if (!this.requireGroup(record.group).editable) {
      throw new RegistryError('locked', `组被锁住，不能改配置内容：${record.group}`, {
        group: record.group,
      })
    }
  }

  private isEditable(group: string): boolean {
    // 组缺失时按可编辑处理：配置可能在组被删的中间态里被读到，此时宁可让脏数据生效也别整条失效。
    return this.groups.get(group)?.editable !== false
  }

  /** 这条配置是否被来源锁住（只读内存；不落库，重启后由注册方重新声明）。 */
  private isSourceLocked(key: string): boolean {
    return this.sourceLocks.has(key)
  }

  /**
   * 声明一条配置的来源锁；返回是否真的变了。
   * 用户配置不能有来源锁：它没有基线/脏层两层结构，锁住之后用户既改不了也等不到
   * "重启后注册方重新声明"，直接拒比静默忽略更诚实。
   */
  private declareSourceLock(record: ConfigRecord, locked: boolean): boolean {
    const key = readableName(record.group, record.name)
    if (record.source === 'user' && locked) {
      throw new RegistryError('invalid', `用户配置不能声明来源锁：${key}`, {
        field: 'locked',
        group: record.group,
        name: record.name,
      })
    }
    if (this.isSourceLocked(key) === locked) return false
    if (locked) this.sourceLocks.add(key)
    else this.sourceLocks.delete(key)
    this.invalidate()
    return true
  }

  private hasDirty(key: string): boolean {
    return (
      (this.dirtyEdges.get(key)?.size ?? 0) > 0 ||
      (this.dirtyRefs.get(key)?.size ?? 0) > 0 ||
      this.dirtyConfigs.has(key)
    )
  }

  private sourceOf(group: string): ConfigSource {
    return group === USER_GROUP ? 'user' : 'registrant'
  }

  /** 库里的 `source` 是自由字符串（旧行可能是 `test` 之类）；视图只暴露三种来源。 */
  private normalizeSource(source: string): ConfigSource {
    if (source === 'user') return 'user'
    if (source === 'provider') return 'provider'
    return 'registrant'
  }

  private applyBaselineEdge(key: string, tool: string, state: EdgeState): void {
    if (state === 'unset') {
      const edges = this.baselineEdges.get(key)
      edges?.delete(tool)
      if (edges !== undefined && edges.size === 0) this.baselineEdges.delete(key)
      return
    }
    this.nested(this.baselineEdges, key).set(tool, state)
  }

  private changed(change: RegistryChange): void {
    if (this.ctx === undefined) return
    try {
      this.ctx.emit('tool-admission/changed', change)
    } catch {
      // 订阅方抛错不能反过来让一次已经落库的写看起来失败了。
    }
  }

  private nested<T>(index: Map<string, Map<string, T>>, key: string): Map<string, T> {
    const existing = index.get(key)
    if (existing !== undefined) return existing
    const created = new Map<string, T>()
    index.set(key, created)
    return created
  }

  private nestedSet(index: Map<string, Set<string>>, key: string): Set<string> {
    const existing = index.get(key)
    if (existing !== undefined) return existing
    const created = new Set<string>()
    index.set(key, created)
    return created
  }
}
