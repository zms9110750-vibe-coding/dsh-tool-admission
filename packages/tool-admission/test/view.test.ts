/**
 * 浏览器半端的纯视图逻辑：层级、可达、出卡规则、分列、边的来源、工具分组。
 *
 * 只测 `src/client/view.ts` 的纯函数：没有 React、没有 DOM、没有网络，
 * 所以能跟宿主测试跑在同一套 `npm test` 里。
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  canvasCards, globalLevels, lanesOf, levelsFrom, modeVerdict, nextEdge, refsIntoGroup,
  reaches, resolveEdge, ruleConfigLabel, ruleConfigOptions, ruleNameProblem, ruleRowsOf,
  subGroupsOf, subGroupOf, switchedCount, switcherEnabled, switcherVisible, toolGroupsOf,
} from '../src/client/view.js'
import type { ConfigView, Snapshot, SubagentRuleView, ToolInfo } from '../src/client/protocol.js'

/** 造一条配置；默认是用户组里"什么都没设"的样子。 */
function config(key: string, refs: readonly string[] = [], edges: ConfigView['edges'] = []): ConfigView {
  const slash = key.indexOf('/')
  const group = key.slice(0, slash)
  const name = key.slice(slash + 1)
  return {
    key,
    group,
    name,
    display: key,
    mode: 'whitelist',
    locked: false,
    lockedBySource: false,
    edges,
    refs,
    prompt: '',
    source: 'user',
    dirty: { present: false, applied: false, refs: [], edges: [], mode: false, prompt: false },
  }
}

/** 一张最小快照：只有一个组 `g`，其余字段空。 */
function snapshotOf(configs: readonly ConfigView[]): Snapshot {
  return {
    revision: 1,
    degraded: { active: false },
    groups: [{ id: 'g', display: { zh: '组' }, owner: 'user', editable: true, working: true }],
    configs,
    candidates: [],
    active: [],
    tools: [],
    toolsUnavailable: false,
    toolsScope: 'session',
  }
}

function byKeyOf(configs: readonly ConfigView[]): Map<string, ConfigView> {
  return new Map(configs.map(item => [item.key, item]))
}

test('全局层级：叶子为 0，其余是 1 + 引用里最深的层', () => {
  const configs = [
    config('g/a', ['g/b']),
    config('g/b', ['g/c']),
    config('g/c'),
    config('g/d'),
  ]
  const levels = globalLevels(configs)
  assert.equal(levels.get('g/c'), 0)
  assert.equal(levels.get('g/b'), 1)
  assert.equal(levels.get('g/a'), 2)
  // 孤立配置自成一层，不因为没关系就被挤到别处。
  assert.equal(levels.get('g/d'), 0)
})

test('全局层级：跨组引用参与计算', () => {
  const configs = [config('g/a', ['other/x']), config('other/x', ['other/y']), config('other/y')]
  const levels = globalLevels(configs)
  assert.equal(levels.get('g/a'), 2)
})

test('全局层级：成环不死循环，回边按原型记 0', () => {
  const configs = [config('g/a', ['g/b']), config('g/b', ['g/a'])]
  const levels = globalLevels(configs)
  // 原型口径：visiting 命中即返回 0，两个节点都落在 0/1，不抛、不无限递归。
  assert.equal(levels.size, 2)
  assert.ok((levels.get('g/a') ?? -1) >= 0)
  assert.ok((levels.get('g/b') ?? -1) >= 0)
})

test('可达：沿引用向后走，不反向', () => {
  const byKey = byKeyOf([config('g/a', ['g/b']), config('g/b', ['g/c']), config('g/c')])
  assert.equal(reaches('g/a', 'g/c', byKey), true)
  assert.equal(reaches('g/c', 'g/a', byKey), false)
  assert.equal(reaches('g/a', 'g/a', byKey), false)
})

test('出卡：当前编辑配置自己不出卡', () => {
  const selected = config('g/root')
  const snapshot = snapshotOf([selected, config('g/a')])
  const cards = canvasCards(snapshot, selected, 'g', new Set())
  assert.deepEqual(cards.map(card => card.key), ['g/a'])
})

test('出卡：能沿引用走到当前配置的卡不画', () => {
  const selected = config('g/root')
  const snapshot = snapshotOf([selected, config('g/up', ['g/root']), config('g/a')])
  const cards = canvasCards(snapshot, selected, 'g', new Set())
  assert.equal(cards.some(card => card.key === 'g/up'), false)
  assert.equal(cards.some(card => card.key === 'g/a'), true)
})

test('出卡：当前配置引用到的卡要画（下游）', () => {
  const selected = config('g/root', ['g/a'])
  const snapshot = snapshotOf([selected, config('g/a', ['g/b']), config('g/b')])
  const cards = canvasCards(snapshot, selected, 'g', new Set())
  assert.deepEqual(cards.map(card => card.key), ['g/a', 'g/b'])
})

test('出卡：已成环的卡仍然画出来（否则修不了）', () => {
  const selected = config('g/root', ['g/a'])
  const snapshot = snapshotOf([selected, config('g/a', ['g/b']), config('g/b', ['g/a'])])
  const cards = canvasCards(snapshot, selected, 'g', new Set())
  assert.equal(cards.some(card => card.key === 'g/a'), true)
})

test('出卡：只画当前组，次级组勾选只隐藏', () => {
  const selected = config('g/root')
  const snapshot = snapshotOf([
    selected,
    config('g/mcp/a'),
    config('g/mcp/b'),
    config('g/plain'),
    config('other/x'),
  ])
  const withoutSub = canvasCards(snapshot, selected, 'g', new Set())
  assert.deepEqual(withoutSub.map(card => card.key), ['g/plain'])
  const withSub = canvasCards(snapshot, selected, 'g', new Set(['mcp']))
  assert.deepEqual(withSub.map(card => card.key), ['g/mcp/a', 'g/mcp/b', 'g/plain'])
})

test('分列：只保留有卡的层，层号升序，列内按名字排序', () => {
  const configs = [
    config('g/a', ['g/b']),
    config('g/b', ['g/c']),
    config('g/c'),
    config('g/z'),
  ]
  const lanes = lanesOf([configs[0], configs[3]], globalLevels(configs))
  // a 在第 2 层、z 在第 0 层：空掉的第 1 层不出列，列按层号升序。
  assert.deepEqual(lanes.map(lane => lane.level), [0, 2])
  assert.deepEqual(lanes[0].cards.map(card => card.name), ['z'])
})

test('分列：同层按短名排序', () => {
  const configs = [config('g/b'), config('g/a'), config('g/c')]
  const lanes = lanesOf(configs, globalLevels(configs))
  assert.equal(lanes.length, 1)
  assert.deepEqual(lanes[0].cards.map(card => card.name), ['a', 'b', 'c'])
})

test('次级组：名字第一段，无斜杠不算', () => {
  assert.equal(subGroupOf('mcp/browser'), 'mcp')
  assert.equal(subGroupOf('plain'), undefined)
  assert.deepEqual(subGroupsOf([config('g/mcp/x'), config('g/mcp/y'), config('g/plain')], 'g'), ['mcp'])
})

test('引用计数：只数直接引用，按目标所在组归并', () => {
  const selected = config('g/root', ['g/a', 'other/x', 'other/y'])
  const byKey = byKeyOf([selected, config('g/a'), config('other/x'), config('other/y')])
  assert.equal(refsIntoGroup(selected, 'g', byKey), 1)
  assert.equal(refsIntoGroup(selected, 'other', byKey), 2)
})

test('边的来源：自己写过的边优先', () => {
  const selected = config('g/root', ['g/a'], [{ tool: 't', state: 'exclude' }])
  const configs = [selected, config('g/a', [], [{ tool: 't', state: 'include' }])]
  const byKey = byKeyOf(configs)
  const resolved = resolveEdge(selected, 't', byKey, levelsFrom('g/root', byKey))
  assert.deepEqual(resolved, { state: 'exclude', origin: 'self', conflict: false })
})

test('边的来源：没自己写过就取最近一层引用带进来的', () => {
  const selected = config('g/root', ['g/a'])
  const configs = [
    selected,
    config('g/a', ['g/b']),
    config('g/b', [], [{ tool: 't', state: 'include' }]),
  ]
  const byKey = byKeyOf(configs)
  const resolved = resolveEdge(selected, 't', byKey, levelsFrom('g/root', byKey))
  assert.deepEqual(resolved, { state: 'include', origin: 'inherited', conflict: false })
})

test('边的来源：同层包含与排除打架按无结论处理', () => {
  const selected = config('g/root', ['g/a', 'g/b'])
  const configs = [
    selected,
    config('g/a', [], [{ tool: 't', state: 'include' }]),
    config('g/b', [], [{ tool: 't', state: 'exclude' }]),
  ]
  const byKey = byKeyOf(configs)
  const resolved = resolveEdge(selected, 't', byKey, levelsFrom('g/root', byKey))
  assert.equal(resolved.origin, 'inherited')
  assert.equal(resolved.conflict, true)
  assert.equal(resolved.state, 'unset')
})

test('边的来源：都没有就交给模式兜底', () => {
  const selected = config('g/root')
  const byKey = byKeyOf([selected])
  const resolved = resolveEdge(selected, 't', byKey, levelsFrom('g/root', byKey))
  assert.deepEqual(resolved, { state: 'unset', origin: 'mode', conflict: false })
  assert.equal(modeVerdict('whitelist'), 'exclude')
  assert.equal(modeVerdict('blacklist'), 'include')
})

test('三态循环：无关 → 包含 → 排除 → 无关', () => {
  assert.equal(nextEdge('unset'), 'include')
  assert.equal(nextEdge('include'), 'exclude')
  assert.equal(nextEdge('exclude'), 'unset')
})

test('工具分组：MCP 按服务器，其余合成一组，组内按名字', () => {
  const tools: ToolInfo[] = [
    { name: 'b', mcpServer: 'srv' },
    { name: 'a', mcpServer: 'srv' },
    { name: 'z' },
    { name: 'y' },
  ]
  const groups = toolGroupsOf(tools)
  assert.deepEqual(groups.map(group => group.kind), ['other', 'mcp'])
  assert.deepEqual(groups.map(group => group.label), ['', 'MCP · srv'])
  assert.deepEqual(groups[0].tools.map(tool => tool.name), ['y', 'z'])
  assert.deepEqual(groups[1].tools.map(tool => tool.name), ['a', 'b'])
})

test('工具分组：没有 mcpServer 的工具不会落进任何 MCP 组', () => {
  const tools: ToolInfo[] = [
    { name: 'plain' },
    { name: 'empty', mcpServer: '' },
    { name: 'real', mcpServer: 'srv' },
  ]
  const groups = toolGroupsOf(tools)
  const mcpGroups = groups.filter(group => group.kind === 'mcp')
  assert.deepEqual(mcpGroups.map(group => group.label), ['MCP · srv'])
  assert.deepEqual(mcpGroups[0].tools.map(tool => tool.name), ['real'])
  const other = groups.find(group => group.kind === 'other')
  assert.deepEqual(other?.tools.map(tool => tool.name), ['empty', 'plain'])
})

test('切换器开关：ui 缺失按可见处理（老 Host 行为不变）', () => {
  const snapshot = snapshotOf([])
  assert.equal(switcherVisible(snapshot), true)
  assert.equal(switcherVisible({ ...snapshot, ui: {} }), true)
  assert.equal(switcherVisible(null), true)
})

test('切换器开关：显式 false 才隐藏', () => {
  const snapshot = snapshotOf([])
  assert.equal(switcherVisible({ ...snapshot, ui: { showSwitcher: false } }), false)
})

test('切换器开关：显式 true 保持可见', () => {
  const snapshot = snapshotOf([])
  assert.equal(switcherVisible({ ...snapshot, ui: { showSwitcher: true } }), true)
})

test('切换器开关的注册判据：探测结果缺失一律按 true 兜底', () => {
  assert.equal(switcherEnabled(null), true)
  assert.equal(switcherEnabled(undefined), true)
  assert.equal(switcherEnabled({}), true)
  assert.equal(switcherEnabled({ showSwitcher: undefined }), true)
  assert.equal(switcherEnabled({ showSwitcher: true }), true)
})

test('切换器开关的注册判据：只有显式 false 才关掉', () => {
  assert.equal(switcherEnabled({ showSwitcher: false }), false)
  // 组件的第二道闸与注册判据必须同口径。
  assert.equal(switcherEnabled({ showSwitcher: false }), switcherVisible({ ...snapshotOf([]), ui: { showSwitcher: false } }))
})
// ── 子代理规则 ──────────────────────────────────────────────────────────

/** 造一条规则视图；默认是"未激活、无在线"。 */
function ruleOf(name: string, config: string | null = null, online = 0): SubagentRuleView {
  return { name, config, note: null, updated_at: '2026-01-01T00:00:00.000Z', online }
}

test('规则名字校验：与 Host 同规则（小写、字母开头、1-32 位、不能是 lead）', () => {
  assert.equal(ruleNameProblem(''), 'empty')
  assert.equal(ruleNameProblem('scout'), null)
  assert.equal(ruleNameProblem('a'), null)
  assert.equal(ruleNameProblem('a1-b'), null)
  assert.equal(ruleNameProblem('reviewer-2'), null)
  // 31 位尾 + 首字母 = 32：正好到上限。
  assert.equal(ruleNameProblem(`a${'b'.repeat(31)}`), null)
  // 33 位超长、大写、数字/连字符开头、下划线/空格都不合法。
  assert.equal(ruleNameProblem(`a${'b'.repeat(32)}`), 'pattern')
  assert.equal(ruleNameProblem('Scout'), 'pattern')
  assert.equal(ruleNameProblem('1scout'), 'pattern')
  assert.equal(ruleNameProblem('-scout'), 'pattern')
  assert.equal(ruleNameProblem('sc out'), 'pattern')
  assert.equal(ruleNameProblem('sc_out'), 'pattern')
  // 保留名单独一类，提示文案不同。
  assert.equal(ruleNameProblem('lead'), 'reserved')
  assert.equal(ruleNameProblem('lead-1'), null)
})

test('规则行：按名字字节序排，空配置归一成未激活，在线数归一成非负整数', () => {
  const rows = ruleRowsOf([
    ruleOf('zeta', 'g/a', 2),
    ruleOf('a1'),
    ruleOf('a-1', '   '),
    ruleOf('middle', 'g/b', 2.9),
  ])
  // 字节序：'-'(0x2d) < '1'(0x31)，与 Host 的 byText 一致（localeCompare 会给别的顺序）。
  assert.deepEqual(rows.map(row => row.name), ['a-1', 'a1', 'middle', 'zeta'])
  assert.deepEqual(rows.map(row => row.config), [null, null, 'g/b', 'g/a'])
  assert.deepEqual(rows.map(row => row.online), [0, 0, 2, 2])
})

test('规则行：坏在线数（负数 / NaN / Infinity）一律归零，不把脏数据画到界面上', () => {
  const rows = ruleRowsOf([ruleOf('a', null, -3), ruleOf('b', null, Number.NaN), ruleOf('c', null, Number.POSITIVE_INFINITY)])
  assert.deepEqual(rows.map(row => row.online), [0, 0, 0])
})

test('规则改名提示：只有在线数 > 0 才提示"已切换"', () => {
  assert.equal(switchedCount(undefined), 0)
  assert.equal(switchedCount(0), 0)
  assert.equal(switchedCount(2), 2)
  assert.equal(switchedCount(2.7), 2)
  assert.equal(switchedCount(-1), 0)
  assert.equal(switchedCount(Number.NaN), 0)
})

test('配置下拉：列全量配置，不按组过滤（user 与外部组都在）', () => {
  const options = ruleConfigOptions([
    config('ext/b'),
    config('user/z'),
    config('ext/a'),
  ])
  assert.deepEqual(options.map(option => option.key), ['ext/a', 'ext/b', 'user/z'])
  assert.deepEqual(options.map(option => option.group), ['ext', 'ext', 'user'])
  assert.deepEqual(options.map(option => option.name), ['a', 'b', 'z'])
})

test('配置下拉：空配置列表就是空选项（"未激活"由组件补在最前）', () => {
  assert.deepEqual(ruleConfigOptions([]), [])
})

test('规则指向的配置显示名：组显示名 + 配置名；未激活为 null；悬空退回原始 key', () => {
  const snapshot = snapshotOf([config('g/只读')])
  const groups = snapshot.groups
  assert.equal(ruleConfigLabel(null, snapshot.configs, groups, 'zh'), null)
  assert.equal(ruleConfigLabel('g/只读', snapshot.configs, groups, 'zh'), '组/只读')
  // 组没有中文显示名时退回 id/英文，不显示空。
  assert.equal(ruleConfigLabel('ext/x', snapshot.configs, groups, 'zh'), 'ext/x')
  // 指向的配置被删/改名：显示原始 key，而不是空白。
  assert.equal(ruleConfigLabel('g/不存在', snapshot.configs, groups, 'zh'), 'g/不存在')
})
