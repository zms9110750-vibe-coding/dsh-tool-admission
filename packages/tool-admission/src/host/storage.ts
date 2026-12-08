/**
 * 工具准入存储层的入口。
 *
 * 上层只需要 `openToolAdmissionDomain(ctx)`：成功拿到真 SQLite 支撑的 Repository，
 * 失败拿到同接口的内存实现，且 `degraded` 写明原因。
 * 存储不可用不该让整个插件起不来——准入配置读不到等于"没有配置"，
 * 比根本没有准入服务好处理得多。
 */

import type { Domain, DomainFacility } from '@deepseek-ai/dsh-storage-domain'
import { toolAdmissionDomain } from './storage/schema.js'
import type { ToolAdmissionSpec } from './storage/schema.js'
import { createRepository, DomainPersistence, MemoryPersistence } from './storage/repository.js'
import type { ToolAdmissionRepository } from './storage/repository.js'

export type {
  DirtyRecords,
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
} from './storage/schema.js'

/**
 * 只依赖真正用到的那一小块 Context。
 * 用结构类型而不是 cordis 的 `Context`：存储层不该因为宿主 Context 多一个成员就编不过，
 * 单测也能直接传 `{ storageDomain }` 而不用起一个完整的 Cordis 应用。
 */
export interface ToolAdmissionHost {
  /** 宿主提供的域设施；DSH 里就是 `ctx.storageDomain`。缺失即降级。 */
  readonly storageDomain?: DomainFacility
  /** 宿主日志；降级原因值得留痕，但不强制宿主提供。 */
  readonly logger?: { warn(message: string): void }
}

function describeError(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/**
 * 打开 `tool_admission` 域并返回 Repository。
 * @param host - 宿主上下文；缺失或缺 `storageDomain` 时直接走内存实现。
 * @returns 可用的 Repository；失败时是 `degraded: true` 的内存实现。
 */
export async function openToolAdmissionDomain(
  host?: ToolAdmissionHost,
): Promise<ToolAdmissionRepository> {
  if (host?.storageDomain === undefined) {
    return createRepository(new MemoryPersistence(), {
      degraded: true,
      degradedReason: '宿主没有提供 ctx.storageDomain，已退回内存存储',
    })
  }

  let domain: Domain<ToolAdmissionSpec> | undefined
  try {
    domain = await host.storageDomain.open(toolAdmissionDomain)
    return createRepository(new DomainPersistence(domain), { degraded: false })
  } catch (error) {
    // 域已开但后续步骤失败时必须收回去：否则域名一直被占，下次 open 会报 already-open。
    if (domain !== undefined) {
      try {
        await domain.close()
      } catch {
        // 收尾失败不覆盖真正的失败原因。
      }
    }
    const reason = `打开存储域 '${toolAdmissionDomain.name}' 失败：${describeError(error)}`
    host.logger?.warn(`tool-admission: ${reason}；已退回内存存储，本次改动不会落盘`)
    return createRepository(new MemoryPersistence(), {
      degraded: true,
      degradedReason: reason,
    })
  }
}
