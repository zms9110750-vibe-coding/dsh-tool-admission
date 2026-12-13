/**
 * 工具准入的 Host 路由装配：注册 `/api/tool-admission`、维护 revision、把宿主服务收窄成钩子。
 *
 * 这是本模块唯一碰 cordis 的地方。平台细节：
 * - exact 路由的 `requestBody: 'buffered'` 让桥把整包读进 `Request`，`request.json()` 直接可用；
 * - 通道在进 handler 之前已经做完 Host/Origin 信任与 cookie 认证，只有 owner Peer 能到，
 *   其它 principal 由通道回 403（`dsh-client-connection/src/rpc-host.ts`）；
 * - 同一 path 重复注册会抛，所以这个函数只应由一个宿主入口调用一次。
 */

import type { Context } from '@deepseek-ai/cordis'
import { createToolAdmissionApi } from './api.js'
import type { BrokenOf, BrokenView, DegradedView, SubagentRulePort, ToolInfo, UiView } from './api.js'
import type { GraphHealth, Registry } from './registry.js'

/** Host 侧注册的绝对路径；客户端用去掉前导斜杠的 `api/tool-admission`。 */
export const TOOL_ADMISSION_API_PATH = '/api/tool-admission'

/** 装到连接通道上的精确路由形状（只声明本模块用到的字段）。 */
interface ConnectionRoute {
  readonly path: string
  readonly methods: readonly ('GET' | 'HEAD' | 'POST')[]
  readonly requestBody: 'buffered' | 'streaming'
  readonly fetch: (request: Request) => Promise<Response>
}

/** `ctx.connection` 在本模块里的最小面：不引入未安装的 client-connection 类型包。 */
interface ConnectionLike {
  readonly fetch: {
    register(route: ConnectionRoute): () => Promise<void>
  }
}

/** `inject` 回调拿到的 scope：effect 负责随插件卸载撤掉路由。 */
interface ScopeLike {
  readonly connection: ConnectionLike
  effect(execute: () => () => Promise<void>, label?: string): unknown
}

/** 只取 `inject`；用它而不是 `ctx.connection` 的类型，避免依赖未安装的类型包。 */
interface InjectHost {
  inject(deps: readonly string[], callback: (scope: ScopeLike) => void): unknown
}

/** `installToolAdmissionHttp` 的宿主注入项。 */
export interface InstallToolAdmissionHttpOptions {
  /** 存储降级信息；host 入口从 Repository 上取。缺省视为未降级。 */
  readonly degraded?: DegradedView
  /**
   * 坏图判定覆盖；缺省直接用注册表公开的 `healthOf()`。
   * 它只折形、不重算，主机入口通常不需要传。
   */
  readonly brokenOf?: BrokenOf
  /** 工具目录；钩子按会话取该会话 agent 的可见工具。缺省时快照标 `toolsUnavailable`。 */
  readonly listTools?: (session?: string) => readonly ToolInfo[]
  /** 子代理规则服务；缺省时 `rules` / `addRule` / `removeRule` 报服务不可用。 */
  readonly rules?: SubagentRulePort
  /** 宿主 UI 策略；缺省按 `{ showSwitcher: true }`。 */
  readonly ui?: UiView
  /** 某个权限项正在被哪些会话使用；撤销登记前用它挡住删除。 */
  readonly presetOccupants?: (key: string) => {
    readonly list: readonly {
      readonly id: string
      readonly label: string
      readonly child: boolean
    }[]
    readonly reliable: boolean
  }
  /** 删除权限项前把仍指着它的会话降级（兜底）；返回 `-1` 表示找不到只读项。 */
  readonly presetDemote?: (key: string) => number
  /** 注入层能不能用；快照据此告诉面板是否继续隐藏已登记的配置。 */
  readonly presetReadiness?: () => { readonly ready: boolean; readonly reason?: string }
}

/**
 * 注册工具准入的 HTTP 路由，并把注册符挂到注入 scope 的 effect 上。
 *
 * `connection` 可能晚于本插件挂载，因此不能在调用时直接读 `ctx.connection`；
 * 必须包在 `ctx.inject(['connection'], …)` 里，由 cordis 在服务可用时回调。
 */
export function installToolAdmissionHttp(
  ctx: Context,
  registry: Registry,
  options: InstallToolAdmissionHttpOptions = {},
): void {
  let revision = 0
  // cordis 的 Context 类型只声明了已知事件；插件自定义事件走运行时的字符串重载，
  // 所以这里用最小结构而不是给 cordis 做全局 Events 合并（别的入口也会发同名事件）。
  const events = ctx as unknown as {
    on(name: string, listener: (...args: unknown[]) => void): () => boolean
  }
  events.on('tool-admission/changed', () => {
    revision += 1
  })

  const brokenOf = resolveBrokenOf(registry, options)
  const api = createToolAdmissionApi({
    registry,
    getRevision: () => revision,
    ...(options.degraded === undefined ? {} : { degraded: options.degraded }),
    ...(brokenOf === undefined ? {} : { brokenOf }),
    ...(options.listTools === undefined ? {} : { listTools: options.listTools }),
    ...(options.rules === undefined ? {} : { rules: options.rules }),
    ...(options.ui === undefined ? {} : { ui: options.ui }),
    ...(options.presetOccupants === undefined ? {} : { presetOccupants: options.presetOccupants }),
    ...(options.presetDemote === undefined ? {} : { presetDemote: options.presetDemote }),
    ...(options.presetReadiness === undefined ? {} : { presetReadiness: options.presetReadiness }),
    onError: (error) => {
      warn(ctx, error)
    },
  })

  const host = ctx as unknown as InjectHost
  host.inject(['connection'], (scope) => {
    scope.effect(
      () => scope.connection.fetch.register({
        path: TOOL_ADMISSION_API_PATH,
        methods: ['POST'],
        requestBody: 'buffered',
        fetch: (request) => api(request),
      }),
      `tool-admission: ${TOOL_ADMISSION_API_PATH}`,
    )
  })
}

/** 日志失败不能反过来影响响应：这里是最后一道，异常一律吞掉。 */
function warn(ctx: Context, error: unknown): void {
  try {
    const logger = (ctx as unknown as {
      logger?: (name: string) => { warn?: (message: string, ...args: unknown[]) => void }
    }).logger
    logger?.('tool-admission')?.warn?.('tool-admission: HTTP API 请求失败', error)
  } catch {
    // 忽略：日志不是响应的一部分。
  }
}

/**
 * 坏图判定：显式覆盖优先，否则用注册表公开的 `healthOf()`。
 *
 * 读侧已经公开了这个方法，HTTP 层只做字段折形；`healthOf` 不存在（例如单测里传的
 * 最小注册表桩）时退回"不提供 broken"，而不是让整张快照失败。
 */
function resolveBrokenOf(
  registry: Registry,
  options: InstallToolAdmissionHttpOptions,
): BrokenOf | undefined {
  if (options.brokenOf !== undefined) return options.brokenOf
  const healthOf = (registry as { healthOf?: (key: string) => GraphHealth }).healthOf
  if (typeof healthOf !== 'function') return undefined
  return (root) => toBrokenView(healthOf.call(registry, root))
}

/** `GraphHealth` → 面板字段；没坏就不给条目。 */
function toBrokenView(health: GraphHealth): BrokenView | undefined {
  if (!health.broken || health.reason === undefined) return undefined
  const detail = health.detail
  return {
    reason: health.reason,
    ...(detail?.cycle === undefined ? {} : { cycle: detail.cycle }),
    ...(detail?.level === undefined ? {} : { level: detail.level }),
    ...(detail?.include === undefined ? {} : { include: detail.include }),
    ...(detail?.exclude === undefined ? {} : { exclude: detail.exclude }),
  }
}
