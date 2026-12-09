/**
 * 工具准入存储域的形状：域 `tool_admission` 的九张表、行类型与键编码。
 *
 * 表名是会议稿（注册与权限 v0.1-1+0.1-4）「数据」一节定下的，不在这里改名；
 * 这里只负责把它们翻译成 DSH 存储域能接受的 `DomainSpec`。
 *
 * 只 import type 拿 `DomainSpec`：`defineDomain` / `domainTable` 是纯工具函数，
 * 若值导入就会把只该做类型的包拖进运行时依赖，所以这里直接构造 spec 字面量。
 */

import { z } from 'zod'
import type { DomainSpec } from '@deepseek-ai/dsh-storage-domain'
import type { EdgeState, Mode } from '../../shared/types.js'

/** 域名单一来源；open 失败时的降级原因里也要用它，不能散落成字符串字面量。 */
export const TOOL_ADMISSION_DOMAIN = 'tool_admission'

/**
 * 域格式版本；表结构改动时递增，旧库会被后端以 version-mismatch 拒绝而不是静默读坏。
 * v2：新增 `dirty_configs`（模式/话术的脏数据）；`configs` 增加了可选的 `listed`。
 */
export const TOOL_ADMISSION_VERSION = 2

/** 组：组名（id）、显示名、所有者、是否可编辑、是否在工作（全局）。 */
const groupRecordSchema = z.object({
  id: z.string(),
  display: z.record(z.string(), z.string()),
  owner: z.string(),
  editable: z.boolean(),
  working: z.boolean(),
})

/** 配置：所属组、配置名、模式、候选、话术、来源。 */
const configRecordSchema = z.object({
  group: z.string(),
  name: z.string(),
  mode: z.enum(['whitelist', 'blacklist']),
  candidates: z.array(z.string()),
  prompt: z.string(),
  source: z.string(),
  /**
   * 候选：只有用户配置会为真。
   * 做成可选而不是必填，是为了让 v1 落下的旧行与既有测试夹具继续合法；
   * 读取侧一律按 `listed === true` 判真，不把"缺字段"当候选。
   */
  listed: z.boolean().optional(),
})

/** 基线边：`unset` 不落库（没有行就是无关），但类型保留三态以便上层统一处理。 */
const edgeRecordSchema = z.object({
  config: z.string(),
  tool: z.string(),
  state: z.enum(['include', 'exclude', 'unset']),
})

/** 基线引用：有行 = 包含。 */
const refRecordSchema = z.object({
  config: z.string(),
  ref: z.string(),
})

/**
 * 脏边：用户改过的条目。
 * `unset` 是**历史遗留**：旧版本拿它当"我要它无关，不管基线"的墓碑。
 * 现在「无关 = 没改过」，注册表只写 include/exclude，读入时把 `unset` 行当没改过并择机清理。
 * 这里保留三态是为了旧库能照常打开（不改域版本），不是鼓励写入。
 */
const dirtyEdgeRecordSchema = z.object({
  config: z.string(),
  tool: z.string(),
  state: z.enum(['include', 'exclude', 'unset']),
})

/**
 * 脏引用：`included` 为假的行同样是历史遗留的墓碑（旧版本用它表达"删掉一条基线引用"）；
 * 新语义下它等于"没改过"，读入时忽略并择机清理。字段保留是为了旧库兼容。
 */
const dirtyRefRecordSchema = z.object({
  config: z.string(),
  ref: z.string(),
  included: z.boolean(),
})

/**
 * 脏配置：模式与话术的覆盖层。
 * 与脏边/脏引用同一套语义：只存改过的项，锁住时不生效、解锁恢复；
 * 两个字段都可选，因此"只改了模式"不会凭空造出一条空话术覆盖。
 */
const dirtyConfigRecordSchema = z.object({
  config: z.string(),
  mode: z.enum(['whitelist', 'blacklist']).optional(),
  prompt: z.string().optional(),
})

/** 组状态：该组当前激活哪个配置；null = 还没选。 */
const groupStateRecordSchema = z.object({
  group: z.string(),
  activeConfig: z.string().nullable(),
})

/** 会话状态：某个会话里某个组激活哪个配置。 */
const sessionStateRecordSchema = z.object({
  session: z.string(),
  group: z.string(),
  config: z.string(),
})

/**
 * 域声明。用 `satisfies` 而不是标注 `DomainSpec`：
 * 保住每张表具体的行类型，`Domain.table()` 才能推导出正确返回值。
 */
export const toolAdmissionDomain = {
  name: TOOL_ADMISSION_DOMAIN,
  version: TOOL_ADMISSION_VERSION,
  tables: {
    groups: { valueSchema: groupRecordSchema },
    configs: { valueSchema: configRecordSchema },
    edges: { valueSchema: edgeRecordSchema },
    refs: { valueSchema: refRecordSchema },
    dirty_edges: { valueSchema: dirtyEdgeRecordSchema },
    dirty_refs: { valueSchema: dirtyRefRecordSchema },
    dirty_configs: { valueSchema: dirtyConfigRecordSchema },
    group_state: { valueSchema: groupStateRecordSchema },
    session_state: { valueSchema: sessionStateRecordSchema },
  },
} satisfies DomainSpec

/** 本域 spec 的具体类型；Repository 与持久化端口都用它而不是裸的 DomainSpec。 */
export type ToolAdmissionSpec = typeof toolAdmissionDomain

/** 合法表名联合。 */
export type ToolAdmissionTable = keyof ToolAdmissionSpec['tables']

/** 表名的运行时清单，与 spec 的键保持同一份来源。 */
export const TOOL_ADMISSION_TABLES = Object.keys(toolAdmissionDomain.tables) as readonly ToolAdmissionTable[]

/**
 * 自己复查一遍域/表名。
 * 宿主侧的 `defineDomain` 会做同样的检查，但它是只该做类型的包，值导入会把它拖进运行时依赖；
 * 名写错在模块加载时就该炸，而不是等 open 时才从后端拿到一句难懂的名字错误。
 */
const UNIT_NAME_RE = /^[a-z][a-z0-9_]*$/
if (!UNIT_NAME_RE.test(TOOL_ADMISSION_DOMAIN)) {
  throw new Error(`域 '${TOOL_ADMISSION_DOMAIN}' 不符合 ${UNIT_NAME_RE}`)
}
for (const table of TOOL_ADMISSION_TABLES) {
  if (!UNIT_NAME_RE.test(table)) throw new Error(`表名 '${table}' 不符合 ${UNIT_NAME_RE}`)
}

export type GroupRecord = z.infer<typeof groupRecordSchema>
export type ConfigRecord = z.infer<typeof configRecordSchema>
export type EdgeRecord = z.infer<typeof edgeRecordSchema>
export type RefRecord = z.infer<typeof refRecordSchema>
export type DirtyEdgeRecord = z.infer<typeof dirtyEdgeRecordSchema>
export type DirtyRefRecord = z.infer<typeof dirtyRefRecordSchema>
export type DirtyConfigRecord = z.infer<typeof dirtyConfigRecordSchema>
export type GroupStateRecord = z.infer<typeof groupStateRecordSchema>
export type SessionStateRecord = z.infer<typeof sessionStateRecordSchema>

/** 供上层直接复用的三态类型来源，避免各处重复写字面量联合。 */
export type { EdgeState, Mode }

/**
 * 复合键分隔符：用 U+001F（单元分隔符）。
 * 选它是因为组名、配置名、工具名都允许普通可打印字符（配置名甚至允许 `/`），
 * 只有控制字符能保证"任何一段都不含分隔符"，键才能无歧义地拼与拆。
 */
export const KEY_SEPARATOR = '\u001F'

function assertKeyPart(part: string, label: string): void {
  // 拼键前就炸，而不是让一个含分隔符的名字在拆键时静默错位。
  if (part.includes(KEY_SEPARATOR)) {
    throw new Error(`${label} 不能包含 U+001F 分隔符`)
  }
}

/**
 * 配置键 = 组 + 配置名。
 * 会议稿按 `(组, 配置)` 对合并，所以同名配置可以分属两个组，键必须带组。
 */
export function configKey(group: string, name: string): string {
  assertKeyPart(group, '组名')
  assertKeyPart(name, '配置名')
  return `${group}${KEY_SEPARATOR}${name}`
}

/**
 * 边键 = 配置键 + 工具名。
 * `config` 必须是 {@link configKey} 的产物（已含一个分隔符），所以这里只校验工具名；
 * 组名/配置名里不可能有分隔符，因此键总段数确定、不会与三段拼法混淆。
 */
export function edgeKey(config: string, tool: string): string {
  assertKeyPart(tool, '工具名')
  return `${config}${KEY_SEPARATOR}${tool}`
}

/** 引用键 = 配置键 + 被引用配置键（两边都必须是 {@link configKey} 的产物）。 */
export function refKey(config: string, ref: string): string {
  return `${config}${KEY_SEPARATOR}${ref}`
}

/** 会话状态键 = 会话 + 组。 */
export function sessionStateKey(session: string, group: string): string {
  assertKeyPart(session, '会话 id')
  assertKeyPart(group, '组名')
  return `${session}${KEY_SEPARATOR}${group}`
}
