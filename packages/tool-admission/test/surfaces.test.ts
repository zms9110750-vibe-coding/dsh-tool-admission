/**
 * 三处界面的注册决策（不渲染、不需要 DOM）。
 *
 * 这里守的是 A1 的核心契约：`ui.showSwitcher === false` 时**一次都不调用**
 * `slots.inject('conversation.input.overlay')`；面板与侧栏入口则必须在探测
 * resolve 之前就已经注册（不受开关、不受网络失败影响）。
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  PANEL_ID,
  SIDEBAR_ORDER,
  SWITCHER_ID,
  SWITCHER_ORDER,
  registerPanels,
  registerSurfaces,
} from '../src/client/surfaces.js'
import type { SlotsService, SurfaceOptions } from '../src/client/surfaces.js'
import type { UiView } from '../src/client/protocol.js'

interface RegisterCall {
  readonly name: string
  readonly id: string | undefined
  readonly order: number | undefined
  readonly component: unknown
  readonly inject: ((...args: unknown[]) => Record<string, unknown>) | undefined
}

interface InjectCall {
  readonly owner: string
}

/** 记录调用顺序的假槽位服务；`inject` 立即回调（模拟声明已存在）。 */
function fakeSlots(): {
  readonly slots: SlotsService
  readonly registers: RegisterCall[]
  readonly injects: InjectCall[]
} {
  const registers: RegisterCall[] = []
  const injects: InjectCall[] = []
  const slots: SlotsService = {
    register(options, component) {
      registers.push({
        name: options.name,
        id: options.id,
        order: options.order,
        component,
        inject: options.inject,
      })
      return () => {}
    },
    inject(owner, contribute) {
      injects.push({ owner })
      return contribute()
    },
  }
  return { slots, registers, injects }
}

function optionsOf(slots: SlotsService): SurfaceOptions {
  return {
    slots,
    components: { panel: 'PANEL', icon: 'ICON', switcher: 'SWITCHER' },
    namespace: 'tool-admission',
    title: () => '工具准入',
    panelProps: () => ({ store: 'STORE', getLocale: 'LOCALE' }),
    switcherProps: (sessionId) => ({ store: 'STORE', sessionId: String(sessionId) }),
  }
}

const names = (registers: readonly RegisterCall[]): string[] => registers.map(item => item.name)
const injectedOwners = (injects: readonly InjectCall[]): string[] => injects.map(item => item.owner)

test('面板与侧栏入口：同步注册，和切换器开关无关', () => {
  const { slots, registers, injects } = fakeSlots()
  registerPanels(optionsOf(slots))

  assert.deepEqual(names(registers), ['main', 'sidebar.panellist'])
  assert.deepEqual(injectedOwners(injects), ['main', 'sidebar.panellist'])
  assert.equal(registers[0]?.id, undefined)
  assert.equal(registers[1]?.id, PANEL_ID)
  assert.equal(registers[1]?.order, SIDEBAR_ORDER)
  assert.equal(registers[0]?.component, 'PANEL')
  assert.equal(registers[1]?.component, 'ICON')
  // 注入面原样挂在注册选项上；侧栏入口没有注入面。
  assert.deepEqual(registers[0]?.inject?.(), { store: 'STORE', getLocale: 'LOCALE' })
  assert.equal(registers[1]?.inject, undefined)
})

test('showSwitcher=false：根本不注册 conversation.input.overlay', async () => {
  const { slots, registers, injects } = fakeSlots()
  const outcome = await registerSurfaces(optionsOf(slots), async () => ({ showSwitcher: false }), () => false)

  assert.equal(outcome, 'skipped')
  assert.deepEqual(names(registers), ['main', 'sidebar.panellist'])
  assert.deepEqual(injectedOwners(injects), ['main', 'sidebar.panellist'])
  assert.equal(registers.some(item => item.name === 'conversation.input.overlay'), false)
  // 旧座位也必须彻底不再出现：迁移是替换，不是两处都注册。
  assert.equal(registers.some(item => item.name === 'conversation.input.left'), false)
})

test('showSwitcher=true：第三处按原样注册', async () => {
  const { slots, registers, injects } = fakeSlots()
  const outcome = await registerSurfaces(optionsOf(slots), async () => ({ showSwitcher: true }), () => false)

  assert.equal(outcome, 'registered')
  assert.deepEqual(names(registers), ['main', 'sidebar.panellist', 'conversation.input.overlay'])
  assert.deepEqual(injectedOwners(injects), ['main', 'sidebar.panellist', 'conversation.input.overlay'])
  const switcher = registers.find(item => item.name === 'conversation.input.overlay')
  assert.ok(switcher)
  assert.equal(switcher.id, SWITCHER_ID)
  assert.equal(switcher.order, SWITCHER_ORDER)
  assert.equal(switcher.component, 'SWITCHER')
  assert.deepEqual(switcher.inject?.('s1'), { store: 'STORE', sessionId: 's1' })
})

test('探测读不到（失败/超时/老 Host）：按 true 兜底照常注册', async () => {
  for (const probe of [
    async (): Promise<UiView | null> => null,
    async (): Promise<UiView | null> => ({}),
    async (): Promise<UiView | null> => { throw new Error('超时') },
  ]) {
    const { slots, registers } = fakeSlots()
    const outcome = await registerSurfaces(optionsOf(slots), probe, () => false)
    assert.equal(outcome, 'registered')
    assert.deepEqual(names(registers), ['main', 'sidebar.panellist', 'conversation.input.overlay'])
  }
})

test('await 之前面板已注册：探测悬而未决也不挡 main / sidebar', async () => {
  const { slots, registers } = fakeSlots()
  let release!: (ui: UiView | null) => void
  const gate = new Promise<UiView | null>((resolve) => { release = resolve })

  const pending = registerSurfaces(optionsOf(slots), () => gate, () => false)
  assert.deepEqual(names(registers), ['main', 'sidebar.panellist'], '面板不受探测影响')

  release({ showSwitcher: true })
  assert.equal(await pending, 'registered')
  assert.deepEqual(names(registers), ['main', 'sidebar.panellist', 'conversation.input.overlay'])
})

test('插件在探测期间被卸载：不再注册切换器，也不抛', async () => {
  const { slots, registers } = fakeSlots()
  let disposed = false
  let release!: (ui: UiView | null) => void
  const gate = new Promise<UiView | null>((resolve) => { release = resolve })

  const pending = registerSurfaces(optionsOf(slots), () => gate, () => disposed)
  disposed = true
  release({ showSwitcher: true })

  assert.equal(await pending, 'aborted')
  assert.deepEqual(names(registers), ['main', 'sidebar.panellist'])
})

test('已卸载时连探测都不发', async () => {
  const { slots, registers } = fakeSlots()
  let probed = false
  const outcome = await registerSurfaces(optionsOf(slots), async () => {
    probed = true
    return { showSwitcher: true }
  }, () => true)

  assert.equal(outcome, 'aborted')
  assert.equal(probed, false)
  // 面板仍然注册：卸载判定只挡切换器。
  assert.deepEqual(names(registers), ['main', 'sidebar.panellist'])
})
