/**
 * 浏览器半端入口：注册三处界面、挂一份 locale、持一个 store。
 *
 * 平台契约（与 `@deepseek-ai/dsh-client-ui-plugin-manager` 同形）：
 * 产物只是 `window.__ModuleLoader__.load({id, factory})`，工厂返回
 * `{ inject, apply }`；`ctx.slots.inject(ownerKey, () => register(...))` 的注册
 * 随所有者声明折叠而撤销。`dsh.client.immediately` 让本模块在页面启动时就物化。
 *
 * 三处界面：
 * - `main` 的 `tool-admission`：三栏面板；
 * - `sidebar.panellist` 的 `tool-admission`：侧栏入口（id 必须等于主面板 key）；
 * - `conversation.input.overlay`：输入框卡片左外侧、贴卡片底边的切换器（卡片内部
 *   的浮层座位，用 `position: absolute` 相对卡片定位）。
 *
 * 切换器是 **A1：开关关掉就根本不注册**，不是「注册了再渲染 null」（A3）。浏览器
 * 侧拿不到行配置，所以 `apply` 先 await 一次只读的 `{op:'ui'}`（见 `probe.ts`），
 * 读到 `ui.showSwitcher === false` 就跳过第三处注册；失败/超时一律按 true 兜底。
 *
 * 为什么 `apply` 是 async、以及代价：cordis 的 fiber 在 `apply` 返回前保持
 * LOADING，web boot 的 `entries.start()` 会 `await loader.await()`，后者等的是
 * `fiber.inertia`（即本函数的 Promise）。所以这次探测的耗时是**整个首屏**的
 * 耗时，不只是切换器出现的时机。因此：只读、只回 `{ ui }`、600ms 硬上限、
 * 探测失败绝不 reject；面板与侧栏入口在 await 之前同步注册，不受它影响。
 */

import type { AdmissionStore } from './store'
import { AdmissionStore as Store } from './store'
import { injectStyles } from './styles'
import { NS, en, zh } from './locales'
import type { T } from './locales'
import type { SlotsService } from './surfaces'
import { PanelIcon } from './panel/PanelIcon'
import { SessionSwitcher } from './panel/Switcher'
import { ToolAdmissionPanel } from './panel/ToolAdmissionPanel'
import { SWITCHER_PROBE_TIMEOUT_MS, probeUi } from './probe'
import { registerSurfaces } from './surfaces'

export type { SlotsService, SlotOptions } from './surfaces'
export { PANEL_ID, SWITCHER_ID } from './surfaces'

/** 需要的宿主服务：槽位与文案。 */
export const inject = ['slots', 'locale']

/** 本插件用到的 locale 服务面。 */
interface LocaleService {
  register(namespace: string, dictionaries: Record<string, Record<string, string>>): () => void
  bind(namespace: string): T
  getLocale(): { readonly active: string }
}

/** 客户端根上下文：只取要用的三个能力，避免依赖未随装的类型包。 */
export interface ClientContext {
  readonly slots: SlotsService
  readonly locale: LocaleService
  effect(run: () => () => void, label?: string): void
}

/**
 * 注册面板、侧栏入口，并按 Host 的界面策略决定要不要注册切换器。
 *
 * 永不 reject：面板/侧栏是同步注册（与开关无关），切换器那一步的探测失败由
 * `registerSwitcher` 折成「按 true 兜底」。若面板注册本身抛错，那是编程错误，
 * 应该大声失败 —— 与改造前一致。
 * @param ctx - 浏览器插件上下文。
 * @returns 在切换器的注册决策完成之后 resolve。
 */
export function apply(ctx: ClientContext): Promise<void> {
  ctx.effect(() => ctx.locale.register(NS, { zh, en }), 'tool-admission: dictionaries')

  // 样式先落地：下面 registerPanels 是同步注册，组件首帧就得有样式。只有这一处
  // 注入，面板与切换器共用同一份 `<style>`（在 head，不在聊天栏里）；卸载即移除。
  ctx.effect(() => injectStyles(), 'tool-admission: styles')

  const t = ctx.locale.bind(NS)
  const getLocale = (): string => ctx.locale.getLocale().active
  const store: AdmissionStore = new Store()
  ctx.effect(() => () => { store.dispose() }, 'tool-admission: store')

  let disposed = false
  ctx.effect(() => () => { disposed = true }, 'tool-admission: switcher gate')

  // 插件卸载时把还在途的探测取消掉；apply 仍在 await，disposed 会挡住注册。
  const abort = new AbortController()
  ctx.effect(() => () => { abort.abort() }, 'tool-admission: switcher probe')

  return registerSurfaces({
    slots: ctx.slots,
    components: {
      panel: ToolAdmissionPanel,
      icon: PanelIcon,
      switcher: SessionSwitcher,
    },
    namespace: NS,
    title: () => t('panel.title'),
    panelProps: () => ({ store, getLocale }),
    switcherProps: (sessionId) => ({ store, sessionId: String(sessionId) }),
  }, () => probeUi(SWITCHER_PROBE_TIMEOUT_MS, abort.signal), () => disposed)
    .then(() => undefined)
}
