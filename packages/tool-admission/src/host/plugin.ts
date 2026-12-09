/**
 * 主入口的装配：**挂 SQLite 后端** → 存储域 → 注册表 → 拦截 → 服务，一条线接完。
 *
 * 四条硬约束：
 *
 * 0. **SQLite 后端由本插件在运行时挂载，不再占一条 patch 行。** 独立行会出现在插件页的
 *    「包含的组件」里（子路径没有 locale/icon，显示名回落成模块 `name`），还带一个能单独
 *    关掉的开关——关掉它 `storage.backend.sqlite` 就不存在，`storage-domain` 永远等不到，
 *    整个准入静默不装配。内挂之后这两件事一起消失。
 *    挂载必须是**动态 import**：静态 import 会把 `node:sqlite` 拉进主入口，后端坏了就变成
 *    整个准入插件加载失败；动态 import + try/catch 才能做到"只丢后端，不连累准入"。
 * 1. `storageDomain` **不写进 `inject`**。`storage-domain` 行要等 `storage.backend.sqlite`，
 *    sqlite 一旦加载失败它就永不激活；写进 `inject` 会让整个准入插件跟着死掉。
 *    所以用 `ctx.inject(['storageDomain'], ...)`：服务到了才装配，不到就等于没装插件（fail-open）。
 *    代价是"不到"时没有任何东西可表态，只能靠 `watchStorageDomain` 延迟补一条 warn。
 * 2. `Registry.open` 的 `ready` 必须在挂拦截之前等到：`ready` 失败是存储写失败，
 *    不能让一个"还没初始化完"的注册表对外表态；失败了换内存再来一次，别升级成"工具全开"。
 * 3. 注册顺序就是卸载的逆序（cordis 的 disposer 逆序执行）：先摘闸、再撤服务、最后关库。
 *    加工顺序：MCP 组排在服务之后、路由之前，于是卸载时它先于服务被撤。
 * 4. **MCP 组读的是根层全局视图（`tools.definitions()`，无参），不是某个会话的 agent。**
 *    MCP 工具注册在 root 层，所以没有会话、没有 agent 也拿得到；等第一个 agent 既可能等不到，
 *    又会把某个预设的视角错当成"全部 MCP"。细节与"默认预设必须黑名单"那条见 `./mcp-group.js`。
 */

import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import type { DomainFacility } from '@deepseek-ai/dsh-storage-domain'
import { z } from 'zod'
import { installInterception } from './intercept.js'
import type { AdmissionChecker, AdmissionInput } from './intercept.js'
import type { MessagePart } from './messages.js'
import { Registry } from './registry.js'
import type {
  ActiveConfig,
  AdmissionDenial,
  CandidateView,
  ConfigView,
  DirtyState,
  DirtyStateParams,
  GroupView,
  ProviderRegistration,
  RegisterGroupParams,
  RegistrarGroupHandle,
  ResetConfigParams,
  SetActiveParams,
  SetEdgeParams,
  SetModeParams,
  SetPromptParams,
  SetRefParams,
  SetWorkingParams,
} from './registry.js'
import { MemoryPersistence, createRepository } from './storage/repository.js'
import { openToolAdmissionDomain } from './storage.js'
import type { ToolAdmissionHost, ToolAdmissionRepository } from './storage.js'
import { registerEditTools } from './edit/tools.js'
import { isEditingSession } from './edit/marks.js'
import { installToolAdmissionHttp } from './http.js'
import type { ToolInfo } from './api.js'
import { installMcpGroup, mcpServerOf } from './mcp-group.js'

/** 服务名。外部 mod 用 `ctx.inject(['toolAdmission'], ...)`，面板经 http-api 走同一份面。 */
export const SERVICE = 'toolAdmission'

/** 引擎兜底话术（话术 v0.1-1）：说事实、给出口，占位只认 `{tool}` / `{config}`。 */
export const DEFAULT_FALLBACK_MESSAGE = '本会话不能使用 {tool}，请先问用户。'

/**
 * 主入口的配置。
 *
 * - `fallbackMessage`：配置没写话术时引擎自带的那一段；
 * - `showSwitcher`：输入区那个「工具 ▾」可候选切换器要不要出现。有些部署整套配置都给外部
 *   mod 用、用户自己不开任何用户配置，切换器永远停在"未启用"，纯噪声。
 * - `databasePath`：SQLite 库文件路径。缺省时按宿主 home 规则算（见 `defaultDatabasePath`），
 *   与旧 patch 行的 `dshHomePath('tool-admission','admission.db')` 是同一个文件，老用户的库
 *   不会因为这次改造而"失联"。
 *
 * 内外两层默认都不能省：patch 里主入口那行没有 `config` 键时，cordis 会拿 `undefined` 去
 * `Config['~standard'].validate(...)`，只有内层 `.default` 的话会 `invalid_type` 校验失败、
 * 整个 entry 不激活（且它不在 `requiredStartupEntryIds` 里，只在 `activationDiagnostic` 留一条 warn）。
 */
export const Config = z
  .object({
    fallbackMessage: z.string().default(DEFAULT_FALLBACK_MESSAGE),
    showSwitcher: z.boolean().default(true),
    databasePath: z.string().optional(),
  })
  .default({ fallbackMessage: DEFAULT_FALLBACK_MESSAGE, showSwitcher: true })

export type PluginConfig = z.infer<typeof Config>

/** 一份完整的默认配置；测试与直接调用 `apply` 的消费方共用，免得逐处手写。 */
export const DEFAULT_CONFIG: PluginConfig = {
  fallbackMessage: DEFAULT_FALLBACK_MESSAGE,
  showSwitcher: true,
}

/**
 * 数据库文件相对宿主 home 的位置。与旧 patch 行的
 * `dshHomePath('tool-admission', 'admission.db')` 逐段一致。
 */
export const DATABASE_SEGMENTS = ['tool-admission', 'admission.db'] as const

/**
 * `storageDomain` 迟迟不出现时补一条 warn 的延迟。
 *
 * 装配是 fail-open 的：服务不到就什么都不装、工具全开放，而这条路径上原本**没有任何输出**。
 * 启动 10 秒后绝大多数宿主都已经挂完，此时还没到就是真的不会到了。
 */
export const MISSING_SERVICE_WARN_MS = 10_000

/** `@deepseek-ai/dsh-storage-sqlite` 的插件形状；只声明运行时真正用到的那几个成员。 */
export interface StorageBackendPlugin {
  apply(ctx: any, config: any): unknown
  readonly inject?: readonly string[] | Record<string, unknown>
  readonly name?: string
  readonly Config?: unknown
}

/**
 * 后端挂载的失败记录。
 *
 * 单独拎出来是因为后端挂在 `storage` 的子 fiber 上、而服务开在 `storageDomain` 的子 fiber 上：
 * 后端挂了 domain 就永远不激活，装配根本不跑，没有任何对象能承载"降级原因"。
 * 所以先记在这里，由 `watchStorageDomain` 那条 warn 带出去。
 */
export interface BackendMountState {
  /** 第一条失败原因；后面的失败不覆盖第一条（先坏的才是根因）。 */
  failure?: string
}

/** `apply` 的可注入点；只为单测留，别往外扩。 */
export interface ApplyDeps {
  /** 加载后端插件模块。缺省是动态 `import('@deepseek-ai/dsh-storage-sqlite')`。 */
  readonly loadBackend?: () => Promise<StorageBackendPlugin>
}

/**
 * 主入口声明的依赖只有 `tools`。
 * `storageDomain` 走 `ctx.inject`（见文件头），写进这里会变成硬依赖。
 */
export const inject = ['tools']

/**
 * 存储降级信息。
 *
 * - `active`：改动只在内存里，面板据此提示「改动不会保存」；
 * - `code`：稳定判断用，面板不该去 match 中文；
 * - `detail`：原始原因（中文句子或异常消息），只给人看。
 */
export interface DegradedState {
  readonly active: boolean
  readonly code?: 'storage-open-failed' | 'repository-init-failed'
  readonly detail?: string
}

/**
 * 暴露给外部 mod 与面板的协同接口（协同接口 v0.1-16 的公开面，
 * 加上面板编辑器要的四个写方法、`listConfigs`、以及存储降级标记）。
 *
 * 方法一律是箭头属性：调用方可以解构，也不会把 registry 的 `this` 带出去。
 */
export interface ToolAdmissionService {
  /** 存储降级状态；`active` 为真时本次进程内的改动不会落盘。 */
  readonly degraded: DegradedState

  // 只读（同步，读内存）
  listGroups(): readonly GroupView[]
  candidates(): readonly CandidateView[]
  listConfigs(group?: string): readonly ConfigView[]
  activeConfigs(session?: string): readonly ActiveConfig[]
  dirtyState(params: DirtyStateParams): DirtyState
  resolveScope(config: string): Set<string>
  evaluate(session: string | undefined, tool: string): readonly AdmissionDenial[]

  // 写（异步：先落库、再改内存）
  registerGroup(params: RegisterGroupParams): Promise<RegistrarGroupHandle>
  registerProvider(registration: ProviderRegistration): Promise<void>
  setActive(params: SetActiveParams): Promise<void>
  setWorking(params: SetWorkingParams): Promise<void>
  resetConfig(params: ResetConfigParams): Promise<void>
  setEdge(params: SetEdgeParams): Promise<void>
  setRef(params: SetRefParams): Promise<void>
  setMode(params: SetModeParams): Promise<void>
  setPrompt(params: SetPromptParams): Promise<void>
}

/** 装配的可选注入点；只为单测留 `openRepository`，别往外扩。 */
export interface AssembleDeps {
  readonly openRepository?: (host: ToolAdmissionHost) => Promise<ToolAdmissionRepository>
}

/**
 * 装配真正用到的宿主面。
 *
 * 不写 `Context`：主入口要同时被 cordis 的 Loader、`ctx.inject` 的子 fiber、
 * 以及拦截/配置工具两条线接住，把整个 `Context` 交叉进来会把不相干的类型分歧带进装配层
 * （`edit/tools.ts` 的 `EditToolContext.tools.register` 收的是本包自己的 `ToolDefinitionLike`，
 * 与 `Context.tools.register` 的 `ToolDefinition` 不是同一个类型，两边一收窄就互相不兼容）。
 * 这里只声明用到的成员，真 `Context` 结构兼容即可。
 *
 * `on` / `tools.guard` / `tools.register` 的签名刻意留松：三个下游模块各自声明了
 * 一小份形状（`MinimalCtx`、`EditToolContext`），收窄只会把它们的差异搬到这里，
 * 而运行时就是同一批方法。
 */
export interface AssemblyHost {
  /** 宿主提供的域设施；能进到装配里就说明它已经是 ACTIVE 的。 */
  readonly storageDomain: DomainFacility
  /** 注册一个随宿主卸载时逆序执行的清理器。 */
  effect(execute: () => void | (() => void | Promise<void>), label?: string): unknown
  /** 注册一个服务（cordis 的 `ctx.provide`，卸载自动撤销）。 */
  provide(name: string, value: unknown): () => void
  /** 监听事件。 */
  on(...args: any[]): () => void
  /** 依赖到货后再执行：`storageDomain` 与 SQLite 后端都靠它，而不是靠模块级 `inject`。 */
  inject(deps: readonly string[], callback: (scope: AssemblyHost) => unknown): unknown
  /**
   * 在当前 fiber 下挂一个子插件（`ctx.plugin`）。子 fiber 的生命周期是父 fiber 的一个
   * effect（cordis `fiber.ts:369`），所以随本插件一起上下；SQLite 后端走这条路。
   */
  plugin(plugin: unknown, config?: unknown): unknown
  /** 宿主日志；只用 `warn`。 */
  logger(name: string): { warn(message: string, ...args: unknown[]): void }
  /** 读一个服务（cordis 的 `ctx.get`）。装配层用它取 `agents`、`dshHomePath`、后端服务。 */
  get(name: string): unknown
  /** 发 `tool-admission/changed`。 */
  emit(event: 'tool-admission/changed', change: unknown): void
  readonly tools: {
    /** 兜底闸。 */
    guard(...args: any[]): () => void
    /** 两个配置工具的全局注册。 */
    register(definition: any): () => void
    /**
     * 全局工具视图（`@deepseek-ai/dsh-tools` 的 `ToolsService.definitions(scope?)`，
     * 省略 scope 即 global view）。`listTools` 钩子只用它。
     */
    definitions(...args: any[]): readonly ToolListing[]
  }
}

/** 工具目录里本层真正用到的字段；`ToolsService.definitions()` 的返回值结构兼容它。 */
export interface ToolListing {
  readonly name: string
  readonly description?: string
}

/** `ready` 失败后换内存时写进 `degraded.code` 的稳定标记。 */
const READY_FAILED = 'repository-init-failed'

/**
 * 编辑会话里豁免准入判定的两个配置工具。
 * 名字必须与 `edit/tools.ts` 注册的一致；写死是为了不让拦截层 import 工具定义。
 */
const EDIT_EXEMPT_TOOLS: ReadonlySet<string> = new Set(['config_view', 'config_edit'])

/**
 * 主入口。
 *
 * 同步返回、不等任何 I/O：SQLite 后端挂在 `ctx.inject(['storage'])` 上，真正的装配挂在
 * `ctx.inject(['storageDomain'])` 上。存储域可用就装，不可用就什么都不做（工具不受限、
 * 服务不出现，属于有意的 fail-open）。
 *
 * 两个 inject 各自独立：`storage` 挂后端、`storageDomain` 装配。顺序按依赖方向写——
 * 先有提供者，再有消费者；后端挂上了，等待中的 domain 才可能在同一轮判定里被翻成 active。
 */
export function apply(
  ctx: AssemblyHost,
  config: PluginConfig = DEFAULT_CONFIG,
  deps: ApplyDeps = {},
): void {
  const state: BackendMountState = {}
  mountStorageBackend(ctx, config, deps, state)

  let fiber: unknown
  try {
    fiber = ctx.inject(['storageDomain'], (scope) => assemble(scope, config))
  } catch (error) {
    // 连依赖都挂不上（fiber 已卸载之类）：不装就是不限制，记一笔就够。
    warn(ctx, 'cannot wait for storageDomain; tool admission stays inactive', error)
    state.failure ??= `cannot wait for storageDomain: ${describeError(error)}`
  }
  if (fiber !== undefined) {
    // 装配失败不能让 rejection 变成无人接收的异常；挂不上拦截本身就是 fail-open。
    void Promise.resolve(fiber as PromiseLike<unknown>).catch((error: unknown) => {
      warn(ctx, 'tool admission failed to assemble; tools are not restricted', error)
    })
  }

  // fail-open 的代价是"什么都没发生"，这里把它变成一条看得见的日志。
  watchStorageDomain(ctx, state)
}

/**
 * 把 SQLite 后端挂进本插件。
 *
 * 边界很清楚：**这一整段失败都只丢后端，不影响准入插件本身**。后端没挂上 → `storage-domain`
 * 继续等 `storage.backend.sqlite` → 我们的 `ctx.inject(['storageDomain'])` 不回调 → 准入不装配。
 * 这条链一样是静默的，所以失败原因要记进 `state.failure`，交给 `watchStorageDomain` 报出来。
 *
 * @param ctx - 宿主上下文。
 * @param config - 主入口配置（`databasePath` 直接透给后端）。
 * @param deps - 可注入的模块加载器（单测用）。
 * @param state - 失败记录，与看门狗共享。
 * @returns `ctx.inject` 的 fiber；宿主实现不同则可能是 `undefined`。
 */
export function mountStorageBackend(
  ctx: AssemblyHost,
  config: PluginConfig,
  deps: ApplyDeps = {},
  state: BackendMountState = {},
): unknown {
  try {
    const fiber = ctx.inject(['storage'], (scope) => startStorageBackend(scope, config, deps, state))
    // 后端 fiber 自己失败时 cordis 只写内部日志（`_reload` 的 logger.error），父插件拿不到；
    // 这里主动收一下 rejection，把失败变成一条带我们名字的 warn。
    void Promise.resolve(fiber as PromiseLike<unknown> | undefined).catch((error: unknown) => {
      state.failure ??= `the sqlite backend fiber failed: ${describeError(error)}`
      warn(ctx, 'the sqlite backend failed; tool admission stays inactive and every tool is allowed', error)
    })
    return fiber
  } catch (error) {
    state.failure ??= `cannot wait for storage: ${describeError(error)}`
    warn(ctx, 'cannot wait for storage; the sqlite backend is not mounted', error)
    return undefined
  }
}

/**
 * `storage` 到货后真正挂后端的那一步。
 *
 * 三道可能失败、都必须原地收住的关口：
 * 1. **重复挂载守卫**：`storage.backend.sqlite` 已经存在（老 profile 残留一行 `storage-sqlite`，
 *    或用户自己挂了别的 sqlite 后端）就直接让路。硬挂第二份会 `duplicate-backend` 抛错，
 *    那等于我们弄坏用户原有配置。
 * 2. **动态 import**：静态 import 会把 `node:sqlite` 拉进主入口，模块缺失/不可用会连累整个准入。
 * 3. **`ctx.plugin` 本身抛**（形状不认识、fiber 已卸载）：不能让异常穿出注入回调，
 *    否则父 fiber 直接 FAILED。
 */
async function startStorageBackend(
  scope: AssemblyHost,
  config: PluginConfig,
  deps: ApplyDeps,
  state: BackendMountState,
): Promise<void> {
  if (getQuietly(scope, 'storage.backend.sqlite') !== undefined) return

  let backend: StorageBackendPlugin
  try {
    backend = await (deps.loadBackend ?? loadSqliteBackend)()
  } catch (error) {
    state.failure ??= `the sqlite backend module could not be loaded: ${describeError(error)}`
    warn(scope, 'the sqlite backend module could not be loaded; tool admission stays inactive', error)
    return
  }

  // import 会让出事件循环，同一棵树里靠前的旧 `storage-sqlite` 行可能刚刚挂完。
  // 挂之前再确认一次：宁可不挂，也不要撞 `duplicate-backend` 把别人的后端搞挂。
  if (getQuietly(scope, 'storage.backend.sqlite') !== undefined) return

  let path: string
  try {
    path = config.databasePath ?? defaultDatabasePath(scope)
  } catch (error) {
    state.failure ??= `the sqlite database path could not be resolved: ${describeError(error)}`
    warn(scope, 'the sqlite database path could not be resolved; tool admission stays inactive', error)
    return
  }

  let child: unknown
  try {
    child = scope.plugin(backend, { path })
  } catch (error) {
    state.failure ??= `the sqlite backend could not be mounted: ${describeError(error)}`
    warn(scope, 'the sqlite backend could not be mounted; tool admission stays inactive', error)
    return
  }
  void Promise.resolve(child as PromiseLike<unknown> | undefined).catch((error: unknown) => {
    state.failure ??= `the sqlite backend failed to start: ${describeError(error)}`
    warn(scope, 'the sqlite backend failed to start; tool admission stays inactive', error)
  })
}

/** 缺省的模块加载：**动态** import，编译后保持 `import()`，不在模块顶层拉 `node:sqlite`。 */
async function loadSqliteBackend(): Promise<StorageBackendPlugin> {
  return (await import('@deepseek-ai/dsh-storage-sqlite')) as unknown as StorageBackendPlugin
}

/**
 * 算 SQLite 库文件路径：`config.databasePath` 缺省时用这里。
 *
 * 优先问宿主：`dshHomePath` 是 `app-boot` 在挂任何插件之前 `ctx.provide` 的**服务**
 * （`dsh-app-boot/lib/index.js:5298`，root fiber 恒为 ACTIVE，所以任何位置都读得到）。
 * patch 里的 `!!js dshHomePath(...)` 走的是 Loader 的 `with (ctx)` 求值，插件代码里没有那层，
 * 只能 `ctx.get`。
 *
 * 服务不在时按同一套规则本地算，**不引入 `@deepseek-ai/dsh-home-paths` 依赖**：
 * `resolve($DSH_HOME 非空 ? $DSH_HOME : ~/.dsh)`（`dsh-home-paths/lib/index.js:83-86, 55-57`），
 * 再拼 `tool-admission/admission.db`。两处结果逐字节相同，老库不会失联。
 *
 * @param host - 宿主上下文；只用到 `get`。
 * @returns 绝对路径。
 */
export function defaultDatabasePath(host: AssemblyHost): string {
  const home = getQuietly(host, 'dshHomePath')
  if (typeof home === 'function') {
    try {
      const value = (home as (...segments: readonly string[]) => unknown)(...DATABASE_SEGMENTS)
      if (typeof value === 'string' && value !== '') return value
    } catch {
      // 服务坏了就按环境变量算：路径算不出来不该让后端整个起不来。
    }
  }
  return join(resolveDshHome(), ...DATABASE_SEGMENTS)
}

/** `$DSH_HOME`（去空白后非空）优先，否则 `~/.dsh`；与宿主 `resolveDshHome()` 同规则。 */
function resolveDshHome(): string {
  const configured = process.env.DSH_HOME
  const root = configured !== undefined && configured.trim().length > 0 ? configured : join(homedir(), '.dsh')
  return resolve(expandHomePath(root))
}

/** `~` / `~/x` / `~\x` 展开；其他原样返回（宿主 `expandHomePath` 的等价实现）。 */
function expandHomePath(path: string): string {
  if (path === '~') return homedir()
  if (path.startsWith('~/') || path.startsWith('~\\')) return join(homedir(), path.slice(2))
  return path
}

/**
 * `storageDomain` 若始终没出现，延迟补一条明确 warn。
 *
 * 为什么需要它：准入的整条装配都挂在 `storageDomain` 上，而 `storage-domain` 要等
 * `storage.backend.sqlite`。后端一旦没挂上（或用户把 domain 那行关了），结果是
 * **服务不存在、工具全开放、且一个字都不报**。fail-open 是对的，静默不是。
 *
 * 定时器 `unref()` 且随本 fiber 卸载清掉：不拖住进程退出，也不会在卸载后写日志。
 *
 * @param host - 宿主上下文。
 * @param state - 后端失败记录；有就带进日志，说明"为什么没等到"。
 * @param delayMs - 延迟；单测注入小值。
 */
export function watchStorageDomain(
  host: AssemblyHost,
  state: BackendMountState = {},
  delayMs: number = MISSING_SERVICE_WARN_MS,
): void {
  try {
    const timer = setTimeout(() => {
      try {
        if (getQuietly(host, 'storageDomain') !== undefined) return
        warn(
          host,
          `tool admission is not assembled; every tool is allowed (storageDomain never appeared${
            state.failure === undefined ? '' : `: ${state.failure}`
          })`,
        )
      } catch {
        // 定时器里再抛只会变成 uncaught；看门狗本身不值得打断进程。
      }
    }, delayMs)
    if (typeof timer === 'object' && 'unref' in timer) timer.unref()
    host.effect(() => () => clearTimeout(timer), 'tool-admission: missing-service watchdog')
  } catch {
    // 装不上看门狗（fiber 已卸载之类）不该影响装配本身。
  }
}

/** `ctx.get` 的静默版：读服务失败按"没有"处理，绝不让守卫/路径解析变成异常源。 */
function getQuietly(host: AssemblyHost, name: string): unknown {
  try {
    return host.get(name)
  } catch {
    return undefined
  }
}

/**
 * 真正干活的那一半：开域 → 建注册表 → 开服务 → 挂拦截。
 *
 * 失败语义：
 * - 开域失败：`openToolAdmissionDomain` 自己退回内存并标 `degraded`，这里照常往下走；
 * - `Registry.open` 的 `ready` 失败：丢掉这个 repository、换内存重开，成功则照挂并标降级；
 * - 连内存都失败：不挂拦截、不开服务，只 warn（工具全开，符合"配坏了就是没锁"）。
 */
export async function assemble(
  ctx: AssemblyHost,
  config: PluginConfig,
  deps: AssembleDeps = {},
): Promise<void> {
  const open = deps.openRepository ?? openToolAdmissionDomain
  let repository = await open({ storageDomain: ctx.storageDomain })
  let degraded: DegradedState = repository.degraded
    ? {
        active: true,
        code: 'storage-open-failed',
        ...(repository.degradedReason === undefined ? {} : { detail: repository.degradedReason }),
      }
    : { active: false }
  let registry: Registry

  try {
    registry = await Registry.open(repository, ctx)
  } catch (error) {
    warn(ctx, 'registry initialization failed; retrying on in-memory storage', error)
    // 先把坏掉的那份收回去：域被它占着，重开才不会撞 already-open。
    await closeQuietly(repository)
    const memory = createRepository(new MemoryPersistence(), {
      degraded: true,
      degradedReason: READY_FAILED,
    })
    try {
      registry = await Registry.open(memory, ctx)
    } catch (retry) {
      // 防御性兜底：MemoryPersistence 不会失败，这条分支没有用例，也不可能在真机上触发；
      // 留着是为了"连兜底都失败"时明确地什么都不装，而不是抛出一个半装配状态。
      warn(ctx, 'in-memory fallback failed too; tool admission stays inactive', retry)
      await closeQuietly(memory)
      return
    }
    repository = memory
    degraded = { active: true, code: 'repository-init-failed', detail: describeError(error) }
  }

  // 只 warn 一次：`openToolAdmissionDomain` 这次没拿到 logger，降级线留在这里统一报。
  if (degraded.active) {
    warn(
      ctx,
      `storage is degraded, changes will not be saved (${degraded.code ?? 'unknown'})${
        degraded.detail === undefined ? '' : `: ${degraded.detail}`
      }`,
    )
  }

  // ── 注册顺序 = 卸载的逆序：关库（最后跑）→ 服务 → 配置工具 → 拦截（最先摘）──
  ctx.effect(() => () => closeQuietly(repository), 'tool-admission: close repository')
  ctx.provide(SERVICE, serviceOf(registry, degraded))
  // MCP 组：一条外部组 + 一条默认预设，成员随工具表走。排在服务之后、路由之前，
  // 卸载时它先于服务被撤（订阅没了才不会在收尾阶段往注册表里写）。
  // 它内部不抛任何异常；组件建不起来只是少一个组，准入本身照旧。
  await installMcpGroup(ctx, registry)
  // HTTP 路由只能装一次（exact path 重复注册会抛），所以装配只在这里装；
  // `./host`（编辑预设半端）不碰它。路由内部的 effect 挂在本次装配的 fiber 上，自动卸载。
  ctx.effect(() => {
    try {
      installToolAdmissionHttp(ctx as unknown as Context, registry, {
        degraded,
        // 行配置没法下发到浏览器（boot 行只带 inject/external/immediately），
        // 所以 UI 开关由这里读配置、经快照告诉面板。
        ui: { showSwitcher: config.showSwitcher },
        listTools: listToolsOf(ctx),
      })
    } catch (error) {
      // 装不上路由只意味着面板读不到快照，不能反过来停掉准入本身。
      warn(ctx, 'failed to install the HTTP route; the panel cannot read the snapshot', error)
    }
  }, 'tool-admission: http route')
  // 两个配置工具是全局注册：对所有会话可见，放不放行由工具内部与编辑预设的 guard 决定。
  ctx.effect(() => registerEditTools(ctx, registry), 'tool-admission: edit tools')
  // 最后装闸：它的 ctx.on / tools.guard 自带 fiber effect，卸载时先于服务被摘掉。
  installInterception(ctx, checkerOf(registry), {
    fallbackMessage: config.fallbackMessage ?? DEFAULT_FALLBACK_MESSAGE,
  })
}

/**
 * 把 Registry 适配成 `AdmissionChecker`。
 *
 * 两个接口共用同一份**同步**判定：`evaluate` 读内存，异步闸门里没有 `await` 可放，
 * 所以 `check` 只是异步外壳。若另做一套缓存，pre-execute 与 guard 迟早会给出不同答案。
 *
 * 编辑会话里的两个配置工具不参与判定：准入配置如果把它们排除或没列进白名单，
 * 用户就再也改不回来（编辑会话本身被自己的配置锁死）。豁免只在**编辑会话**成立，
 * 普通会话里这两个工具照常按配置判。
 */
export function checkerOf(
  registry: Registry,
  options: { readonly isEditingSession?: (sessionId: string | undefined) => boolean } = {},
): AdmissionChecker {
  const editing = options.isEditingSession ?? isEditingSession
  // `AdmissionDenial` 与 `MessagePart` 形状相同（`{ config, message? }`），这里是纯搬运。
  const partsOf = (input: AdmissionInput): MessagePart[] => {
    if (EDIT_EXEMPT_TOOLS.has(input.tool) && editing(input.sessionId)) return []
    return [...registry.evaluate(input.sessionId, input.tool)]
  }
  return {
    async check(input) {
      return partsOf(input)
    },
    checkSync(input) {
      return partsOf(input)
    },
  }
}

/**
 * MCP 来源解析由 `./mcp-group.js` 实现，这里只转出：解析规则只允许有一份
 * （面板靠它分组、MCP 组靠它取成员）。
 */
export { mcpServerOf }

/**
 * `listTools` 钩子的实现：按**会话的 agent 作用域**取"可见工具"，交成面板要的 `ToolInfo[]`。
 *
 * 为什么不能省 scope：`ToolsService.definitions(scope?)` 省略 scope 就是 global view
 * （`dsh-tools/src/index.ts:305`，注释原文 "omitted selects the global view"），而
 * `dsh-web-app/cordis.patch.yml:517-612` 把 `tool-bash`/`tool-fs`/`tool-skill`/`tool-subagent*`
 * 等行在 root 层 `disabled: true`，它们只在**预设作用域**里注册——全局视图只剩 root 那几个
 * 工具，把它当某个会话的工具表正是上一版的误报来源。所以这里**只**按 agent 取，不退回全局。
 *
 * `scope` 的形状是 `ScopeKey = object`（`dsh-scope/src/index.ts:15`），agent 作用域的 key
 * 就是 Agent 对象本身（`dsh-agent-loop/src/agent.ts:148-149` 的 `createScope(loopCtx, this)`），
 * 框架自己的 `resolve()` 也是 `this.view(agent)`（`dsh-tools/src/index.ts:264-267`）。
 * 会话 → agent：`ctx.agents.get(sessionId)`（`dsh-agent/src/index.ts:580`）。
 *
 * 钩子不抛：没有 session、`agents` 服务缺失、agent 不存在、`definitions` 抛错，一律 `[]`，
 * 由 http 层把 `toolsUnavailable` 置真。
 *
 * 这里给的是**可见**工具，不是"本次可用"：`when` 条件项要等 `resolve()` 才知道本步是否启用。
 * `readOnly/destructive/idempotent/openWorld` 与"所属插件"在 `ToolDefinition`（= `ToolSchema`）
 * 上没有对应字段，所以不填、也不伪造；`mcpServer` 只按 `mcp__<server>__<tool>` 前缀推。
 */
export function listToolsOf(host: AssemblyHost): (session?: string) => readonly ToolInfo[] {
  return (session) => {
    if (session === undefined || session === '') return []
    try {
      const agents = host.get('agents') as AgentsLike | undefined
      const agent = agents?.get?.(session)
      if (agent === undefined) return []
      const definitions = host.tools.definitions(agent)
      const tools: ToolInfo[] = []
      for (const definition of definitions) {
        if (typeof definition?.name !== 'string' || definition.name === '') continue
        const mcpServer = mcpServerOf(definition.name)
        tools.push({
          name: definition.name,
          ...(definition.description === undefined ? {} : { description: definition.description }),
          ...(mcpServer === undefined ? {} : { mcpServer }),
        })
      }
      // 面板按名字排序展示；这里排好，客户端不用再排一次。
      return tools.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
    } catch {
      return []
    }
  }
}

/** `ctx.agents` 在装配层只需要"按会话 id 找 agent"这一件事。 */
interface AgentsLike {
  get(id: string): unknown
}

/** 服务对象：只读方法直连 registry，写方法原样转交；一个箭头属性都不泄漏 `this`。 */
function serviceOf(registry: Registry, degraded: DegradedState): ToolAdmissionService {
  return {
    degraded,
    listGroups: () => registry.listGroups(),
    candidates: () => registry.candidates(),
    listConfigs: (group) => registry.listConfigs(group),
    activeConfigs: (session) => registry.activeConfigs(session),
    dirtyState: (params) => registry.dirtyState(params),
    resolveScope: (config) => registry.resolveScope(config),
    evaluate: (session, tool) => registry.evaluate(session, tool),
    registerGroup: (params) => registry.registerGroup(params),
    registerProvider: (registration) => registry.registerProvider(registration),
    setActive: (params) => registry.setActive(params),
    setWorking: (params) => registry.setWorking(params),
    resetConfig: (params) => registry.resetConfig(params),
    setEdge: (params) => registry.setEdge(params),
    setRef: (params) => registry.setRef(params),
    setMode: (params) => registry.setMode(params),
    setPrompt: (params) => registry.setPrompt(params),
  }
}

/** 收尾失败不覆盖真正的失败原因，也不让卸载中断。 */
async function closeQuietly(repository: ToolAdmissionRepository): Promise<void> {
  try {
    await repository.close()
  } catch {
    // 吞掉：关不掉比关得慢更不值得打断卸载。
  }
}

/** 异常 → 一句话原因；`detail` 只给人看，不做机器判断。 */
function describeError(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/** 记日志本身失败也不能改变控制流。 */
function warn(ctx: AssemblyHost, message: string, error?: unknown): void {
  try {
    ctx.logger('tool-admission').warn(`tool-admission: ${message}`, error)
  } catch {
    // 吞掉：失败的失败方向同样是不干涉。
  }
}
