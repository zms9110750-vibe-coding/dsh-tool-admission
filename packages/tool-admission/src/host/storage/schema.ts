/**
 * 工具准入存储的形状：九张逻辑表、行类型、键编码，以及物理布局（表名 + DDL）。
 *
 * 表名与键编码来自会议稿（注册与权限 v0.1-1+0.1-4）「数据」一节定下的模型，不在这里改名；
 * 这一层只负责把逻辑表翻译成 SQLite 能接受的物理表和 SQL 文本。
 *
 * **物理表名沿用旧版 `u_tool_admission_<表>`**：上一版把同一个域落在
 * `@deepseek-ai/dsh-storage-sqlite` 的 `u_<unit>_<table>` 布局里，行是 `(key, value)` 的 JSON 文档。
 * 沿用同一套名字，新版打开旧库是**零拷贝认领**（建缺表 + 写自己的版本标记，行一个字节不动），
 * 而且旧版插件仍能打开同一个文件（回滚安全）。`INSERT … SELECT` 式迁移只在改名时才有必要，
 * 那会让回滚把迁移后的写入全部丢掉。
 *
 * 行形状用 zod 表达，但**只在读入时校验**：写入侧假定 Repository 传的是完整记录（它一直如此）。
 */

import { z } from 'zod'
import type { EdgeState, Mode } from '../../shared/types.js'

/** 库格式版本；表结构/行形状改动时递增，低版本库会被认领，高版本库会被拒绝而不是写坏。 */
export const TOOL_ADMISSION_VERSION = 2

/**
 * 旧版 `dsh-storage-sqlite` 的 unit 名。
 * 只在认领旧库时用来查 `units.version` 与在旧后端回滚时对得上，不是运行时概念。
 */
export const LEGACY_UNIT_NAME = 'tool_admission'

/** 我们自己的元数据表：版本、创建时间、认领标记、上次打开的 profile。 */
export const META_TABLE = 'admission_meta'

/**
 * 一条配置「注册给 DSH 的权限项」。
 *
 * 两个值都必填：DSH 的 preset 就是"沙箱模式 + 审批策略"一对，缺一个写进去也不完整。
 * 枚举只在这里写一遍——存储校验、注册表复查、HTTP 请求体共用它，否则三处各写一份，
 * 迟早会漂移成"存得进、发得出、读不回"。
 *
 * 用 `strictObject` 而不是 `object`：多一个字段说明写的人以为这里能表达更多东西，
 * 静默丢弃比报错更难查。
 */
export const dshPresetSchema = z.strictObject({
  sandbox: z.enum(['read-only', 'workspace-write', 'danger-full-access']),
  approval: z.enum(['ask', 'never']),
})

/** 物理记录表前缀；与旧版 `u_<unit>_<table>` 逐字一致。 */
export const RECORD_TABLE_PREFIX = 'u_tool_admission_'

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
  /**
   * 注册给 DSH 的权限项；没有这个字段就是"没注册"，按普通配置对待。
   *
   * 同样做成可选：旧行没有它必须继续合法，所以**不升** `TOOL_ADMISSION_VERSION`。
   * 行里表达"没注册"的方式是**键缺失**而不是 `null`——与 `dirty_configs` 的可选字段同一套约定。
   */
  dshPreset: dshPresetSchema.optional(),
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
 * 这里保留三态是为了旧库能照常打开（不改格式版本），不是鼓励写入。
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
 *
 * 可选字段在行里的表达方式是**键缺失**，不是 `null`：
 * `JSON.stringify` 会丢掉值为 `undefined` 的键、保留 `null`，正好对应 zod 的
 * `.optional()`（缺失）与 `.nullable()`（`group_state.activeConfig` 必须写 `null`）。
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

/**
 * 会话状态：某个会话里某个组激活哪个配置。
 *
 * `config` 允许 `null`：这一行是**子代理会话的豁免投影**（真实数据在 `subagents.db` 的
 * `subagent_sessions`，这里只是准入判定要同步读的缓存）。普通用户覆盖永远有字符串。
 */
const sessionStateRecordSchema = z.object({
  session: z.string(),
  group: z.string(),
  config: z.string().nullable(),
})

/**
 * 逻辑表名清单；它同时是 DDL、预编译语句、读入校验的唯一驱动。
 * `as const` 保住字面量联合，漏加一张表在类型层面就编不过。
 */
export const TOOL_ADMISSION_TABLES = [
  'groups',
  'configs',
  'edges',
  'refs',
  'dirty_edges',
  'dirty_refs',
  'dirty_configs',
  'group_state',
  'session_state',
] as const

/** 合法表名联合。 */
export type ToolAdmissionTable = (typeof TOOL_ADMISSION_TABLES)[number]

/**
 * 每张表的行形状。读入时 `safeParse`：单行坏掉只丢那一行（见 `SqlitePersistence.load`），
 * 不让一行脏数据把整库打进降级。
 */
export const TOOL_ADMISSION_SCHEMAS = {
  groups: groupRecordSchema,
  configs: configRecordSchema,
  edges: edgeRecordSchema,
  refs: refRecordSchema,
  dirty_edges: dirtyEdgeRecordSchema,
  dirty_refs: dirtyRefRecordSchema,
  dirty_configs: dirtyConfigRecordSchema,
  group_state: groupStateRecordSchema,
  session_state: sessionStateRecordSchema,
} satisfies Record<ToolAdmissionTable, z.ZodType>

/**
 * 物理表名。表名会直接拼进 DDL 与 SQL 文本，所以拼之前必须过 {@link assertUnitName}；
 * 这里的输入是编译期联合类型，运行时再加一道自检（模块加载时就炸，而不是等 open）。
 */
export function recordTableName(table: ToolAdmissionTable): string {
  return `${RECORD_TABLE_PREFIX}${table}`
}

/**
 * 名字白名单：小写开头、只含小写字母/数字/下划线。
 * 旧版宿主 `defineDomain` 做过同样的检查，但那是别人家的包；不为此加运行时依赖，自己复查。
 */
const UNIT_NAME_RE = /^[a-z][a-z0-9_]*$/

function assertUnitName(name: string, label: string): void {
  if (!UNIT_NAME_RE.test(name)) throw new Error(`${label} '${name}' 不符合 ${UNIT_NAME_RE}`)
}

for (const table of TOOL_ADMISSION_TABLES) {
  assertUnitName(table, '表名')
  assertUnitName(recordTableName(table), '物理表名')
}
assertUnitName(LEGACY_UNIT_NAME, 'unit 名')
assertUnitName(META_TABLE, '元数据表名')

/**
 * 建表的 DDL；全部 `IF NOT EXISTS`，因此对旧库是"补缺"而不是"重建"。
 *
 * - `STRICT`：列类型写错在写入时就报错，而不是静默存成别的类型；
 * - `CHECK (json_valid(value))`：只对新建表生效（旧表由 `IF NOT EXISTS` 保留原样），
 *   挡住"写进去一段不是 JSON 的字符串"这种最难从现场看出来的坏数据。
 *
 * 注意 SQLite 的表约束必须写在括号内，`STRICT` 是表选项、在括号之后。
 */
export const SCHEMA_DDL: readonly string[] = [
  `CREATE TABLE IF NOT EXISTS "${META_TABLE}" (
    key   TEXT PRIMARY KEY,
    value TEXT NOT NULL
  ) STRICT`,
  ...TOOL_ADMISSION_TABLES.map(
    (table) => `CREATE TABLE IF NOT EXISTS "${recordTableName(table)}" (
    key   TEXT PRIMARY KEY,
    value TEXT NOT NULL,
    CHECK (json_valid(value))
  ) STRICT`,
  ),
]

/** 旧版后端认这个库的通行证；我们只读不写（见 `SqlitePersistence` 的开库说明）。 */
export const LEGACY_SCHEMA_TABLE = 'units'

/** 可能出现在旧库里的所有本插件物理表名。 */
export const RECORD_TABLE_NAMES: readonly string[] = TOOL_ADMISSION_TABLES.map(recordTableName)

/**
 * 复合键分隔符：用 U+001F（单元分隔符）。
 * 选它是因为组名、配置名、工具名都允许普通可打印字符（配置名甚至允许 `/`），
 * 只有控制字符能保证"任何一段都不含分隔符"，键才能无歧义地拼与拆。
 *
 * 键同时是行主键：旧库的行就是这串字节，换了就等于全表重写。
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

export type GroupRecord = z.infer<typeof groupRecordSchema>
export type ConfigRecord = z.infer<typeof configRecordSchema>
export type DshPresetRecord = z.infer<typeof dshPresetSchema>
export type EdgeRecord = z.infer<typeof edgeRecordSchema>
export type RefRecord = z.infer<typeof refRecordSchema>
export type DirtyEdgeRecord = z.infer<typeof dirtyEdgeRecordSchema>
export type DirtyRefRecord = z.infer<typeof dirtyRefRecordSchema>
export type DirtyConfigRecord = z.infer<typeof dirtyConfigRecordSchema>
export type GroupStateRecord = z.infer<typeof groupStateRecordSchema>
export type SessionStateRecord = z.infer<typeof sessionStateRecordSchema>

/** 供上层直接复用的三态类型来源，避免各处重复写字面量联合。 */
export type { EdgeState, Mode }
