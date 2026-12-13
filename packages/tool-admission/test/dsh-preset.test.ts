import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mergePresets, registrationsOf } from '../src/host/presets.js'
import type { DshPresetSpec, PresetSource } from '../src/host/presets.js'
import { dshPresetSchema } from '../src/host/storage/schema.js'

const spec = (sandbox: string, approval: string, name?: string): DshPresetSpec =>
  (name === undefined ? { sandbox, approval } : { sandbox, approval, name })

/** 只实现 `listConfigs` 的假注册表。 */
const source = (
  rows: readonly { key: string; name: string; dshPreset?: { sandbox: string; approval: string } }[],
): PresetSource => ({ listConfigs: () => rows })

test('登记表：只有带 dshPreset 的配置会进表，名字取配置名', () => {
  const got = registrationsOf(source([
    { key: 'user/a', name: '甲', dshPreset: { sandbox: 'read-only', approval: 'ask' } },
    { key: 'user/b', name: '乙' },
  ]))
  assert.deepEqual([...got.entries()], [['user/a', spec('read-only', 'ask', '甲')]])
})

test('合并：新增、覆盖、撤走陈旧的自有条目，别人的条目一个字节不动', () => {
  const table: Record<string, DshPresetSpec> = {
    'workspace-write': spec('workspace-write', 'ask'),
    'user/old': spec('read-only', 'ask'),
  }
  const installed = new Set(['user/old'])
  const registrations = new Map<string, DshPresetSpec>([['user/new', spec('danger-full-access', 'never', '新')]])

  const changed = mergePresets(table, registrations, installed)

  assert.equal(changed, true)
  assert.deepEqual(Object.keys(table).sort(), ['user/new', 'workspace-write'])
  assert.deepEqual(table['workspace-write'], spec('workspace-write', 'ask'), '内置项原样保留')
  assert.deepEqual([...installed], ['user/new'])
})

test('合并：同一批登记跑两遍是幂等的，第二次不改表也不该发通知', () => {
  const table: Record<string, DshPresetSpec> = {}
  const installed = new Set<string>()
  const registrations = new Map<string, DshPresetSpec>([['user/a', spec('read-only', 'ask', '甲')]])

  assert.equal(mergePresets(table, registrations, installed), true)
  const snapshot = { ...table }
  assert.equal(mergePresets(table, registrations, installed), false, '第二次没有改动')
  assert.deepEqual(table, snapshot)
})

test('合并：值变了要重写，只有名字变也算改', () => {
  const table: Record<string, DshPresetSpec> = { 'user/a': spec('read-only', 'ask', '甲') }
  const installed = new Set(['user/a'])
  assert.equal(mergePresets(table, new Map([['user/a', spec('read-only', 'ask', '甲（改名）')]]), installed), true)
  assert.equal(table['user/a']?.name, '甲（改名）')
})

test('合并：自己的 key 一个都不剩时全部撤掉', () => {
  const table: Record<string, DshPresetSpec> = { 'user/a': spec('read-only', 'ask'), 'read-only': spec('read-only', 'ask') }
  const installed = new Set(['user/a'])
  assert.equal(mergePresets(table, new Map(), installed), true)
  assert.deepEqual(Object.keys(table), ['read-only'])
  assert.equal(installed.size, 0)
})

test('预设形状：三个沙箱模式都收，两个审批策略都收', () => {
  for (const sandbox of ['read-only', 'workspace-write', 'danger-full-access']) {
    for (const approval of ['ask', 'never']) {
      assert.equal(dshPresetSchema.safeParse({ sandbox, approval }).success, true)
    }
  }
})

test('预设形状：缺字段、非法值、多余字段都不收', () => {
  assert.equal(dshPresetSchema.safeParse({ sandbox: 'read-only' }).success, false)
  assert.equal(dshPresetSchema.safeParse({ approval: 'ask' }).success, false)
  assert.equal(dshPresetSchema.safeParse({ sandbox: 'root', approval: 'ask' }).success, false)
  assert.equal(dshPresetSchema.safeParse({ sandbox: 'read-only', approval: 'yes' }).success, false)
  assert.equal(dshPresetSchema.safeParse({ sandbox: 'read-only', approval: 'ask', extra: 1 }).success, false)
})
