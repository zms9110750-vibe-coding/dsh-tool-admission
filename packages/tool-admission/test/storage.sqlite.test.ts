/**
 * 真实 SQLite 的存储测试：直接打在 `openToolAdmissionStorage` / `SqlitePersistence` 上。
 *
 * 这里**不打桩**：临时目录里的真文件、真 WAL、真重启。覆盖四组关键证据：
 * 1. 写入真的落盘（绕过 Repository 直接看表）+ 重启后读回；
 * 2. 版本更高的库被拒绝且文件一个字节没动；
 * 3. 坏行只丢那一行，`degraded` 保持 false；
 * 4. 旧版布局的文件被零拷贝认领，旧标记（`user_version` / `units`）不被改写。
 *
 * `node:sqlite` 是 Node 内置模块，但老运行时没有它：拿不到就整文件 skip，
 * 而不是在别人的机器上变红。
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { openToolAdmissionStorage } from '../src/host/storage.js'
import { MEMORY_PATH } from '../src/host/storage/sqlite.js'
import { configKey } from '../src/host/storage/schema.js'
import type { ConfigRecord } from '../src/host/storage/schema.js'

let sqliteFailure = ''
try {
  await import('node:sqlite')
} catch (error) {
  sqliteFailure = error instanceof Error ? error.message : String(error)
}
const SKIP_REASON = `当前运行时没有可用的 node:sqlite，跳过真实 SQLite 测试：${sqliteFailure}`

type SqliteApi = typeof import('node:sqlite')
type Database = InstanceType<SqliteApi['DatabaseSync']>

/** 同步打开一个原始连接（测试的"介质取证"用，不走插件代码）。 */
async function openRaw(path: string): Promise<Database> {
  const { DatabaseSync } = (await import('node:sqlite')) as SqliteApi
  return new DatabaseSync(path)
}

function firstColumn(db: Database, sql: string, ...params: readonly string[]): unknown {
  const row = db.prepare(sql).get(...params) as Record<string, unknown> | undefined
  return row === undefined ? undefined : Object.values(row)[0]
}

function tables(db: Database): string[] {
  return db
    .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'")
    .all()
    .map((row) => String((row as { name: unknown }).name))
}

function meta(db: Database, key: string): unknown {
  return firstColumn(db, 'SELECT value FROM admission_meta WHERE key = ?', key)
}

/** 临时目录 + 收尾清理；清理失败不覆盖真正的断言失败。 */
function tempDir(t: { after(fn: () => Promise<void>): void }): Promise<string> {
  return (async () => {
    const directory = await mkdtemp(join(tmpdir(), 'dsh-tool-admission-'))
    t.after(async () => {
      try {
        await rm(directory, { recursive: true, force: true })
      } catch {
        // 断言已经失败了就先让失败本身露出水面；Windows 上残留的句柄留给系统清理。
      }
    })
    return directory
  })()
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
  if (sqliteFailure !== '') {
    t.skip(SKIP_REASON)
    return
  }

  const directory = await tempDir(t)
  const databasePath = join(directory, 'store.sqlite')
  const key = configKey('g', 'a')
  const otherKey = configKey('g', 'b')

  const first = await openToolAdmissionStorage({ databasePath })
  // 关键断言：没有被静默降级，否则后面的"落盘"全是假的。
  assert.equal(first.degraded, false, first.degradedReason)
  await first.putGroup({
    id: 'g',
    display: { zh: '测试组' },
    owner: 'test',
    editable: true,
    working: true,
  })
  await first.putConfig(configOf('g', 'a'))
  await first.putEdge(key, 'shell', 'include')
  await first.putEdge(key, 'browser', 'exclude')
  await first.putRef(key, otherKey)
  await first.putDirtyEdge(key, 'shell', 'exclude')
  await first.putDirtyRef(key, otherKey, false)
  await first.putDirtyConfig({ config: key, mode: 'whitelist', prompt: '覆盖话术' })
  await first.setGroupState('g', key)
  await first.setSessionState('s1', 'g', key)
  await first.close()

  // 绕过 repository 直接看介质：证明行确实写进了 u_tool_admission_<表>。
  const raw = await openRaw(databasePath)
  try {
    assert.equal(firstColumn(raw, 'SELECT COUNT(*) FROM u_tool_admission_configs'), 1)
    assert.equal(firstColumn(raw, 'SELECT COUNT(*) FROM u_tool_admission_edges'), 2)
    assert.equal(firstColumn(raw, 'SELECT COUNT(*) FROM u_tool_admission_dirty_configs'), 1)
    assert.equal(firstColumn(raw, 'SELECT COUNT(*) FROM u_tool_admission_session_state'), 1)
    // 我们自己的版本标记在 admission_meta；旧后端的 user_version 一个字都不碰。
    assert.equal(meta(raw, 'schema_version'), '2')
    assert.equal(meta(raw, 'adopted_legacy_layout'), undefined)
    assert.equal(firstColumn(raw, 'PRAGMA user_version'), 0)
  } finally {
    raw.close()
  }

  // 重启：新连接、新 Repository，只能从库里读。
  const second = await openToolAdmissionStorage({ databasePath })
  try {
    assert.equal(second.degraded, false, second.degradedReason)
    assert.equal(second.getConfig('g', 'a')?.prompt, '落盘话术')
    assert.deepEqual(second.listEdges(key).map((edge) => [edge.tool, edge.state]), [
      ['browser', 'exclude'],
      ['shell', 'include'],
    ])
    assert.deepEqual(second.listRefs(key).map((ref) => ref.ref), [otherKey])
    assert.deepEqual(second.listDirty(key).edges.map((edge) => [edge.tool, edge.state]), [
      ['shell', 'exclude'],
    ])
    assert.deepEqual(second.listDirty(key).refs.map((ref) => [ref.ref, ref.included]), [
      [otherKey, false],
    ])
    assert.deepEqual(second.getDirtyConfig(key), {
      config: key,
      mode: 'whitelist',
      prompt: '覆盖话术',
    })
    assert.equal(second.getConfig('g', 'a')?.listed, true)
    assert.equal(second.getGroupState('g')?.activeConfig, key)
    assert.deepEqual(second.getSessionState('s1'), { g: key })
    assert.equal(second.listGroups()[0]?.display.zh, '测试组')
  } finally {
    await second.close()
  }
})

test('真实 SQLite：删除配置的级联同样落到库里', async (t) => {
  if (sqliteFailure !== '') {
    t.skip(SKIP_REASON)
    return
  }

  const directory = await tempDir(t)
  const databasePath = join(directory, 'store.sqlite')
  const key = configKey('g', 'a')

  const first = await openToolAdmissionStorage({ databasePath })
  await first.putConfig(configOf('g', 'a'))
  await first.putEdge(key, 'shell', 'include')
  await first.putDirtyEdge(key, 'shell', 'exclude')
  await first.setSessionState('s1', 'g', key)
  await first.deleteConfig('g', 'a')
  await first.close()

  // 再开一次：如果级联只改了内存没落库，这里会读回残留行。
  const second = await openToolAdmissionStorage({ databasePath })
  try {
    assert.equal(second.getConfig('g', 'a'), undefined)
    assert.deepEqual(second.listEdges(key), [])
    assert.deepEqual(second.listDirty(key), { edges: [], refs: [] })
    assert.deepEqual(second.getSessionState('s1'), {})
  } finally {
    await second.close()
  }
})

test('真实 SQLite：会话状态覆盖在重启后仍是最新值', async (t) => {
  if (sqliteFailure !== '') {
    t.skip(SKIP_REASON)
    return
  }

  const directory = await tempDir(t)
  const databasePath = join(directory, 'store.sqlite')
  const a = configKey('g', 'a')
  const b = configKey('g', 'b')

  const first = await openToolAdmissionStorage({ databasePath })
  await first.setSessionState('s1', 'g', a)
  await first.setSessionState('s1', 'g', b)
  await first.close()

  const second = await openToolAdmissionStorage({ databasePath })
  try {
    assert.deepEqual(second.getSessionState('s1'), { g: b })
  } finally {
    await second.close()
  }
})

test('真实 SQLite：`:memory:` 可用、不落盘（插件装配测试走的就是它）', async () => {
  if (sqliteFailure !== '') {
    return
  }

  const first = await openToolAdmissionStorage({ databasePath: MEMORY_PATH })
  assert.equal(first.degraded, false, first.degradedReason)
  await first.putConfig(configOf('g', 'a'))
  assert.equal(first.getConfig('g', 'a')?.name, 'a')
  await first.close()

  const second = await openToolAdmissionStorage({ databasePath: MEMORY_PATH })
  try {
    assert.deepEqual(second.listConfigs(), [], '新连接看不到上一次内存库里的东西')
  } finally {
    await second.close()
  }
})

test('版本更高的库：拒绝打开、降级到内存，且一个表都没建', async (t) => {
  if (sqliteFailure !== '') {
    t.skip(SKIP_REASON)
    return
  }

  const directory = await tempDir(t)
  const databasePath = join(directory, 'future.sqlite')

  const raw = await openRaw(databasePath)
  try {
    raw.exec('CREATE TABLE admission_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL) STRICT')
    raw.prepare('INSERT INTO admission_meta (key, value) VALUES (?, ?)').run('schema_version', '999')
  } finally {
    raw.close()
  }

  const repository = await openToolAdmissionStorage({ databasePath })
  try {
    assert.equal(repository.degraded, true)
    assert.match(repository.degradedReason ?? '', /v999 > v2/)
    assert.match(repository.degradedReason ?? '', /schema 版本是 999/)
  } finally {
    await repository.close()
  }

  // 拒绝必须落在"什么都没写"上：建表的 DDL 也一起回滚了。
  const after = await openRaw(databasePath)
  try {
    assert.deepEqual(
      tables(after).filter((name) => name.startsWith('u_tool_admission_')),
      [],
      '拒绝打开时不该留下任何记录表',
    )
    assert.equal(meta(after, 'schema_version'), '999', '自己的标记也不该被改写')
  } finally {
    after.close()
  }
})

test('旧版布局的库：零拷贝认领，旧标记不动，新写入照常', async (t) => {
  if (sqliteFailure !== '') {
    t.skip(SKIP_REASON)
    return
  }

  const directory = await tempDir(t)
  const databasePath = join(directory, 'legacy.sqlite')
  const key = configKey('g', 'a')

  // 复刻旧版 dsh-storage-sqlite 落下的文件：user_version=1 + units + u_* 表。
  const raw = await openRaw(databasePath)
  try {
    raw.exec('PRAGMA user_version = 1')
    raw.exec('CREATE TABLE units (name TEXT PRIMARY KEY, version INTEGER NOT NULL) STRICT')
    raw.prepare('INSERT INTO units (name, version) VALUES (?, ?)').run('tool_admission', 2)
    raw.exec('CREATE TABLE u_tool_admission_configs (key TEXT PRIMARY KEY, value TEXT NOT NULL) STRICT')
    raw.exec('CREATE TABLE u_tool_admission_edges (key TEXT PRIMARY KEY, value TEXT NOT NULL) STRICT')
    raw.prepare('INSERT INTO u_tool_admission_configs (key, value) VALUES (?, ?)').run(
      key,
      JSON.stringify(configOf('g', 'a')),
    )
    raw
      .prepare('INSERT INTO u_tool_admission_edges (key, value) VALUES (?, ?)')
      .run(`${key}\u001Fshell`, JSON.stringify({ config: key, tool: 'shell', state: 'include' }))
  } finally {
    raw.close()
  }

  const repository = await openToolAdmissionStorage({ databasePath })
  try {
    assert.equal(repository.degraded, false, repository.degradedReason)
    assert.equal(repository.getConfig('g', 'a')?.prompt, '落盘话术')
    assert.deepEqual(repository.listEdges(key).map((edge) => edge.tool), ['shell'])
    // 写一条新的：认领之后要能正常写。
    await repository.putEdge(key, 'browser', 'exclude')
  } finally {
    await repository.close()
  }

  const after = await openRaw(databasePath)
  try {
    assert.equal(firstColumn(after, 'SELECT COUNT(*) FROM u_tool_admission_edges'), 2)
    assert.equal(meta(after, 'schema_version'), '2')
    assert.equal(meta(after, 'adopted_legacy_layout'), '1')
    // 旧版插件的两处标记必须原样：改写它们会让回滚到旧版直接打不开。
    assert.equal(firstColumn(after, 'PRAGMA user_version'), 1)
    assert.equal(firstColumn(after, "SELECT version FROM units WHERE name = 'tool_admission'"), 2)
  } finally {
    after.close()
  }
})

test('坏行只丢那一行：JSON 坏 / 形状不对都被跳过，degraded 仍是 false', async (t) => {
  if (sqliteFailure !== '') {
    t.skip(SKIP_REASON)
    return
  }

  const directory = await tempDir(t)
  const databasePath = join(directory, 'store.sqlite')
  const key = configKey('g', 'a')

  const first = await openToolAdmissionStorage({ databasePath })
  await first.putConfig(configOf('g', 'a'))
  await first.close()

  // 直接把两种坏行塞进介质：一段不是 JSON、一段是 JSON 但形状不对。
  const raw = await openRaw(databasePath)
  try {
    raw.exec('PRAGMA ignore_check_constraints = ON')
    raw.prepare('INSERT INTO u_tool_admission_configs (key, value) VALUES (?, ?)').run(
      'g\u001Fbroken-json',
      '{not json',
    )
    raw.prepare('INSERT INTO u_tool_admission_configs (key, value) VALUES (?, ?)').run(
      'g\u001Fbroken-shape',
      JSON.stringify({ group: 1 }),
    )
    raw.prepare('INSERT INTO u_tool_admission_edges (key, value) VALUES (?, ?)').run(
      `${key}\u001Fghost`,
      JSON.stringify({ tool: 'ghost' }),
    )
  } finally {
    raw.close()
  }

  const warnings: string[] = []
  const repository = await openToolAdmissionStorage({
    databasePath,
    logger: { warn: (message: string) => warnings.push(message) },
  })
  try {
    assert.equal(repository.degraded, false, repository.degradedReason)
    assert.equal(repository.getConfig('g', 'a')?.name, 'a', '好行照常加载')
    assert.equal(repository.getConfig('g', 'broken-json'), undefined)
    assert.equal(repository.getConfig('g', 'broken-shape'), undefined)
    assert.deepEqual(repository.listEdges(key), [])
    assert.equal(warnings.length, 1, '坏行只报一条汇总 warn')
    assert.match(warnings[0]!, /3 行读不懂/)
  } finally {
    await repository.close()
  }
})

test('不是本插件的库：拒绝在上面建表，降级到内存', async (t) => {
  if (sqliteFailure !== '') {
    t.skip(SKIP_REASON)
    return
  }

  const directory = await tempDir(t)
  const databasePath = join(directory, 'someone-else.sqlite')

  const raw = await openRaw(databasePath)
  try {
    raw.exec('CREATE TABLE someone_else (x TEXT) STRICT')
  } finally {
    raw.close()
  }

  const repository = await openToolAdmissionStorage({ databasePath })
  try {
    assert.equal(repository.degraded, true)
    assert.match(repository.degradedReason ?? '', /不是本插件的库/)
  } finally {
    await repository.close()
  }

  const after = await openRaw(databasePath)
  try {
    assert.deepEqual(tables(after), ['someone_else'], '别人的库保持原样')
  } finally {
    after.close()
  }
})

test('两个连接写同一个文件：互不报错，重开后两边的行都在', async (t) => {  if (sqliteFailure !== '') {
    t.skip(SKIP_REASON)
    return
  }

  const directory = await tempDir(t)
  const databasePath = join(directory, 'shared.sqlite')
  const a = configKey('g', 'a')
  const b = configKey('g', 'b')

  const first = await openToolAdmissionStorage({ databasePath })
  const second = await openToolAdmissionStorage({ databasePath })
  try {
    assert.equal(first.degraded, false, first.degradedReason)
    assert.equal(second.degraded, false, second.degradedReason)
    await first.putConfig(configOf('g', 'a'))
    await second.putConfig(configOf('g', 'b'))
    // 各写各的，busy_timeout 内谁都不该抛。
    await first.putEdge(a, 'shell', 'include')
    await second.putEdge(b, 'browser', 'exclude')
  } finally {
    await first.close()
    await second.close()
  }

  const reopened = await openToolAdmissionStorage({ databasePath })
  try {
    assert.deepEqual(reopened.listConfigs().map((row) => row.name), ['a', 'b'])
    assert.deepEqual(reopened.listEdges(a).map((edge) => edge.tool), ['shell'])
    assert.deepEqual(reopened.listEdges(b).map((edge) => edge.tool), ['browser'])
  } finally {
    await reopened.close()
  }
})

test('真实 SQLite：子代理规则与会话豁免行落库，重开后读回', async (t) => {
  if (sqliteFailure !== '') {
    t.skip(SKIP_REASON)
    return
  }

  const directory = await tempDir(t)
  const databasePath = join(directory, 'rules.sqlite')

  const first = await openToolAdmissionStorage({ databasePath })
  try {
    assert.equal(first.degraded, false, first.degradedReason)
    await first.upsertSubagentRule({
      name: 'scout',
      config: 'user/只读',
      note: '只读侦察',
      updated_at: '2026-01-01T00:00:00.000Z',
    })
    await first.setSessionExempt('child-1', 'user', true)
    // 具体配置与豁免共用同一行：后写的覆盖先写的。
    await first.setSessionState('child-2', 'user', configKey('user', '只读'))
  } finally {
    await first.close()
  }

  // 介质取证：新表真的建了、行真的在。
  const raw = await openRaw(databasePath)
  try {
    assert.ok(tables(raw).includes('u_tool_admission_subagent_rules'))
    assert.equal(
      firstColumn(raw, "SELECT value FROM u_tool_admission_subagent_rules WHERE key = 'scout'") !== undefined,
      true,
    )
  } finally {
    raw.close()
  }

  const reopened = await openToolAdmissionStorage({ databasePath })
  try {
    assert.deepEqual(
      reopened.listSubagentRules().map((rule) => [rule.name, rule.config, rule.note]),
      [['scout', 'user/只读', '只读侦察']],
    )
    const states = reopened.listSessionStates()
    assert.deepEqual(
      states.map((row) => [row.session, row.config, row.exempt]),
      [
        ['child-1', null, true],
        ['child-2', configKey('user', '只读'), undefined],
      ],
    )
    assert.deepEqual(reopened.getSessionState('child-1'), {}, '豁免行不指向配置')
    assert.deepEqual(reopened.getSessionState('child-2'), { user: configKey('user', '只读') })
  } finally {
    await reopened.close()
  }
})
