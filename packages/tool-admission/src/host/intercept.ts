/**
 * 执行期拦截的挂载层：pre-execute 主闸 + guard 兜底。
 * 只负责"这一层拦不拦"，判定与话术都属于 checker；不碰存储、UI、注册表。
 */

import { joinMessages, type MessagePart } from './messages.js'

/** 效应释放器。cordis 的 `ctx.on` / `ctx.tools.guard` 都返回它。 */
export type Disposer = () => void

/** 与管线一致的四种表态。`info` 只进结构化投影，不进模型内容。 */
export type PreToolDecision =
  | { kind: 'allow' }
  | { kind: 'deny'; reason: string; info?: Record<string, unknown> }
  | { kind: 'cancel' }
  | { kind: 'ask'; reason?: string; displayReason?: Record<string, string> }

export interface MinimalLogger {
  warn?(message: string, ...args: unknown[]): void
}

/** `exec` 上本层真用得上的字段；其余一概不碰，避免把这里绑死在管线内部形状上。 */
export interface MinimalToolExec {
  readonly name?: string
  readonly tool?: { readonly name?: string }
  readonly toolName?: string
  readonly agent?: { readonly session?: { readonly id?: string } }
}

export type PreExecuteHandler = (
  exec: MinimalToolExec,
  next?: () => Promise<PreToolDecision>,
) => Promise<PreToolDecision | undefined>

export type ToolGuardHandler = (exec: MinimalToolExec) => string | undefined

/**
 * ctx 的最小面：只声明这里用到的两处能力和可选日志。
 * `next` 在真管线里总是存在，声明成可选是为了覆盖"没有后续可交"的退化形态。
 */
export interface MinimalCtx {
  on(
    event: 'tools/pre-execute',
    handler: PreExecuteHandler,
    options?: { prepend?: boolean },
  ): Disposer
  tools: { guard(handler: ToolGuardHandler): Disposer }
  logger?(name: string): MinimalLogger
}

/** 判定输入。`sessionId` 缺失表示拿不到会话（编程式调用），由 checker 自行决定怎么处理。 */
export interface AdmissionInput {
  sessionId?: string
  tool: string
}

export interface AdmissionChecker {
  /** 返回拦下的配置与话术；空数组 = 不表态。异步，允许查存储。 */
  check(input: AdmissionInput): Promise<MessagePart[]>
  /** 同步快照，只给必须同步的 guard 用；没实现就表示 guard 这层不表态。 */
  checkSync?(input: AdmissionInput): MessagePart[]
}

export interface InterceptOptions {
  fallbackMessage: string
}

/**
 * 工具名：真管线里就是 `exec.name`（`ToolExecution.name`，pipeline 内部直接读 `exec.name`）。
 * `tool.name` / `toolName` 只是兼容外部或测试传入的其它形状。
 */
function readToolName(exec: MinimalToolExec): string | undefined {
  return exec.name ?? exec.tool?.name ?? exec.toolName
}

/** 会话 id：真管线里是 `exec.agent.session.id`；没有 agent 的编程式调用取不到，属正常缺失。 */
function readSessionId(exec: MinimalToolExec): string | undefined {
  return exec.agent?.session?.id
}

export function installInterception(
  ctx: MinimalCtx,
  checker: AdmissionChecker,
  options: InterceptOptions,
): Disposer {
  /** 记一笔但绝不外抛：日志本身失败也不能影响判定走向。 */
  const logFailure = (message: string, error: unknown): void => {
    try {
      ctx.logger?.('tool-admission')?.warn?.(message, error)
    } catch {
      // 吞掉：失败的失败方向同样是不干涉。
    }
  }

  const parse = (exec: MinimalToolExec): AdmissionInput | undefined => {
    const tool = readToolName(exec)
    if (tool === undefined || tool === '') return undefined
    return { tool, sessionId: readSessionId(exec) }
  }

  const reason = (parts: ReadonlyArray<MessagePart>, tool: string): string =>
    joinMessages(parts, tool, options.fallbackMessage)

  // 主闸：prepend 抢到已注册监听器之前，deny 不弹审批、不进 guard、不跑工具体。
  const offPre = ctx.on(
    'tools/pre-execute',
    async (exec, next) => {
      try {
        const input = parse(exec)
        // 没有工具名就无从按名判定：按"失败方向不干涉"交还后续监听器，而不是拿空名去查。
        if (input === undefined) return await next?.()
        const parts = await checker.check(input)
        // 空数组 = 不表态。真管线的是否决式 waterfall：不调 next() 且返回 undefined 会让它拿到
        // undefined 决策并在 `gate.kind` 上抛错，所以这里必须显式把决定权交回去。
        if (parts.length === 0) return await next?.()
        return { kind: 'deny', reason: reason(parts, input.tool) }
      } catch (error) {
        // 会议约束：判定失败一律不表态。抛出去会把整次调用变成工具故障，比不拦更糟。
        logFailure('admission check failed; letting the call through', error)
        return await next?.()
      }
    },
    { prepend: true },
  )

  // 兜底闸：guard 必须同步，只能读 checkSync 的快照；它拦住"别人把我们的 deny 改回 allow"。
  const offGuard = ctx.tools.guard((exec) => {
    try {
      const input = parse(exec)
      if (input === undefined) return undefined
      const checkSync = checker.checkSync
      if (checkSync === undefined) return undefined
      const parts = checkSync(input)
      if (!Array.isArray(parts) || parts.length === 0) return undefined
      return reason(parts, input.tool)
    } catch (error) {
      logFailure('admission sync check failed in guard; letting the call through', error)
      return undefined
    }
  })

  let disposed = false
  return () => {
    if (disposed) return
    disposed = true
    offPre()
    offGuard()
  }
}
