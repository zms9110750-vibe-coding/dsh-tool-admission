/**
 * 纯视图计算：层级、可达、卡的分列、工具分组与"这条边从哪来"。
 *
 * 全部是纯函数，没有 React、没有 store，方便单测。层级规则照原型：
 * **全局静态**、叶子为 0、`level = 1 + max(引用的配置的层)`；与 `shared/graph.ts`
 * 的 `levels(rootKey)`（从根 BFS、根为 0）语义相反，两处不能互相替代。
 */

import type {
  ConfigView, EdgeState, GroupView, Mode, Snapshot, SubagentRuleView, ToolInfo,
} from './protocol.js'

/** 用户组的固定 id（Host 的 `addConfig` 只认它）。 */
export const USER_GROUP = 'user'

/** 一列：同一层上的卡，已按名字排序。 */
export interface Lane {
  readonly level: number
  readonly cards: readonly ConfigView[]
}

/** 层的全量表：键为「组/配置」。 */
export type LevelMap = ReadonlyMap<string, number>

/** 工具分组：MCP 按服务器，其余合成一组。 */
export interface ToolGroup {
  readonly kind: 'mcp' | 'other'
  readonly key: string
  /** 分组标题；非 MCP 组为空串，由界面兜底成"其他"。 */
  readonly label: string
  readonly tools: readonly ToolInfo[]
}

/** 一条边在界面上的来源。 */
export interface ResolvedEdge {
  readonly state: EdgeState
  readonly origin: 'self' | 'inherited' | 'mode'
  /** 同层包含与排除打架：坏图，界面按"无结论"画。 */
  readonly conflict: boolean
}

/** 「组/配置」的组名；找不到目标时按第一个斜杠切。 */
export function groupOfKey(key: string): string {
  const slash = key.indexOf('/')
  return slash < 0 ? '' : key.slice(0, slash)
}

/** 配置名去掉次级组前缀后的短名。 */
export function shortName(name: string): string {
  const slash = name.indexOf('/')
  return slash < 0 ? name : name.slice(slash + 1)
}

/** 次级组名；名字没有斜杠时为 undefined。 */
export function subGroupOf(name: string): string | undefined {
  const slash = name.indexOf('/')
  return slash < 0 ? undefined : name.slice(0, slash)
}

/** 组的显示名：当前语言 → 英文 → id。 */
export function groupDisplay(group: GroupView, locale: string): string {
  return group.display[locale] ?? group.display.en ?? group.id
}

/** 当前编辑配置所属的组是不是用户组。 */
export function isUserGroup(groupId: string): boolean {
  return groupId === USER_GROUP
}

/**
 * 全局静态层级：叶子 0，其余 `1 + max(引用的层)`；成环时按原型把回边当 0。
 * @param configs - 全量配置（跨组参与，不受筛选影响）。
 */
export function globalLevels(configs: readonly ConfigView[]): LevelMap {
  const byKey = new Map(configs.map(config => [config.key, config]))
  const levels = new Map<string, number>()
  const visiting = new Set<string>()

  const levelOf = (key: string): number => {
    const known = levels.get(key)
    if (known !== undefined) return known
    // 成环时这条回边不能继续往下走：原型口径记 0，环上成员落在最小层。
    if (visiting.has(key)) return 0
    visiting.add(key)
    let deepest = -1
    for (const ref of byKey.get(key)?.refs ?? []) {
      if (!byKey.has(ref)) continue
      const level = levelOf(ref)
      if (level > deepest) deepest = level
    }
    visiting.delete(key)
    const level = deepest + 1
    levels.set(key, level)
    return level
  }

  for (const config of configs) levelOf(config.key)
  return levels
}

/**
 * 从一条配置出发的 BFS 层号（根 0、多路径取最小）。
 * 右栏"引用带入"与中栏"能走到它的不出卡"都用它。
 */
export function levelsFrom(rootKey: string, byKey: ReadonlyMap<string, ConfigView>): Map<string, number> {
  const levels = new Map<string, number>([[rootKey, 0]])
  const queue: string[] = [rootKey]
  for (let head = 0; head < queue.length; head += 1) {
    const key = queue[head]
    const level = levels.get(key)
    if (level === undefined) continue
    for (const ref of byKey.get(key)?.refs ?? []) {
      if (!byKey.has(ref)) continue
      const known = levels.get(ref)
      if (known !== undefined && known <= level + 1) continue
      levels.set(ref, level + 1)
      queue.push(ref)
    }
  }
  return levels
}

/** `start` 沿引用能否走到 `target`（含直接引用）。 */
export function reaches(startKey: string, targetKey: string, byKey: ReadonlyMap<string, ConfigView>): boolean {
  const seen = new Set<string>([startKey])
  const queue = [startKey]
  for (let head = 0; head < queue.length; head += 1) {
    for (const ref of byKey.get(queue[head])?.refs ?? []) {
      if (ref === targetKey) return true
      if (seen.has(ref) || !byKey.has(ref)) continue
      seen.add(ref)
      queue.push(ref)
    }
  }
  return false
}

/** 名称比较：短名优先，再退回全名。 */
export function byName(a: ConfigView, b: ConfigView): number {
  return shortName(a.name).localeCompare(shortName(b.name)) || a.display.localeCompare(b.display)
}

/**
 * 画布上的卡：只取当前组、次级组筛选通过、且不是"当前配置/能走到当前配置"的那些。
 * @param snapshot - 当前快照。
 * @param selected - 当前编辑配置。
 * @param groupId - 组 tab 选中的组。
 * @param subGroups - 次级组 tab 勾选值。
 */
export function canvasCards(
  snapshot: Snapshot,
  selected: ConfigView,
  groupId: string,
  subGroups: ReadonlySet<string>,
): ConfigView[] {
  const byKey = new Map(snapshot.configs.map(config => [config.key, config]))
  const cards: ConfigView[] = []
  for (const config of snapshot.configs) {
    if (config.group !== groupId) continue
    if (config.key === selected.key) continue
    // 能沿引用走到当前配置的卡不画：它们会让当前配置落进环里。
    // 若当前配置也能走到它（已成环），画成红卡由 broken 决定。
    if (reaches(config.key, selected.key, byKey) && !reaches(selected.key, config.key, byKey)) continue
    const sub = subGroupOf(config.name)
    if (sub !== undefined && !subGroups.has(sub)) continue
    cards.push(config)
  }
  cards.sort(byName)
  return cards
}

/** 把卡按全局层级分列；只保留有卡的层，层号升序。 */
export function lanesOf(cards: readonly ConfigView[], levels: LevelMap): Lane[] {
  const byLevel = new Map<number, ConfigView[]>()
  for (const card of cards) {
    const level = levels.get(card.key) ?? 0
    const list = byLevel.get(level)
    if (list === undefined) byLevel.set(level, [card])
    else list.push(card)
  }
  return [...byLevel.entries()]
    .sort((a, b) => a[0] - b[0])
    .map(([level, list]) => ({ level, cards: [...list].sort(byName) }))
}

/** 当前组里所有次级组名，升序。 */
export function subGroupsOf(configs: readonly ConfigView[], groupId: string): string[] {
  const found = new Set<string>()
  for (const config of configs) {
    if (config.group !== groupId) continue
    const sub = subGroupOf(config.name)
    if (sub !== undefined) found.add(sub)
  }
  return [...found].sort((a, b) => a.localeCompare(b))
}

/** 当前编辑配置直接引用了某个组里的几条配置。 */
export function refsIntoGroup(
  selected: ConfigView,
  groupId: string,
  byKey: ReadonlyMap<string, ConfigView>,
): number {
  let count = 0
  for (const ref of selected.refs) {
    const target = byKey.get(ref)
    if (target !== undefined && target.group === groupId) count += 1
  }
  return count
}

/**
 * 工具分组：MCP 按服务器名，其余合成"其他"一组；组内按工具名排序。
 *
 * 不做"按来源分组"：工具注册项没有 owner / 插件身份，线协议里也没有这个字段。
 * @param tools - 当前会话可见的工具。
 */
export function toolGroupsOf(tools: readonly ToolInfo[]): ToolGroup[] {
  const groups = new Map<string, ToolGroup & { tools: ToolInfo[] }>()
  for (const tool of tools) {
    const server = tool.mcpServer
    const isMcp = server !== undefined && server !== ''
    const key = isMcp ? `mcp:${server}` : 'other'
    const label = isMcp ? `MCP · ${server}` : ''
    let group = groups.get(key)
    if (group === undefined) {
      group = { kind: isMcp ? 'mcp' : 'other', key, label, tools: [] }
      groups.set(key, group)
    }
    group.tools.push(tool)
  }
  const result: ToolGroup[] = []
  for (const group of groups.values()) {
    group.tools.sort((a, b) => a.name.localeCompare(b.name))
    result.push(group)
  }
  // "其他"在前，MCP 组按服务器名排在后面：与删除来源分组前的顺序保持一致。
  result.sort((a, b) => {
    if (a.kind !== b.kind) return a.kind === 'mcp' ? 1 : -1
    return a.label.localeCompare(b.label)
  })
  return result
}

/**
 * 一个工具在这条配置上"从哪来"：
 * 自己写过的边 → `self`；靠引用带进来的最近一层 → `inherited`；都没有 → 按模式兜底。
 * @param selected - 当前编辑配置（服务端已按锁解析过）。
 * @param tool - 工具名。
 * @param byKey - 全量配置索引。
 * @param levels - 从当前配置出发的层号，已算好时传入避免重复 BFS。
 */
export function resolveEdge(
  selected: ConfigView,
  tool: string,
  byKey: ReadonlyMap<string, ConfigView>,
  levels: ReadonlyMap<string, number>,
): ResolvedEdge {
  const direct = selected.edges.find(edge => edge.tool === tool)
  if (direct !== undefined) return { state: direct.state, origin: 'self', conflict: false }

  let nearest = Number.POSITIVE_INFINITY
  let include = false
  let exclude = false
  for (const [key, level] of levels) {
    if (key === selected.key) continue
    const edge = byKey.get(key)?.edges.find(item => item.tool === tool)
    if (edge === undefined) continue
    if (level < nearest) {
      nearest = level
      include = false
      exclude = false
    }
    if (level !== nearest) continue
    if (edge.state === 'include') include = true
    else exclude = true
  }

  if (nearest === Number.POSITIVE_INFINITY) return { state: 'unset', origin: 'mode', conflict: false }
  if (include && exclude) return { state: 'unset', origin: 'inherited', conflict: true }
  return { state: include ? 'include' : 'exclude', origin: 'inherited', conflict: false }
}

/** 模式兜底下的结果：白名单默认排除，黑名单默认包含。 */
export function modeVerdict(mode: Mode): Exclude<EdgeState, 'unset'> {
  return mode === 'blacklist' ? 'include' : 'exclude'
}

/**
 * 三态循环：包含 → 排除 → 无关 → 包含。
 *
 * 注意「无关」在服务端是"没改过"（撤掉覆盖、回基线），不是一块墓碑：
 * 所以对**基线本来就有边**的那一行，第三次点击会落回基线值，看起来在两态之间跳。
 * 这是产品裁决接受的行为，不是这里的 bug；面板这轮不改。
 */
export function nextEdge(state: EdgeState): EdgeState {
  return state === 'unset' ? 'include' : state === 'include' ? 'exclude' : 'unset'
}

/**
 * 界面策略里的切换器开关要不要开。
 *
 * 只有 Host 显式下发 `showSwitcher === false` 才关；字段缺失（老 Host）、
 * `ui` 缺失、探测失败（null），一律按默认 `true` —— 开关的存在不能改变现有
 * 部署的行为，也不能因为一次请求失败把功能藏掉。
 * @param ui - 快照/探测里的 `ui`，未知时传 null。
 */
export function switcherEnabled(ui: Snapshot['ui'] | null | undefined): boolean {
  return ui?.showSwitcher !== false
}

/**
 * 输入区切换器要不要显示（组件内的第二道闸）。
 *
 * 注册阶段已经按 `switcherEnabled` 做过决定；这里保留同样的判断，用于
 * 兜底路径（探测失败仍注册）以及将来快照晚到时的一致性。
 * @param snapshot - 当前快照，未加载时传 null。
 */
export function switcherVisible(snapshot: Snapshot | null): boolean {
  return switcherEnabled(snapshot?.ui)
}

// ── 子代理规则 ──────────────────────────────────────────────────────────

/** DSH 的子代理名字规则（与 Host 的 `assertSubagentRuleName` 逐字一致）。 */
const RULE_NAME_RE = /^[a-z][a-z0-9-]{0,31}$/u

/** 根 agent 的固定名字：子代理不能占用。 */
export const ROOT_AGENT_NAME = 'lead'

/**
 * 名字问题码；`null` = 合法。
 *
 * 只给码不拼自然语言：文案表在 locales，纯函数里写死中文就没法翻译。
 * 判定顺序与 Host 一致（先空、再形状、最后保留名），所以同一个名字两边结论相同。
 */
export type RuleNameProblem = 'empty' | 'pattern' | 'reserved'

/**
 * 名字校验，与 Host 同规则：小写字母开头、1-32 位「小写字母 / 数字 / 连字符」，且不是 `lead`。
 *
 * Host 的 zod 只挡 1-32 字符，真正的形状与保留名在 handler 里判；面板要即时提示，
 * 所以这里提前做一遍，**不是**替代 Host 的校验。
 * @param raw - 用户输入（未 trim，判定按原值）。
 */
export function ruleNameProblem(raw: string): RuleNameProblem | null {
  if (raw === '') return 'empty'
  if (!RULE_NAME_RE.test(raw)) return 'pattern'
  if (raw === ROOT_AGENT_NAME) return 'reserved'
  return null
}

/**
 * 在线数归一：负数、NaN、小数都不该漏到界面上；上限取整。
 * @param value - `SubagentRuleView.online`，可能来自老版本或坏数据。
 */
export function onlineCount(value: number): number {
  if (!Number.isFinite(value) || value <= 0) return 0
  return Math.floor(value)
}

/** 规则表的一行：名字、指向的配置（`null` = 未激活）、在线数。 */
export interface RuleRow {
  readonly name: string
  readonly config: string | null
  readonly online: number
}

/**
 * 规则行：按名字升序。
 *
 * 用字节序而不是 `localeCompare`，与 Host `list()` 的 `byText` 一致——否则两边
 * 顺序不同，同一份数据在宿主日志和面板里会对不上。
 * @param rules - `rules` op 的返回，或写回包里的全量。
 */
export function ruleRowsOf(rules: readonly SubagentRuleView[]): RuleRow[] {
  return rules
    .map(rule => ({
      name: rule.name,
      config: rule.config === null || rule.config.trim() === '' ? null : rule.config,
      online: onlineCount(rule.online),
    }))
    .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
}

/**
 * 改完规则要不要提示「已切换」：只有在线的同名子代理才会被重绑。
 *
 * 新增取回包里的 `rule.online`（Host 先重绑再算视图），删除取删前那一行的计数。
 * @param online - 在线数，未知时传 undefined。
 * @returns 要展示的数字；0 表示不提示。
 */
export function switchedCount(online: number | undefined): number {
  return online === undefined ? 0 : onlineCount(online)
}

/** 配置下拉的一项；`key` 就是 `addRule.config` 的取值。 */
export interface RuleConfigOption {
  readonly key: string
  readonly group: string
  readonly name: string
}

/**
 * 「未激活」之外的配置选项：**整张快照**的配置，不按组过滤。
 *
 * Host 接受任意组里已存在的「组/配置」，面板若偷偷只列 `user` 组，用户就配不出
 * 外部组规则。按 key 字节序排，`user` 与外部组混排时顺序稳定。
 * @param configs - 快照里的全量配置。
 */
export function ruleConfigOptions(configs: readonly ConfigView[]): RuleConfigOption[] {
  return configs
    .map(config => ({ key: config.key, group: config.group, name: config.name }))
    .sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0))
}

/**
 * 规则指向的配置在界面上的显示名：`组显示名/配置名`。
 *
 * `config` 为 `null` 时返回 `null`（由组件换成「未激活」文案）；规则指向的配置
 * 已被删/改名时退回原始 key，让用户还能看到它指向哪儿，而不是显示成空白。
 * @param config - 规则里的 `config`。
 * @param configs - 快照里的全量配置。
 * @param groups - 快照里的组，用来取组显示名。
 * @param locale - 当前语言。
 */
export function ruleConfigLabel(
  config: string | null,
  configs: readonly ConfigView[],
  groups: readonly GroupView[],
  locale: string,
): string | null {
  if (config === null) return null
  const found = configs.find(item => item.key === config)
  if (found === undefined) return config
  const group = groups.find(item => item.id === found.group)
  return group === undefined ? `${found.group}/${found.name}` : `${groupDisplay(group, locale)}/${found.name}`
}
