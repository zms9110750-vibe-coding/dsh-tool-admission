import type { ConfigNode, EvalResult } from './types.js'

/** 层号表 + 环。成环时层号仍然返回，但调用方应以环为准（坏图）。 */
export interface LevelResult {
  levels: Map<string, number>
  cycle?: string[]
}

interface Frame {
  key: string
  refIndex: number
}

/**
 * 从根出发找环。用带路径栈的 DFS 而不是"层号回边"判断：
 * 层号只保留最短路径，最短路径本身会把环压平，看层号是看不出环的。
 * 返回的是环上节点首尾相接的一次行走（如 a → b → a），便于直接报给用户。
 */
function findCycle(rootKey: string, configs: ReadonlyMap<string, ConfigNode>): string[] | undefined {
  const onPath = new Set<string>([rootKey])
  const finished = new Set<string>()
  const path: string[] = [rootKey]
  const stack: Frame[] = [{ key: rootKey, refIndex: 0 }]

  while (stack.length > 0) {
    const frame = stack[stack.length - 1]
    const node = configs.get(frame.key)
    const refs: readonly string[] = node === undefined ? [] : node.refs

    if (frame.refIndex >= refs.length) {
      stack.pop()
      onPath.delete(frame.key)
      finished.add(frame.key)
      path.pop()
      continue
    }

    const ref = refs[frame.refIndex]
    frame.refIndex += 1

    // 引用指向不存在的配置就当作没有这条引用：工具目录与配置都会变，悬空不是错误。
    if (!configs.has(ref)) continue
    if (onPath.has(ref)) {
      const start = path.indexOf(ref)
      return [...path.slice(start), ref]
    }
    if (finished.has(ref)) continue

    onPath.add(ref)
    path.push(ref)
    stack.push({ key: ref, refIndex: 0 })
  }

  return undefined
}

/**
 * 从根 BFS 的最短层号，根为 0；多条路径取最小。
 * 只走"包含"引用（`refs` 里只有这类），所以层号天然反映"最靠根的表态"。
 */
export function levels(rootKey: string, configs: ReadonlyMap<string, ConfigNode>): LevelResult {
  const levelOf = new Map<string, number>([[rootKey, 0]])
  const queue: string[] = [rootKey]

  for (let head = 0; head < queue.length; head += 1) {
    const key = queue[head]
    const node = configs.get(key)
    if (node === undefined) continue
    const level = levelOf.get(key)
    if (level === undefined) continue
    const nextLevel = level + 1

    for (const ref of node.refs) {
      if (!configs.has(ref)) continue
      const known = levelOf.get(ref)
      // 已知层号不比新路径更深时不重访：FIFO 保证第一次赋的就已经是最短层。
      if (known !== undefined && known <= nextLevel) continue
      levelOf.set(ref, nextLevel)
      queue.push(ref)
    }
  }

  return { levels: levelOf, cycle: findCycle(rootKey, configs) }
}

/** 从根可达的配置集合（含根本身），只看"包含"引用，悬空引用忽略。 */
export function resolveScope(rootKey: string, configs: ReadonlyMap<string, ConfigNode>): Set<string> {
  const scope = new Set<string>([rootKey])
  const stack: string[] = [rootKey]

  while (stack.length > 0) {
    const key = stack.pop()
    if (key === undefined) break
    const node = configs.get(key)
    if (node === undefined) continue
    for (const ref of node.refs) {
      if (!configs.has(ref)) continue
      if (scope.has(ref)) continue
      scope.add(ref)
      stack.push(ref)
    }
  }

  return scope
}

/**
 * 符号图求值，按「符号图 v0.1-2」判定 1-5：
 * 取层号最小的显式边，该层只有一种符号即结论；两种符号共层 = 坏图；没有显式边按根的默认。
 */
export function evaluate(
  rootKey: string,
  configs: ReadonlyMap<string, ConfigNode>,
  tool: string,
): EvalResult {
  const { levels: levelOf, cycle } = levels(rootKey, configs)
  if (cycle !== undefined) {
    return { kind: 'broken', reason: 'cycle', cycle }
  }

  const include: string[] = []
  const exclude: string[] = []
  let nearest = Number.POSITIVE_INFINITY

  for (const [key, level] of levelOf) {
    const state = configs.get(key)?.edges.get(tool)
    // 只收显式边：unset（以及根本没有这条边）不表态，不能当成排除。
    if (state !== 'include' && state !== 'exclude') continue
    if (level < nearest) {
      nearest = level
      include.length = 0
      exclude.length = 0
    }
    if (level !== nearest) continue
    if (state === 'include') include.push(key)
    else exclude.push(key)
  }

  if (nearest === Number.POSITIVE_INFINITY) {
    // 根缺失时按"白名单是默认"兜底；不抛异常，因为配置可能在编辑中途被删。
    const mode = configs.get(rootKey)?.mode ?? 'whitelist'
    return mode === 'blacklist'
      ? { kind: 'allowed' }
      : { kind: 'denied', level: 0, by: [] }
  }

  if (include.length > 0 && exclude.length > 0) {
    // 同层打架不静默：正负抵消会违背"确定性"，只能报坏图让用户上移定值。
    return {
      kind: 'broken',
      reason: 'same-level-conflict',
      conflict: { level: nearest, include: include.sort(), exclude: exclude.sort() },
    }
  }

  if (exclude.length > 0) {
    return { kind: 'denied', level: nearest, by: exclude.sort() }
  }

  return { kind: 'allowed' }
}
