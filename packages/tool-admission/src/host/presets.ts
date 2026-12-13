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
  /**
   * 权限弹层与触发器上显示的那段说明。
   *
   * 这里放配置自己的拒绝话术：issue #5 要的就是「作为内置权限切换时，提供当前的拒绝话术」。
   * DSH 把它透到 `/permission` 弹层的 detail 与触发器的 title 上，所以用户在下拉里就能
   * 看到"用了这一项会被怎么拦"，而不是等被拦了才知道。
   */
  readonly description?: string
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
  listConfigs(): readonly {
    readonly key: string
    readonly name: string
    readonly prompt?: string
    readonly dshPreset?: { readonly sandbox: string; readonly approval: string }
  }[]
}

/** DSH 服务实例上真正被读到的字段。 */
interface PresetServiceLike {
  presets?: Record<string, DshPresetSpec>
}

const LOG_NAME = 'tool-admission'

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
      || current.name !== spec.name || current.description !== spec.description) {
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
    const description = config.prompt?.trim() ?? ''
    out.set(config.key, {
      sandbox: config.dshPreset.sandbox,
      approval: config.dshPreset.approval,
      name: config.name,
      // 没写话术就不给 description：DSH 会用空串渲染一段空白，不如让字段缺失。
      ...(description === '' ? {} : { description }),
    })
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
 * 占用检查的结果。
 *
 * `reliable === false` 表示"读不全"（缺服务、读会话权限抛错）。对"删掉就会放宽"的操作，
 * 读不到必须当成有占用，不能当成没占用——所以这个标志由调用方决定拒绝，而不是在这里折成空数组。
 */
export interface OccupantProbe {
  readonly list: readonly PresetOccupant[]
  readonly reliable: boolean
}

/**
 * 正在使用某个权限项的会话。
 *
 * 认的是 `current(session)` 正好等于这个 key（DSH 的"当前有效权限项"）。
 * 离线/归档会话不在 `agents` 里，读不到；出现这种情况时 `reliable` 仍为真，
 * 由调用方按"在线会话都清了就算清"处理。
 */
export function occupantsOf(host: PresetHost, key: string): OccupantProbe {
  try {
    const permission = host.get('permissionPresets') as { current?(session: unknown): string } | undefined
    const agents = host.get('agents') as {
      list?(): readonly { session: { id?: string } & Record<string, unknown> }[]
    } | undefined
    // 权限服务根本不在：没有任何会话能选中这一项（DSH 那边没有它），所以"没有占用"是**可靠**的。
    // 这种情况不能算读不全，否则没有组合权限服务的宿主上，改名/删除/撤销会被全部锁死。
    if (permission?.current === undefined) return { list: [], reliable: true }
    // 服务在、但读不到会话表：无法枚举，按读不全处理。
    if (agents?.list === undefined) return { list: [], reliable: false }
    const out: PresetOccupant[] = []
    let reliable = true
    for (const agent of agents.list()) {
      try {
        if (permission.current(agent.session) !== key) continue
      } catch {
        // 单个会话读不到权限（投影没建好、会话刚开始）：不知道它有没有占用，按读不全算。
        reliable = false
        continue
      }
      out.push({
        id: agent.session.id ?? '(未知会话)',
        label: labelOf(agent),
        child: isChildOf(host, agent),
      })
    }
    return { list: out, reliable }
  } catch (error) {
    host.logger(LOG_NAME).warn('failed to read preset occupancy', error)
    return { list: [], reliable: false }
  }
}

/**
 * 兜底：把还在指着这个 key 的会话降成只读。
 *
 * 正常路径走不到这里——有占用会被挡在删除之前。留着是防"保不齐"：只要还有会话指着它，
 * 删掉后它们会静默回落到内置项，限制直接消失；与其放宽，不如先把它按到只读。
 *
 * 目标不是一个写死的名字：`read-only` 是**沙箱模式**，不是预设 key（预设 key 由部署的配置
 * 表决定，中文标签更是只存在于客户端）。所以这里从表里找一个"沙箱为只读"的项来切；
 * 一个都没有就返回 -1，由调用方拒绝删除，而不是假装降级成功。
 * @returns ≥0 是降级成功的会话数；`-1` 表示找不到可用的只读项。
 */
export function demoteOccupants(host: PresetHost, key: string): number {
  try {
    const service = host.get('permissionPresets') as {
      current?(session: unknown): string
      set?(session: unknown, name: string): void
      presets?: Record<string, { sandbox?: string }>
    } | undefined
    const agents = host.get('agents') as {
      list?(): readonly { session: Record<string, unknown> }[]
    } | undefined
    if (service?.current === undefined || service.set === undefined || agents?.list === undefined) return -1
    const target = Object.keys(service.presets ?? {})
      // 不能选自己：撤销的那一项本身可能就是"沙箱为只读"的。
      .filter(name => name !== key && service.presets?.[name]?.sandbox === 'read-only')
      .sort()[0]
    if (target === undefined) return -1
    let changed = 0
    for (const agent of agents.list()) {
      try {
        if (service.current(agent.session) !== key) continue
        service.set(agent.session, target)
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
 * 注入层当前能不能用。
 *
 * `ready: false` 时插件不能声称"已注册"：DSH 的权限表里没有这一项，而切换器又已经把它过滤掉，
 * 用户会在两个界面里都找不到它。所以这个状态要透到快照里，让面板决定是继续隐藏还是留着。
 */
export interface PresetReadiness {
  ready: boolean
  /** 不可用的原因；只用于日志与面板提示。 */
  reason?: string
}

/**
 * 装上合并层：等 `permissionPresets` 到货后合并一次，之后每次 `tool-admission/changed` 再合一次。
 *
 * 用 `inject` 而不是 `get` 直接取：插件激活时权限服务未必已经挂上（装配顺序不保证），
 * 一次性 `get` 会静默跳过，表现为"登记了但下拉里没有"。
 * @param readiness - 可选：把"能不能注入"回报出去，供快照与面板使用。
 */
export function installDshPresets(
  host: PresetHost,
  source: PresetSource,
  readiness?: PresetReadiness,
): void {
  const installed = new Set<string>()
  const mark = (ready: boolean, reason?: string): void => {
    if (readiness === undefined) return
    readiness.ready = ready
    if (reason === undefined) delete readiness.reason
    else readiness.reason = reason
  }
  host.inject(['permissionPresets'], (scope) => {
    const service = scope.get('permissionPresets') as PresetServiceLike | undefined
    const table = service?.presets
    if (table === undefined || table === null) {
      mark(false, 'permissionPresets 没有权限表')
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
        mark(true)
      } catch (error) {
        mark(false, '合并权限表失败')
        scope.logger(LOG_NAME).warn('failed to merge presets into the permission table', error)
      }
    }
    sync()
    scope.on('tool-admission/changed', sync)
  })
}
