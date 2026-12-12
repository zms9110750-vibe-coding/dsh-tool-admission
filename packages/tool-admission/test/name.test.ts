import { test } from 'node:test'
import assert from 'node:assert/strict'
import { normalizeConfigName, subGroupOf } from '../src/shared/name.js'

test('合法名：单段与「段/段」都原样通过', () => {
  assert.deepEqual(normalizeConfigName('全局'), { ok: true, name: '全局' })
  assert.deepEqual(normalizeConfigName('全局/读写'), { ok: true, name: '全局/读写' })
})

test('两个分隔符非法：最多只能有一个', () => {
  const result = normalizeConfigName('全局/读写/子')
  assert.equal(result.ok, false)
  if (!result.ok) assert.ok(result.reason.length > 0)
})

test('反斜杠统一成斜杠：判重与引用用同一个名字', () => {
  assert.deepEqual(normalizeConfigName('全局\\读写'), { ok: true, name: '全局/读写' })
  const slash = normalizeConfigName('全局/读写')
  const backslash = normalizeConfigName('全局\\读写')
  assert.ok(slash.ok && backslash.ok)
  if (slash.ok && backslash.ok) assert.equal(slash.name, backslash.name)
})

test('首尾分隔符、连续分隔符与空名都非法', () => {
  for (const raw of ['', '/全局', '全局/', '全局//读写']) {
    const result = normalizeConfigName(raw)
    assert.equal(result.ok, false, `应当拒绝：${JSON.stringify(raw)}`)
  }
})

test('subGroupOf：有分隔符取第一段且不带斜杠，单段没有次级组', () => {
  assert.equal(subGroupOf('全局/读写'), '全局')
  assert.equal(subGroupOf('全局'), null)
  // 非法名宁可不出次级组，也不显示一个不存在的段。
  assert.equal(subGroupOf('/读写'), null)
  assert.equal(subGroupOf('全局/'), null)
})
