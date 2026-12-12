import type { ConfigNode, EdgeState, Mode } from '../src/shared/types.js'

/** 测试用的配置构造器：只写关心的边，其余留空。 */
export function config(
  key: string,
  mode: Mode = 'whitelist',
  edges: Record<string, EdgeState> = {},
  refs: string[] = [],
): ConfigNode {
  return { key, mode, edges: new Map(Object.entries(edges)), refs }
}

/** 把若干配置摊平成图要的只读表；组在这里不存在，跨组引用只是同一个表里的 key。 */
export function configsOf(...nodes: ConfigNode[]): ReadonlyMap<string, ConfigNode> {
  const table = new Map<string, ConfigNode>()
  for (const node of nodes) table.set(node.key, node)
  return table
}
