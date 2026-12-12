/**
 * Repository：内存索引 + 持久化端口。
 *
 * 两条路径共用同一份实现：真后端把端口接到自己开的 SQLite 库上（`./sqlite.ts`），
 * 降级路径把端口接到内存表。这样"先落库再改内存"的次序只写一遍，
 * 不会出现"SQLite 与内存实现语义不一致"这种最难查的 bug。
 *
 * 读走内存（同步），写先 await 端口，成功后才动索引：端口拒绝时内存保持旧值。
 */

import {
  configKey,
  edgeKey,
  refKey,
  sessionStateKey,
  TOOL_ADMISSION_TABLES,
} from './schema.js'
import type {
  ConfigRecord,
  DirtyConfigRecord,
  DirtyEdgeRecord,
  DirtyRefRecord,
  EdgeRecord,
  EdgeState,
  GroupRecord,
  GroupStateRecord,
  RefRecord,
  SessionStateRecord,
  SubagentRuleRecord,
  ToolAdmissionTable,
} from './schema.js'

/** 一次全量读出的行；启动时据此重建内存索引。 */
export interface LoadedRows {
  readonly groups: readonly GroupRecord[]
  readonly configs: readonly ConfigRecord[]
  readonly edges: readonly EdgeRecord[]
  readonly refs: readonly RefRecord[]
  readonly dirtyEdges: readonly DirtyEdgeRecord[]
  readonly dirtyRefs: readonly DirtyRefRecord[]
  readonly dirtyConfigs: readonly DirtyConfigRecord[]
  readonly groupStates: readonly GroupStateRecord[]
  readonly sessionStates: readonly SessionStateRecord[]
  readonly subagentRules: readonly SubagentRuleRecord[]
}

/**
 * 持久化端口。只有三个动作，是因为库里就只做这三件事：
 * 全量快照、单行写入、按表批量删除（批量删在实现里是一批一个事务）。
 */
export interface Persistence {
  /** 同步返回当前权威状态；库里的行在打开时读进内存，读取不需要 await。 */
  load(): LoadedRows
  put(table: ToolAdmissionTable, key: string, value: unknown): Promise<void>
  deleteMany(table: ToolAdmissionTable, keys: readonly string[]): Promise<void>
  close(): Promise<void>
}

/** 某配置名下的脏数据。 */
export interface DirtyRecords {
  readonly edges: readonly DirtyEdgeRecord[]
  readonly refs: readonly DirtyRefRecord[]
}

/**
 * 存储层对外的唯一接口。
 * `list*` 与 `get*` 同步读内存；其余方法返回 Promise，落库成功才改内存。
 */
export interface ToolAdmissionRepository {
  /** 是否退化为内存实现；上层据此提示"改动不会保存"。 */
  readonly degraded: boolean
  /** 退化的原因；未退化时为 undefined。 */
  readonly degradedReason: string | undefined

  listGroups(): readonly GroupRecord[]
  listConfigs(): readonly ConfigRecord[]
  getConfig(group: string, name: string): ConfigRecord | undefined
  listEdges(config: string): readonly EdgeRecord[]
  listRefs(config: string): readonly RefRecord[]
  listDirty(config: string): DirtyRecords
  /** 该配置的模式/话术覆盖；没有就是 undefined。 */
  getDirtyConfig(config: string): DirtyConfigRecord | undefined
  getGroupState(group: string): GroupStateRecord | undefined
  /** 全部组状态的快照；Registry 启动时要一次读全，不能逐组问。 */
  listGroupStates(): readonly GroupStateRecord[]
  /** 该会话里"组 → 激活配置键"的只读快照。 */
  getSessionState(session: string): Readonly<Record<string, string>>
  /** 全部会话状态的快照；理由同 {@link listGroupStates}。 */
  listSessionStates(): readonly SessionStateRecord[]
  /** 全部子代理规则，按名字排序。 */
  listSubagentRules(): readonly SubagentRuleRecord[]

  putGroup(record: GroupRecord): Promise<void>
  putConfig(record: ConfigRecord): Promise<void>
  /** 删配置并级联清掉它的边、引用、脏数据、会话选择；`activeConfig` 指向它的组置空。 */
  deleteConfig(group: string, name: string): Promise<void>

  /** 写基线边；`unset` 等价于删除该行（"没有行 = 无关"）。 */
  putEdge(config: string, tool: string, state: EdgeState): Promise<void>
  /** 写基线引用（有行 = 包含）。 */
  putRef(config: string, ref: string): Promise<void>
  /** 删基线引用；用户配置删引用、provider 整组替换都要它，`putRef` 表达不出"没有"。 */
  deleteRef(config: string, ref: string): Promise<void>
  putDirtyEdge(config: string, tool: string, state: EdgeState): Promise<void>
  /** 删一条脏边（面板「回到没改过」）；没有该行时是 no-op。 */
  deleteDirtyEdge(config: string, tool: string): Promise<void>
  /** 写脏引用；`included` 为假只出现在旧库/夹具里（新语义下"无关"就是没有行）。 */
  putDirtyRef(config: string, ref: string, included: boolean): Promise<void>
  /** 删一条脏引用（含墓碑）；没有该行时是 no-op。 */
  deleteDirtyRef(config: string, ref: string): Promise<void>
  /** 写模式/话术覆盖；整行由调用方合并好后交进来，避免端口层再猜合并语义。 */
  putDirtyConfig(record: DirtyConfigRecord): Promise<void>
  /** 清掉某配置的全部脏边、脏引用与模式/话术覆盖（重置）。 */
  clearDirty(config: string): Promise<void>

  setGroupState(group: string, activeConfig: string | null): Promise<void>
  /** 写会话选择；`config` 为 null 表示该组在该会话里取消选择（同时清掉该行的豁免）。 */
  setSessionState(session: string, group: string, config: string | null): Promise<void>
  /**
   * 写会话级豁免。`true` 写一行 `{config:null, exempt:true}`（覆盖同组原有的配置绑定），
   * `false` 删掉该行。豁免是"这个会话不参与准入判定"，与"没选配置"不是一回事。
   */
  setSessionExempt(session: string, group: string, exempt: boolean): Promise<void>

  /** 写一条子代理规则；同名覆盖。 */
  upsertSubagentRule(record: SubagentRuleRecord): Promise<void>
  /** 删一条子代理规则；没有该行时是 no-op。 */
  removeSubagentRule(name: string): Promise<void>

  close(): Promise<void>
}

/** 降级后端：同一端口的内存版，语义与真后端一致（写入立即成功）。 */
export class MemoryPersistence implements Persistence {
  private readonly tables = new Map<ToolAdmissionTable, Map<string, unknown>>()

  constructor() {
    for (const table of TOOL_ADMISSION_TABLES) this.tables.set(table, new Map())
  }

  load(): LoadedRows {
    return {
      groups: this.values('groups') as GroupRecord[],
      configs: this.values('configs') as ConfigRecord[],
      edges: this.values('edges') as EdgeRecord[],
      refs: this.values('refs') as RefRecord[],
      dirtyEdges: this.values('dirty_edges') as DirtyEdgeRecord[],
      dirtyRefs: this.values('dirty_refs') as DirtyRefRecord[],
      dirtyConfigs: this.values('dirty_configs') as DirtyConfigRecord[],
      groupStates: this.values('group_state') as GroupStateRecord[],
      sessionStates: this.values('session_state') as SessionStateRecord[],
      subagentRules: this.values('subagent_rules') as SubagentRuleRecord[],
    }
  }

  async put(table: ToolAdmissionTable, key: string, value: unknown): Promise<void> {
    this.table(table).set(key, value)
  }

  async deleteMany(table: ToolAdmissionTable, keys: readonly string[]): Promise<void> {
    const rows = this.table(table)
    for (const key of keys) rows.delete(key)
  }

  async close(): Promise<void> {
    // 内存实现没有需要释放的介质；保留方法是为了端口形状完整。
  }

  private table(table: ToolAdmissionTable): Map<string, unknown> {
    const rows = this.tables.get(table)
    if (rows === undefined) throw new Error(`未知的表 '${table}'`)
    return rows
  }

  private values(table: ToolAdmissionTable): unknown[] {
    return [...this.table(table).values()]
  }
}

/** 建 Repository 的可选标记；降级信息由调用方（openToolAdmissionStorage）决定。 */
export interface RepositoryOptions {
  readonly degraded: boolean
  readonly degradedReason?: string
}

/**
 * 用给定端口建 Repository，并立即用端口快照填满内存索引。
 * 导出是为了让"落库失败不改内存"能被单测直接验证。
 */
export function createRepository(
  persistence: Persistence,
  options: RepositoryOptions,
): ToolAdmissionRepository {
  return new RepositoryImpl(persistence, options)
}

/** 字符串排序：不用 localeCompare，避免不同机器/语言环境给出不同顺序。 */
function byText(a: string, b: string): number {
  if (a < b) return -1
  if (a > b) return 1
  return 0
}

/**
 * 唯一的实现：索引为权威读源，端口为落库出口。
 *
 * 级联删除没有跨表事务可用（`Persistence` 一次只接受一批同表删除；SQLite 实现里一批
 * 是一个事务，跨调用的级联不是），所以顺序固定为"子表 → 主行 → 状态"，任何一步失败都不碰内存；
 * 库可能停在中间状态，这一点在类注释里明确，重开时以库为准。
 */
class RepositoryImpl implements ToolAdmissionRepository {
  readonly degraded: boolean
  readonly degradedReason: string | undefined

  private readonly groups = new Map<string, GroupRecord>()
  private readonly configs = new Map<string, ConfigRecord>()
  /** 配置键 → 工具 → 边。 */
  private readonly edges = new Map<string, Map<string, EdgeRecord>>()
  /** 配置键 → 被引用配置键 → 引用。 */
  private readonly refs = new Map<string, Map<string, RefRecord>>()
  private readonly dirtyEdges = new Map<string, Map<string, DirtyEdgeRecord>>()
  private readonly dirtyRefs = new Map<string, Map<string, DirtyRefRecord>>()
  private readonly dirtyConfigs = new Map<string, DirtyConfigRecord>()
  private readonly groupStates = new Map<string, GroupStateRecord>()
  /** 会话 → 组 → 会话状态。 */
  private readonly sessionStates = new Map<string, Map<string, SessionStateRecord>>()
  private readonly subagentRules = new Map<string, SubagentRuleRecord>()

  constructor(
    private readonly persistence: Persistence,
    options: RepositoryOptions,
  ) {
    this.degraded = options.degraded
    this.degradedReason = options.degradedReason
    this.rebuild(persistence.load())
  }

  listGroups(): readonly GroupRecord[] {
    return [...this.groups.values()].sort((a, b) => byText(a.id, b.id))
  }

  listConfigs(): readonly ConfigRecord[] {
    return [...this.configs.values()].sort(
      (a, b) => byText(a.group, b.group) || byText(a.name, b.name),
    )
  }

  getConfig(group: string, name: string): ConfigRecord | undefined {
    return this.configs.get(configKey(group, name))
  }

  listEdges(config: string): readonly EdgeRecord[] {
    return [...(this.edges.get(config)?.values() ?? [])].sort((a, b) => byText(a.tool, b.tool))
  }

  listRefs(config: string): readonly RefRecord[] {
    return [...(this.refs.get(config)?.values() ?? [])].sort((a, b) => byText(a.ref, b.ref))
  }

  listDirty(config: string): DirtyRecords {
    return {
      edges: [...(this.dirtyEdges.get(config)?.values() ?? [])].sort((a, b) => byText(a.tool, b.tool)),
      refs: [...(this.dirtyRefs.get(config)?.values() ?? [])].sort((a, b) => byText(a.ref, b.ref)),
    }
  }

  getDirtyConfig(config: string): DirtyConfigRecord | undefined {
    return this.dirtyConfigs.get(config)
  }

  getGroupState(group: string): GroupStateRecord | undefined {
    return this.groupStates.get(group)
  }

  listGroupStates(): readonly GroupStateRecord[] {
    return [...this.groupStates.values()].sort((a, b) => byText(a.group, b.group))
  }

  getSessionState(session: string): Readonly<Record<string, string>> {
    const state: Record<string, string> = {}
    // 豁免行的 `config` 是 null：它不指向任何配置，所以不进这份"组 → 激活配置"的快照。
    for (const [group, row] of this.sessionStates.get(session) ?? []) {
      if (typeof row.config === 'string') state[group] = row.config
    }
    return state
  }

  listSessionStates(): readonly SessionStateRecord[] {
    const rows: SessionStateRecord[] = []
    for (const byGroup of this.sessionStates.values()) rows.push(...byGroup.values())
    return rows.sort(
      (a, b) => byText(a.session, b.session) || byText(a.group, b.group),
    )
  }

  listSubagentRules(): readonly SubagentRuleRecord[] {
    return [...this.subagentRules.values()].sort((a, b) => byText(a.name, b.name))
  }

  async putGroup(record: GroupRecord): Promise<void> {
    await this.persistence.put('groups', record.id, record)
    this.groups.set(record.id, record)
  }

  async putConfig(record: ConfigRecord): Promise<void> {
    const key = configKey(record.group, record.name)
    await this.persistence.put('configs', key, record)
    this.configs.set(key, record)
  }

  async deleteConfig(group: string, name: string): Promise<void> {
    const config = configKey(group, name)

    // 先把这一轮要删的键全部算出来：落库过程中不能边删边改索引，
    // 否则中途失败就留下"内存已删、库未删"的偏差。
    const edgeKeys = [...(this.edges.get(config)?.keys() ?? [])].map((tool) => edgeKey(config, tool))
    const dirtyEdgeKeys = [...(this.dirtyEdges.get(config)?.keys() ?? [])]
      .map((tool) => edgeKey(config, tool))

    const refKeys = new Set<string>()
    const dirtyRefKeys = new Set<string>()
    for (const ref of this.refs.get(config)?.keys() ?? []) refKeys.add(refKey(config, ref))
    for (const ref of this.dirtyRefs.get(config)?.keys() ?? []) dirtyRefKeys.add(refKey(config, ref))
    // 反向引用也要清：别的配置还指着这个被删掉的配置，留着就是悬空行。
    for (const [owner, byRef] of this.refs) {
      for (const ref of byRef.keys()) if (ref === config) refKeys.add(refKey(owner, ref))
    }
    for (const [owner, byRef] of this.dirtyRefs) {
      for (const ref of byRef.keys()) if (ref === config) dirtyRefKeys.add(refKey(owner, ref))
    }

    const sessionRows: SessionStateRecord[] = []
    for (const byGroup of this.sessionStates.values()) {
      for (const row of byGroup.values()) if (row.config === config) sessionRows.push(row)
    }
    const sessionKeys = sessionRows.map((row) => sessionStateKey(row.session, row.group))
    const clearedGroups = [...this.groupStates.values()]
      .filter((row) => row.activeConfig === config)
      .map((row) => row.group)

    // 子表先删、主行最后：中途失败时残留的是"没有配置的孤儿行"，
    // 而不是"配置还在但边全没了"这种更难解释的半截状态。
    await this.persistence.deleteMany('dirty_edges', dirtyEdgeKeys)
    await this.persistence.deleteMany('dirty_refs', [...dirtyRefKeys])
    await this.persistence.deleteMany('dirty_configs', [config])
    await this.persistence.deleteMany('edges', edgeKeys)
    await this.persistence.deleteMany('refs', [...refKeys])
    for (const groupName of clearedGroups) {
      await this.persistence.put('group_state', groupName, { group: groupName, activeConfig: null })
    }
    await this.persistence.deleteMany('session_state', sessionKeys)
    await this.persistence.deleteMany('configs', [config])

    // 全部落库成功，才同步内存。
    this.edges.delete(config)
    this.dirtyEdges.delete(config)
    this.refs.delete(config)
    this.dirtyRefs.delete(config)
    this.dirtyConfigs.delete(config)
    for (const [owner, byRef] of this.refs) {
      for (const ref of [...byRef.keys()]) if (ref === config) byRef.delete(ref)
      if (byRef.size === 0) this.refs.delete(owner)
    }
    for (const [owner, byRef] of this.dirtyRefs) {
      for (const ref of [...byRef.keys()]) if (ref === config) byRef.delete(ref)
      if (byRef.size === 0) this.dirtyRefs.delete(owner)
    }
    for (const groupName of clearedGroups) {
      this.groupStates.set(groupName, { group: groupName, activeConfig: null })
    }
    for (const row of sessionRows) {
      const byGroup = this.sessionStates.get(row.session)
      byGroup?.delete(row.group)
      if (byGroup !== undefined && byGroup.size === 0) this.sessionStates.delete(row.session)
    }
    this.configs.delete(config)
  }

  async putEdge(config: string, tool: string, state: EdgeState): Promise<void> {
    const key = edgeKey(config, tool)
    // `unset` 就是"无关"，落成一行会让"没有行 = 无关"的约定失效。
    if (state === 'unset') {
      await this.persistence.deleteMany('edges', [key])
      this.edges.get(config)?.delete(tool)
      this.dropEmpty(this.edges, config)
      return
    }
    const record: EdgeRecord = { config, tool, state }
    await this.persistence.put('edges', key, record)
    this.nested(this.edges, config).set(tool, record)
  }

  async putRef(config: string, ref: string): Promise<void> {
    const record: RefRecord = { config, ref }
    await this.persistence.put('refs', refKey(config, ref), record)
    this.nested(this.refs, config).set(ref, record)
  }

  async deleteRef(config: string, ref: string): Promise<void> {
    await this.persistence.deleteMany('refs', [refKey(config, ref)])
    const byRef = this.refs.get(config)
    byRef?.delete(ref)
    if (byRef !== undefined && byRef.size === 0) this.refs.delete(config)
  }

  async putDirtyEdge(config: string, tool: string, state: EdgeState): Promise<void> {
    // 存储层照写：语义判断在注册表。新写入只会是 include/exclude；
    // `unset` 只可能来自旧库或测试夹具（读路径会把它当"没改过"）。
    const record: DirtyEdgeRecord = { config, tool, state }
    await this.persistence.put('dirty_edges', edgeKey(config, tool), record)
    this.nested(this.dirtyEdges, config).set(tool, record)
  }

  async deleteDirtyEdge(config: string, tool: string): Promise<void> {
    await this.persistence.deleteMany('dirty_edges', [edgeKey(config, tool)])
    const byTool = this.dirtyEdges.get(config)
    byTool?.delete(tool)
    if (byTool !== undefined && byTool.size === 0) this.dirtyEdges.delete(config)
  }

  async putDirtyRef(config: string, ref: string, included: boolean): Promise<void> {
    const record: DirtyRefRecord = { config, ref, included }
    await this.persistence.put('dirty_refs', refKey(config, ref), record)
    this.nested(this.dirtyRefs, config).set(ref, record)
  }

  async deleteDirtyRef(config: string, ref: string): Promise<void> {
    await this.persistence.deleteMany('dirty_refs', [refKey(config, ref)])
    const byRef = this.dirtyRefs.get(config)
    byRef?.delete(ref)
    if (byRef !== undefined && byRef.size === 0) this.dirtyRefs.delete(config)
  }

  async putDirtyConfig(record: DirtyConfigRecord): Promise<void> {
    // 键就是配置键：一个配置最多一行，模式与话术共用，避免"清字段"时留下空行。
    await this.persistence.put('dirty_configs', record.config, record)
    this.dirtyConfigs.set(record.config, record)
  }

  async clearDirty(config: string): Promise<void> {
    const edgeKeys = [...(this.dirtyEdges.get(config)?.keys() ?? [])]
      .map((tool) => edgeKey(config, tool))
    const refKeys = [...(this.dirtyRefs.get(config)?.keys() ?? [])]
      .map((ref) => refKey(config, ref))

    await this.persistence.deleteMany('dirty_edges', edgeKeys)
    await this.persistence.deleteMany('dirty_refs', refKeys)
    await this.persistence.deleteMany('dirty_configs', [config])

    this.dirtyEdges.delete(config)
    this.dirtyRefs.delete(config)
    this.dirtyConfigs.delete(config)
  }

  async setGroupState(group: string, activeConfig: string | null): Promise<void> {
    const record: GroupStateRecord = { group, activeConfig }
    await this.persistence.put('group_state', group, record)
    this.groupStates.set(group, record)
  }

  async setSessionState(session: string, group: string, config: string | null): Promise<void> {
    const key = sessionStateKey(session, group)
    if (config === null) {
      await this.persistence.deleteMany('session_state', [key])
      const byGroup = this.sessionStates.get(session)
      byGroup?.delete(group)
      if (byGroup !== undefined && byGroup.size === 0) this.sessionStates.delete(session)
      return
    }
    const record: SessionStateRecord = { session, group, config }
    await this.persistence.put('session_state', key, record)
    this.nested(this.sessionStates, session).set(group, record)
  }

  async setSessionExempt(session: string, group: string, exempt: boolean): Promise<void> {
    const key = sessionStateKey(session, group)
    if (!exempt) {
      await this.persistence.deleteMany('session_state', [key])
      const byGroup = this.sessionStates.get(session)
      byGroup?.delete(group)
      if (byGroup !== undefined && byGroup.size === 0) this.sessionStates.delete(session)
      return
    }
    // 豁免行不指向配置：同一 (session, group) 一行，写入即覆盖该组原有的配置绑定。
    const record: SessionStateRecord = { session, group, config: null, exempt: true }
    await this.persistence.put('session_state', key, record)
    this.nested(this.sessionStates, session).set(group, record)
  }

  async upsertSubagentRule(record: SubagentRuleRecord): Promise<void> {
    await this.persistence.put('subagent_rules', record.name, record)
    this.subagentRules.set(record.name, record)
  }

  async removeSubagentRule(name: string): Promise<void> {
    await this.persistence.deleteMany('subagent_rules', [name])
    this.subagentRules.delete(name)
  }

  async close(): Promise<void> {
    await this.persistence.close()
  }

  private rebuild(rows: LoadedRows): void {
    for (const row of rows.groups) this.groups.set(row.id, row)
    for (const row of rows.configs) this.configs.set(configKey(row.group, row.name), row)
    for (const row of rows.edges) this.nested(this.edges, row.config).set(row.tool, row)
    for (const row of rows.refs) this.nested(this.refs, row.config).set(row.ref, row)
    for (const row of rows.dirtyEdges) this.nested(this.dirtyEdges, row.config).set(row.tool, row)
    for (const row of rows.dirtyRefs) this.nested(this.dirtyRefs, row.config).set(row.ref, row)
    for (const row of rows.dirtyConfigs) this.dirtyConfigs.set(row.config, row)
    for (const row of rows.groupStates) this.groupStates.set(row.group, row)
    for (const row of rows.sessionStates) {
      this.nested(this.sessionStates, row.session).set(row.group, row)
    }
    for (const row of rows.subagentRules) this.subagentRules.set(row.name, row)
  }

  private nested<T>(index: Map<string, Map<string, T>>, key: string): Map<string, T> {
    const existing = index.get(key)
    if (existing !== undefined) return existing
    const created = new Map<string, T>()
    index.set(key, created)
    return created
  }

  private dropEmpty<T>(index: Map<string, Map<string, T>>, key: string): void {
    if (index.get(key)?.size === 0) index.delete(key)
  }
}
