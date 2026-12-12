/**
 * 包的 Host 入口（`package.json` 的 `main` → 本文件）。
 *
 * 三件事：
 * 1. 门面：`shared` / `storage` / `registry` 的类型与值原样转出，
 *    别的包 `import { Registry } from 'dsh-tool-admission'` 照旧能用；
 * 2. 插件形态：`apply` + `inject` + `Config`（cordis 的函数插件，只有 `tools` 是硬依赖）；
 * 3. 装配实现与协同接口在 `./host/plugin.js`，这里只转出，不放逻辑。
 */

export * from './shared/index.js'
export * from './host/storage.js'
export * from './host/registry.js'
export {
  MCP_BASELINE_CONFIG,
  MCP_BASELINE_MODE,
  MCP_DEBOUNCE_MS,
  MCP_GROUP,
  MCP_GROUP_DISPLAY,
  MCP_GROUP_OWNER,
  installMcpGroup,
  mcpServerOf,
  mcpToolNames,
} from './host/mcp-group.js'
export type { McpGroupDeps, McpGroupHost, McpToolListing } from './host/mcp-group.js'
export {
  SubagentRules,
  assertSubagentRuleConfig,
  assertSubagentRuleName,
} from './host/subagent/rules.js'
export type {
  SubagentRuleDraft,
  SubagentRuleHost,
  SubagentRuleRegistry,
  SubagentRuleView,
  SubagentsLike,
  UpsertSubagentRuleParams,
} from './host/subagent/rules.js'
export {
  createDelegateTool,
  installListAgentsNotice,
  registerDelegateTool,
  renderRulesNotice,
} from './host/subagent/tools.js'
export type {
  DelegateRulePort,
  DelegateToolContext,
  PostExecuteDecision,
} from './host/subagent/tools.js'
export {
  MemorySubagentStore,
  SqliteSubagentStore,
  SUBAGENT_DATABASE_SEGMENTS,
  SUBAGENT_META_TABLE,
  SUBAGENT_SCHEMA_VERSION,
  openSubagentStorage,
} from './host/subagent/store.js'
export type {
  SubagentRuleRecord,
  SubagentSessionRecord,
  SubagentStorage,
  SubagentStorageOptions,
  SubagentStore,
} from './host/subagent/store.js'
export {
  DATABASE_SEGMENTS,
  DEFAULT_CONFIG,
  DEFAULT_FALLBACK_MESSAGE,
  SERVICE,
  apply,
  assemble,
  checkerOf,
  Config,
  defaultDatabasePath,
  defaultSubagentDatabasePath,
  inject,
  listToolsOf,
} from './host/plugin.js'
export type {
  ApplyDeps,
  AssembleDeps,
  AssemblyHost,
  DegradedState,
  PluginConfig,
  ToolAdmissionService,
  ToolListing,
} from './host/plugin.js'
export type { UiView } from './host/api.js'
