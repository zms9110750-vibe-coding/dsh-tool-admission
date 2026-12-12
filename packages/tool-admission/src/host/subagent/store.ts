/**
 * 子代理权限自己的持久化：**单独一个 `subagents.db`**，不跟准入配置共用一个库。
 *
 * 为什么单独开文件：这类数据（名字→配置、会话绑定）要能单独备份/删除，而且和
 * `admission.db` 的九张表没有任何关系；塞在一起只会让两个域互相拖累。
 *
 * 形状是**关系列**而不是主库的 `(key, value)` JSON 文档：
 *
 * - `subagent_rules(name PK, config, note, updated_at)`
 * - `subagent_sessions(session PK, name, config, exempt, updated_at)`
 * - `subagent_meta(key, value)` 存自己的 `schema_version`
 *
 * 打开参数复用 `sqlite.ts` 的 `openSqliteFile`（动态 import、WAL、busy_timeout、文件权限）；
 * 版本与表清单是这一层自己的：
 * - 版本更高 → `SchemaVersionError`，由 `openSubagentStorage` 折成降级（规则为空、绑定不生效）；
 * - 读入单行坏掉只丢那一行（计数 + 一条 warn），不让一行脏数据把整库打进降级。
 *
 * `config` 存**可读名**（`组/配置`），不拆成两列：配置删/改名时的级联就是按字符串匹配的。
 */

import type { DatabaseSync, StatementSync } from 'node:sqlite'
import { SchemaVersionError, StorageFailure, openSqliteFile } from '../storage/sqlite.js'
import type { SqliteDeps, SqliteLogger, SqliteOpenOptions } from '../storage/sqlite.js'

/** `subagents.db` 相对宿主 home 的位置；与主库同一套推导规则。 */
export const SUBAGENT_DATABASE_SEGMENTS = ['tool-admission', 'subagents.db'] as const

/** 子代理库自己的格式版本；表/行形状改动时递增。 */
export const SUBAGENT_SCHEMA_VERSION = 1

/** 子代理库的元数据表；与主库的 `admission_meta` 分开。 */
export const SUBAGENT_META_TABLE = 'subagent_meta'

/** 一条子代理规则。`config` 为 `null` = 命中但不激活。 */
export interface SubagentRuleRecord {
  readonly name: string
  readonly config: string | null
  readonly note: string | null
  readonly updated_at: string
}

/**
 * 一个子会话的权限绑定（**权威数据**）。
 *
 * `config` 为 `null` 且 `exempt` 为真 = 该会话不套任何准入配置；
 * 否则 `config` 是 `组/配置` 可读名。
 */
export interface SubagentSessionRecord {
  readonly session: string
  readonly name: string
  readonly config: string | null
  readonly exempt: boolean
  readonly updated_at: string
}

/** 子代理库的读写面；`degraded` 为真时规则为空、绑定不生效。 */
export interface SubagentStore {
  readonly degraded: boolean
  readonly degradedReason: string | undefined
  listRules(): readonly SubagentRuleRecord[]
  putRule(record: SubagentRuleRecord): Promise<void>
  removeRule(name: string): Promise<void>
  listSessions(): readonly SubagentSessionRecord[]
  putSession(record: SubagentSessionRecord): Promise<void>
  close(): Promise<void>
}

/** 打开参数；路径由调用方按宿主 home 规则解析好。 */
export interface SubagentStorageOptions {
  readonly path: string
  readonly busyTimeoutMs?: number
  readonly openTimeoutMs?: number
  readonly logger?: SqliteLogger
}

/** 打开结果：失败不抛，折成降级实现。 */
export interface SubagentStorage {
  readonly store: SubagentStore
  readonly degraded: boolean
  readonly degradedReason: string | undefined
}

const RULES_TABLE = 'subagent_rules'
const SESSIONS_TABLE = 'subagent_sessions'

/** 建表语句；全部 `IF NOT EXISTS`，对已存在的库是"补缺"。 */
const DDL: readonly string[] = [
  `CREATE TABLE IF NOT EXISTS "${SUBAGENT_META_TABLE}" (
    key   TEXT PRIMARY KEY,
    value TEXT NOT NULL
  ) STRICT`,
  `CREATE TABLE IF NOT EXISTS "${RULES_TABLE}" (
    name       TEXT PRIMARY KEY,
    config     TEXT,
    note       TEXT,
    updated_at TEXT NOT NULL
  ) STRICT`,
  `CREATE TABLE IF NOT EXISTS "${SESSIONS_TABLE}" (
    session    TEXT PRIMARY KEY,
    name       TEXT NOT NULL,
    config     TEXT,
    exempt     INTEGER NOT NULL CHECK (exempt IN (0, 1)),
    updated_at TEXT NOT NULL
  ) STRICT`,
]

/** 内存实现：默认是**降级**形态（规则为空、绑定不生效）；单测可显式要一个非降级实例。 */
export class MemorySubagentStore implements SubagentStore {
  readonly degraded: boolean
  readonly degradedReason: string | undefined
  private readonly rules = new Map<string, SubagentRuleRecord>()
  private readonly sessions = new Map<string, SubagentSessionRecord>()

  constructor(reason = '内存子代理库', degraded = true) {
    this.degraded = degraded
    this.degradedReason = degraded ? reason : undefined
  }

  listRules(): readonly SubagentRuleRecord[] {
    return [...this.rules.values()].sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
  }

  async putRule(record: SubagentRuleRecord): Promise<void> {
    this.rules.set(record.name, record)
  }

  async removeRule(name: string): Promise<void> {
    this.rules.delete(name)
  }

  listSessions(): readonly SubagentSessionRecord[] {
    return [...this.sessions.values()]
  }

  async putSession(record: SubagentSessionRecord): Promise<void> {
    this.sessions.set(record.session, record)
  }

  async close(): Promise<void> {
    // 没有介质要释放。
  }
}

/** 真实实现：`subagents.db` 一个文件一个连接。 */
export class SqliteSubagentStore implements SubagentStore {
  readonly degraded = false
  readonly degradedReason = undefined
  private readonly logger: SqliteLogger | undefined
  private closed = false

  private constructor(
    private readonly db: DatabaseSync,
    options: { readonly logger?: SqliteLogger },
  ) {
    this.logger = options.logger
  }

  /**
   * 打开（或创建）子代理库并备好 schema。
   * @throws `SchemaVersionError`（库太新）或 `StorageFailure`（其它打开/建表失败）。
   */
  static async open(
    options: SubagentStorageOptions,
    deps: SqliteDeps = {},
  ): Promise<SqliteSubagentStore> {
    const db = await openSqliteFile(options as SqliteOpenOptions, deps)
    try {
      ensureSchema(db, options.logger)
      return new SqliteSubagentStore(db, { ...(options.logger === undefined ? {} : { logger: options.logger }) })
    } catch (error) {
      try {
        db.close()
      } catch {
        // 收尾失败不覆盖真正的失败原因。
      }
      throw error
    }
  }

  listRules(): readonly SubagentRuleRecord[] {
    this.ensureUsable()
    const statement = this.db.prepare(
      `SELECT name, config, note, updated_at FROM "${RULES_TABLE}"`,
    )
    return this.collect(statement, 'subagent_rules', parseRule)
  }

  async putRule(record: SubagentRuleRecord): Promise<void> {
    this.ensureUsable()
    try {
      this.db
        .prepare(
          `INSERT INTO "${RULES_TABLE}" (name, config, note, updated_at) VALUES (?, ?, ?, ?)
           ON CONFLICT(name) DO UPDATE SET
             config = excluded.config, note = excluded.note, updated_at = excluded.updated_at`,
        )
        .run(record.name, record.config, record.note, record.updated_at)
    } catch (error) {
      throw toFailure('写入子代理规则', error)
    }
  }

  async removeRule(name: string): Promise<void> {
    this.ensureUsable()
    try {
      this.db.prepare(`DELETE FROM "${RULES_TABLE}" WHERE name = ?`).run(name)
    } catch (error) {
      throw toFailure('删除子代理规则', error)
    }
  }

  listSessions(): readonly SubagentSessionRecord[] {
    this.ensureUsable()
    const statement = this.db.prepare(
      `SELECT session, name, config, exempt, updated_at FROM "${SESSIONS_TABLE}"`,
    )
    return this.collect(statement, 'subagent_sessions', parseSession)
  }

  async putSession(record: SubagentSessionRecord): Promise<void> {
    this.ensureUsable()
    try {
      this.db
        .prepare(
          `INSERT INTO "${SESSIONS_TABLE}" (session, name, config, exempt, updated_at) VALUES (?, ?, ?, ?, ?)
           ON CONFLICT(session) DO UPDATE SET
             name = excluded.name, config = excluded.config,
             exempt = excluded.exempt, updated_at = excluded.updated_at`,
        )
        .run(record.session, record.name, record.config, record.exempt ? 1 : 0, record.updated_at)
    } catch (error) {
      throw toFailure('写入子代理会话绑定', error)
    }
  }

  async close(): Promise<void> {
    if (this.closed) return
    this.closed = true
    try {
      if (this.db.isTransaction) this.db.exec('ROLLBACK')
    } catch {
      // 已经不在事务里。
    }
    try {
      this.db.exec('PRAGMA wal_checkpoint(TRUNCATE)')
    } catch {
      // checkpoint 失败不影响关闭。
    }
    this.db.close()
  }

  private ensureUsable(): void {
    if (this.closed) throw new StorageFailure('tool-admission subagents: 连接已关闭')
  }

  /** 逐行解析；坏行只丢自己并计数（与主库同口径）。 */
  private collect<T>(
    statement: StatementSync,
    table: string,
    parse: (row: Record<string, unknown>) => T | undefined,
  ): T[] {
    const rows: T[] = []
    const skipped: string[] = []
    for (const raw of statement.all()) {
      const row = raw as Record<string, unknown>
      const parsed = parse(row)
      if (parsed === undefined) {
        skipped.push(`${table}:${String(row['name'] ?? row['session'] ?? '?')}`)
        continue
      }
      rows.push(parsed)
    }
    if (skipped.length > 0) {
      this.logger?.warn(
        `子代理库里有 ${skipped.length} 行读不懂，已跳过（${skipped.slice(0, 5).join(', ')}${
          skipped.length > 5 ? ' …' : ''
        }）`,
      )
    }
    return rows
  }
}

/** 打开子代理库；任何失败都折成降级实现，**绝不抛**。 */
export async function openSubagentStorage(
  options: SubagentStorageOptions,
  deps: SqliteDeps = {},
): Promise<SubagentStorage> {
  try {
    const store = await SqliteSubagentStore.open(options, deps)
    return { store, degraded: false, degradedReason: undefined }
  } catch (error) {
    const reason = `打开子代理库 '${options.path}' 失败：${describeError(error)}`
    options.logger?.warn(`tool-admission: ${reason}；子代理规则为空、绑定不生效`)
    return { store: new MemorySubagentStore(reason), degraded: true, degradedReason: reason }
  }
}

// ── schema ──────────────────────────────────────────────────────────────

function ensureSchema(db: DatabaseSync, logger: SqliteLogger | undefined): void {
  db.exec('BEGIN IMMEDIATE')
  try {
    for (const ddl of DDL) db.exec(ddl)
    const stored = readMeta(db, 'schema_version')
    if (stored !== undefined) {
      const onDisk = Number(stored)
      if (!Number.isFinite(onDisk)) {
        throw new StorageFailure(`子代理库的 ${SUBAGENT_META_TABLE}.schema_version 不是数字：${stored}`)
      }
      if (onDisk > SUBAGENT_SCHEMA_VERSION) {
        throw new SchemaVersionError(onDisk, SUBAGENT_SCHEMA_VERSION, '子代理库')
      }
    }
    if (stored === undefined || Number(stored) !== SUBAGENT_SCHEMA_VERSION) {
      writeMeta(db, 'schema_version', String(SUBAGENT_SCHEMA_VERSION))
    }
    if (readMeta(db, 'created_at') === undefined) {
      writeMeta(db, 'created_at', new Date().toISOString())
    }
    db.exec('COMMIT')
  } catch (error) {
    if (db.isTransaction) {
      try {
        db.exec('ROLLBACK')
      } catch {
        // 回滚失败也把原错误抛出去。
      }
    }
    logger?.warn(`tool-admission: 子代理库初始化失败：${describeError(error)}`)
    throw error
  }
}

function readMeta(db: DatabaseSync, key: string): string | undefined {
  const row = db.prepare(`SELECT value FROM "${SUBAGENT_META_TABLE}" WHERE key = ?`).get(key)
  if (row === undefined) return undefined
  const value = (row as { value?: unknown }).value
  return typeof value === 'string' ? value : String(value)
}

function writeMeta(db: DatabaseSync, key: string, value: string): void {
  db.prepare(
    `INSERT INTO "${SUBAGENT_META_TABLE}" (key, value) VALUES (?, ?)
     ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
  ).run(key, value)
}

// ── 行解析 ──────────────────────────────────────────────────────────────

function parseRule(row: Record<string, unknown>): SubagentRuleRecord | undefined {
  const name = row['name']
  const config = row['config']
  const note = row['note']
  const updatedAt = row['updated_at']
  if (typeof name !== 'string' || name === '') return undefined
  if (config !== null && typeof config !== 'string') return undefined
  if (note !== null && typeof note !== 'string') return undefined
  if (typeof updatedAt !== 'string') return undefined
  return { name, config, note, updated_at: updatedAt }
}

function parseSession(row: Record<string, unknown>): SubagentSessionRecord | undefined {
  const session = row['session']
  const name = row['name']
  const config = row['config']
  const exempt = row['exempt']
  const updatedAt = row['updated_at']
  if (typeof session !== 'string' || session === '') return undefined
  if (typeof name !== 'string' || name === '') return undefined
  if (config !== null && typeof config !== 'string') return undefined
  if (exempt !== 0 && exempt !== 1) return undefined
  if (typeof updatedAt !== 'string') return undefined
  return { session, name, config, exempt: exempt === 1, updated_at: updatedAt }
}

function toFailure(action: string, error: unknown): StorageFailure {
  if (error instanceof StorageFailure) return error
  return new StorageFailure(`tool-admission subagents: ${action}失败：${describeError(error)}`, error)
}

function describeError(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}
