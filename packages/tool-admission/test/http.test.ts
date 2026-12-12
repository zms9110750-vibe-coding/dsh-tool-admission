import { test } from 'node:test'
import assert from 'node:assert/strict'
import type { Context } from '@deepseek-ai/cordis'
import { createRepository, MemoryPersistence } from '../src/host/storage/repository.js'
import { Registry, WouldBreakError } from '../src/host/registry.js'
import type { ConfigView } from '../src/host/registry.js'
import { RegistryError } from '../src/host/registry/errors.js'
import { createToolAdmissionApi, mapRegistryError, MAX_BODY_BYTES } from '../src/host/api.js'
import type { ApiError, Snapshot, ToolAdmissionApiOptions, ToolInfo } from '../src/host/api.js'
import { installToolAdmissionHttp, TOOL_ADMISSION_API_PATH } from '../src/host/http.js'

const ENDPOINT = 'http://127.0.0.1/api/tool-admission'

async function newRegistry(): Promise<Registry> {
  const repository = createRepository(new MemoryPersistence(), { degraded: false })
  return await Registry.open(repository)
}

type ApiOverrides = Partial<Omit<ToolAdmissionApiOptions, 'registry' | 'getRevision'>> & {
  revision?: number
}

function apiOf(registry: Registry, overrides: ApiOverrides = {}): (request: Request) => Promise<Response> {
  const { revision = 0, ...rest } = overrides
  return createToolAdmissionApi({ registry, getRevision: () => revision, ...rest })
}

function post(body: unknown): Request {
  return new Request(ENDPOINT, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  })
}

async function snapshotOf(response: Response): Promise<Snapshot> {
  const body = (await response.json()) as { ok: true; data: Snapshot }
  return body.data
}

async function errorOf(response: Response): Promise<ApiError> {
  const body = (await response.json()) as { ok: false; error: ApiError }
  return body.error
}

async function writeSnapshot(response: Response): Promise<Snapshot> {
  const body = (await response.json()) as { ok: true; data: { snapshot: Snapshot } }
  return body.data.snapshot
}

function configIn(snapshot: Snapshot, key: string): ConfigView {
  const config = snapshot.configs.find((item) => item.key === key)
  assert.ok(config, `快照里没有 ${key}`)
  return config
}

test('snapshot：空库给用户组、空集合、默认 degraded 与不可用工具目录', async () => {
  const registry = await newRegistry()
  const response = await apiOf(registry)(post({ op: 'snapshot' }))

  assert.equal(response.status, 200)
  assert.match(response.headers.get('content-type') ?? '', /application\/json/)
  assert.equal(response.headers.get('cache-control'), 'no-store')

  const snapshot = await snapshotOf(response)
  assert.equal(snapshot.revision, 0)
  assert.deepEqual(snapshot.degraded, { active: false })
  assert.deepEqual(snapshot.configs, [])
  assert.deepEqual(snapshot.candidates, [])
  assert.deepEqual(snapshot.active, [])
  assert.deepEqual(snapshot.tools, [])
  assert.equal(snapshot.toolsUnavailable, true)
  assert.equal(snapshot.toolsScope, 'none')
  assert.ok(snapshot.groups.some((group) => group.id === 'user'))
})

test('snapshot：整体豁免的会话 exempt=true 且 active 为空；无豁免/false', async () => {
  const registry = await newRegistry()
  await registry.userGroup().addConfig({ name: 'nothing' })
  await registry.setActive({ group: 'user', config: 'nothing' })
  await registry.replaceSessionBinding('child', { exempt: true })

  const exempt = await snapshotOf(await apiOf(registry)(post({ op: 'snapshot', session: 'child' })))
  assert.equal(exempt.exempt, true)
  assert.deepEqual(exempt.active, [], '豁免会话不套任何配置，面板不该显示成"未启用"')

  const lead = await snapshotOf(await apiOf(registry)(post({ op: 'snapshot', session: 'lead' })))
  assert.equal(lead.exempt, false)
  assert.equal(lead.active.length, 1, 'lead 仍受组默认约束')

  const tools = (await (await apiOf(registry)(post({ op: 'tools', session: 'child' }))).json()) as {
    ok: true
    data: { exempt: boolean }
  }
  assert.equal(tools.data.exempt, true, 'tools op 也带 exempt')
})

test('snapshot：配置生效视图、激活快照与候选', async () => {
  const registry = await newRegistry()
  const handle = await registry.registerGroup({ id: 'board' })
  await handle.addConfig({
    name: '只读',
    mode: 'blacklist',
    edges: { shell: 'exclude' },
    refs: ['user/我的'],
    message: '不许 shell',
  })
  await registry.setActive({ group: 'board', config: '只读' })
  await registry.userGroup().addConfig({ name: '我的', listed: true })

  const snapshot = await snapshotOf(await apiOf(registry)(post({ op: 'snapshot' })))
  const config = snapshot.configs.find((item) => item.key === 'board/只读')
  assert.ok(config)
  assert.equal(config.mode, 'blacklist')
  assert.deepEqual(config.edges, [{ tool: 'shell', state: 'exclude' }])
  assert.deepEqual(config.refs, ['user/我的'])
  assert.equal(config.prompt, '不许 shell')
  assert.equal(config.source, 'registrant')
  assert.deepEqual(config.dirty, {
    present: false,
    applied: false,
    refs: [],
    edges: [],
    mode: false,
    prompt: false,
  })

  assert.deepEqual(snapshot.active, [{
    group: 'board',
    working: true,
    config: {
      key: 'board/只读',
      mode: 'blacklist',
      edges: [{ tool: 'shell', state: 'exclude' }],
      refs: ['user/我的'],
    },
  }])
  assert.ok(snapshot.candidates.some((item) => item.group === 'user' && item.name === '我的'))
})

test('snapshot：session 覆盖优先于组默认', async () => {
  const registry = await newRegistry()
  const handle = await registry.registerGroup({ id: 'board' })
  await handle.addConfig({ name: '宽松' })
  await handle.addConfig({ name: '严格', mode: 'blacklist' })
  await registry.setActive({ group: 'board', config: '宽松' })
  await registry.setActive({ group: 'board', config: '严格', session: 's1' })

  const base = await snapshotOf(await apiOf(registry)(post({ op: 'snapshot' })))
  assert.equal(base.active[0]?.config.key, 'board/宽松')

  const withSession = await snapshotOf(await apiOf(registry)(post({ op: 'snapshot', session: 's1' })))
  assert.equal(withSession.session, 's1')
  assert.equal(withSession.active[0]?.config.key, 'board/严格')
})

test('snapshot：degraded 与 revision 原样透出', async () => {
  const registry = await newRegistry()
  const api = apiOf(registry, { revision: 9, degraded: { active: true, code: 'storage-open-failed', detail: '内存存储' } })
  const snapshot = await snapshotOf(await api(post({ op: 'snapshot' })))

  assert.equal(snapshot.revision, 9)
  assert.deepEqual(snapshot.degraded, { active: true, code: 'storage-open-failed', detail: '内存存储' })
})

test('tools：有 session 时钩子给出会话视角，snapshot 与 tools op 一致', async () => {
  const registry = await newRegistry()
  const tools: readonly ToolInfo[] = [
    { name: 'shell', description: '运行命令' },
    { name: 'mcp__github-bot__search', mcpServer: 'github-bot' },
  ]
  const seen: Array<string | undefined> = []
  const api = apiOf(registry, {
    listTools: (session) => {
      seen.push(session)
      return tools
    },
  })

  const snapshot = await snapshotOf(await api(post({ op: 'snapshot', session: 's1' })))
  assert.deepEqual(snapshot.tools, tools)
  assert.equal(snapshot.toolsUnavailable, false)
  assert.equal(snapshot.toolsScope, 'session')

  const body = (await (await api(post({ op: 'tools', session: 's1' }))).json()) as {
    ok: true
    data: { tools: readonly ToolInfo[]; toolsUnavailable: boolean; toolsScope: 'session' | 'none' }
  }
  assert.deepEqual(body.data.tools, tools)
  assert.equal(body.data.toolsUnavailable, false)
  assert.equal(body.data.toolsScope, 'session')
  assert.deepEqual(seen, ['s1', 's1'])
})

test('tools：没有 session 或钩子缺失/抛错一律不可用且 scope=none', async () => {
  const registry = await newRegistry()
  const tools: readonly ToolInfo[] = [{ name: 'shell' }]

  // 没有 session：即使有钩子也不做全局兜底。
  const noSession = await snapshotOf(await apiOf(registry, { listTools: () => tools })(post({ op: 'snapshot' })))
  assert.deepEqual(noSession.tools, [])
  assert.equal(noSession.toolsUnavailable, true)
  assert.equal(noSession.toolsScope, 'none')

  // 有 session 但钩子缺失。
  const missing = await snapshotOf(await apiOf(registry)(post({ op: 'snapshot', session: 's1' })))
  assert.deepEqual(missing.tools, [])
  assert.equal(missing.toolsUnavailable, true)
  assert.equal(missing.toolsScope, 'none')

  // 有 session 但钩子抛错：只标记不可用，不影响快照其余字段。
  const errors: unknown[] = []
  const throwing = apiOf(registry, {
    listTools: () => {
      throw new Error('目录炸了')
    },
    onError: (error) => {
      errors.push(error)
    },
  })
  const snapshot = await snapshotOf(await throwing(post({ op: 'snapshot', session: 's1' })))
  assert.deepEqual(snapshot.tools, [])
  assert.equal(snapshot.toolsUnavailable, true)
  assert.equal(snapshot.toolsScope, 'none')
  assert.equal(errors.length, 1)
  assert.ok(snapshot.groups.some((group) => group.id === 'user'))
})

test('snapshot：brokenOf 只对有引用的配置求值', async () => {
  const registry = await newRegistry()
  const handle = await registry.registerGroup({ id: 'board' })
  await handle.addConfig({ name: '有引用', refs: ['user/未知'] })
  await handle.addConfig({ name: '无引用' })

  const queries: string[] = []
  const api = apiOf(registry, {
    brokenOf: (root) => {
      queries.push(root)
      return { reason: 'cycle', cycle: [root, root] }
    },
  })
  const snapshot = await snapshotOf(await api(post({ op: 'snapshot' })))

  assert.deepEqual(queries, ['board/有引用'])
  assert.deepEqual(snapshot.broken, { 'board/有引用': { reason: 'cycle', cycle: ['board/有引用', 'board/有引用'] } })
})

test('ping：revision 相同即未变，不同即已变', async () => {
  const registry = await newRegistry()
  const api = apiOf(registry, { revision: 9 })

  assert.deepEqual(await (await api(post({ op: 'ping', revision: 9 }))).json(), {
    ok: true,
    data: { revision: 9, changed: false },
  })
  assert.deepEqual(await (await api(post({ op: 'ping', revision: 8 }))).json(), {
    ok: true,
    data: { revision: 9, changed: true },
  })
})

test('协议错误：未知 op、缺 op、坏 JSON、非对象、多余字段、类型错', async () => {
  const registry = await newRegistry()
  const api = apiOf(registry)

  const unknown = await api(post({ op: 'deleteEverything' }))
  assert.equal(unknown.status, 400)
  assert.equal((await errorOf(unknown)).code, 'unknown-op')

  const missing = await api(post({}))
  assert.equal(missing.status, 400)
  assert.deepEqual(await errorOf(missing), {
    code: 'invalid-request',
    message: '缺少操作名',
    field: 'op',
  })

  const malformed = await api(new Request(ENDPOINT, { method: 'POST', body: '{' }))
  assert.equal(malformed.status, 400)
  assert.equal((await errorOf(malformed)).code, 'invalid-request')

  const array = await api(post([]))
  assert.equal(array.status, 400)
  assert.equal((await errorOf(array)).code, 'invalid-request')

  const extra = await api(post({ op: 'ping', revision: 1, extra: 1 }))
  assert.equal(extra.status, 400)
  assert.equal((await errorOf(extra)).field, 'extra')

  const wrongType = await api(post({ op: 'snapshot', session: 3 }))
  assert.equal(wrongType.status, 400)
  assert.equal((await errorOf(wrongType)).field, 'session')
})

test('协议错误：非 POST 与超体限', async () => {
  const registry = await newRegistry()
  const api = apiOf(registry)

  const wrongMethod = await api(new Request(ENDPOINT, { method: 'GET' }))
  assert.equal(wrongMethod.status, 405)
  assert.equal(wrongMethod.headers.get('allow'), 'POST')
  assert.equal((await errorOf(wrongMethod)).code, 'method-not-allowed')

  const big = 'x'.repeat(MAX_BODY_BYTES + 1)
  const tooLarge = await api(new Request(ENDPOINT, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: big,
  }))
  assert.equal(tooLarge.status, 413)
  assert.equal((await errorOf(tooLarge)).code, 'payload-too-large')
})

test('错误映射：只认 kind，storage 不泄露原文，未知一律 500', () => {
  const wouldBreak = new WouldBreakError('cycle', 'board/只读', { cycle: ['board/只读', 'board/只读'] })
  const broken = mapRegistryError(wouldBreak)
  assert.equal(broken.status, 409)
  assert.equal(broken.error.code, 'would-break')
  assert.deepEqual(broken.error.conflict, { cycle: ['board/只读', 'board/只读'] })
  assert.match(broken.error.message, /board\/只读/)

  assert.deepEqual(mapRegistryError({ kind: 'not-found', message: '配置不存在：board/无' }), {
    status: 404,
    error: { code: 'not-found', message: '配置不存在：board/无' },
  })

  const structured = new RegistryError('invalid', '配置名非法：空', {
    field: 'name',
    group: 'board',
    name: '空',
  })
  assert.deepEqual(mapRegistryError(structured), {
    status: 400,
    error: { code: 'invalid', message: '配置名非法：空', field: 'name', group: 'board', name: '空' },
  })
  assert.deepEqual(mapRegistryError({ kind: 'locked', message: '组被锁住' }, { group: 'board' }), {
    status: 409,
    error: { code: 'locked', message: '组被锁住', group: 'board' },
  })
  assert.deepEqual(mapRegistryError({ kind: 'invalid', message: '模式非法' }), {
    status: 400,
    error: { code: 'invalid', message: '模式非法' },
  })
  assert.deepEqual(mapRegistryError({ kind: 'storage', message: 'sqlite: /secret/path' }), {
    status: 500,
    error: { code: 'storage', message: '写入失败，未生效' },
  })
  assert.deepEqual(mapRegistryError(new Error('boom')), {
    status: 500,
    error: { code: 'internal', message: '内部错误' },
  })
  assert.deepEqual(mapRegistryError({ kind: 'something-new' }), {
    status: 500,
    error: { code: 'internal', message: '内部错误' },
  })
})

test('handler 永不抛：注册表失败折成 500 且不泄露细节', async () => {
  const errors: unknown[] = []
  const brokenRegistry = {
    listConfigs() {
      throw new Error('sqlite: /secret/path')
    },
  } as unknown as Registry
  const api = apiOf(brokenRegistry, {
    onError: (error) => {
      errors.push(error)
    },
  })

  const response = await api(post({ op: 'snapshot' }))
  assert.equal(response.status, 500)
  const error = await errorOf(response)
  assert.deepEqual(error, { code: 'internal', message: '内部错误' })
  assert.equal(errors.length, 1)
  assert.ok(!JSON.stringify(error).includes('secret'))
})

test('写：addConfig 建用户配置，返回 created/key，快照与候选同步', async () => {
  const registry = await newRegistry()
  const api = apiOf(registry)

  const response = await api(post({
    op: 'addConfig',
    group: 'user',
    name: '只读',
    listed: true,
    mode: 'blacklist',
    edges: { shell: 'exclude' },
    prompt: '不许 shell',
  }))
  assert.equal(response.status, 200)
  const body = (await response.json()) as {
    ok: true
    data: { snapshot: Snapshot; created: boolean; key: string }
  }
  assert.equal(body.data.created, true)
  assert.equal(body.data.key, 'user/只读')

  const config = configIn(body.data.snapshot, 'user/只读')
  assert.equal(config.mode, 'blacklist')
  assert.deepEqual(config.edges, [{ tool: 'shell', state: 'exclude' }])
  assert.equal(config.prompt, '不许 shell')
  assert.equal(config.source, 'user')
  assert.deepEqual(config.dirty, {
    present: false,
    applied: false,
    refs: [],
    edges: [],
    mode: false,
    prompt: false,
  })
  assert.ok(body.data.snapshot.candidates.some((item) => item.name === '只读'))

  const again = (await (await api(post({ op: 'addConfig', group: 'user', name: '只读' }))).json()) as {
    data: { created: boolean; key: string }
  }
  assert.equal(again.data.created, false)
  assert.equal(again.data.key, 'user/只读')
})

test('写：addConfig 拒绝在外部组新建配置', async () => {
  const registry = await newRegistry()
  await registry.registerGroup({ id: 'board' })
  const response = await apiOf(registry)(post({ op: 'addConfig', group: 'board', name: '新' }))

  assert.equal(response.status, 400)
  const error = await errorOf(response)
  assert.equal(error.code, 'invalid')
  assert.equal(error.field, 'group')
  assert.equal(error.group, 'board')
})

test('写：setListed / renameConfig / removeConfig 回同一条快照', async () => {
  const registry = await newRegistry()
  await registry.userGroup().addConfig({ name: '我的', listed: false })
  const api = apiOf(registry)

  const listed = await writeSnapshot(await api(post({ op: 'setListed', group: 'user', name: '我的', listed: true })))
  assert.ok(listed.candidates.some((item) => item.name === '我的'))

  const renamed = await writeSnapshot(await api(post({
    op: 'renameConfig',
    group: 'user',
    name: '我的',
    newName: '新的',
  })))
  assert.ok(renamed.configs.some((item) => item.key === 'user/新的'))
  assert.ok(!renamed.configs.some((item) => item.key === 'user/我的'))
  assert.ok(renamed.candidates.some((item) => item.name === '新的'))

  const removed = await writeSnapshot(await api(post({ op: 'removeConfig', group: 'user', name: '新的' })))
  assert.ok(!removed.configs.some((item) => item.key === 'user/新的'))
})

test('写：clearRefOverride 删一条引用覆盖，锁住也能删', async () => {
  const registry = await newRegistry()
  const board = await registry.registerGroup({ id: 'board' })
  await board.addConfig({ name: '只读' })
  const api = apiOf(registry)

  const toggled = await writeSnapshot(await api(post({
    op: 'setRef',
    group: 'board',
    name: '只读',
    ref: 'user/目标',
    included: true,
  })))
  assert.deepEqual(configIn(toggled, 'board/只读').refs, ['user/目标'])
  assert.deepEqual(configIn(toggled, 'board/只读').dirty.refs, ['user/目标'])

  await registry.lock({ group: 'board', editable: false })
  const cleared = await api(post({
    op: 'clearRefOverride',
    group: 'board',
    name: '只读',
    ref: 'user/目标',
  }))
  assert.equal(cleared.status, 200)
  const snapshot = await writeSnapshot(cleared)
  assert.deepEqual(configIn(snapshot, 'board/只读').refs, [])
  assert.deepEqual(configIn(snapshot, 'board/只读').dirty.refs, [])
})

test('写：clearEdgeOverride 删一条工具边覆盖', async () => {
  const registry = await newRegistry()
  const board = await registry.registerGroup({ id: 'board' })
  await board.addConfig({ name: '严格', edges: { shell: 'exclude' } })
  const api = apiOf(registry)

  const toggled = await writeSnapshot(await api(post({
    op: 'setEdge',
    group: 'board',
    name: '严格',
    tool: 'shell',
    state: 'include',
  })))
  assert.deepEqual(configIn(toggled, 'board/严格').edges, [{ tool: 'shell', state: 'include' }])
  assert.deepEqual(configIn(toggled, 'board/严格').dirty.edges, ['shell'])

  const cleared = await writeSnapshot(await api(post({
    op: 'clearEdgeOverride',
    group: 'board',
    name: '严格',
    tool: 'shell',
  })))
  assert.deepEqual(configIn(cleared, 'board/严格').edges, [{ tool: 'shell', state: 'exclude' }])
  assert.deepEqual(configIn(cleared, 'board/严格').dirty.edges, [])
})

test('写：锁住的组改内容 → 409 locked', async () => {
  const registry = await newRegistry()
  const board = await registry.registerGroup({ id: 'board' })
  await board.addConfig({ name: '只读' })
  await registry.lock({ group: 'board', editable: false })

  const response = await apiOf(registry)(post({
    op: 'setEdge',
    group: 'board',
    name: '只读',
    tool: 'shell',
    state: 'exclude',
  }))
  assert.equal(response.status, 409)
  const error = await errorOf(response)
  assert.equal(error.code, 'locked')
  assert.equal(error.group, 'board')
})

test('写：来源锁住的配置改内容 → 409 locked', async () => {
  const registry = await newRegistry()
  const board = await registry.registerGroup({ id: 'board' })
  await board.addConfig({ name: '只读', locked: true })

  const response = await apiOf(registry)(post({
    op: 'setEdge',
    group: 'board',
    name: '只读',
    tool: 'shell',
    state: 'exclude',
  }))
  assert.equal(response.status, 409)
  const error = await errorOf(response)
  assert.equal(error.code, 'locked')
  assert.equal(error.group, 'board')
})

test('写：引用成环 → 409 would-break，带冲突链路', async () => {
  const registry = await newRegistry()
  await registry.userGroup().addConfig({ name: 'A' })
  await registry.userGroup().addConfig({ name: 'B' })
  const api = apiOf(registry)

  await api(post({ op: 'setRef', group: 'user', name: 'A', ref: 'user/B', included: true }))
  const response = await api(post({ op: 'setRef', group: 'user', name: 'B', ref: 'user/A', included: true }))

  assert.equal(response.status, 409)
  const error = await errorOf(response)
  assert.equal(error.code, 'would-break')
  assert.ok(error.conflict?.cycle?.includes('user/A'))
  assert.ok(error.conflict?.cycle?.includes('user/B'))
})

test('写：setWorking / setMode / setPrompt / setActive / resetConfig 回快照', async () => {
  const registry = await newRegistry()
  const board = await registry.registerGroup({ id: 'board' })
  await board.addConfig({ name: '只读', mode: 'whitelist' })
  const api = apiOf(registry)

  const working = await writeSnapshot(await api(post({ op: 'setWorking', group: 'board', working: false })))
  assert.equal(working.groups.find((group) => group.id === 'board')?.working, false)

  const mode = await writeSnapshot(await api(post({
    op: 'setMode',
    group: 'board',
    name: '只读',
    mode: 'blacklist',
  })))
  assert.equal(configIn(mode, 'board/只读').mode, 'blacklist')

  const prompt = await writeSnapshot(await api(post({
    op: 'setPrompt',
    group: 'board',
    name: '只读',
    prompt: '不许',
  })))
  assert.equal(configIn(prompt, 'board/只读').prompt, '不许')

  const active = await writeSnapshot(await api(post({
    op: 'setActive',
    group: 'board',
    name: '只读',
    session: 's1',
  })))
  assert.equal(active.session, 's1')
  assert.equal(active.active.find((item) => item.group === 'board')?.config.key, 'board/只读')

  const cleared = await writeSnapshot(await api(post({ op: 'setActive', group: 'board', name: null })))
  assert.equal(cleared.active.some((item) => item.group === 'board'), false)

  const reset = await writeSnapshot(await api(post({ op: 'resetConfig', group: 'board', name: '只读' })))
  assert.ok(configIn(reset, 'board/只读'))
})

test('写：配置不存在 → 404 not-found，带定位字段', async () => {
  const registry = await newRegistry()
  const response = await apiOf(registry)(post({ op: 'removeConfig', group: 'user', name: '不存在' }))

  assert.equal(response.status, 404)
  const error = await errorOf(response)
  assert.equal(error.code, 'not-found')
  assert.equal(error.group, 'user')
  assert.equal(error.name, '不存在')
})

test('install：注册精确路由、revision 随事件递增、disposer 生效', async () => {
  interface RouteShape {
    readonly path: string
    readonly methods: readonly string[]
    readonly requestBody: string
    readonly fetch: (request: Request) => Promise<Response>
  }

  const routes: RouteShape[] = []
  const disposers: Array<() => Promise<void>> = []
  const listeners = new Map<string, Array<(...args: unknown[]) => void>>()
  let disposed = false
  let effectLabel: string | undefined

  const scope = {
    connection: {
      fetch: {
        register(route: RouteShape): () => Promise<void> {
          routes.push(route)
          return async () => {
            disposed = true
          }
        },
      },
    },
    effect(execute: () => () => Promise<void>, label?: string): unknown {
      effectLabel = label
      const dispose = execute()
      disposers.push(dispose)
      return dispose
    },
  }

  const host = {
    on(name: string, callback: (...args: unknown[]) => void): () => boolean {
      const list = listeners.get(name) ?? []
      list.push(callback)
      listeners.set(name, list)
      return () => true
    },
    inject(_deps: readonly string[], callback: (target: unknown) => void): void {
      callback(scope)
    },
  }

  const configs: ConfigView[] = [{
    key: 'board/引用',
    group: 'board',
    name: '引用',
    display: '引用',
    mode: 'whitelist',
    locked: false,
    lockedBySource: false,
    edges: [],
    refs: ['board/目标'],
    prompt: '',
    dirty: { present: false, applied: false, refs: [], edges: [], mode: false, prompt: false },
    source: 'registrant',
  }]

  const registry = {
    listGroups: () => [],
    listConfigs: () => configs,
    candidates: () => [],
    activeConfigs: () => [],
    // 默认坏图来源：install 应从 registry.healthOf() 折出 broken，而不是自己重算。
    healthOf: (key: string) => ({
      broken: true,
      reason: 'cycle' as const,
      detail: { cycle: [key, key] },
    }),
  } as unknown as Registry

  installToolAdmissionHttp(host as unknown as Context, registry, {
    degraded: { active: true, code: 'repository-init-failed', detail: '测试' },
  })

  assert.equal(routes.length, 1)
  const route = routes[0]
  assert.equal(route?.path, TOOL_ADMISSION_API_PATH)
  assert.deepEqual(route?.methods, ['POST'])
  assert.equal(route?.requestBody, 'buffered')
  assert.match(effectLabel ?? '', /tool-admission/)

  const before = await (await route!.fetch(post({ op: 'ping', revision: 0 }))).json()
  assert.deepEqual(before, { ok: true, data: { revision: 0, changed: false } })

  for (const callback of listeners.get('tool-admission/changed') ?? []) callback()
  const after = await (await route!.fetch(post({ op: 'ping', revision: 0 }))).json()
  assert.deepEqual(after, { ok: true, data: { revision: 1, changed: true } })

  const snapshot = await (await route!.fetch(post({ op: 'snapshot' }))).json() as { data: Snapshot }
  assert.deepEqual(snapshot.data.degraded, { active: true, code: 'repository-init-failed', detail: '测试' })
  assert.deepEqual(snapshot.data.broken, {
    'board/引用': { reason: 'cycle', cycle: ['board/引用', 'board/引用'] },
  })

  await disposers[0]?.()
  assert.equal(disposed, true)
})
