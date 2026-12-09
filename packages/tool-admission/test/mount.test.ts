/**
 * SQLite 后端的运行时挂载。
 *
 * 为什么单独一个文件：这条链的失败模式全是"静默"的——后端没挂上，`storage-domain`
 * 就一直等 `storage.backend.sqlite`，我们的 `ctx.inject(['storageDomain'])` 不回调，
 * 结果是**服务不存在、工具全开放、一个字都不报**。所以覆盖分两层：
 *
 * 1. 假 ctx：mount 一次的调用形状、路径解析的三条分支、重复挂载守卫、失败不抛出；
 * 2. 真 cordis：先挂 domain（此时 `storageDomain` 为 undefined）→ 再挂本插件 →
 *    `storageDomain` 出现 → dispose 后消失。**只有这一层能守住"后挂载的 backend
 *    能把等待中的 domain 翻成 active"**，假 ctx 守不住。
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import { Storage } from '@deepseek-ai/dsh-storage'
import * as storageDomainModule from '@deepseek-ai/dsh-storage-domain'
import * as admission from '../src/index.js'
import {
  DATABASE_SEGMENTS,
  DEFAULT_CONFIG,
  defaultDatabasePath,
  mountStorageBackend,
  watchStorageDomain,
} from '../src/host/plugin.js'
import type { AssemblyHost, BackendMountState, StorageBackendPlugin } from '../src/host/plugin.js'

const tick = (ms = 20) => new Promise((resolve) => setTimeout(resolve, ms))

/** 轮询到条件成立；超时就把最后一次值带进断言消息。 */
async function waitFor<T>(read: () => T, label: string, timeoutMs = 5000): Promise<T> {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    const value = read()
    if (value !== undefined) return value
    if (Date.now() > deadline) assert.fail(`超时：${label}`)
    await tick(10)
  }
}

// ── 假 ctx ───────────────────────────────────────────────────────────────

interface FakeOptions {
  /** 哪些服务算"已到货"；不在这个集合里的 `inject` 回调不会被调用。 */
  readonly services?: readonly string[]
  /** `ctx.get('storage.backend.sqlite')` 的返回；非空即"已经有人挂了 sqlite"。传函数则每次求值。 */
  readonly backend?: unknown
  /** `ctx.get('dshHomePath')` 的返回；缺省表示宿主没有这个服务。 */
  readonly homePath?: (...segments: readonly string[]) => unknown
  /** 让 `ctx.plugin` 抛错，验证异常不会穿出注入回调。 */
  readonly pluginThrows?: boolean
}

/** 假后端插件：形状够 `ctx.plugin` 认识即可，mount 的调用参数才是断言对象。 */
const STUB_BACKEND: StorageBackendPlugin = { name: 'storage-sqlite', inject: ['storage'], apply() {} }

function fakeHost(options: FakeOptions = {}) {
  const warnings: string[] = []
  const mounted: Array<{ module: unknown; config?: unknown }> = []
  const deps: string[][] = []
  const cleanup: Array<() => void | Promise<void>> = []
  const pending: Array<Promise<unknown>> = []
  const services = new Set(options.services ?? ['storage'])

  const host = {
    effect(body: () => () => void) {
      const disposer = body()
      cleanup.push(disposer)
      return () => {}
    },
    inject(list: readonly string[], callback: (scope: unknown) => unknown) {
      deps.push([...list])
      if (!list.every((name) => services.has(name))) return undefined
      pending.push(Promise.resolve(callback(host)))
      return undefined
    },
    plugin(module: unknown, config?: unknown) {
      if (options.pluginThrows === true) throw new Error('ctx.plugin 拒收这个形状')
      mounted.push({ module, config })
      return undefined
    },
    logger: () => ({ warn: (message: string) => warnings.push(message) }),
    get(name: string) {
      if (name === 'storage.backend.sqlite') {
        return typeof options.backend === 'function' ? (options.backend as () => unknown)() : options.backend
      }
      if (name === 'dshHomePath') return options.homePath
      return undefined
    },
  }

  return {
    host: host as unknown as AssemblyHost,
    warnings,
    mounted,
    deps,
    /** 等所有已触发的注入回调跑完（含动态 import 那种异步体）。 */
    async settle(): Promise<void> {
      while (pending.length > 0) await Promise.all(pending.splice(0))
    },
    /** 模拟卸载：按逆序跑清理器（看门狗的定时器就是在这里被清掉的）。 */
    async unload(): Promise<void> {
      for (const disposer of cleanup.reverse()) await disposer()
    },
  }
}

// ── 1. 挂载形状 ──────────────────────────────────────────────────────────

test('有 storage：挂一次，路径按 databasePath 直传，模块是加载器给的那份', async () => {
  const fake = fakeHost()
  mountStorageBackend(
    fake.host,
    { ...DEFAULT_CONFIG, databasePath: join('D:', 'x', 'a.db') },
    { loadBackend: async () => STUB_BACKEND },
  )
  await fake.settle()

  assert.deepEqual(fake.deps, [['storage']], '只在 storage 上挂后端')
  assert.equal(fake.mounted.length, 1, '只挂一次')
  assert.equal(fake.mounted[0]?.module, STUB_BACKEND, '传的是加载器返回的模块本体')
  assert.deepEqual(fake.mounted[0]?.config, { path: join('D:', 'x', 'a.db') }, '只有 path，不多塞东西')
  assert.deepEqual(fake.warnings, [], '成功路径不告警')
})

test('没有 storage：不挂，也不告警（等依赖不是失败）', async () => {
  const fake = fakeHost({ services: [] })
  mountStorageBackend(fake.host, DEFAULT_CONFIG, { loadBackend: async () => STUB_BACKEND })
  await fake.settle()

  assert.deepEqual(fake.deps, [['storage']], '仍然登记了注入，只是服务没到')
  assert.deepEqual(fake.mounted, [], '服务没到不许挂后端')
  assert.deepEqual(fake.warnings, [])
})

test('缺省路径：问 dshHomePath 服务，参数固定是 tool-admission/admission.db', async () => {
  const asked: Array<readonly string[]> = []
  const fake = fakeHost({
    homePath: (...segments: readonly string[]) => {
      asked.push(segments)
      return join('H:', ...segments)
    },
  })
  mountStorageBackend(fake.host, DEFAULT_CONFIG, { loadBackend: async () => STUB_BACKEND })
  await fake.settle()

  assert.deepEqual(asked, [[...DATABASE_SEGMENTS]], '调用一次，参数与旧 patch 行一致')
  assert.deepEqual(fake.mounted[0]?.config, { path: join('H:', 'tool-admission', 'admission.db') })
})

// ── 2. 路径兜底（不许为此加依赖）─────────────────────────────────────────

test('dshHomePath 缺失：$DSH_HOME 优先，否则 ~/.dsh，规则与宿主 resolveDshHome 一致', () => {
  const withoutHome = { get: () => undefined } as unknown as AssemblyHost
  const previous = process.env.DSH_HOME
  try {
    process.env.DSH_HOME = join('D:', 'env-dsh')
    assert.equal(
      defaultDatabasePath(withoutHome),
      resolve(join('D:', 'env-dsh', 'tool-admission', 'admission.db')),
    )

    // 空白值按"没设置"处理，否则 home 会变成当前工作目录。
    process.env.DSH_HOME = '   '
    assert.equal(defaultDatabasePath(withoutHome), join(homedir(), '.dsh', 'tool-admission', 'admission.db'))

    delete process.env.DSH_HOME
    assert.equal(defaultDatabasePath(withoutHome), join(homedir(), '.dsh', 'tool-admission', 'admission.db'))

    // 与宿主 expandHomePath 同规则：`~` 前缀展开到 OS home。
    process.env.DSH_HOME = join('~', 'custom-home')
    assert.equal(defaultDatabasePath(withoutHome), join(homedir(), 'custom-home', 'tool-admission', 'admission.db'))
  } finally {
    if (previous === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = previous
  }
})

test('dshHomePath 服务抛错：退回同一条兜底路径，不让后端起不来', () => {
  const previous = process.env.DSH_HOME
  try {
    process.env.DSH_HOME = join('D:', 'env-dsh')
    const throwing = {
      get: () => () => {
        throw new Error('服务坏了')
      },
    } as unknown as AssemblyHost
    assert.equal(
      defaultDatabasePath(throwing),
      resolve(join('D:', 'env-dsh', 'tool-admission', 'admission.db')),
    )
  } finally {
    if (previous === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = previous
  }
})

test('服务返回空串：当作没拿到，走兜底', () => {
  const previous = process.env.DSH_HOME
  try {
    delete process.env.DSH_HOME
    const empty = { get: () => () => '' } as unknown as AssemblyHost
    assert.equal(defaultDatabasePath(empty), join(homedir(), '.dsh', 'tool-admission', 'admission.db'))
  } finally {
    if (previous !== undefined) process.env.DSH_HOME = previous
  }
})

// ── 3. 守卫与失败 ────────────────────────────────────────────────────────

test('重复挂载守卫：storage.backend.sqlite 已存在就让路（否则 duplicate-backend 会抛）', async () => {
  const fake = fakeHost({ backend: { kv: {} } })
  mountStorageBackend(fake.host, DEFAULT_CONFIG, { loadBackend: async () => STUB_BACKEND })
  await fake.settle()

  assert.deepEqual(fake.mounted, [], '别人挂过就不再挂第二份')
  assert.deepEqual(fake.warnings, [], '让路不是错误')
})

test('重复挂载守卫：加载期间同级旧行挂上了，也要让路（import 会让出事件循环）', async () => {
  // 第一次问还没有 → 走 import；import 期间旧行挂上 → 第二次问就有了。
  let asked = 0
  const fake = fakeHost({ backend: () => (asked++ === 0 ? undefined : { kv: {} }) })
  mountStorageBackend(fake.host, DEFAULT_CONFIG, { loadBackend: async () => STUB_BACKEND })
  await fake.settle()

  assert.equal(asked, 2, 'import 前后各确认一次')
  assert.deepEqual(fake.mounted, [], '晚到的后端同样优先，不撞 duplicate-backend')
  assert.deepEqual(fake.warnings, [])
})

test('模块加载失败：只 warn，不抛，失败原因记进 state 供看门狗带出去', async () => {
  const fake = fakeHost()
  const state: BackendMountState = {}
  mountStorageBackend(fake.host, DEFAULT_CONFIG, {
    loadBackend: async () => {
      throw new Error('Cannot find module node:sqlite')
    },
  }, state)
  await fake.settle()

  assert.deepEqual(fake.mounted, [], '加载失败当然不挂')
  assert.equal(fake.warnings.length, 1)
  assert.match(fake.warnings[0]!, /could not be loaded/)
  assert.match(state.failure ?? '', /node:sqlite/)
})

test('ctx.plugin 抛错：异常不许穿出注入回调（否则父 fiber 直接 FAILED）', async () => {
  const fake = fakeHost({ pluginThrows: true })
  const state: BackendMountState = {}
  assert.doesNotThrow(() => {
    mountStorageBackend(fake.host, DEFAULT_CONFIG, { loadBackend: async () => STUB_BACKEND }, state)
  })
  await fake.settle()

  assert.equal(fake.warnings.length, 1)
  assert.match(fake.warnings[0]!, /could not be mounted/)
  assert.match(state.failure ?? '', /拒收/)
})

// ── 4. 看门狗：fail-open 不能是静默的 ────────────────────────────────────

test('看门狗：storageDomain 始终没出现就报一条"工具全开放"', async () => {
  const fake = fakeHost()
  const state: BackendMountState = { failure: 'sqlite 模块加载失败' }
  watchStorageDomain(fake.host, state, 5)
  await tick(40)

  assert.equal(fake.warnings.length, 1)
  assert.match(fake.warnings[0]!, /not assembled/)
  assert.match(fake.warnings[0]!, /every tool is allowed/)
  assert.match(fake.warnings[0]!, /sqlite 模块加载失败/, '后端失败原因要一起带出去')

  await fake.unload()
  assert.equal(fake.warnings.length, 1, '卸载后再响一次就是 bug')
  await tick(40)
  assert.equal(fake.warnings.length, 1, '定时器必须随卸载清掉')
})

test('看门狗：storageDomain 到货就闭嘴（正常部署零噪声）', async () => {
  const fake = fakeHost()
  const present = {
    get: (name: string) => (name === 'storageDomain' ? {} : undefined),
    effect: fake.host.effect.bind(fake.host),
  } as unknown as AssemblyHost
  watchStorageDomain(present, {}, 5)
  await tick(40)

  assert.deepEqual(fake.warnings, [])
  await fake.unload()
})

// ── 5. 真 cordis：后挂载的 backend 把等待中的 domain 翻成 active ─────────

/** 假 tools 服务：装配只需要 register / guard / definitions 三个口。 */
function fakeTools() {
  return {
    register: () => () => {},
    guard: () => () => {},
    definitions: () => [],
  }
}

/** 假 json 后端：`storage-domain` 的 `backend: json` 只把它当生命周期信号，不碰它的内容。 */
const JSON_BACKEND_STUB = {
  name: 'stub-storage-json',
  inject: ['storage'],
  apply(ctx: any) {
    ctx.provide('storage.backend.json', { kv: undefined })
  },
}

test('真 cordis：先挂 domain（等 sqlite）→ 挂本插件 → storageDomain 出现 → dispose 后消失', async () => {
  const ctx = new Context() as any
  await ctx.plugin(Storage)
  ctx.provide('tools', fakeTools())
  // 真实 patch 的形状：backend 是 json，只有 tool_admission 一条 route 走 sqlite。
  await ctx.plugin(JSON_BACKEND_STUB)
  const domainFiber = await ctx.plugin(storageDomainModule as any, {
    backend: 'json',
    routes: { tool_admission: 'sqlite' },
  })

  await tick()
  assert.equal(ctx.get('storageDomain'), undefined, '没有 sqlite 后端时 domain 只能等')
  assert.deepEqual(ctx.get('storage').backend.names(), [], '还没有任何后端注册')

  // 我们的插件：运行时把 sqlite 挂进自己的 fiber。
  const ourFiber = await ctx.plugin(admission as any, {
    databasePath: ':memory:',
  })

  await waitFor(() => ctx.get('storageDomain'), 'storageDomain 出现')
  assert.deepEqual(ctx.get('storage').backend.names(), ['sqlite'], '后端由我们挂上')
  const service = await waitFor(() => ctx.get('toolAdmission'), 'toolAdmission 服务出现')
  assert.equal((service as { degraded: { active: boolean } }).degraded.active, false, '真实 sqlite 不该降级')

  // 卸载我们自己：子 fiber 一起撤，后端名字消失，domain 退回等待。
  await ourFiber.dispose()
  await tick(50)
  assert.deepEqual(ctx.get('storage').backend.names(), [], '后端随本插件撤掉')
  assert.equal(ctx.get('storageDomain'), undefined, 'domain 回到等待')
  assert.equal(ctx.get('toolAdmission'), undefined, '服务随装配卸载')

  // 收尾：把 domain 也摘掉，别让 pending fiber 留在进程里。
  await domainFiber.dispose()
  await ctx.fiber.dispose()
})
