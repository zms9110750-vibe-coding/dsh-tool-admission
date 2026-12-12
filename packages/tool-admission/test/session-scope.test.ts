/**
 * 当前会话视角的纯计算：粘滞选择与豁免判定。
 *
 * 只测 `src/client/session-scope.ts`：没有 React、没有 DOM、没有网络，所以能和
 * 宿主测试跑在同一套 `npm test` 里。这三组断言各自对着一条真实规则：
 *
 * 1. **粘滞**：切会话时 DSH 先 retain 新的、再 release 旧的，两条会同时带
 *    `mainView`；选择器必须沿用上一次的 id，不能在这个窗口里跳到旧会话。
 * 2. **豁免**：只有 `exempt === true` 才算；字段缺失（老 Host）必须按不豁免。
 * 3. **没有会话**：列表空 / 没有任何 `mainView` 引用时一律 undefined，面板据此
 *    退回全局视角。
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { isExemptView, isMainViewRow, mainSessionId } from '../src/client/session-scope.js'
import type { SessionListLike, SessionRowLike } from '../src/client/session-scope.js'

/** 造一行会话；`mainView` 是引用计数，0 表示主视图没在看它。 */
function row(id: string, mainView = 0, other: Record<string, number> = {}): SessionRowLike {
  return {
    id,
    retainedBy: { ...other, ...(mainView === 0 ? {} : { mainView }) },
  }
}

/** 造一份列表快照；顺序即 `byId` 的插入顺序。 */
function list(...rows: SessionRowLike[]): SessionListLike {
  return { byId: Object.fromEntries(rows.map(item => [item.id, item])) }
}

// ── 粘滞选择 ────────────────────────────────────────────────────────────

test('mainSessionId: 没有引用时没有当前会话', () => {
  assert.equal(mainSessionId(list(row('a'), row('b'))), undefined)
  assert.equal(mainSessionId({ byId: {} }), undefined)
})

test('mainSessionId: 取第一条带 mainView 的会话', () => {
  assert.equal(mainSessionId(list(row('a'), row('b', 1))), 'b')
  assert.equal(mainSessionId(list(row('a', 2, { sidebar: 1 }))), 'a')
})

test('mainSessionId: 切会话的窗口里两条都带 mainView 时沿用上一次的选择', () => {
  // replaceMain 先 retain 新的、再 release 旧的：此刻 a 和 b 同时被主视图持有。
  const during = list(row('a', 1), row('b', 1))
  // 朴素 .find() 会挑到先插入的 a —— 那正是正在退场的旧会话。
  assert.equal(Object.values(during.byId).find(isMainViewRow)?.id, 'a')
  // 上一次选择是 b 就继续是 b，等 a 被 release 之后也不变。
  assert.equal(mainSessionId(during, 'b'), 'b')
  assert.equal(mainSessionId(list(row('a'), row('b', 1)), 'b'), 'b')
})

test('mainSessionId: 上一次的选择已经不在 mainView 上时换成新的', () => {
  // 旧会话 a 被 release（行还在，只是没了 mainView），新会话 b 接上。
  assert.equal(mainSessionId(list(row('a'), row('b', 1)), 'a'), 'b')
  // 旧会话整行都消失了也一样。
  assert.equal(mainSessionId(list(row('b', 1)), 'a'), 'b')
})

test('mainSessionId: 只剩旧会话的引用时退回它，不因为粘滞卡在已消失的 id 上', () => {
  assert.equal(mainSessionId(list(row('a', 1)), 'gone'), 'a')
  assert.equal(mainSessionId(list(row('a')), 'a'), undefined)
})

// ── 豁免判定 ────────────────────────────────────────────────────────────

test('isExemptView: 只看 === true', () => {
  assert.equal(isExemptView({ exempt: true }), true)
  assert.equal(isExemptView({ exempt: false }), false)
})

test('isExemptView: 字段缺失与空快照都按不豁免', () => {
  // 老 Host 不下发 exempt：普通会话必须还是"未启用"，不能误报成豁免。
  assert.equal(isExemptView({}), false)
  assert.equal(isExemptView(null), false)
  assert.equal(isExemptView(undefined), false)
})

test('isExemptView: 非布尔值不算豁免', () => {
  assert.equal(isExemptView({ exempt: 'true' as unknown as boolean }), false)
  assert.equal(isExemptView({ exempt: 1 as unknown as boolean }), false)
})
