/**
 * 注册表的类型化错误。
 *
 * HTTP 层要靠 `kind` 映射状态码；靠中文消息前缀判断是硬伤，所以校验失败、
 * 找不到、被锁、坏图、存储失败都在抛出点就分类。
 * 消息本身保持中文原文（面板直接展示），`field/group/name/target` 给结构化定位。
 */

export type RegistryErrorKind = 'not-found' | 'locked' | 'invalid' | 'storage' | 'would-break' | 'in-use'

export interface RegistryErrorDetails {
  /** 出错的字段：`name`、`ref`、`edges`、`mode`、`prompt`、`listed`、`config` 等。 */
  readonly field?: string
  readonly group?: string
  /** 配置名（不是「组/配置」）。 */
  readonly name?: string
  /** 具体目标：被引用的配置、工具名、新名字等。 */
  readonly target?: string
}

export class RegistryError extends Error {
  readonly kind: RegistryErrorKind
  readonly field?: string
  readonly group?: string
  readonly target?: string
  /**
   * 配置名。Error 自己已经占用了 `name`，这里就沿用它：给了配置名时它同时是
   * 栈顶那一行显示的名字；没给时退回 `'RegistryError'`。
   */
  override name: string

  constructor(kind: RegistryErrorKind, message: string, details: RegistryErrorDetails = {}) {
    super(message)
    this.kind = kind
    this.field = details.field
    this.group = details.group
    this.target = details.target
    this.name = details.name ?? 'RegistryError'
  }
}

export type WouldBreakReason = 'cycle' | 'same-level-conflict'

/** 冲突的现场：环给完整行走，同层冲突给层号与两端配置。全是「组/配置」可读名。 */
export interface WouldBreakConflict {
  readonly cycle?: string[]
  readonly level?: number
  readonly include?: string[]
  readonly exclude?: string[]
}

export interface WouldBreakDetails {
  readonly kind: 'would-break'
  readonly reason: WouldBreakReason
  /** 触发坏图的那条配置；provider 整组提交时是归因到的那一条。 */
  readonly config: string
  readonly conflict: WouldBreakConflict
}

function describe(reason: WouldBreakReason, config: string, conflict: WouldBreakConflict): string {
  if (reason === 'cycle') {
    return `编辑 '${config}' 会产生坏图：引用成环 ${conflict.cycle?.join(' → ') ?? ''}`
  }
  return `编辑 '${config}' 会产生坏图：第 ${conflict.level ?? 0} 层同层冲突（包含：${
    conflict.include?.join('、') ?? ''
  }；排除：${conflict.exclude?.join('、') ?? ''}）`
}

function splitKey(config: string): { group: string; name: string } | undefined {
  const at = config.indexOf('/')
  if (at <= 0 || at === config.length - 1) return undefined
  return { group: config.slice(0, at), name: config.slice(at + 1) }
}

export class WouldBreakError extends RegistryError implements WouldBreakDetails {
  override readonly kind: 'would-break' = 'would-break'
  readonly reason: WouldBreakReason
  readonly config: string
  readonly conflict: WouldBreakConflict

  constructor(reason: WouldBreakReason, config: string, conflict: WouldBreakConflict) {
    const parts = splitKey(config)
    super('would-break', describe(reason, config, conflict), {
      field: reason === 'cycle' ? 'refs' : 'edges',
      ...(parts === undefined ? {} : { group: parts.group, name: parts.name }),
      target: config,
    })
    this.reason = reason
    this.config = config
    this.conflict = conflict
  }
}
