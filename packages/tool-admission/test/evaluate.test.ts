import { test } from 'node:test'
import assert from 'node:assert/strict'
import { evaluate } from '../src/shared/graph.js'
import type { GroupNode } from '../src/shared/types.js'
import { config, configsOf } from './support.js'

test('就近定值：根上有显式边，更深层的相反意见不参与', () => {
  const configs = configsOf(
    config('root', 'whitelist', { shell: 'include' }, ['child']),
    config('child', 'whitelist', { shell: 'exclude' }),
  )
  assert.deepEqual(evaluate('root', configs, 'shell'), { kind: 'allowed' })
})

test('就近定值：最小层给出排除就是拒绝，by 只列那一层', () => {
  const configs = configsOf(
    config('root', 'whitelist', {}, ['mid']),
    config('mid', 'whitelist', { shell: 'exclude' }, ['deep']),
    config('deep', 'whitelist', { shell: 'include' }),
  )
  assert.deepEqual(evaluate('root', configs, 'shell'), {
    kind: 'denied',
    level: 1,
    by: ['mid'],
  })
})

test('跨组引用：被引用的配置在另一个组里，按同一张图算', () => {
  const userGroup: GroupNode = {
    id: 'user',
    display: { zh: '用户' },
    configs: [config('我的配置', 'whitelist', {}, ['共享/基础'])],
  }
  const mcpGroup: GroupNode = {
    id: 'mcp',
    display: { zh: 'MCP', en: 'MCP' },
    configs: [config('共享/基础', 'whitelist', { shell: 'exclude' })],
  }
  const configs = configsOf(...userGroup.configs, ...mcpGroup.configs)
  assert.deepEqual(evaluate('我的配置', configs, 'shell'), {
    kind: 'denied',
    level: 1,
    by: ['共享/基础'],
  })
})

test('多层取最小：更浅的包含压过更深的排除', () => {
  const configs = configsOf(
    config('root', 'whitelist', {}, ['a']),
    config('a', 'whitelist', { shell: 'include' }, ['b']),
    config('b', 'whitelist', {}, ['c']),
    config('c', 'whitelist', { shell: 'exclude' }),
  )
  assert.deepEqual(evaluate('root', configs, 'shell'), { kind: 'allowed' })
})

test('同层冲突：同一层一个包含一个排除 → 坏图，不静默取其一', () => {
  const configs = configsOf(
    config('root', 'whitelist', {}, ['a', 'b']),
    config('a', 'whitelist', { shell: 'include' }),
    config('b', 'blacklist', { shell: 'exclude' }),
  )
  assert.deepEqual(evaluate('root', configs, 'shell'), {
    kind: 'broken',
    reason: 'same-level-conflict',
    conflict: { level: 1, include: ['a'], exclude: ['b'] },
  })
})

test('最小层已定值时，更深层的同层冲突不影响结论', () => {
  // 判定只取"层号最小的那一层"；更深的打架不在这一层，因此不构成坏图。
  const configs = configsOf(
    config('root', 'whitelist', { shell: 'include' }, ['a', 'b']),
    config('a', 'whitelist', { shell: 'exclude' }),
    config('b', 'whitelist', { shell: 'include' }),
  )
  assert.deepEqual(evaluate('root', configs, 'shell'), { kind: 'allowed' })
})

test('成环：坏图 reason=cycle，带环路径', () => {
  const configs = configsOf(
    config('a', 'whitelist', { shell: 'include' }, ['b']),
    config('b', 'whitelist', { shell: 'exclude' }, ['a']),
  )
  assert.deepEqual(evaluate('a', configs, 'shell'), {
    kind: 'broken',
    reason: 'cycle',
    cycle: ['a', 'b', 'a'],
  })
})

test('无显式边：白名单默认排除，by 为空', () => {
  const configs = configsOf(
    config('root', 'whitelist', {}, ['child']),
    config('child', 'whitelist'),
  )
  assert.deepEqual(evaluate('root', configs, 'shell'), {
    kind: 'denied',
    level: 0,
    by: [],
  })
})

test('无显式边：黑名单默认包含', () => {
  const configs = configsOf(
    config('root', 'blacklist', {}, ['child']),
    config('child', 'blacklist'),
  )
  assert.deepEqual(evaluate('root', configs, 'shell'), { kind: 'allowed' })
})

test('unset 不表态：不能当成排除，仍按模式兜底', () => {
  const configs = configsOf(config('root', 'blacklist', { shell: 'unset' }))
  assert.deepEqual(evaluate('root', configs, 'shell'), { kind: 'allowed' })
})

test('引用指向不存在的配置：忽略这条引用，不抛异常', () => {
  const configs = configsOf(config('root', 'whitelist', { shell: 'include' }, ['已经不存在的配置']))
  assert.deepEqual(evaluate('root', configs, 'shell'), { kind: 'allowed' })
})

test('只有悬空引用时，等于没有显式边', () => {
  const configs = configsOf(config('root', 'whitelist', {}, ['已经不存在的配置']))
  assert.deepEqual(evaluate('root', configs, 'shell'), { kind: 'denied', level: 0, by: [] })
})
