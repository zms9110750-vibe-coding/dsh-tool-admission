/**
 * MCP 组：一条外部组 + 一条默认预设（外部配置），成员随工具表走。
 *
 * 这一层最容易被后来的人改坏的三处，测试按同样的顺序钉住：
 *
 * 1. **成员来源**：`tools.definitions()` 必须**不带 scope**（根层全局视图）。
 *    带上某个 agent 就变成"某个会话的预设视角"，没有会话时是空的。
 * 2. **默认预设必须是黑名单 + 空边**：白名单 + 空边会把 `pwsh`/`write` 一起禁掉
 *    （`shared/graph.ts:139-145`）。这里直接对非 MCP 工具断言"不拦"。
 * 3. **provider 重投不覆盖用户改动**：脏层是用户改动的唯一载体，重投哪怕把基线整轮
 *    替换掉，脏边也必须还在、还在生效——包括"工具消失再回来"这条时间线。
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createRepository, MemoryPersistence } from '../src/host/storage/repository.js'
import type { ToolAdmissionRepository } from '../src/host/storage/repository.js'
import { configKey } from '../src/host/storage/schema.js'
import { Registry } from '../src/host/registry.js'
import type { RegistryChange } from '../src/host/registry.js'
import {
  MCP_BASELINE_CONFIG,
  MCP_BASELINE_MODE,
  MCP_GROUP,
  MCP_GROUP_DISPLAY,
  MCP_GROUP_OWNER,
  installMcpGroup,
  mcpServerOf,
  mcpToolNames,
} from '../src/host/mcp-group.js'
import type { McpGroupHost, McpToolListing } from '../src/host/mcp-group.js'

/** 去抖窗口给 1ms，等两倍多一点就够。 */
const tick = (ms = 20) => new Promise<void>((resolve) => setTimeout(resolve, ms))

/** 默认预设的可读名。 */
const PRESET_KEY = `${MCP_GROUP}/${MCP_BASELINE_CONFIG}`

/** 存储层的键（U+001F 复合键）；仓库只认它，可读名只在上层出现。 */
const PRESET_STORAGE = configKey(MCP_GROUP, MCP_BASELINE_CONFIG)

interface Rig {
  readonly host: McpGroupHost
  readonly registry: Registry
  readonly repo: ToolAdmissionRepository
  /** 注册表发出的事件，按顺序。 */
  readonly changes: RegistryChange[]
  /** `tools.definitions()` 收到的 scope 参数，按调用顺序。 */
  readonly scopes: unknown[]
  readonly warnings: string[]
  /** 换一份工具表（模拟 MCP 接入/断开）。 */
  setTools(next: readonly McpToolListing[]): void
  /** 触发一次 `tools/change`；返回是否还有监听器。 */
  change(): boolean
  /** 按 cordis 的逆序跑全部注册（事件订阅 → 清理器）。 */
  unload(): Promise<void>
}

/** 建一套"内存持久化 + 记录事件的注册表 + 可改工具表的假宿主"。 */
async function rig(initial: readonly McpToolListing[] = []): Promise<Rig> {
  const repo = createRepository(new MemoryPersistence(), { degraded: false })
  const changes: RegistryChange[] = []
  const registry = await Registry.open(repo, {
    emit: (event, change) => {
      assert.equal(event, 'tool-admission/changed')
      changes.push(change)
    },
  })

  const scopes: unknown[] = []
  const warnings: string[] = []
  const listeners = new Map<string, (...args: unknown[]) => unknown>()
  const records: Array<{ label: string; run: () => void | Promise<void> }> = []
  let tools: readonly McpToolListing[] = initial

  const host: McpGroupHost = {
    tools: {
      definitions(...args: unknown[]) {
        scopes.push(args[0])
        return tools
      },
    },
    on(event: string, listener: (...args: unknown[]) => unknown) {
      listeners.set(event, listener)
      const undo = (): void => {
        if (listeners.get(event) === listener) listeners.delete(event)
      }
      records.push({ label: `on:${event}`, run: undo })
      return undo
    },
    effect(execute) {
      const cleanup = execute()
      records.push({ label: 'effect', run: typeof cleanup === 'function' ? cleanup : () => {} })
      return () => {}
    },
    logger(name) {
      assert.equal(name, 'tool-admission')
      return {
        warn(message: string) {
          warnings.push(message)
        },
      }
    },
  }

  return {
    host,
    registry,
    repo,
    changes,
    scopes,
    warnings,
    setTools(next) {
      tools = next
    },
    change() {
      const listener = listeners.get('tools/change')
      if (listener === undefined) return false
      listener()
      return true
    },
    async unload() {
      for (const record of [...records].reverse()) await record.run()
    },
  }
}

/** 只测纯函数用的宿主：`tools.definitions` 一旦被碰就说明依赖注入口没生效。 */
function unreadableHost(): McpGroupHost {
  return {
    tools: {
      definitions() {
        throw new Error('这个用例不该读宿主工具表')
      },
    },
    on: () => () => {},
    effect: () => {},
    logger: () => ({ warn: () => {} }),
  } as unknown as McpGroupHost
}

// ── 1. 首次装配 ──────────────────────────────────────────────────────────

test('装配一次：组、默认预设（黑名单空边）、自动激活都落好，且读的是全局视图', async () => {
  const fake = await rig([
    { name: 'write', description: '写文件' },
    { name: 'mcp__github-bot__create_issue', description: '开 issue' },
    { name: 'mcp__microsoft_learn__search' },
  ])
  await installMcpGroup(fake.host, fake.registry, { debounceMs: 1 })

  const group = fake.registry.listGroups().find((item) => item.id === MCP_GROUP)
  assert.ok(group, '组必须建出来')
  assert.deepEqual(group.display, MCP_GROUP_DISPLAY)
  assert.equal(group.owner, MCP_GROUP_OWNER)
  assert.equal(group.editable, true, '外部配置未锁时可改')
  assert.equal(group.working, true)

  const configs = fake.registry.listConfigs(MCP_GROUP)
  assert.equal(configs.length, 1, '只有一条默认预设')
  const preset = configs[0]!
  assert.equal(preset.key, PRESET_KEY)
  assert.equal(preset.mode, MCP_BASELINE_MODE, '必须黑名单：白名单 + 空边会禁掉所有非 MCP 工具')
  assert.deepEqual(preset.edges, [], '空边：默认什么都不声称')
  assert.deepEqual(preset.refs, [])
  assert.equal(preset.locked, false)
  assert.deepEqual(preset.dirty, {
    present: false,
    applied: false,
    refs: [],
    edges: [],
    mode: false,
    prompt: false,
  })

  // 自动激活：组默认指向默认预设（用户清掉后下次启动会被装回去，已知且已接受）。
  assert.deepEqual(
    fake.registry.activeConfigs().map((item) => ({
      group: item.group,
      config: item.config.key,
      working: item.working,
    })),
    [{ group: MCP_GROUP, config: PRESET_KEY, working: true }],
  )

  // 黑名单 + 空边 = 全放行：MCP 工具与非 MCP 工具都不拦。
  assert.deepEqual(fake.registry.evaluate(undefined, 'mcp__github-bot__create_issue'), [])
  assert.deepEqual(fake.registry.evaluate(undefined, 'write'), [])
  assert.deepEqual(fake.registry.evaluate(undefined, 'pwsh'), [], '默认预设不许顺带禁掉非 MCP 工具')

  // 成员来源：`tools.definitions()` 省略 scope（全局视图），不是某个 agent。
  assert.deepEqual(fake.scopes, [undefined], '必须读根层全局视图')
  // 同一份读取的返回里确实有 mcp__*：装配没有会话、也没有取过任何 agent。
  assert.deepEqual(mcpToolNames(fake.host), [
    'mcp__github-bot__create_issue',
    'mcp__microsoft_learn__search',
  ])
  assert.deepEqual(fake.warnings, [])
})

test('重复装配幂等：组与配置都不重复，也不把「组 id 已存在」当失败', async () => {
  const fake = await rig([{ name: 'mcp__a__t1' }])
  await installMcpGroup(fake.host, fake.registry, { debounceMs: 1 })
  // HMR/注入重入：同一个注册表再装一次。
  await installMcpGroup(fake.host, fake.registry, { debounceMs: 1 })

  assert.equal(
    fake.registry.listGroups().filter((item) => item.id === MCP_GROUP).length,
    1,
    '组 id 唯一',
  )
  assert.equal(fake.registry.listConfigs(MCP_GROUP).length, 1, '同名配置保留原样，不覆盖')
  assert.deepEqual(fake.warnings, [], '重复装配不是错误')
})

// ── 2. 成员解析 ──────────────────────────────────────────────────────────

test('成员只认 mcp__<server>__<tool>：畸形名、空段、非 MCP 名都不进', () => {
  const tools: readonly McpToolListing[] = [
    { name: 'write' },
    { name: 'bash' },
    { name: 'xmcp__a__b' },
    { name: 'mcp__' },
    { name: 'mcp____x' },
    { name: '' },
    { name: 'mcp__github-bot__create_issue' },
    { name: 'mcp__a__b__c' },
    { name: 'mcp__a__b' },
    { name: 'mcp__a__b' },
  ]
  assert.deepEqual(mcpToolNames(unreadableHost(), { readDefinitions: () => tools }), [
    // 逐字节排序：server 'a' 的两条在前，'github-bot' 在后。
    'mcp__a__b',
    'mcp__a__b__c',
    'mcp__github-bot__create_issue',
  ])

  assert.equal(mcpServerOf('mcp__a__b__c'), 'a', '只取第一段')
  assert.equal(mcpServerOf('mcp____x'), undefined)
  assert.equal(mcpServerOf('mcp__'), undefined)
  assert.equal(mcpServerOf('bash'), undefined)
})

test('读不到工具表：组与默认预设照样建好，不抛也不告警', async () => {
  const fake = await rig([])
  const broken: McpGroupHost = {
    ...fake.host,
    tools: {
      definitions() {
        throw new Error('工具目录不可用')
      },
    },
  }
  await installMcpGroup(broken, fake.registry, { debounceMs: 1 })

  assert.ok(fake.registry.listGroups().some((item) => item.id === MCP_GROUP))
  assert.equal(fake.registry.listConfigs(MCP_GROUP).length, 1)
  assert.deepEqual(fake.warnings, [], '读不到目录只是"这次不重投"，不是失败')
})

// ── 3. tools/change 的重投时机 ───────────────────────────────────────────

test('tools/change：MCP 集合变了才重投，没变一次都不写', async () => {
  const fake = await rig([{ name: 'mcp__a__t1' }])
  await installMcpGroup(fake.host, fake.registry, { debounceMs: 1 })
  const rounds = (): number => fake.changes.filter((item) => item.kind === 'provider-registered').length
  assert.equal(rounds(), 1, '装配时提交一次')

  // 非 MCP 工具变化（用户开会话、预设挂工具）：MCP 集合没变 → 不重投。
  fake.setTools([{ name: 'mcp__a__t1' }, { name: 'bash' }])
  assert.equal(fake.change(), true, '必须有人监听 tools/change')
  await tick()
  assert.equal(rounds(), 1, '集合没变就不写')

  // 新 MCP 工具接入 → 重投一次。
  fake.setTools([{ name: 'mcp__a__t1' }, { name: 'mcp__a__t2' }])
  fake.change()
  await tick()
  assert.equal(rounds(), 2)

  // 一次连接里连续注册 N 个工具 → 去抖成一轮。
  fake.setTools([
    { name: 'mcp__a__t1' },
    { name: 'mcp__a__t2' },
    { name: 'mcp__b__t3' },
  ])
  fake.change()
  fake.change()
  fake.change()
  await tick()
  assert.equal(rounds(), 3, '同一批事件只落最后一轮')

  // 服务器断开：集合变空也算变化，重投一轮把基线清干净。
  fake.setTools([])
  fake.change()
  await tick()
  assert.equal(rounds(), 4)
  assert.deepEqual(fake.repo.listEdges(PRESET_STORAGE), [], '基线没有边可清，仍然是空')
})

test('卸载后 tools/change 不再写', async () => {
  const fake = await rig([{ name: 'mcp__a__t1' }])
  await installMcpGroup(fake.host, fake.registry, { debounceMs: 1 })
  const before = fake.changes.filter((item) => item.kind === 'provider-registered').length

  await fake.unload()

  fake.setTools([{ name: 'mcp__a__t1' }, { name: 'mcp__z__t9' }])
  fake.change()
  await tick()
  assert.equal(
    fake.changes.filter((item) => item.kind === 'provider-registered').length,
    before,
    '卸载后定时器与订阅都必须停',
  )
})

// ── 4. provider 重投不覆盖用户改动（这一组最重要）────────────────────────

test('用户改动落脏层：重投不覆盖，工具消失再回来仍按用户的改法拦', async () => {
  const fake = await rig([{ name: 'mcp__a__t1' }])
  await installMcpGroup(fake.host, fake.registry, { debounceMs: 1 })

  // 用户在面板上把 t1 标成排除：外部配置 → 写脏行，不碰基线。
  await fake.registry.setEdge({
    group: MCP_GROUP,
    config: MCP_BASELINE_CONFIG,
    tool: 'mcp__a__t1',
    state: 'exclude',
  })
  assert.equal(fake.registry.dirtyState({ group: MCP_GROUP, config: MCP_BASELINE_CONFIG }).present, true)
  assert.deepEqual(fake.registry.evaluate(undefined, 'mcp__a__t1'), [{ config: PRESET_KEY }])
  assert.deepEqual(fake.repo.listEdges(PRESET_STORAGE), [], '用户改的是脏表，基线一行都不该多')
  assert.deepEqual(
    fake.repo.listDirty(PRESET_STORAGE).edges.map((row) => [row.tool, row.state]),
    [['mcp__a__t1', 'exclude']],
  )

  // 工具消失（服务器断开）：重投一轮基线，脏行必须留下。
  fake.setTools([])
  fake.change()
  await tick()
  assert.equal(
    fake.registry.dirtyState({ group: MCP_GROUP, config: MCP_BASELINE_CONFIG }).present,
    true,
    '重投不许清掉脏行',
  )
  assert.deepEqual(fake.registry.dirtyState({ group: MCP_GROUP, config: MCP_BASELINE_CONFIG }).edges, [
    'mcp__a__t1',
  ])

  // 工具回来：仍然是用户的排除。
  fake.setTools([{ name: 'mcp__a__t1' }])
  fake.change()
  await tick()
  assert.deepEqual(
    fake.registry.evaluate(undefined, 'mcp__a__t1'),
    [{ config: PRESET_KEY }],
    '工具回来后脏边仍生效',
  )
  const preset = fake.registry.listConfigs(MCP_GROUP)[0]!
  assert.deepEqual(preset.edges, [{ tool: 'mcp__a__t1', state: 'exclude' }])
  assert.equal(preset.dirty.present, true, '这条边来自脏层，不是基线')
})

test('基线与脏层都表态时脏层赢：基线随工具消失再出现，用户的排除一直有效', async () => {
  const fake = await rig([{ name: 'mcp__a__t1' }])
  await installMcpGroup(fake.host, fake.registry, { debounceMs: 1 })

  // 本模块当前投的是空边；这里直接投一轮带边的基线，模拟"将来把成员写成 include 边"的形态，
  // 用来证明"基线整轮替换"与"用户脏边"的优先级是固定的。
  const includeBaseline = async (): Promise<void> => {
    await fake.registry.registerProvider({
      name: MCP_GROUP,
      provide: () => ({
        group: MCP_GROUP,
        configs: [{ name: MCP_BASELINE_CONFIG, edges: { 'mcp__a__t1': 'include' } }],
      }),
    })
  }
  await includeBaseline()
  assert.deepEqual(
    fake.repo.listEdges(PRESET_STORAGE).map((row) => [row.tool, row.state]),
    [['mcp__a__t1', 'include']],
  )

  // 用户改成排除：脏层压过基线的 include。
  await fake.registry.setEdge({
    group: MCP_GROUP,
    config: MCP_BASELINE_CONFIG,
    tool: 'mcp__a__t1',
    state: 'exclude',
  })
  const verdict = (): readonly { config: string }[] => fake.registry.evaluate(undefined, 'mcp__a__t1')
  assert.deepEqual(verdict(), [{ config: PRESET_KEY }])

  // 工具消失：本模块的空边重投把基线 include 清成"无关"（行被删掉），脏边不动。
  fake.setTools([])
  fake.change()
  await tick()
  assert.deepEqual(fake.repo.listEdges(PRESET_STORAGE), [], '基线边随工具消失清掉')
  assert.deepEqual(verdict(), [{ config: PRESET_KEY }], '基线没了，脏边还在拦')

  // 工具回来：基线重新 include，脏边仍然压着它。
  fake.setTools([{ name: 'mcp__a__t1' }])
  fake.change()
  await tick()
  await includeBaseline()
  assert.deepEqual(
    fake.repo.listEdges(PRESET_STORAGE).map((row) => [row.tool, row.state]),
    [['mcp__a__t1', 'include']],
    '基线回到 include',
  )
  assert.deepEqual(verdict(), [{ config: PRESET_KEY }], '基线再变，脏边也不让位')

  // 重置是唯一能回到基线的动作：清掉脏行之后，include 生效，不再拦。
  await fake.registry.resetConfig({ group: MCP_GROUP, config: MCP_BASELINE_CONFIG })
  assert.deepEqual(verdict(), [])
  assert.equal(fake.registry.dirtyState({ group: MCP_GROUP, config: MCP_BASELINE_CONFIG }).present, false)
})
