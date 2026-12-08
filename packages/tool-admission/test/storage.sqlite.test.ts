import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { Context } from '@deepseek-ai/cordis'
import { Storage } from '@deepseek-ai/dsh-storage'
import { DomainFacility } from '@deepseek-ai/dsh-storage-domain'
import { openToolAdmissionDomain } from '../src/host/storage.js'
import type { ToolAdmissionRepository } from '../src/host/storage.js'
import { configKey } from '../src/host/storage/schema.js'
import type { ConfigRecord } from '../src/host/storage/schema.js'

/**
 * 后端是可选安装项：拿不到就 skip，而不是在别人的机器上变红。
 * 用动态 import 判定，静态 import 会把"没装"变成模块加载失败。
 */
let sqlite: typeof import('@deepseek-ai/dsh-storage-sqlite') | undefined
let importFailure = ''
try {
  sqlite = await import('@deepseek-ai/dsh-storage-sqlite')
} catch (error) {
  importFailure = error instanceof Error ? error.message : String(error)
}

const SKIP_REASON = `@deepseek-ai/dsh-storage-sqlite 不可用，跳过真实 SQLite 测试：${importFailure}`

interface Rig {
  readonly repo: ToolAdmissionRepository
  close(): Promise<void>
}

/** 按插件真实加载顺序搭一条链：cordis Context → storage hub → sqlite 后端 → 域设施。 */
async function openRig(
  module: typeof import('@deepseek-ai/dsh-storage-sqlite'),
  databasePath: string,
): Promise<Rig> {
  const ctx = new Context()
  const storage = new Storage(ctx)
  const backend = new module.SqliteStorageBackend({ path: databasePath, journalMode: 'wal' })
  storage.backend.register('sqlite', backend)

  const facility = new DomainFacility(ctx, { backend: 'sqlite' })
  storage.mount('domain', facility)

  const repo = await openToolAdmissionDomain({ storageDomain: facility })
  return {
    repo,
    async close(): Promise<void> {
      await repo.close()
      await backend.close()
    },
  }
}

function configOf(group: string, name: string): ConfigRecord {
  return {
    group,
    name,
    mode: 'blacklist',
    candidates: ['shell', 'browser'],
    prompt: '落盘话术',
    source: 'sqlite-test',
    listed: true,
  }
}

test('真实 SQLite：写一条 → 重启 repository → 读回，且行真的在 SQL 表里', async (t) => {
  if (sqlite === undefined) {
    t.skip(SKIP_REASON)
    return
  }

  const directory = await mkdtemp(join(tmpdir(), 'dsh-tool-admission-'))
  const databasePath = join(directory, 'store.sqlite')
  t.after(async () => {
    await rm(directory, { recursive: true, force: true })
  })

  const key = configKey('g', 'a')
  const otherKey = configKey('g', 'b')

  const first = await openRig(sqlite, databasePath)
  // 关键断言：没有被静默降级，否则后面的"落盘"全是假的。
  assert.equal(first.repo.degraded, false, first.repo.degradedReason)
  await first.repo.putGroup({
    id: 'g',
    display: { zh: '测试组' },
    owner: 'test',
    editable: true,
    working: true,
  })
  await first.repo.putConfig(configOf('g', 'a'))
  await first.repo.putEdge(key, 'shell', 'include')
  await first.repo.putEdge(key, 'browser', 'exclude')
  await first.repo.putRef(key, otherKey)
  await first.repo.putDirtyEdge(key, 'shell', 'exclude')
  await first.repo.putDirtyRef(key, otherKey, false)
  await first.repo.putDirtyConfig({ config: key, mode: 'whitelist', prompt: '覆盖话术' })
  await first.repo.setGroupState('g', key)
  await first.repo.setSessionState('s1', 'g', key)
  await first.close()

  // 绕过 repository 直接看介质：证明行确实被 SQLite 后端写进了 u_<unit>_<table>。
  const raw = new DatabaseSync(databasePath)
  try {
    const row = raw.prepare('SELECT COUNT(*) AS n FROM u_tool_admission_configs').get() as { n: number }
    assert.equal(row.n, 1)
    const edgeRow = raw.prepare('SELECT COUNT(*) AS n FROM u_tool_admission_edges').get() as { n: number }
    assert.equal(edgeRow.n, 2)
    const dirtyConfigRow = raw
      .prepare('SELECT COUNT(*) AS n FROM u_tool_admission_dirty_configs')
      .get() as { n: number }
    assert.equal(dirtyConfigRow.n, 1)
  } finally {
    raw.close()
  }

  // 重启：新后端、新域设施、新 Repository，只能从库里读。
  const second = await openRig(sqlite, databasePath)
  try {
    assert.equal(second.repo.degraded, false, second.repo.degradedReason)
    assert.equal(second.repo.getConfig('g', 'a')?.prompt, '落盘话术')
    assert.deepEqual(second.repo.listEdges(key).map((edge) => [edge.tool, edge.state]), [
      ['browser', 'exclude'],
      ['shell', 'include'],
    ])
    assert.deepEqual(second.repo.listRefs(key).map((ref) => ref.ref), [otherKey])
    assert.deepEqual(second.repo.listDirty(key).edges.map((edge) => [edge.tool, edge.state]), [
      ['shell', 'exclude'],
    ])
    assert.deepEqual(second.repo.listDirty(key).refs.map((ref) => [ref.ref, ref.included]), [
      [otherKey, false],
    ])
    assert.deepEqual(second.repo.getDirtyConfig(key), {
      config: key,
      mode: 'whitelist',
      prompt: '覆盖话术',
    })
    assert.equal(second.repo.getConfig('g', 'a')?.listed, true)
    assert.equal(second.repo.getGroupState('g')?.activeConfig, key)
    assert.deepEqual(second.repo.getSessionState('s1'), { g: key })
    assert.equal(second.repo.listGroups()[0]?.display.zh, '测试组')
  } finally {
    await second.close()
  }
})

test('真实 SQLite：删除配置的级联同样落到库里', async (t) => {
  if (sqlite === undefined) {
    t.skip(SKIP_REASON)
    return
  }

  const directory = await mkdtemp(join(tmpdir(), 'dsh-tool-admission-'))
  const databasePath = join(directory, 'store.sqlite')
  t.after(async () => {
    await rm(directory, { recursive: true, force: true })
  })

  const key = configKey('g', 'a')
  const first = await openRig(sqlite, databasePath)
  await first.repo.putConfig(configOf('g', 'a'))
  await first.repo.putEdge(key, 'shell', 'include')
  await first.repo.putDirtyEdge(key, 'shell', 'exclude')
  await first.repo.setSessionState('s1', 'g', key)
  await first.repo.deleteConfig('g', 'a')
  await first.close()

  // 再开一次：如果级联只改了内存没落库，这里会读回残留行。
  const second = await openRig(sqlite, databasePath)
  try {
    assert.equal(second.repo.getConfig('g', 'a'), undefined)
    assert.deepEqual(second.repo.listEdges(key), [])
    assert.deepEqual(second.repo.listDirty(key), { edges: [], refs: [] })
    assert.deepEqual(second.repo.getSessionState('s1'), {})
  } finally {
    await second.close()
  }
})

test('真实 SQLite：会话状态覆盖在重启后仍是最新值', async (t) => {
  if (sqlite === undefined) {
    t.skip(SKIP_REASON)
    return
  }

  const directory = await mkdtemp(join(tmpdir(), 'dsh-tool-admission-'))
  const databasePath = join(directory, 'store.sqlite')
  t.after(async () => {
    await rm(directory, { recursive: true, force: true })
  })

  const a = configKey('g', 'a')
  const b = configKey('g', 'b')
  const first = await openRig(sqlite, databasePath)
  await first.repo.setSessionState('s1', 'g', a)
  await first.repo.setSessionState('s1', 'g', b)
  await first.close()

  const second = await openRig(sqlite, databasePath)
  try {
    assert.deepEqual(second.repo.getSessionState('s1'), { g: b })
  } finally {
    await second.close()
  }
})
