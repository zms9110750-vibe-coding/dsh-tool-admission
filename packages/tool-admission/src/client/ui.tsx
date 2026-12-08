/**
 * 通用小件与渲染期工具：样式元素、按钮、开关、错误文案、store 订阅。
 *
 * 这些控件是手写的 —— 宿主不给客户端插件提供 primitives 包，颜色与尺寸按宿主
 * 的 `--dsw-alias-*` 与同一页面上的既有控件对齐。
 */

import * as React from 'react'
import type { ApiError } from './protocol'
import type { AdmissionStore, StoreState } from './store'
import type { T } from './locales'
import { STYLES } from './styles'

/** 插入本插件样式的元素；卸载即随元素移除。 */
export function Styles(): unknown {
  return React.createElement('style', { 'data-tool-admission': '' }, STYLES)
}

/** 订阅 store；任何变化都重渲染（面板很小，不做选择器）。 */
export function useStoreState(store: AdmissionStore): StoreState {
  return React.useSyncExternalStore(store.subscribe, store.getSnapshot)
}

/** 错误码 → 文案；未知码退回服务端 message。 */
export function errorText(t: T, error: ApiError): string {
  const key = `error.${error.code}`
  const text = t(key)
  return text === key ? error.message : text
}

/** 带 `field` 的错误是否指向某个控件。 */
export function fieldError(state: StoreState, tag: string, field: string): ApiError | null {
  const error = state.writeError
  if (error === null || error.tag !== tag) return null
  return error.error.field === field ? error.error : null
}

export function Button({ kind = 'ghost', onClick, disabled, children, title, key }: {
  readonly kind?: 'primary' | 'ghost' | 'danger'
  readonly onClick?: () => void
  readonly disabled?: boolean
  readonly children?: unknown
  readonly title?: string
  readonly key?: string
}): unknown {
  return React.createElement('button', {
    key,
    type: 'button',
    className: `ta-btn ${kind}`,
    disabled: disabled === true,
    title,
    onClick: disabled === true ? undefined : onClick,
  }, children)
}

export function IconButton({ label, onClick, disabled, children, key }: {
  readonly label: string
  readonly onClick?: (event: any) => void
  readonly disabled?: boolean
  readonly children?: unknown
  readonly key?: string
}): unknown {
  return React.createElement('button', {
    key,
    type: 'button',
    className: 'ta-icon',
    'aria-label': label,
    title: label,
    disabled: disabled === true,
    onClick: disabled === true ? undefined : onClick,
  }, children)
}

export function Switch({ checked, onChange, disabled, label, key }: {
  readonly checked: boolean
  readonly onChange: (next: boolean) => void
  readonly disabled?: boolean
  readonly label: string
  readonly key?: string
}): unknown {
  return React.createElement('button', {
    key,
    type: 'button',
    role: 'switch',
    'aria-checked': checked,
    'aria-label': label,
    title: label,
    className: `ta-switch${checked ? ' on' : ''}`,
    disabled: disabled === true,
    onClick: (event: { stopPropagation?: () => void }) => {
      event.stopPropagation?.()
      onChange(!checked)
    },
  })
}

/** 一条可取消的确认条（删除被引用的配置时用）。 */
export function ConfirmBar({ text, confirmLabel, cancelLabel, onConfirm, onCancel, busy }: {
  readonly text: string
  readonly confirmLabel: string
  readonly cancelLabel: string
  readonly onConfirm: () => void
  readonly onCancel: () => void
  readonly busy?: boolean
}): unknown {
  return React.createElement('div', { className: 'ta-confirm', role: 'alertdialog' },
    React.createElement('span', { className: 'ta-confirm-text' }, text),
    Button({ kind: 'danger', onClick: onConfirm, disabled: busy === true, children: confirmLabel }),
    Button({ kind: 'ghost', onClick: onCancel, children: cancelLabel }),
  )
}
