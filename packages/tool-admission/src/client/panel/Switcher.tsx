/**
 * 会话切换器：输入框卡片左外侧、贴卡片底边的 40×40 开关。
 *
 * 座位是 `conversation.input.overlay`。它在宿主里不是卡片的直接子节点，而是
 * `div[data-composer-card]`（`position: relative`）下面一个零高、绝对定位的
 * `div[data-composer-overlay]`（`inset: 0 0 auto; height: 0`）的子节点。所以：
 * - 水平用 `left: -46px`（锚点左边缘 = 卡片左边缘，卡片无左右 padding）+ 40 宽，
 *   开关右边缘距卡片左边缘 6px；
 * - 垂直不能写 `bottom: 0`（那会落在零高锚点的底边 = 卡片**顶**边），改成由
 *   `ResizeObserver` 观察卡片高度写 `--ta-card-h`，用
 *   `top: calc(var(--ta-card-h) - 40px)` 贴卡片底边；
 * - 卡片元素用 `closest('[data-composer-card]')` 从自己的节点取；取不到就退化为
 *   `top: 0` 并留一条 warn，不抛。
 *
 * 菜单 portal 到 `document.body` + `position: fixed`：composer 座位带
 * `will-change: transform`，是 fixed 后代的包含块，不 portal 会被定位到卡片上。
 * 菜单宽度是 `max-content`（谁最宽听谁的），上限由 `placeMenu()` 按开关矩形与对话列
 * 左边缘算，开菜单时量一次、开着期间 resize 重量。
 *
 * 只列用户组的候选配置 + 第一项「未启用」；没有标题、说明、不可点提示行。
 * 当前会话**整体豁免**时第一项改叫「整体豁免」并保持选中——豁免会话不套任何
 * 配置，说成"未启用"会误导（线上两者都是 `active: []`，靠 `snapshot.exempt` 区分）。
 * 切换失败：菜单保持展开、原状态不变，错误只走面板的文字（这里不加）。
 */

import * as React from 'react'
import { createPortal } from 'react-dom'
import type { AdmissionStore } from '../store'
import type { T } from '../locales'
import { USER_GROUP, switcherVisible } from '../view'
import { isExemptView } from '../session-scope'
import type { MenuPlacement } from '../menu-placement'
import { placeMenu } from '../menu-placement'
import { useStoreState } from '../ui'
import { PanelIcon } from './PanelIcon'

/** 承载卡片的宿主元素；卡片是 `position: relative`，overlay 锚点是它零高的绝对子节点。 */
const CARD_SELECTOR = '[data-composer-card]'

/** 对话滚动列：菜单宽度不越过它的左边缘，就不会压到侧栏。 */
const COLUMN_SELECTOR = '[data-conversation-scroll]'

interface SwitcherProps {
  readonly t: T
  readonly store: AdmissionStore
  readonly sessionId: string
}

/** 菜单里的一行；全部可点。 */
interface MenuRow {
  readonly key: string
  readonly name: string | null
  readonly label: string
  readonly checked: boolean
}

/**
 * 开关的垂直锚：还没量到卡片（挂载后第一帧）时先藏起来，避免在卡片顶边闪一下；
 * 量到高度才贴卡片底边；拿不到卡片元素时按约定退化为贴锚点（top: 0）并保持可见。
 */
type CardAnchor =
  | { readonly kind: 'pending' }
  | { readonly kind: 'height'; readonly value: number }
  | { readonly kind: 'missing' }

export function SessionSwitcher(props: SwitcherProps): unknown {
  const { t, store, sessionId } = props
  const state = useStoreState(store)
  const [open, setOpen] = React.useState(false)
  const [anchor, setAnchor] = React.useState<CardAnchor>({ kind: 'pending' })
  const [placement, setPlacement] = React.useState<MenuPlacement | null>(null)
  const [focusIndex, setFocusIndex] = React.useState(0)
  const rootRef = React.useRef<HTMLElement | null>(null)
  const buttonRef = React.useRef<HTMLElement | null>(null)
  const popRef = React.useRef<HTMLElement | null>(null)
  const warnedRef = React.useRef(false)

  // 开关关掉之后必须真的 detach：否则一个看不见的消费者会一直 2.5s ping 一次。
  const visible = switcherVisible(state.snapshot)
  React.useEffect(() => (visible ? store.attach(sessionId) : undefined), [store, sessionId, visible])
  React.useEffect(() => { if (!visible) setOpen(false) }, [visible])

  // 跟着卡片高度走：ResizeObserver 观察卡片（草稿长高、附件换行都会改变高度）。
  React.useEffect(() => {
    if (!visible) return
    const root = rootRef.current
    const card = root === null ? null : root.closest(CARD_SELECTOR)
    if (card === null) {
      if (!warnedRef.current) {
        warnedRef.current = true
        console.warn('[tool-admission] composer card not found; switcher falls back to top: 0')
      }
      setAnchor({ kind: 'missing' })
      return
    }
    const read = (): void => {
      const height = card.getBoundingClientRect().height
      if (height <= 0) return
      setAnchor(previous => (previous.kind === 'height' && previous.value === height
        ? previous
        : { kind: 'height', value: height }))
    }
    read()
    const observer = new ResizeObserver(read)
    observer.observe(card)
    return () => { observer.disconnect() }
  }, [visible])

  // 菜单开着时：量一次并跟 resize 重量（位置与宽度上限都来自按钮矩形）。
  React.useEffect(() => {
    if (!open) return
    const sync = (): void => {
      const button = buttonRef.current
      if (button === null) return
      const rect = button.getBoundingClientRect()
      // 未布局（隐藏/零尺寸）时别定位，保持 visibility: hidden。
      if (rect.width <= 0 || rect.height <= 0) return
      const root = rootRef.current
      const column = root === null ? null : root.closest(COLUMN_SELECTOR)
      const columnLeft = column === null ? 0 : column.getBoundingClientRect().left
      setPlacement(placeMenu(rect, columnLeft, {
        width: document.documentElement.clientWidth,
        height: document.documentElement.clientHeight,
      }))
    }
    sync()
    window.addEventListener('resize', sync)
    return () => { window.removeEventListener('resize', sync) }
  }, [open])

  // 打开时把焦点放到当前选中项（读的是菜单自己的 DOM）。
  React.useEffect(() => {
    if (!open) return
    const rows = menuItems(popRef.current)
    if (rows.length === 0) return
    const checked = rows.findIndex(item => item.getAttribute('aria-checked') === 'true')
    const index = checked >= 0 ? checked : 0
    setFocusIndex(index)
    rows[index]?.focus()
  }, [open])

  // 点菜单/开关以外关闭；Esc 关闭并把焦点还给开关。capture 监听不 stopPropagation，
  // 输入框自己的 Esc 行为照旧。
  React.useEffect(() => {
    if (!open) return
    const onPointerDown = (event: Event): void => {
      const target = event.target as Node | null
      if (target === null) return
      if (popRef.current?.contains(target) === true || buttonRef.current?.contains(target) === true) return
      setOpen(false)
    }
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key !== 'Escape') return
      setOpen(false)
      buttonRef.current?.focus()
    }
    document.addEventListener('mousedown', onPointerDown, true)
    document.addEventListener('keydown', onKeyDown, true)
    return () => {
      document.removeEventListener('mousedown', onPointerDown, true)
      document.removeEventListener('keydown', onKeyDown, true)
    }
  }, [open])

  // 开关关掉：不渲染任何东西，且上面的 effect 已经把消费者退掉了。
  if (!visible) return null

  const snapshot = state.snapshot
  // 注册给 DSH 的配置在 DSH 自己的权限下拉里，这里不再列：同一个会话的权限只该有一个入口。
  // 但注入层没起来（DSH 没组合权限服务、合表失败）时不能藏——那边没有、这边也没有，等于凭空消失。
  // 只过滤菜单，不动 Host 的 candidates——左栏的候选开关还要按原值显示。
  const injected = snapshot?.dshPresets?.ready !== false
  const registered = new Set(
    injected
      ? (snapshot?.configs ?? []).filter(config => config.dshPreset !== undefined).map(config => config.key)
      : [],
  )
  const candidates = (snapshot?.candidates ?? [])
    .filter(candidate => candidate.group === USER_GROUP)
    .filter(candidate => !registered.has(`${candidate.group}/${candidate.name}`))
  const activeKey = snapshot?.active.find(item => item.group === USER_GROUP)?.config.key ?? null
  const active = candidates.find(candidate => `${candidate.group}/${candidate.name}` === activeKey) ?? null
  // 当前生效的是已注册给 DSH 的配置：它已经从菜单里过滤掉了，这里再让它"看起来是未启用"
  // 就是错的（而且点哪个都不会生效——判定已由 DSH 权限项接管）。所以整个开关变只读。
  const pinned = activeKey !== null && registered.has(activeKey)
  // 豁免会话里"没有生效配置"不是"未启用"：它根本没套任何配置（组默认也不套）。
  // 两者在线上都是 `active: []`，只有 `snapshot.exempt` 能区分。
  const exempt = isExemptView(snapshot)
  const noneLabel = exempt ? t('switcher.exempt') : t('switcher.none')
  const label = pinned ? t('switcher.pinned') : active === null ? noneLabel : active.display

  const rows: MenuRow[] = [
    { key: '__off', name: null, label: noneLabel, checked: activeKey === null },
    ...candidates.map(candidate => ({
      key: candidate.name,
      name: candidate.name,
      label: candidate.display,
      checked: `${candidate.group}/${candidate.name}` === activeKey,
    })),
  ]

  const toggle = (): void => { setOpen(previous => !previous) }

  const closeAndRefocus = (): void => {
    setOpen(false)
    buttonRef.current?.focus()
  }

  const choose = async (name: string | null): Promise<void> => {
    // 「整体豁免」这一行是**已经选中**的：Host 的 `setActive(session, user, null)`
    // 会顺手清掉豁免（让会话回落到组默认），所以点了它必须什么都不发，否则
    // 用户点一下"当前项"就把子代理从豁免变成受管。
    if (exempt && name === null) {
      closeAndRefocus()
      return
    }
    const done = await store.write({ op: 'setActive', group: USER_GROUP, name }, 'switcher.active')
    // 失败：菜单保持展开、原状态不变；错误提示走面板，这里不加任何文字。
    if (done === null) return
    closeAndRefocus()
  }

  const onMenuKeyDown = (event: { key: string; preventDefault: () => void }): void => {
    const items = menuItems(popRef.current)
    if (items.length === 0) return
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault()
      const delta = event.key === 'ArrowDown' ? 1 : -1
      const next = (focusIndex + delta + items.length) % items.length
      setFocusIndex(next)
      items[next]?.focus()
      return
    }
    if (event.key === 'Home' || event.key === 'End') {
      event.preventDefault()
      const next = event.key === 'Home' ? 0 : items.length - 1
      setFocusIndex(next)
      items[next]?.focus()
    }
  }

  const menu = rows.map((row, index) => React.createElement('button', {
    key: row.key,
    type: 'button',
    className: 'ta-sw-item',
    role: 'menuitemradio',
    'aria-checked': row.checked,
    tabIndex: index === focusIndex ? 0 : -1,
    onFocus: () => { setFocusIndex(index) },
    onClick: () => { void choose(row.name) },
  },
  React.createElement('span', { className: 'ta-sw-tick', 'aria-hidden': true }, row.checked ? '✓' : ''),
  React.createElement('span', { className: 'ta-sw-item-name' }, row.label),
  ))

  const popover = open
    ? createPortal(
      React.createElement('div', {
        className: 'ta-sw-pop',
        ref: (element: HTMLElement | null) => { popRef.current = element },
        role: 'menu',
        onKeyDown: onMenuKeyDown,
        style: placement === null
          ? { visibility: 'hidden' as const }
          : {
            right: `${placement.right}px`,
            bottom: `${placement.bottom}px`,
            maxWidth: `${placement.maxWidth}px`,
          },
      }, menu),
      document.body,
    )
    : null

  const rootClass = anchor.kind === 'height'
    ? 'ta-switcher anchored'
    : anchor.kind === 'pending' ? 'ta-switcher pending' : 'ta-switcher'

  return React.createElement('span', {
    ref: (element: HTMLElement | null) => { rootRef.current = element },
    className: rootClass,
    ...(anchor.kind === 'height' ? { style: { '--ta-card-h': `${anchor.value}px` } } : {}),
  },
  React.createElement('button', {
    type: 'button',
    ref: (element: HTMLElement | null) => { buttonRef.current = element },
    className: pinned ? 'ta-sw-btn pinned' : 'ta-sw-btn',
    'aria-haspopup': 'menu',
    'aria-expanded': pinned ? false : open,
    'aria-disabled': pinned ? true : undefined,
    'aria-label': t('switcher.current', { name: label }),
    title: pinned ? t('switcher.pinnedHint') : t('switcher.current', { name: label }),
    // 生效项由 DSH 权限接管时，这里的切换不会生效：不弹菜单，免得给一个假控件。
    onClick: pinned ? undefined : toggle,
  },
  React.createElement(PanelIcon, { size: 18 }),
  ),
  popover,
  )
}

/** 菜单里的可点项，按 DOM 顺序；焦点移动只读菜单自己的节点。 */
function menuItems(pop: HTMLElement | null): HTMLElement[] {
  if (pop === null) return []
  return Array.from(pop.querySelectorAll<HTMLElement>('[role="menuitemradio"]'))
}
