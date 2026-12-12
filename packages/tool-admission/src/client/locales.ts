/**
 * 面板与切换器的文案。
 *
 * 只注册 zh / en 两个语言；宿主缺 key 时会回落到 `common` 命名空间，最后回落 key 本身。
 * 命名空间是 `toolAdmission`，与 `sidebar.panellist` 的 `label` 共用。
 */

/** 面板文案的命名空间。 */
export const NS = 'toolAdmission'

/** locale 服务 `bind()` 出来的翻译函数。 */
export type T = (key: string, params?: Record<string, unknown>) => string

/** 两种语言共有的键；`zh` 是形状基准，`en` 必须逐键对齐。 */
export type Messages = Record<keyof typeof zh, string>

export const zh = {
  'panel.title': '工具准入',
  'panel.subtitle': '选配置、连引用、勾工具',
  'panel.loading': '加载中…',
  'panel.loadFailed': '加载失败',
  'panel.retry': '重试',
  'panel.linkDown': '连接中断，正在重试',
  'panel.degraded': '存储不可用，这次的改动不会保存',
  'panel.toolsUnavailable': '工具目录不可用',
  'panel.dismiss': '知道了',
  'panel.emptySelection': '在左侧选一条配置',

  'left.userTab': '用户配置',
  'left.externalTab': '外部配置',
  'left.new': '新建配置',
  'left.newName': '配置 {n}',
  'left.multi': '多选删除',
  'left.deleteCount': '删除 {n} 个',
  'left.cancel': '取消',
  'left.deleteConfirm': '删除 {n} 条配置？',
  'left.deleteReferenced': '有 {n} 处引用指向它，删除会一并清掉这些引用。',
  'left.rename': '改名',
  'left.candidate': '候选',
  'left.message': '拒绝话术',
  'left.messagePlaceholder': '配置拦下工具调用时，对模型说的话',
  'left.locked': '此配置被来源锁定',
  'left.working': '不工作',
  'left.expand': '展开',
  'left.collapse': '收起',
  'left.emptyGroup': '还没有配置',
  'left.pick': '选择',

  'middle.layer': '层 {n}',
  'middle.cycle': '配置损坏，引用成环',
  'middle.conflict': '配置损坏，同层冲突',
  'middle.cycleChain': '环：{chain}',
  'middle.refDirty': '这条引用改过，点击恢复基线',
  'middle.empty': '在左侧选一条配置',
  'middle.noCards': '这个组里没有可画的配置',

  'right.whitelist': '白名单',
  'right.blacklist': '黑名单',
  'right.noSelection': '未选中配置',
  'right.locked': '此配置被来源锁定',
  'right.search': '搜索工具',
  'right.otherSource': '其他',
  'right.noSession': '当前没有活动会话，列不出可见工具',
  'right.unavailable': '工具目录不可用，稍后重试',
  'right.empty': '没有工具',
  'right.inherited': '通过引用生效',
  'right.direct': '本配置直接设置',
  'right.byMode': '按模式兜底',

  'switcher.none': '未启用',
  'switcher.current': '工具：{name}',

  'error.network': '无法连接宿主',
  'error.invalid-request': '请求不合法',
  'error.unknown-op': '未知操作',
  'error.payload-too-large': '请求过大',
  'error.method-not-allowed': '方法不被允许',
  'error.not-found': '找不到这条配置',
  'error.locked': '配置被来源锁定',
  'error.invalid': '配置不合法',
  'error.storage': '写入失败，未生效',
  'error.would-break': '这次编辑会造出坏图',
  'error.internal': '宿主内部错误',
} as const

export const en: Messages = {
  'panel.title': 'Tool admission',
  'panel.subtitle': 'Pick a config, wire its references, tick its tools',
  'panel.loading': 'Loading…',
  'panel.loadFailed': 'Failed to load',
  'panel.retry': 'Retry',
  'panel.linkDown': 'Connection lost, retrying',
  'panel.degraded': 'Storage unavailable; changes will not be saved',
  'panel.toolsUnavailable': 'Tool catalog unavailable',
  'panel.dismiss': 'Dismiss',
  'panel.emptySelection': 'Select a config on the left',

  'left.userTab': 'Your configs',
  'left.externalTab': 'External configs',
  'left.new': 'New config',
  'left.newName': 'Config {n}',
  'left.multi': 'Delete…',
  'left.deleteCount': 'Delete {n}',
  'left.cancel': 'Cancel',
  'left.deleteConfirm': 'Delete {n} config(s)?',
  'left.deleteReferenced': '{n} reference(s) point at it and will be cleared too.',
  'left.rename': 'Rename',
  'left.candidate': 'Candidate',
  'left.message': 'Refusal message',
  'left.messagePlaceholder': 'What the model is told when this config blocks a tool call',
  'left.locked': 'Locked by its source',
  'left.working': 'Off',
  'left.expand': 'Expand',
  'left.collapse': 'Collapse',
  'left.emptyGroup': 'No configs yet',
  'left.pick': 'Select',

  'middle.layer': 'Level {n}',
  'middle.cycle': 'Broken config: reference cycle',
  'middle.conflict': 'Broken config: same-level conflict',
  'middle.cycleChain': 'Cycle: {chain}',
  'middle.refDirty': 'This reference was edited; click to restore the baseline',
  'middle.empty': 'Select a config on the left',
  'middle.noCards': 'Nothing to draw in this group',

  'right.whitelist': 'Allowlist',
  'right.blacklist': 'Denylist',
  'right.noSelection': 'No config selected',
  'right.locked': 'Locked by its source',
  'right.search': 'Search tools',
  'right.otherSource': 'Other',
  'right.noSession': 'No active session, so there are no visible tools to list',
  'right.unavailable': 'The tool catalog is unavailable; try again later',
  'right.empty': 'No tools',
  'right.inherited': 'Inherited through a reference',
  'right.direct': 'Set on this config',
  'right.byMode': 'Decided by the mode',

  'switcher.none': 'Off',
  'switcher.current': 'Tools: {name}',

  'error.network': 'Cannot reach the host',
  'error.invalid-request': 'Invalid request',
  'error.unknown-op': 'Unknown operation',
  'error.payload-too-large': 'Request too large',
  'error.method-not-allowed': 'Method not allowed',
  'error.not-found': 'That config no longer exists',
  'error.locked': 'The config is locked',
  'error.invalid': 'The config is invalid',
  'error.storage': 'Write failed; nothing changed',
  'error.would-break': 'That edit would break the graph',
  'error.internal': 'Host internal error',
}
