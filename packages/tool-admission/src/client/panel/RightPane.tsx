/**
 * 右栏：看工具、勾工具。
 *
 * 工具清单常驻（未选中时禁用而不是消失），按来源分组：MCP 按服务器，
 * 非 MCP 按 `source`。三态边点一圈回到「无关」；方框外观说清"结果从哪来"。
 * 搜索与四个元数据筛选只对 MCP 生效。
 */

import * as React from 'react'
import type { ConfigView, EdgeState, Snapshot, ToolInfo, WriteData, WriteRequest } from '../protocol'
import type { StoreState } from '../store'
import type { T } from '../locales'
import { modeVerdict, nextEdge, resolveEdge, toolGroupsOf, levelsFrom } from '../view'
import { errorText } from '../ui'

type MetaKey = 'readOnly' | 'destructive' | 'idempotent' | 'openWorld'
type MetaFilter = 'any' | 'yes' | 'no'

const META: readonly MetaKey[] = ['readOnly', 'destructive', 'idempotent', 'openWorld']

interface RightPaneProps {
  readonly t: T
  readonly snapshot: Snapshot
  readonly state: StoreState
  readonly selected: ConfigView | null
  readonly write: (request: WriteRequest, tag: string) => Promise<WriteData | null>
}

export function RightPane(props: RightPaneProps): unknown {
  const { t, snapshot, state, selected, write } = props
  const [query, setQuery] = React.useState('')
  const [filters, setFilters] = React.useState<Record<MetaKey, MetaFilter>>({
    readOnly: 'any', destructive: 'any', idempotent: 'any', openWorld: 'any',
  })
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

  const cycleFilter = (key: MetaKey): void => {
    setFilters(prev => {
      const current = prev[key]
      const next: MetaFilter = current === 'any' ? 'yes' : current === 'yes' ? 'no' : 'any'
      return { ...prev, [key]: next }
    })
  }

  const matches = (tool: ToolInfo, isMcp: boolean): boolean => {
    const text = query.trim().toLowerCase()
    if (text !== '') {
      const haystack = `${tool.name} ${tool.description ?? ''}`.toLowerCase()
      if (!haystack.includes(text)) return false
    }
    if (!isMcp) return true
    for (const key of META) {
      const filter = filters[key]
      if (filter === 'any') continue
      if ((tool[key] === true) !== (filter === 'yes')) return false
    }
    return true
  }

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

  const renderRow = (tool: ToolInfo, isMcp: boolean): unknown => {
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
      key: `${isMcp ? 'mcp' : 'src'}:${tool.name}`,
      type: 'button',
      className: `ta-tool${disabled ? ' disabled' : ''}`,
      title: `${tool.name}${tool.description === undefined ? '' : `\n${tool.description}`}${origin === '' ? '' : `\n${origin}`}`,
      disabled: false,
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

  const groups = toolGroupsOf(snapshot.tools)
  const visible = groups
    .map(group => ({
      group,
      tools: group.tools.filter(tool => matches(tool, group.kind === 'mcp')),
    }))
    .filter(entry => entry.tools.length > 0)

  const list = snapshot.toolsUnavailable
    ? React.createElement('div', { className: 'ta-empty' }, t('panel.toolsUnavailable'))
    : snapshot.tools.length === 0
      ? React.createElement('div', { className: 'ta-empty' }, t('right.empty'))
      : visible.length === 0
        ? React.createElement('div', { className: 'ta-empty' }, t('right.empty'))
        : visible.map(({ group, tools }) => {
          const open = !collapsed.includes(group.key)
          const title = group.kind === 'mcp' ? group.label : (group.label === '' ? t('right.otherSource') : group.label)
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
            open ? tools.map(tool => renderRow(tool, group.kind === 'mcp')) : null,
          )
        })

  return React.createElement('div', { className: 'ta-col ta-right' },
    React.createElement('div', { className: 'ta-modebar' }, header),
    state.writeError !== null && state.writeError.tag.startsWith('right.')
      ? React.createElement('div', { className: 'ta-error' }, errorText(t, state.writeError.error))
      : null,
    React.createElement('div', { className: 'ta-tools' }, list),
    React.createElement('div', { className: 'ta-filter' },
      React.createElement('input', {
        className: 'ta-search',
        type: 'search',
        value: query,
        placeholder: t('right.search'),
        onChange: (event: { target: { value: string } }) => setQuery(event.target.value),
      }),
      React.createElement('div', { className: 'ta-meta' },
        META.map(key => React.createElement('button', {
          key,
          type: 'button',
          className: `ta-meta-btn tristate${filters[key] === 'any' ? '' : ' on'}`,
          onClick: () => cycleFilter(key),
          title: `${t(`right.${key}`)}: ${filters[key] === 'any' ? t('right.filterAny') : filters[key] === 'yes' ? t('right.filterYes') : t('right.filterNo')}`,
        },
        React.createElement('span', null, t(`right.${key}`)),
        React.createElement('span', null, filters[key] === 'any' ? '–' : filters[key] === 'yes' ? '✓' : '✗'),
        )),
      ),
    ),
  )
}
