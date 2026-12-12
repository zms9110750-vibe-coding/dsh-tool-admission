/**
 * 右栏：看工具、勾工具。
 *
 * 工具清单常驻（未选中时禁用而不是消失），分组只有两级：MCP 按服务器，其余一组"其他"。
 * 不做「只读 / 破坏 / 幂等 / 开放」筛选，也不按来源分组 —— DSH 的工具定义里没有这些
 * 维度（见 `protocol.ts` 的 ToolInfo 注释），留着就是永远显示 `–` 的假控件。
 *
 * 工具目录是**会话视角**的：面板把当前会话交给 store，快照里的 `toolsScope` 说这次列的是
 * 谁的视角。没有会话（或会话刚切、快照还没回来）时显示明确文案，绝不复用上一个会话的列表。
 */

import * as React from 'react'
import type { ConfigView, EdgeState, Snapshot, ToolInfo, WriteData, WriteRequest } from '../protocol'
import type { StoreState } from '../store'
import type { T } from '../locales'
import { modeVerdict, nextEdge, resolveEdge, toolGroupsOf, levelsFrom } from '../view'
import { errorText } from '../ui'

interface RightPaneProps {
  readonly t: T
  readonly snapshot: Snapshot
  readonly state: StoreState
  readonly selected: ConfigView | null
  readonly write: (request: WriteRequest, tag: string) => Promise<WriteData | null>
  /** 面板当前认定的会话；undefined 表示"没有活动会话"。 */
  readonly sessionId: string | undefined
  /** 快照不是当前会话的视角（刚切会话、还在路上）。 */
  readonly sessionStale: boolean
}

export function RightPane(props: RightPaneProps): unknown {
  const { t, snapshot, state, selected, write, sessionId, sessionStale } = props
  const [query, setQuery] = React.useState('')
  const [collapsed, setCollapsed] = React.useState<readonly string[]>([])

  const byKey = React.useMemo(
    () => new Map(snapshot.configs.map(config => [config.key, config])),
    [snapshot.configs],
  )
  const levels = React.useMemo(
    () => selected === null ? new Map<string, number>() : levelsFrom(selected.key, byKey),
    [selected?.key, byKey],
  )

  const locked = selected?.locked ?? false
  const disabled = selected === null || locked

  const toggleEdge = (tool: ToolInfo): void => {
    if (selected === null || locked) return
    const direct = selected.edges.find(edge => edge.tool === tool.name)?.state
    const next: EdgeState = nextEdge(direct ?? 'unset')
    void write({
      op: 'setEdge',
      group: selected.group,
      name: selected.name,
      tool: tool.name,
      state: next,
    }, `right.edge:${tool.name}`)
  }

  const renderRow = (tool: ToolInfo): unknown => {
    const resolved = selected === null
      ? null
      : resolveEdge(selected, tool.name, byKey, levels)
    const direct = selected?.edges.find(edge => edge.tool === tool.name)?.state

    let boxClass = 'ta-box'
    let mark: string | null = null
    if (resolved === null) {
      boxClass += ' off'
    } else if (direct !== undefined) {
      boxClass += ' data'
      mark = direct === 'include' ? '✓' : '✗'
    } else if (resolved.origin === 'inherited') {
      boxClass += ' inherited'
      mark = resolved.conflict ? null : resolved.state === 'include' ? '✓' : '✗'
    } else {
      boxClass += modeVerdict(selected!.mode) === 'include' ? ' black' : ' white'
    }

    const origin = resolved === null
      ? ''
      : resolved.origin === 'self' ? t('right.direct')
        : resolved.origin === 'inherited' ? t('right.inherited')
          : t('right.byMode')
    const markClass = `ta-mark ${mark === '✓' ? 'ok' : mark === '✗' ? 'bad' : ''}${resolved?.origin === 'inherited' ? ' inherited' : ''}`

    return React.createElement('button', {
      key: tool.name,
      type: 'button',
      className: `ta-tool${disabled ? ' disabled' : ''}`,
      'aria-disabled': disabled,
      title: `${tool.name}${tool.description === undefined ? '' : `\n${tool.description}`}${origin === '' ? '' : `\n${origin}`}`,
      onClick: () => toggleEdge(tool),
    },
    React.createElement('span', { className: boxClass, 'aria-hidden': true },
      mark === null ? null : React.createElement('span', { className: markClass }, mark)),
    React.createElement('span', { className: 'ta-tool-name' }, tool.name),
    )
  }

  const header = selected === null
    ? React.createElement('span', { className: 'ta-mode-note' }, t('right.noSelection'))
    : locked
      ? React.createElement('span', { className: 'ta-mode-note' }, t('right.locked'))
      : [
        React.createElement('button', {
          key: 'white',
          type: 'button',
          className: `ta-mode${selected.mode === 'whitelist' ? ' on' : ''}`,
          disabled: state.pending.length > 0,
          onClick: () => {
            if (selected.mode === 'whitelist') return
            void write({ op: 'setMode', group: selected.group, name: selected.name, mode: 'whitelist' }, 'right.mode')
          },
        }, t('right.whitelist')),
        React.createElement('button', {
          key: 'black',
          type: 'button',
          className: `ta-mode${selected.mode === 'blacklist' ? ' on' : ''}`,
          disabled: state.pending.length > 0,
          onClick: () => {
            if (selected.mode === 'blacklist') return
            void write({ op: 'setMode', group: selected.group, name: selected.name, mode: 'blacklist' }, 'right.mode')
          },
        }, t('right.blacklist')),
      ]

  // 错误态优先于空态：不可用比"没有工具"更该被看见。
  const noSession = sessionId === undefined || snapshot.toolsScope === 'none'
  const listable = !snapshot.toolsUnavailable && !noSession && !sessionStale && snapshot.tools.length > 0

  const groups = toolGroupsOf(snapshot.tools)
  const text = query.trim().toLowerCase()
  const visible = groups
    .map(group => ({
      group,
      tools: text === ''
        ? group.tools
        : group.tools.filter(tool => `${tool.name} ${tool.description ?? ''}`.toLowerCase().includes(text)),
    }))
    .filter(entry => entry.tools.length > 0)

  let body: unknown
  if (snapshot.toolsUnavailable) {
    body = React.createElement('div', { className: 'ta-empty' }, t('right.unavailable'))
  } else if (noSession) {
    body = React.createElement('div', { className: 'ta-empty' }, t('right.noSession'))
  } else if (sessionStale) {
    body = React.createElement('div', { className: 'ta-empty' }, t('panel.loading'))
  } else if (visible.length === 0) {
    body = React.createElement('div', { className: 'ta-empty' }, t('right.empty'))
  } else {
    body = visible.map(({ group, tools }) => {
      const open = !collapsed.includes(group.key)
      const title = group.kind === 'mcp' ? group.label : t('right.otherSource')
      return React.createElement('div', { key: group.key },
        React.createElement('div', {
          className: 'ta-tool-group',
          role: 'button',
          tabIndex: 0,
          onClick: () => setCollapsed(prev => prev.includes(group.key) ? prev.filter(item => item !== group.key) : [...prev, group.key]),
        },
        React.createElement('span', { className: 'ta-caret' }, open ? '▾' : '▸'),
        React.createElement('span', { className: 'ta-tool-group-name' }, title),
        React.createElement('span', { className: 'ta-tool-group-count' }, String(tools.length)),
        ),
        open ? tools.map(tool => renderRow(tool)) : null,
      )
    })
  }

  return React.createElement('div', { className: 'ta-col ta-right' },
    React.createElement('div', { className: 'ta-modebar' }, header),
    state.writeError !== null && state.writeError.tag.startsWith('right.')
      ? React.createElement('div', { className: 'ta-error' }, errorText(t, state.writeError.error))
      : null,
    React.createElement('div', { className: 'ta-tools' }, body),
    // 没有可搜的东西时不渲染搜索框：留着像一个坏控件。
    listable
      ? React.createElement('div', { className: 'ta-filter' },
        React.createElement('input', {
          className: 'ta-search',
          type: 'search',
          value: query,
          placeholder: t('right.search'),
          onChange: (event: { target: { value: string } }) => setQuery(event.target.value),
        }))
      : null,
  )
}
