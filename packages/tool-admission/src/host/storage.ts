/**
 * 工具准入存储层的入口。
 *
 * 上层只需要 `openToolAdmissionStorage(options)`：成功拿到自己开的 SQLite 支撑的 Repository，
 * 失败拿到同接口的内存实现，且 `degraded` 写明原因。
 *
 * 存储不可用不该让整个插件起不来——准入配置读不到等于"没有配置"，
 * 比根本没有准入服务好处理得多。也正因为如此，这里**不抛异常**：所有失败都变成
 * `degraded: true` + 一句原因，由装配层统一 warn 一次（避免一处降级报两遍）。
 */

import { createRepository, MemoryPersistence } from './storage/repository.js'
import type { ToolAdmissionRepository } from './storage/repository.js'
import { SqlitePersistence } from './storage/sqlite.js'
import type { SqliteDeps, SqliteLogger } from './storage/sqlite.js'

export type {
  DirtyRecords,
  Persistence,
  RepositoryOptions,
  ToolAdmissionRepository,
} from './storage/repository.js'
export type {
  ConfigRecord,
  DirtyConfigRecord,
  DirtyEdgeRecord,
  DirtyRefRecord,
  EdgeRecord,
  GroupRecord,
  GroupStateRecord,
  RefRecord,
  SessionStateRecord,
  SubagentRuleRecord,
  ToolAdmissionTable,
} from './storage/schema.js'
export {
  DEFAULT_BUSY_TIMEOUT_MS,
  DEFAULT_OPEN_TIMEOUT_MS,
  MEMORY_PATH,
  SchemaVersionError,
  SqlitePersistence,
  StorageFailure,
} from './storage/sqlite.js'
export type { SqliteDeps, SqliteLogger, SqliteOpenOptions } from './storage/sqlite.js'

/** 打开存储需要的事实；路径已经由调用方按宿主 home 规则解析好。 */
export interface ToolAdmissionStorageOptions {
  /** 库文件路径，或 `:memory:`（单测与"临时库"用）。 */
  readonly databasePath: string
  readonly busyTimeoutMs?: number
  readonly openTimeoutMs?: number
  /** 当前 profile 名；只用于"同一个库被不同 profile 打开"的一次性提醒。 */
  readonly profile?: string
  readonly logger?: SqliteLogger
}

/** 只给单测留的注入点（注入一个必失败的打开点就能确定性触发降级）。 */
export type ToolAdmissionStorageDeps = SqliteDeps

function describeError(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/**
 * 打开（或创建）工具准入的库并返回 Repository。
 *
 * @param options - 路径、超时、profile 与日志。
 * @param deps - 单测注入的打开点；缺省动态 `import('node:sqlite')`。
 * @returns 可用的 Repository；失败时是 `degraded: true` 的内存实现。
 */
export async function openToolAdmissionStorage(
  options: ToolAdmissionStorageOptions,
  deps: ToolAdmissionStorageDeps = {},
): Promise<ToolAdmissionRepository> {
  let persistence: SqlitePersistence | undefined
  try {
    persistence = await SqlitePersistence.open(
      {
        path: options.databasePath,
        ...(options.busyTimeoutMs === undefined ? {} : { busyTimeoutMs: options.busyTimeoutMs }),
        ...(options.openTimeoutMs === undefined ? {} : { openTimeoutMs: options.openTimeoutMs }),
        ...(options.profile === undefined ? {} : { profile: options.profile }),
        ...(options.logger === undefined ? {} : { logger: options.logger }),
      },
      deps,
    )
    return createRepository(persistence, { degraded: false })
  } catch (error) {
    // 半开的连接要收回去：否则文件会一直被占着，用户重试也打不开。
    if (persistence !== undefined) {
      try {
        await persistence.close()
      } catch {
        // 收尾失败不覆盖真正的失败原因。
      }
    }
    const reason = `打开 SQLite 库 '${options.databasePath}' 失败：${describeError(error)}`
    return createRepository(new MemoryPersistence(), {
      degraded: true,
      degradedReason: reason,
    })
  }
}
