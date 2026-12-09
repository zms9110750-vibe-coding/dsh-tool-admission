import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createRepository, MemoryPersistence } from '../src/host/storage/repository.js'
import { Registry } from '../src/host/registry.js'
import { WouldBreakError } from '../src/host/registry/errors.js'
import {
  createConfigEditTool,
  createConfigViewTool,
  registerEditTools,
} from '../src/host/edit/tools.js'
import { markEditingAgent, unmarkEditingAgent } from '../src/host/edit/marks.js'
import type { ToolDefinition, ToolRunContext } from '@deepseek-ai/dsh-tools'

/** 编辑会话的身份对象：mark/unmark 按 agent 身份去重，同一测试里复用同一个对象。 */
const editSession = { session: { id: 's-edit' } }

interface ConfigOut {
  key: string
  group: string
  name: string
  display: string
  mode: string
  locked: boolean
  source: string
  dirty: { present: boolean; applied: boolean }
  edges?: { tool: string; state: string }[]
  refs?: string[]
  prompt?: string
}

interface ViewOut {
  groups: { id: string; display: Record<string, string>; owner: string; editable: boolean; working: boolean }[]
  candidates: { group: string; name: string; display: string }[]
  active: { group: string; config: string; working: boolean }[]
  configs: ConfigOut[]
}

interface EditOut {
  config: string
  field: string
  target?: string
  dirty: { present: boolean; applied: boolean }
}

async function rig(): Promise<Registry> {
  const repo = createRepository(new MemoryPersistence(), { degraded: false })
  return Registry.open(repo)
}

function execOf(sessionId?: string, origin?: 'subagent'): ToolRunContext {
  if (sessionId === undefined) return {} as unknown as ToolRunContext
  return {
    agent: {
      session: {
        id: sessionId,
        header: origin === undefined ? {} : { origin },
      },
    },
  } as unknown as ToolRunContext
}

async function view(
  tool: ToolDefinition,
  args: unknown,
  exec: ToolRunContext = execOf(),
): Promise<ViewOut> {
  return (await tool.execute(args, exec)) as ViewOut
}

async function edit(
  tool: ToolDefinition,
  args: unknown,
  exec: ToolRunContext = execOf('s-edit'),
): Promise<EditOut> {
  return (await tool.execute(args, exec)) as EditOut
}

test('工具形状：两个工具都带 name / parameters / output', async () => {
  const registry = await rig()
  const viewTool = createConfigViewTool(registry)
  const editTool = createConfigEditTool(registry)

  assert.equal(viewTool.name, 'config_view')
  assert.equal(editTool.name, 'config_edit')
  for (const tool of [viewTool, editTool]) {
    assert.equal(tool.parameters['type'], 'object')
    assert.equal(tool.output.schema.type, 'object')
    assert.equal(typeof tool.output.render, 'function')
  }
  const viewText = viewTool.output.render({}, {
    groups: [],
    candidates: [],
    active: [],
    configs: [],
  } as unknown as Parameters<typeof viewTool.output.render>[1])
  assert.equal(viewText[0]?.type, 'text')
  assert.equal(typeof viewText[0]?.text, 'string')
  const editText = editTool.output.render({}, {
    config: 'g/c',
    field: 'reset',
    dirty: { present: false, applied: false },
  } as unknown as Parameters<typeof editTool.output.render>[1])
  assert.equal(editText[0]?.type, 'text')
  assert.match(editText[0]?.text ?? '', /已重置「g\/c」/)
})

test('config_view：默认给组/候选/激活/名字级摘要，不夹带边与话术', async () => {
  const registry = await rig()
  const tool = createConfigViewTool(registry)
  const mcp = await registry.registerGroup({ id: 'mcp', display: { zh: 'MCP 组' } })
  await mcp.addConfig({
    name: 'tools',
    mode: 'whitelist',
    edges: { browser: 'include', shell: 'exclude' },
    message: '不许用 shell',
  })
  await registry.setActive({ group: 'mcp', config: 'tools' })

  const out = await view(tool, {})
  assert.deepEqual(out.groups.map((group) => group.id), ['mcp', 'user'])
  assert.deepEqual(out.groups[0]?.display, { zh: 'MCP 组' })
  assert.deepEqual(out.candidates, [])
  assert.deepEqual(out.active, [{ group: 'mcp', config: 'mcp/tools', working: true }])

  const summary = out.configs.find((config) => config.key === 'mcp/tools')
  assert.ok(summary)
  assert.equal(summary.mode, 'whitelist')
  assert.equal(summary.locked, false)
  assert.equal(summary.source, 'registrant')
  assert.deepEqual(summary.dirty, {
    present: false,
    applied: false,
    refs: [],
    edges: [],
    mode: false,
    prompt: false,
  })
  assert.equal(summary.edges, undefined, '摘要不带边')
  assert.equal(summary.prompt, undefined, '摘要不带话术')
})

test('config_view：看单条时给显式边、引用、模式、话术与脏状态', async () => {
  const registry = await rig()
  const tool = createConfigViewTool(registry)
  const group = await registry.registerGroup({ id: 'mcp' })
  await group.addConfig({
    name: 'tools',
    mode: 'blacklist',
    edges: { browser: 'include', shell: 'exclude' },
    message: '不许用 shell',
  })
  await registry.setEdge({ group: 'mcp', config: 'tools', tool: 'browser', state: 'exclude' })

  const out = await view(tool, { config: 'mcp/tools' })
  const config = out.configs[0]
  assert.ok(config)
  assert.equal(config.key, 'mcp/tools')
  assert.equal(config.group, 'mcp')
  assert.equal(config.name, 'tools')
  assert.equal(config.mode, 'blacklist')
  assert.deepEqual(config.edges, [
    { tool: 'browser', state: 'exclude' },
    { tool: 'shell', state: 'exclude' },
  ])
  assert.deepEqual(config.refs, [])
  assert.equal(config.prompt, '不许用 shell')
  assert.deepEqual(config.dirty, {
    present: true,
    applied: true,
    refs: [],
    edges: ['browser'],
    mode: false,
    prompt: false,
  })
})

test('config_view：按组过滤；未知组/配置与非法参数如实报错', async () => {
  const registry = await rig()
  const tool = createConfigViewTool(registry)
  const first = await registry.registerGroup({ id: 'a' })
  const second = await registry.registerGroup({ id: 'b' })
  await first.addConfig({ name: 'one' })
  await second.addConfig({ name: 'two' })

  const filtered = await view(tool, { group: 'b' })
  assert.deepEqual(filtered.configs.map((config) => config.key), ['b/two'])

  await assert.rejects(view(tool, { group: 'nope' }), /组不存在/)
  await assert.rejects(view(tool, { config: 'a/missing' }), /配置不存在/)
  await assert.rejects(view(tool, { config: 'missing' }), /必须是「组\/配置」/)
  await assert.rejects(view(tool, { group: 'a', config: 'a/one' }), /只能给一个/)
  await assert.rejects(view(tool, { unexpected: true }), /不接受参数「unexpected」/)
})

test('config_edit：没有会话、普通会话、子 AI 一律拒绝', async () => {
  const registry = await rig()
  const tool = createConfigEditTool(registry)
  const group = await registry.registerGroup({ id: 'g' })
  await group.addConfig({ name: 'c' })
  const args = { config: 'g/c', action: 'mode', mode: 'blacklist' }

  await assert.rejects(edit(tool, args, execOf()), /没有会话上下文/)
  await assert.rejects(edit(tool, args, execOf('s-normal')), /普通会话不能改配置/)
  await assert.rejects(edit(tool, args, execOf('s-child', 'subagent')), /子 AI 不能编辑/)
})

test('config_edit：编辑会话里改工具边，写进脏层并回报脏状态', async () => {
  const registry = await rig()
  const tool = createConfigEditTool(registry)
  const group = await registry.registerGroup({ id: 'mcp' })
  await group.addConfig({ name: 'tools', edges: { browser: 'include' } })
  markEditingAgent(editSession)
  try {
    const out = await edit(tool, {
      config: 'mcp/tools',
      action: 'edge',
      tool: 'shell',
      state: 'exclude',
    })
    assert.deepEqual(out, {
      config: 'mcp/tools',
      field: 'edge',
      target: 'shell',
      dirty: { present: true, applied: true, refs: [], edges: ['shell'], mode: false, prompt: false },
    })
    assert.deepEqual(registry.listConfigs('mcp')[0]?.edges, [
      { tool: 'browser', state: 'include' },
      { tool: 'shell', state: 'exclude' },
    ])
  } finally {
    unmarkEditingAgent(editSession)
  }
})

test('config_edit：reset 清脏回基线，且不接受额外字段', async () => {
  const registry = await rig()
  const tool = createConfigEditTool(registry)
  const group = await registry.registerGroup({ id: 'mcp' })
  await group.addConfig({ name: 'tools', edges: { browser: 'include' } })
  markEditingAgent(editSession)
  try {
    await edit(tool, { config: 'mcp/tools', action: 'edge', tool: 'shell', state: 'exclude' })
    const out = await edit(tool, { config: 'mcp/tools', action: 'reset' })
    assert.deepEqual(out, {
      config: 'mcp/tools',
      field: 'reset',
      dirty: { present: false, applied: false, refs: [], edges: [], mode: false, prompt: false },
    })
    assert.deepEqual(registry.listConfigs('mcp')[0]?.edges, [{ tool: 'browser', state: 'include' }])
    await assert.rejects(
      edit(tool, { config: 'mcp/tools', action: 'reset', tool: 'shell' }),
      /不接受字段「tool」/,
    )
  } finally {
    unmarkEditingAgent(editSession)
  }
})

test('config_edit：action 与字段逐项校验，多给少给都拒绝', async () => {
  const registry = await rig()
  const tool = createConfigEditTool(registry)
  const group = await registry.registerGroup({ id: 'g' })
  await group.addConfig({ name: 'c' })
  markEditingAgent(editSession)
  try {
    await assert.rejects(edit(tool, { config: 'g/c' }), /「action」只能是/)
    await assert.rejects(edit(tool, { config: 'g/c', action: 'nope' }), /「action」只能是/)
    await assert.rejects(
      edit(tool, { config: 'g/c', action: 'edge', state: 'include' }),
      /「tool」必须是非空字符串/,
    )
    await assert.rejects(edit(tool, { config: 'g/c', action: 'mode' }), /「mode」只能是/)
    await assert.rejects(
      edit(tool, { config: 'g/c', action: 'mode', mode: 'whitelist', ref: 'g/x' }),
      /不接受字段「ref」/,
    )
    await assert.rejects(
      edit(tool, { config: 'g/c', action: 'ref', ref: 'g/x', included: 'yes' }),
      /「included」必须是布尔值/,
    )
    await assert.rejects(
      edit(tool, { config: 'g/c', action: 'prompt', prompt: 1 }),
      /「prompt」必须是字符串/,
    )
    await assert.rejects(edit(tool, { config: 'g/c', action: 'prompt', extra: 1 }), /不接受参数「extra」/)
    await assert.rejects(edit(tool, { config: 'not-a-key', action: 'reset' }), /必须是「组\/配置」/)
    await assert.rejects(edit(tool, [], execOf('s-edit')), /参数必须是一个对象/)
  } finally {
    unmarkEditingAgent(editSession)
  }
})

test('config_edit：锁住的组拒绝编辑，原因来自 registry', async () => {
  const registry = await rig()
  const tool = createConfigEditTool(registry)
  const group = await registry.registerGroup({ id: 'mod' })
  await group.addConfig({ name: 'rules', edges: { shell: 'include' } })
  await registry.lock({ group: 'mod', editable: false })
  markEditingAgent(editSession)
  try {
    await assert.rejects(
      edit(tool, { config: 'mod/rules', action: 'edge', tool: 'shell', state: 'exclude' }),
      /组被锁住/,
    )
  } finally {
    unmarkEditingAgent(editSession)
  }
})

test('config_edit：成环被 registry 拒绝，工具翻成两个配置的冲突文本', async () => {
  const registry = await rig()
  const tool = createConfigEditTool(registry)
  const group = await registry.registerGroup({ id: 'graph' })
  await group.addConfig({ name: 'a', refs: ['graph/b'] })
  await group.addConfig({ name: 'b' })
  markEditingAgent(editSession)
  try {
    const error = await edit(
      tool,
      { config: 'graph/b', action: 'ref', ref: 'graph/a', included: true },
    ).then(
      () => undefined,
      (reason: unknown) => reason,
    )
    assert.ok(error instanceof Error)
    assert.equal(error instanceof WouldBreakError, false, '对模型暴露的是普通错误')
    assert.match(error.message, /拒绝这次编辑/)
    assert.match(error.message, /成环/)
    assert.match(error.message, /冲突的两个配置是「graph\/b」与「graph\/a」/)
    assert.match(error.message, /graph\/b → graph\/a → graph\/b/)
    // 拒绝发生在落库之前：b 仍然没有引用。
    assert.deepEqual(registry.listConfigs('graph').find((config) => config.key === 'graph/b')?.refs, [])
  } finally {
    unmarkEditingAgent(editSession)
  }
})

test('config_edit：同层冲突被 registry 拒绝，指出包含与排除的两条配置', async () => {
  const registry = await rig()
  const tool = createConfigEditTool(registry)
  const group = await registry.registerGroup({ id: 'level' })
  await group.addConfig({ name: 'root', refs: ['level/a', 'level/b'] })
  await group.addConfig({ name: 'a', edges: { browser: 'include' } })
  await group.addConfig({ name: 'b', edges: { shell: 'include' } })
  markEditingAgent(editSession)
  try {
    const error = await edit(tool, {
      config: 'level/a',
      action: 'edge',
      tool: 'shell',
      state: 'exclude',
    }).then(
      () => undefined,
      (reason: unknown) => reason,
    )
    assert.ok(error instanceof Error)
    assert.match(error.message, /同层冲突/)
    assert.match(error.message, /第 1 层/)
    assert.match(error.message, /「level\/b」包含、「level\/a」排除/)
    assert.deepEqual(registry.listConfigs('level').find((config) => config.key === 'level/a')?.edges, [
      { tool: 'browser', state: 'include' },
    ])
  } finally {
    unmarkEditingAgent(editSession)
  }
})

test('config_view：编辑会话外也能用，并按会话读取激活配置', async () => {
  const registry = await rig()
  const tool = createConfigViewTool(registry)
  const group = await registry.registerGroup({ id: 'g' })
  await group.addConfig({ name: 'default' })
  await group.addConfig({ name: 'per-session' })
  await registry.setActive({ group: 'g', config: 'default' })
  await registry.setActive({ session: 's-look', group: 'g', config: 'per-session' })

  const anonymous = await view(tool, {})
  assert.deepEqual(anonymous.active, [{ group: 'g', config: 'g/default', working: true }])
  const scoped = await view(tool, {}, execOf('s-look'))
  assert.deepEqual(scoped.active, [{ group: 'g', config: 'g/per-session', working: true }])
})

test('registerEditTools：全局注册两个工具，卸载幂等', async () => {
  const registry = await rig()
  const names: string[] = []
  const ctx = {
    tools: {
      register(definition: ToolDefinition): () => void {
        names.push(definition.name)
        return () => {}
      },
    },
  }
  const dispose = registerEditTools(ctx, registry)
  assert.deepEqual(names, ['config_view', 'config_edit'])
  dispose()
  dispose()
  assert.deepEqual(names, ['config_view', 'config_edit'])
})

