/**
 * 自己开的 SQLite 存储：不经过 `ctx.storageDomain`，直接对文件做 KV 读写。
 *
 * 为什么自己开（而不是路由到宿主的 sqlite 后端）：那条路把 `storage-domain` 的启动押在
 * 本插件运行时挂载的后端上——插件一关，`storage.backend.sqlite` 就不存在，`storageDomain`
 * 永远 pending，连带 workspace / schedule 等域全部挂掉。自己持有一个连接之后，准入的存储
 * 与宿主的存储栈彻底解耦：我们坏了只坏自己，宿主坏了也不影响我们。
 *
 * 介质形状与旧版 `dsh-storage-sqlite` 的 unit 布局逐字一致（`u_tool_admission_<表>`，
 * 行是 `(key, value)` 的 JSON 文档），所以旧库是**零拷贝认领**：建缺表、写自己的版本标记，
 * 行一个字节不动；旧版插件也仍能打开同一个文件（回滚安全）。
 *
 * 三条硬约束：
 *
 * 1. **`node:sqlite` 只能动态 import**。静态 import 会把 `node:sqlite` 拉进主入口：
 *    老 Electron 没有这个模块，整个插件就加载失败——而这次改造的全部目的就是消灭
 *    "存储把准入连坐"的失败模式。
 * 2. **写入同步做完再 resolve**。端口是 Promise，但这里不用 defer 攒批：
 *    Repository 的契约是"await 落库成功 → 才改内存"，把写排到下一个 tick 会让内存先改，
 *    崩溃/失败时两边分叉，正好和注册表写队列要防的那类 bug 同源。
 * 3. **读入单行坏掉只丢那一行**。JSON 解析失败或 zod 校验不过 → 跳过 + 计数 + 一条 warn，
 *    `degraded` 保持 false。配置数据不该因为一行坏掉就整库打不开。
 */

import { mkdir, open } from 'node:fs/promises'
import { dirname, resolve } from 'node:path'
import type { DatabaseSync, StatementSync } from 'node:sqlite'
import type { LoadedRows, Persistence } from './repository.js'
import {
  LEGACY_SCHEMA_TABLE,
  LEGACY_UNIT_NAME,
  META_TABLE,
  SCHEMA_DDL,
  TOOL_ADMISSION_SCHEMAS,
  TOOL_ADMISSION_TABLES,
  TOOL_ADMISSION_VERSION,
  recordTableName,
} from './schema.js'
import type { ToolAdmissionTable } from './schema.js'

/** `:memory:` 是 SQLite 自己的约定值：不落盘，单测与"临时库"都用它。 */
export const MEMORY_PATH = ':memory:'

/** 常态 busy 等待；写冲突在这里等，不立刻抛。 */
export const DEFAULT_BUSY_TIMEOUT_MS = 5_000

/**
 * 开库期的 busy 等待。比常态短：开库发生在插件装配里，长等会把宿主启动一起拖住；
 * 等到超时就降级到内存，用户至少还能用面板看到"改动不会保存"。
 */
export const DEFAULT_OPEN_TIMEOUT_MS = 1_500

/** 存储层日志嘴里真正用到的那一个方法。 */
export interface SqliteLogger {
  warn(message: string, ...args: unknown[]): void
}

/** 开库参数。路径由调用方解析好（宿主 home 规则不归存储层管）。 */
export interface SqliteOpenOptions {
  readonly path: string
  readonly busyTimeoutMs?: number
  readonly openTimeoutMs?: number
  /** 当前 profile 名；只用于"同一个库被不同 profile 打开"的一次性提醒。 */
  readonly profile?: string
  readonly logger?: SqliteLogger
}

/** 只给单测留的注入点：让"打不开库"这条降级线可以被确定性地触发。 */
export interface SqliteDeps {
  readonly openDatabase?: (
    path: string,
    options: { readonly timeoutMs: number },
  ) => Promise<DatabaseSync>
}

/**
 * 存储层自己抛的失败：消息里带 `tool-admission sqlite:` 前缀，`cause` 保留原始错误。
 * 已经包过的错误不再包第二层，免得 `detail` 变成一串套娃。
 */
export class StorageFailure extends Error {
  constructor(message: string, cause?: unknown) {
    super(message, cause === undefined ? undefined : { cause })
    this.name = 'StorageFailure'
  }
}

/**
 * 库版本比本插件新。单独一个类型是因为它是**唯一**一种"不是坏了、但不能碰"的失败：
 * 降级的原因要能一眼看出是"库太新"，而不是权限/磁盘那种。
 */
export class SchemaVersionError extends Error {
  constructor(
    readonly onDisk: number,
    readonly supported: number,
    where: string,
  ) {
    super(
      `${where} 的 schema 版本是 ${onDisk}，高于本插件支持的 ${supported}` +
        `（v${onDisk} > v${supported}）；拒绝打开，避免写坏更高版本的数据`,
    )
    this.name = 'SchemaVersionError'
  }
}

interface TableStatements {
  readonly upsert: StatementSync
  readonly remove: StatementSync
  readonly selectAll: StatementSync
}

/**
 * 一个文件 = 一个连接 = 一个 `SqlitePersistence`。
 *
 * 连接由 `open()` 建好、由 `close()` 释放；`put` / `deleteMany` 都在调用栈里同步写完
 * 才 resolve，`load()` 同步返回全量快照（端口本来就是同步读）。
 */
export class SqlitePersistence implements Persistence {
  private readonly statements = new Map<ToolAdmissionTable, TableStatements>()
  private readonly logger: SqliteLogger | undefined
  private readonly dataVersionStatement: StatementSync | undefined
  private closed = false
  /** 回滚失败后连接进入不可用状态；此后所有操作都拒绝，逼调用方重开。 */
  private failure: StorageFailure | undefined
  /** 上一次观测到的 `PRAGMA data_version`；别的连接提交过就会变。 */
  private dataVersion: number | undefined
  private concurrentWarned = false

  private constructor(
    private readonly db: DatabaseSync,
    options: { readonly logger?: SqliteLogger },
  ) {
    this.logger = options.logger
    for (const table of TOOL_ADMISSION_TABLES) {
      const physical = recordTableName(table)
      this.statements.set(table, {
        upsert: db.prepare(
          `INSERT INTO "${physical}" (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
        ),
        remove: db.prepare(`DELETE FROM "${physical}" WHERE key = ?`),
        selectAll: db.prepare(`SELECT key, value FROM "${physical}"`),
      })
    }
    // 可选的并发探测：有的 SQLite 构建把 PRAGMA 准备成语句会报错，那就干脆不做。
    try {
      this.dataVersionStatement = db.prepare('PRAGMA data_version')
    } catch {
      this.dataVersionStatement = undefined
    }
  }

  /**
   * 打开（或创建）库文件并把 schema 备好。
   *
   * @param options - 路径、超时与日志。
   * @param deps - 单测注入的打开点；缺省动态 `import('node:sqlite')`。
   * @returns 可用实例；任何一步失败都抛出，由 {@link openToolAdmissionStorage} 转成降级。
   */
  static async open(
    options: SqliteOpenOptions,
    deps: SqliteDeps = {},
  ): Promise<SqlitePersistence> {
    const path = options.path === MEMORY_PATH ? MEMORY_PATH : resolve(options.path)
    if (path !== MEMORY_PATH) await ensureDatabaseFile(path)

    const openDatabase = deps.openDatabase ?? defaultOpenDatabase
    const db = await openDatabase(path, {
      timeoutMs: options.openTimeoutMs ?? DEFAULT_OPEN_TIMEOUT_MS,
    })

    try {
      configureConnection(db, options.busyTimeoutMs ?? DEFAULT_BUSY_TIMEOUT_MS, options.logger)
      ensureSchema(db, path, options.profile, options.logger)
      return new SqlitePersistence(db, { logger: options.logger })
    } catch (error) {
      // 半开的连接必须收回去：否则文件锁与 -shm 会留在原地，下次 open 只会看到 BUSY。
      try {
        db.close()
      } catch {
        // 收尾失败不覆盖真正的失败原因。
      }
      throw error
    }
  }

  load(): LoadedRows {
    this.ensureUsable()
    const skipped: string[] = []

    const read = <T>(table: ToolAdmissionTable, parse: (value: unknown) => T | undefined): T[] => {
      const rows: T[] = []
      for (const row of this.statementsFor(table).selectAll.all()) {
        const record = row as { key?: unknown; value?: unknown }
        const key = typeof record.key === 'string' ? record.key : String(record.key)
        let decoded: unknown
        try {
          decoded = JSON.parse(String(record.value))
        } catch {
          skipped.push(`${table}:${key}`)
          continue
        }
        const parsed = parse(decoded)
        if (parsed === undefined) {
          skipped.push(`${table}:${key}`)
          continue
        }
        rows.push(parsed)
      }
      return rows
    }

    const rows: LoadedRows = {
      groups: read('groups', (value) => pick(TOOL_ADMISSION_SCHEMAS.groups.safeParse(value))),
      configs: read('configs', (value) => pick(TOOL_ADMISSION_SCHEMAS.configs.safeParse(value))),
      edges: read('edges', (value) => pick(TOOL_ADMISSION_SCHEMAS.edges.safeParse(value))),
      refs: read('refs', (value) => pick(TOOL_ADMISSION_SCHEMAS.refs.safeParse(value))),
      dirtyEdges: read('dirty_edges', (value) =>
        pick(TOOL_ADMISSION_SCHEMAS.dirty_edges.safeParse(value)),
      ),
      dirtyRefs: read('dirty_refs', (value) =>
        pick(TOOL_ADMISSION_SCHEMAS.dirty_refs.safeParse(value)),
      ),
      dirtyConfigs: read('dirty_configs', (value) =>
        pick(TOOL_ADMISSION_SCHEMAS.dirty_configs.safeParse(value)),
      ),
      groupStates: read('group_state', (value) =>
        pick(TOOL_ADMISSION_SCHEMAS.group_state.safeParse(value)),
      ),
      sessionStates: read('session_state', (value) =>
        pick(TOOL_ADMISSION_SCHEMAS.session_state.safeParse(value)),
      ),
    }

    if (skipped.length > 0) {
      const sample = skipped.slice(0, 5).join(', ')
      this.logger?.warn(
        `库里有 ${skipped.length} 行读不懂，已跳过（${sample}${
          skipped.length > 5 ? ' …' : ''
        }）；其余数据照常加载，degraded 保持 false`,
      )
    }
    return rows
  }

  async put(table: ToolAdmissionTable, key: string, value: unknown): Promise<void> {
    try {
      this.ensureUsable()
      const text = stringifyValue(table, key, value)
      this.noteConcurrentWrites()
      this.statementsFor(table).upsert.run(key, text)
    } catch (error) {
      throw toFailure('写入', error)
    }
  }

  async deleteMany(table: ToolAdmissionTable, keys: readonly string[]): Promise<void> {
    if (keys.length === 0) return
    try {
      this.ensureUsable()
      this.noteConcurrentWrites()
      const remove = this.statementsFor(table).remove
      const unique = [...new Set(keys)]

      // 一批一个事务：端口层能保证的原子性就在这里，跨调用的级联（deleteConfig）不在其中。
      this.db.exec('BEGIN IMMEDIATE')
      try {
        for (const key of unique) remove.run(key)
        this.db.exec('COMMIT')
      } catch (error) {
        if (this.db.isTransaction) {
          try {
            this.db.exec('ROLLBACK')
          } catch (rollbackError) {
            // 写入失败 + 回滚也失败：连接状态未知。记下来，此后所有操作都拒绝，
            // 逼调用方关掉重开——继续用只会把"未知状态"写成"确定错误"。
            this.failure = new StorageFailure(
              `tool-admission sqlite: 写入与回滚都失败，连接已不可用（需要关闭后重开）：${describeError(
                rollbackError,
              )}`,
              rollbackError,
            )
            throw this.failure
          }
        }
        throw error
      }
    } catch (error) {
      throw toFailure('删除', error)
    }
  }

  async close(): Promise<void> {
    if (this.closed) return
    this.closed = true
    try {
      if (this.db.isTransaction) this.db.exec('ROLLBACK')
    } catch {
      // 已经不在事务里（或连接已经坏了）：继续走关闭。
    }
    try {
      // 把 WAL 收回主文件，避免 -wal 越留越大；有别的连接在读时这次 checkpoint 会降级，无所谓。
      this.db.exec('PRAGMA wal_checkpoint(TRUNCATE)')
    } catch {
      // checkpoint 失败不影响关闭；SQLite 下次打开会自己恢复。
    }
    this.db.close()
  }

  private ensureUsable(): void {
    if (this.closed) throw new StorageFailure('tool-admission sqlite: 连接已关闭')
    if (this.failure !== undefined) throw this.failure
  }

  private statementsFor(table: ToolAdmissionTable): TableStatements {
    const statements = this.statements.get(table)
    if (statements === undefined) throw new StorageFailure(`tool-admission sqlite: 未知的表 '${table}'`)
    return statements
  }

  /**
   * 别的连接提交过，`PRAGMA data_version` 就会变。
   * 这不是锁——我们不做跨进程同步；它只负责把"两个进程在写同一个库、本进程的视图已过期"
   * 变成一条看得见的 warn，而不是等用户发现配置互相覆盖。
   */
  private noteConcurrentWrites(): void {
    const statement = this.dataVersionStatement
    if (statement === undefined) return
    let current: number
    try {
      const row = statement.get() as { data_version?: unknown }
      current = Number(row.data_version)
    } catch {
      return
    }
    if (!Number.isFinite(current)) return
    if (
      this.dataVersion !== undefined &&
      current !== this.dataVersion &&
      !this.concurrentWarned
    ) {
      this.concurrentWarned = true
      this.logger?.warn(
        '另一个进程刚刚写入过同一个数据库；本进程的内存视图可能已过期，' +
          '后写入的会覆盖先写入的（同一个 profile 只应有一个 DSH 进程在用这个库）',
      )
    }
    this.dataVersion = current
  }
}

/** 缺省打开点：**动态** import，编译后保持 `import()`，不在模块顶层拉 `node:sqlite`。 */
async function defaultOpenDatabase(
  path: string,
  options: { readonly timeoutMs: number },
): Promise<DatabaseSync> {
  const { DatabaseSync } = await import('node:sqlite')
  return new DatabaseSync(path, { timeout: options.timeoutMs })
}

/**
 * 打开一个**自带 schema** 的 SQLite 文件所需的介质准备：建目录/文件（0600）、动态 import、
 * WAL / synchronous / busy_timeout。业务表与版本检查留给调用方。
 *
 * 给 `subagents.db` 复用；与 `SqlitePersistence.open` 共用同一套打开参数，避免两个库
 * 的打开行为（超时、降级、文件权限）各写一套。
 */
export async function openSqliteFile(
  options: SqliteOpenOptions,
  deps: SqliteDeps = {},
): Promise<DatabaseSync> {
  const path = options.path === MEMORY_PATH ? MEMORY_PATH : resolve(options.path)
  if (path !== MEMORY_PATH) await ensureDatabaseFile(path)
  const openDatabase = deps.openDatabase ?? defaultOpenDatabase
  const db = await openDatabase(path, {
    timeoutMs: options.openTimeoutMs ?? DEFAULT_OPEN_TIMEOUT_MS,
  })
  try {
    configureConnection(db, options.busyTimeoutMs ?? DEFAULT_BUSY_TIMEOUT_MS, options.logger)
    return db
  } catch (error) {
    // 半开的连接必须收回去：否则文件锁与 -shm 会留在原地。
    try {
      db.close()
    } catch {
      // 收尾失败不覆盖真正的失败原因。
    }
    throw error
  }
}

/** 建父目录 + 独占创建文件（0600）；已存在就沿用原文件的权限与内容。 */
async function ensureDatabaseFile(path: string): Promise<void> {
  await mkdir(dirname(path), { recursive: true, mode: 0o700 })
  try {
    const handle = await open(path, 'wx', 0o600)
    await handle.close()
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
  }
}

/** WAL / 同步级别 / busy 等待。WAL 不可用时只 warn，不因此降级（读写仍可能正常）。 */
function configureConnection(
  db: DatabaseSync,
  busyTimeoutMs: number,
  logger: SqliteLogger | undefined,
): void {
  try {
    db.exec('PRAGMA journal_mode = WAL')
  } catch (error) {
    logger?.warn(
      `打不开 WAL 日志模式（${describeError(error)}）；退回默认 journal 模式，` +
        '写入会互斥得久一点，数据仍然一致',
    )
  }
  try {
    // WAL + NORMAL：进程崩溃/被杀不丢已提交事务，库始终一致；只有掉电可能丢最后几条提交。
    db.exec('PRAGMA synchronous = NORMAL')
  } catch {
    // 只为性能，失败用默认值即可。
  }
  db.exec(`PRAGMA busy_timeout = ${Math.max(0, Math.trunc(busyTimeoutMs))}`)
}

/**
 * 建表 / 认领旧库 / 版本检查，全部在一个 `BEGIN IMMEDIATE` 里。
 *
 * 判定顺序（每一条都对应一种真实现场）：
 *
 * 1. `admission_meta` 有版本 → 与本插件比对：低于等于直接开（低版本补表后刷标记），高于拒绝；
 * 2. 没有版本标记，但已经有本插件的表（或旧后端的 `units` 表） → 认领旧库：
 *    补缺表、把旧 `units` 里的版本记下来核对、写自己的标记，行一个字节不动；
 * 3. 没有任何本插件的表，却有别的表 → `databasePath` 指错了库：拒绝，绝不在别人的库里加表；
 * 4. 空库 → 全新建表并写标记。
 *
 * 拒绝（2 的高版本 / 3）都会 `ROLLBACK`，所以"拒绝"之后的文件与打开前一模一样。
 */
function ensureSchema(
  db: DatabaseSync,
  path: string,
  profile: string | undefined,
  logger: SqliteLogger | undefined,
): void {
  const before = listTables(db)
  const oursBefore = before.filter(isOurTableName)
  const foreignBefore = before.filter((table) => !isOurTableName(table))
  const hadLegacyUnits = before.includes(LEGACY_SCHEMA_TABLE)

  db.exec('BEGIN IMMEDIATE')
  try {
    for (const ddl of SCHEMA_DDL) db.exec(ddl)

    const stamped = readMeta(db, 'schema_version')
    if (stamped !== undefined) {
      const onDisk = Number(stamped)
      if (!Number.isFinite(onDisk)) {
        throw new StorageFailure(`数据库 '${path}' 的 ${META_TABLE}.schema_version 不是数字：${stamped}`)
      }
      if (onDisk > TOOL_ADMISSION_VERSION) {
        throw new SchemaVersionError(onDisk, TOOL_ADMISSION_VERSION, `数据库 '${path}'`)
      }
      if (onDisk < TOOL_ADMISSION_VERSION) {
        writeMeta(db, 'schema_version', String(TOOL_ADMISSION_VERSION))
      }
    } else if (oursBefore.length > 0 || hadLegacyUnits) {
      // 认领旧库：旧后端的单元格版本也要对得上，否则可能是更新版本写下的布局。
      const legacy = readLegacyUnitVersion(db, hadLegacyUnits)
      if (legacy !== undefined && legacy > TOOL_ADMISSION_VERSION) {
        throw new SchemaVersionError(legacy, TOOL_ADMISSION_VERSION, `数据库 '${path}' 的旧 unit`)
      }
      stampLegacyUnit(db, hadLegacyUnits)
      writeMeta(db, 'schema_version', String(TOOL_ADMISSION_VERSION))
      writeMeta(db, 'adopted_legacy_layout', '1')
    } else if (foreignBefore.length > 0) {
      throw new StorageFailure(
        `数据库 '${path}' 里已有别的表（${foreignBefore.slice(0, 3).join(', ')}${
          foreignBefore.length > 3 ? ' …' : ''
        }），看起来不是本插件的库；拒绝在上面建表`,
      )
    } else {
      writeMeta(db, 'schema_version', String(TOOL_ADMISSION_VERSION))
    }

    if (readMeta(db, 'created_at') === undefined) {
      writeMeta(db, 'created_at', new Date().toISOString())
    }
    rememberProfile(db, profile, logger)
    writeMeta(db, 'last_opened_at', new Date().toISOString())
    db.exec('COMMIT')
  } catch (error) {
    if (db.isTransaction) {
      try {
        db.exec('ROLLBACK')
      } catch {
        // 回滚失败也把原错误抛出去：调用方会关连接并降级。
      }
    }
    throw error
  }
}

/** 本插件可能拥有的所有物理表名（含元数据表）。 */
function isOurTableName(table: string): boolean {
  if (table === META_TABLE) return true
  return TOOL_ADMISSION_TABLES.some((name) => recordTableName(name) === table)
}

function listTables(db: DatabaseSync): string[] {
  const rows = db
    .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'")
    .all()
  return rows.map((row) => String((row as { name?: unknown }).name))
}

function readMeta(db: DatabaseSync, key: string): string | undefined {
  const row = db.prepare(`SELECT value FROM "${META_TABLE}" WHERE key = ?`).get(key)
  if (row === undefined) return undefined
  const value = (row as { value?: unknown }).value
  return typeof value === 'string' ? value : String(value)
}

function writeMeta(db: DatabaseSync, key: string, value: string): void {
  db.prepare(
    `INSERT INTO "${META_TABLE}" (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
  ).run(key, value)
}

/** 旧后端的单元版本；表不存在（全新库）时返回 undefined。 */
function readLegacyUnitVersion(db: DatabaseSync, present: boolean): number | undefined {
  if (!present) return undefined
  const row = db.prepare(`SELECT version FROM ${LEGACY_SCHEMA_TABLE} WHERE name = ?`).get(LEGACY_UNIT_NAME)
  if (row === undefined) return undefined
  const version = Number((row as { version?: unknown }).version)
  return Number.isFinite(version) ? version : undefined
}

/**
 * 旧库若带着 `units` 表，就保证有我们这一行（`INSERT OR IGNORE`，绝不覆盖已有版本）。
 *
 * 新库里我们**不建** `units`：旧版插件打开新库时会自己建表并写入版本，然后照常认领我们的
 * `u_*` 表——这就是"回滚到旧版仍可用"的那一半。同理 `PRAGMA user_version` 我们只读不写。
 */
function stampLegacyUnit(db: DatabaseSync, present: boolean): void {
  if (!present) return
  db.prepare(`INSERT OR IGNORE INTO ${LEGACY_SCHEMA_TABLE} (name, version) VALUES (?, ?)`).run(
    LEGACY_UNIT_NAME,
    TOOL_ADMISSION_VERSION,
  )
}

/**
 * 记住这个库上次被哪个 profile 打开。
 *
 * 路径保持 `dshHomePath('tool-admission','admission.db')`（它是共享 home，不随 profile 变），
 * 所以两个 profile 默认共用一份准入配置。这里只提醒、不改路径：按 profile 分目录会让已有
 * 用户升级后"配置消失"，比共用更糟。
 */
function rememberProfile(
  db: DatabaseSync,
  profile: string | undefined,
  logger: SqliteLogger | undefined,
): void {
  if (profile === undefined || profile === '') return
  const previous = readMeta(db, 'last_profile')
  if (previous !== undefined && previous !== profile) {
    logger?.warn(
      `这个库上次由 profile '${previous}' 打开，现在由 '${profile}' 打开；` +
        '两个 profile 会共用同一份准入配置（路径不随 profile 变是有意的；要隔离请显式配 databasePath）',
    )
  }
  writeMeta(db, 'last_profile', profile)
}

/** zod 的 `safeParse` 结果 → 值或"读不懂"。 */
function pick<T>(result: { success: true; data: T } | { success: false }): T | undefined {
  return result.success ? result.data : undefined
}

/** 序列化一行。`undefined` 不是合法值：写进去会变成 SQL NULL 触发 NOT NULL，这里提前说清楚。 */
function stringifyValue(table: ToolAdmissionTable, key: string, value: unknown): string {
  const text = JSON.stringify(value)
  if (text === undefined) {
    throw new StorageFailure(`tool-admission sqlite: 表 '${table}' 的键 '${key}' 序列化不出 JSON`)
  }
  return text
}

function toFailure(action: string, error: unknown): StorageFailure {
  if (error instanceof StorageFailure) return error
  return new StorageFailure(`tool-admission sqlite: ${action}失败：${describeError(error)}`, error)
}

function describeError(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}
