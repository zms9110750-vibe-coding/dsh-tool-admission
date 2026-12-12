/**
 * 面板与切换器共用的唯一数据源。
 *
 * 设计取舍（已与需求方对齐）：
 * - 写**不乐观**：服务端拒绝时界面从未变过，唯一要回滚的是组件里的本地草稿；
 * - 写**串行**：每个写回全量快照，并发响应会互相覆盖；
 * - 轮询 `ping`：只比 revision，变了才拉 `snapshot`；
 * - 两个消费者分片：面板（无 session）读 `snapshot`；切换器（带 session）把
 *   `session` 交给这里，请求与写都带上它 —— 生效配置本身是会话覆盖 + 组默认。
 */

import type {
  ApiError, Envelope, PingData, RequestBody, RuleWriteData, RuleWriteRequest, RulesData, Snapshot,
  SubagentRuleView, WriteData, WriteRequest,
} from './protocol.js'
import { ENDPOINT_PATH } from './protocol.js'

/** 两次 ping 之间的间隔。 */
const PING_INTERVAL_MS = 2_500

/** 连续失败后的等待；封顶 30s。 */
const BACKOFF_MS = [2_000, 4_000, 8_000, 15_000, 30_000] as const

/** 一次写的失败现场。 */
export interface WriteError {
  /** 调用方给的标签，用来把错误内联到具体控件。 */
  readonly tag: string
  readonly error: ApiError
}

/** 对外快照；整体替换，引用稳定到下一次变化。 */
export interface StoreState {
  readonly snapshot: Snapshot | null
  readonly status: 'idle' | 'loading' | 'ready' | 'error'
  /** 致命错误：`snapshot` 为空时整块错误态；有数据时作为顶部提示。 */
  readonly error: ApiError | null
  /** 轮询链路健康度。 */
  readonly link: 'ok' | 'down'
  readonly revision: number
  /** 正在进行的写（按标签），控件据此禁用。 */
  readonly pending: readonly string[]
  readonly writeError: WriteError | null
  /**
   * 子代理规则；`null` = 还没拉过。
   *
   * 单独一片，**不放进 `snapshot`**：Host 把规则单列成 `rules` op，快照里没有它们，
   * 所以轮询换 revision 也带不出规则。面板切到规则标签时显式拉，写完用回包替换。
   */
  readonly rules: readonly SubagentRuleView[] | null
}

const INITIAL: StoreState = {
  snapshot: null,
  status: 'idle',
  error: null,
  link: 'ok',
  revision: -1,
  pending: [],
  writeError: null,
  rules: null,
}

/** 传输/服务端错误都折成 `ApiError`；`network` 是客户端独有的码。 */
function toApiError(error: unknown): ApiError {
  if (isApiError(error)) return error
  return { code: 'network', message: 'network' }
}

function isApiError(value: unknown): value is ApiError {
  return typeof value === 'object' && value !== null
    && typeof (value as { code?: unknown }).code === 'string'
    && typeof (value as { message?: unknown }).message === 'string'
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** 一个可订阅的 store；`getSnapshot` 对同一时刻恒返回同一引用。 */
export class AdmissionStore {
  private state: StoreState = INITIAL
  private readonly listeners = new Set<() => void>()
  private readonly consumers = new Map<number, string | undefined>()
  private consumerSeq = 0
  private timer: number | undefined
  private failures = 0
  private queue: Promise<unknown> = Promise.resolve()
  private readonly controllers = new Set<AbortController>()
  private loadToken = 0
  private disposed = false
  private readonly onVisibility = (): void => {
    if (this.disposed) return
    if (this.canPoll()) {
      this.failures = 0
      this.arm(0)
    } else {
      this.clearTimer()
    }
  }

  /** 当前请求该带哪个 `session`（切换器挂载时才有）。 */
  private get session(): string | undefined {
    for (const session of this.consumers.values()) if (session !== undefined) return session
    return undefined
  }

  getSnapshot = (): StoreState => this.state

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener)
    return () => { this.listeners.delete(listener) }
  }

  private publish(patch: Partial<StoreState>): void {
    this.state = { ...this.state, ...patch }
    for (const listener of this.listeners) listener()
  }

  /**
   * 挂一个消费者；返回卸载函数。
   * @param session - 会话 id；面板不传，切换器传。首挂或会话变化会立刻拉一次快照。
   */
  attach(session?: string): () => void {
    const before = this.session
    const id = ++this.consumerSeq
    this.consumers.set(id, session)
    if (this.consumers.size === 1) {
      document.addEventListener('visibilitychange', this.onVisibility)
      this.failures = 0
      void this.refresh()
      this.arm(PING_INTERVAL_MS)
    } else if (before !== this.session) {
      void this.refresh()
    }
    return () => {
      if (!this.consumers.has(id)) return
      const was = this.session
      this.consumers.delete(id)
      if (this.consumers.size === 0) {
        this.clearTimer()
        document.removeEventListener('visibilitychange', this.onVisibility)
      } else if (was !== this.session) {
        // 会话视角变了：回包要跟着换（写与快照都带 session）。
        void this.refresh()
      }
    }
  }

  /** 拉全量快照；并发调用合并到同一次在途请求。 */
  refresh = async (): Promise<void> => {
    if (this.disposed) return
    const token = ++this.loadToken
    if (this.state.snapshot === null) this.publish({ status: 'loading' })
    try {
      const snapshot = await this.post<Snapshot>({
        op: 'snapshot',
        ...(this.session === undefined ? {} : { session: this.session }),
      })
      if (token !== this.loadToken) return
      this.failures = 0
      this.publish({
        snapshot,
        status: 'ready',
        error: null,
        link: 'ok',
        revision: snapshot.revision,
      })
    } catch (error) {
      if (token !== this.loadToken) return
      const apiError = toApiError(error)
      this.publish({
        ...(this.state.snapshot === null ? { status: 'error' as const } : {}),
        error: apiError,
        link: 'down',
      })
    }
  }

  /**
   * 发一次写；失败时把错误留在 `writeError` 并返回 null。
   * @param request - 写请求。
   * @param tag - 控件标签，用于禁用与内联错误。
   */
  write(request: WriteRequest, tag: string): Promise<WriteData | null> {
    if (this.state.pending.includes(tag)) return Promise.resolve(null)
    this.publish({ pending: [...this.state.pending, tag], writeError: null })
    const body: RequestBody = {
      ...request,
      ...(this.session === undefined ? {} : { session: this.session }),
    }
    const task = this.queue.then(async (): Promise<WriteData | null> => {
      try {
        const data = await this.post<WriteData>(body)
        this.publish({
          snapshot: data.snapshot,
          status: 'ready',
          error: null,
          link: 'ok',
          revision: data.snapshot.revision,
        })
        return data
      } catch (error) {
        this.publish({ writeError: { tag, error: toApiError(error) } })
        return null
      } finally {
        this.publish({ pending: this.state.pending.filter(item => item !== tag) })
      }
    })
    this.queue = task
    return task
  }

  /**
   * 拉一次子代理规则。
   *
   * 规则不在快照里，`ping` 只看 revision 也带不出它们，所以这是**唯一**的读入口：
   * 面板切到规则标签、点刷新时调用。失败保留上一份，只报链路/错误，不清空列表。
   */
  refreshRules = async (): Promise<void> => {
    if (this.disposed) return
    try {
      const data = await this.post<RulesData>({ op: 'rules' })
      this.publish({ rules: data.rules, link: 'ok' })
    } catch (error) {
      this.publish({ link: 'down', error: toApiError(error) })
    }
  }

  /**
   * 规则写：与 {@link write} 共用队列、`pending` 与 `writeError`，但**只替换 rules 切片**。
   *
   * 不能复用 {@link write}：规则 op 的回包是 `{ rule, rules }`，没有 `snapshot`，
   * 而那条路要靠 `data.snapshot.revision` 更新状态。也不带 `session`——Host 的
   * 规则写请求是 `strictObject`，多一个字段就 400。
   * @param request - `addRule` 或 `removeRule`。
   * @param tag - 控件标签，用于禁用与内联错误。
   */
  writeRule(request: RuleWriteRequest, tag: string): Promise<RuleWriteData | null> {
    if (this.state.pending.includes(tag)) return Promise.resolve(null)
    this.publish({ pending: [...this.state.pending, tag], writeError: null })
    const task = this.queue.then(async (): Promise<RuleWriteData | null> => {
      try {
        const data = await this.post<RuleWriteData>(request)
        this.publish({ rules: data.rules, link: 'ok' })
        return data
      } catch (error) {
        this.publish({ writeError: { tag, error: toApiError(error) } })
        return null
      } finally {
        this.publish({ pending: this.state.pending.filter(item => item !== tag) })
      }
    })
    this.queue = task
    return task
  }

  /** 关掉最后一次写错误的提示。 */
  clearWriteError(): void {
    if (this.state.writeError !== null) this.publish({ writeError: null })
  }

  /** 停掉定时器、监听与在途请求。插件卸载时调用。 */
  dispose(): void {
    if (this.disposed) return
    this.disposed = true
    this.clearTimer()
    document.removeEventListener('visibilitychange', this.onVisibility)
    for (const controller of this.controllers) controller.abort()
    this.controllers.clear()
    this.listeners.clear()
    this.consumers.clear()
  }

  // ── 轮询 ────────────────────────────────────────────────────────────────

  private canPoll(): boolean {
    return !this.disposed
      && this.consumers.size > 0
      && typeof document !== 'undefined'
      && document.visibilityState === 'visible'
  }

  private clearTimer(): void {
    if (this.timer !== undefined) {
      window.clearTimeout(this.timer)
      this.timer = undefined
    }
  }

  private arm(delay: number): void {
    if (!this.canPoll()) return
    this.clearTimer()
    this.timer = window.setTimeout(() => { void this.tick() }, delay)
  }

  private async tick(): Promise<void> {
    this.timer = undefined
    if (!this.canPoll()) return
    try {
      const data = await this.post<PingData>({ op: 'ping', revision: Math.max(0, this.state.revision) })
      this.failures = 0
      if (data.changed) {
        await this.refresh()
      } else if (this.state.link !== 'ok') {
        this.publish({ link: 'ok', error: null })
      }
      this.arm(PING_INTERVAL_MS)
    } catch (error) {
      this.failures += 1
      this.publish({
        link: 'down',
        ...(this.state.snapshot === null ? { status: 'error' as const } : {}),
        error: toApiError(error),
      })
      this.arm(BACKOFF_MS[Math.min(this.failures, BACKOFF_MS.length) - 1] ?? BACKOFF_MS[BACKOFF_MS.length - 1])
    }
  }

  // ── 传输 ────────────────────────────────────────────────────────────────

  private async post<T>(body: RequestBody): Promise<T> {
    const controller = new AbortController()
    this.controllers.add(controller)
    try {
      const response = await fetch(ENDPOINT_PATH, {
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
        signal: controller.signal,
      })
      const text = await response.text()
      let parsed: unknown
      try {
        parsed = text === '' ? null : JSON.parse(text)
      } catch {
        throw { code: response.ok ? 'internal' : 'network', message: `HTTP ${response.status}` } satisfies ApiError
      }
      if (!isRecord(parsed) || typeof parsed.ok !== 'boolean') {
        throw {
          code: response.ok ? 'internal' : 'network',
          message: `HTTP ${response.status}`,
        } satisfies ApiError
      }
      const envelope = parsed as unknown as Envelope<T>
      if (!envelope.ok) throw envelope.error
      return envelope.data
    } finally {
      this.controllers.delete(controller)
    }
  }
}
