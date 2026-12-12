/**
 * 子代理库（`subagents.db`）的持久化测试：独立文件、独立 schema 版本、坏行跳过、打开失败降级。
 *
 * 与 `storage.sqlite.test.ts` 同口径：没有 `node:sqlite` 就整组 skip。
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  SqliteSubagentStore,
  SUBAGENT_SCHEMA_VERSION,
  openSubagentStorage,
} from '../src/host/subagent/store.js'

type SqliteApi = typeof import('node:sqlite')
type Database = InstanceType<SqliteApi['DatabaseSync']>

let sqliteFailure = ''
try {
  await import('node:sqlite')
} catch (error) {
  sqliteFailure = error instanceof Error ? error.message : String(error)
}
const SKIP_REASON = `当前运行时没有可用的 node:sqlite，跳过真实子代理库测试：${sqliteFailure}`

async function openRaw(path: string): Promise<Database> {
  const { DatabaseSync } = (await import('node:sqlite')) as SqliteApi
  return new DatabaseSync(path)
}

function tables(db: Database): string[] {
  return db
    .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'")
    .all()
    .map((row) => String((row as { name: unknown }).name))
}

function tempDir(t: { after(fn: () => Promise<void>): void }): Promise<string> {
  return (async () => {
    const directory = await mkdtemp(join(tmpdir(), 'dsh-subagent-store-'))
    t.after(async () => {
      try {
        await rm(directory, { recursive: true, force: true })
      } catch {
        // 清理失败不覆盖断言失败。
      }
    })
    return directory
  })()
}

/** 一条规则 / 一个会话绑定的固定夹具。 */
const rule = {
  name: 'scout',
  config: 'user/只读',
  note: '只读侦察',
  updated_at: '2026-01-01T00:00:00.000Z',
}

const session = {
  session: 'child-1',
  name: 'scout',
  config: 'user/只读',
  exempt: false,
  updated_at: '2026-01-01T00:00:00.000Z',
}

test('真实 SQLite：规则与会话绑定写进独立文件，重开后读回，schema 版本独立', async (t) => {
  if (sqliteFailure !== '') {
    t.skip(SKIP_REASON)
    return
  }

  const directory = await tempDir(t)
  const path = join(directory, 'subagents.db')

  const first = await SqliteSubagentStore.open({ path })
  try {
    await first.putRule(rule)
    await first.putSession(session)
    await first.putSession({ ...session, session: 'child-2', name: 'checker', config: null, exempt: true })
  } finally {
    await first.close()
  }

  // 介质取证：表、版本、真实列都在。
  const raw = await openRaw(path)
  try {
    assert.deepEqual(
      tables(raw).sort(),
      ['subagent_meta', 'subagent_rules', 'subagent_sessions'],
    )
    const meta = raw
      .prepare("SELECT value FROM subagent_meta WHERE key = 'schema_version'")
      .get() as { value?: unknown }
    assert.equal(String(meta.value), String(SUBAGENT_SCHEMA_VERSION))
    const row = raw
      .prepare('SELECT name, config, note, updated_at FROM subagent_rules WHERE name = ?')
      .get('scout') as Record<string, unknown>
    assert.deepEqual(
      [row['name'], row['config'], row['note'], row['updated_at']],
      [rule.name, rule.config, rule.note, rule.updated_at],
    )
  } finally {
    raw.close()
  }

  const reopened = await SqliteSubagentStore.open({ path })
  try {
    assert.deepEqual(reopened.listRules(), [rule])
    assert.deepEqual(
      reopened.listSessions().map((item) => [item.session, item.name, item.config, item.exempt]),
      [
        ['child-1', 'scout', 'user/只读', false],
        ['child-2', 'checker', null, true],
      ],
    )
  } finally {
    await reopened.close()
  }
})

test('真实 SQLite：版本比插件新 → 拒绝打开；openSubagentStorage 折成降级', async (t) => {
  if (sqliteFailure !== '') {
    t.skip(SKIP_REASON)
    return
  }

  const directory = await tempDir(t)
  const path = join(directory, 'subagents.db')

  const raw = await openRaw(path)
  try {
    raw.exec('CREATE TABLE subagent_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL) STRICT')
    raw.prepare('INSERT INTO subagent_meta (key, value) VALUES (?, ?)').run('schema_version', '999')
  } finally {
    raw.close()
  }

  await assert.rejects(SqliteSubagentStore.open({ path }), /高于本插件支持的/)

  const warnings: string[] = []
  const storage = await openSubagentStorage({ path, logger: { warn: (message: string) => warnings.push(message) } })
  try {
    assert.equal(storage.degraded, true)
    assert.match(storage.degradedReason ?? '', /高于本插件支持的/)
    assert.deepEqual(storage.store.listRules(), [])
    assert.equal(warnings.length >= 1, true)
  } finally {
    await storage.store.close()
  }
})

test('打不开就降级：规则为空、写入只进内存、degraded 为真', async () => {
  const storage = await openSubagentStorage(
    { path: ':memory:' },
    {
      openDatabase: async () => {
        throw new Error('这一轮测试故意不让 SQLite 打开')
      },
    },
  )
  try {
    assert.equal(storage.degraded, true)
    assert.match(storage.degradedReason ?? '', /故意不让/)
    assert.deepEqual(storage.store.listRules(), [])
    await storage.store.putRule(rule)
    assert.deepEqual(storage.store.listRules().map((item) => item.name), ['scout'])
  } finally {
    await storage.store.close()
  }
})

test('真实 SQLite：读入单行坏掉只丢那一行', async (t) => {
  if (sqliteFailure !== '') {
    t.skip(SKIP_REASON)
    return
  }

  const directory = await tempDir(t)
  const path = join(directory, 'subagents.db')

  const first = await SqliteSubagentStore.open({ path })
  await first.putRule(rule)
  await first.close()

  const raw = await openRaw(path)
  try {
    // 形状能落库、语义读不懂：空名字。
    raw
      .prepare('INSERT INTO subagent_rules (name, config, note, updated_at) VALUES (?, ?, ?, ?)')
      .run('', 'user/只读', null, '2026-01-01T00:00:00.000Z')
    raw
      .prepare('INSERT INTO subagent_sessions (session, name, config, exempt, updated_at) VALUES (?, ?, ?, ?, ?)')
      .run('bad-session', '', null, 0, '2026-01-01T00:00:00.000Z')
  } finally {
    raw.close()
  }

  const warnings: string[] = []
  const reopened = await SqliteSubagentStore.open({
    path,
    logger: { warn: (message: string) => warnings.push(message) },
  })
  try {
    assert.deepEqual(reopened.listRules().map((item) => item.name), ['scout'])
    assert.deepEqual(reopened.listSessions(), [])
    assert.equal(warnings.length >= 1, true)
  } finally {
    await reopened.close()
  }
})
