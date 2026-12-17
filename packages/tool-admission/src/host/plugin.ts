/**
 * 主入口的装配：**自己开的库** → 注册表 → 拦截 → 服务，一条线接完。
 *
 * 四条硬约束：
 *
 * 0. **存储自己开，不经过 `ctx.storageDomain`。** 上一版把域路由到宿主 sqlite 后端、后端由本插件
 *    运行时挂载，于是插件一关 `storage.backend.sqlite` 就不存在，`storageDomain` 永远 pending，
 *    连带 workspace / schedule 等域全挂。现在由 `openToolAdmissionStorage` 直接用 `node:sqlite`
 *    打开 `config.databasePath` 或 `dshHomePath('tool-admission','admission.db')`，与宿主存储栈
 *    彻底解耦；`node:sqlite` 的 import 在存储层里是**动态**的（旧 Electron 没有这个模块时
 *    只降级到内存，不会让插件加载失败）。
 * 1. **模块级 `inject` 只有 `tools`。** 存储不再是"等某个服务到货"的前置条件：`apply` 直接
 *    开库、建表、装完，装配不再有"等不到就静默不装"的那条路。`tools` 仍然是硬依赖——没有工具表
 *    就没有闸可挂。
 * 2. `Registry.open` 的 `ready` 必须在挂拦截之前等到：`ready` 失败是存储写失败，
 *    不能让一个"还没初始化完"的注册表对外表态；失败了换内存再来一次，别升级成"工具全开"。
 * 3. 注册顺序就是卸载的逆序（cordis 的 disposer 逆序执行）：先摘闸、再撤服务、最后关库。
 *    加工顺序：MCP 组排在服务之后、路由之前，于是卸载时它先于服务被撤。
 * 4. **MCP 组读的是根层全局视图（`tools.definitions()`，无参），不是某个会话的 agent。**
 *    MCP 工具注册在 root 层，所以没有会话、没有 agent 也拿得到；等第一个 agent 既可能等不到，
 *    又会把某个预设的视角错当成"全部 MCP"。细节与"默认预设必须黑名单"那条见 `./mcp-group.js`。
 */

import { homedir } from 'node:os'
import { basename, join, resolve } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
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
  RegistryContext,
  ResetConfigParams,
  SetActiveParams,
  SetEdgeParams,
  SetModeParams,
  SetPromptParams,
  SetRefParams,
  SetWorkingParams,
} from './registry.js'
import { MemoryPersistence, createRepository } from './storage/repository.js'
import { openToolAdmissionStorage } from './storage.js'
import type { ToolAdmissionRepository, ToolAdmissionStorageDeps } from './storage.js'
import { registerEditTools } from './edit/tools.js'
import { isEditingSession } from './edit/marks.js'
import { installToolAdmissionHttp } from './http.js'
import type { ToolInfo } from './api.js'
import { installMcpGroup, mcpServerOf } from './mcp-group.js'
import { demoteOccupants, installDshPresets, occupantsOf, pinnedConfigOf, registeredKeysOf } from './presets.js'
import type { PresetHost, PresetReadiness } from './presets.js'
import { SubagentRules } from './subagent/rules.js'
import { openSubagentStorage, SUBAGENT_DATABASE_SEGMENTS } from './subagent/store.js'
import type { SubagentStorage } from './subagent/store.js'
import { installListAgentsNotice, registerDelegateTool } from './subagent/tools.js'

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
 *   与旧版的 `dshHomePath('tool-admission','admission.db')` 是同一个文件，老用户的库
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
    /**
     * 子代理库（`subagents.db`）的显式路径。缺省时按宿主 home 规则推导，
     * 与 `databasePath` 互不影响：主库只放准入配置，子代理数据独立成文件。
     */
    subagentDatabasePath: z.string().optional(),
  })
  .default({
    fallbackMessage: DEFAULT_FALLBACK_MESSAGE,
    showSwitcher: true,
  })

export type PluginConfig = z.infer<typeof Config>

/** 一份完整的默认配置；测试与直接调用 `apply` 的消费方共用，免得逐处手写。 */
export const DEFAULT_CONFIG: PluginConfig = {
  fallbackMessage: DEFAULT_FALLBACK_MESSAGE,
  showSwitcher: true,
}

/**
 * 数据库文件相对宿主 home 的位置。与旧版的
 * `dshHomePath('tool-admission', 'admission.db')` 逐段一致。
 */
export const DATABASE_SEGMENTS = ['tool-admission', 'admission.db'] as const

/**
 * 存储降级信息。
 *
 * - `active`：改动只在内存里，面板据此提示「改动不会保存」；
 * - `code`：稳定判断用，面板不该去 match 中文；
 * - `detail`：原始原因（中文句子或异常消息），只给人看。
 *
 * 只有两个 code：库太旧/太新、配错路径、缺 `node:sqlite` 全部归到 `storage-open-failed`
 * 的 `detail` 里——多一个 code 就要动 `client/protocol.ts` 与面板文案，收益不值。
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

/** 装配的可选注入点；只为单测留，别往外扩。 */
export interface AssembleDeps {
  /** 打开存储的注入点；缺省是 {@link openToolAdmissionStorage}。 */
  readonly openRepository?: (options: {
    readonly databasePath: string
  }) => Promise<ToolAdmissionRepository>
  /** 打开子代理库的注入点；缺省是 `openSubagentStorage`。 */
  readonly openSubagentStore?: (options: {
    readonly path: string
  }) => Promise<SubagentStorage>
}

/** `apply` 的注入点：装配的 + 打开存储的（单测用后者确定性地造失败）。 */
export type ApplyDeps = AssembleDeps & ToolAdmissionStorageDeps

/**
 * 装配真正用到的宿主面。
 *
 * 不写 `Context`：主入口要同时被 cordis 的 Loader、`ctx.inject` 的子 fiber、
 * 以及拦截/配置工具两条线接住，把整个 `Context` 交叉进来会把不相干的类型分歧带进装配层
 * （`edit/tools.ts` 的 `EditToolContext.tools.register` 收的是本包自己的 `ToolDefinitionLike`，
 * 与 `Context.tools.register` 的 `ToolDefinition` 不是同一个类型，两边一收窄就互相不兼容）。
 * 这里只声明用到的成员，真 `Context` 结构兼容即可。
 *
 * `on` / `tools.guard` / `tools.register` 的签名刻意留松：三个下游模块各自声明了一小份形状
 * （`MinimalCtx`、`EditToolContext`），收窄只会把它们的差异搬到这里，而运行时就是同一批方法。
 */
export interface AssemblyHost {
  /** 注册一个随宿主卸载时逆序执行的清理器。 */
  effect(execute: () => void | (() => void | Promise<void>), label?: string): unknown
  /** 注册一个服务（cordis 的 `ctx.provide`，卸载自动撤销）。 */
  provide(name: string, value: unknown): () => void
  /** 监听事件。 */
  on(...args: any[]): () => void
  /** 依赖到货后再执行：HTTP 半端靠它等 `connection`。 */
  inject(deps: readonly string[], callback: (scope: AssemblyHost) => unknown): unknown
  /** 宿主日志；只用 `warn`。 */
  logger(name: string): { warn(message: string, ...args: unknown[]): void }
  /** 读一个服务（cordis 的 `ctx.get`）。装配层用它取 `agents`、`dshHomePath`、`profileContext`。 */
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
 * 主入口声明的依赖只有 `tools`：存储自己开，不再等 `storageDomain`，
 * 也就不存在"等不到存储设施就静默不装配"那条路。
 */
export const inject = ['tools']

/**
 * 主入口。
 *
 * **返回 Promise**：cordis 对返回 promise 的 `apply` 会 await（`fiber._execute` 里
 * `"then" in effect` 那条分支），所以 fiber 要等装配跑完才变 ACTIVE。这样不会出现
 * "fiber 已 ACTIVE、服务却还没 provide"的中间态，也就不用再套一层 `ctx.inject([])` 去延迟。
 *
 * 失败一律收在这里：`assemble` 内部已经把能降级的都降级了，这里只负责"连兜底都失败"时
 * 不把异常放出去（插件 FAILED 比"工具不受限"更难恢复）。
 *
 * @param ctx - 宿主上下文。
 * @param config - 行配置。
 * @param deps - 单测注入点；缺省自己开库。
 */
export async function apply(
  ctx: AssemblyHost,
  config: PluginConfig = DEFAULT_CONFIG,
  deps: ApplyDeps = {},
): Promise<void> {
  try {
    await assemble(ctx, config, deps)
  } catch (error) {
    // 走到这里的都是"连内存兜底都失败"或 fiber 已被卸载（await 之后注册会抛
    // `INACTIVE_EFFECT`）。两种情况都不该让插件 FAILED：工具全开是可接受的终态。
    warn(ctx, 'tool admission failed to assemble; tools are not restricted', error)
  }
}

/**
 * 库文件路径：`config.databasePath` 缺省时用这里。
 *
 * 优先问宿主：`dshHomePath` 是 `app-boot` 在挂任何插件之前 `ctx.provide` 的**服务**，
 * root fiber 恒为 ACTIVE，所以任何位置都读得到。
 *
 * 服务不在时按同一套规则本地算，**不引入 `@deepseek-ai/dsh-home-paths` 依赖**：
 * `resolve($DSH_HOME 非空 ? $DSH_HOME : ~/.dsh)`，再拼 `tool-admission/admission.db`。
 * 两处结果逐字节相同，老库不会失联。
 *
 * 注意这是 **DSH 的共享 home**，不随 profile 变（profile 在 `$DSH_HOME/profiles/<name>`）：
 * 两个 profile 默认共用一份准入配置。这是有意的——改成按 profile 分目录会让已有用户的库
 * "消失"；要隔离请显式配 `databasePath`，跨 profile 复用时存储层会 warn 一次。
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
      // 服务坏了就按环境变量算：路径算不出来不该让存储整个起不来。
    }
  }
  return join(resolveDshHome(), ...DATABASE_SEGMENTS)
}

/**
 * 子代理库路径：与 {@link defaultDatabasePath} 同一套推导，但落 `subagents.db`。
 * `config.subagentDatabasePath` 可显式覆盖；主库的 `databasePath` 不影响它。
 */
export function defaultSubagentDatabasePath(host: AssemblyHost): string {
  const home = getQuietly(host, 'dshHomePath')
  if (typeof home === 'function') {
    try {
      const value = (home as (...segments: readonly string[]) => unknown)(...SUBAGENT_DATABASE_SEGMENTS)
      if (typeof value === 'string' && value !== '') return value
    } catch {
      // 同主库：路径算不出来就用下面的环境变量兜底。
    }
  }
  return join(resolveDshHome(), ...SUBAGENT_DATABASE_SEGMENTS)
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

/** `ctx.get` 的静默版：读服务失败按"没有"处理，绝不让守卫/路径解析变成异常源。 */
function getQuietly(host: AssemblyHost, name: string): unknown {
  try {
    return host.get(name)
  } catch {
    return undefined
  }
}

/**
 * 当前 profile 名：`profileContext` 只在被 dsh 启动的 profile 里存在。
 * 拿不到就返回 undefined（直接 new Context 的测试、非 profile 启动都不该因此受影响）。
 */
function profileOf(host: AssemblyHost): string | undefined {
  const context = getQuietly(host, 'profileContext') as
    | { readonly name?: unknown; readonly dir?: unknown }
    | undefined
  if (typeof context?.name === 'string' && context.name !== '') return context.name
  if (typeof context?.dir === 'string' && context.dir !== '') {
    const name = basename(context.dir)
    if (name !== '') return name
  }
  return undefined
}

/**
 * 给存储层用的日志嘴：自己加前缀、自己吞异常。
 * 存储层的 warn 是"库太新""跳过了坏行""WAL 不可用"这类诊断，值得留痕，不值得打断装配。
 */
function storageLogger(host: AssemblyHost): { warn(message: string): void } {
  return {
    warn(message: string): void {
      try {
        host.logger('tool-admission').warn(`tool-admission: ${message}`)
      } catch {
        // 日志失败不该改变控制流。
      }
    },
  }
}

/**
 * 真正干活的那一半：算路径 → 开库 → 建注册表 → 开服务 → 挂拦截。
 *
 * 失败语义：
 * - 开库失败：`openToolAdmissionStorage` 自己退回内存并标 `degraded`，这里照常往下走；
 * - `Registry.open` 的 `ready` 失败：丢掉这个 repository、换内存重开，成功则照挂并标降级；
 * - 连内存都失败：不挂拦截、不开服务，只 warn（工具全开，符合"配坏了就是没锁"）；
 * - await 之后 fiber 已被卸载（`ctx.effect` 抛 `INACTIVE_EFFECT`）：收掉 repository 再 warn，
 *   不留半开的连接。
 */
export async function assemble(
  ctx: AssemblyHost,
  config: PluginConfig = DEFAULT_CONFIG,
  deps: ApplyDeps = {},
): Promise<void> {
  const databasePath = config.databasePath ?? defaultDatabasePath(ctx)
  const profile = profileOf(ctx)
  const open =
    deps.openRepository ??
    ((options: { readonly databasePath: string }) =>
      openToolAdmissionStorage(
        {
          databasePath: options.databasePath,
          logger: storageLogger(ctx),
          ...(profile === undefined ? {} : { profile }),
        },
        deps.openDatabase === undefined ? {} : { openDatabase: deps.openDatabase },
      ))

  let repository: ToolAdmissionRepository
  try {
    repository = await open({ databasePath })
  } catch (error) {
    // 注入点自己抛（`openToolAdmissionStorage` 不会）：没有 repository 可挂，什么都不装。
    warn(ctx, 'cannot open the tool-admission database; tools are not restricted', error)
    return
  }

  let degraded: DegradedState = repository.degraded
    ? {
        active: true,
        code: 'storage-open-failed',
        ...(repository.degradedReason === undefined ? {} : { detail: repository.degradedReason }),
      }
    : { active: false }
  let registry: Registry

  // 级联钩子指向子代理规则服务，而规则服务又依赖 registry：用 late binding 打破这个环。
  // 钩子在注册表的写队列之外被 await，所以规则层内部可以安全地再走 replaceSessionBinding。
  let subagentRulesRef: SubagentRules | undefined
  const registryContext: RegistryContext = {
    emit: (event, change) => ctx.emit(event, change),
    configGone: (config, kind) => subagentRulesRef?.onConfigGone(config, kind) ?? Promise.resolve(),
  }

  try {
    registry = await Registry.open(repository, registryContext)
  } catch (error) {
    warn(ctx, 'registry initialization failed; retrying on in-memory storage', error)
    // 先把坏掉的那份收回去：库可能还开着，重开才不会撞文件锁。
    await closeQuietly(repository)
    const memory = createRepository(new MemoryPersistence(), {
      degraded: true,
      degradedReason: READY_FAILED,
    })
    try {
      registry = await Registry.open(memory, registryContext)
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

  // 只 warn 一次：open 那条线自己不说话，降级线留在这里统一报。
  if (degraded.active) {
    warn(
      ctx,
      `storage is degraded, changes will not be saved (${degraded.code ?? 'unknown'})${
        degraded.detail === undefined ? '' : `: ${degraded.detail}`
      }`,
    )
  }

  // 子代理库是**另一个文件**：规则与会话绑定都在这里，和准入配置互不牵连。
  // 打不开只降级（规则为空、绑定不生效），绝不因此让插件不装配。
  const openSubagents =
    deps.openSubagentStore ??
    ((options: { readonly path: string }) =>
      openSubagentStorage(
        { path: options.path, logger: storageLogger(ctx) },
        deps.openDatabase === undefined ? {} : { openDatabase: deps.openDatabase },
      ))
  const subagentStorage = await openSubagents({
    path: config.subagentDatabasePath ?? defaultSubagentDatabasePath(ctx),
  })
  if (subagentStorage.degraded) {
    warn(
      ctx,
      `subagent storage is degraded, rules are empty and bindings are inactive${
        subagentStorage.degradedReason === undefined ? '' : `: ${subagentStorage.degradedReason}`
      }`,
    )
  }

  try {
    // 子代理规则层先建出来：HTTP 路由要把同一个实例注入给 `rules`/`setRules`。
    // 构造只读新库里的规则表，不挂任何监听，所以放在注册顺序之外也安全。
    const subagentRules = new SubagentRules(ctx, registry, subagentStorage.store)
    subagentRulesRef = subagentRules
    // ── 注册顺序 = 卸载的逆序：关库（最后跑）→ 服务 → 配置工具 → 拦截（最先摘）──
    ctx.effect(() => () => closeQuietly(repository), 'tool-admission: close repository')
    ctx.effect(
      () => () => subagentStorage.store.close(),
      'tool-admission: close subagent store',
    )
    ctx.provide(SERVICE, serviceOf(registry, degraded))
    // 已登记的配置要出现在 DSH 自己的权限下拉里：激活后把它们的 preset 合并进运行中的表。
    // 拿不到权限服务只 warn，不影响准入本身（见 presets.ts）；`presetReadiness` 把这个结果
    // 透给面板——注入不可用时面板不能继续把配置从插件切换器里藏掉。
    // 初始为"不可用"：只有真的合并成功过才算可用。权限服务**从不到货**时 inject 回调不会跑，
    // 若初始为 true，面板会继续藏掉配置，而 DSH 那边也没有这一项。
    const presetReadiness: PresetReadiness = { ready: false, reason: '权限服务尚未注入' }
    installDshPresets(ctx as unknown as PresetHost, registry, presetReadiness)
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
          // 撤销/改名/删除前先看有没有会话还选着这一项：有就拒绝，让用户先去切走。
          presetOccupants: (key: string) => occupantsOf(ctx as unknown as PresetHost, key),
          // 兜底：删之前把还指着它的会话按到只读，别让它们静默回落到内置项。
          presetDemote: (key: string) => demoteOccupants(ctx as unknown as PresetHost, key),
          presetReadiness: () => presetReadiness,
          // 行配置没法下发到浏览器（boot 行只带 inject/external/immediately），
          // 所以 UI 开关由这里读配置、经快照告诉面板。
          ui: { showSwitcher: config.showSwitcher },
          listTools: listToolsOf(ctx),
          rules: subagentRules,
        })
      } catch (error) {
        // 装不上路由只意味着面板读不到快照，不能反过来停掉准入本身。
        warn(ctx, 'failed to install the HTTP route; the panel cannot read the snapshot', error)
      }
    }, 'tool-admission: http route')
    // 两个配置工具是全局注册：对所有会话可见，放不放行由工具内部与编辑预设的 guard 决定。
    ctx.effect(() => registerEditTools(ctx, registry), 'tool-admission: edit tools')
    // 子代理规则层：`subagent/start` 绑定 + `agent/disposed` 清在线索引 + 启动回放。
    ctx.effect(() => subagentRules.install(), 'tool-admission: subagent rules')
    // `list_agents` 的结果增强：只追加文本，不改它的 schema，也不碰其它工具。
    ctx.effect(
      () => installListAgentsNotice(ctx, subagentRules, () => registry.listConfigs()),
      'tool-admission: list_agents notice',
    )
    // `delegate`：只定义规则，不派发；原生 `subagent` 保持原样。
    ctx.effect(
      () => registerDelegateTool(ctx, subagentRules),
      'tool-admission: delegate tool',
    )
    // 最后装闸：它的 ctx.on / tools.guard 自带 fiber effect，卸载时先于服务被摘掉。
    installInterception(ctx, checkerOf(registry, {
      // 会话的 DSH 权限项若正好是某条已注册配置，判定就按那条配置走（权限项是互斥的）。
      pinnedConfig: pinnedConfigOf(ctx as unknown as PresetHost, () => registeredKeysOf(registry)),
    }), {
      fallbackMessage: config.fallbackMessage ?? DEFAULT_FALLBACK_MESSAGE,
    })
  } catch (error) {
    // 最典型的一条：await 期间 fiber 被卸载（用户瞬间关了插件），此后 `ctx.effect` 会抛
    // `INACTIVE_EFFECT`。这时必须把两个库都关掉——否则文件锁留在原地，重装插件只会看到 BUSY。
    warn(ctx, 'tool admission could not finish registering; tools are not restricted', error)
    try {
      await subagentStorage.store.close()
    } catch {
      // 关不掉不覆盖真正的失败原因。
    }
    await closeQuietly(repository)
  }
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
  options: {
    readonly isEditingSession?: (sessionId: string | undefined) => boolean
    /**
     * 会话当前生效的 DSH 权限项，若它对应一条已注册的配置就返回它的 key。
     *
     * 有这个钩子时它**接管**判定：权限项是互斥的，选中某个注册配置就意味着会话按它算，
     * 不再走「各组各激活一条」的责任链。返回 undefined 表示不接管（原逻辑照旧）。
     */
    readonly pinnedConfig?: (sessionId: string | undefined) => string | undefined
  } = {},
): AdmissionChecker {
  const editing = options.isEditingSession ?? isEditingSession
  // `AdmissionDenial` 与 `MessagePart` 形状相同（`{ config, message? }`），这里是纯搬运。
  const partsOf = (input: AdmissionInput): MessagePart[] => {
    if (EDIT_EXEMPT_TOOLS.has(input.tool) && editing(input.sessionId)) return []
    const pinned = options.pinnedConfig?.(input.sessionId)
    if (pinned !== undefined) return [...registry.evaluatePinned(pinned, input.tool)]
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
