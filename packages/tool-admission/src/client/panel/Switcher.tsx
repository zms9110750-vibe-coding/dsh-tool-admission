/**
 * 会话切换器：输入区里、权限/计划之后的左排区。
 *
 * 只列用户组的候选配置；装的是"用户组当前生效的配置"（带会话覆盖）。
 * 外部组不在这里切换；切换不写会话事件；失败保持原状态并提示。
 */

import * as React from 'react'
import { createPortal } from 'react-dom'
import type { AdmissionStore } from '../store'
import type { T } from '../locales'
import { USER_GROUP, switcherVisible } from '../view'
import { Styles, errorText, useStoreState } from '../ui'

interface SwitcherProps {
  readonly t: T
  readonly store: AdmissionStore
  readonly sessionId: string
}

export function SessionSwitcher(props: SwitcherProps): unknown {
  const { t, store, sessionId } = props
  const state = useStoreState(store)
  const [open, setOpen] = React.useState(false)
  const [rect, setRect] = React.useState<{ left: number; top: number } | null>(null)
  const [failed, setFailed] = React.useState<string | null>(null)
  const buttonRef = React.useRef<HTMLElement | null>(null)
  const popRef = React.useRef<HTMLElement | null>(null)

  // 开关关掉之后必须真的 detach：否则一个看不见的消费者会一直 2.5s ping 一次。
  // 首次挂载时快照还没到，`switcherVisible(null)` 按 true 处理，所以这一趟拉取
  // 正好用来读到开关本身；读到 false 就退订。
  const visible = switcherVisible(state.snapshot)
  React.useEffect(() => (visible ? store.attach(sessionId) : undefined), [store, sessionId, visible])
  React.useEffect(() => { if (!visible) setOpen(false) }, [visible])

  React.useEffect(() => {
    if (!open) return
    const onPointerDown = (event: Event): void => {
      const target = event.target as Node | null
      if (target !== null && (popRef.current?.contains(target) === true || buttonRef.current?.contains(target) === true)) return
      setOpen(false)
    }
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key === 'Escape') setOpen(false)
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
  const candidates = (snapshot?.candidates ?? []).filter(candidate => candidate.group === USER_GROUP)
  const activeKey = snapshot?.active.find(item => item.group === USER_GROUP)?.config.key ?? null
  const active = candidates.find(candidate => `${candidate.group}/${candidate.name}` === activeKey) ?? null
  const label = active === null ? t('switcher.none') : active.display

  const toggle = (): void => {
    if (!open) {
      const element = buttonRef.current
      if (element !== null) {
        const box = element.getBoundingClientRect()
        setRect({ left: Math.round(box.left), top: Math.round(box.top) })
      }
    }
    setFailed(null)
    setOpen(!open)
  }

  const choose = async (name: string | null): Promise<void> => {
    const done = await store.write({ op: 'setActive', group: USER_GROUP, name }, 'switcher.active')
    if (done === null) {
      setFailed(errorText(t, state.writeError?.error ?? { code: 'internal', message: '' }))
      return
    }
    setFailed(null)
    setOpen(false)
  }

  const content = candidates.length === 0
    ? React.createElement('div', { className: 'ta-sw-empty' },
      React.createElement('span', { className: 'ta-sw-empty-title' }, t('switcher.emptyTitle')),
      React.createElement('span', { className: 'ta-sw-empty-hint' }, t('switcher.emptyHint')))
    : [
      React.createElement('button', {
        key: '__off',
        type: 'button',
        className: 'ta-sw-item',
        role: 'menuitemradio',
        'aria-checked': activeKey === null,
        onClick: () => { void choose(null) },
      },
      React.createElement('span', { className: 'ta-sw-tick', 'aria-hidden': true }, activeKey === null ? '✓' : ''),
      React.createElement('span', { className: 'ta-sw-item-name' }, t('switcher.none')),
      ),
      ...candidates.map(candidate => React.createElement('button', {
        key: candidate.name,
        type: 'button',
        className: 'ta-sw-item',
        role: 'menuitemradio',
        'aria-checked': `${candidate.group}/${candidate.name}` === activeKey,
        onClick: () => { void choose(candidate.name) },
      },
      React.createElement('span', { className: 'ta-sw-tick', 'aria-hidden': true },
        `${candidate.group}/${candidate.name}` === activeKey ? '✓' : ''),
      React.createElement('span', { className: 'ta-sw-item-name' }, candidate.display),
      )),
      failed === null ? null : React.createElement('div', { className: 'ta-sw-error' }, failed),
    ]

  const popover = open
    ? createPortal(
      React.createElement('div', {
        className: 'ta-sw-pop',
        ref: (element: HTMLElement | null) => { popRef.current = element },
        role: 'menu',
        style: rect === null
          ? { visibility: 'hidden' as const }
          : { left: `${rect.left}px`, top: `${rect.top}px`, transform: 'translateY(calc(-100% - 8px))' },
      }, content),
      document.body,
    )
    : null

  return React.createElement('span', { className: 'ta-switcher' },
    React.createElement(Styles, null),
    React.createElement('button', {
      type: 'button',
      ref: (element: HTMLElement | null) => { buttonRef.current = element },
      className: 'ta-sw-btn',
      'aria-haspopup': 'menu',
      'aria-expanded': open,
      title: t('switcher.current', { name: label }),
      onClick: toggle,
    },
    React.createElement('span', { className: 'ta-sw-label' }, t('switcher.label')),
    React.createElement('span', { className: 'ta-sw-value' }, label),
    React.createElement('span', { className: 'ta-sw-chev', 'aria-hidden': true }, '▾'),
    ),
    popover,
  )
}
