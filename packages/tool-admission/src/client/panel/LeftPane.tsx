/**
 * 左栏：选谁。
 *
 * 两个标签是"入口对应归属"，不是"能不能改"：外部配置未锁时同样能选中并改内容。
 * 候选开关、改名、删除、拒绝话术只属于用户配置；「不工作」是组级开关。
 *
 * 第三个标签是「子代理规则」：规则不选任何配置，也不进中/右栏，所以它自带
 * 增删表单与列表；规则数据来自 store 的 `rules` 切片（不在快照里）。
 */

import * as React from 'react'
import type {
  ConfigView, RuleWriteData, RuleWriteRequest, Snapshot, WriteData, WriteRequest,
} from '../protocol'
import type { StoreState } from '../store'
import type { T } from '../locales'
import {
  isUserGroup, ruleConfigLabel, ruleConfigOptions, ruleNameProblem, ruleRowsOf, switchedCount,
  shortName, subGroupOf, USER_GROUP,
} from '../view'
import type { RuleNameProblem, RuleRow } from '../view'
import { Button, ConfirmBar, IconButton, Switch, errorText } from '../ui'

interface LeftPaneProps {
  readonly t: T
  readonly snapshot: Snapshot
  readonly state: StoreState
  readonly selectedKey: string | null
  readonly onSelect: (key: string) => void
  readonly write: (request: WriteRequest, tag: string) => Promise<WriteData | null>
  /** 规则读：规则不在快照里，切到规则标签时显式拉一次。 */
  readonly refreshRules: () => Promise<void>
  /** 规则写：回包只有 `{ rule, rules }`，与 `write` 不是同一条路。 */
  readonly writeRule: (request: RuleWriteRequest, tag: string) => Promise<RuleWriteData | null>
  readonly getLocale: () => string
}

/** 名字问题码 → 文案键；纯函数只给码，翻译在这里。 */
const NAME_PROBLEM_KEY: Readonly<Record<RuleNameProblem, string>> = {
  empty: 'left.ruleNameEmpty',
  pattern: 'left.ruleNamePattern',
  reserved: 'left.ruleNameReserved',
}

/** 名字里没有斜杠的配置直接列在组下，有斜杠的按第一段折叠。 */
function groupBySubGroup(configs: readonly ConfigView[]): {
  readonly plain: readonly ConfigView[]
  readonly groups: readonly { readonly name: string; readonly configs: readonly ConfigView[] }[]
} {
  const plain: ConfigView[] = []
  const groups = new Map<string, ConfigView[]>()
  for (const config of configs) {
    const sub = subGroupOf(config.name)
    if (sub === undefined) plain.push(config)
    else {
      const list = groups.get(sub)
      if (list === undefined) groups.set(sub, [config])
      else list.push(config)
    }
  }
  return {
    plain,
    groups: [...groups.entries()]
      .sort((a, b) => a[0].localeCompare(b[0]))
      .map(([name, list]) => ({ name, configs: list })),
  }
}

/** 自动名取最小的空位。 */
function nextConfigName(configs: readonly ConfigView[], pattern: string): string {
  const used = new Set(configs.map(config => config.name))
  for (let n = 1; n < 10_000; n += 1) {
    const name = pattern.replace('{n}', String(n))
    if (!used.has(name)) return name
  }
  return pattern.replace('{n}', '1')
}

export function LeftPane(props: LeftPaneProps): unknown {
  const { t, snapshot, state, selectedKey, onSelect, write, refreshRules, writeRule, getLocale } = props
  const [tab, setTab] = React.useState<'user' | 'external' | 'rules'>('user')
  const [multi, setMulti] = React.useState(false)
  const [checked, setChecked] = React.useState<readonly string[]>([])
  const [collapsed, setCollapsed] = React.useState<readonly string[]>([])
  const [renaming, setRenaming] = React.useState<string | null>(null)
  const [renameText, setRenameText] = React.useState('')
  const [confirm, setConfirm] = React.useState<{ keys: readonly string[]; refs: number } | null>(null)
  const [message, setMessage] = React.useState<string | null>(null)
  /** 规则表单：名字、配置（空串 = 未激活）、本地校验文案、上次改动的"已切换"计数。 */
  const [ruleName, setRuleName] = React.useState('')
  const [ruleConfig, setRuleConfig] = React.useState('')
  const [ruleError, setRuleError] = React.useState<string | null>(null)
  const [ruleNotice, setRuleNotice] = React.useState<number | null>(null)

  const selected = snapshot.configs.find(config => config.key === selectedKey) ?? null
  React.useEffect(() => { setMessage(null) }, [selectedKey])

  // 规则不在快照里：进入规则标签时拉一次（写完的列表直接取回包）。
  React.useEffect(() => {
    if (tab === 'rules') void refreshRules()
  }, [tab, refreshRules])
  // 换标签时清掉上一次的"已切换"提示：它只属于刚做完的那次改动。
  React.useEffect(() => { setRuleNotice(null) }, [tab])

  const userConfigs = snapshot.configs.filter(config => isUserGroup(config.group))
  const externalGroups = snapshot.groups.filter(group => !isUserGroup(group.id))
  const busy = state.pending.length > 0
  const ruleRows = ruleRowsOf(state.rules ?? [])
  const configOptions = ruleConfigOptions(snapshot.configs)

  const toggleCollapsed = (id: string): void => {
    setCollapsed(prev => prev.includes(id) ? prev.filter(item => item !== id) : [...prev, id])
  }

  const startRename = (config: ConfigView): void => {
    setRenaming(config.key)
    setRenameText(config.name)
  }

  const commitRename = async (config: ConfigView): Promise<void> => {
    const next = renameText.trim()
    setRenaming(null)
    if (next === '' || next === config.name) return
    const done = await write({ op: 'renameConfig', group: config.group, name: config.name, newName: next }, 'left.rename')
    if (done === null) setRenameText(config.name)
  }

  const addConfig = async (): Promise<void> => {
    const name = nextConfigName(userConfigs, t('left.newName'))
    const done = await write({ op: 'addConfig', group: USER_GROUP, name }, 'left.add')
    if (done === null) return
    if (done.key !== undefined) {
      onSelect(done.key)
      // 新建即改名：和点铅笔是同一个交互，输入框预填自动名。
      setRenaming(done.key)
      setRenameText(name)
    }
  }

  const refsTo = (key: string): number => snapshot.configs.filter(config => config.refs.includes(key)).length

  const removeKeys = async (keys: readonly string[]): Promise<void> => {
    setConfirm(null)
    setMulti(false)
    setChecked([])
    for (const key of keys) {
      const config = snapshot.configs.find(item => item.key === key)
      if (config === undefined) continue
      await write({ op: 'removeConfig', group: config.group, name: config.name }, 'left.remove')
    }
  }

  const deleteChecked = async (): Promise<void> => {
    const keys = [...checked]
    const refs = keys.reduce((total, key) => total + refsTo(key), 0)
    if (refs > 0) {
      setConfirm({ keys, refs })
      return
    }
    await removeKeys(keys)
  }

  const addRule = async (): Promise<void> => {
    const name = ruleName.trim()
    const problem = ruleNameProblem(name)
    if (problem !== null) {
      setRuleError(t(NAME_PROBLEM_KEY[problem]))
      return
    }
    setRuleError(null)
    setRuleNotice(null)
    const done = await writeRule(
      { op: 'addRule', name, config: ruleConfig === '' ? null : ruleConfig },
      'left.rule.add',
    )
    if (done === null) return
    setRuleName('')
    // 回包里的 rule.online 是 Host 重绑之后的计数：新增/改配置都看它。
    setRuleNotice(switchedCount(done.rule?.online))
  }

  const removeRule = async (row: RuleRow): Promise<void> => {
    setRuleNotice(null)
    const done = await writeRule({ op: 'removeRule', name: row.name }, 'left.rule.remove')
    // 删除后规则没了，在线数只能取删前那一行：有在线就说明它们刚被切回不限制。
    if (done !== null) setRuleNotice(switchedCount(row.online))
  }

  const renderRow = (config: ConfigView, kind: 'user' | 'external'): unknown => {
    const isSelected = config.key === selectedKey
    const broken = snapshot.broken?.[config.key]
    const multiChecked = checked.includes(config.key)
    const rowClass = ['ta-row', isSelected ? 'sel' : '', broken !== undefined ? 'broken' : '']
      .filter(part => part !== '').join(' ')

    const onRowClick = (): void => {
      if (kind === 'user' && multi) {
        setChecked(prev => prev.includes(config.key) ? prev.filter(item => item !== config.key) : [...prev, config.key])
        return
      }
      onSelect(config.key)
    }

    const nameNode = renaming === config.key
      ? React.createElement('input', {
        key: 'name',
        className: 'ta-rename',
        value: renameText,
        autoFocus: true,
        onChange: (event: { target: { value: string } }) => setRenameText(event.target.value),
        onBlur: () => { void commitRename(config) },
        onKeyDown: (event: { key: string; preventDefault: () => void }) => {
          if (event.key === 'Enter') { event.preventDefault(); void commitRename(config) }
          if (event.key === 'Escape') { event.preventDefault(); setRenaming(null) }
        },
      })
      : React.createElement('span', { key: 'name', className: 'ta-name', title: config.display }, shortName(config.name))

    const parts: unknown[] = []
    if (kind === 'user' && multi) {
      parts.push(React.createElement('input', {
        key: 'check', type: 'checkbox', className: 'ta-check', checked: multiChecked, readOnly: true,
      }))
    }
    if (kind === 'user' && !multi) {
      parts.push(IconButton({
        key: 'pencil',
        label: t('left.rename'),
        disabled: config.locked,
        onClick: (event: { stopPropagation?: () => void }) => { event.stopPropagation?.(); startRename(config) },
        children: '✎',
      }))
    }
    parts.push(nameNode)
    if (kind === 'user' && !multi) {
      parts.push(Switch({
        key: 'listed',
        checked: snapshot.candidates.some(candidate => candidate.group === config.group && candidate.name === config.name),
        label: t('left.candidate'),
        disabled: config.locked,
        onChange: listed => { void write({ op: 'setListed', group: config.group, name: config.name, listed }, 'left.listed') },
      }))
    }

    return React.createElement('div', {
      key: config.key,
      className: rowClass,
      role: 'button',
      tabIndex: 0,
      onClick: onRowClick,
      onKeyDown: (event: { key: string }) => { if (event.key === 'Enter' || event.key === ' ') onRowClick() },
    },
    React.createElement('div', { className: 'ta-row-main' }, parts),
    broken === undefined
      ? null
      : React.createElement('span', { className: 'ta-row-bad' },
        broken.reason === 'cycle' ? t('middle.cycle') : t('middle.conflict')),
    )
  }

  const renderTree = (configs: readonly ConfigView[], kind: 'user' | 'external', ownerId: string): unknown[] => {
    const tree = groupBySubGroup(configs)
    const nodes: unknown[] = tree.plain.map(config => renderRow(config, kind))
    for (const group of tree.groups) {
      const id = `${ownerId}#${group.name}`
      const open = !collapsed.includes(id)
      nodes.push(React.createElement('div', {
        key: id,
        className: 'ta-group',
        role: 'button',
        tabIndex: 0,
        onClick: () => toggleCollapsed(id),
      },
      React.createElement('span', { className: 'ta-caret' }, open ? '▾' : '▸'),
      React.createElement('span', { className: 'ta-group-name' }, group.name),
      React.createElement('span', { className: 'ta-group-sub' }, String(group.configs.length)),
      ))
      if (open) nodes.push(...group.configs.map(config => renderRow(config, kind)))
    }
    return nodes
  }

  const tabs = React.createElement('div', { className: 'ta-tabs', key: 'tabs' },
    React.createElement('button', {
      type: 'button',
      className: `ta-tab${tab === 'user' ? ' on' : ''}`,
      onClick: () => setTab('user'),
    }, t('left.userTab')),
    React.createElement('button', {
      type: 'button',
      className: `ta-tab${tab === 'external' ? ' on' : ''}`,
      onClick: () => setTab('external'),
    }, t('left.externalTab')),
    React.createElement('button', {
      type: 'button',
      className: `ta-tab${tab === 'rules' ? ' on' : ''}`,
      onClick: () => setTab('rules'),
    }, t('left.rulesTab')),
  )

  const userBody: unknown[] = [
    React.createElement('div', { className: 'ta-bar', key: 'bar' },
      Button({ kind: 'primary', disabled: busy, onClick: () => { void addConfig() }, children: t('left.new') }),
      multi
        ? Button({
          kind: 'danger',
          disabled: busy || checked.length === 0,
          onClick: () => { void deleteChecked() },
          children: t('left.deleteCount', { n: checked.length }),
        })
        : Button({ kind: 'ghost', onClick: () => { setMulti(true); setChecked([]) }, children: t('left.multi') }),
      multi
        ? Button({ kind: 'ghost', onClick: () => { setMulti(false); setChecked([]) }, children: t('left.cancel') })
        : null,
    ),
    confirm === null ? null : React.createElement('div', { key: 'confirm' },
      ConfirmBar({
        text: `${t('left.deleteConfirm', { n: confirm.keys.length })}${t('left.deleteReferenced', { n: confirm.refs })}`,
        confirmLabel: t('left.deleteCount', { n: confirm.keys.length }),
        cancelLabel: t('left.cancel'),
        onConfirm: () => { void removeKeys(confirm.keys) },
        onCancel: () => setConfirm(null),
      })),
    React.createElement('div', { className: 'ta-list', key: 'list' },
      userConfigs.length === 0
        ? React.createElement('div', { className: 'ta-empty' }, t('left.emptyGroup'))
        : renderTree(userConfigs, 'user', USER_GROUP),
    ),
    renderMessageEditor(),
  ]

  function renderMessageEditor(): unknown {
    if (selected === null || !isUserGroup(selected.group)) return null
    const draft = message ?? selected.prompt
    return React.createElement('div', { className: 'ta-msg', key: 'message' },
      React.createElement('div', { className: 'ta-msg-title' }, t('left.message')),
      React.createElement('textarea', {
        className: 'ta-textarea',
        rows: 5,
        value: draft,
        placeholder: t('left.messagePlaceholder'),
        disabled: selected.locked,
        onChange: (event: { target: { value: string } }) => setMessage(event.target.value),
        onBlur: () => {
          const next = message
          setMessage(null)
          if (next === null || next === selected.prompt) return
          void write({ op: 'setPrompt', group: selected.group, name: selected.name, prompt: next }, 'left.prompt')
        },
      }),
      state.writeError?.tag === 'left.prompt'
        ? React.createElement('div', { className: 'ta-error' }, errorText(t, state.writeError.error))
        : null,
    )
  }

  const renderRuleRow = (row: RuleRow): unknown => {
    const label = ruleConfigLabel(row.config, snapshot.configs, snapshot.groups, getLocale())
    return React.createElement('div', { key: row.name, className: 'ta-row static' },
      React.createElement('span', { className: 'ta-name', title: row.name }, row.name),
      React.createElement('span', {
        className: row.config === null ? 'ta-rule-target idle' : 'ta-rule-target',
        title: row.config ?? t('left.ruleInactive'),
      }, label ?? t('left.ruleInactive')),
      React.createElement('span', {
        className: row.online > 0 ? 'ta-rule-online on' : 'ta-rule-online',
      }, row.online > 0 ? t('left.ruleOnline', { n: row.online }) : t('left.ruleIdle')),
      IconButton({
        label: t('left.ruleDelete'),
        disabled: busy,
        onClick: () => { void removeRule(row) },
        children: '✕',
      }),
    )
  }

  const externalBody: unknown[] = [
    React.createElement('div', { className: 'ta-list', key: 'groups' },
      externalGroups.length === 0
        ? React.createElement('div', { className: 'ta-empty' }, t('left.emptyGroup'))
        : externalGroups.map((group) => {
          const id = `group#${group.id}`
          const open = !collapsed.includes(id)
          const configs = snapshot.configs.filter(config => config.group === group.id)
          return React.createElement('div', { key: group.id },
            React.createElement('div', {
              className: 'ta-group',
              role: 'button',
              tabIndex: 0,
              onClick: () => toggleCollapsed(id),
            },
            React.createElement('span', { className: 'ta-caret' }, open ? '▾' : '▸'),
            React.createElement('span', { className: 'ta-group-name' }, groupDisplayName(group.display, getLocale())),
            Switch({
              checked: group.working,
              label: t('left.working'),
              disabled: busy,
              onChange: working => { void write({ op: 'setWorking', group: group.id, working }, 'left.working') },
            }),
            ),
            open
              ? React.createElement('div', { className: 'ta-list' },
                configs.length === 0
                  ? React.createElement('div', { className: 'ta-empty' }, t('left.emptyGroup'))
                  : renderTree(configs, 'external', group.id))
              : null,
          )
        }),
    ),
  ]

  const rulesBody: unknown[] = [
    React.createElement('div', { className: 'ta-bar ta-rule-bar', key: 'bar' },
      React.createElement('input', {
        className: 'ta-rule-input',
        value: ruleName,
        placeholder: t('left.ruleNamePlaceholder'),
        'aria-label': t('left.ruleName'),
        disabled: busy,
        onChange: (event: { target: { value: string } }) => {
          setRuleName(event.target.value)
          setRuleError(null)
        },
        onKeyDown: (event: { key: string; preventDefault: () => void }) => {
          if (event.key === 'Enter') { event.preventDefault(); void addRule() }
        },
      }),
      React.createElement('select', {
        className: 'ta-rule-select',
        value: ruleConfig,
        'aria-label': t('left.ruleConfig'),
        disabled: busy,
        onChange: (event: { target: { value: string } }) => setRuleConfig(event.target.value),
      },
      React.createElement('option', { value: '' }, t('left.ruleInactive')),
      ...configOptions.map(option => React.createElement('option', { key: option.key, value: option.key },
        ruleConfigLabel(option.key, snapshot.configs, snapshot.groups, getLocale()))),
      ),
      Button({ kind: 'primary', disabled: busy, onClick: () => { void addRule() }, children: t('left.ruleAdd') }),
      Button({ kind: 'ghost', disabled: busy, onClick: () => { void refreshRules() }, children: t('left.ruleRefresh') }),
    ),
    ruleError === null ? null : React.createElement('div', { className: 'ta-error', key: 'local' }, ruleError),
    state.writeError !== null && state.writeError.tag.startsWith('left.rule.')
      ? React.createElement('div', { className: 'ta-error', key: 'write' }, errorText(t, state.writeError.error))
      : null,
    ruleNotice === null || ruleNotice === 0
      ? null
      : React.createElement('div', { className: 'ta-rule-notice', key: 'notice', role: 'status' },
        t('left.ruleSwitched', { n: ruleNotice })),
    React.createElement('div', { className: 'ta-list', key: 'list' },
      state.rules === null
        ? React.createElement('div', { className: 'ta-empty' }, t('left.ruleLoading'))
        : ruleRows.length === 0
          ? React.createElement('div', { className: 'ta-empty' }, t('left.ruleEmpty'))
          : ruleRows.map(renderRuleRow),
    ),
  ]

  return React.createElement('div', { className: 'ta-col ta-left' },
    tabs,
    ...(tab === 'user' ? userBody : tab === 'external' ? externalBody : rulesBody),
  )
}

/** 组的显示名：当前语言 → 英文 → id。 */
function groupDisplayName(display: Readonly<Record<string, string>>, locale: string): string {
  const short = locale.split('-')[0]
  return display[locale] ?? display[short] ?? display.en ?? Object.values(display)[0] ?? ''
}
