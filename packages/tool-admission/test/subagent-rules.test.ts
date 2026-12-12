/**
 * 子代理权限（host 侧）的单元测试：规则 CRUD、名字/配置校验、三种绑定结果、
 * 运行期改规则对在线会话的重绑、`list_agents` 文本增强，以及「组默认也会被豁免」那条关键语义。
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createRepository, MemoryPersistence } from '../src/host/storage/repository.js'
import type { ToolAdmissionRepository } from '../src/host/storage/repository.js'
import { Registry } from '../src/host/registry.js'
import { createToolAdmissionApi } from '../src/host/api.js'
import { SubagentRules, assertSubagentRuleConfig, assertSubagentRuleName } from '../src/host/subagent/rules.js'
import type { SubagentRuleHost } from '../src/host/subagent/rules.js'
import { installListAgentsNotice, createDelegateTool } from '../src/host/subagent/tools.js'
import type { PostExecuteDecision } from '../src/host/subagent/tools.js'

type Listener = (...args: any[]) => unknown

interface Harness {
  readonly repository: ToolAdmissionRepository
  readonly registry: Registry
  readonly rules: SubagentRules
  readonly agents: Map<string, unknown>
  readonly names: Map<string, string>
  fire(event: string, payload: unknown): Promise<unknown>
}

/** 一套最小宿主：事件监听、agents/subagents 两个服务、内存存储。 */
async function harness(): Promise<Harness> {
  const repository = createRepository(new MemoryPersistence(), { degraded: false })
  const agents = new Map<string, unknown>()
  const names = new Map<string, string>()
  const handlers = new Map<string, Listener>()
  // 注册表的级联钩子要指到规则服务，规则服务又依赖 registry：用 late binding 打破这个环。
  let rulesRef: SubagentRules | undefined
  const registry = await Registry.open(repository, {
    emit() {},
    configGone: (config) => rulesRef?.onConfigGone(config) ?? Promise.resolve(),
  })

  const host: SubagentRuleHost = {
    get(name: string) {
      if (name === 'agents') return { get: (id: string) => agents.get(id) }
      if (name === 'subagents') {
        return {
          namesOf: (agent: any) => ({ self: names.get(agent.session.id) ?? '' }),
        }
      }
      return undefined
    },
    on(event, listener) {
      handlers.set(event, listener)
      return () => handlers.delete(event)
    },
    emit() {},
    logger() {
      return { warn() {} }
    },
  }

  const rules = new SubagentRules(host, registry, repository)
  rulesRef = rules
  rules.install()

  return {
    repository,
    registry,
    rules,
    agents,
    names,
    async fire(event, payload) {
      const listener = handlers.get(event)
      if (listener === undefined) throw new Error(`没有监听 ${event}`)
      return await listener(payload)
    },
  }
}

/** 建一条可用的用户组配置（白名单、无工具边 = 全部拒绝，最适合观察判定）。 */
async function addConfig(registry: Registry, name: string): Promise<string> {
  await registry.userGroup().addConfig({ name })
  return `user/${name}`
}

/** 模拟一次子代理创建（`agent/created` 的载荷）。 */
async function createChild(h: Harness, id: string, source = 'startup'): Promise<void> {
  await h.fire('agent/created', {
    agent: { session: { id, header: { origin: 'subagent' } } },
    source,
  })
}

/** 模拟 manager 发布一个本地子代理（`subagent/start`）。 */
async function startChild(h: Harness, id: string, name: string): Promise<void> {
  h.agents.set(id, { session: { id } })
  h.names.set(id, name)
  await h.fire('subagent/start', { id, local: true, provider: 'spawn' })
}

// ── 名字 / 配置校验 ─────────────────────────────────────────────────────

test('规则名：只接受 DSH 的真名字（小写、1-32 位、字母开头、字母/数字/连字符），且不能是 lead', () => {
  assert.equal(assertSubagentRuleName('scout'), 'scout')
  assert.equal(assertSubagentRuleName('a'), 'a')
  assert.equal(assertSubagentRuleName('a1-b2'), 'a1-b2')
  assert.equal(assertSubagentRuleName('a'.repeat(32)).length, 32)

  for (const bad of ['', 'lead', 'Scout', '-scout', '1scout', 'sc out', 'sc/out', 'a'.repeat(33), 'a_b']) {
    assert.throws(() => assertSubagentRuleName(bad), /子代理名字必须/, `应拒绝 ${JSON.stringify(bad)}`)
  }
})

test('规则配置：null 合法；空串、格式不对、不存在的配置都被拒绝', async () => {
  const h = await harness()
  await addConfig(h.registry, '只读')

  assert.equal(assertSubagentRuleConfig(null, h.registry), null)
  assert.equal(assertSubagentRuleConfig('user/只读', h.registry), 'user/只读')
  assert.throws(() => assertSubagentRuleConfig('', h.registry), /配置必须是/)
  assert.throws(() => assertSubagentRuleConfig('没有斜杠', h.registry), /「组\/配置」/)
  assert.throws(() => assertSubagentRuleConfig('user/不存在', h.registry), /配置不存在/)
})

// ── 规则 CRUD ───────────────────────────────────────────────────────────

test('规则 CRUD：新增 → 列表 → 覆盖 → 删除；落库后重开仓库仍读得到', async () => {
  const h = await harness()
  const key = await addConfig(h.registry, '只读')

  const created = await h.rules.upsert({ name: 'scout', config: key, note: '只读侦察' })
  assert.deepEqual(
    { name: created.name, config: created.config, note: created.note, online: created.online },
    { name: 'scout', config: key, note: '只读侦察', online: 0 },
  )
  assert.deepEqual(h.rules.list().map((rule) => rule.name), ['scout'])

  // 同名覆盖（默认语义），note 清空。
  await h.rules.upsert({ name: 'scout', config: null, note: null })
  assert.equal(h.rules.list()[0]?.config, null)
  assert.equal(h.rules.list()[0]?.note, null)

  // 删掉再删一次：第二次是 no-op。
  assert.equal(await h.rules.remove('scout'), true)
  assert.equal(await h.rules.remove('scout'), false)
  assert.deepEqual(h.rules.list(), [])
})

test('规则持久化：同一个 repository 上重建规则服务能读回', async () => {
  const h = await harness()
  const key = await addConfig(h.registry, '可写')
  await h.rules.upsert({ name: 'checker', config: key })

  // 模拟进程重启：同一个端口上新建 Rules（构造时从 repository 全量读回）。
  const again = new SubagentRules(
    {
      get: () => undefined,
      on: () => () => {},
      emit() {},
      logger: () => ({ warn() {} }),
    },
    h.registry,
    h.repository,
  )
  assert.deepEqual(
    again.list().map((rule) => [rule.name, rule.config]),
    [['checker', key]],
  )
})

// ── 绑定：命中 / 未命中 / null ──────────────────────────────────────────

test('绑定命中：delegate 预占 childId 时在 agent/created 里按名字套配置', async () => {
  const h = await harness()
  const key = await addConfig(h.registry, '只读')
  await h.rules.upsert({ name: 'scout', config: key })

  h.rules.reserve('child-1', 'scout')
  await createChild(h, 'child-1')
  h.rules.release('child-1')

  assert.deepEqual(
    h.registry.activeConfigs('child-1').map((item) => item.config.key),
    [key],
  )
  assert.equal(h.registry.isSessionExempt('child-1'), false)
  assert.equal(h.rules.onlineCount('scout'), 1)
})

test('绑定未命中：子代理会话整体豁免，组默认的白名单也不生效；lead 仍受限', async () => {
  const h = await harness()
  // 组默认：白名单 + 没有任何工具边 → 所有工具都被拦。
  const key = await addConfig(h.registry, '默认只委托子ai')
  await h.registry.setActive({ group: 'user', config: '默认只委托子ai' })

  // lead 的会话没有豁免：被组默认拦住。
  assert.deepEqual(h.registry.evaluate('lead-session', 'bash'), [{ config: key }])

  // 未命中的子代理：没有规则 → 豁免，组默认也不套。
  await createChild(h, 'child-1')
  assert.equal(h.registry.isSessionExempt('child-1'), true)
  assert.deepEqual(h.registry.evaluate('child-1', 'bash'), [])
  assert.deepEqual(h.registry.activeConfigs('child-1'), [])

  // 名字来源可用但规则里没有这个名字：保持豁免，不误套组默认。
  await startChild(h, 'child-2', 'someone-else')
  assert.equal(h.registry.isSessionExempt('child-2'), true)
  assert.deepEqual(h.registry.evaluate('child-2', 'bash'), [])
  // lead 自己的会话永远不会被写成豁免。
  assert.equal(h.registry.isSessionExempt('lead-session'), false)
})

test('绑定 null 规则：命中但不激活 → 豁免，与未命中的判定结果一致', async () => {
  const h = await harness()
  await h.rules.upsert({ name: 'checker', config: null })
  await createChild(h, 'child-1')
  assert.equal(h.registry.isSessionExempt('child-1'), true)
  assert.deepEqual(h.registry.evaluate('child-1', 'bash'), [])
})

test('原生 subagent 路径：agent/created 先默认豁免，subagent/start 拿到名字后命中规则再套配置', async () => {
  const h = await harness()
  const key = await addConfig(h.registry, '只读')
  await h.rules.upsert({ name: 'scout', config: key })

  await createChild(h, 'child-1')
  assert.equal(h.registry.isSessionExempt('child-1'), true, '创建时还不知道名字，先豁免')

  await startChild(h, 'child-1', 'scout')
  assert.deepEqual(h.registry.activeConfigs('child-1').map((item) => item.config.key), [key])
  assert.equal(h.registry.isSessionExempt('child-1'), false)
  assert.equal(h.rules.onlineCount('scout'), 1)
})

test('嵌套子代理的名字是「父/子」：不参与规则匹配，保持豁免', async () => {
  const h = await harness()
  const key = await addConfig(h.registry, '只读')
  await h.rules.upsert({ name: 'scout', config: key })

  await createChild(h, 'nested')
  await startChild(h, 'nested', 'parent/scout')
  assert.equal(h.registry.isSessionExempt('nested'), true)
  assert.equal(h.rules.onlineCount('scout'), 0)
})

test('嵌套的 delegate 子代理同样不套规则：制造者本身是子代理时按默认豁免', async () => {
  const h = await harness()
  const key = await addConfig(h.registry, '只读')
  await h.rules.upsert({ name: 'scout', config: key })
  // 制造者在 registry 里可见、且自己也是子代理。
  h.agents.set('parent', { session: { id: 'parent', header: { origin: 'subagent' } } })
  h.rules.reserve('nested', 'scout')
  await h.fire('agent/created', {
    agent: {
      session: { id: 'nested', header: { origin: 'subagent', parentSession: 'parent' } },
    },
    source: 'startup',
  })
  h.rules.release('nested')

  assert.equal(h.registry.isSessionExempt('nested'), true)
  assert.equal(h.rules.onlineCount('scout'), 0)
})

// ── 运行期改规则 ────────────────────────────────────────────────────────

test('改规则对在线同名子代理立即生效：A → B → null → 删规则', async () => {
  const h = await harness()
  const a = await addConfig(h.registry, '只读')
  const b = await addConfig(h.registry, '可写')
  await h.rules.upsert({ name: 'scout', config: a })
  await createChild(h, 'child-1')
  await startChild(h, 'child-1', 'scout')
  assert.deepEqual(h.registry.activeConfigs('child-1').map((item) => item.config.key), [a])

  await h.rules.upsert({ name: 'scout', config: b })
  assert.deepEqual(h.registry.activeConfigs('child-1').map((item) => item.config.key), [b])

  // 改成 null：规则还在，但子代理不再受任何配置约束。
  await h.rules.upsert({ name: 'scout', config: null })
  assert.equal(h.registry.isSessionExempt('child-1'), true)
  assert.deepEqual(h.registry.activeConfigs('child-1'), [])

  await h.rules.upsert({ name: 'scout', config: a })
  await h.rules.remove('scout')
  assert.equal(h.registry.isSessionExempt('child-1'), true, '删规则 = 不命中 → 豁免')
})

test('删配置级联：指向它的规则改 config:null，在线同名子代理重绑为豁免', async () => {
  const h = await harness()
  const key = await addConfig(h.registry, '只读')
  await h.rules.upsert({ name: 'scout', config: key })
  await createChild(h, 'child-1')
  await startChild(h, 'child-1', 'scout')
  assert.deepEqual(h.registry.activeConfigs('child-1').map((item) => item.config.key), [key])

  // 删除配置：注册表必须在写队列之外等完级联，所以这里立刻就能看到结果。
  await h.registry.removeConfig({ group: 'user', name: '只读' })

  assert.equal(h.rules.get('scout')?.config, null, '规则不能再指向已删除的配置')
  assert.equal(h.registry.isSessionExempt('child-1'), true, '在线同名子代理重绑为豁免')
  assert.deepEqual(h.registry.evaluate('child-1', 'bash'), [])
  // note 保留，updated_at 刷新。
  assert.equal(h.rules.get('scout')?.note, null)
})

test('改名配置级联：旧名规则同样改 config:null 并重绑（不自动跟随新名）', async () => {
  const h = await harness()
  const key = await addConfig(h.registry, '只读')
  await h.rules.upsert({ name: 'scout', config: key, note: '保留备注' })
  await createChild(h, 'child-1')
  await startChild(h, 'child-1', 'scout')

  await h.registry.renameConfig({ group: 'user', name: '只读', newName: '只读2' })

  assert.equal(h.rules.get('scout')?.config, null)
  assert.equal(h.rules.get('scout')?.note, '保留备注', '备注跟着规则走')
  assert.equal(h.registry.isSessionExempt('child-1'), true)
  assert.deepEqual(h.registry.activeConfigs('child-1'), [])
})

test('会话结束：在线索引随 agent/disposed 移除，规则本身不动', async () => {
  const h = await harness()
  const key = await addConfig(h.registry, '只读')
  await h.rules.upsert({ name: 'scout', config: key })
  await createChild(h, 'child-1')
  await startChild(h, 'child-1', 'scout')
  assert.equal(h.rules.onlineCount('scout'), 1)

  await h.fire('agent/disposed', { agent: { session: { id: 'child-1' } } })
  assert.equal(h.rules.onlineCount('scout'), 0)
  assert.equal(h.rules.get('scout')?.config, key)
})

// ── `list_agents` 文本增强 ──────────────────────────────────────────────

interface NoticeHarness {
  handler: (exec: any, result: any, next: () => Promise<unknown>) => Promise<unknown>
}

function noticeHarness(h: Harness): NoticeHarness {
  let handler: NoticeHarness['handler'] | undefined
  installListAgentsNotice(
    {
      on(_event, listener) {
        handler = listener as NoticeHarness['handler']
        return () => {}
      },
    },
    h.rules,
    () => h.registry.listConfigs(),
  )
  assert.ok(handler !== undefined)
  return { handler }
}

function contentOf(decision: unknown): string {
  const content = (decision as { content?: readonly { type: string; text: string }[] }).content ?? []
  return content.map((block) => (block.type === 'text' ? block.text : '')).join('\n')
}

test('list_agents 增强：命中与等待使用两段；只对匹配的工具名、且只对调用方追加', async () => {
  const h = await harness()
  const key = await addConfig(h.registry, '只读会话')
  await h.rules.upsert({ name: 'scout', config: key })
  await h.rules.upsert({ name: 'reviewer', config: key })
  await h.rules.upsert({ name: 'checker', config: null })
  await createChild(h, 'child-1')
  await startChild(h, 'child-1', 'scout')

  const notice = noticeHarness(h)
  const call = (name: string, origin?: 'subagent') =>
    notice.handler(
      { name, agent: { session: { header: origin === undefined ? {} : { origin } } } },
      { content: [{ type: 'text', text: '原生列表' }] },
      async () => ({ kind: 'accept' }),
    )

  const appended = await call('list_agents')
  const text = contentOf(appended)
  assert.match(text, /^原生列表/)
  assert.match(text, /子代理准入规则：/)
  assert.match(text, /已命中：/)
  assert.match(text, /scout\s+→ 只读会话/)
  assert.match(text, /等待使用：/)
  assert.match(text, /reviewer\s+→ 只读会话/)
  assert.match(text, /checker\s+→ 未激活/)

  // 其它工具原样透传：不改写后续监听器的决定（没有 content 就沿用原结果）。
  assert.deepEqual(await call('config_view'), { kind: 'accept' })

  // 子代理自己的 list_agents 不追加。
  assert.deepEqual(await call('list_agents', 'subagent'), { kind: 'accept' })
})

test('list_agents 增强：没有规则时不追加任何东西', async () => {
  const h = await harness()
  const notice = noticeHarness(h)
  const decision = await notice.handler(
    { name: 'list_agents', agent: { session: { header: {} } } },
    { content: [{ type: 'text', text: '原生列表' }] },
    async () => ({ kind: 'accept' }),
  )
  assert.deepEqual(decision, { kind: 'accept' })
})

test('list_agents 增强：后续监听器 block 的结果不改写', async () => {
  const h = await harness()
  await addConfig(h.registry, '只读')
  await h.rules.upsert({ name: 'scout', config: 'user/只读' })
  const notice = noticeHarness(h)
  const blocked: PostExecuteDecision = { kind: 'block', feedback: [{ type: 'text', text: '被拦了' }] }
  const decision = await notice.handler(
    { name: 'list_agents', agent: { session: { header: {} } } },
    { content: [] },
    async () => blocked,
  )
  assert.equal(decision, blocked)
})

// ── `delegate` 工具 ─────────────────────────────────────────────────────

/** `delegate.execute` 的最小 exec：一个父 agent 与一个未取消的 signal。 */
function delegateExec(): unknown {
  return { agent: { session: { id: 'lead' } }, signal: new AbortController().signal }
}

test('delegate：名字没登记时直接报错，且不创建子代理', async () => {
  const h = await harness()
  let started = 0
  const tool = createDelegateTool(h.rules, {
    get: () => ({ startActivation: async () => { started += 1; return { name: 'scout' } } }),
  }, 'spawn')

  await assert.rejects(
    async () => await tool.execute({ name: 'ghost', prompt: '做点事' }, delegateExec() as never),
    /没有登记名为「ghost」的子代理规则/,
  )
  assert.equal(started, 0)
})

test('delegate：命中规则时预占 childId 派发，agent/created 立刻绑定，返回 started subagent <name>', async () => {
  const h = await harness()
  const key = await addConfig(h.registry, '只读')
  await h.rules.upsert({ name: 'scout', config: key })

  let request: any
  const tool = createDelegateTool(h.rules, {
    get: () => ({
      getProvider: () => ({}),
      async startActivation(input: any) {
        request = input
        // 模拟 manager 在 `startActivation` 内部发布子代理（工具此刻已预占 childId）。
        await createChild(h, input.childId)
        return { name: input.name }
      },
    }),
  }, 'spawn')

  const value = await tool.execute({ name: 'scout', prompt: '看看日志' }, delegateExec() as never)
  assert.deepEqual(value, { kind: 'activation', name: 'scout' })
  assert.equal(request.provider, 'spawn')
  assert.equal(request.delivery, 'parent')
  assert.equal(request.label, 'scout')
  assert.equal(request.name, 'scout')
  assert.deepEqual(request.prompt, [{ type: 'text', text: '看看日志' }])
  assert.match(request.childId, /^[0-9a-f-]{36}$/)
  assert.deepEqual(h.registry.activeConfigs(request.childId).map((item) => item.config.key), [key])

  // `finally` 释放预占：再创建同名会话不会误绑。
  assert.equal((h.rules as unknown as { pendingNames: Map<string, string> })['pendingNames'].size, 0)
})

// ── HTTP op：rules / addRule / removeRule ───────────────────────────────

const ENDPOINT = 'http://127.0.0.1/api/tool-admission'

function post(body: unknown): Request {
  return new Request(ENDPOINT, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  })
}

test('HTTP rules op：列表、addRule、removeRule 都走现有信封与 zod 校验', async () => {
  const h = await harness()
  const key = await addConfig(h.registry, '只读')
  const api = createToolAdmissionApi({ registry: h.registry, getRevision: () => 1, rules: h.rules })

  const empty = (await (await api(post({ op: 'rules' }))).json()) as {
    ok: true
    data: { rules: readonly { name: string }[] }
  }
  assert.deepEqual(empty.data.rules, [])

  const added = (await (await api(post({ op: 'addRule', name: 'scout', config: key }))).json()) as {
    ok: true
    data: { rule: { name: string; config: string | null }; rules: readonly { name: string }[] }
  }
  assert.deepEqual(
    { name: added.data.rule.name, config: added.data.rule.config },
    { name: 'scout', config: key },
  )
  assert.deepEqual(added.data.rules.map((rule) => rule.name), ['scout'])

  // 非法名字 → 400 invalid；非法/不存在的配置 → 404 not-found。
  const badName = await api(post({ op: 'addRule', name: 'Lead', config: null }))
  assert.equal(badName.status, 400)
  assert.equal(((await badName.json()) as { error: { code: string } }).error.code, 'invalid')

  const badConfig = await api(post({ op: 'addRule', name: 'ghost', config: 'user/不存在' }))
  assert.equal(badConfig.status, 404)
  assert.equal(((await badConfig.json()) as { error: { code: string } }).error.code, 'not-found')

  // 缺 config 字段按 zod 拒绝（config 必填但可为 null）。
  const missingConfig = await api(post({ op: 'addRule', name: 'scout' }))
  assert.equal(missingConfig.status, 400)
  assert.equal(
    ((await missingConfig.json()) as { error: { code: string } }).error.code,
    'invalid-request',
  )

  const removed = (await (await api(post({ op: 'removeRule', name: 'scout' }))).json()) as {
    ok: true
    data: { removed: boolean; rules: readonly unknown[] }
  }
  assert.equal(removed.data.removed, true)
  assert.deepEqual(removed.data.rules, [])
})

test('HTTP rules op：没有规则服务时折成信封错误，不抛', async () => {
  const h = await harness()
  const api = createToolAdmissionApi({ registry: h.registry, getRevision: () => 0 })

  const rules = await api(post({ op: 'rules' }))
  assert.equal(rules.status, 500)
  assert.equal(((await rules.json()) as { error: { code: string } }).error.code, 'internal')

  const add = await api(post({ op: 'addRule', name: 'scout', config: null }))
  assert.equal(add.status, 500)
})
