/**
 * 面板本体：三栏 + 顶栏 + 状态条。
 *
 * 只持两个本地状态：选中哪条配置（打开不自动选）、以及"当前编辑配置"派生出来的
 * 引用态。数据、轮询、写队列都在 store 里；子组件只拿 props 与回调。
 */

import * as React from 'react'
import type { AdmissionStore } from '../store'
import type { T } from '../locales'
import { Button, Styles, errorText, useStoreState } from '../ui'
import { LeftPane } from './LeftPane'
import { MiddlePane } from './MiddlePane'
import { RightPane } from './RightPane'

interface PanelProps {
  readonly t: T
  readonly store: AdmissionStore
  readonly getLocale: () => string
}

export function ToolAdmissionPanel(props: PanelProps): unknown {
  const { t, store, getLocale } = props
  const state = useStoreState(store)
  const [selectedKey, setSelectedKey] = React.useState<string | null>(null)

  React.useEffect(() => store.attach(), [store])

  const snapshot = state.snapshot
  // 配置可能被别处删掉：选中项找不到就回到"未选中"。
  const selected = snapshot?.configs.find(config => config.key === selectedKey) ?? null

  const write = React.useCallback(
    (request: Parameters<AdmissionStore['write']>[0], tag: string) => store.write(request, tag),
    [store],
  )

  const banners: unknown[] = []

  if (snapshot !== null && snapshot.degraded.active) {
    banners.push(React.createElement('div', { className: 'ta-banner warn', key: 'degraded' },
      React.createElement('span', { className: 'ta-banner-text' }, t('panel.degraded')),
      snapshot.degraded.detail === undefined
        ? null
        : React.createElement('span', { className: 'ta-banner-detail' }, snapshot.degraded.detail),
    ))
  }

  if (state.link === 'down' && snapshot !== null) {
    banners.push(React.createElement('div', { className: 'ta-banner warn', key: 'link' },
      React.createElement('span', { className: 'ta-banner-text' }, t('panel.linkDown')),
      React.createElement('button', {
        type: 'button',
        className: 'ta-link',
        onClick: () => { void store.refresh() },
      }, t('panel.retry')),
    ))
  }

  if (state.writeError !== null) {
    const error = state.writeError.error
    banners.push(React.createElement('div', { className: 'ta-banner error', key: 'write' },
      React.createElement('span', { className: 'ta-banner-text' },
        errorText(t, error),
        error.field === undefined
          ? null
          : React.createElement('span', { className: 'ta-banner-detail' }, ` (${error.field})`)),
      React.createElement('button', {
        type: 'button',
        className: 'ta-link',
        onClick: () => store.clearWriteError(),
      }, t('panel.dismiss')),
    ))
  }

  let body: unknown
  if (snapshot === null) {
    body = state.status === 'error'
      ? React.createElement('div', { className: 'ta-col', style: { gridColumn: '1 / -1', alignItems: 'center', justifyContent: 'center', gap: '10px' } },
        React.createElement('span', null, t('panel.loadFailed')),
        state.error === null ? null : React.createElement('span', { className: 'ta-banner-detail' }, errorText(t, state.error)),
        Button({ kind: 'primary', onClick: () => { void store.refresh() }, children: t('panel.retry') }))
      : React.createElement('div', { className: 'ta-col', style: { gridColumn: '1 / -1', alignItems: 'center', justifyContent: 'center' } },
        React.createElement('span', { className: 'ta-banner-detail' }, t('panel.loading')))
  } else {
    body = [
      React.createElement(LeftPane, {
        key: 'left',
        t,
        snapshot,
        state,
        selectedKey: selected?.key ?? null,
        onSelect: setSelectedKey,
        write,
        getLocale,
      }),
      React.createElement(MiddlePane, {
        key: 'middle',
        t,
        snapshot,
        selected,
        write,
        getLocale,
      }),
      React.createElement(RightPane, {
        key: 'right',
        t,
        snapshot,
        state,
        selected,
        write,
      }),
    ]
  }

  return React.createElement('div', { className: 'ta-root' },
    React.createElement(Styles, null),
    React.createElement('div', { className: 'ta-head' },
      React.createElement('span', { className: 'ta-title' }, t('panel.title')),
      React.createElement('span', { className: 'ta-sub' }, t('panel.subtitle')),
      snapshot !== null && snapshot.toolsUnavailable
        ? React.createElement('span', { className: 'ta-banner-detail', style: { marginLeft: 'auto' } }, t('panel.toolsUnavailable'))
        : null,
    ),
    banners,
    React.createElement('div', { className: 'ta-body' }, body),
  )
}
