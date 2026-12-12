/**
 * 子代理规则：`名字 → 准入配置` 的登记、在线索引与绑定。
 *
 * 绑定分两条路，都是"先于子代理的第一次工具调用"：
 *
 * 1. `delegate`（本插件自己的派发工具）在调用 `startActivation` **之前**就知道名字、并预占
 *    `childId`，所以 `agent/created`（serial、prepend、被 await）里能按 childId 精确绑定——
 *    严格串行，失败也不会让创建失败。
 * 2. 其它来源（原生 `subagent` 工具）在 `agent/created` 里还拿不到名字：payload 只有
 *    `{agent, source}`，`SessionHeader` 没有名字，子会话的 `subagent` projection 只有
 *    mode/label。名字第一次可读是 `subagent/start`——manager 在 `resident.set` 之后、
 *    投递初始 prompt 之前 emit，此时 `ctx.subagents.namesOf(child).self` 可用。那条路是
 *    best-effort 兜底，不 await。
 *
 * 「没命中就不限制」不能只靠"不写会话状态"：组默认可能是「只委托子 AI」这类配置，
 * 子代理会照样被卡死。所以**子代理会话默认整体豁免**（`exempt` 行），命中带配置的规则
 * 才改成会话覆盖；命中 `config: null` 与未命中一样回到豁免。`lead` 的会话永远不会被写。
 *
 * 索引 `名字 → 子会话 id` 只用于"改规则后对在线同名子代理重新绑定"，会话结束即移除。
 */

import { RegistryError } from '../registry/errors.js'
import { parseReference, splitReadable } from '../registry/keys.js'
import type { ToolAdmissionRepository } from '../storage.js'
import type { SubagentRuleRecord } from '../storage/schema.js'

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

/** 绑定层用到的注册表面。 */
export interface SubagentRuleRegistry {
  listConfigs(group?: string): readonly { readonly key: string }[]
  setActive(params: { group: string; config: string | null; session?: string }): Promise<void>
  setSessionExempt(session: string, exempt: boolean): Promise<void>
  isSessionExempt(session: string): boolean
}

/** 规则层用到的宿主表面（结构兼容 cordis 的 `Context`）。 */
export interface SubagentRuleHost {
  get(name: string): unknown
  on(
    event: 'agent/created' | 'subagent/start' | 'agent/disposed',
    listener: (...args: any[]) => unknown,
    options?: { readonly prepend?: boolean },
  ): () => void
  emit?(event: 'tool-admission/changed', change: unknown): void
  logger?(name: string): { warn(message: string, ...args: unknown[]): void }
}

/** `ctx.agents` 的最小面。 */
interface AgentsLike {
  get(id: string): unknown
}

/** `ctx.subagents` 的最小面：只用到"反查名字"和"派发"。 */
export interface SubagentsLike {
  namesOf(agent: unknown): { readonly self: string; readonly parent?: string } | undefined
  startActivation?(request: unknown): Promise<{ readonly name: string }>
}

/** `agent/created` / `agent/disposed` 的载荷里本层用到的字段。 */
interface AgentPayload {
  readonly agent?: {
    readonly session?: {
      readonly id?: unknown
      readonly header?: { readonly origin?: unknown; readonly parentSession?: unknown }
    }
  }
  readonly source?: unknown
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
  /** `delegate` 预占的 childId → 名字；只在一次 `startActivation` 的生命周期里有效。 */
  private readonly pendingNames = new Map<string, string>()
  private readonly offs: Array<() => void> = []
  private disposed = false

  constructor(
    private readonly host: SubagentRuleHost,
    private readonly registry: SubagentRuleRegistry,
    private readonly repository: ToolAdmissionRepository,
  ) {
    for (const record of repository.listSubagentRules()) this.rules.set(record.name, record)
  }

  /** 挂三个宿主监听；返回释放器。重复调用是 no-op。 */
  install(): () => void {
    if (this.offs.length > 0) return () => this.dispose()
    this.offs.push(
      // 子代理创建：prepend 抢在其他 agent/created 监听之前，且 serial 会 await 本函数。
      // 在这里绑不了名字来源未知的子代理（见文件头），但能绑 `delegate` 预占 childId 的那些，
      // 并把所有子代理会话先置为"默认豁免"。
      this.host.on('agent/created', this.onAgentCreated, { prepend: true }),
      // 原生 subagent 等其它来源：名字第一次可读的地方（早于初始 prompt 投递）。
      this.host.on('subagent/start', this.onSubagentStart),
      this.host.on('agent/disposed', this.onAgentDisposed),
    )
    return () => this.dispose()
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

  // ── 写（先落库，再改内存，再重绑在线会话） ─────────────────────────────

  async upsert(params: UpsertSubagentRuleParams): Promise<SubagentRuleView> {
    const name = assertSubagentRuleName(params.name)
    const config = assertSubagentRuleConfig(params.config, this.registry)
    const note = typeof params.note === 'string' && params.note !== '' ? params.note : null
    const record: SubagentRuleRecord = { name, config, note, updated_at: new Date().toISOString() }
    await this.repository.upsertSubagentRule(record)
    this.rules.set(name, record)
    await this.rebind(name)
    this.changed(name)
    return this.viewOf(record)
  }

  async remove(name: string): Promise<boolean> {
    assertSubagentRuleName(name)
    const existed = this.rules.has(name)
    await this.repository.removeSubagentRule(name)
    this.rules.delete(name)
    // 删规则 = 不命中：在线同名子代理回到"整体豁免"。
    await this.rebind(name)
    this.changed(name)
    return existed
  }

  /** `delegate` 在 `startActivation` 前登记名字，供 `agent/created` 按 childId 精确绑定。 */
  reserve(childId: string, name: string): void {
    this.pendingNames.set(childId, name)
  }

  /** `delegate` 结束（成功或失败）后释放预占。 */
  release(childId: string): void {
    this.pendingNames.delete(childId)
  }

  /**
   * 配置被删除/改名后的级联：**所有**指向它的规则改成 `config: null`（登记但不激活），
   * 并对在线同名子代理重绑（变成豁免）。
   *
   * 由 `Registry` 在写队列之外 await，所以这里的 `upsert` 可以安全地再入队。
   * 不级联的话，`list_agents` 会一直把一条指向不存在配置的规则报成「已命中」——假信息比没信息更糟。
   */
  async onConfigGone(config: string, _kind?: 'removed' | 'renamed'): Promise<void> {
    const names = [...this.rules.values()]
      .filter((rule) => rule.config === config)
      .map((rule) => rule.name)
    for (const name of names) {
      const current = this.rules.get(name)
      // 级联期间用户可能已经删了/改了指回别处的规则：只处理仍然指向它的那些。
      if (current === undefined || current.config !== config) continue
      try {
        await this.upsert({ name, config: null, note: current.note })
      } catch (error) {
        this.warn(`子代理规则「${name}」指向的配置「${config}」已不存在，级联清理失败`, error)
      }
    }
  }

  // ── 绑定 ──────────────────────────────────────────────────────────────

  /** 对某个在线同名子代理重新执行绑定（改规则、删规则都走它）。 */
  private async rebind(name: string): Promise<void> {
    const rule = this.rules.get(name)
    for (const session of this.onlineSessions(name)) await this.apply(session, name, rule)
  }

  /**
   * 把一条规则落到一个子会话上：
   * - 命中且 `config` 非 null → 会话级覆盖（严格按配置判）；
   * - 其它（命中 null / 未命中 / 名字未知）→ 整体豁免。
   */
  private async apply(
    session: string,
    name: string | undefined,
    rule: SubagentRuleRecord | undefined,
  ): Promise<void> {
    if (name !== undefined && rule !== undefined && rule.config !== null) {
      // 会话覆盖按「组」分层：规则里的配置属于哪个组，就写哪个组的会话覆盖。
      // （`Registry.setActive` 收的是组内的裸配置名，不是「组/配置」可读名。）
      const parts = splitReadable(rule.config)
      if (parts === undefined) {
        this.warn(`子代理「${name}」的规则配置「${rule.config}」不是「组/配置」，未套用`)
        return
      }
      try {
        await this.registry.setActive({ group: parts.group, config: parts.name, session })
        return
      } catch (error) {
        // 规则指向的配置可能已被删/改名：保持现状（fail-closed），不把它降级成豁免。
        this.warn(`子代理「${name}」的规则配置「${rule.config}」当前不可用，未套用`, error)
        return
      }
    }
    await this.registry.setSessionExempt(session, true)
  }

  private remember(name: string, session: string): void {
    const sessions = this.sessionsByName.get(name)
    if (sessions === undefined) this.sessionsByName.set(name, new Set([session]))
    else sessions.add(session)
  }

  private forget(session: string): void {
    this.pendingNames.delete(session)
    for (const [name, sessions] of this.sessionsByName) {
      sessions.delete(session)
      if (sessions.size === 0) this.sessionsByName.delete(name)
    }
  }

  // ── 宿主事件 ──────────────────────────────────────────────────────────

  /**
   * 子代理创建。`source !== 'startup'` 时不动：resume 会重放持久化的会话状态，
   * 由 `subagent/start` 按当前规则重新绑定。
   *
   * 只给**根的直系子代理**套规则：嵌套子代理的名字是「父/子」，规则名不允许 `/`，
   * 它们一律走默认豁免（与 `subagent/start` 的 `/` 判断一致）。
   */
  private readonly onAgentCreated = async (payload: unknown): Promise<void> => {
    try {
      const parsed = (payload ?? {}) as AgentPayload
      const session = parsed.agent?.session
      const sessionId = typeof session?.id === 'string' ? session.id : undefined
      if (sessionId === undefined) return
      if (session?.header?.origin !== 'subagent') return
      if (parsed.source !== 'startup') return

      const nested = this.isNestedChild(session.header?.parentSession)
      // `delegate` 预留的 childId 能在这里精确对上名字；其它来源此刻还没有名字。
      const name = nested ? undefined : this.pendingNames.get(sessionId)
      const rule = name === undefined ? undefined : this.rules.get(name)
      await this.apply(sessionId, name, rule)
      if (name !== undefined) this.remember(name, sessionId)
    } catch (error) {
      // 绑定失败绝不能让子代理创建失败（agent/created 是 serial，抛错会回滚创建）。
      this.warn('子代理创建时绑定准入规则失败', error)
    }
  }

  /** 原生 `subagent` 等来源：在初始 prompt 投递之前拿到名字，best-effort 绑定。 */
  private readonly onSubagentStart = (info: unknown): Promise<void> =>
    (async () => {
      try {
        const parsed = (info ?? {}) as SubagentStartInfo
        if (parsed.local !== true || typeof parsed.id !== 'string') return
        const child = this.agents()?.get(parsed.id)
        if (child === undefined) return
        const self = this.subagents()?.namesOf(child)?.self
        if (typeof self !== 'string' || self === '') return
        // 嵌套子代理的名字是「父/子」：规则名不允许 `/`，所以它们不参与匹配，保持创建时的默认豁免。
        if (self.includes('/')) return
        const rule = this.rules.get(self)
        await this.apply(parsed.id, self, rule)
        this.remember(self, parsed.id)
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

  /** 该子代理的制造者本身是不是子代理：是的话它就是嵌套层，不参与规则匹配。 */
  private isNestedChild(parentSession: unknown): boolean {
    if (typeof parentSession !== 'string' || parentSession === '') return false
    const parent = this.agents()?.get(parentSession) as AgentPayload['agent'] | undefined
    return parent?.session?.header?.origin === 'subagent'
  }

  private subagents(): SubagentsLike | undefined {
    const subagents = this.host.get('subagents')
    return typeof (subagents as SubagentsLike | undefined)?.namesOf === 'function'
      ? (subagents as SubagentsLike)
      : undefined
  }

  private changed(name: string): void {
    try {
      this.host.emit?.('tool-admission/changed', { kind: 'subagent-rule-changed', name })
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
