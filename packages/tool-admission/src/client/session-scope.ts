/**
 * 当前会话视角的纯计算：**粘滞选择**与**豁免判定**。
 *
 * 面板在 `main` 槽里，是 root 作用域的座位，props 里没有 `sessionId`（那只给
 * session / session-maybe 作用域）。所以"当前是哪个会话"只能从 platform 的
 * `useSessions`（`SessionListState`）反推：主视图持有的那条引用
 * （`refCounts.mainView > 0`）就是当前会话。
 *
 * 为什么需要"粘滞"：DSH 切会话时先 retain 新的、再 release 旧的
 * （`dsh-client-ui-workspace` 的 `replaceMain`），这个窗口里**两条会话同时带
 * `mainView`**。朴素的 `.find()` 会在这段时间里按 `byId` 的插入顺序挑一条，
 * 可能挑到正在退场的旧会话。platform 自己的 `ui-session` 用一个"当前值仍然
 * 有效就沿用"的规则化解它（`publishMain` 的 `currentIsMain`），这里照抄同一
 * 条规则：上次选的那条还在 `mainView` 上，就继续用它；等它被 release，下一次
 * 快照自然落到新的那条。
 *
 * 本模块只做纯计算：没有 React、没有 store、没有网络，所以能直接单测。
 */

/** 会话行里本模块用到的最小面；结构兼容 `SessionListState.byId` 的一行。 */
export interface SessionRowLike {
  readonly id: string
  /** 各引用源的引用计数；键由 platform 声明（`SessionReferenceSourceMap`）。 */
  readonly retainedBy: Readonly<Partial<Record<string, number>>>
}

/** `SessionListState` 里本模块用到的最小面。 */
export interface SessionListLike {
  readonly byId: Readonly<Record<string, SessionRowLike>>
}

/**
 * 主视图持有的引用源。
 *
 * 由 `dsh-client-ui-session` 声明（`SessionReferenceSourceMap.mainView`），
 * retain 由 workspace 导航持有（`replaceMain`），所以打开全局面板时不会掉。
 */
const MAIN_VIEW_SOURCE = 'mainView'

/**
 * 这一行是不是"当前主视图正在看的会话"。
 * @param row - `byId` 里的一行；找不到会话时传 undefined。
 */
export function isMainViewRow(row: SessionRowLike | undefined): boolean {
  return (row?.retainedBy[MAIN_VIEW_SOURCE] ?? 0) > 0
}

/**
 * 当前的会话 id：上次的选择仍然有效就沿用，否则取第一条带 `mainView` 的。
 *
 * 第二条分支用 `.find()`（`byId` 的插入顺序）与 platform 的 `publishMain`
 * 逐字一致——两条都有效且没有"上次选择"时，平台自己也会这么挑。
 * @param state - `useSessions` 的列表快照。
 * @param previous - 上一次算出来的 id；首次调用传 undefined。
 * @returns 当前会话 id；没有主视图会话（例如还没打开任何会话）时 undefined。
 */
export function mainSessionId(state: SessionListLike, previous?: string): string | undefined {
  if (previous !== undefined) {
    const held = state.byId[previous]
    if (held !== undefined && isMainViewRow(held)) return held.id
  }
  return Object.values(state.byId).find(isMainViewRow)?.id
}

/** 快照里带不带豁免标志；字段由 Host 下发，老 Host 没有这个字段。 */
export interface ExemptCarrier {
  readonly exempt?: boolean
}

/**
 * 这个快照是不是"整体豁免"视角。
 *
 * 只看 `=== true`：字段缺失（老 Host）、快照还没到（null）一律按**不豁免**处理。
 * 豁免是子代理会话的默认态，误报会把普通会话也说成豁免，比漏报更坏。
 *
 * 注意豁免≠"没有激活配置"：两者在线上都是 `active: []`，只有这个标志能区分。
 * 普通（无会话）视角下 Host 不下发它，所以仍是"未启用"。
 * @param snapshot - 当前快照，未加载时传 null。
 */
export function isExemptView(snapshot: ExemptCarrier | null | undefined): boolean {
  return snapshot?.exempt === true
}
