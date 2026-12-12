/**
 * 中栏：看引用、改引用。
 *
 * 层级是全局静态属性（叶子 0、`1 + max(引用层)`），筛选只决定画哪些卡；
 * 当前编辑配置自己不出卡，能沿引用走到它的卡也不出卡（除非已成环，那时画红卡）。
 * 画布用横向 flex：断点是占住原 16px 空隙的一个元素，不新增宽度、不改变列位置。
 */

import * as React from 'react'
import type { ConfigView, Snapshot, WriteData, WriteRequest } from '../protocol'
import type { T } from '../locales'
import {
  canvasCards, lanesOf, refsIntoGroup, shortName, subGroupsOf, globalLevels,
} from '../view'

interface MiddlePaneProps {
  readonly t: T
  readonly snapshot: Snapshot
  readonly selected: ConfigView | null
  readonly write: (request: WriteRequest, tag: string) => Promise<WriteData | null>
  readonly getLocale: () => string
}

export function MiddlePane(props: MiddlePaneProps): unknown {
  const { t, snapshot, selected, write, getLocale } = props
  const [groupId, setGroupId] = React.useState<string>(selected?.group ?? '')
  const [disabledSubs, setDisabledSubs] = React.useState<readonly string[]>([])

  // 切编辑对象才重排：组 tab 跟着当前配置走，次级组勾选复位。
  React.useEffect(() => {
    setGroupId(selected?.group ?? '')
    setDisabledSubs([])
  }, [selected?.key])

  const byKey = React.useMemo(
    () => new Map(snapshot.configs.map(config => [config.key, config])),
    [snapshot.configs],
  )
  const levels = React.useMemo(() => globalLevels(snapshot.configs), [snapshot.configs])

  if (selected === null) {
    return React.createElement('div', { className: 'ta-col ta-mid' },
      React.createElement('div', { className: 'ta-empty' }, t('middle.empty')))
  }

  const groups = snapshot.groups
  const activeGroup = groups.find(group => group.id === groupId) ?? groups[0]
  const effectiveGroup = activeGroup?.id ?? ''
  const subs = subGroupsOf(snapshot.configs, effectiveGroup)
  const enabledSubs = new Set(subs.filter(sub => !disabledSubs.includes(sub)))
  const cards = canvasCards(snapshot, selected, effectiveGroup, enabledSubs)
  const lanes = lanesOf(cards, levels)
  const cycle = snapshot.broken?.[selected.key]?.cycle ?? []
  const broken = snapshot.broken?.[selected.key]
  const locked = selected.locked

  const toggleSub = (sub: string): void => {
    setDisabledSubs(prev => prev.includes(sub) ? prev.filter(item => item !== sub) : [...prev, sub])
  }

  const clickCard = (card: ConfigView, inCycle: boolean): void => {
    if (locked) return
    const included = selected.refs.includes(card.key)
    // 红卡只做"移除一条引用"：环没解开之前不给它再加边。
    if (inCycle && !included) return
    void write({ op: 'setRef', group: selected.group, name: selected.name, ref: card.key, included: !included }, `middle.ref:${card.key}`)
  }

  const resetRef = (card: ConfigView): void => {
    void write({ op: 'clearRefOverride', group: selected.group, name: selected.name, ref: card.key }, `middle.resetRef:${card.key}`)
  }

  const renderCard = (card: ConfigView): unknown => {
    const included = selected.refs.includes(card.key)
    const inCycle = cycle.includes(card.key)
    const dirty = selected.source !== 'user' && selected.dirty.refs.includes(card.key)
    const classes = ['ta-card', included ? 'ref' : '', inCycle ? 'broken' : ''].filter(part => part !== '').join(' ')
    return React.createElement('div', {
      key: card.key,
      className: classes,
      role: 'button',
      tabIndex: 0,
      title: card.display,
      onClick: () => clickCard(card, inCycle),
      onKeyDown: (event: { key: string }) => { if (event.key === 'Enter' || event.key === ' ') clickCard(card, inCycle) },
    },
    React.createElement('span', { className: 'ta-card-name' }, shortName(card.name)),
    included ? React.createElement('span', { className: 'ta-card-tick', 'aria-hidden': true }, '✓') : null,
    inCycle
      ? React.createElement('span', { className: 'ta-card-bad' },
        snapshot.broken?.[selected.key]?.reason === 'cycle' ? t('middle.cycle') : t('middle.conflict'))
      : null,
    dirty
      ? React.createElement('button', {
        type: 'button',
        className: 'ta-card-dirty',
        title: t('middle.refDirty'),
        'aria-label': t('middle.refDirty'),
        onClick: (event: { stopPropagation?: () => void }) => { event.stopPropagation?.(); resetRef(card) },
      }, '↺')
      : null,
    )
  }

  const laneNodes: unknown[] = []
  for (let index = 0; index < lanes.length; index += 1) {
    const lane = lanes[index]
    const gapBefore = index > 0 && lane.level - lanes[index - 1].level > 1
    if (gapBefore) laneNodes.push(React.createElement('div', { key: `sep:${lane.level}`, className: 'ta-sep', 'aria-hidden': true }))
    laneNodes.push(React.createElement('div', {
      key: `lane:${lane.level}`,
      className: `ta-lane${index < lanes.length - 1 && lanes[index + 1].level - lane.level > 1 ? ' has-gap' : ''}`,
    },
    React.createElement('div', { className: 'ta-lane-head' }, t('middle.layer', { n: lane.level })),
    ...lane.cards.map(card => renderCard(card)),
    ))
  }

  return React.createElement('div', { className: 'ta-col ta-mid' },
    React.createElement('div', { className: 'ta-grouptabs' },
      groups.map((group) => {
        const count = refsIntoGroup(selected, group.id, byKey)
        return React.createElement('button', {
          key: group.id,
          type: 'button',
          className: `ta-grouptab${group.id === effectiveGroup ? ' on' : ''}`,
          onClick: () => setGroupId(group.id),
        },
        groupLabel(group.display, getLocale()),
        count > 0 ? React.createElement('span', { className: 'ta-count' }, String(count)) : null,
        )
      }),
    ),
    subs.length === 0
      ? null
      : React.createElement('div', { className: 'ta-subtabs' },
        subs.map(sub => React.createElement('button', {
          key: sub,
          type: 'button',
          className: `ta-chip${enabledSubs.has(sub) ? ' on' : ''}`,
          onClick: () => toggleSub(sub),
        }, sub))),
    React.createElement('div', { className: 'ta-canvas' },
      lanes.length === 0
        ? React.createElement('div', { className: 'ta-empty' }, t('middle.noCards'))
        : laneNodes,
    ),
    broken === undefined
      ? null
      : React.createElement('div', { className: 'ta-cycle' },
        broken.reason === 'cycle' ? t('middle.cycle') : t('middle.conflict'),
        broken.reason === 'cycle' && broken.cycle !== undefined
          ? React.createElement('span', { className: 'ta-cycle-chain' },
            t('middle.cycleChain', { chain: broken.cycle.join(' → ') }))
          : null,
      ),
  )
}

/** 组显示名（中栏 tab 与左栏同一套回退顺序）。 */
export function groupLabel(display: Readonly<Record<string, string>>, locale: string): string {
  const short = locale.split('-')[0]
  return display[locale] ?? display[short] ?? display.en ?? Object.values(display)[0] ?? ''
}
