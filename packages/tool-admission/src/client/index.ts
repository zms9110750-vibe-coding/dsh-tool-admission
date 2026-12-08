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
 * - `conversation.input.left`：输入区里、权限/计划之后的切换器。
 */

import type { AdmissionStore } from './store'
import { AdmissionStore as Store } from './store'
import { NS, en, zh } from './locales'
import type { T } from './locales'
import { PanelIcon } from './panel/PanelIcon'
import { SessionSwitcher } from './panel/Switcher'
import { ToolAdmissionPanel } from './panel/ToolAdmissionPanel'

/** 主面板 key 与侧栏入口 id：两者必须相等。 */
export const PANEL_ID = 'tool-admission'

/** 需要的宿主服务：槽位与文案。 */
export const inject = ['slots', 'locale']

/** 槽位注册选项：只声明用到的字段。 */
interface SlotOptions {
  readonly name: string
  readonly id?: string
  readonly key?: string
  readonly order?: number
  readonly label?: () => string
  readonly locale?: string
  readonly inject?: (...args: unknown[]) => Record<string, unknown>
}

/** 本插件用到的 slot 服务面。 */
interface SlotsService {
  register(options: SlotOptions, component: unknown): () => void
  inject(owner: string, contribute: () => () => void): () => void
}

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
 * 注册面板、侧栏入口与切换器。
 * @param ctx - 浏览器插件上下文。
 */
export function apply(ctx: ClientContext): void {
  ctx.effect(() => ctx.locale.register(NS, { zh, en }), 'tool-admission: dictionaries')

  const t = ctx.locale.bind(NS)
  const getLocale = (): string => ctx.locale.getLocale().active
  const store: AdmissionStore = new Store()
  ctx.effect(() => () => { store.dispose() }, 'tool-admission: store')

  ctx.slots.inject('main', () => ctx.slots.register({
    name: 'main',
    key: PANEL_ID,
    locale: NS,
    inject: () => ({ store, getLocale }),
  }, ToolAdmissionPanel))

  ctx.slots.inject('sidebar.panellist', () => ctx.slots.register({
    name: 'sidebar.panellist',
    id: PANEL_ID,
    order: 40,
    label: () => t('panel.title'),
    locale: NS,
  }, PanelIcon))

  ctx.slots.inject('conversation.input.left', () => ctx.slots.register({
    name: 'conversation.input.left',
    id: `${PANEL_ID}.switcher`,
    order: 10,
    locale: NS,
    inject: (sessionId: unknown) => ({ store, sessionId: String(sessionId) }),
  }, SessionSwitcher))
}
