/**
 * MCP 组：把「真实来源于 MCP 的工具」做成一条**外部组 + 一条默认预设配置**，
 * 并让组始终存在、默认预设始终生效。外部配置未锁时可改；用户改动落在脏层，
 * 重投只写基线，一行都不碰用户改过的东西。
 *
 * 四条硬约束：
 *
 * 0. **成员从根层全局视图取，不从会话的 agent 取。**
 *    `mcp-manager` 是根层行（`dsh-web-app/cordis.patch.yml:149-155` 在根 `- insert:` 下；
 *    `presets/*.yml` 里没有任何 mcp 行），它把每个 server 的 `mcp-client` 挂在自己的 ctx 下
 *    （`dsh-mcp-manager/src/index.ts:500`：`this.ownerContext.plugin(McpClient, …)`），
 *    而 mcp-client 注册工具用的是它自己的 ctx（`dsh-mcp-client/src/tools.ts:177`）。
 *    那条 ctx 没有 scope 标签（`dsh-scope/src/index.ts:154-156`），于是 `tools.register`
 *    落进 global 层（`dsh-scope/src/store.ts:231-238`），`definitions()` 省略 scope 就是
 *    全局视图（`dsh-tools/src/index.ts:199-227, 305-307`）。
 *    **所以没有 agent 也拿得到，启动即可用**；反过来，等第一个 agent 既可能等不到，
 *    也会把"某个会话预设的视角"错当成"全部 MCP"。
 *    推论：预设里自己挂的 agent 级 mcp-client 不在这里；它们不在基线里，但面板按会话列得出来，
 *    用户点一下写的脏边照样生效（判定只认工具名，见 `registry.evaluate`）。
 *
 * 1. **默认预设必须是黑名单 + 空边。**
 *    没有显式边的工具按根的 `mode` 兜底（`shared/graph.ts:139-145`）：白名单 ⇒ **拒绝**。
 *    所以"白名单 + 把所有 MCP 工具写成 include 边"不是"默认预设"，而是"只允许 MCP 工具"——
 *    它会连 `pwsh`/`read`/`write` 一起禁掉。那条将来单独做，且不自动激活。
 *    黑名单 + 空边 = 全放行，才是真正的 no-op 默认；用户把某个 MCP 工具点成排除才有效果。
 *
 * 2. **模式只能在这里定一次，不能靠 provider。**
 *    `registerProvider` 的 payload 里没有 `mode`，新配置会被硬编码成 `whitelist`
 *    （`registry.ts:1110`）；而 `setMode` 对非用户配置写的是**脏层**（`:629-634`），
 *    一旦被「重置」就会掉回 whitelist —— 那正是约束 1 说的灾难。
 *    所以默认预作用 `registry.addConfig({ mode: 'blacklist' })` 建成**基线**行；
 *    之后 provider 重投走 `writeProviderDraft`，遇到已存在配置**保留原模式**
 *    （`registry.ts:1107`，只在 `:1075-1091` 用脏层投影试算）。
 *
 * 3. **provider 只写基线，用户的改动在脏层。**
 *    `registerProvider` 按名字合并基线、完整替换 edges（`registry.ts:1098-1148`），
 *    一行都不碰 `dirty_*`；生效时脏层再盖上去（`:985-1009`）。
 *    所以工具接入/断开触发的重投不会覆盖用户改过的边，工具消失再回来也仍按用户的改法走。
 *
 * 重投时机：装配时一次 + `tools/change`（注册与注销都触发，`dsh-tools/src/events.ts:50-56`）。
 * 靠**工具名集合**去重 + 去抖，所以一次连接里连续注册 N 个工具只落最后一轮；
 * 集合没变（例如用户开个会话、预设挂一堆非 MCP 工具）一次写都不产生。
 *
 * 自动激活：`setActive({ group, config })` 每次装配都设一次，值没变时
 * `setActiveNow` 直接返回不落库（`registry.ts:399-402`）。代价是"用户故意清掉组默认后，
 * 下次启动会被装回去"——接受，因为不自动激活的话，这个组只是个可见可编辑的壳。
 */

import type { Registry } from './registry.js'

/** 组 id。没有 `/`、`\`、U+001F，不是保留名 `user`（`registry/keys.ts:47-53`）。 */
export const MCP_GROUP = 'mcp'

/** 组显示名：左栏取"当前语言 → en → id"（`LeftPane.tsx:334-337`）。 */
export const MCP_GROUP_DISPLAY: Readonly<Record<string, string>> = { zh: 'MCP 工具', en: 'MCP tools' }

/** 归属。`owner` 不参与判定，只作为 `config_view` 里的「归属」显示（`edit/tools.ts:562`）。 */
export const MCP_GROUP_OWNER = 'tool-admission'

/** 默认预设的配置名。名字里的 `/` 表示二级折叠，这里故意不带。 */
export const MCP_BASELINE_CONFIG = '默认'

/** 默认预设的模式。见文件头约束 1：**不能**改成 `whitelist`。 */
export const MCP_BASELINE_MODE = 'blacklist' as const

/** `tools/change` 的去抖窗口：一次 MCP 连接的工具注册是同一批事件。 */
export const MCP_DEBOUNCE_MS = 50

/** 工具目录里本模块真正用到的字段；`ToolDefinition` 结构兼容它。 */
export interface McpToolListing {
  readonly name: string
  readonly description?: string
}

/**
 * 装配真正用到的宿主面。只声明用到的成员（与 `intercept.ts` / `edit/tools.ts` 同一风格），
 * 不把整个 `AssemblyHost` 交叉进来。
 */
export interface McpGroupHost {
  readonly tools: {
    /** `ToolsService.definitions()`；**省略 scope** 才是全局视图。 */
    definitions(...args: any[]): readonly McpToolListing[]
  }
  /** 监听事件；返回的 disposer 随 fiber 卸载。 */
  on(...args: any[]): () => void
  /** 注册一个随宿主卸载时逆序执行的清理器。 */
  effect(execute: () => void | (() => void | Promise<void>), label?: string): unknown
  /** 宿主日志；只用 `warn`。 */
  logger(name: string): { warn(message: string, ...args: unknown[]): void }
}

/** `installMcpGroup` 的可注入点；只为单测留，别往外扩。 */
export interface McpGroupDeps {
  /** 读工具目录；缺省是 `host.tools.definitions()`（无参 = 全局视图）。 */
  readonly readDefinitions?: () => readonly McpToolListing[]
  /** 去抖窗口；单测注入小值。 */
  readonly debounceMs?: number
}

/**
 * 已经确认过组的注册表。
 *
 * 组是**落库**的，所以重开进程后 `listGroups()` 里已经有了——那才是常态快路径。
 * 这个集合只是"本进程内已经办过一次"的标记：HMR 重入时直接跳过，不把
 * `registerGroup` 的「组 id 已存在」当成失败（`registry.ts:337-339`）。
 */
const ensuredGroups = new WeakSet<Registry>()

/**
 * MCP 来源解析（目录接口 v0.1-0）：`mcp__<server>__<tool>`，取第一个 `mcp__` 之后、
 * 下一个 `__` 之前那段。前缀不合、中间那段为空一律当"没有来源"——不报错、不归组。
 *
 * 唯一实现。`host/plugin.ts` 的 `listToolsOf` 与 `index.ts` 的门面都从这里转出，
 * 不要再复制第二份。
 * @param name - 工具名。
 * @returns 服务器名，或 `undefined`（不是 MCP 工具）。
 */
export function mcpServerOf(name: string): string | undefined {
  const PREFIX = 'mcp__'
  if (!name.startsWith(PREFIX)) return undefined
  const rest = name.slice(PREFIX.length)
  const end = rest.indexOf('__')
  if (end <= 0) return undefined
  return rest.slice(0, end)
}

/**
 * 当前**根层全局视图**里的 MCP 工具名，去重并按字节序排序。
 *
 * 读不到目录（`definitions()` 抛错、服务缺失）就返回空集合：调用方据此"这次不重投"，
 * 绝不因为读不到把基线清空。名字排序不用 `localeCompare`，避免不同机器给出不同顺序。
 * @param host - 宿主面；只用到 `tools.definitions`。
 * @param deps - 可注入的目录读取（单测用）。
 * @returns 工具名数组；没有 MCP 工具时是空数组。
 */
export function mcpToolNames(
  host: McpGroupHost,
  deps: McpGroupDeps = {},
): string[] {
  let definitions: readonly McpToolListing[]
  try {
    definitions = (deps.readDefinitions ?? (() => host.tools.definitions()))()
  } catch {
    return []
  }
  const names = new Set<string>()
  for (const definition of definitions) {
    const name = definition?.name
    if (typeof name !== 'string' || name === '') continue
    if (mcpServerOf(name) === undefined) continue
    names.add(name)
  }
  return [...names].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))
}

/**
 * 装 MCP 组：建组 → 建默认预设（基线）→ 首次重投 → 自动激活 → 订阅 `tools/change`。
 *
 * 失败语义：**什么都不抛**。组建不起来只 warn，准入本身照挂（工具全开）；
 * 重投失败只 warn，下一次 `tools/change` 会再试。
 *
 * @param host - 宿主面（`AssemblyHost` 结构兼容）。
 * @param registry - 已经 open 过的注册表。
 * @param deps - 可注入点（单测用）。
 */
export async function installMcpGroup(
  host: McpGroupHost,
  registry: Registry,
  deps: McpGroupDeps = {},
): Promise<void> {
  const debounceMs = deps.debounceMs ?? MCP_DEBOUNCE_MS
  let timer: ReturnType<typeof setTimeout> | undefined
  let disposed = false
  let running = false
  let again = false
  /** 上次**真正提交**过的工具名集合；用它去重，避免一次连接写出 N 轮。 */
  let lastSignature: string | undefined

  const clearTimer = (): void => {
    if (timer === undefined) return
    clearTimeout(timer)
    timer = undefined
  }

  /**
   * 按当前工具表重投一次。
   *
   * `provide()` 是在写队列里**执行时**才被调用（`registry.ts:833`），所以这里现读工具表，
   * 永远拿到最新集合；集合与上次提交的相同就整轮跳过。
   */
  const submit = async (): Promise<void> => {
    if (disposed) return
    if (running) {
      again = true
      return
    }
    running = true
    try {
      do {
        again = false
        const names = mcpToolNames(host, deps)
        const signature = names.join('\n')
        if (signature === lastSignature) continue
        await registry.registerProvider({
          name: MCP_GROUP,
          // 空 edges = 什么都不声称；模式在配置行建好时已经定了（见文件头约束 2）。
          provide: () => ({ group: MCP_GROUP, configs: [{ name: MCP_BASELINE_CONFIG }] }),
        })
        lastSignature = signature
      } while (again && !disposed)
    } catch (error) {
      warn(host, 'the MCP group baseline could not be refreshed', error)
    } finally {
      running = false
    }
  }

  const schedule = (): void => {
    if (disposed) return
    clearTimer()
    timer = setTimeout(() => {
      timer = undefined
      void submit()
    }, debounceMs)
    if (typeof timer === 'object' && timer !== null && 'unref' in timer) {
      ;(timer as { unref(): void }).unref()
    }
  }

  // 先挂清理器，再挂监听，最后才首次提交：装配期间到货的 MCP 工具不会漏，
  // 卸载时顺序是"先停订阅，再清定时器"。
  try {
    host.effect(() => () => {
      disposed = true
      clearTimer()
    }, 'tool-admission: mcp group')
  } catch (error) {
    warn(host, 'the MCP group cleanup could not be registered', error)
  }

  try {
    host.on('tools/change', schedule)
  } catch (error) {
    // 挂不上订阅只是不跟随工具表；首次提交仍然要做。
    warn(host, 'cannot watch tools/change for the MCP group', error)
  }

  try {
    await ensureGroup(registry)
    await ensureBaseline(host, registry)
  } catch (error) {
    warn(host, 'the MCP group could not be registered', error)
    return
  }

  await submit()

  try {
    // 值没变时是纯 no-op（`setActiveNow` 提前返回），所以每次装配都设不会产生写。
    await registry.setActive({ group: MCP_GROUP, config: MCP_BASELINE_CONFIG })
  } catch (error) {
    warn(host, 'the MCP default preset could not be activated', error)
  }
}

/**
 * 幂等建组：本进程里办过就跳过，库里有行也跳过，都没有才真的注册。
 * 注册失败照常抛，由调用方收住（`registerGroup` 的「组 id 已存在」不该走到这里）。
 * @param registry - 注册表。
 */
async function ensureGroup(registry: Registry): Promise<void> {
  if (ensuredGroups.has(registry)) return
  // 组是落库的，重开进程后这里就命中；命中不代表"上次的显示名还对"，但
  // `registerGroup` 没有更新入口，改名需要迁移——所以 id/display/owner 必须一次定死。
  if (registry.listGroups().some((group) => group.id === MCP_GROUP)) {
    ensuredGroups.add(registry)
    return
  }
  await registry.registerGroup({
    id: MCP_GROUP,
    display: { ...MCP_GROUP_DISPLAY },
    owner: MCP_GROUP_OWNER,
  })
  ensuredGroups.add(registry)
}

/**
 * 幂等建默认预设的**基线**行：黑名单 + 空边。
 *
 * 同名已存在时 `addConfig` 保留原样并返回 `created: false`（`registry.ts:1029-1030`），
 * 所以重复装配不会覆盖任何东西，也不会把用户的脏层弄丢。
 * @param host - 宿主面；只用日志。
 * @param registry - 注册表。
 */
async function ensureBaseline(host: McpGroupHost, registry: Registry): Promise<void> {
  try {
    await registry.addConfig({
      group: MCP_GROUP,
      name: MCP_BASELINE_CONFIG,
      mode: MCP_BASELINE_MODE,
    })
  } catch (error) {
    // 建不出配置时不该把组也判死：组还在，用户看得到，下次装配再试。
    warn(host, 'the MCP default preset could not be created', error)
  }
}

/** 记日志本身失败也不能改变控制流。 */
function warn(host: McpGroupHost, message: string, error?: unknown): void {
  try {
    host.logger('tool-admission').warn(`tool-admission: ${message}`, error)
  } catch {
    // 吞掉：失败的失败方向同样是不干涉。
  }
}
