import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createRepository, MemoryPersistence } from '../src/host/storage/repository.js'
import type { ToolAdmissionRepository } from '../src/host/storage/repository.js'
import { configKey } from '../src/host/storage/schema.js'
import type { ConfigRecord, ToolAdmissionTable } from '../src/host/storage/schema.js'
import { Registry, RegistryError, WouldBreakError } from '../src/host/registry.js'
import type {
  DirtyState,
  LockParams,
  ProviderPayload,
  RegistryChange,
} from '../src/host/registry.js'
import type { EdgeState, Mode } from '../src/shared/types.js'

/** 直接往库里种一条配置行：坏图没法再通过 API 造出来，只能用"旧数据"复现。 */
function recordOf(
  group: string,
  name: string,
  mode: Mode = 'blacklist',
  source = 'registrant',
): ConfigRecord {
  return { group, name, mode, candidates: [], prompt: '', source }
}

/** 脏覆盖明细的期望值；只写关心的那几项，其余按"没有覆盖"。 */
function dirtyOf(
  present: boolean,
  applied: boolean,
  extra: Partial<DirtyState> = {},
): DirtyState {
  return { present, applied, refs: [], edges: [], mode: false, prompt: false, ...extra }
}

interface Rig {
  readonly registry: Registry
  readonly repo: ToolAdmissionRepository
  readonly changes: RegistryChange[]
}

/** 建一套"内存持久化 + 记录事件的 ctx"的注册表；用户组由 open 自动补建。 */
async function rig(): Promise<Rig> {
  const repo = createRepository(new MemoryPersistence(), { degraded: false })
  const changes: RegistryChange[] = []
  const registry = await Registry.open(repo, {
    emit: (event, change) => {
      assert.equal(event, 'tool-admission/changed')
      changes.push(change)
    },
  })
  return { registry, repo, changes }
}

/** 建一个外部组并加一条配置，返回组句柄。 */
async function externalConfig(
  registry: Registry,
  group: string,
  name: string,
  draft: {
    mode?: Mode
    edges?: Record<string, EdgeState>
    refs?: string[]
    message?: string
  } = {},
): Promise<void> {
  const handle = await registry.registerGroup({ id: group })
  await handle.addConfig({ name, ...draft })
}

test('激活与不工作：只有既激活又在工作的组参与拦截', async () => {
  const { registry } = await rig()
  await externalConfig(registry, 'board', '只读', {
    mode: 'blacklist',
    edges: { shell: 'exclude' },
    message: '不许 shell',
  })
  await registry.setActive({ group: 'board', config: '只读' })

  assert.deepEqual(registry.evaluate(undefined, 'shell'), [
    { config: 'board/只读', message: '不许 shell' },
  ])
  // 黑名单下没提到的工具默认放行。
  assert.deepEqual(registry.evaluate(undefined, 'browser'), [])

  await registry.setWorking({ group: 'board', working: false })
  assert.deepEqual(registry.evaluate(undefined, 'shell'), [])
  assert.deepEqual(
    registry.activeConfigs().map((active) => [active.group, active.config.key, active.working]),
    [['board', 'board/只读', false]],
  )
})

test('会话覆盖：会话选择优先，取消后回落组默认', async () => {
  const { registry } = await rig()
  const board = await registry.registerGroup({ id: 'board' })
  await board.addConfig({ name: 'readonly', mode: 'blacklist', edges: { shell: 'exclude' }, message: 'A' })
  await board.addConfig({ name: 'write', mode: 'blacklist', edges: { browser: 'exclude' }, message: 'B' })

  await registry.setActive({ group: 'board', config: 'readonly' })
  await registry.setActive({ session: 's1', group: 'board', config: 'write' })

  assert.deepEqual(registry.evaluate('s1', 'shell'), [])
  assert.deepEqual(registry.evaluate('s1', 'browser'), [{ config: 'board/write', message: 'B' }])
  assert.deepEqual(registry.evaluate(undefined, 'shell'), [
    { config: 'board/readonly', message: 'A' },
  ])
  assert.equal(registry.activeConfigs('s1')[0]?.config.key, 'board/write')

  // 取消该会话的选择 → 回落组默认。
  await registry.setActive({ session: 's1', group: 'board', config: null })
  assert.equal(registry.activeConfigs('s1')[0]?.config.key, 'board/readonly')
})

test('锁与脏数据：锁住时脏行仍在库里但不生效，解锁自动恢复', async () => {
  const { registry, repo } = await rig()
  await externalConfig(registry, 'mod', 'rules', {
    mode: 'blacklist',
    edges: { shell: 'exclude' },
    message: '基线拒绝',
  })
  await registry.setActive({ group: 'mod', config: 'rules' })
  assert.deepEqual(registry.dirtyState({ group: 'mod', config: 'rules' }), dirtyOf(false, false))

  await registry.setEdge({ group: 'mod', config: 'rules', tool: 'shell', state: 'include' })
  assert.deepEqual(
    registry.dirtyState({ group: 'mod', config: 'rules' }),
    dirtyOf(true, true, { edges: ['shell'] }),
  )
  assert.deepEqual(registry.evaluate(undefined, 'shell'), [])

  await registry.lock({ group: 'mod', editable: false })
  assert.deepEqual(
    registry.dirtyState({ group: 'mod', config: 'rules' }),
    dirtyOf(true, false, { edges: ['shell'] }),
  )
  // 脏行没有被锁"吃掉"，只是不参与解析。
  assert.equal(repo.listDirty(configKey('mod', 'rules')).edges.length, 1)
  assert.deepEqual(registry.evaluate(undefined, 'shell'), [
    { config: 'mod/rules', message: '基线拒绝' },
  ])

  await registry.lock({ group: 'mod', editable: true })
  assert.deepEqual(registry.evaluate(undefined, 'shell'), [])
  assert.deepEqual(
    registry.dirtyState({ group: 'mod', config: 'rules' }),
    dirtyOf(true, true, { edges: ['shell'] }),
  )
})

test('重置：清四类脏数据回基线，锁不挡重置', async () => {
  const { registry, repo } = await rig()
  await externalConfig(registry, 'lib', 'base', { mode: 'blacklist' })
  await externalConfig(registry, 'mod', 'rules', {
    mode: 'blacklist',
    edges: { shell: 'exclude', browser: 'exclude' },
    message: '基线话术',
  })
  await registry.setActive({ group: 'mod', config: 'rules' })

  await registry.setEdge({ group: 'mod', config: 'rules', tool: 'shell', state: 'include' })
  await registry.setRef({ group: 'mod', config: 'rules', ref: 'lib/base', included: true })
  await registry.setMode({ group: 'mod', config: 'rules', mode: 'whitelist' })
  await registry.setPrompt({ group: 'mod', config: 'rules', prompt: '改过的话术' })
  assert.deepEqual(
    registry.dirtyState({ group: 'mod', config: 'rules' }),
    dirtyOf(true, true, {
      edges: ['shell'],
      refs: ['lib/base'],
      mode: true,
      prompt: true,
    }),
  )
  assert.deepEqual([...registry.resolveScope('mod/rules')], ['mod/rules', 'lib/base'])

  // 锁住不影响重置：撤回自己的改动不是改注册方的定义。
  await registry.lock({ group: 'mod', editable: false })
  await registry.resetConfig({ group: 'mod', config: 'rules' })

  assert.deepEqual(registry.dirtyState({ group: 'mod', config: 'rules' }), dirtyOf(false, false))
  assert.deepEqual(repo.listDirty(configKey('mod', 'rules')), { edges: [], refs: [] })
  assert.equal(repo.getDirtyConfig(configKey('mod', 'rules')), undefined)

  const resolved = registry.activeConfigs()[0]
  assert.equal(resolved?.config.mode, 'blacklist')
  assert.deepEqual(resolved?.config.edges, new Map<string, EdgeState>([
    ['browser', 'exclude'],
    ['shell', 'exclude'],
  ]))
  // 引用是用户后来加的覆盖，重置后回到基线（注册方没声明引用）。
  assert.deepEqual(resolved?.config.refs, [])
  assert.deepEqual(registry.resolveScope('mod/rules'), new Set(['mod/rules']))
  assert.deepEqual(registry.evaluate(undefined, 'shell'), [
    { config: 'mod/rules', message: '基线话术' },
  ])
})

test('候选：只有用户配置里 listed 为真的才进列表', async () => {
  const { registry } = await rig()
  await registry.userGroup().addConfig({ name: '只读', mode: 'blacklist', listed: true })
  await registry.userGroup().addConfig({ name: '不列出', mode: 'blacklist', listed: false })
  await registry.userGroup().addConfig({ name: '卡级/实现', mode: 'blacklist', listed: true })
  // 外部配置没有候选，即使同名字也不行。
  await externalConfig(registry, 'mod', 'api', { mode: 'blacklist' })

  const candidates = registry.candidates()
  assert.deepEqual(
    candidates.map((candidate) => candidate.name).sort(),
    ['卡级/实现', '只读'].sort(),
  )
  for (const candidate of candidates) {
    assert.equal(candidate.group, 'user')
    assert.equal(candidate.display, candidate.name)
  }
})

test('跨组引用参与求值，resolveScope 返回可读名', async () => {
  const { registry } = await rig()
  await externalConfig(registry, 'lib', 'inner', {
    mode: 'blacklist',
    edges: { shell: 'exclude' },
  })
  await externalConfig(registry, 'app', 'root', {
    mode: 'blacklist',
    refs: ['lib/inner'],
  })
  await registry.setActive({ group: 'app', config: 'root' })

  // 根没有自己的边，引用里的排除在层 1 生效。
  assert.deepEqual(registry.evaluate(undefined, 'shell'), [{ config: 'app/root' }])
  assert.deepEqual(registry.resolveScope('app/root'), new Set(['app/root', 'lib/inner']))
  // 悬空引用不是错误，也不进作用域。
  assert.deepEqual([...registry.resolveScope('lib/inner')], ['lib/inner'])
})

test('责任链不短路：每个拦下的配置各报一条', async () => {
  const { registry } = await rig()
  await externalConfig(registry, 'g1', 'c1', {
    mode: 'blacklist',
    edges: { shell: 'exclude' },
    message: '第一层',
  })
  await externalConfig(registry, 'g2', 'c2', {
    mode: 'blacklist',
    edges: { shell: 'exclude' },
    message: '第二层',
  })
  await registry.setActive({ group: 'g1', config: 'c1' })
  await registry.setActive({ group: 'g2', config: 'c2' })

  assert.deepEqual(registry.evaluate(undefined, 'shell'), [
    { config: 'g1/c1', message: '第一层' },
    { config: 'g2/c2', message: '第二层' },
  ])

  await registry.setWorking({ group: 'g2', working: false })
  assert.deepEqual(registry.evaluate(undefined, 'shell'), [{ config: 'g1/c1', message: '第一层' }])
})

test('坏图只影响自己：成环的配置不表态，别的配置照常', async () => {
  // 坏图不能从 API 造出来（会被拒），只能用"旧数据"直接种进库再打开。
  const repo = createRepository(new MemoryPersistence(), { degraded: false })
  await repo.putGroup({ id: 'g1', display: {}, owner: 'registrant', editable: true, working: true })
  await repo.putConfig(recordOf('g1', 'cycle'))
  await repo.putRef(configKey('g1', 'cycle'), configKey('g1', 'cycle'))
  const registry = await Registry.open(repo)

  await externalConfig(registry, 'g2', 'ok', {
    mode: 'blacklist',
    edges: { shell: 'exclude' },
    message: '照常',
  })
  await registry.setActive({ group: 'g1', config: 'cycle' })
  await registry.setActive({ group: 'g2', config: 'ok' })

  assert.deepEqual(registry.evaluate(undefined, 'shell'), [
    { config: 'g2/ok', message: '照常' },
  ])
})

test('provider：整组合并基线、保留脏数据、非法名整组拒收', async () => {
  const { registry, repo } = await rig()
  const mcp = await registry.registerGroup({ id: 'mcp' })
  await mcp.addConfig({ name: 'keep', mode: 'blacklist' })

  const firstPayload: ProviderPayload = {
    group: 'mcp',
    configs: [
      { name: 'tools', edges: { shell: 'exclude' }, refs: [] },
      { name: 'api\\v1', edges: { browser: 'include' } },
    ],
  }
  await registry.registerProvider({ name: 'mcp', provide: () => firstPayload })
  // 名字按同一套规则规范化：`api\v1` 落成 `api/v1`。
  assert.equal(repo.getConfig('mcp', 'api/v1')?.mode, 'whitelist')
  assert.equal(repo.getConfig('mcp', 'tools')?.source, 'provider')

  await registry.setActive({ group: 'mcp', config: 'tools' })
  assert.deepEqual(registry.evaluate(undefined, 'shell'), [{ config: 'mcp/tools' }])

  // 用户改过的那条脏数据在 provider 再提交后仍然生效。
  await registry.setEdge({ group: 'mcp', config: 'tools', tool: 'shell', state: 'include' })
  assert.deepEqual(registry.evaluate(undefined, 'shell'), [])

  await registry.registerProvider({
    name: 'mcp',
    provide: () => ({
      configs: [{ name: 'tools', edges: { browser: 'exclude' } }],
    }),
  })
  // 完整替换：没提到的 shell 从基线消失，但脏覆盖还在，所以 shell 仍放行。
  assert.deepEqual(
    repo.listEdges(configKey('mcp', 'tools')).map((edge) => [edge.tool, edge.state]),
    [['browser', 'exclude']],
  )
  assert.deepEqual(registry.evaluate(undefined, 'shell'), [])
  assert.deepEqual(registry.evaluate(undefined, 'browser'), [{ config: 'mcp/tools' }])
  assert.deepEqual(
    registry.dirtyState({ group: 'mcp', config: 'tools' }),
    dirtyOf(true, true, { edges: ['shell'] }),
  )

  const before = repo.listConfigs().length
  await assert.rejects(
    registry.registerProvider({
      name: 'mcp',
      provide: () => ({ configs: [{ name: 'a/b/c' }] }),
    }),
    /配置名非法/,
  )
  assert.equal(repo.listConfigs().length, before, '非法名不许半截落库')
})

test('provider：形状非法、组名不符、抛错都整组拒收', async () => {
  const { registry, repo } = await rig()
  await registry.registerGroup({ id: 'mcp' })
  const before = repo.listConfigs().length

  await assert.rejects(
    registry.registerProvider({
      name: 'mcp',
      provide: () => ({ configs: 'nope' } as unknown as { configs: [] }),
    }),
    /configs 必须是数组/,
  )
  await assert.rejects(
    registry.registerProvider({
      name: 'mcp',
      provide: () => ({ group: 'other', configs: [] }),
    }),
    /必须与注册名一致/,
  )
  await assert.rejects(
    registry.registerProvider({
      name: 'mcp',
      provide: () => ({
        configs: [
          { name: 'ok' },
          { name: 'bad', edges: { shell: 'maybe' } as unknown as Record<string, EdgeState> },
        ],
      }),
    }),
    /工具边状态非法/,
  )
  await assert.rejects(
    registry.registerProvider({
      name: 'mcp',
      provide: () => ({ configs: [{ name: 'ok', refs: ['not-a-ref'] }] }),
    }),
    /引用必须是/,
  )
  await assert.rejects(
    registry.registerProvider({
      name: 'mcp',
      provide: () => ({ configs: [{ name: 'dup' }, { name: 'dup' }] }),
    }),
    /配置名重复/,
  )
  await assert.rejects(
    registry.registerProvider({
      name: 'mcp',
      provide: () => {
        throw new Error('source down')
      },
    }),
    /source down/,
  )
  await assert.rejects(
    registry.registerProvider({ name: 'nope', provide: () => ({ configs: [] }) }),
    /组不存在/,
  )
  // 全部失败都不该留下半截配置。
  assert.equal(repo.listConfigs().length, before)
})

test('provider 不再给的旧配置保留、不自动激活', async () => {
  const { registry, repo } = await rig()
  await registry.registerGroup({ id: 'mcp' })
  await registry.registerProvider({
    name: 'mcp',
    provide: () => ({ configs: [{ name: 'old' }, { name: 'stay' }] }),
  })
  await registry.registerProvider({
    name: 'mcp',
    provide: () => ({ configs: [{ name: 'stay' }] }),
  })

  assert.equal(repo.getConfig('mcp', 'old')?.name, 'old')
  assert.equal(repo.getConfig('mcp', 'stay')?.name, 'stay')
  assert.deepEqual(registry.activeConfigs(), [])
})

test('用户配置：改动直接写自身，不产生脏数据', async () => {
  const { registry, repo } = await rig()
  await registry.userGroup().addConfig({
    name: 'mine',
    mode: 'blacklist',
    edges: { shell: 'exclude' },
    listed: true,
  })
  await registry.setActive({ group: 'user', config: 'mine' })

  await registry.setEdge({ group: 'user', config: 'mine', tool: 'browser', state: 'exclude' })
  await registry.setMode({ group: 'user', config: 'mine', mode: 'whitelist' })
  await registry.setPrompt({ group: 'user', config: 'mine', prompt: '自己的话术' })

  assert.deepEqual(
    registry.dirtyState({ group: 'user', config: 'mine' }),
    dirtyOf(false, false),
  )
  assert.deepEqual(repo.listDirty(configKey('user', 'mine')), { edges: [], refs: [] })
  assert.deepEqual(
    repo.listEdges(configKey('user', 'mine')).map((edge) => [edge.tool, edge.state]),
    [
      ['browser', 'exclude'],
      ['shell', 'exclude'],
    ],
  )
  assert.equal(repo.getConfig('user', 'mine')?.mode, 'whitelist')
  assert.equal(repo.getConfig('user', 'mine')?.prompt, '自己的话术')
  assert.deepEqual(registry.candidates().map((candidate) => candidate.name), ['mine'])
})

test('锁拒绝内容编辑，但不挡激活、在工作与重置', async () => {
  const { registry } = await rig()
  await externalConfig(registry, 'mod', 'rules', {
    mode: 'blacklist',
    edges: { shell: 'exclude' },
  })
  await registry.setEdge({ group: 'mod', config: 'rules', tool: 'shell', state: 'include' })
  await registry.lock({ group: 'mod', editable: false })

  await assert.rejects(
    registry.setEdge({ group: 'mod', config: 'rules', tool: 'browser', state: 'exclude' }),
    /锁住/,
  )
  await assert.rejects(
    registry.setRef({ group: 'mod', config: 'rules', ref: 'mod/rules', included: true }),
    /锁住/,
  )
  await assert.rejects(
    registry.setMode({ group: 'mod', config: 'rules', mode: 'whitelist' }),
    /锁住/,
  )
  await assert.rejects(
    registry.setPrompt({ group: 'mod', config: 'rules', prompt: 'x' }),
    /锁住/,
  )

  // 这些不是"改内容"，锁不该挡。
  await registry.setActive({ group: 'mod', config: 'rules' })
  await registry.setWorking({ group: 'mod', working: true })
  await registry.resetConfig({ group: 'mod', config: 'rules' })
  assert.deepEqual(registry.dirtyState({ group: 'mod', config: 'rules' }), dirtyOf(false, false))

  // 锁只支持组级，传 config 直接拒；用户组不能锁。
  await assert.rejects(
    registry.lock({ group: 'mod', editable: true, config: 'rules' } as unknown as LockParams),
    /不接受 config/,
  )
  await assert.rejects(registry.userGroup().lock(false), /不能锁/)
})

test('配置锁：声明后脏层不生效、四类内容编辑被拒，但不挡重置与单条撤回', async () => {
  const { registry, changes } = await rig()
  await externalConfig(registry, 'lib', 'base', { mode: 'blacklist' })
  await externalConfig(registry, 'mod', 'rules', {
    mode: 'blacklist',
    edges: { shell: 'exclude' },
  })
  await registry.setEdge({ group: 'mod', config: 'rules', tool: 'shell', state: 'include' })
  await registry.setRef({ group: 'mod', config: 'rules', ref: 'lib/base', included: true })
  await registry.setMode({ group: 'mod', config: 'rules', mode: 'whitelist' })
  await registry.setPrompt({ group: 'mod', config: 'rules', prompt: '改过' })
  await registry.setActive({ group: 'mod', config: 'rules' })

  // 同名 addConfig 不改内容，但锁声明"声明即事实"。
  await registry.addConfig({ group: 'mod', name: 'rules', message: '不该写进去', locked: true })
  assert.deepEqual(changes.at(-1), {
    kind: 'locked',
    group: 'mod',
    config: 'mod/rules',
    sourceLocked: true,
  })
  const [view] = registry.listConfigs('mod')
  assert.equal(view?.locked, true)
  assert.equal(view?.lockedBySource, true)
  // 脏行还在（present），但锁住时回基线（applied 为假）。
  assert.equal(view?.mode, 'blacklist')
  assert.deepEqual(view?.edges, [{ tool: 'shell', state: 'exclude' }])
  assert.deepEqual(view?.refs, [])
  assert.equal(view?.prompt, '')
  assert.deepEqual(
    view?.dirty,
    dirtyOf(true, false, { edges: ['shell'], refs: ['lib/base'], mode: true, prompt: true }),
  )
  assert.deepEqual(registry.evaluate(undefined, 'shell'), [{ config: 'mod/rules' }])

  const rejected = (error: unknown) =>
    error instanceof RegistryError && error.kind === 'locked' && /来源锁定/.test(error.message)
  await assert.rejects(
    registry.setEdge({ group: 'mod', config: 'rules', tool: 'browser', state: 'include' }),
    rejected,
  )
  await assert.rejects(
    registry.setRef({ group: 'mod', config: 'rules', ref: 'lib/base', included: false }),
    rejected,
  )
  await assert.rejects(
    registry.setMode({ group: 'mod', config: 'rules', mode: 'blacklist' }),
    rejected,
  )
  await assert.rejects(
    registry.setPrompt({ group: 'mod', config: 'rules', prompt: 'x' }),
    rejected,
  )

  // 撤回自己的改动不是改内容：锁不挡单条撤回，也不挡重置。
  await registry.clearEdgeOverride({ group: 'mod', name: 'rules', tool: 'shell' })
  await registry.clearRefOverride({ group: 'mod', name: 'rules', ref: 'lib/base' })
  assert.deepEqual(
    registry.dirtyState({ group: 'mod', config: 'rules' }),
    dirtyOf(true, false, { mode: true, prompt: true }),
  )
  await registry.resetConfig({ group: 'mod', config: 'rules' })
  assert.deepEqual(registry.dirtyState({ group: 'mod', config: 'rules' }), dirtyOf(false, false))

  // 注册方下次提交说"不锁"，内容编辑立刻恢复。
  await registry.addConfig({ group: 'mod', name: 'rules', locked: false })
  assert.equal(registry.listConfigs('mod')[0]?.lockedBySource, false)
  await registry.setEdge({ group: 'mod', config: 'rules', tool: 'browser', state: 'include' })
  assert.deepEqual(registry.listConfigs('mod')[0]?.edges, [
    { tool: 'browser', state: 'include' },
    { tool: 'shell', state: 'exclude' },
  ])
})

test('配置锁：只存内存，不写 configs 表，重开注册表即消失', async () => {
  const persistence = new MemoryPersistence()
  const repo = createRepository(persistence, { degraded: false })
  const registry = await Registry.open(repo)
  const mod = await registry.registerGroup({ id: 'mod' })
  await mod.addConfig({ name: 'rules', locked: true })
  assert.equal(registry.listConfigs('mod')[0]?.lockedBySource, true)

  // 锁不在配置行里（schema 也不允许它落库，所以行上连字段都没有）。
  const row = repo.getConfig('mod', 'rules') as unknown as Record<string, unknown>
  assert.equal('locked' in row, false)
  assert.equal('lockedBySource' in row, false)

  // 换一个 Repository 读同一份存储 = 进程重启：锁不在了，等注册方重新声明。
  const reopened = await Registry.open(createRepository(persistence, { degraded: false }))
  assert.equal(reopened.listConfigs('mod')[0]?.lockedBySource, false)
  assert.equal(reopened.listConfigs('mod')[0]?.locked, false)
})

test('配置锁：用户组声明 locked 直接拒（invalid），不静默忽略', async () => {
  const { registry } = await rig()
  await assert.rejects(
    registry.userGroup().addConfig({ name: 'mine', locked: true }),
    (error: unknown) =>
      error instanceof RegistryError && error.kind === 'invalid' && /来源锁/.test(error.message),
  )
  assert.deepEqual(registry.listConfigs('user'), [])
})

test('配置锁：provider 整组提交重建锁集合，没声明的旧配置顺带解锁', async () => {
  const { registry } = await rig()
  const mcp = await registry.registerGroup({ id: 'mcp' })
  await mcp.addConfig({ name: 'local', mode: 'blacklist' })

  const lockedOf = (group: string) =>
    Object.fromEntries(
      registry.listConfigs(group).map((view) => [view.key, view.lockedBySource]),
    )

  // 首次提交：a 锁住，b 没声明 = 不锁。
  await registry.registerProvider({
    name: 'mcp',
    provide: () => ({ configs: [{ name: 'a', locked: true }, { name: 'b' }] }),
  })
  assert.deepEqual(lockedOf('mcp'), { 'mcp/a': true, 'mcp/b': false, 'mcp/local': false })
  await assert.rejects(
    registry.setEdge({ group: 'mcp', config: 'a', tool: 'shell', state: 'exclude' }),
    /来源锁定/,
  )

  // 再次提交：a 不再声明 → 解锁；b 声明 → 锁上。整组快照语义。
  await registry.registerProvider({
    name: 'mcp',
    provide: () => ({ configs: [{ name: 'a' }, { name: 'b', locked: true }] }),
  })
  assert.deepEqual(lockedOf('mcp'), { 'mcp/a': false, 'mcp/b': true, 'mcp/local': false })
  await registry.setEdge({ group: 'mcp', config: 'a', tool: 'shell', state: 'exclude' })
  await assert.rejects(
    registry.setEdge({ group: 'mcp', config: 'b', tool: 'shell', state: 'exclude' }),
    /来源锁定/,
  )

  // 第三次提交不再给 a：配置按既有语义保留，但它也不再被 provider 声明锁住。
  await registry.registerProvider({
    name: 'mcp',
    provide: () => ({ configs: [{ name: 'b', locked: true }] }),
  })
  assert.deepEqual(lockedOf('mcp'), { 'mcp/a': false, 'mcp/b': true, 'mcp/local': false })
  await registry.setEdge({ group: 'mcp', config: 'a', tool: 'browser', state: 'exclude' })
})

test('注册：保留 id、重名、句柄与 addConfig 的 no-op', async () => {
  const { registry, repo } = await rig()
  await assert.rejects(registry.registerGroup({ id: 'user' }), /保留名/)
  await assert.rejects(registry.registerGroup({ id: 'a/b' }), /分隔符/)

  const handle = await registry.registerGroup({ id: 'mcp', display: { zh: 'MCP 组' } })
  assert.equal(handle.id, 'mcp')
  await handle.addConfig({ name: 'tools', mode: 'blacklist' })
  assert.equal(repo.getConfig('mcp', 'tools')?.name, 'tools')
  await assert.rejects(handle.addConfig({ name: 'a//b' }), /配置名非法/)
  await assert.rejects(registry.addConfig({ group: 'nope', name: 'x' }), /组不存在/)

  // 同名再建：保留原样、成功返回。
  const before = repo.listConfigs().length
  await registry.addConfig({ group: 'mcp', name: 'tools', message: '不该写进去' })
  assert.equal(repo.listConfigs().length, before)
  assert.equal(repo.getConfig('mcp', 'tools')?.prompt, '')

  await assert.rejects(registry.registerGroup({ id: 'mcp' }), /已存在/)

  const groups = registry.listGroups()
  assert.deepEqual(groups.map((group) => group.id), ['mcp', 'user'])
  assert.deepEqual(groups[0]?.display, { zh: 'MCP 组' })
  assert.equal(groups[0]?.owner, 'registrant')
  assert.equal(groups[0]?.editable, true)
  assert.equal(groups[0]?.working, true)
  assert.deepEqual(groups[1]?.display, { zh: '用户' })
  assert.equal(groups[1]?.owner, 'user')
})

test('激活快照：带 working 标记、按组 id 排序、没有激活就没有条目', async () => {
  const { registry } = await rig()
  await externalConfig(registry, 'b', 'cfg', { mode: 'whitelist', edges: { shell: 'include' } })
  await externalConfig(registry, 'a', 'cfg', { mode: 'blacklist', edges: { shell: 'exclude' } })
  await registry.setActive({ group: 'b', config: 'cfg' })
  await registry.setActive({ group: 'a', config: 'cfg' })
  await registry.setWorking({ group: 'b', working: false })

  const active = registry.activeConfigs()
  assert.deepEqual(active.map((item) => [item.group, item.config.key, item.working]), [
    ['a', 'a/cfg', true],
    ['b', 'b/cfg', false],
  ])
  assert.equal(active[0]?.config.mode, 'blacklist')
  assert.deepEqual(active[0]?.config.edges, new Map<string, EdgeState>([['shell', 'exclude']]))
  assert.deepEqual(active[1]?.config.edges, new Map<string, EdgeState>([['shell', 'include']]))

  await registry.setActive({ group: 'a', config: null })
  assert.deepEqual(registry.activeConfigs().map((item) => item.group), ['b'])
})

test('话术缺省：没写就不带 message，纯空白也算没写', async () => {
  const { registry } = await rig()
  const group = await registry.registerGroup({ id: 'g' })
  await group.addConfig({ name: 'silent', mode: 'blacklist', edges: { shell: 'exclude' } })
  await group.addConfig({
    name: 'blank',
    mode: 'blacklist',
    edges: { shell: 'exclude' },
    message: '   ',
  })
  await registry.setActive({ group: 'g', config: 'silent' })

  const [first] = registry.evaluate(undefined, 'shell')
  assert.deepEqual(first, { config: 'g/silent' })
  assert.equal(first !== undefined && 'message' in first, false)

  await registry.setActive({ group: 'g', config: 'blank' })
  const [second] = registry.evaluate(undefined, 'shell')
  assert.deepEqual(second, { config: 'g/blank' })
})

test('读取失败方向：未知配置返回空集合/无脏状态，不抛错', async () => {
  const { registry } = await rig()
  assert.deepEqual(registry.resolveScope('nope/x'), new Set())
  assert.deepEqual(registry.resolveScope('missing'), new Set())
  assert.deepEqual(
    registry.dirtyState({ group: 'nope', config: 'x' }),
    dirtyOf(false, false),
  )
  assert.deepEqual(registry.evaluate(undefined, 'shell'), [])
  assert.deepEqual(registry.candidates(), [])
})

test('无关 = 没改过：setEdge(unset) 删掉脏行回基线，setRef(false) 撤不掉基线引用', async () => {
  const { registry, repo } = await rig()
  await externalConfig(registry, 'lib', 'deny', {
    mode: 'blacklist',
    edges: { browser: 'exclude' },
  })
  await externalConfig(registry, 'mod', 'rules', {
    mode: 'whitelist',
    edges: { shell: 'include' },
  })
  await externalConfig(registry, 'app', 'root', { mode: 'blacklist', refs: ['lib/deny'] })
  await registry.setActive({ group: 'mod', config: 'rules' })

  assert.deepEqual(registry.evaluate(undefined, 'shell'), [])
  // 先把基线 include 改成排除（覆盖），再点「无关」= 删掉覆盖 → 回到基线 include。
  await registry.setEdge({ group: 'mod', config: 'rules', tool: 'shell', state: 'exclude' })
  assert.deepEqual(registry.evaluate(undefined, 'shell'), [{ config: 'mod/rules' }])
  await registry.setEdge({ group: 'mod', config: 'rules', tool: 'shell', state: 'unset' })
  assert.deepEqual(repo.listDirty(configKey('mod', 'rules')).edges, [])
  assert.deepEqual(registry.evaluate(undefined, 'shell'), [])

  // 基线没有的边写「无关」是 no-op：没有脏行可删。
  await registry.setEdge({ group: 'mod', config: 'rules', tool: 'browser', state: 'unset' })
  assert.deepEqual(repo.listDirty(configKey('mod', 'rules')).edges, [])

  await registry.setActive({ group: 'mod', config: null })
  await registry.setActive({ group: 'app', config: 'root' })
  assert.deepEqual(registry.evaluate(undefined, 'browser'), [{ config: 'app/root' }])
  // 基线引用撤不掉：included:false 只删"用户加的引用"，这里没有脏行，是 no-op。
  await registry.setRef({ group: 'app', config: 'root', ref: 'lib/deny', included: false })
  assert.deepEqual(repo.listDirty(configKey('app', 'root')).refs, [])
  assert.deepEqual(registry.evaluate(undefined, 'browser'), [{ config: 'app/root' }])
  // 用户加的那条（哪怕值和基线一样）能撤回；基线引用本身还在。
  await registry.setRef({ group: 'app', config: 'root', ref: 'lib/deny', included: true })
  assert.deepEqual(
    repo.listDirty(configKey('app', 'root')).refs.map((ref) => [ref.ref, ref.included]),
    [[configKey('lib', 'deny'), true]],
  )
  await registry.setRef({ group: 'app', config: 'root', ref: 'lib/deny', included: false })
  assert.deepEqual(repo.listDirty(configKey('app', 'root')).refs, [])
  assert.deepEqual(registry.evaluate(undefined, 'browser'), [{ config: 'app/root' }])
})

test('旧数据：脏表里的墓碑读入时当没改过，并在 ready 里清掉', async () => {
  const persistence = new MemoryPersistence()
  const repo = createRepository(persistence, { degraded: false })
  await repo.putGroup({ id: 'mod', display: {}, owner: 'registrant', editable: true, working: true })
  await repo.putConfig(recordOf('mod', 'rules'))
  await repo.putEdge(configKey('mod', 'rules'), 'shell', 'include')
  await repo.putRef(configKey('mod', 'rules'), configKey('mod', 'other'))
  // 旧库才有的两块墓碑：新写入路径不会再产生它们。
  await repo.putDirtyEdge(configKey('mod', 'rules'), 'shell', 'unset')
  await repo.putDirtyRef(configKey('mod', 'rules'), configKey('mod', 'other'), false)

  const registry = await Registry.open(repo)
  // 读入时当"没改过"：基线照旧生效，脏状态是空的。
  assert.deepEqual(registry.dirtyState({ group: 'mod', config: 'rules' }), dirtyOf(false, false))
  const [view] = registry.listConfigs('mod')
  assert.deepEqual(view?.edges, [{ tool: 'shell', state: 'include' }])
  assert.deepEqual(view?.refs, ['mod/other'])
  // ready 里尽力清掉：脏表不再有这两行（失败也不影响启动，所以这里只断言结果）。
  assert.deepEqual(repo.listDirty(configKey('mod', 'rules')), { edges: [], refs: [] })
})

test('事件：每次成功写一条，幂等 no-op 不发', async () => {
  const { registry, changes } = await rig()

  const handle = await registry.registerGroup({ id: 'g' })
  await handle.addConfig({ name: 'c', mode: 'blacklist', edges: { shell: 'exclude' } })
  await handle.addConfig({ name: 'c' })
  await handle.lock(false)
  await registry.setWorking({ group: 'g', working: false })
  await registry.setActive({ group: 'g', config: 'c' })
  await registry.setActive({ group: 'g', config: 'c' })
  await handle.lock(true)
  await registry.setEdge({ group: 'g', config: 'c', tool: 'browser', state: 'include' })
  await registry.resetConfig({ group: 'g', config: 'c' })
  await registry.resetConfig({ group: 'g', config: 'c' })
  await registry.registerProvider({
    name: 'g',
    provide: () => ({ configs: [{ name: 'p' }] }),
  })
  await registry.setActive({ group: 'g', config: null })

  assert.deepEqual(changes.map((change) => change.kind), [
    'group-registered',
    'config-added',
    'locked',
    'working-changed',
    'activated',
    'locked',
    'config-edited',
    'config-reset',
    'provider-registered',
    'activated',
  ])
  assert.deepEqual(changes[0], { kind: 'group-registered', group: 'g' })
  assert.deepEqual(changes[1], { kind: 'config-added', group: 'g', config: 'g/c' })
  assert.deepEqual(changes[2], { kind: 'locked', group: 'g', editable: false })
  assert.deepEqual(changes[3], { kind: 'working-changed', group: 'g', working: false })
  assert.deepEqual(changes[4], { kind: 'activated', group: 'g', config: 'g/c' })
  assert.deepEqual(changes[6], {
    kind: 'config-edited',
    group: 'g',
    config: 'g/c',
    field: 'edges',
    target: 'browser',
  })
  assert.deepEqual(changes[7], { kind: 'config-reset', group: 'g', config: 'g/c' })
  assert.deepEqual(changes[8], { kind: 'provider-registered', group: 'g', count: 1 })
  assert.deepEqual(changes[9], { kind: 'activated', group: 'g' })
})

test('事件：没有 ctx 时写操作照常成功', async () => {
  const repo = createRepository(new MemoryPersistence(), { degraded: false })
  const registry = await Registry.open(repo)
  const handle = await registry.registerGroup({ id: 'g' })
  await handle.addConfig({ name: 'c', mode: 'blacklist', edges: { shell: 'exclude' } })
  await registry.setActive({ group: 'g', config: 'c' })
  assert.deepEqual(registry.evaluate(undefined, 'shell'), [{ config: 'g/c' }])
})

test('编辑：同值重复写是 no-op，「无关」是撤回而不是写墓碑', async () => {
  const { registry, repo, changes } = await rig()
  await externalConfig(registry, 'mod', 'rules', {
    mode: 'blacklist',
    edges: { shell: 'exclude' },
  })
  await registry.setEdge({ group: 'mod', config: 'rules', tool: 'shell', state: 'include' })
  const afterFirst = changes.length
  await registry.setEdge({ group: 'mod', config: 'rules', tool: 'shell', state: 'include' })
  assert.equal(changes.length, afterFirst)

  // 没有脏行时「无关」是 no-op：不改库、不发事件（基线没有这条边，本来就没改过）。
  await registry.setEdge({ group: 'mod', config: 'rules', tool: 'browser', state: 'unset' })
  assert.equal(changes.length, afterFirst)
  assert.deepEqual(
    repo.listDirty(configKey('mod', 'rules')).edges.map((edge) => [edge.tool, edge.state]),
    [['shell', 'include']],
  )

  // 有脏行时「无关」= 删掉它，回到基线 exclude（不是写一块 unset 墓碑）。
  await registry.setEdge({ group: 'mod', config: 'rules', tool: 'shell', state: 'unset' })
  assert.deepEqual(repo.listDirty(configKey('mod', 'rules')).edges, [])
  assert.deepEqual(registry.listConfigs('mod')[0]?.edges, [{ tool: 'shell', state: 'exclude' }])

  // 再点一次「无关」仍然是 no-op。
  const afterUnset = changes.length
  await registry.setEdge({ group: 'mod', config: 'rules', tool: 'shell', state: 'unset' })
  assert.equal(changes.length, afterUnset)
})

test('编辑引入成环：抛 WouldBreakError，不落库、不发事件', async () => {
  const { registry, repo, changes } = await rig()
  const app = await registry.registerGroup({ id: 'app' })
  await app.addConfig({ name: 'a', mode: 'blacklist' })
  await app.addConfig({ name: 'b', mode: 'blacklist', refs: ['app/a'] })
  const before = changes.length

  await assert.rejects(
    registry.setRef({ group: 'app', config: 'a', ref: 'app/b', included: true }),
    (error: unknown) => {
      assert.ok(error instanceof WouldBreakError)
      assert.equal(error.kind, 'would-break')
      assert.equal(error.reason, 'cycle')
      // 归因到被编辑的那条配置，环本身给出完整行走。
      assert.equal(error.config, 'app/a')
      assert.deepEqual(error.conflict.cycle, ['app/a', 'app/b', 'app/a'])
      return true
    },
  )

  assert.equal(changes.length, before)
  assert.deepEqual(repo.listDirty(configKey('app', 'a')).refs, [])
  assert.deepEqual(repo.listRefs(configKey('app', 'a')), [])
})

test('已坏的图允许继续编辑：部分修复与完全修复都放行', async () => {
  const repo = createRepository(new MemoryPersistence(), { degraded: false })
  // 用户配置：它们改的就是自己的基线，所以能真删引用（外部配置的基线引用撤不掉）。
  await repo.putConfig(recordOf('user', 'a', 'blacklist', 'user'))
  await repo.putConfig(recordOf('user', 'b', 'blacklist', 'user'))
  await repo.putConfig(recordOf('user', 'c', 'blacklist', 'user'))
  await repo.putRef(configKey('user', 'a'), configKey('user', 'b'))
  await repo.putRef(configKey('user', 'b'), configKey('user', 'a'))
  await repo.putRef(configKey('user', 'b'), configKey('user', 'c'))
  await repo.putRef(configKey('user', 'c'), configKey('user', 'b'))
  const registry = await Registry.open(repo)
  await registry.setActive({ group: 'user', config: 'a' })
  assert.deepEqual(registry.evaluate(undefined, 'shell'), [])

  // 部分修复：删 b→a 后 b 仍与 c 成环；编辑前就坏，放行。
  await registry.setRef({ group: 'user', config: 'b', ref: 'user/a', included: false })
  assert.deepEqual([...registry.resolveScope('user/b')].sort(), ['user/b', 'user/c'])

  // 完全修复：删 c→b 后 b→c 仍在，但环已经解开；编辑前仍坏，放行。
  await registry.setRef({ group: 'user', config: 'c', ref: 'user/b', included: false })
  assert.deepEqual([...registry.resolveScope('user/b')].sort(), ['user/b', 'user/c'])

  // 再删 b→c，回到单点作用域。
  await registry.setRef({ group: 'user', config: 'b', ref: 'user/c', included: false })
  assert.deepEqual([...registry.resolveScope('user/b')], ['user/b'])
})

test('上游同层冲突：拒到根上，报层号与两端配置', async () => {
  const { registry, repo } = await rig()
  const lib = await registry.registerGroup({ id: 'lib' })
  const app = await registry.registerGroup({ id: 'app' })
  await lib.addConfig({ name: 'x', mode: 'blacklist' })
  await lib.addConfig({ name: 'y', mode: 'blacklist', edges: { shell: 'include' } })
  await app.addConfig({ name: 'root', mode: 'blacklist', refs: ['lib/x', 'lib/y'] })

  await assert.rejects(
    registry.setEdge({ group: 'lib', config: 'x', tool: 'shell', state: 'exclude' }),
    (error: unknown) => {
      assert.ok(error instanceof WouldBreakError)
      assert.equal(error.reason, 'same-level-conflict')
      assert.equal(error.config, 'lib/x')
      assert.deepEqual(error.conflict, {
        level: 1,
        include: ['lib/y'],
        exclude: ['lib/x'],
      })
      return true
    },
  )
  assert.deepEqual(repo.listDirty(configKey('lib', 'x')).edges, [])
})

test('addConfig 与 provider 引入坏图：整组拒收，不留半截', async () => {
  const { registry, repo } = await rig()
  const app = await registry.registerGroup({ id: 'app' })
  await app.addConfig({ name: 'a', mode: 'blacklist', refs: ['app/b'] })
  const count = repo.listConfigs().length

  await assert.rejects(
    app.addConfig({ name: 'b', mode: 'blacklist', refs: ['app/a'] }),
    (error: unknown) => error instanceof WouldBreakError && error.reason === 'cycle',
  )
  assert.equal(repo.listConfigs().length, count)
  assert.equal(repo.getConfig('app', 'b'), undefined)

  await registry.registerGroup({ id: 'mcp' })
  const beforeProvider = repo.listConfigs().length
  await assert.rejects(
    registry.registerProvider({
      name: 'mcp',
      provide: () => ({
        configs: [
          { name: 'a', refs: ['mcp/b'] },
          { name: 'b', refs: ['mcp/a'] },
        ],
      }),
    }),
    (error: unknown) => error instanceof WouldBreakError && error.reason === 'cycle',
  )
  assert.equal(repo.listConfigs().length, beforeProvider)
})

test('setMode / setPrompt 不参与坏图检查：模式只影响无显式边时的默认', async () => {
  const repo = createRepository(new MemoryPersistence(), { degraded: false })
  await repo.putGroup({ id: 'app', display: {}, owner: 'registrant', editable: true, working: true })
  await repo.putConfig(recordOf('app', 'a'))
  await repo.putConfig(recordOf('app', 'b'))
  await repo.putRef(configKey('app', 'a'), configKey('app', 'b'))
  await repo.putRef(configKey('app', 'b'), configKey('app', 'a'))
  const registry = await Registry.open(repo)

  // 已经成环的图上照常改模式与话术：它们不改图结构，不该被拦。
  await registry.setMode({ group: 'app', config: 'a', mode: 'whitelist' })
  await registry.setPrompt({ group: 'app', config: 'a', prompt: '改个话术' })
  assert.equal(repo.getDirtyConfig(configKey('app', 'a'))?.mode, 'whitelist')
  assert.equal(repo.getDirtyConfig(configKey('app', 'a'))?.prompt, '改个话术')
})

/** 记录"同时在跑的写次数"的端口：串行队列下它应该永远是 1。 */
class ConcurrencyProbe extends MemoryPersistence {
  active = 0
  maxActive = 0

  override async put(table: ToolAdmissionTable, key: string, value: unknown): Promise<void> {
    this.active += 1
    this.maxActive = Math.max(this.maxActive, this.active)
    try {
      await new Promise((resolve) => setTimeout(resolve, 1))
      await super.put(table, key, value)
    } finally {
      this.active -= 1
    }
  }

  override async deleteMany(table: ToolAdmissionTable, keys: readonly string[]): Promise<void> {
    this.active += 1
    this.maxActive = Math.max(this.maxActive, this.active)
    try {
      await new Promise((resolve) => setTimeout(resolve, 1))
      await super.deleteMany(table, keys)
    } finally {
      this.active -= 1
    }
  }
}

test('写队列：并发写串行执行，失败不阻塞后续写', async () => {
  const persistence = new ConcurrencyProbe()
  const repo = createRepository(persistence, { degraded: false })
  const registry = await Registry.open(repo, { emit: () => {} })
  const handle = await registry.registerGroup({ id: 'g' })
  await handle.addConfig({ name: 'c', mode: 'blacklist' })

  await Promise.all([
    registry.setEdge({ group: 'g', config: 'c', tool: 'shell', state: 'exclude' }),
    registry.setEdge({ group: 'g', config: 'c', tool: 'browser', state: 'exclude' }),
    registry.setActive({ group: 'g', config: 'c' }),
    registry.setWorking({ group: 'g', working: true }),
    registry.setPrompt({ group: 'g', config: 'c', prompt: '串行' }),
  ])

  assert.equal(persistence.maxActive, 1)
  assert.deepEqual(
    repo.listDirty(configKey('g', 'c')).edges.map((edge) => [edge.tool, edge.state]),
    [
      ['browser', 'exclude'],
      ['shell', 'exclude'],
    ],
  )
  assert.equal(repo.getDirtyConfig(configKey('g', 'c'))?.prompt, '串行')
  assert.equal(repo.getGroupState('g')?.activeConfig, configKey('g', 'c'))

  // 一次失败不能毒化队列：后面的写照常执行。
  await assert.rejects(
    registry.setEdge({ group: 'g', config: 'c', tool: 'x', state: 'bogus' as unknown as EdgeState }),
    /工具边状态非法/,
  )
  await registry.setEdge({ group: 'g', config: 'c', tool: 'x', state: 'include' })
  assert.equal(repo.listDirty(configKey('g', 'c')).edges.length, 3)
})

test('配置视图：脏层已盖、锁住后回到基线', async () => {
  const { registry } = await rig()
  const lib = await registry.registerGroup({ id: 'lib' })
  await lib.addConfig({ name: 'base', mode: 'blacklist' })
  const mod = await registry.registerGroup({ id: 'mod' })
  await mod.addConfig({
    name: 'rules',
    mode: 'blacklist',
    edges: { shell: 'exclude', browser: 'exclude' },
    message: '基线话术',
  })

  await registry.setEdge({ group: 'mod', config: 'rules', tool: 'shell', state: 'include' })
  await registry.setRef({ group: 'mod', config: 'rules', ref: 'lib/base', included: true })
  await registry.setMode({ group: 'mod', config: 'rules', mode: 'whitelist' })
  await registry.setPrompt({ group: 'mod', config: 'rules', prompt: '改过话术' })

  assert.deepEqual(registry.listConfigs('mod'), [
    {
      key: 'mod/rules',
      group: 'mod',
      name: 'rules',
      display: 'rules',
      mode: 'whitelist',
      locked: false,
      lockedBySource: false,
      edges: [
        { tool: 'browser', state: 'exclude' },
        { tool: 'shell', state: 'include' },
      ],
      refs: ['lib/base'],
      prompt: '改过话术',
      dirty: dirtyOf(true, true, {
        edges: ['shell'],
        refs: ['lib/base'],
        mode: true,
        prompt: true,
      }),
      source: 'registrant',
    },
  ])

  // 锁住：脏行还在（present），但不参与解析（applied 为假），视图回基线。
  await registry.lock({ group: 'mod', editable: false })
  const [locked] = registry.listConfigs('mod')
  assert.equal(locked?.locked, true)
  assert.equal(locked?.lockedBySource, false)
  assert.equal(locked?.mode, 'blacklist')
  assert.deepEqual(locked?.edges, [
    { tool: 'browser', state: 'exclude' },
    { tool: 'shell', state: 'exclude' },
  ])
  assert.deepEqual(locked?.refs, [])
  assert.equal(locked?.prompt, '基线话术')
  assert.deepEqual(
    locked?.dirty,
    dirtyOf(true, false, { edges: ['shell'], refs: ['lib/base'], mode: true, prompt: true }),
  )

  // 用户配置：来源归一化成 `user`，没有脏层。
  await registry.userGroup().addConfig({
    name: '卡级/实现',
    mode: 'blacklist',
    edges: { shell: 'include' },
    listed: true,
  })
  const [userView] = registry.listConfigs('user')
  assert.equal(userView?.source, 'user')
  assert.equal(userView?.display, '卡级/实现')
  assert.deepEqual(userView?.dirty, dirtyOf(false, false))
})

test('配置视图：按组过滤、未知组返回空、排序稳定', async () => {
  const { registry } = await rig()
  const b = await registry.registerGroup({ id: 'b' })
  await b.addConfig({ name: 'two' })
  await b.addConfig({ name: 'one' })
  const a = await registry.registerGroup({ id: 'a' })
  await a.addConfig({ name: 'zeta' })

  assert.deepEqual(
    registry.listConfigs('a').map((view) => view.key),
    ['a/zeta'],
  )
  assert.deepEqual(
    registry.listConfigs().map((view) => view.key),
    ['a/zeta', 'b/one', 'b/two'],
  )
  // 面板在组切换/删除的竞态里会带着一个已不存在的组来问，不能抛。
  assert.deepEqual(registry.listConfigs('nope'), [])
})

test('单条覆盖：只删指定的一条，锁不挡，用户配置是 no-op', async () => {
  const { registry, repo, changes } = await rig()
  const lib = await registry.registerGroup({ id: 'lib' })
  await lib.addConfig({ name: 'base', mode: 'blacklist' })
  await lib.addConfig({ name: 'extra', mode: 'blacklist' })
  await externalConfig(registry, 'mod', 'rules', {
    mode: 'blacklist',
    edges: { shell: 'exclude', browser: 'exclude' },
    refs: ['lib/base'],
  })
  await registry.setEdge({ group: 'mod', config: 'rules', tool: 'shell', state: 'include' })
  await registry.setEdge({ group: 'mod', config: 'rules', tool: 'browser', state: 'include' })
  // 覆盖只能是"用户加的那条引用"；基线引用撤不掉（无关 = 没改过）。
  await registry.setRef({ group: 'mod', config: 'rules', ref: 'lib/extra', included: true })
  await registry.setMode({ group: 'mod', config: 'rules', mode: 'whitelist' })
  await registry.setPrompt({ group: 'mod', config: 'rules', prompt: '改过' })
  await registry.lock({ group: 'mod', editable: false })

  // 锁不挡单条撤回：只删 shell 这一条，其它覆盖原样。
  await registry.clearEdgeOverride({ group: 'mod', name: 'rules', tool: 'shell' })
  assert.deepEqual(
    registry.dirtyState({ group: 'mod', config: 'rules' }),
    dirtyOf(true, false, { edges: ['browser'], refs: ['lib/extra'], mode: true, prompt: true }),
  )
  await registry.clearEdgeOverride({ group: 'mod', name: 'rules', tool: 'browser' })
  await registry.clearRefOverride({ group: 'mod', name: 'rules', ref: 'lib/extra' })
  assert.deepEqual(
    registry.dirtyState({ group: 'mod', config: 'rules' }),
    dirtyOf(true, false, { mode: true, prompt: true }),
  )
  assert.equal(repo.listDirty(configKey('mod', 'rules')).edges.length, 0)
  assert.equal(repo.listDirty(configKey('mod', 'rules')).refs.length, 0)

  // 已经没有覆盖时是 no-op，不发事件。
  const afterClears = changes.length
  await registry.clearEdgeOverride({ group: 'mod', name: 'rules', tool: 'shell' })
  assert.equal(changes.length, afterClears)
  assert.deepEqual(changes[afterClears - 1], {
    kind: 'config-edited',
    group: 'mod',
    config: 'mod/rules',
    field: 'refs',
    target: 'lib/extra',
  })

  // 用户配置没有覆盖层：no-op，不报错、不发事件。
  await registry.userGroup().addConfig({ name: 'mine', mode: 'blacklist' })
  const beforeUser = changes.length
  await registry.clearEdgeOverride({ group: 'user', name: 'mine', tool: 'shell' })
  await registry.clearRefOverride({ group: 'user', name: 'mine', ref: 'lib/base' })
  assert.equal(changes.length, beforeUser)
})

test('候选开关：只对用户配置有效，外部配置抛 invalid', async () => {
  const { registry, repo, changes } = await rig()
  await registry.userGroup().addConfig({ name: 'mine', mode: 'blacklist', listed: false })
  assert.deepEqual(registry.candidates(), [])

  await registry.setListed({ group: 'user', name: 'mine', listed: true })
  assert.deepEqual(registry.candidates().map((candidate) => candidate.name), ['mine'])
  assert.equal(repo.getConfig('user', 'mine')?.listed, true)
  assert.deepEqual(changes.at(-1), {
    kind: 'config-edited',
    group: 'user',
    config: 'user/mine',
    field: 'listed',
  })

  const afterOn = changes.length
  await registry.setListed({ group: 'user', name: 'mine', listed: true })
  assert.equal(changes.length, afterOn)
  await registry.setListed({ group: 'user', name: 'mine', listed: false })
  assert.deepEqual(registry.candidates(), [])

  await externalConfig(registry, 'mod', 'rules', { mode: 'blacklist' })
  await assert.rejects(
    registry.setListed({ group: 'mod', name: 'rules', listed: true }),
    (error: unknown) =>
      error instanceof RegistryError && error.kind === 'invalid' && error.field === 'listed',
  )
})

test('addConfig 返回 created/key：新建与命中已有可区分', async () => {
  const { registry } = await rig()
  const handle = await registry.registerGroup({ id: 'g' })
  assert.deepEqual(await registry.addConfig({ group: 'g', name: 'c' }), {
    created: true,
    key: 'g/c',
  })
  assert.deepEqual(await registry.addConfig({ group: 'g', name: 'c' }), {
    created: false,
    key: 'g/c',
  })
  assert.deepEqual(await handle.addConfig({ name: 'd' }), { created: true, key: 'g/d' })
  assert.deepEqual(await registry.userGroup().addConfig({ name: 'u' }), {
    created: true,
    key: 'user/u',
  })
})

test('改名：引用（基线 + 脏）、组默认与会话覆盖一起搬走', async () => {
  const { registry, repo, changes } = await rig()
  const lib = await registry.registerGroup({ id: 'lib' })
  await lib.addConfig({ name: 'base', mode: 'blacklist' })
  await registry.userGroup().addConfig({
    name: 'mine',
    mode: 'blacklist',
    edges: { shell: 'exclude' },
    refs: ['lib/base'],
    listed: true,
  })

  const mod = await registry.registerGroup({ id: 'mod' })
  await mod.addConfig({ name: 'rules', mode: 'blacklist', refs: ['user/mine'] })
  await mod.addConfig({ name: 'other', mode: 'blacklist' })
  await registry.setRef({ group: 'mod', config: 'other', ref: 'user/mine', included: true })
  await registry.setActive({ group: 'user', config: 'mine' })
  await registry.setActive({ session: 's1', group: 'user', config: 'mine' })

  await registry.renameConfig({ group: 'user', name: 'mine', newName: 'mine2' })

  const oldKey = configKey('user', 'mine')
  const newKey = configKey('user', 'mine2')
  assert.equal(repo.getConfig('user', 'mine'), undefined)
  assert.equal(repo.getConfig('user', 'mine2')?.listed, true)
  assert.deepEqual(
    repo.listEdges(newKey).map((edge) => [edge.tool, edge.state]),
    [['shell', 'exclude']],
  )
  assert.deepEqual(repo.listRefs(newKey).map((ref) => ref.ref), [configKey('lib', 'base')])
  // 别的配置的基线引用与脏引用都改指向新 key。
  assert.deepEqual(repo.listRefs(configKey('mod', 'rules')).map((ref) => ref.ref), [newKey])
  assert.deepEqual(
    repo.listDirty(configKey('mod', 'other')).refs.map((ref) => [ref.ref, ref.included]),
    [[newKey, true]],
  )
  assert.equal(repo.getGroupState('user')?.activeConfig, newKey)
  assert.deepEqual(repo.getSessionState('s1'), { user: newKey })
  assert.deepEqual(
    registry.listConfigs('user').map((view) => view.key),
    ['user/mine2'],
  )
  assert.deepEqual(changes.at(-1), {
    kind: 'config-renamed',
    group: 'user',
    config: 'user/mine',
    target: 'user/mine2',
  })
})

test('改名失败：旧配置仍可用，重跑一次收敛', async () => {
  const persistence = new FailingPersistence()
  const repo = createRepository(persistence, { degraded: false })
  const changes: RegistryChange[] = []
  const registry = await Registry.open(repo, {
    emit: (_event, change) => changes.push(change),
  })

  const lib = await registry.registerGroup({ id: 'lib' })
  await lib.addConfig({ name: 'base', mode: 'blacklist' })
  await registry.userGroup().addConfig({ name: 'mine', mode: 'blacklist' })
  const mod = await registry.registerGroup({ id: 'mod' })
  await mod.addConfig({ name: 'rules', mode: 'blacklist', refs: ['user/mine'] })
  await registry.setActive({ group: 'user', config: 'mine' })
  await registry.setActive({ session: 's1', group: 'user', config: 'mine' })

  // 在「搬入站引用」这一步失败一次：新配置已写、引用未搬完。
  const newKey = configKey('user', 'mine2')
  let failed = false
  persistence.failPut = (table, key) => {
    if (failed || table !== 'refs' || !key.includes(newKey)) return false
    failed = true
    return true
  }

  await assert.rejects(
    registry.renameConfig({ group: 'user', name: 'mine', newName: 'mine2' }),
    (error: unknown) => error instanceof RegistryError && error.kind === 'storage',
  )

  // 旧配置在失败点仍然完整可用：内存没提交，读到的还是改名前的状态。
  assert.deepEqual(
    registry.listConfigs('user').map((view) => view.key),
    ['user/mine'],
  )
  assert.deepEqual(registry.activeConfigs().map((active) => active.config.key), ['user/mine'])
  assert.deepEqual([...registry.resolveScope('user/mine')], ['user/mine'])
  // 库里新行已经在了，但旧行也还在。
  assert.equal(repo.getConfig('user', 'mine')?.name, 'mine')
  assert.equal(repo.getConfig('user', 'mine2')?.name, 'mine2')

  // 同一参数重跑：收敛到与一次成功相同的状态。
  persistence.failPut = undefined
  await registry.renameConfig({ group: 'user', name: 'mine', newName: 'mine2' })

  assert.equal(repo.getConfig('user', 'mine'), undefined)
  assert.equal(repo.getConfig('user', 'mine2')?.name, 'mine2')
  assert.deepEqual(repo.listRefs(configKey('mod', 'rules')).map((ref) => ref.ref), [newKey])
  assert.equal(repo.getGroupState('user')?.activeConfig, newKey)
  assert.deepEqual(repo.getSessionState('s1'), { user: newKey })
  assert.deepEqual(
    registry.listConfigs('user').map((view) => view.key),
    ['user/mine2'],
  )
  assert.equal(changes.at(-1)?.kind, 'config-renamed')
})

test('删除用户配置：引用/脏/激活一起清，外部配置拒绝删除', async () => {
  const { registry, repo, changes } = await rig()
  const lib = await registry.registerGroup({ id: 'lib' })
  await lib.addConfig({ name: 'base', mode: 'blacklist' })
  await registry.userGroup().addConfig({
    name: 'mine',
    mode: 'blacklist',
    refs: ['lib/base'],
    listed: true,
  })
  const mod = await registry.registerGroup({ id: 'mod' })
  await mod.addConfig({ name: 'rules', mode: 'blacklist', refs: ['user/mine'] })
  await mod.addConfig({ name: 'other', mode: 'blacklist' })
  await registry.setRef({ group: 'mod', config: 'other', ref: 'user/mine', included: true })
  await registry.setActive({ group: 'user', config: 'mine' })
  await registry.setActive({ session: 's1', group: 'user', config: 'mine' })

  await registry.removeConfig({ group: 'user', name: 'mine' })

  assert.equal(repo.getConfig('user', 'mine'), undefined)
  // 反向引用（基线 + 脏）与激活都不允许再指向不存在的配置。
  assert.deepEqual(repo.listRefs(configKey('mod', 'rules')), [])
  assert.deepEqual(repo.listDirty(configKey('mod', 'other')).refs, [])
  assert.equal(repo.getGroupState('user')?.activeConfig, null)
  assert.deepEqual(repo.getSessionState('s1'), {})
  assert.deepEqual(registry.listConfigs('user'), [])
  assert.deepEqual(registry.activeConfigs(), [])
  assert.equal(registry.evaluate('s1', 'shell').length, 0)
  assert.deepEqual(changes.at(-1), {
    kind: 'config-removed',
    group: 'user',
    config: 'user/mine',
  })

  await assert.rejects(
    registry.removeConfig({ group: 'mod', name: 'rules' }),
    (error: unknown) => error instanceof RegistryError && error.kind === 'invalid',
  )
})

test('healthOf：与求值同源的坏图快照，未知配置不抛', async () => {
  const healthy = await rig()
  await externalConfig(healthy.registry, 'mod', 'rules', {
    mode: 'blacklist',
    edges: { shell: 'exclude' },
  })
  assert.deepEqual(healthy.registry.healthOf('mod/rules'), { broken: false })
  assert.deepEqual(healthy.registry.healthOf('nope/x'), { broken: false })
  assert.deepEqual(healthy.registry.healthOf('mod/../x'), { broken: false })

  // 成环只能用旧数据复现。
  const cyc = createRepository(new MemoryPersistence(), { degraded: false })
  await cyc.putGroup({ id: 'app', display: {}, owner: 'registrant', editable: true, working: true })
  await cyc.putConfig(recordOf('app', 'a'))
  await cyc.putConfig(recordOf('app', 'b'))
  await cyc.putRef(configKey('app', 'a'), configKey('app', 'b'))
  await cyc.putRef(configKey('app', 'b'), configKey('app', 'a'))
  const cycleRegistry = await Registry.open(cyc)
  const cycleHealth = cycleRegistry.healthOf('app/a')
  assert.equal(cycleHealth.broken, true)
  assert.equal(cycleHealth.reason, 'cycle')
  assert.deepEqual(cycleHealth.detail?.cycle, ['app/a', 'app/b', 'app/a'])

  // 同层冲突。
  const conflict = createRepository(new MemoryPersistence(), { degraded: false })
  await conflict.putGroup({ id: 'lib', display: {}, owner: 'registrant', editable: true, working: true })
  await conflict.putGroup({ id: 'app', display: {}, owner: 'registrant', editable: true, working: true })
  await conflict.putConfig(recordOf('lib', 'x'))
  await conflict.putConfig(recordOf('lib', 'y'))
  await conflict.putConfig(recordOf('app', 'root'))
  await conflict.putEdge(configKey('lib', 'x'), 'shell', 'exclude')
  await conflict.putEdge(configKey('lib', 'y'), 'shell', 'include')
  await conflict.putRef(configKey('app', 'root'), configKey('lib', 'x'))
  await conflict.putRef(configKey('app', 'root'), configKey('lib', 'y'))
  const conflictRegistry = await Registry.open(conflict)
  const conflictHealth = conflictRegistry.healthOf('app/root')
  assert.equal(conflictHealth.broken, true)
  assert.equal(conflictHealth.reason, 'same-level-conflict')
  assert.deepEqual(conflictHealth.detail, {
    level: 1,
    include: ['lib/y'],
    exclude: ['lib/x'],
  })
})

test('错误分类：not-found/locked/invalid/storage 都能按 kind 映射', async () => {
  const persistence = new FailingPersistence()
  const repo = createRepository(persistence, { degraded: false })
  const registry = await Registry.open(repo)
  const mod = await registry.registerGroup({ id: 'mod' })
  await mod.addConfig({ name: 'rules', mode: 'blacklist', edges: { shell: 'exclude' } })

  await assert.rejects(
    registry.setActive({ group: 'nope', config: 'x' }),
    (error: unknown) => error instanceof RegistryError && error.kind === 'not-found',
  )
  await registry.lock({ group: 'mod', editable: false })
  await assert.rejects(
    registry.setEdge({ group: 'mod', config: 'rules', tool: 'shell', state: 'include' }),
    (error: unknown) => error instanceof RegistryError && error.kind === 'locked',
  )
  await registry.lock({ group: 'mod', editable: true })
  await assert.rejects(
    registry.addConfig({ group: 'mod', name: 'a//b' }),
    (error: unknown) => error instanceof RegistryError && error.kind === 'invalid',
  )

  // 端口失败要折成 storage，而不是把裸 Error 漏给 HTTP 层。
  persistence.failPut = (table) => table === 'groups'
  await assert.rejects(
    registry.setWorking({ group: 'mod', working: false }),
    (error: unknown) => error instanceof RegistryError && error.kind === 'storage',
  )
  persistence.failPut = undefined
  await registry.setWorking({ group: 'mod', working: false })
  assert.equal(registry.listGroups().find((group) => group.id === 'mod')?.working, false)
})

/** 可注入 put 失败的端口：用来验证改名中途失败与 storage 错误分类。 */
class FailingPersistence extends MemoryPersistence {
  failPut: ((table: ToolAdmissionTable, key: string) => boolean) | undefined

  override async put(table: ToolAdmissionTable, key: string, value: unknown): Promise<void> {
    if (this.failPut?.(table, key) === true) throw new Error('write failed')
    await super.put(table, key, value)
  }
}
