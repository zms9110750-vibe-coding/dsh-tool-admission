/**
 * 子代理权限（host 侧）的单元测试。
 *
 * 覆盖：规则 CRUD / 批量 upsert、名字与配置校验、绑定只走 `subagent/start`
 * （命中 / 未命中 / null / 嵌套）、运行期改规则重绑、配置删/改名级联、
 * `list_agents` 文本增强，以及 `delegate`（只写规则）与 HTTP 三个 op。
 *
 * 持久化用非降级的 `MemorySubagentStore`；真 SQLite 的行为归 `subagent-store.test.ts`。
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createRepository, MemoryPersistence } from '../src/host/storage/repository.js'
import type { ToolAdmissionRepository } from '../src/host/storage/repository.js'
import { Registry } from '../src/host/registry.js'
import { SubagentRules, assertSubagentRuleConfig, assertSubagentRuleName } from '../src/host/subagent/rules.js'
import type { SubagentRuleHost } from '../src/host/subagent/rules.js'
import { MemorySubagentStore } from '../src/host/subagent/store.js'
import { createDelegateTool, installListAgentsNotice } from '../src/host/subagent/tools.js'
import type { PostExecuteDecision } from '../src/host/subagent/tools.js'
import { createToolAdmissionApi } from '../src/host/api.js'

type Listener = (...args: any[]) => unknown

interface Harness {
  readonly repository: ToolAdmissionRepository
  readonly registry: Registry
  readonly store: MemorySubagentStore
  readonly rules: SubagentRules
  readonly agents: Map<string, unknown>
  readonly names: Map<string, string>
  listens(event: string): boolean
  fire(event: string, payload: unknown): Promise<unknown>
}

/** 一套最小宿主：事件监听、agents/subagents 两个服务、主库 + 子代理库。 */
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
  const store = new MemorySubagentStore(undefined, false)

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

  const rules = new SubagentRules(host, registry, store)
  rulesRef = rules
  rules.install()

  return {
    repository,
    registry,
    store,
    rules,
    agents,
    names,
    listens: (event) => handlers.has(event),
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

/** 模拟 manager 发布一个本地子代理（`subagent/start`）：名字此时可查。 */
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

// ── 规则 CRUD / 批量 upsert ─────────────────────────────────────────────

test('规则 CRUD：新增 → 列表 → 覆盖 → 删除；规则落进子代理库', async () => {
  const h = await harness()
  const key = await addConfig(h.registry, '只读')

  const created = await h.rules.upsert({ name: 'scout', config: key, note: '只读侦察' })
  assert.deepEqual(
    { name: created.name, config: created.config, note: created.note, online: created.online },
    { name: 'scout', config: key, note: '只读侦察', online: 0 },
  )
  assert.deepEqual(h.rules.list().map((rule) => rule.name), ['scout'])
  assert.deepEqual(
    h.store.listRules().map((rule) => [rule.name, rule.config, rule.note]),
    [['scout', key, '只读侦察']],
  )

  // 同名覆盖（默认语义），note 保留。
  await h.rules.upsert({ name: 'scout', config: null })
  assert.equal(h.rules.list()[0]?.config, null)

  assert.equal(await h.rules.remove('scout'), true)
  assert.equal(await h.rules.remove('scout'), false)
  assert.deepEqual(h.rules.list(), [])
  assert.deepEqual(h.store.listRules(), [])
})

test('批量 upsert：只写提交的键，不删未提交的；null 合法；note 保留', async () => {
  const h = await harness()
  const key = await addConfig(h.registry, '只读')
  await h.rules.upsert({ name: 'scout', config: key, note: '保留备注' })
  await h.rules.upsert({ name: 'reviewer', config: key })

  const written = await h.rules.setAll([
    { name: 'scout', config: null },
    { name: 'checker', config: key },
  ])
  assert.deepEqual(
    written.map((rule) => [rule.name, rule.config]),
    [
      ['checker', key],
      ['reviewer', key],
      ['scout', null],
    ],
  )
  assert.equal(written.find((rule) => rule.name === 'scout')?.note, '保留备注')
  assert.equal(h.rules.get('reviewer')?.config, key, '未提交的规则不能被删掉')
})

test('批量 upsert：非法名字/配置整体拒绝，一条都不写', async () => {
  const h = await harness()
  const key = await addConfig(h.registry, '只读')
  await h.rules.upsert({ name: 'existing', config: key })

  await assert.rejects(
    h.rules.setAll([
      { name: 'ok', config: key },
      { name: 'bad name', config: key },
    ]),
    /子代理名字必须/,
  )
  assert.deepEqual(h.rules.list().map((rule) => rule.name), ['existing'], '非法名字不能写半张')

  await assert.rejects(
    h.rules.setAll([
      { name: 'second', config: key },
      { name: 'second-ok', config: 'user/不存在' },
    ]),
    /配置不存在/,
  )
  assert.deepEqual(h.rules.list().map((rule) => rule.name), ['existing'], '非法配置不能写半张')
})

// ── 绑定：只走 subagent/start ───────────────────────────────────────────

test('绑定只走 subagent/start：不再监听 agent/created', async () => {
  const h = await harness()
  assert.equal(h.listens('subagent/start'), true)
  assert.equal(h.listens('agent/disposed'), true)
  assert.equal(h.listens('agent/created'), false, '旧的 childId 预占路径必须已经删掉')
})

test('绑定命中：subagent/start 时按名字套配置，并登记在线索引', async () => {
  const h = await harness()
  const key = await addConfig(h.registry, '只读')
  await h.rules.upsert({ name: 'scout', config: key })

  await startChild(h, 'child-1', 'scout')

  assert.deepEqual(h.registry.activeConfigs('child-1').map((item) => item.config.key), [key])
  assert.equal(h.registry.isSessionExempt('child-1'), false)
  assert.equal(h.rules.onlineCount('scout'), 1)
  assert.deepEqual(
    h.store.listSessions().map((row) => [row.session, row.name, row.config, row.exempt]),
    [['child-1', 'scout', key, false]],
  )
})

test('绑定未命中：子代理会话整体豁免，组默认的白名单也不生效；lead 仍受限', async () => {
  const h = await harness()
  // 组默认：白名单 + 没有任何工具边 → 所有工具都被拦。
  const key = await addConfig(h.registry, '默认只委托子ai')
  await h.registry.setActive({ group: 'user', config: '默认只委托子ai' })

  // lead 的会话没有豁免：被组默认拦住。
  assert.deepEqual(h.registry.evaluate('lead-session', 'bash'), [{ config: key }])

  // 未命中的子代理：没有规则 → 豁免，组默认也不套。
  await startChild(h, 'child-1', 'someone-else')
  assert.equal(h.registry.isSessionExempt('child-1'), true)
  assert.deepEqual(h.registry.evaluate('child-1', 'bash'), [])
  assert.deepEqual(h.registry.activeConfigs('child-1'), [])
  // lead 自己的会话永远不会被写成豁免。
  assert.equal(h.registry.isSessionExempt('lead-session'), false)
})

test('绑定 null 规则：命中但不激活 → 豁免，与未命中的判定结果一致', async () => {
  const h = await harness()
  await h.rules.upsert({ name: 'checker', config: null })
  await startChild(h, 'child-1', 'checker')
  assert.equal(h.registry.isSessionExempt('child-1'), true)
  assert.deepEqual(h.registry.evaluate('child-1', 'bash'), [])
  assert.deepEqual(
    h.store.listSessions().map((row) => [row.config, row.exempt]),
    [[null, true]],
  )
})

test('嵌套子代理的名字是「父/子」：不参与规则匹配，保持豁免', async () => {
  const h = await harness()
  const key = await addConfig(h.registry, '只读')
  await h.rules.upsert({ name: 'scout', config: key })

  await startChild(h, 'nested', 'parent/scout')
  assert.equal(h.registry.isSessionExempt('nested'), true)
  assert.equal(h.rules.onlineCount('scout'), 0)
})

// ── 运行期改规则 ────────────────────────────────────────────────────────

test('改规则对在线同名子代理立即生效：A → B → null → 删规则', async () => {
  const h = await harness()
  const a = await addConfig(h.registry, '只读')
  const b = await addConfig(h.registry, '可写')
  await h.rules.upsert({ name: 'scout', config: a })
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

test('会话结束：在线索引随 agent/disposed 移除，规则与持久化绑定不动', async () => {
  const h = await harness()
  const key = await addConfig(h.registry, '只读')
  await h.rules.upsert({ name: 'scout', config: key })
  await startChild(h, 'child-1', 'scout')
  assert.equal(h.rules.onlineCount('scout'), 1)

  await h.fire('agent/disposed', { agent: { session: { id: 'child-1' } } })
  assert.equal(h.rules.onlineCount('scout'), 0)
  assert.equal(h.rules.get('scout')?.config, key)
  assert.equal(h.store.listSessions().length, 1, '持久化绑定保留，resume 时复用')
})

// ── 启动回放：双向收敛 ─────────────────────────────────────────────────

test('启动回放：新库有 → 补投影；新库没有的豁免投影 → 清掉', async () => {
  const repository = createRepository(new MemoryPersistence(), { degraded: false })
  // 上一次运行留下的投影：child-1 有配置覆盖、stale 是豁免。
  await repository.setSessionState('child-1', 'user', 'user\u001F只读')
  await repository.setSessionExempt('stale', 'user')

  const store = new MemorySubagentStore(undefined, false)
  // 权威库：child-1 是豁免；stale 完全没有记录。
  await store.putSession({
    session: 'child-1',
    name: 'scout',
    config: null,
    exempt: true,
    updated_at: '2026-01-01T00:00:00.000Z',
  })

  const registry = await Registry.open(repository, { emit() {} })
  const rules = new SubagentRules(
    { get: () => undefined, on: () => () => {}, emit() {}, logger: () => ({ warn() {} }) },
    registry,
    store,
  )
  rules.install()
  await rules.whenReady()

  assert.equal(registry.isSessionExempt('child-1'), true, '新库说豁免 → 覆盖旧投影')
  assert.deepEqual(registry.activeConfigs('child-1'), [])
  assert.equal(registry.isSessionExempt('stale'), false, '新库没有的豁免投影 → 清掉')
})

// ── 配置删/改名级联 ─────────────────────────────────────────────────────

test('删配置级联：指向它的规则改 config:null，在线子代理重绑为豁免', async () => {
  const h = await harness()
  const key = await addConfig(h.registry, '只读')
  await h.rules.upsert({ name: 'scout', config: key })
  await startChild(h, 'child-1', 'scout')
  assert.deepEqual(h.registry.activeConfigs('child-1').map((item) => item.config.key), [key])

  await h.registry.removeConfig({ group: 'user', name: '只读' })

  assert.equal(h.rules.get('scout')?.config, null)
  assert.equal(h.registry.isSessionExempt('child-1'), true)
  assert.deepEqual(h.registry.evaluate('child-1', 'bash'), [])
  assert.deepEqual(
    h.store.listSessions().map((row) => [row.config, row.exempt]),
    [[null, true]],
    '权威库里的会话绑定也要收敛为豁免',
  )
})

test('改名配置级联：旧名规则改 config:null 并重绑（不自动跟随新名）', async () => {
  const h = await harness()
  const key = await addConfig(h.registry, '只读')
  await h.rules.upsert({ name: 'scout', config: key, note: '保留备注' })
  await startChild(h, 'child-1', 'scout')

  await h.registry.renameConfig({ group: 'user', name: '只读', newName: '只读2' })

  assert.equal(h.rules.get('scout')?.config, null)
  assert.equal(h.rules.get('scout')?.note, '保留备注')
  assert.equal(h.registry.isSessionExempt('child-1'), true)
  assert.deepEqual(h.registry.activeConfigs('child-1'), [])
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

// ── `delegate` 工具：只写规则 ───────────────────────────────────────────

function delegateExec(origin?: 'subagent'): unknown {
  return { agent: { session: { header: origin === undefined ? {} : { origin } } } }
}

test('delegate：一次写多条规则（含 null），返回写后的整张表', async () => {
  const h = await harness()
  const key = await addConfig(h.registry, '只读')
  const tool = createDelegateTool(h.rules)

  const value = await tool.execute(
    { rules: { scout: key, checker: null } },
    delegateExec() as never,
  ) as { rules: readonly { name: string; config: string | null }[] }

  assert.deepEqual(
    value.rules.map((rule) => [rule.name, rule.config]),
    [
      ['checker', null],
      ['scout', key],
    ],
  )
  assert.deepEqual(
    h.store.listRules().map((rule) => [rule.name, rule.config]),
    [
      ['checker', null],
      ['scout', key],
    ],
  )

  // 渲染：不再出现 `started subagent`，而是规则表。
  const rendered = tool.output.render(undefined, value as never)
  const text = rendered.map((block) => (block.type === 'text' ? block.text : '')).join('\n')
  assert.match(text, /子代理规则（2）：/)
  assert.match(text, /scout\s+→ user\/只读/)
  assert.match(text, /checker\s+→ 未激活/)
})

test('delegate：非法名字/配置整体拒绝，一条都不写', async () => {
  const h = await harness()
  const key = await addConfig(h.registry, '只读')
  await h.rules.upsert({ name: 'existing', config: key })
  const tool = createDelegateTool(h.rules)

  await assert.rejects(
    async () => await tool.execute(
      { rules: { scout: key, 'bad name': key } },
      delegateExec() as never,
    ),
    /子代理名字必须/,
  )
  await assert.rejects(
    async () => await tool.execute(
      { rules: { scout: key, checker: 'user/不存在' } },
      delegateExec() as never,
    ),
    /配置不存在/,
  )
  assert.deepEqual(h.rules.list().map((rule) => rule.name), ['existing'])
})

test('delegate：旧形状（name/prompt）与非对象 rules 都被拒绝', async () => {
  const h = await harness()
  await addConfig(h.registry, '只读')
  const tool = createDelegateTool(h.rules)

  await assert.rejects(
    async () => await tool.execute({ name: 'scout', prompt: '做点事' }, delegateExec() as never),
    /不接受参数「name」/,
  )
  await assert.rejects(
    async () => await tool.execute({ rules: 'user/只读' }, delegateExec() as never),
    /必须是对象/,
  )
  await assert.rejects(
    async () => await tool.execute({ rules: { scout: 42 } }, delegateExec() as never),
    /必须是「组\/配置」字符串或 null/,
  )
})

test('delegate：子代理会话不能改规则', async () => {
  const h = await harness()
  const tool = createDelegateTool(h.rules)
  await assert.rejects(
    async () => await tool.execute({ rules: {} }, delegateExec('subagent') as never),
    /子 AI 不能修改子代理规则/,
  )
})

// ── HTTP op ─────────────────────────────────────────────────────────────

const ENDPOINT = 'http://127.0.0.1/api/tool-admission'

function post(body: unknown): Request {
  return new Request(ENDPOINT, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  })
}

test('HTTP rules op：rules / setRules / addRule / removeRule 都走现有信封与 zod 校验', async () => {
  const h = await harness()
  const key = await addConfig(h.registry, '只读')
  const api = createToolAdmissionApi({ registry: h.registry, getRevision: () => 1, rules: h.rules })

  const empty = (await (await api(post({ op: 'rules' }))).json()) as {
    ok: true
    data: { rules: readonly { name: string }[] }
  }
  assert.deepEqual(empty.data.rules, [])

  // 批量 upsert：两条一起写。
  const batch = (await (await api(post({ op: 'setRules', rules: { scout: key, checker: null } }))).json()) as {
    ok: true
    data: { rules: readonly { name: string; config: string | null }[] }
  }
  assert.deepEqual(
    batch.data.rules.map((rule) => [rule.name, rule.config]),
    [
      ['checker', null],
      ['scout', key],
    ],
  )

  // setRules 不删未提交的规则。
  const more = (await (await api(post({ op: 'setRules', rules: { reviewer: key } }))).json()) as {
    ok: true
    data: { rules: readonly { name: string }[] }
  }
  assert.deepEqual(more.data.rules.map((rule) => rule.name), ['checker', 'reviewer', 'scout'])

  // 单项接口保留。
  const added = (await (await api(post({ op: 'addRule', name: 'extra', config: key }))).json()) as {
    ok: true
    data: { rule: { name: string; config: string | null } }
  }
  assert.deepEqual({ name: added.data.rule.name, config: added.data.rule.config }, { name: 'extra', config: key })

  // 非法名字 → 400 invalid；非法/不存在的配置 → 404 not-found。
  const badName = await api(post({ op: 'addRule', name: 'Lead', config: null }))
  assert.equal(badName.status, 400)
  assert.equal(((await badName.json()) as { error: { code: string } }).error.code, 'invalid')

  const badConfig = await api(post({ op: 'setRules', rules: { ghost: 'user/不存在' } }))
  assert.equal(badConfig.status, 404)
  assert.equal(((await badConfig.json()) as { error: { code: string } }).error.code, 'not-found')

  // 缺 rules 字段按 zod 拒绝。
  const missing = await api(post({ op: 'setRules' }))
  assert.equal(missing.status, 400)
  assert.equal(((await missing.json()) as { error: { code: string } }).error.code, 'invalid-request')

  const removed = (await (await api(post({ op: 'removeRule', name: 'scout' }))).json()) as {
    ok: true
    data: { removed: boolean; rules: readonly unknown[] }
  }
  assert.equal(removed.data.removed, true)
})

test('HTTP rules op：没有规则服务时折成信封错误，不抛', async () => {
  const h = await harness()
  const api = createToolAdmissionApi({ registry: h.registry, getRevision: () => 0 })

  const rules = await api(post({ op: 'rules' }))
  assert.equal(rules.status, 500)
  assert.equal(((await rules.json()) as { error: { code: string } }).error.code, 'internal')

  const add = await api(post({ op: 'setRules', rules: null }))
  assert.equal(add.status, 400, 'zod 先拒非法 payload')
  const missing = await api(post({ op: 'setRules', rules: {} }))
  assert.equal(missing.status, 500)
})
