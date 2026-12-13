/**
 * 把「注册给 DSH」的配置合并进运行中的权限预设表。
 *
 * 为什么是值合并而不是写配置：DSH 的 preset 表是**配置态**产物（`@deepseek-ai/dsh-permission-presets`
 * 在构造时把 config.presets 搬成实例字段），服务本身没有"运行时加一项"的公开入口。插件能做的
 * 只有两件事之一：改写 profile 的 `cordis.patch.yml`（要重载、且会踩到别人写的条目），
 * 或者直接改运行中的那张表。这里选后者：
 *
 * - 不落盘：重启后由插件重新合并，profile 文件一个字节不动；
 * - 只加/删自己登记过的 key（`installed` 里记着），别人的条目原样不动，`defaultPreset` 不碰；
 * - 表的字段是 TS 的 private，但运行时就是普通对象，`catalog()` / `optionOf()` 每次现读它，
 *   所以合并完立刻对 API 可见；客户端靠 `permission-presets/catalog-changed` 重读。
 *
 * 失败一律吞掉并 warn：拿不到服务只意味着权限项没进去，准入本身照常工作。
 */

/** 预设表里的一项；字段与 DSH 的 `PresetSpec` 对齐。 */
export interface DshPresetSpec {
  readonly sandbox: string
  readonly approval: string
  /** 下拉里显示的名字；缺省时 DSH 回落到 key。 */
  readonly name?: string
}

/** 只声明用到的两面：读服务、发通知。 */
export interface PresetHost {
  get(name: string): unknown
  emit?(...args: unknown[]): unknown
  logger(name: string): { warn(message: string, ...args: unknown[]): void }
  on(...args: any[]): () => void
  inject(deps: readonly string[], callback: (scope: PresetHost) => unknown): unknown
}

/** 只声明用到的 registry 一面。 */
export interface PresetSource {
  listConfigs(): readonly { readonly key: string; readonly name: string; readonly dshPreset?: DshPresetSpec }[]
}

/** DSH 服务实例上真正被读到的字段。 */
interface PresetServiceLike {
  presets?: Record<string, DshPresetSpec>
}

const LOG_NAME = 'tool-admission:presets'

/**
 * 把当前登记的配置合并进表里，并把不再登记的 key 撤掉。
 *
 * 幂等：同一批登记跑两遍，第二次不改任何值、也不发通知。
 * @returns 这次有没有真的改动表（决定要不要发 catalog 变更）。
 */
export function mergePresets(
  table: Record<string, DshPresetSpec>,
  registrations: ReadonlyMap<string, DshPresetSpec>,
  installed: Set<string>,
): boolean {
  let changed = false
  for (const key of [...installed]) {
    if (registrations.has(key)) continue
    if (key in table) {
      delete table[key]
      changed = true
    }
    installed.delete(key)
  }
  for (const [key, spec] of registrations) {
    const current = table[key]
    if (current === undefined || current.sandbox !== spec.sandbox || current.approval !== spec.approval
      || current.name !== spec.name) {
      table[key] = { ...spec }
      changed = true
    }
    installed.add(key)
  }
  return changed
}

/** 从 registry 里摊出「key → preset」；没有登记的配置不出现。 */
export function registrationsOf(source: PresetSource): Map<string, DshPresetSpec> {
  const out = new Map<string, DshPresetSpec>()
  for (const config of source.listConfigs()) {
    if (config.dshPreset === undefined) continue
    out.set(config.key, { sandbox: config.dshPreset.sandbox, approval: config.dshPreset.approval, name: config.name })
  }
  return out
}

/** 已登记的配置 key 集合；判定热路径每次现算，配置数量是十位级，不值得做缓存失效。 */
export function registeredKeysOf(source: PresetSource): ReadonlySet<string> {
  const out = new Set<string>()
  for (const config of source.listConfigs()) {
    if (config.dshPreset !== undefined) out.add(config.key)
  }
  return out
}

/** 一个正在使用某权限项的会话。 */
export interface PresetOccupant {
  readonly id: string
  /** 给人看的名字：会话标题，取不到时退化成短 id。 */
  readonly label: string
  /** 是否是子代理会话。 */
  readonly child: boolean
}

/**
 * 会话标题。
 *
 * `Session` 上没有 title 字段——标题是日志里的一条 `session/title` 事件。所以从后往前
 * 扫这条会话自己的事件，取最后一条；扫不到再看 header 上有没有现成的。
 */
function titleOf(session: Record<string, unknown>): string | undefined {
  const header = session.header as { title?: unknown } | undefined
  if (typeof header?.title === 'string' && header.title.trim() !== '') return header.title.trim()
  try {
    // 从日志末尾往前找最后一条 `session/title`：标题可能被自动改过多次，取最新的。
    const log = session as {
      seq?: unknown
      eventAt?(seq: number): { type?: string; data?: Record<string, unknown> } | undefined
    }
    if (typeof log.eventAt !== 'function' || typeof log.seq !== 'number') return undefined
    for (let index = log.seq - 1; index >= 0; index -= 1) {
      const event = log.eventAt(index)
      if (event?.type !== 'session/title') continue
      const data = event.data ?? {}
      for (const candidate of [data.title, data.text, data.name]) {
        if (typeof candidate === 'string' && candidate.trim() !== '') return candidate.trim()
      }
    }
  } catch {
    // 读不到日志就当没有标题，退化成短 id。
  }
  return undefined
}

/** 会话对象上可能挂标题的位置；取不到就退化成短 id。 */
function labelOf(agent: { session: Record<string, unknown> }): string {
  const session = agent.session as { id?: unknown; title?: unknown; header?: { title?: unknown } }
  const raw = typeof session.title === 'string' ? session.title : titleOf(agent.session)
  if (typeof raw === 'string' && raw.trim() !== '') return raw.trim()
  const id = typeof session.id === 'string' ? session.id : ''
  return id === '' ? '(未知会话)' : `${id.slice(0, 8)}…`
}

/** 子代理会话：`subagents.rootOf(agent)` 返回的不是它自己。取不到服务时按主会话算。 */
function isChildOf(host: PresetHost, agent: unknown): boolean {
  try {
    const subagents = host.get('subagents') as { rootOf?(caller: unknown): unknown } | undefined
    if (subagents?.rootOf === undefined) return false
    return subagents.rootOf(agent) !== agent
  } catch {
    return false
  }
}

/**
 * 正在使用某个权限项的会话。
 *
 * 只认**显式选中**（`current(session)` 正好等于这个 key）的在线会话；离线/归档会话
 * 读不到权限状态，只能由调用方按"删漏了下次启动再清"处理。
 */
export function occupantsOf(host: PresetHost, key: string): readonly PresetOccupant[] {
  try {
    const permission = host.get('permissionPresets') as { current?(session: unknown): string } | undefined
    const agents = host.get('agents') as {
      list?(): readonly { session: { id?: string } & Record<string, unknown> }[]
    } | undefined
    if (permission?.current === undefined || agents?.list === undefined) return []
    const out: PresetOccupant[] = []
    for (const agent of agents.list()) {
      try {
        if (permission.current(agent.session) !== key) continue
      } catch {
        // 单个会话读不到权限（投影没建好、会话刚开始）就当它没占用。
        continue
      }
      out.push({
        id: agent.session.id ?? '(未知会话)',
        label: labelOf(agent),
        child: isChildOf(host, agent),
      })
    }
    return out
  } catch (error) {
    host.logger(LOG_NAME).warn('failed to read preset occupancy', error)
    return []
  }
}

/**
 * 兜底：把还在指着这个 key 的会话降成只读。
 *
 * 正常路径走不到这里——根会话占用会被挡在删除之前，子代理又根本不带这个 key。
 * 留着是防"保不齐":只要还有会话指着它，删掉后它们会静默回落到内置项，限制直接消失；
 * 与其放宽，不如先把它按到只读。
 * @returns 被降级的会话数。
 */
export function demoteOccupants(host: PresetHost, key: string, target = 'read-only'): number {
  try {
    const permission = host.get('permissionPresets') as {
      current?(session: unknown): string
      set?(session: unknown, name: string): void
    } | undefined
    const agents = host.get('agents') as {
      list?(): readonly { session: Record<string, unknown> }[]
    } | undefined
    if (permission?.current === undefined || permission.set === undefined || agents?.list === undefined) return 0
    let changed = 0
    for (const agent of agents.list()) {
      try {
        if (permission.current(agent.session) !== key) continue
        permission.set(agent.session, target)
        changed += 1
      } catch {
        // 单个会话切不动就跳过；它最多维持原样，不会因此放宽。
      }
    }
    if (changed > 0) host.logger(LOG_NAME).warn(`demoted ${changed} session(s) from ${key} to ${target}`)
    return changed
  } catch (error) {
    host.logger(LOG_NAME).warn('failed to demote sessions off a removed preset', error)
    return 0
  }
}

/**
 * 「会话当前生效的权限项是哪条配置」——只看**显式选中**的那一项。
 *
 * `permissionPresets.current(session)` 的算法是：先看 `permission/preset` 记录还匹不匹配
 * 当前旋钮，匹配就返回它；否则回落到表里第一个旋钮匹配的项。后半段会撞车——注册的
 * 「工作区可写 + 询问」和内置的 `workspace-write` 旋钮一模一样，回落时会报内置项。
 * 所以这里只认它返回的名字正好等于某个已注册配置 key 的情况，其余一律不接管判定。
 *
 * 取不到 `session`（会话还没起 agent）、服务没挂、投影没好，都只是"不接管"。
 */
export function pinnedConfigOf(
  host: PresetHost,
  registered: () => ReadonlySet<string>,
): (sessionId: string | undefined) => string | undefined {
  return (sessionId) => {
    if (sessionId === undefined) return undefined
    try {
      const permission = host.get('permissionPresets') as { current?(session: unknown): string } | undefined
      const agents = host.get('agents') as { get?(id: string): { session: unknown } | undefined } | undefined
      if (permission?.current === undefined || agents?.get === undefined) return undefined
      const agent = agents.get(sessionId)
      if (agent === undefined) return undefined
      // 子代理不在这条路上：它们的准入由插件自己的「子代理规则」按名字绑定
      //（`subagent/rules.ts` 写进 session_state），跟父会话选了哪个 DSH 权限项无关。
      // 这里接管只会把规则覆盖掉，所以只对根会话说一句。
      if (rootAgentOf(host, agent) !== agent) return undefined
      const value = permission.current(agent.session)
      return registered().has(value) ? value : undefined
    } catch (error) {
      host.logger(LOG_NAME).warn('failed to resolve the session permission preset', error)
      return undefined
    }
  }
}

/** 子代理树的根；取不到 `subagents` 服务时就是它自己。 */
function rootAgentOf(host: PresetHost, agent: unknown): unknown {
  try {
    const subagents = host.get('subagents') as { rootOf?(caller: unknown): unknown } | undefined
    return subagents?.rootOf?.(agent) ?? agent
  } catch {
    return agent
  }
}

/**
 * 装上合并层：等 `permissionPresets` 到货后合并一次，之后每次 `tool-admission/changed` 再合一次。
 *
 * 用 `inject` 而不是 `get` 直接取：插件激活时权限服务未必已经挂上（装配顺序不保证），
 * 一次性 `get` 会静默跳过，表现为"登记了但下拉里没有"。
 */
export function installDshPresets(host: PresetHost, source: PresetSource): void {
  const installed = new Set<string>()
  host.inject(['permissionPresets'], (scope) => {
    const service = scope.get('permissionPresets') as PresetServiceLike | undefined
    const table = service?.presets
    if (table === undefined || table === null) {
      scope.logger(LOG_NAME).warn('permissionPresets has no preset table; registered presets are not injected')
      return
    }
    const sync = (): void => {
      try {
        if (mergePresets(table, registrationsOf(source), installed)) {
          // 服务内部也是用同名事件通知客户端的；发不出去只影响下拉的即时刷新。
          try {
            (scope as unknown as { emit?: (...args: unknown[]) => unknown }).emit?.('permission-presets/catalog-changed')
          } catch (error) {
            scope.logger(LOG_NAME).warn('failed to notify catalog change', error)
          }
        }
      } catch (error) {
        scope.logger(LOG_NAME).warn('failed to merge presets into the permission table', error)
      }
    }
    sync()
    scope.on('tool-admission/changed', sync)
  })
}
