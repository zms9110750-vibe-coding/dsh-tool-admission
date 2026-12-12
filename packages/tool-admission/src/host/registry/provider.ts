/**
 * provider 提交数据的形状校验。
 *
 * 校验必须**全部通过才开始写**：provider 是外部来源，半截落库会让组停在
 * 一个既不是旧快照也不是新快照的状态，排查时无从对比。所以这里只做纯校验，
 * 返回可以直接落库的草稿，写与合并留给注册表。
 */

import type { EdgeState } from '../../shared/types.js'
import {
  assertEdgeState,
  assertToolName,
  normalizeNameOrThrow,
  parseReference,
} from './keys.js'

/** 一条校验通过、名字已规范化的 provider 配置。 */
export interface ProviderDraft {
  readonly name: string
  readonly edges: ReadonlyMap<string, EdgeState>
  /** 被引用的配置，全是「组/配置」可读名。 */
  readonly refs: ReadonlySet<string>
  /** 来源锁：没声明就是 false（整组提交是完整快照）。 */
  readonly locked: boolean
}

function asRecord(value: unknown, what: string): Record<string, unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error(`${what} 必须是对象`)
  }
  return value as Record<string, unknown>
}

function readEdges(raw: unknown, group: string, name: string): Map<string, EdgeState> {
  const edges = new Map<string, EdgeState>()
  if (raw === undefined) return edges
  for (const [tool, state] of Object.entries(asRecord(raw, `provider '${group}' 的配置 '${name}' 的 edges`))) {
    assertToolName(tool)
    assertEdgeState(state)
    // 「无关」在基线里就是没有行，草稿里也直接不记，免得后面再判一次。
    if (state === 'unset') continue
    edges.set(tool, state)
  }
  return edges
}

function readRefs(raw: unknown, group: string, name: string): Set<string> {
  const refs = new Set<string>()
  if (raw === undefined) return refs
  if (!Array.isArray(raw)) {
    throw new Error(`provider '${group}' 的配置 '${name}' 的 refs 必须是数组`)
  }
  for (const ref of raw) {
    if (typeof ref !== 'string') {
      throw new Error(`provider '${group}' 的配置 '${name}' 的 refs 里出现了非字符串`)
    }
    refs.add(parseReference(ref))
  }
  return refs
}

/**
 * 读配置级锁。
 * 整组提交是完整快照：字段缺省 = 不锁，所以这里不保留"上次的值"；
 * 类型只信布尔，别的值一律拒（`locked: 'yes'` 这种真值在 JS 里会静默变锁）。
 */
function readLocked(raw: unknown, group: string, name: string): boolean {
  if (raw === undefined) return false
  if (typeof raw !== 'boolean') {
    throw new Error(`provider '${group}' 的配置 '${name}' 的 locked 必须是布尔值`)
  }
  return raw
}

/**
 * 校验 `provide()` 的返回值。
 * @param group - 注册时给的 `name`，同时也是组 id。
 * @param raw - `provide()` 的返回值；类型上已是 `ProviderPayload`，运行时仍当未知数据复查。
 */
export function validateProviderPayload(group: string, raw: unknown): readonly ProviderDraft[] {
  const payload = asRecord(raw, `provider '${group}' 的返回值`)
  if (payload.group !== undefined && payload.group !== group) {
    throw new Error(`provider '${group}' 返回的组名是 '${String(payload.group)}'，必须与注册名一致`)
  }
  if (!Array.isArray(payload.configs)) {
    throw new Error(`provider '${group}' 的 configs 必须是数组`)
  }

  const drafts: ProviderDraft[] = []
  const seen = new Set<string>()
  for (const item of payload.configs) {
    const entry = asRecord(item, `provider '${group}' 的配置项`)
    if (typeof entry.name !== 'string') {
      throw new Error(`provider '${group}' 的配置项缺少 name`)
    }
    const name = normalizeNameOrThrow(entry.name)
    // 规范化后重名说明外部数据自相矛盾；两份都写只会让"哪份生效"取决于遍历顺序。
    if (seen.has(name)) throw new Error(`provider '${group}' 里配置名重复：${name}`)
    seen.add(name)
    drafts.push({
      name,
      edges: readEdges(entry.edges, group, name),
      refs: readRefs(entry.refs, group, name),
      locked: readLocked(entry.locked, group, name),
    })
  }
  return drafts
}
