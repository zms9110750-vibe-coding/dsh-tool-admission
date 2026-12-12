/**
 * 可读配置名（`组/配置`）与存储键（U+001F 复合键）之间的翻译，以及名字校验。
 *
 * 对外一律用可读名：`evaluate`、`resolveScope`、事件、引用全是它。
 * 存储层的控制字符键只应该在本文件里出现——一旦漏到界面上，
 * 模型看到的「配置「user\u001F只读」」就没法解释了。
 */

import type { EdgeState, Mode } from '../../shared/types.js'
import { normalizeConfigName } from '../../shared/name.js'
import { configKey, KEY_SEPARATOR } from '../storage/schema.js'
import { RegistryError } from './errors.js'

/** 保留组 id：用户组只有一个，注册入口不能拿它当普通组。 */
export const USER_GROUP = 'user'

/** 可读名：`组/配置`。组 id 不含 `/`，所以第一个 `/` 就是边界。 */
export function readableName(group: string, name: string): string {
  return `${group}/${name}`
}

/**
 * 把可读名拆回组与配置名。
 * 配置名本身允许一个 `/`（如 `全局/只读`），所以只在第一个 `/` 处切。
 * 空段、缺组、含控制字符的名字一律视为不可解析。
 */
export function splitReadable(value: string): { group: string; name: string } | undefined {
  const at = value.indexOf('/')
  if (at <= 0 || at === value.length - 1) return undefined
  const group = value.slice(0, at)
  const name = value.slice(at + 1)
  if (group.includes(KEY_SEPARATOR) || name.includes(KEY_SEPARATOR)) return undefined
  return { group, name }
}

/** 配置名规范化失败时直接抛：调用方拿到的是给用户看的原因。 */
export function normalizeNameOrThrow(raw: string): string {
  const result = normalizeConfigName(raw)
  if (!result.ok) throw new RegistryError('invalid', `配置名非法：${result.reason}`, { field: 'name' })
  return result.name
}

/**
 * 组 id 校验：保留名、空名与分隔符都拒。
 * 组 id 进可读名的第一段，含 `/` 会让"第一个 `/` 是边界"这条不成立。
 */
export function assertGroupId(id: string): void {
  if (id.length === 0) throw new RegistryError('invalid', '组 id 不能为空', { field: 'id' })
  if (id === USER_GROUP) throw new RegistryError('invalid', `组 id '${USER_GROUP}' 是保留名`, { field: 'id' })
  if (id.includes('/') || id.includes('\\') || id.includes(KEY_SEPARATOR)) {
    throw new RegistryError('invalid', `组 id 不能包含分隔符：${id}`, { field: 'id', target: id })
  }
}

/** 可读名 → 存储键；不可解析说明调用方绕过了校验，直接抛。 */
export function storageKeyOf(readable: string): string {
  const parts = splitReadable(readable)
  if (parts === undefined) throw new RegistryError('invalid', `配置标识必须是「组/配置」：${readable}`, { field: 'name', target: readable })
  return configKey(parts.group, parts.name)
}

/** 存储键 → 可读名；坏行（缺段）返回 undefined，由调用方当悬空引用忽略。 */
export function fromStorageKey(key: string): string | undefined {
  const at = key.indexOf(KEY_SEPARATOR)
  if (at <= 0 || at === key.length - 1) return undefined
  return readableName(key.slice(0, at), key.slice(at + 1))
}

/**
 * 引用校验：必须是「组/配置」，配置名按同一套规则规范化。
 * 引用目标可以暂时不存在（工具目录与配置都会变），但格式不能含糊。
 */
export function parseReference(raw: string): string {
  const parts = splitReadable(raw)
  if (parts === undefined) throw new RegistryError('invalid', `引用必须是「组/配置」：${raw}`, { field: 'ref', target: raw })
  if (parts.group.includes('\\')) throw new RegistryError('invalid', `引用里的组名不能包含反斜杠：${raw}`, { field: 'ref', target: raw })
  const name = normalizeNameOrThrow(parts.name)
  return readableName(parts.group, name)
}

export function assertToolName(tool: string): void {
  if (tool.trim() === '') throw new RegistryError('invalid', '工具名不能为空', { field: 'tool' })
}

/** 运行时也复查三态：类型只在编译期，事件与 provider 数据都可能来自 JS。 */
export function assertEdgeState(value: unknown): asserts value is EdgeState {
  if (value !== 'include' && value !== 'exclude' && value !== 'unset') {
    throw new RegistryError('invalid', `工具边状态非法：${String(value)}`, { field: 'edges', target: String(value) })
  }
}

export function assertMode(value: unknown): asserts value is Mode {
  if (value !== 'whitelist' && value !== 'blacklist') {
    throw new RegistryError('invalid', `模式非法：${String(value)}`, { field: 'mode', target: String(value) })
  }
}
