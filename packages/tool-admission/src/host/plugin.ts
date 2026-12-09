/**
 * 主入口的装配：存储域 → 注册表 → 拦截 → 服务，一条线接完。
 *
 * 三条硬约束：
 *
 * 1. `storageDomain` **不写进 `inject`**。`storage-domain` 行要等 `storageBackend.sqlite`，
 *    sqlite 一旦加载失败它就永不激活；写进 `inject` 会让整个准入插件跟着死掉。
 *    所以用 `ctx.inject(['storageDomain'], ...)`：服务到了才装配，不到就等于没装插件（fail-open）。
 * 2. `Registry.open` 的 `ready` 必须在挂拦截之前等到：`ready` 失败是存储写失败，
 *    不能让一个"还没初始化完"的注册表对外表态；失败了换内存再来一次，别升级成"工具全开"。
 * 3. 注册顺序就是卸载的逆序（cordis 的 disposer 逆序执行）：先摘闸、再撤服务、最后关库。
 */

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
 *
 * 内外两层默认都不能省：patch 里主入口那行没有 `config` 键时，cordis 会拿 `undefined` 去
 * `Config['~standard'].validate(...)`，只有内层 `.default` 的话会 `invalid_type` 校验失败、
 * 整个 entry 不激活（且它不在 `requiredStartupEntryIds` 里，只在 `activationDiagnostic` 留一条 warn）。
 */
export const Config = z
  .object({
    fallbackMessage: z.string().default(DEFAULT_FALLBACK_MESSAGE),
    showSwitcher: z.boolean().default(true),
  })
  .default({ fallbackMessage: DEFAULT_FALLBACK_MESSAGE, showSwitcher: true })

export type PluginConfig = z.infer<typeof Config>

/** 一份完整的默认配置；测试与直接调用 `apply` 的消费方共用，免得逐处手写。 */
export const DEFAULT_CONFIG: PluginConfig = {
  fallbackMessage: DEFAULT_FALLBACK_MESSAGE,
  showSwitcher: true,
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
  /** 依赖到货后再装配：`storageDomain` 就是靠它，而不是靠模块级 `inject`。 */
  inject(deps: readonly ['storageDomain'], callback: (scope: AssemblyHost) => unknown): unknown
  /** 宿主日志；只用 `warn`。 */
  logger(name: string): { warn(message: string, ...args: unknown[]): void }
  /** 读一个服务（cordis 的 `ctx.get`）。装配层只用它取 `agents`。 */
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
 * 同步返回、不等任何 I/O：真正的装配挂在 `ctx.inject(['storageDomain'])` 的子 fiber 上，
 * 存储域可用就装，不可用就什么都不做（工具不受限、服务不出现，属于有意的 fail-open）。
 */
export function apply(
  ctx: AssemblyHost,
  config: PluginConfig = DEFAULT_CONFIG,
): void {
  let fiber: unknown
  try {
    fiber = ctx.inject(['storageDomain'], (scope) => assemble(scope, config))
  } catch (error) {
    // 连依赖都挂不上（fiber 已卸载之类）：不装就是不限制，记一笔就够。
    warn(ctx, 'cannot wait for storageDomain; tool admission stays inactive', error)
    return
  }
  // 装配失败不能让 rejection 变成无人接收的异常；挂不上拦截本身就是 fail-open。
  void Promise.resolve(fiber as PromiseLike<unknown>).catch((error: unknown) => {
    warn(ctx, 'tool admission failed to assemble; tools are not restricted', error)
  })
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
 * MCP 来源解析（目录接口 v0.1-0）：`mcp__<server>__<tool>`，取第一个 `mcp__` 之后、
 * 下一个 `__` 之前那段。前缀不合、中间那段为空一律当"没有来源"——不报错、不归组。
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
