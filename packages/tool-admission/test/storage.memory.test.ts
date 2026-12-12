import { test } from 'node:test'
import assert from 'node:assert/strict'
import { openToolAdmissionStorage } from '../src/host/storage.js'
import {
  createRepository,
  MemoryPersistence,
} from '../src/host/storage/repository.js'
import type {
  LoadedRows,
  Persistence,
  ToolAdmissionRepository,
} from '../src/host/storage/repository.js'
import { configKey, sessionStateKey } from '../src/host/storage/schema.js'
import type { ConfigRecord, ToolAdmissionTable } from '../src/host/storage/schema.js'

/** 一份最小配置；每个用例只覆盖自己关心的字段。 */
function configOf(group: string, name: string): ConfigRecord {
  return {
    group,
    name,
    mode: 'whitelist',
    candidates: ['shell'],
    prompt: '测试话术',
    source: 'test',
  }
}

/**
 * 降级路径：注入一个必失败的打开点 —— 等价于"磁盘满 / 权限不够 / 没有 node:sqlite"。
 * 不靠"随便给个坏路径"碰运气：那种写法在别的平台上可能真的能建出来。
 */
async function memoryRepository(): Promise<ToolAdmissionRepository> {
  return openToolAdmissionStorage(
    { databasePath: ':memory:' },
    {
      openDatabase: async () => {
        throw new Error('这一轮测试故意不让 SQLite 打开')
      },
    },
  )
}

/** 可注入失败的端口，用来验证"落库失败不改内存"。 */
class FlakyPersistence extends MemoryPersistence {
  failPut = false
  failDelete = false

  override async put(table: ToolAdmissionTable, key: string, value: unknown): Promise<void> {
    if (this.failPut) throw new Error('write failed')
    await super.put(table, key, value)
  }

  override async deleteMany(table: ToolAdmissionTable, keys: readonly string[]): Promise<void> {
    if (this.failDelete) throw new Error('delete failed')
    await super.deleteMany(table, keys)
  }
}

test('降级：打不开 SQLite 时给内存实现，并写明原因', async () => {
  const repo = await memoryRepository()
  assert.equal(repo.degraded, true)
  assert.match(repo.degradedReason ?? '', /SQLite/)
  assert.match(repo.degradedReason ?? '', /故意不让/)

  // 降级实现必须是可用的，而不是只回一个空壳。
  await repo.putConfig(configOf('g', 'a'))
  assert.equal(repo.getConfig('g', 'a')?.mode, 'whitelist')
})

test('建配置：写入后可读，列表按组名和配置名稳定排序', async () => {
  const repo = await memoryRepository()
  await repo.putGroup({ id: 'g2', display: { zh: '第二组' }, owner: 'agent', editable: true, working: true })
  await repo.putGroup({ id: 'g1', display: {}, owner: 'agent', editable: false, working: false })
  await repo.putConfig(configOf('g2', 'b'))
  await repo.putConfig(configOf('g1', 'a'))

  assert.equal(repo.getConfig('g1', 'a')?.name, 'a')
  assert.equal(repo.getConfig('g1', 'nope'), undefined)
  assert.deepEqual(repo.listGroups().map((group) => group.id), ['g1', 'g2'])
  assert.deepEqual(repo.listConfigs().map((config) => [config.group, config.name]), [
    ['g1', 'a'],
    ['g2', 'b'],
  ])
})

test('写边：include/exclude 落库，unset 等于删除该行', async () => {
  const repo = await memoryRepository()
  const key = configKey('g', 'a')

  await repo.putEdge(key, 'shell', 'include')
  await repo.putEdge(key, 'browser', 'exclude')
  assert.deepEqual(repo.listEdges(key).map((edge) => [edge.tool, edge.state]), [
    ['browser', 'exclude'],
    ['shell', 'include'],
  ])

  await repo.putEdge(key, 'shell', 'unset')
  assert.deepEqual(repo.listEdges(key).map((edge) => edge.tool), ['browser'])
})

test('写脏数据：脏边含 unset 墓碑，脏引用含删除墓碑，clearDirty 只清该配置', async () => {
  const repo = await memoryRepository()
  const a = configKey('g', 'a')
  const b = configKey('g', 'b')

  await repo.putDirtyEdge(a, 'shell', 'include')
  await repo.putDirtyEdge(a, 'browser', 'unset')
  await repo.putDirtyRef(a, configKey('g', 'c'), true)
  await repo.putDirtyRef(a, configKey('g', 'd'), false)
  await repo.putDirtyEdge(b, 'shell', 'exclude')

  const dirty = repo.listDirty(a)
  assert.deepEqual(dirty.edges.map((edge) => [edge.tool, edge.state]), [
    ['browser', 'unset'],
    ['shell', 'include'],
  ])
  assert.deepEqual(dirty.refs.map((ref) => [ref.ref, ref.included]), [
    [configKey('g', 'c'), true],
    [configKey('g', 'd'), false],
  ])

  await repo.clearDirty(a)
  assert.deepEqual(repo.listDirty(a), { edges: [], refs: [] })
  // 别的配置的脏数据不受影响。
  assert.equal(repo.listDirty(b).edges.length, 1)
})

test('写脏配置：模式/话术覆盖共用一行，清脏与级联删除都带上它', async () => {
  const repo = await memoryRepository()
  const a = configKey('g', 'a')
  const b = configKey('g', 'b')

  // listed 是可选字段：不写也能读，写了就要原样读回。
  await repo.putConfig({ ...configOf('g', 'a'), listed: true })
  assert.equal(repo.getConfig('g', 'a')?.listed, true)
  assert.equal(repo.getConfig('g', 'a')?.candidates.length, 1)

  await repo.putDirtyConfig({ config: a, mode: 'blacklist' })
  await repo.putDirtyConfig({ config: a, mode: 'blacklist', prompt: '覆盖话术' })
  assert.deepEqual(repo.getDirtyConfig(a), { config: a, mode: 'blacklist', prompt: '覆盖话术' })
  assert.equal(repo.getDirtyConfig(b), undefined)

  await repo.putDirtyEdge(a, 'shell', 'include')
  await repo.clearDirty(a)
  assert.equal(repo.getDirtyConfig(a), undefined)
  assert.deepEqual(repo.listDirty(a), { edges: [], refs: [] })

  // 删除配置时脏配置行也必须一起走，否则重开后会留下无主覆盖。
  await repo.putDirtyConfig({ config: b, mode: 'blacklist', prompt: 'b 的话术' })
  await repo.deleteConfig('g', 'b')
  assert.equal(repo.getDirtyConfig(b), undefined)
})

test('引用可删、状态可全量读出', async () => {
  const repo = await memoryRepository()
  const a = configKey('g', 'a')
  const b = configKey('g', 'b')

  await repo.putRef(a, b)
  assert.deepEqual(repo.listRefs(a).map((ref) => ref.ref), [b])
  await repo.deleteRef(a, b)
  assert.deepEqual(repo.listRefs(a), [])

  await repo.setGroupState('g', a)
  await repo.setSessionState('s2', 'g', b)
  await repo.setSessionState('s1', 'g', a)
  assert.deepEqual(repo.listGroupStates(), [{ group: 'g', activeConfig: a }])
  assert.deepEqual(
    repo.listSessionStates().map((row) => [row.session, row.group, row.config]),
    [
      ['s1', 'g', a],
      ['s2', 'g', b],
    ],
  )
})

test('会话状态：后写覆盖前写，null 取消该组，多组互不影响', async () => {
  const repo = await memoryRepository()
  const a = configKey('g', 'a')
  const b = configKey('g', 'b')

  await repo.setSessionState('s1', 'g', a)
  await repo.setSessionState('s1', 'g', b)
  await repo.setSessionState('s1', 'other', a)
  assert.deepEqual(repo.getSessionState('s1'), { g: b, other: a })
  assert.deepEqual(repo.getSessionState('unknown'), {})

  await repo.setSessionState('s1', 'g', null)
  assert.deepEqual(repo.getSessionState('s1'), { other: a })
})

test('删除配置：级联清边、引用（含反向）、脏数据、会话选择，并把组激活项置空', async () => {
  const repo = await memoryRepository()
  const target = configKey('g1', 'a')
  const other = configKey('g2', 'b')

  await repo.putGroup({ id: 'g1', display: {}, owner: 'agent', editable: true, working: true })
  await repo.putGroup({ id: 'g2', display: {}, owner: 'agent', editable: true, working: true })
  await repo.putConfig(configOf('g1', 'a'))
  await repo.putConfig(configOf('g2', 'b'))

  await repo.putEdge(target, 'shell', 'include')
  await repo.putRef(target, other)
  await repo.putRef(other, target)
  await repo.putDirtyEdge(target, 'shell', 'exclude')
  await repo.putDirtyRef(other, target, false)
  await repo.setGroupState('g1', target)
  await repo.setSessionState('s1', 'g1', target)
  await repo.setSessionState('s2', 'g2', other)

  await repo.deleteConfig('g1', 'a')

  assert.equal(repo.getConfig('g1', 'a'), undefined)
  assert.deepEqual(repo.listEdges(target), [])
  assert.deepEqual(repo.listRefs(target), [])
  assert.deepEqual(repo.listDirty(target), { edges: [], refs: [] })
  assert.deepEqual(repo.listRefs(other), [])
  assert.deepEqual(repo.listDirty(other).refs, [])
  assert.equal(repo.getGroupState('g1')?.activeConfig, null)
  assert.deepEqual(repo.getSessionState('s1'), {})
  // 无关会话原样保留。
  assert.deepEqual(repo.getSessionState('s2'), { g2: other })
  // 其它配置本身还在。
  assert.equal(repo.getConfig('g2', 'b')?.name, 'b')
})

test('落库失败不改内存：写入拒绝时索引保持旧值', async () => {
  const persistence = new FlakyPersistence()
  const repo = createRepository(persistence, { degraded: false })

  persistence.failPut = true
  await assert.rejects(repo.putConfig(configOf('g', 'a')), /write failed/)
  assert.deepEqual(repo.listConfigs(), [])

  persistence.failDelete = true
  await assert.rejects(repo.deleteConfig('g', 'a'), /delete failed/)
})

test('落库失败不改内存：删除拒绝时行与边都还在', async () => {
  const persistence = new FlakyPersistence()
  const repo = createRepository(persistence, { degraded: false })
  const key = configKey('g', 'a')
  await repo.putConfig(configOf('g', 'a'))
  await repo.putEdge(key, 'shell', 'include')

  persistence.failDelete = true
  await assert.rejects(repo.deleteConfig('g', 'a'), /delete failed/)

  assert.equal(repo.getConfig('g', 'a')?.name, 'a')
  assert.equal(repo.listEdges(key).length, 1)
})

test('内存实现可重建：同一端口上新建 Repository 能读回已写数据', async () => {
  const persistence = new MemoryPersistence()
  const first = createRepository(persistence, { degraded: false })
  const key = configKey('g', 'a')
  await first.putConfig(configOf('g', 'a'))
  await first.putEdge(key, 'shell', 'include')
  await first.putDirtyConfig({ config: key, mode: 'blacklist', prompt: '覆盖话术' })
  await first.setSessionState('s1', 'g', key)

  const second = createRepository(persistence, { degraded: false })
  assert.equal(second.degraded, false)
  assert.equal(second.getConfig('g', 'a')?.prompt, '测试话术')
  assert.deepEqual(second.listEdges(key).map((edge) => edge.state), ['include'])
  assert.deepEqual(second.getDirtyConfig(key), {
    config: key,
    mode: 'blacklist',
    prompt: '覆盖话术',
  })
  assert.deepEqual(second.getSessionState('s1'), { g: key })
})

test('端口契约：全量快照类型覆盖十张表', async () => {
  const persistence: Persistence = new MemoryPersistence()
  const rows: LoadedRows = persistence.load()
  assert.deepEqual(Object.keys(rows).sort(), [
    'configs',
    'dirtyConfigs',
    'dirtyEdges',
    'dirtyRefs',
    'edges',
    'groupStates',
    'groups',
    'refs',
    'sessionStates',
    'subagentRules',
  ])
  assert.equal(typeof sessionStateKey('s', 'g'), 'string')
})
