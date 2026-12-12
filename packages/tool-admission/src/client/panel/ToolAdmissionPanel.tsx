/**
 * 面板本体：三栏 + 顶栏 + 状态条。
 *
 * 只持两个本地状态：选中哪条配置（打开不自动选）、以及"当前编辑配置"派生出来的
 * 引用态。数据、轮询、写队列都在 store 里；子组件只拿 props 与回调。
 */

import * as React from 'react'
import type { AdmissionStore } from '../store'
import type { T } from '../locales'
import { Button, errorText, useStoreState } from '../ui'
import { LeftPane } from './LeftPane'
import { MiddlePane } from './MiddlePane'
import { RightPane } from './RightPane'

interface PanelProps {
  readonly t: T
  readonly store: AdmissionStore
  readonly getLocale: () => string
  /** 根作用域标准 prop（ui-session 提供）：会话列表与当前选中。 */
  readonly useSessions?: UseSessions
}

/** `SessionListState` 里本面板用到的最小面。 */
interface SessionRow {
  readonly id: string
  readonly retainedBy: Readonly<Partial<Record<string, number>>>
}

interface SessionListSnapshot {
  readonly byId: Readonly<Record<string, SessionRow>>
  readonly phase: 'pending' | 'ready'
}

/** 根作用域上的会话选择钩子（ui-session 的 `useSessions`）。 */
type UseSessions = <S>(selector: (state: SessionListSnapshot) => S) => S

/** 平台没有提供 `useSessions` 时的兜底：按"没有会话"渲染。 */
const NO_SESSIONS: SessionListSnapshot = { byId: {}, phase: 'ready' }
const fallbackUseSessions: UseSessions = select => select(NO_SESSIONS)

/**
 * 当前主视图正在看的会话。
 *
 * 这是**从 `retainedBy.mainView` 反推**，不是一等公民 API：`main` 是 root 作用域，
 * props 里没有 `sessionId`（那只给 session / session-maybe 作用域）。这个键由
 * ui-session 声明（`SessionReferenceSourceMap.mainView`），retain 由 workspace 导航
 * 持有（`dsh-client-ui-workspace/src/client/navigation.ts` 的 `replaceMain`），所以
 * 打开全局面板时不会掉。官方同款写法见：
 * - `dsh-client-ui-cordis/src/client/CordisPanel.tsx`（一个 main slot 面板）
 * - `dsh-client-ui-layout/src/client/DocumentTitle.tsx`
 * 若 DSH 将来提供一等的"当前会话"入口，只需要替换这一个选择器。
 */
const selectCurrentSession = (state: SessionListSnapshot): string | undefined =>
  Object.values(state.byId).find(row => (row.retainedBy.mainView ?? 0) > 0)?.id

export function ToolAdmissionPanel(props: PanelProps): unknown {
  const { t, store, getLocale } = props
  const useSessions = props.useSessions ?? fallbackUseSessions
  const state = useStoreState(store)
  const [selectedKey, setSelectedKey] = React.useState<string | null>(null)

  const currentSessionId = useSessions(selectCurrentSession)
  // 会话变了就换 store 的视角；从有到无时 attach(undefined) 会退回"没有视角"，
  // 旧会话的工具列表由下面的 sessionStale 挡住，不跨会话复用。
  React.useEffect(() => store.attach(currentSessionId), [store, currentSessionId])

  const snapshot = state.snapshot
  // 配置可能被别处删掉：选中项找不到就回到"未选中"。
  const selected = snapshot?.configs.find(config => config.key === selectedKey) ?? null
  // 快照不是当前会话的视角：会话刚切、新快照还在路上。工具列表不能跨会话复用。
  const sessionStale = snapshot !== null
    && currentSessionId !== undefined
    && snapshot.session !== currentSessionId

  const write = React.useCallback(
    (request: Parameters<AdmissionStore['write']>[0], tag: string) => store.write(request, tag),
    [store],
  )

  // 规则读/写各自一条：规则 op 的回包没有快照，不能走上面那条 `write`。
  const refreshRules = React.useCallback(() => store.refreshRules(), [store])
  const writeRule = React.useCallback(
    (request: Parameters<AdmissionStore['writeRule']>[0], tag: string) => store.writeRule(request, tag),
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
        refreshRules,
        writeRule,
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
        sessionId: currentSessionId,
        sessionStale,
      }),
    ]
  }

  return React.createElement('div', { className: 'ta-root' },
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
