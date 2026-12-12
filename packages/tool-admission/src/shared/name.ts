/** 规范化结果：失败时 `reason` 直接可以拿去给用户看。 */
export type NormalizeConfigNameResult =
  | { ok: true; name: string }
  | { ok: false; reason: string }

const SEPARATOR = '/'

/**
 * 配置名规范化：`段` 或 `段/段`，最多一个分隔符，`/` 与 `\` 等价。
 * 斜杠只是书写分隔符而不是名字的一部分，所以判重与引用一律用规范化后的完整名。
 */
export function normalizeConfigName(raw: string): NormalizeConfigNameResult {
  const unified = raw.split('\\').join(SEPARATOR)
  if (unified.length === 0) {
    return { ok: false, reason: '配置名不能为空' }
  }
  const segments = unified.split(SEPARATOR)
  if (segments.length > 2) {
    return { ok: false, reason: '配置名最多只能有一个分隔符' }
  }
  // 首尾分隔符（"/a"、"a/"）与连续分隔符（"a//b"）都是"空段"，对用户来说是同一类错误。
  if (segments.some((segment) => segment.length === 0)) {
    return { ok: false, reason: '分隔符不能出现在首尾，段也不能为空' }
  }
  return { ok: true, name: segments.join(SEPARATOR) }
}

/**
 * 次级组 = 规范化后名字的第一段，只用于 UI 二级折叠；没有分隔符就没有次级组。
 * 名字非法时也返回 null：折叠行宁可少一层，也不该显示一个不存在的段。
 */
export function subGroupOf(name: string): string | null {
  const unified = name.split('\\').join(SEPARATOR)
  const separatorAt = unified.indexOf(SEPARATOR)
  if (separatorAt <= 0) return null
  const group = unified.slice(0, separatorAt)
  const rest = unified.slice(separatorAt + 1)
  if (rest.length === 0 || rest.includes(SEPARATOR)) return null
  return group
}
