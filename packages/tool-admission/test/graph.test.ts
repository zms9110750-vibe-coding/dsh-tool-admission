import { test } from 'node:test'
import assert from 'node:assert/strict'
import { levels, resolveScope } from '../src/shared/graph.js'
import { config, configsOf } from './support.js'

test('层号：BFS 最短路径，多条路径取最小', () => {
  // root → a 直达（1 层），root → b → a 是 2 层，应当取 1。
  const configs = configsOf(
    config('root', 'whitelist', {}, ['a', 'b']),
    config('a'),
    config('b', 'whitelist', {}, ['a']),
  )
  const result = levels('root', configs)
  assert.equal(result.cycle, undefined)
  assert.deepEqual(Object.fromEntries(result.levels), { root: 0, a: 1, b: 1 })
})

test('层号：根为 0，只有「包含」引用形成边', () => {
  const configs = configsOf(
    config('root', 'whitelist', {}, ['mid']),
    config('mid', 'whitelist', {}, ['leaf']),
    config('leaf'),
  )
  const result = levels('root', configs)
  assert.equal(result.levels.get('root'), 0)
  assert.equal(result.levels.get('mid'), 1)
  assert.equal(result.levels.get('leaf'), 2)
})

test('层号：悬空引用被忽略，不产生节点', () => {
  const configs = configsOf(config('root', 'whitelist', {}, ['不存在/配置']))
  const result = levels('root', configs)
  assert.equal(result.levels.has('不存在/配置'), false)
  assert.deepEqual(Object.fromEntries(result.levels), { root: 0 })
})

test('resolveScope：含根，只含可达且存在的配置', () => {
  const configs = configsOf(
    config('root', 'whitelist', {}, ['a', 'ghost']),
    config('a', 'whitelist', {}, ['b']),
    config('b'),
    config('孤岛'),
  )
  assert.deepEqual([...resolveScope('root', configs)].sort(), ['a', 'b', 'root'])
})

test('成环：返回首尾相接的环路径，且不抛异常', () => {
  const configs = configsOf(
    config('a', 'whitelist', {}, ['b']),
    config('b', 'whitelist', {}, ['a']),
  )
  const result = levels('a', configs)
  assert.deepEqual(result.cycle, ['a', 'b', 'a'])
})

test('自引用也算成环', () => {
  const configs = configsOf(config('a', 'whitelist', {}, ['a']))
  assert.deepEqual(levels('a', configs).cycle, ['a', 'a'])
})
