/**
 * 子代理规则：`名字 → 准入配置` 的登记、在线索引与绑定。
 *
 * **权威数据在 `subagents.db`**（见 `./store.js`）：规则表 + 每个子会话的绑定。
 * `Registry` 的 `session_state` 只是准入判定要同步读的**投影**——写序固定为
 * "先写新库，成功再投影"，投影失败只 warn，不回滚新库；下次启动回放能补上。
 *
 * 绑定只发生在 `subagent/start`：manager 在 `resident.set` 之后、投递初始 prompt 之前
 * emit，此时 `ctx.subagents.namesOf(child).self` 可得。命中带配置的规则 → 会话级覆盖；
 * 命中 `config: null` / 未命中 / 嵌套名字（`父/子`，规则名不允许 `/`）→ 整体豁免。
 *
 * 「没命中就不限制」不能只靠"不写会话状态"：组默认可能是「只委托子 AI」这类配置，
 * 子代理会照样被卡死。所以未命中一律写豁免；`lead` 的会话永远不会被写。
 */

import { RegistryError } from '../registry/errors.js'
import { parseReference, splitReadable } from '../registry/keys.js'
import type { SubagentRuleRecord, SubagentSessionRecord, SubagentStore } from './store.js'

/** DSH 的子代理名字规则（`@deepseek-ai/dsh-subagent` 的 names.ts 逐字一致）。 */
const RULE_NAME_RE = /^[a-z][a-z0-9-]{0,31}$/u

/** 根 agent 的固定名字；子代理不能占用。 */
const ROOT_AGENT_NAME = 'lead'

/** 规则视图：面板与 HTTP 用的形状。`online` 是当前在线的同名子会话数。 */
export interface SubagentRuleView {
  readonly name: string
  readonly config: string | null
  readonly note: string | null
  readonly updated_at: string
  readonly online: number
}

/** 登记/覆盖一条规则的入参。 */
export interface UpsertSubagentRuleParams {
  readonly name: string
  /** 「组/配置」可读名，或 `null`（登记但不激活）。 */
  readonly config: string | null
  readonly note?: string | null
}

/** 批量写的入参（`setRules` / `delegate`）；只 upsert 提交的键，不删未提交的。 */
export interface SubagentRuleDraft {
  readonly name: string
  readonly config: string | null
}

/** 绑定层用到的注册表面（只读写投影，不碰权威库）。 */
export interface SubagentRuleRegistry {
  listConfigs(group?: string): readonly { readonly key: string }[]
  replaceSessionBinding(
    session: string,
    binding: { readonly config: string } | { readonly exempt: true },
  ): Promise<void>
  clearSessionBinding(session: string): Promise<void>
  listExemptSessions(): readonly string[]
}

/** 规则层用到的宿主表面（结构兼容 cordis 的 `Context`）。 */
export interface SubagentRuleHost {
  get(name: string): unknown
  on(
    event: 'subagent/start' | 'agent/disposed',
    listener: (...args: any[]) => unknown,
  ): () => void
  emit?(event: 'tool-admission/changed', change: unknown): void
  logger?(name: string): { warn(message: string, ...args: unknown[]): void }
}

/** `ctx.agents` 的最小面。 */
interface AgentsLike {
  get(id: string): unknown
}

/** `ctx.subagents` 的最小面：只用到"反查名字"。 */
export interface SubagentsLike {
  namesOf(agent: unknown): { readonly self: string; readonly parent?: string } | undefined
}

/** `agent/disposed` 的载荷里本层用到的字段。 */
interface AgentPayload {
  readonly agent?: {
    readonly session?: { readonly id?: unknown }
  }
}

/** `subagent/start` 的载荷里本层用到的字段。 */
interface SubagentStartInfo {
  readonly id?: unknown
  readonly local?: unknown
}

/** 名字校验：DSH 真规则（小写、1-32 位、字母开头、字母/数字/连字符），且不能是 `lead`。 */
export function assertSubagentRuleName(raw: unknown): string {
  if (typeof raw !== 'string' || !RULE_NAME_RE.test(raw) || raw === ROOT_AGENT_NAME) {
    throw new RegistryError(
      'invalid',
      '子代理名字必须是小写字母开头的 1-32 位「小写字母 / 数字 / 连字符」，且不能是 lead',
      { field: 'name', ...(typeof raw === 'string' ? { target: raw } : {}) },
    )
  }
  return raw
}

/**
 * 规则的配置名校验：`null` 合法（登记但不激活），其余必须是**已存在**的「组/配置」。
 * 返回规范化后的可读名。
 */
export function assertSubagentRuleConfig(config: unknown, registry: SubagentRuleRegistry): string | null {
  if (config === null) return null
  if (typeof config !== 'string' || config.trim() === '') {
    throw new RegistryError('invalid', '子代理规则的配置必须是「组/配置」或 null（null = 不激活）', {
      field: 'config',
    })
  }
  const key = parseReference(config)
  const parts = splitReadable(key)
  if (parts === undefined || !registry.listConfigs(parts.group).some((view) => view.key === key)) {
    throw new RegistryError('not-found', `子代理规则指向的配置不存在：${key}`, {
      field: 'config',
      target: key,
    })
  }
  return key
}

/** 名字排序：不用 localeCompare，避免不同机器给出不同顺序。 */
function byText(a: string, b: string): number {
  if (a < b) return -1
  if (a > b) return 1
  return 0
}

/** 一条子代理规则的登记、持久化与绑定。 */
export class SubagentRules {
  private readonly rules = new Map<string, SubagentRuleRecord>()
  /** 名字 → 在线子会话 id。同名可以跨多个子代理树并存，所以是集合。 */
  private readonly sessionsByName = new Map<string, Set<string>>()
  private readonly offs: Array<() => void> = []
  private disposed = false
  /** 启动回放；绑定/写规则前先等它，保证"新库回放"不会被新绑定越过。 */
  private ready: Promise<void> = Promise.resolve()

  constructor(
    private readonly host: SubagentRuleHost,
    private readonly registry: SubagentRuleRegistry,
    private readonly store: SubagentStore,
  ) {
    for (const record of store.listRules()) this.rules.set(record.name, record)
  }

  /**
   * 挂宿主监听并启动回放；返回释放器。重复调用是 no-op。
   *
   * 回放**不阻塞装配**：`ready` 立即返回，子代理绑定会自己等它。
   */
  install(): () => void {
    if (this.offs.length > 0) return () => this.dispose()
    this.ready = this.reconcile().catch((error: unknown) => {
      this.warn('子代理会话投影回放失败，保留现有投影', error)
    })
    this.offs.push(
      // 绑定唯一的入口：manager 在初始 prompt 投递之前 emit，名字此时可查。
      this.host.on('subagent/start', this.onSubagentStart),
      this.host.on('agent/disposed', this.onAgentDisposed),
    )
    return () => this.dispose()
  }

  /** 启动回放完成；绑定与写规则内部会等它，测试也可以直接等。 */
  whenReady(): Promise<void> {
    return this.ready
  }

  dispose(): void {
    if (this.disposed) return
    this.disposed = true
    for (const off of this.offs.splice(0)) {
      try {
        off()
      } catch {
        // 卸载失败不改变流程。
      }
    }
  }

  // ── 读 ────────────────────────────────────────────────────────────────

  list(): readonly SubagentRuleView[] {
    return [...this.rules.values()]
      .sort((a, b) => byText(a.name, b.name))
      .map((record) => this.viewOf(record))
  }

  get(name: string): SubagentRuleRecord | undefined {
    return this.rules.get(name)
  }

  /** 该名字当前在线的子会话数。 */
  onlineCount(name: string): number {
    return this.sessionsByName.get(name)?.size ?? 0
  }

  /** 该名字当前在线的子会话 id 快照。 */
  onlineSessions(name: string): readonly string[] {
    return [...(this.sessionsByName.get(name) ?? [])]
  }

  // ── 写（先落新库，再投影；只 upsert，不整表替换） ────────────────────

  async upsert(params: UpsertSubagentRuleParams): Promise<SubagentRuleView> {
    await this.ready
    const name = assertSubagentRuleName(params.name)
    const config = assertSubagentRuleConfig(params.config, this.registry)
    const note = typeof params.note === 'string' && params.note !== '' ? params.note : this.rules.get(name)?.note ?? null
    await this.writeRule({ name, config, note, updated_at: new Date().toISOString() })
    await this.rebind(name)
    this.changed([name])
    return this.viewOf(this.rules.get(name) as SubagentRuleRecord)
  }

  /**
   * 批量 upsert。**只 upsert 提交的键，不删未提交的**（模型漏写一个名字不该把规则删掉）；
   * 删除只能走 `remove` / 面板。
   *
   * 全部校验通过后才开始写：非法名字/非法配置整体拒绝，不写半张。
   */
  async setAll(entries: readonly SubagentRuleDraft[]): Promise<readonly SubagentRuleView[]> {
    await this.ready
    const stamp = new Date().toISOString()
    // 先整批校验，任何一条不合法都不落库。
    const validated: SubagentRuleRecord[] = []
    const seen = new Set<string>()
    for (const entry of entries) {
      const name = assertSubagentRuleName(entry.name)
      if (seen.has(name)) {
        throw new RegistryError('invalid', `子代理名字重复：${name}`, { field: 'name', target: name })
      }
      seen.add(name)
      const config = assertSubagentRuleConfig(entry.config, this.registry)
      const note = this.rules.get(name)?.note ?? null
      validated.push({ name, config, note, updated_at: stamp })
    }
    const changed: string[] = []
    for (const record of validated) {
      const previous = this.rules.get(record.name)
      await this.writeRule(record)
      if (previous === undefined || previous.config !== record.config) changed.push(record.name)
    }
    for (const name of changed) await this.rebind(name)
    this.changed(changed)
    return this.list()
  }

  async remove(name: string): Promise<boolean> {
    await this.ready
    assertSubagentRuleName(name)
    const existed = this.rules.has(name)
    await this.store.removeRule(name)
    this.rules.delete(name)
    // 删规则 = 不命中：在线同名子代理回到"整体豁免"。
    await this.rebind(name)
    this.changed([name])
    return existed
  }

  /**
   * 配置被删除/改名后的级联：**所有**指向它的规则改成 `config: null`，
   * 并把持久化的会话绑定一起收敛为豁免（含离线会话），再投影到判定层。
   *
   * 由 `Registry` 在写队列之外 await；投影是 `session_state` 的写，不会与当前写互等。
   */
  async onConfigGone(config: string, _kind?: 'removed' | 'renamed'): Promise<void> {
    await this.ready
    for (const rule of [...this.rules.values()]) {
      if (rule.config !== config) continue
      try {
        await this.upsert({ name: rule.name, config: null, note: rule.note })
      } catch (error) {
        this.warn(`子代理规则「${rule.name}」指向的配置「${config}」已不存在，级联清理失败`, error)
      }
    }
    // 历史绑定（包括已经离线的会话）也要落成豁免，否则下次 resume 会带着悬空配置回来。
    for (const row of this.store.listSessions()) {
      if (row.config !== config) continue
      const rule = this.rules.get(row.name)
      await this.bindSession(row.session, row.name, rule)
    }
  }

  // ── 绑定 ──────────────────────────────────────────────────────────────

  /** 对某个在线同名子代理重新执行绑定（改规则、删规则都走它）。 */
  private async rebind(name: string): Promise<void> {
    const rule = this.rules.get(name)
    for (const session of this.onlineSessions(name)) await this.bindSession(session, name, rule)
  }

  /**
   * 把一条规则落到一个子会话上：
   * - 命中且 `config` 非 null → 会话级覆盖（严格按配置判）；
   * - 其它（命中 null / 未命中 / 名字未知）→ 整体豁免。
   *
   * 写序：先写 `subagents.db`（权威），成功后再投影 `session_state`；投影失败只 warn。
   */
  private async bindSession(
    session: string,
    name: string | undefined,
    rule: SubagentRuleRecord | undefined,
  ): Promise<void> {
    if (this.store.degraded) return
    const config = rule?.config ?? null
    const record: SubagentSessionRecord = {
      session,
      name: name ?? session,
      config,
      exempt: config === null,
      updated_at: new Date().toISOString(),
    }
    try {
      await this.store.putSession(record)
    } catch (error) {
      // 权威库写失败：不投影（避免判定层比权威更早生效），保持现状。
      this.warn(`子代理会话「${session}」的绑定写不进子代理库，跳过投影`, error)
      return
    }
    try {
      await this.registry.replaceSessionBinding(
        session,
        config === null ? { exempt: true } : { config },
      )
    } catch (error) {
      // 投影失败只 warn：新库是权威，下次启动回放能补上。
      this.warn(`子代理会话「${session}」的绑定投影失败，下次启动会回放`, error)
    }
  }

  /**
   * 启动回放：以 `subagents.db` 为准重建 `session_state` 投影。
   * - 新库有、投影没有 → 补；
   * - 新库没有的豁免投影 → 清掉（配置投影无法与用户自己的会话切换区分，保持不动）。
   */
  private async reconcile(): Promise<void> {
    if (this.store.degraded) return
    const rows = this.store.listSessions()
    const known = new Set<string>()
    for (const row of rows) {
      known.add(row.session)
      const binding = row.exempt || row.config === null
        ? { exempt: true as const }
        : { config: row.config }
      try {
        await this.registry.replaceSessionBinding(row.session, binding)
      } catch (error) {
        this.warn(`子代理会话「${row.session}」的绑定回放失败，跳过`, error)
      }
    }
    for (const session of this.registry.listExemptSessions()) {
      if (known.has(session)) continue
      try {
        await this.registry.clearSessionBinding(session)
      } catch (error) {
        this.warn(`清理子代理豁免投影「${session}」失败`, error)
      }
    }
  }

  private async writeRule(record: SubagentRuleRecord): Promise<void> {
    await this.store.putRule(record)
    this.rules.set(record.name, record)
  }

  private remember(name: string, session: string): void {
    const sessions = this.sessionsByName.get(name)
    if (sessions === undefined) this.sessionsByName.set(name, new Set([session]))
    else sessions.add(session)
  }

  private forget(session: string): void {
    for (const [name, sessions] of this.sessionsByName) {
      sessions.delete(session)
      if (sessions.size === 0) this.sessionsByName.delete(name)
    }
  }

  // ── 宿主事件 ──────────────────────────────────────────────────────────

  /** 子代理启动：名字第一次可读的地方（早于初始 prompt 投递）。 */
  private readonly onSubagentStart = (info: unknown): Promise<void> =>
    (async () => {
      try {
        // 回放没完成前不绑定，避免旧投影把刚写的绑定盖掉（不阻塞装配，只等这一件事）。
        await this.ready
        const parsed = (info ?? {}) as SubagentStartInfo
        if (parsed.local !== true || typeof parsed.id !== 'string') return
        const child = this.agents()?.get(parsed.id)
        if (child === undefined) return
        const self = this.subagents()?.namesOf(child)?.self
        if (typeof self !== 'string' || self === '') return
        // 嵌套子代理的名字是「父/子」：规则名不允许 `/`，它们不参与匹配，直接豁免。
        const name = self.includes('/') ? undefined : self
        const rule = name === undefined ? undefined : this.rules.get(name)
        await this.bindSession(parsed.id, name ?? self, rule)
        if (name !== undefined) this.remember(name, parsed.id)
      } catch (error) {
        this.warn('子代理启动时绑定准入规则失败', error)
      }
    })()

  private readonly onAgentDisposed = (payload: unknown): void => {
    try {
      const parsed = (payload ?? {}) as AgentPayload
      const sessionId = parsed.agent?.session?.id
      if (typeof sessionId === 'string') this.forget(sessionId)
    } catch {
      // 索引清理失败不影响卸载。
    }
  }

  // ── 内部 ──────────────────────────────────────────────────────────────

  private viewOf(record: SubagentRuleRecord): SubagentRuleView {
    return {
      name: record.name,
      config: record.config,
      note: record.note,
      updated_at: record.updated_at,
      online: this.onlineCount(record.name),
    }
  }

  private agents(): AgentsLike | undefined {
    const agents = this.host.get('agents')
    return typeof (agents as AgentsLike | undefined)?.get === 'function' ? (agents as AgentsLike) : undefined
  }

  private subagents(): SubagentsLike | undefined {
    const subagents = this.host.get('subagents')
    return typeof (subagents as SubagentsLike | undefined)?.namesOf === 'function'
      ? (subagents as SubagentsLike)
      : undefined
  }

  private changed(names: readonly string[]): void {
    try {
      this.host.emit?.('tool-admission/changed', { kind: 'subagent-rule-changed', names })
    } catch {
      // 通知失败不改变写入结果。
    }
  }

  private warn(message: string, error?: unknown): void {
    try {
      this.host.logger?.('tool-admission')?.warn(`tool-admission: ${message}`, error)
    } catch {
      // 日志失败不改变控制流。
    }
  }
}
