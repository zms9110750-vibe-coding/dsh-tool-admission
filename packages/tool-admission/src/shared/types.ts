/**
 * 工具准入的纯数据契约：只描述形状，不含任何判定。
 * 这里不依赖 DSH、不做 I/O，便于 UI、存储、拦截方各自复用同一份类型。
 */

/** 配置对单个工具的三态表态。`unset` 等于"没有这条边"，不参与判定，只在模式兜底时才起作用。 */
export type EdgeState = 'include' | 'exclude' | 'unset'

/** 白名单默认排除、黑名单默认包含；会议稿给白名单的定位是"默认"，所以缺配置时按白名单理解。 */
export type Mode = 'whitelist' | 'blacklist'

/**
 * 一个配置。
 * `refs` 只装"包含"引用——"无关"的引用根本不存在，所以这里没有引用三态。
 */
export interface ConfigNode {
  readonly key: string
  readonly mode: Mode
  readonly edges: ReadonlyMap<string, EdgeState>
  readonly refs: readonly string[]
}

/** 组只做分类与筛选：`id` 是内部名，`display` 是"语言 → 显示名"，`configs` 是组内配置。 */
export interface GroupNode {
  readonly id: string
  readonly display: Readonly<Record<string, string>>
  readonly configs: readonly ConfigNode[]
}

/** 同层冲突的现场：哪一层、谁包含、谁排除。列出来是为了让报错可定位，而不是只说"坏了"。 */
export interface SameLevelConflict {
  level: number
  include: string[]
  exclude: string[]
}

/**
 * 一次判定的结果。
 * - `by` 只列「最小层上给出排除的配置 key」：更深的意见不列，因为判定根本不看它们。
 * - 坏图必须显式暴露：冲突/成环都不允许静默取其一。
 */
export type EvalResult =
  | { kind: 'allowed' }
  | { kind: 'denied'; level: number; by: string[] }
  | {
      kind: 'broken'
      reason: 'cycle' | 'same-level-conflict'
      cycle?: string[]
      conflict?: SameLevelConflict
    }
