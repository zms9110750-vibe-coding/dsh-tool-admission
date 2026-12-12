/**
 * 三处界面的注册决策，**不含 React**。
 *
 * 拆出来的唯一理由是「`showSwitcher === false` 时根本不注册
 * `conversation.input.overlay`」这件事要能被 `node --test` 直接断言：把组件当参数传进来，这里就只做
 * `slots.inject` / `slots.register` 的调用与顺序，不 import 任何 `.tsx`。
 *
 * 顺序是契约的一部分：
 * 1. `main` 与 `sidebar.panellist` **同步**注册，先于任何 await —— 面板不受开关、
 *    也不受探测失败影响；
 * 2. 之后才 await 探测，只有读到 `ui.showSwitcher !== false` 才注册切换器。
 *    读不到（失败/超时/老 Host）按 true 兜底，行为退回「注册 + 组件自我隐藏」。
 */

import type { UiView } from './protocol.js'
import { switcherEnabled } from './view.js'

/** 主面板 key 与侧栏入口 id：两者必须相等。 */
export const PANEL_ID = 'tool-admission'

/** 切换器在 `conversation.input.overlay` 里的条目 id。 */
export const SWITCHER_ID = `${PANEL_ID}.switcher`

/** 侧栏入口与切换器的排序；沿用现状。 */
export const SIDEBAR_ORDER = 40
export const SWITCHER_ORDER = 10

/** 槽位注册选项：只声明用到的字段。 */
export interface SlotOptions {
  readonly name: string
  readonly id?: string
  readonly key?: string
  readonly order?: number
  readonly label?: () => string
  readonly locale?: string
  readonly inject?: (...args: unknown[]) => Record<string, unknown>
}

/** 本插件用到的 slot 服务面。 */
export interface SlotsService {
  register(options: SlotOptions, component: unknown): () => void
  inject(owner: string, contribute: () => () => void): () => void
}

/** 三处界面的组件；由 `index.ts` 注入，保证本模块不依赖 React。 */
export interface SurfaceComponents {
  /** `main` 里打开的三栏面板。 */
  readonly panel: unknown
  /** 侧栏入口图标。 */
  readonly icon: unknown
  /** 输入区切换器。 */
  readonly switcher: unknown
}

/** 注册所需的全部静态输入。 */
export interface SurfaceOptions {
  readonly slots: SlotsService
  readonly components: SurfaceComponents
  /** locale 命名空间，面板与切换器都要声明。 */
  readonly namespace: string
  /** 侧栏入口的标题（每次渲染时取当前语言）。 */
  readonly title: () => string
  /** `main` 的注入面：store 与当前语言。 */
  readonly panelProps: () => Record<string, unknown>
  /** 切换器的注入面：store 与会话 id。 */
  readonly switcherProps: (sessionId: unknown) => Record<string, unknown>
}

/** 探测结果对切换器注册的影响；返回值只用于测试与日志。 */
export type SwitcherOutcome = 'registered' | 'skipped' | 'aborted'

/**
 * 注册面板与侧栏入口；同步、无条件。
 * @param options - 组件、槽位服务与注入面。
 */
export function registerPanels(options: SurfaceOptions): void {
  const { slots, components } = options
  slots.inject('main', () => slots.register({
    name: 'main',
    key: PANEL_ID,
    locale: options.namespace,
    inject: options.panelProps,
  }, components.panel))

  slots.inject('sidebar.panellist', () => slots.register({
    name: 'sidebar.panellist',
    id: PANEL_ID,
    order: SIDEBAR_ORDER,
    label: options.title,
    locale: options.namespace,
  }, components.icon))
}

/**
 * 读一次界面策略，只有开关没关掉才注册切换器。
 *
 * `showSwitcher === false` 时**连 `slots.inject` 都不调用** —— 不是注册后撤销：
 * 撤销会先挂一帧（快照没到时 `switcherVisible(null)` 为 true），切换器会闪一下，
 * 还会短暂把一个消费者挂到 store 的 2.5s 轮询上。
 * @param options - 组件、槽位服务与注入面。
 * @param probe - 读 `ui` 的探测；失败必须由它自己折成 null。
 * @param isDisposed - 插件是否已卸载；await 之后必须再问一次。
 * @returns 注册结果。
 */
export async function registerSwitcher(
  options: SurfaceOptions,
  probe: () => Promise<UiView | null>,
  isDisposed: () => boolean,
): Promise<SwitcherOutcome> {
  if (isDisposed()) return 'aborted'

  // 探测自己已经吞掉错误；这里再包一层，保证 apply 不会因为探测实现出错而 reject。
  let ui: UiView | null = null
  try {
    ui = await probe()
  } catch {
    ui = null
  }

  // await 期间插件可能被卸载；此时 ctx.effect 会抛 INACTIVE_EFFECT，先挡住。
  if (isDisposed()) return 'aborted'
  if (!switcherEnabled(ui)) return 'skipped'

  const { slots, components } = options
  slots.inject('conversation.input.overlay', () => slots.register({
    name: 'conversation.input.overlay',
    id: SWITCHER_ID,
    order: SWITCHER_ORDER,
    locale: options.namespace,
    inject: options.switcherProps,
  }, components.switcher))
  return 'registered'
}

/**
 * 三处界面的完整注册流程：面板先同步落地，再按探测结果决定切换器。
 * @param options - 组件、槽位服务与注入面。
 * @param probe - 读 `ui` 的探测。
 * @param isDisposed - 插件是否已卸载。
 * @returns 切换器的注册结果。
 */
export async function registerSurfaces(
  options: SurfaceOptions,
  probe: () => Promise<UiView | null>,
  isDisposed: () => boolean,
): Promise<SwitcherOutcome> {
  registerPanels(options)
  return await registerSwitcher(options, probe, isDisposed)
}
