/**
 * 编辑前的坏图试算：只读表，不碰状态。
 *
 * 判定必须与运行期完全同源，所以这里直接复用 `shared/graph` 的 `levels` 与 `evaluate`，
 * 不做第二套近似算法——否则会出现"检查说没事、实际调用时红"的分裂。
 */

import type { ConfigNode } from '../../shared/types.js'
import { evaluate, levels } from '../../shared/graph.js'

/** 一张图坏在哪：环给完整行走，同层冲突给层号与两端配置。 */
export interface BrokenState {
  readonly reason: 'cycle' | 'same-level-conflict'
  readonly cycle?: string[]
  readonly level?: number
  readonly include?: string[]
  readonly exclude?: string[]
}

function byText(a: string, b: string): number {
  if (a < b) return -1
  if (a > b) return 1
  return 0
}

/**
 * 某个根在这张表下坏不坏。
 *
 * 环用 `levels` 单独判：环与工具无关，而"没有显式边"的图一个工具都试不出来，
 * 只靠逐工具 `evaluate` 会漏掉纯引用造成的环。
 * 同层冲突逐工具判，工具名只取该根作用域里出现过的——冲突只可能发生在有显式边的工具上，
 * 因此不需要工具目录。
 */
export function brokenState(
  root: string,
  table: ReadonlyMap<string, ConfigNode>,
): BrokenState | undefined {
  const { levels: levelOf, cycle } = levels(root, table)
  if (cycle !== undefined) return { reason: 'cycle', cycle }

  const tools = new Set<string>()
  for (const key of levelOf.keys()) {
    const node = table.get(key)
    if (node === undefined) continue
    for (const tool of node.edges.keys()) tools.add(tool)
  }

  for (const tool of [...tools].sort(byText)) {
    const result = evaluate(root, table, tool)
    if (result.kind !== 'broken') continue
    // 环已在上面排除，这里只可能是同层冲突。
    const conflict = result.conflict
    return {
      reason: 'same-level-conflict',
      level: conflict?.level,
      include: conflict?.include,
      exclude: conflict?.exclude,
    }
  }

  return undefined
}

/**
 * 哪些根能走到这些配置（反向可达，含种子自身）。
 *
 * 反向边按"节点声明的引用"建，不要求目标存在：新增配置时，原来指向这个名字的悬空引用
 * 会在编辑后变活，它们所属的根也必须算进受影响范围。
 */
export function reverseReach(
  seeds: readonly string[],
  table: ReadonlyMap<string, ConfigNode>,
): Set<string> {
  const parents = new Map<string, string[]>()
  for (const node of table.values()) {
    for (const ref of node.refs) {
      const list = parents.get(ref)
      if (list === undefined) parents.set(ref, [node.key])
      else list.push(node.key)
    }
  }

  const seen = new Set<string>(seeds)
  const stack: string[] = [...seeds]
  while (stack.length > 0) {
    const key = stack.pop()
    if (key === undefined) break
    for (const parent of parents.get(key) ?? []) {
      if (seen.has(parent)) continue
      seen.add(parent)
      stack.push(parent)
    }
  }
  return seen
}
