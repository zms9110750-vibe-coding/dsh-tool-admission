import { test } from 'node:test'
import assert from 'node:assert/strict'
import { demoteOccupants, installDshPresets, mergePresets, occupantsOf, registrationsOf } from '../src/host/presets.js'
import type { DshPresetSpec, PresetHost, PresetSource } from '../src/host/presets.js'
import { dshPresetSchema } from '../src/host/storage/schema.js'

const spec = (sandbox: string, approval: string, name?: string): DshPresetSpec =>
  (name === undefined ? { sandbox, approval } : { sandbox, approval, name })

/** 只实现 `listConfigs` 的假注册表。 */
const source = (
  rows: readonly { key: string; name: string; prompt?: string; dshPreset?: { sandbox: string; approval: string } }[],
): PresetSource => ({ listConfigs: () => rows })

/** 最小宿主桩：`get` 按名字给服务，`inject` 不触发。 */
const host = (services: Record<string, unknown>): PresetHost => ({
  get: name => services[name],
  logger: () => ({ warn: () => {} }),
  on: () => () => {},
  inject: () => undefined,
})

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

test('登记表：拒绝话术进 description，空话术就不给这个字段', () => {
  const got = registrationsOf(source([
    { key: 'user/a', name: '甲', prompt: '只允许委托。', dshPreset: { sandbox: 'read-only', approval: 'ask' } },
    { key: 'user/b', name: '乙', prompt: '   ', dshPreset: { sandbox: 'read-only', approval: 'ask' } },
  ]))
  assert.equal(got.get('user/a')?.description, '只允许委托。')
  assert.equal('description' in (got.get('user/b') ?? {}), false)
})

test('合并：话术变了也要重写（DSH 用它当权限弹层的说明）', () => {
  const table: Record<string, DshPresetSpec> = { 'user/a': { ...spec('read-only', 'ask', '甲'), description: '旧' } }
  const installed = new Set(['user/a'])
  const next = new Map([['user/a', { ...spec('read-only', 'ask', '甲'), description: '新' }]])
  assert.equal(mergePresets(table, next, installed), true)
  assert.equal(table['user/a']?.description, '新')
})

test('占用：权限服务缺失时"没人能选"是可靠结论（不会锁死管理操作）', () => {
  const probe = occupantsOf(host({}), 'user/a')
  assert.deepEqual(probe.list, [])
  assert.equal(probe.reliable, true)
})

test('占用：读单个会话的权限抛错时同样算读不全', () => {
  const probe = occupantsOf(host({
    permissionPresets: { current: () => { throw new Error('projection not ready') } },
    agents: { list: () => [{ session: { id: 's1' } }] },
  }), 'user/a')
  assert.equal(probe.list.length, 0)
  assert.equal(probe.reliable, false)
})

test('占用：正常读数给出命中的会话与标题', () => {
  const probe = occupantsOf(host({
    permissionPresets: { current: (session: { id?: string }) => (session.id === 's1' ? 'user/a' : 'workspace-write') },
    agents: {
      list: () => [
        { session: { id: 's1', header: { title: '调研' } } },
        { session: { id: 's2' } },
      ],
    },
  }), 'user/a')
  assert.equal(probe.reliable, true)
  assert.deepEqual(probe.list.map(one => [one.id, one.label]), [['s1', '调研']])
})

test('占用：权限服务根本不在时，"没人能选"是可靠结论', () => {
  const probe = occupantsOf(host({ agents: { list: () => [] } }), 'user/a')
  assert.equal(probe.reliable, true)
  assert.deepEqual(probe.list, [])
})

test('降级：表里没有只读项时返回 -1，调用方据此不假装成功', () => {
  const moved: string[] = []
  const n = demoteOccupants(host({
    permissionPresets: {
      current: () => 'user/a',
      set: (_session: unknown, name: string) => { moved.push(name) },
      presets: { 'workspace-write': { sandbox: 'workspace-write' } },
    },
    agents: { list: () => [{ session: { id: 's1' } }] },
  }), 'user/a')
  assert.equal(n, -1)
  assert.deepEqual(moved, [])
})

test('降级：只读到只读项，且不会把自己当成目标', () => {
  const moved: string[] = []
  const n = demoteOccupants(host({
    permissionPresets: {
      current: () => 'user/a',
      set: (_session: unknown, name: string) => { moved.push(name) },
      presets: { 'user/a': { sandbox: 'read-only' }, 'viewer': { sandbox: 'read-only' } },
    },
    agents: { list: () => [{ session: { id: 's1' } }] },
  }), 'user/a')
  assert.equal(n, 1)
  assert.deepEqual(moved, ['viewer'])
})

test('注入就绪：服务一直不到货时保持不可用，不会假装注入成功', () => {
  const readiness = { ready: false, reason: '权限服务尚未注入' }
  installDshPresets(host({}), source([]), readiness)
  assert.equal(readiness.ready, false)
})

test('注入就绪：合并成功后才变可用', () => {
  const readiness = { ready: false, reason: '权限服务尚未注入' }
  const table: Record<string, DshPresetSpec> = {}
  const scopeHost = {
    ...host({}),
    inject: (_deps: readonly string[], callback: (scope: PresetHost) => unknown) => {
      callback({ ...host({ permissionPresets: { presets: table } }), logger: () => ({ warn: () => {} }) })
      return undefined
    },
  }
  installDshPresets(scopeHost, source([
    { key: 'user/a', name: '甲', dshPreset: { sandbox: 'read-only', approval: 'ask' } },
  ]), readiness)
  assert.equal(readiness.ready, true)
  assert.deepEqual(Object.keys(table), ['user/a'])
})
