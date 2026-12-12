/**
 * 面板本体：三栏 + 顶栏 + 状态条。
 *
 * 只持两个本地状态：选中哪条配置（打开不自动选）、以及"当前编辑配置"派生出来的
 * 引用态。数据、轮询、写队列都在 store 里；子组件只拿 props 与回调。
 */

import * as React from 'react'
import type { AdmissionStore } from '../store'
import type { T } from '../locales'
import { isExemptView, mainSessionId } from '../session-scope'
import type { SessionListLike } from '../session-scope'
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

/** 根作用域上的会话选择钩子（ui-session 的 `useSessions`）。 */
type UseSessions = <S>(selector: (state: SessionListLike) => S) => S

/** 平台没有提供 `useSessions` 时的兜底：按"没有会话"渲染。 */
const NO_SESSIONS: SessionListLike = { byId: {} }
const fallbackUseSessions: UseSessions = select => select(NO_SESSIONS)

/**
 * 面板看到的"当前会话"。
 *
 * `main` 是 root 作用域的座位，props 里没有 `sessionId`，所以只能从
 * `useSessions` 的列表里反推：主视图持有引用的那条会话（见 `session-scope.ts`）。
 * 子代理会话与普通会话在这里地位相同 —— 都是"某条会话的 id"，不需要额外判断
 * 是不是子代理；"这个子代理的权限"就是"这条会话的权限"。
 *
 * 选择器是**粘滞**的：切会话时新旧两条会短暂同时带 `mainView`，沿用上一次的
 * id 可以避免在这个窗口里跳到正在退场的旧会话（与 ui-session 的 `publishMain`
 * 同一条规则）。这里读 ref 只当"上一次的选择"，读到过期的值最多让面板多停一帧
 * 旧会话，不会选错。
 */
function useCurrentSessionId(useSessions: UseSessions): string | undefined {
  const previousRef = React.useRef<string | undefined>(undefined)
  const current = useSessions(state => mainSessionId(state, previousRef.current))
  // 只在**提交后**记下这次选择：渲染期间不写 ref，避免并发渲染/StrictMode 下
  // 把没提交的结果当成"上一次"。
  React.useEffect(() => { previousRef.current = current }, [current])
  return current
}

export function ToolAdmissionPanel(props: PanelProps): unknown {
  const { t, store, getLocale } = props
  const useSessions = props.useSessions ?? fallbackUseSessions
  const state = useStoreState(store)
  const [selectedKey, setSelectedKey] = React.useState<string | null>(null)

  const currentSessionId = useCurrentSessionId(useSessions)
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

  // 豁免只在**会话视角**成立：此时三栏拿到的 `active` 是空数组，光看它分不清
  // "整体豁免"和"没启用"，所以用快照里的标志在顶栏点名。
  const exempt = isExemptView(snapshot)

  return React.createElement('div', { className: 'ta-root' },
    React.createElement('div', { className: 'ta-head' },
      React.createElement('span', { className: 'ta-title' }, t('panel.title')),
      React.createElement('span', { className: 'ta-sub' }, exempt ? t('panel.exempt') : t('panel.subtitle')),
      snapshot !== null && snapshot.toolsUnavailable
        ? React.createElement('span', { className: 'ta-banner-detail', style: { marginLeft: 'auto' } }, t('panel.toolsUnavailable'))
        : null,
    ),
    banners,
    React.createElement('div', { className: 'ta-body' }, body),
  )
}
