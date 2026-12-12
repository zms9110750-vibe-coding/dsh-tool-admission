/**
 * 「这是编辑会话」标记。
 *
 * 预设半端在 `agent/created` 时写，`config_edit` 与主入口的准入豁免读。
 * 只放进程内：标记不改变会话日志，也不需要跨重启保留——恢复会话会重新创建 agent，
 * 再次触发 `agent/created`，标记随之重建。
 *
 * 不写会话事件：`Session.append()` 设不了 `ignorable`，未知 type 的必需事件会让读者
 * 拒绝重建会话（`dsh-session` 的 `SessionEvent.ignorable` 文档），而且会议约束本身就
 * 写了「不写会话事件」。
 *
 * 同一个 session 可能先后/同时对应多个 agent（恢复、compaction、多 agent 驱动），
 * 所以标记按 session 计数：
 * - `WeakSet` 按 agent 身份去重，同一个 agent 重复 mark/unmark 不会把计数打歪；
 * - `Map<sessionId, count>` 只在计数归零时删除，子 AI 的清理碰不到主 agent 的标记
 *   （子 AI 根本不会被标记，但身份去重让清理天然幂等）。
 */

/** 只需要会话 id：工具拿得到 agent，拦截层拿得到 sessionId。 */
export interface SessionIdentity {
  readonly session: { readonly id: string }
}

/** 按身份去重：重复 mark 同一个 agent 不重复计数，取消也不会误减别人的。 */
const markedAgents = new WeakSet<object>()

/** 被标记的会话及计数：同一会话有多个存活 agent 时，最后一个撤销才真正取消。 */
const sessionMarks = new Map<string, number>()

/**
 * 标记一个主 agent 处于编辑会话。
 * @returns 这次调用是否真的新增了标记（同一个 agent 重复调用返回 false）。
 */
export function markEditingAgent(agent: SessionIdentity): boolean {
  if (markedAgents.has(agent)) return false
  markedAgents.add(agent)
  const sessionId = agent.session.id
  sessionMarks.set(sessionId, (sessionMarks.get(sessionId) ?? 0) + 1)
  return true
}

/** 撤销一个 agent 的标记；计数归零才把会话从表里删掉。未标记的 agent 是 no-op。 */
export function unmarkEditingAgent(agent: SessionIdentity): void {
  if (!markedAgents.delete(agent)) return
  const sessionId = agent.session.id
  const count = (sessionMarks.get(sessionId) ?? 0) - 1
  if (count > 0) sessionMarks.set(sessionId, count)
  else sessionMarks.delete(sessionId)
}

/**
 * 该会话是否是编辑会话。
 * 查询不到（没有 id、没标记、标记已被清）一律返回 `false`：调用方据此拒绝编辑。
 */
export function isEditingSession(sessionId: string | undefined): boolean {
  return sessionId !== undefined && (sessionMarks.get(sessionId) ?? 0) > 0
}

/** 按 agent 查询，给主入口里拿得到 agent 的地方用；没有 agent 视为非编辑会话。 */
export function isEditingAgent(agent: SessionIdentity | undefined): boolean {
  return agent !== undefined && isEditingSession(agent.session.id)
}
