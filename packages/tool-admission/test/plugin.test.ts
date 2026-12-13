/**
 * 主入口装配的测试：假 ctx 只记录"注册了什么、什么时候注册的"，不模拟 cordis 内部。
 *
 * 覆盖四件事：
 * 1. `apply` 返回时装配已经完成——不等 `storageDomain`、不挂任何后端；
 * 2. 装配顺序与卸载逆序（先摘闸、再撤服务、最后关库）；
 * 3. Checker 的 Connect：pre-execute 与 guard 共用同一份判定；
 * 4. 降级：存储打不开照挂拦截并只 warn 一次；`ready` 失败换内存重开。
 *
 * 所有用例都注入 `openRepository`，不碰真磁盘：真库的行为归 `storage.sqlite.test.ts`。
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import type { AssemblyHost } from '../src/host/plugin.js'
import {
  DEFAULT_CONFIG,
  DEFAULT_FALLBACK_MESSAGE,
  SERVICE,
  apply,
  assemble,
  checkerOf,
  Config,
  listToolsOf,
  mcpServerOf,
} from '../src/host/plugin.js'
import type { ToolAdmissionService } from '../src/host/plugin.js'
import { MemoryPersistence, createRepository } from '../src/host/storage/repository.js'
import type { ToolAdmissionRepository } from '../src/host/storage.js'
import { MCP_BASELINE_CONFIG, MCP_GROUP, MCP_GROUP_OWNER, mcpToolNames } from '../src/host/mcp-group.js'
import type { PreExecuteHandler, PreToolDecision, ToolGuardHandler } from '../src/host/intercept.js'
import { createToolAdmissionApi } from '../src/host/api.js'
import { Registry } from '../src/host/registry.js'
import { markEditingAgent, unmarkEditingAgent } from '../src/host/edit/marks.js'
import { MemorySubagentStore } from '../src/host/subagent/store.js'

// ── 假 ctx ───────────────────────────────────────────────────────────────

interface Registration {
  readonly label: string
  run(): void | Promise<void>
}

interface Recorded {
  hook: PreExecuteHandler | undefined
  guard: ToolGuardHandler | undefined
  service: ToolAdmissionService | undefined
  tools: string[]
}

interface FakeHost {
  readonly host: unknown
  readonly record: Recorded
  readonly warnings: string[]
  /** 卸载时按逆序实际跑到的东西。 */
  readonly disposed: string[]
  /** http 半端注册的路由（`connection.fetch.register`）。 */
  readonly routes: Array<{
    path: string
    methods: readonly string[]
    fetch: (request: Request) => Promise<Response>
  }>
  /** `tools.definitions(scope)` 收到的 scope 参数，按调用顺序。 */
  readonly definitionsScopes: unknown[]
  /** 换一份 `tools.definitions()` 的返回（模拟 MCP 接入/断开）。 */
  setTools(next: readonly { name: string; description?: string }[]): void
  /** 触发一次宿主事件（例如 `tools/change`）；没监听器返回 false。 */
  fire(event: string): boolean
  /** `ctx.inject` 收到的依赖列表。 */
  deps(): string[][]
  /** 让注入的依赖"到货"，并等装配跑完。 */
  activate(): Promise<void>
  /** 按 cordis 的逆序跑全部清理器。 */
  unload(): Promise<void>
}

interface FakeOptions {
  /** `tools.definitions(scope)` 的返回；缺省空目录。 */
  readonly tools?: readonly { name: string; description?: string }[]
  /** 让 `tools.definitions()` 抛错，验证钩子的 fail-soft。 */
  readonly toolsThrow?: boolean
  /** `ctx.get('agents')` 的返回；缺省表示宿主没有 agents 服务。 */
  readonly agents?: { get(id: string): unknown }
  /** `ctx.get('dshHomePath')` 的返回；缺省表示宿主没有这个服务（走环境变量兜底）。 */
  readonly dshHomePath?: (...segments: readonly string[]) => unknown
}

/**
 * 假 ctx：`effect` / `provide` / `on` / `tools.guard` / `tools.register` 都立刻执行并记账，
 * `inject` 只记下回调——测试自己决定什么时候"依赖到货"。
 *
 * 这里**没有 `storageDomain`，也没有 `plugin`**：主入口不再等宿主存储设施，
 * 存储由 `openToolAdmissionStorage` 自己开（测试里一律注入 `openRepository`，不碰真磁盘）。
 *
 * `connection` 与 `tools.definitions` 是给 http 半端与 `listTools` 钩子用的：
 * 装配会真的调用 `installToolAdmissionHttp`，所以这两块必须存在。
 */
function fakeHost(options: FakeOptions = {}): FakeHost {
  const registrations: Registration[] = []
  const disposed: string[] = []
  const warnings: string[] = []
  const injected: Array<{ deps: string[]; run: () => void }> = []
  const pending: Array<Promise<unknown>> = []
  const routes: FakeHost['routes'] = []
  const definitionsScopes: unknown[] = []
  const handlers = new Map<string, (...args: any[]) => unknown>()
  let tools = options.tools ?? []
  const record: Recorded = { hook: undefined, guard: undefined, service: undefined, tools: [] }

  const host = {
    effect(body: () => () => void | Promise<void>, label = 'effect') {
      const cleanup = body()
      registrations.push({ label, run: typeof cleanup === 'function' ? cleanup : () => {} })
      return () => {}
    },
    provide(name: string, value: unknown) {
      assert.equal(name, SERVICE, '服务名必须与协同接口一致')
      record.service = value as ToolAdmissionService
      registrations.push({ label: `service:${name}`, run: () => {} })
      return () => {}
    },
    inject(deps: readonly string[], callback: (scope: unknown) => unknown) {
      injected.push({
        deps: [...deps],
        run: () => {
          pending.push(Promise.resolve(callback(host)).catch(() => {}))
        },
      })
      return undefined
    },
    logger(name: string) {
      assert.equal(name, 'tool-admission')
      return {
        warn(message: string) {
          warnings.push(message)
        },
      }
    },
    on(event: string, handler: (...args: any[]) => unknown) {
      if (event === 'tools/pre-execute') record.hook = handler as unknown as PreExecuteHandler
      handlers.set(event, handler)
      registrations.push({ label: `on:${event}`, run: () => {} })
      return () => {}
    },
    get(name: string) {
      if (name === 'agents') return options.agents
      if (name === 'dshHomePath') return options.dshHomePath
      return undefined
    },
    connection: {
      fetch: {
        register(route: {
          path: string
          methods: readonly string[]
          fetch: (request: Request) => Promise<Response>
        }) {
          routes.push(route)
          return async () => {}
        },
      },
    },
    tools: {
      guard(handler: ToolGuardHandler) {
        record.guard = handler
        registrations.push({ label: 'guard', run: () => {} })
        return () => {}
      },
      register(definition: { name: string }) {
        record.tools.push(definition.name)
        registrations.push({ label: `tool:${definition.name}`, run: () => {} })
        return () => {}
      },
      definitions(scope?: unknown) {
        definitionsScopes.push(scope)
        if (options.toolsThrow === true) throw new Error('工具表不可用')
        return tools
      },
    },
    emit() {},
  }

  return {
    host,
    record,
    warnings,
    disposed,
    routes,
    definitionsScopes,
    setTools(next) {
      tools = next
    },
    fire(event) {
      const handler = handlers.get(event)
      if (handler === undefined) return false
      handler()
      return true
    },
    deps: () => injected.map((item) => item.deps),
    async activate() {
      // 装配过程中还会再注册注入（http 半端等 `connection`），所以跑到不再新增为止。
      let index = 0
      for (;;) {
        while (index < injected.length) {
          const item = injected[index]
          index += 1
          item?.run()
        }
        if (pending.length === 0) return
        await Promise.all(pending.splice(0))
      }
    },
    async unload() {
      for (const registration of [...registrations].reverse()) {
        disposed.push(registration.label)
        await registration.run()
      }
    },
  }
}

/** 假 ctx 只实现装配用到的那一小块，交给 cordis 的类型需要强转。 */
function asHost(host: unknown): AssemblyHost {
  return host as AssemblyHost
}

/** 线协议请求：与 http 半端测试用同一个形状。 */
function post(body: unknown): Request {
  return new Request('http://127.0.0.1/api/tool-admission', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  })
}

/** 返回 `next` 的调用次数；deny 时不该被调用。 */
function nextSpy(): { next: () => Promise<PreToolDecision>; calls: () => number } {
  let calls = 0
  return {
    next: async () => {
      calls += 1
      return { kind: 'allow' }
    },
    calls: () => calls,
  }
}

/** 只让 `putGroup` 失败的 repository：`ready` 打用户组那一刻会炸，其它读照常。 */
function writeBrokenRepository(events: string[]): ToolAdmissionRepository {
  const memory = createRepository(new MemoryPersistence(), { degraded: false })
  return new Proxy(memory, {
    get(target, property, receiver) {
      if (property === 'putGroup') {
        return async () => {
          throw new Error('写入失败')
        }
      }
      if (property === 'close') {
        return async () => {
          events.push('broken-close')
        }
      }
      const value = Reflect.get(target, property, receiver)
      return typeof value === 'function' ? value.bind(target) : value
    },
  })
}

// ── 1. 装配不再等宿主存储 ────────────────────────────────────────────────

test('apply 返回时装配已经完成：不等 storageDomain，也不再挂任何后端', async () => {
  const fake = fakeHost()
  await apply(asHost(fake.host), DEFAULT_CONFIG, {
    openSubagentStore: async () => ({ store: new MemorySubagentStore(undefined, false), degraded: false, degradedReason: undefined }),
    openRepository: async () => createRepository(new MemoryPersistence(), { degraded: false }),
  })

  assert.deepEqual(
    fake.deps(),
    [['permissionPresets'], ['connection']],
    '注入点只有两处：把已登记的配置合进 DSH 权限表（等 permissionPresets）、HTTP 半端等 connection；storage 与 storageDomain 都不再出现在装配里',
  )
  assert.ok(fake.record.hook, 'apply 返回后主闸已经挂上')
  assert.ok(fake.record.guard, 'apply 返回后兜底闸已经挂上')
  assert.ok(fake.record.service, 'apply 返回后服务已经开出来')
  assert.deepEqual(
    fake.record.tools,
    ['config_view', 'config_edit', 'delegate'],
    '两个配置工具与 delegate 由主入口全局注册',
  )

  await fake.activate()
  assert.equal(fake.routes.length, 1, 'connection 到货后装 HTTP 路由')
})

// ── 2. 装配顺序 + 卸载逆序 ───────────────────────────────────────────────

test('装配顺序与卸载逆序：先摘闸、再撤服务、最后关库', async () => {
  const fake = fakeHost()
  const events: string[] = []
  const repository = createRepository(new MemoryPersistence(), { degraded: false })
  repository.close = async () => {
    events.push('close')
  }

  await assemble(asHost(fake.host), { ...DEFAULT_CONFIG, fallbackMessage: '兜底' }, {
    openSubagentStore: async () => ({ store: new MemorySubagentStore(undefined, false), degraded: false, degradedReason: undefined }),
    openRepository: async () => repository,
  })

  const service = fake.record.service
  assert.ok(service, '装配完成后服务必须已经提供')
  assert.deepEqual(service.degraded, { active: false })
  for (const method of [
    'listGroups',
    'candidates',
    'listConfigs',
    'activeConfigs',
    'dirtyState',
    'resolveScope',
    'evaluate',
    'registerGroup',
    'registerProvider',
    'setActive',
    'setWorking',
    'resetConfig',
    'setEdge',
    'setRef',
    'setMode',
    'setPrompt',
  ] as const) {
    assert.equal(typeof service[method], 'function', `服务面缺 ${method}`)
  }

  await fake.unload()

  // 逆序：摘闸（guard + pre-execute）→ delegate 工具 → list_agents 增强 → 子代理规则监听
  // → 配置工具 → HTTP 路由 → MCP 组订阅 → 服务 → 关子代理库 → 关主库。
  assert.deepEqual(fake.disposed, [
    'guard',
    'on:tools/pre-execute',
    'tool-admission: delegate tool',
    'tool:delegate',
    'tool-admission: list_agents notice',
    'on:tools/post-execute',
    'tool-admission: subagent rules',
    'on:agent/disposed',
    'on:subagent/start',
    'tool-admission: edit tools',
    'tool:config_edit',
    'tool:config_view',
    'tool-admission: http route',
    'on:tool-admission/changed',
    'on:tools/change',
    'tool-admission: mcp group',
    'service:toolAdmission',
    'tool-admission: close subagent store',
    'tool-admission: close repository',
  ])
  assert.deepEqual(events, ['close'], '库是在所有东西之后才关的')
})

test('装配同时装好 MCP 组：没有会话也读全局视图，默认预设已激活且不拦任何工具', async () => {
  const fake = fakeHost({
    tools: [{ name: 'bash' }, { name: 'mcp__github-bot__create_issue' }],
  })
  await assemble(asHost(fake.host), DEFAULT_CONFIG, {
    openSubagentStore: async () => ({ store: new MemorySubagentStore(undefined, false), degraded: false, degradedReason: undefined }),
    openRepository: async () => createRepository(new MemoryPersistence(), { degraded: false }),
  })

  const service = fake.record.service!
  const group = service.listGroups().find((item) => item.id === MCP_GROUP)
  assert.ok(group, 'MCP 组要随装配一起出现')
  assert.equal(group.owner, MCP_GROUP_OWNER)
  assert.equal(group.editable, true)

  const preset = service.listConfigs(MCP_GROUP)[0]!
  assert.equal(preset.mode, 'blacklist', '默认预设必须黑名单，否则非 MCP 工具全禁')
  assert.deepEqual(preset.edges, [])
  assert.deepEqual(preset.refs, [])
  assert.deepEqual(
    service.activeConfigs().map((item) => item.config.key),
    [`${MCP_GROUP}/${MCP_BASELINE_CONFIG}`],
  )

  // 装配读目录用的是**省略 scope** 的全局视图：没有会话、没有 agents 服务也拿得到 MCP 工具。
  assert.deepEqual(fake.definitionsScopes, [undefined], 'definitions() 收到的是 undefined scope')
  // 同一份读取的返回里确实有 mcp__*（这里既没有 session 也没有假 agents 服务）。
  assert.deepEqual(mcpToolNames(asHost(fake.host)), ['mcp__github-bot__create_issue'])
  // 面板那条钩子是另一个消费者：没有 session 仍然返回空，不复用全局视图。
  assert.deepEqual(listToolsOf(asHost(fake.host))(), [])
  assert.deepEqual(fake.warnings, [])
})

// ── 3. Checker 的 Connect ────────────────────────────────────────────────

test('pre-execute 与 guard 共用同一份判定，sessionId 缺失时按组默认判', async () => {
  const fake = fakeHost()
  await assemble(asHost(fake.host), DEFAULT_CONFIG, {
    openSubagentStore: async () => ({ store: new MemorySubagentStore(undefined, false), degraded: false, degradedReason: undefined }),
    openRepository: async () => createRepository(new MemoryPersistence(), { degraded: false }),
  })

  const service = fake.record.service!
  // 注册方建组 + 配置：黑名单模式下显式排除 bash，其余工具仍然放行。
  const handle = await service.registerGroup({ id: 'demo' })
  await handle.addConfig({ name: 'no-bash', mode: 'blacklist', edges: { bash: 'exclude' } })
  await service.setActive({ group: 'demo', config: 'no-bash' })

  // 主闸：没有会话（编程式调用）也要判，用组默认激活。
  const spy = nextSpy()
  const denied = await fake.record.hook!({ name: 'bash' }, spy.next)
  if (denied === undefined || denied.kind !== 'deny') assert.fail(`应当 deny，实际：${String(denied?.kind)}`)
  assert.match(denied.reason, /配置「demo\/no-bash」/)
  assert.match(denied.reason, /本会话不能使用 bash/)
  assert.ok(!denied.reason.includes('{tool}'), '兜底话术的占位要替换掉')
  assert.equal(spy.calls(), 0, '拒绝时不得继续后续链')

  // 同一份判定的兜底面：guard 同步返回拼接后的话术。
  const guardReason = fake.record.guard!({ name: 'bash' })
  assert.equal(typeof guardReason, 'string')
  assert.match(guardReason as string, /本会话不能使用 bash/)

  // 不在排除名单里的工具：不表态，把决定权交回去。
  const allowed = await fake.record.hook!({ name: 'write' }, spy.next)
  assert.deepEqual(allowed, { kind: 'allow' })
  assert.equal(spy.calls(), 1)
  assert.equal(fake.record.guard!({ name: 'write' }), undefined)
})

test('checkerOf 的两个接口给出同一份结果', async () => {
  const fake = fakeHost()
  const calls: Array<{ session: string | undefined; tool: string }> = []
  const registry = {
    evaluate: (session: string | undefined, tool: string) => {
      calls.push({ session, tool })
      return tool === 'bash' ? [{ config: 'demo/no-bash' }] : []
    },
  } as unknown as Registry

  const checker = checkerOf(registry)
  assert.deepEqual(checker.checkSync?.({ tool: 'bash', sessionId: 's1' }), [{ config: 'demo/no-bash' }])
  assert.deepEqual(await checker.check({ tool: 'bash' }), [{ config: 'demo/no-bash' }])
  assert.deepEqual(calls, [
    { session: 's1', tool: 'bash' },
    { session: undefined, tool: 'bash' },
  ])
})

// ── 4. 降级 ──────────────────────────────────────────────────────────────

test('打不开库：照挂拦截，服务透出降级，且只 warn 一次', async () => {
  const fake = fakeHost()
  await apply(asHost(fake.host), DEFAULT_CONFIG, {
    // openToolAdmissionStorage 内部就是这样降级的：同接口的内存实现 + 一句原因。
    openSubagentStore: async () => ({ store: new MemorySubagentStore(undefined, false), degraded: false, degradedReason: undefined }),
    openRepository: async () =>
      createRepository(new MemoryPersistence(), {
        degraded: true,
        degradedReason: "打开 SQLite 库 'D:\\x\\admission.db' 失败：磁盘已满",
      }),
  })

  assert.ok(fake.record.hook, '降级不影响拦截')
  assert.ok(fake.record.guard, '降级不影响兜底闸')
  assert.equal(fake.record.service?.degraded.active, true)
  assert.equal(fake.record.service?.degraded.code, 'storage-open-failed')
  assert.match(fake.record.service?.degraded.detail ?? '', /磁盘已满/)
  assert.equal(fake.warnings.length, 1, '降级只报一次')
  assert.match(fake.warnings[0]!, /will not be saved/)
  assert.match(fake.warnings[0]!, /storage-open-failed/)
})

test('ready 失败：丢掉坏 repository、换内存重开，仍挂拦截并标降级', async () => {
  const fake = fakeHost()
  const events: string[] = []
  const broken = writeBrokenRepository(events)

  await assemble(asHost(fake.host), DEFAULT_CONFIG, {
    openSubagentStore: async () => ({ store: new MemorySubagentStore(undefined, false), degraded: false, degradedReason: undefined }),
    openRepository: async () => broken,
  })

  assert.deepEqual(events, ['broken-close'], '坏掉的那份要收回去，别一直占着连接')
  assert.ok(fake.record.hook, '换内存后仍然挂主闸')
  assert.ok(fake.record.guard, '换内存后仍然挂兜底闸')
  assert.equal(fake.record.service?.degraded.active, true)
  assert.equal(fake.record.service?.degraded.code, 'repository-init-failed')
  assert.match(fake.record.service?.degraded.detail ?? '', /写入失败/)
  assert.ok(fake.warnings.length >= 2, 'ready 失败要报，降级再报一次')
})

test('降级后判定照常工作：内存里的配置也能拦', async () => {
  const fake = fakeHost()
  await apply(asHost(fake.host), DEFAULT_CONFIG, {
    openSubagentStore: async () => ({ store: new MemorySubagentStore(undefined, false), degraded: false, degradedReason: undefined }),
    openRepository: async () =>
      createRepository(new MemoryPersistence(), { degraded: true, degradedReason: '没有可用磁盘' }),
  })

  const service = fake.record.service!
  assert.equal(service.degraded.active, true)
  const handle = await service.registerGroup({ id: 'demo' })
  await handle.addConfig({ name: 'no-bash', edges: { bash: 'exclude' } })
  await service.setActive({ group: 'demo', config: 'no-bash' })

  const denied = await fake.record.hook!({ name: 'bash' }, async () => ({ kind: 'allow' }))
  assert.equal(denied?.kind, 'deny')
})

// ── 4. 编辑会话豁免 ──────────────────────────────────────────────────────

test('编辑会话里豁免 config_view / config_edit，普通会话与无会话照常判', () => {
  const registry = {
    evaluate: (_session: string | undefined, tool: string) =>
      tool === 'bash' ? [{ config: 'demo/no-bash' }] : [{ config: 'demo/nothing' }],
  } as unknown as Registry
  const checker = checkerOf(registry, { isEditingSession: (id) => id === 'edit-session' })

  assert.deepEqual(checker.checkSync?.({ tool: 'config_view', sessionId: 'edit-session' }), [])
  assert.deepEqual(checker.checkSync?.({ tool: 'config_edit', sessionId: 'edit-session' }), [])
  // 非编辑会话、拿不到会话：不豁免。
  assert.deepEqual(checker.checkSync?.({ tool: 'config_edit', sessionId: 'normal' }), [{ config: 'demo/nothing' }])
  assert.deepEqual(checker.checkSync?.({ tool: 'config_edit' }), [{ config: 'demo/nothing' }])
  // 豁免只针对这两个名字：别的工具在编辑会话里照判。
  assert.deepEqual(checker.checkSync?.({ tool: 'bash', sessionId: 'edit-session' }), [{ config: 'demo/no-bash' }])
})

test('豁免读的是 edit 的会话标记：没标记的会话仍然被拦', async () => {
  const fake = fakeHost()
  await assemble(asHost(fake.host), DEFAULT_CONFIG, {
    openSubagentStore: async () => ({ store: new MemorySubagentStore(undefined, false), degraded: false, degradedReason: undefined }),
    openRepository: async () => createRepository(new MemoryPersistence(), { degraded: false }),
  })

  // 白名单 + 一条边都没有 → 所有工具都被拦，最适合观察豁免。
  const service = fake.record.service!
  const handle = await service.registerGroup({ id: 'demo' })
  await handle.addConfig({ name: 'nothing' })
  await service.setActive({ group: 'demo', config: 'nothing' })

  const normal = { name: 'config_edit', agent: { session: { id: 'normal' } } }
  assert.equal((await fake.record.hook!(normal, async () => ({ kind: 'allow' })))?.kind, 'deny')
  assert.equal(fake.record.guard!(normal) === undefined, false, '非编辑会话的兜底闸也要拦')

  // 标记按 agent 身份计数：先拿一个稳定的 agent 对象，mark/unmark 都给它。
  const agent = { session: { id: 'edit-1' } }
  markEditingAgent(agent)
  try {
    const editing = { name: 'config_edit', agent }
    assert.deepEqual(await fake.record.hook!(editing, async () => ({ kind: 'allow' })), { kind: 'allow' })
    assert.equal(fake.record.guard!({ name: 'config_view', agent }), undefined)
  } finally {
    unmarkEditingAgent(agent)
  }
})

// ── 5. HTTP 路由与工具目录 ───────────────────────────────────────────────

test('装配装一次 HTTP 路由，并把 degraded 与 listTools 交给 http 半端', async () => {
  const fake = fakeHost({ tools: [{ name: 'bash', description: '跑命令' }] })
  await assemble(asHost(fake.host), DEFAULT_CONFIG, {
    openSubagentStore: async () => ({ store: new MemorySubagentStore(undefined, false), degraded: false, degradedReason: undefined }),
    openRepository: async () =>
      createRepository(new MemoryPersistence(), { degraded: true, degradedReason: '磁盘满' }),
  })

  // http 半端自己等 connection；装配只负责把回调挂上去。
  assert.ok(
    fake.deps().some((deps) => deps.includes('connection')),
    'http 半端应当已经注册了 connection 的注入回调',
  )

  await fake.activate()

  assert.equal(fake.routes.length, 1, 'exact 路由只能注册一次')
  assert.equal(fake.routes[0]?.path, '/api/tool-admission')
  assert.deepEqual(fake.routes[0]?.methods, ['POST'])
})

test('listTools 钩子：有 agent 时按该 agent 的 scope 取，MCP 前缀推出来源，名字排序', () => {
  const agent = { session: { id: 's1' } }
  const fake = fakeHost({
    agents: { get: (id) => (id === 's1' ? agent : undefined) },
    tools: [
      { name: 'write', description: '写文件' },
      { name: 'bash', description: '跑命令' },
      { name: 'mcp__github-bot__create_issue', description: '开 issue' },
      { name: 'mcp__microsoft_learn__search' },
      // 前缀不合 / 中间段为空：都当没有来源，不报错。
      { name: 'mcp__bad' },
      { name: 'mcp____x' },
    ],
  })

  assert.deepEqual(listToolsOf(asHost(fake.host))('s1'), [
    { name: 'bash', description: '跑命令' },
    // 逐字节比较：'mcp____x' 的第五个字符是 '_'，排在 'mcp__bad' 的 'b' 之前。
    { name: 'mcp____x' },
    { name: 'mcp__bad' },
    { name: 'mcp__github-bot__create_issue', description: '开 issue', mcpServer: 'github-bot' },
    { name: 'mcp__microsoft_learn__search', mcpServer: 'microsoft_learn' },
    { name: 'write', description: '写文件' },
  ])

  // 必须把 agent 对象本身当 scope 传下去（`ScopeKey = object`），而不是省略 scope 走全局视图。
  assert.equal(fake.definitionsScopes.length, 1)
  assert.equal(fake.definitionsScopes[0], agent)
})

test('listTools 钩子：没有 session、没有 agents 服务、没有 agent、取数抛错都返回 []', () => {
  const agent = { session: { id: 's1' } }
  const withAgents = fakeHost({ agents: { get: (id) => (id === 's1' ? agent : undefined) } })
  assert.deepEqual(listToolsOf(asHost(withAgents.host))(), [], '没有 session 不取数')
  assert.deepEqual(listToolsOf(asHost(withAgents.host))(''), [], '空 session 不取数')
  assert.deepEqual(listToolsOf(asHost(withAgents.host))('other'), [], '没有对应 agent 就是空')
  assert.deepEqual(withAgents.definitionsScopes, [], '以上三种都不该去碰工具表')

  // 宿主没有 agents 服务（例如只装了 tools）：不抛、空数组。
  const noAgents = fakeHost({ tools: [{ name: 'bash' }] })
  assert.deepEqual(listToolsOf(asHost(noAgents.host))('s1'), [])

  // definitions 抛错：钩子自己兜住。
  const broken = fakeHost({ agents: { get: () => agent }, toolsThrow: true })
  assert.deepEqual(listToolsOf(asHost(broken.host))('s1'), [])
})

test('snapshot：有 agent 给 toolsScope=session；没 agent 时 tools=[] 且 toolsUnavailable', async () => {
  const agent = { session: { id: 's1' } }
  const fake = fakeHost({
    agents: { get: (id) => (id === 's1' ? agent : undefined) },
    tools: [{ name: 'bash', description: '跑命令' }],
  })
  const listTools = listToolsOf(asHost(fake.host))

  const registry = await Registry.open(
    createRepository(new MemoryPersistence(), { degraded: false }),
  )
  const api = createToolAdmissionApi({ registry, getRevision: () => 1, listTools })

  const withAgent = (await (await api(post({ op: 'snapshot', session: 's1' }))).json()) as {
    data: { tools: readonly { name: string }[]; toolsUnavailable: boolean; toolsScope: string }
  }
  assert.equal(withAgent.data.toolsScope, 'session')
  assert.equal(withAgent.data.toolsUnavailable, false)
  assert.deepEqual(withAgent.data.tools, [{ name: 'bash', description: '跑命令' }])

  const noSession = (await (await api(post({ op: 'snapshot' }))).json()) as typeof withAgent
  assert.deepEqual(noSession.data.tools, [])
  assert.equal(noSession.data.toolsUnavailable, true)
  assert.equal(noSession.data.toolsScope, 'none', '不做全局兜底')

  // 有 session 但没有 agent（例如会话还没开）：同样是"不可用"，不是"零工具"。
  const noAgent = (await (await api(post({ op: 'snapshot', session: 'other' }))).json()) as typeof withAgent
  assert.deepEqual(noAgent.data.tools, [])
  assert.equal(noAgent.data.toolsUnavailable, true)
  assert.equal(noAgent.data.toolsScope, 'none')
})

test('mcpServerOf 只认 mcp__<server>__<tool> 的前缀', () => {
  assert.equal(mcpServerOf('mcp__github-bot__create_issue'), 'github-bot')
  assert.equal(mcpServerOf('mcp__a__b'), 'a')
  assert.equal(mcpServerOf('mcp__a__b__c'), 'a', '只取第一段：后面还有 __ 也不管')
  assert.equal(mcpServerOf('bash'), undefined)
  assert.equal(mcpServerOf('mcp__'), undefined)
  assert.equal(mcpServerOf('mcp____x'), undefined)
  assert.equal(mcpServerOf('xmcp__a__b'), undefined)
})

// ── 6. Config ────────────────────────────────────────────────────────────

test('Config 兜底话术与切换器默认取引擎口径，显式给则覆盖', () => {
  assert.deepEqual(Config.parse({}), DEFAULT_CONFIG)
  assert.deepEqual(Config.parse({ fallbackMessage: '自定义' }), {
    fallbackMessage: '自定义',
    showSwitcher: true,
  })
  assert.deepEqual(Config.parse({ showSwitcher: false }), {
    fallbackMessage: DEFAULT_FALLBACK_MESSAGE,
    showSwitcher: false,
  })
})

/**
 * 主入口真正的校验入口不是 `parse`，是 cordis `fiber.resolveConfig` 里的
 * `Config['~standard'].validate(config)`（cordis `src/fiber.ts:50-55`）。
 * patch 行没有 `config` 键时传进来的就是 `undefined`，所以这一层必须自己兜住。
 */
function standardValidate(input: unknown) {
  return Config['~standard'].validate(input)
}

test('Config 的 Standard Schema 入口：undefined 也返回默认值，不是校验失败', () => {
  // 行上没有 config 键：cordis 传 undefined 进来，没有外层 .default 就是 invalid_type。
  const missing = standardValidate(undefined)
  assert.ok(!('issues' in missing), `undefined 不该产生 issues：${JSON.stringify(missing)}`)
  assert.deepEqual(missing, { value: DEFAULT_CONFIG })
})

test('Config 的 Standard Schema 入口：空对象、显式覆盖都过校验且没有 issues', () => {
  const empty = standardValidate({})
  assert.ok(!('issues' in empty), `{} 不该产生 issues：${JSON.stringify(empty)}`)
  assert.deepEqual(empty, { value: DEFAULT_CONFIG })

  const custom = standardValidate({ fallbackMessage: '自定义' })
  assert.ok(!('issues' in custom), `显式值不该产生 issues：${JSON.stringify(custom)}`)
  assert.deepEqual(custom, {
    value: { fallbackMessage: '自定义', showSwitcher: true },
  })
})

test('Config 的 Standard Schema 入口：显式 showSwitcher=false 生效，另一项仍取默认', () => {
  const off = standardValidate({ showSwitcher: false })
  assert.ok(!('issues' in off), `显式 showSwitcher 不该产生 issues：${JSON.stringify(off)}`)
  assert.deepEqual(off, {
    value: { fallbackMessage: DEFAULT_FALLBACK_MESSAGE, showSwitcher: false },
  })
})

// ── 7. 快照里的 UI 策略 ──────────────────────────────────────────────────

test('快照 ui：选项缺省时 showSwitcher 为 true（既有部署行为不变）', async () => {
  const registry = await Registry.open(createRepository(new MemoryPersistence(), { degraded: false }))
  const api = createToolAdmissionApi({ registry, getRevision: () => 1 })

  const snapshot = (await (await api(post({ op: 'snapshot' }))).json()) as {
    data: { ui: { showSwitcher: boolean } }
  }
  assert.deepEqual(snapshot.data.ui, { showSwitcher: true })
})

test('快照 ui：显式 false 时 snapshot 与 op:"tools" 的回包都带 false', async () => {
  const registry = await Registry.open(createRepository(new MemoryPersistence(), { degraded: false }))
  const api = createToolAdmissionApi({
    registry,
    getRevision: () => 1,
    ui: { showSwitcher: false },
  })

  const snapshot = (await (await api(post({ op: 'snapshot' }))).json()) as {
    data: { ui: { showSwitcher: boolean } }
  }
  assert.deepEqual(snapshot.data.ui, { showSwitcher: false })

  const tools = (await (await api(post({ op: 'tools' }))).json()) as {
    data: { tools: readonly unknown[]; toolsUnavailable: boolean; ui: { showSwitcher: boolean } }
  }
  assert.deepEqual(tools.data.ui, { showSwitcher: false }, 'op:"tools" 也带 ui')
  assert.deepEqual(tools.data.tools, [])
  assert.equal(tools.data.toolsUnavailable, true)
})

test('op:"ui"：缺省回 { showSwitcher: true }，回包只有 ui 一个字段', async () => {
  const registry = await Registry.open(createRepository(new MemoryPersistence(), { degraded: false }))
  const api = createToolAdmissionApi({ registry, getRevision: () => 1 })

  const body = (await (await api(post({ op: 'ui' }))).json()) as {
    ok: true
    data: Record<string, unknown>
  }
  assert.deepEqual(body, { ok: true, data: { ui: { showSwitcher: true } } })
})

test('op:"ui"：显式 false 原样返回，且不读注册表/不列工具目录', async () => {
  const registry = await Registry.open(createRepository(new MemoryPersistence(), { degraded: false }))
  let listed = 0
  const api = createToolAdmissionApi({
    registry,
    getRevision: () => 1,
    ui: { showSwitcher: false },
    listTools: () => {
      listed += 1
      throw new Error('读界面开关不该列工具')
    },
  })

  const body = (await (await api(post({ op: 'ui' }))).json()) as {
    data: { ui: { showSwitcher: boolean } }
  }
  assert.deepEqual(body.data, { ui: { showSwitcher: false } })
  assert.equal(listed, 0, 'op:"ui" 不该触发工具目录')
})

test('op:"ui"：多余字段按 strictObject 拒绝（session 对它是无意义的）', async () => {
  const registry = await Registry.open(createRepository(new MemoryPersistence(), { degraded: false }))
  const api = createToolAdmissionApi({ registry, getRevision: () => 1 })

  const response = await api(post({ op: 'ui', session: 's1' }))
  assert.equal(response.status, 400)
  const body = (await response.json()) as { ok: false; error: { code: string; field?: string } }
  assert.equal(body.error.code, 'invalid-request')
  assert.equal(body.error.field, 'session')
})

test('apply 把行配置里的 showSwitcher 透到 HTTP 选项', async () => {
  const fake = fakeHost({ tools: [{ name: 'bash' }] })
  await apply(asHost(fake.host), { ...DEFAULT_CONFIG, showSwitcher: false }, {
    openSubagentStore: async () => ({ store: new MemorySubagentStore(undefined, false), degraded: false, degradedReason: undefined }),
    openRepository: async () => createRepository(new MemoryPersistence(), { degraded: false }),
  })
  await fake.activate()

  // 路由已注册；从快照回包里看它有没有真的传下去。
  const route = fake.routes[0]
  assert.ok(route !== undefined)
  const body = (await (await route.fetch(post({ op: 'snapshot' }))).json()) as {
    data: { ui: { showSwitcher: boolean } }
  }
  assert.deepEqual(body.data.ui, { showSwitcher: false })
})
