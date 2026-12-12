import { test } from 'node:test'
import assert from 'node:assert/strict'
import type { Context } from '@deepseek-ai/cordis'
import { apply, Config } from '../src/host/edit/index.js'
import * as hostEntry from '../src/host/index.js'
import { isEditingSession, markEditingAgent, unmarkEditingAgent } from '../src/host/edit/marks.js'

interface FakeAgent {
  session: { id: string; header: { origin?: 'subagent' } }
  ctx: { effect(execute: () => () => void, label?: string): unknown }
}

interface Harness {
  readonly ctx: Context
  emitCreated(agent: FakeAgent): void
  guard(): ((exec: { name: string; agent?: FakeAgent }) => string | undefined) | undefined
  dispose(): void
}

/** 只实现 apply 用到的成员：effect / on('agent/created') / tools.guard / get。 */
function harness(): Harness {
  const disposers: (() => void)[] = []
  let listener: ((payload: { agent: FakeAgent }) => undefined) | undefined
  let guardHandler: ((exec: { name: string; agent?: FakeAgent }) => string | undefined) | undefined

  const ctx = {
    effect(execute: () => (() => void) | void): (() => void) | void {
      const disposer = execute()
      if (typeof disposer === 'function') disposers.push(disposer)
      return disposer
    },
    on(event: string, handler: (payload: { agent: FakeAgent }) => undefined): () => void {
      assert.equal(event, 'agent/created')
      listener = handler
      const off = (): void => {
        if (listener === handler) listener = undefined
      }
      disposers.push(off)
      return off
    },
    tools: {
      guard(handler: (exec: { name: string; agent?: FakeAgent }) => string | undefined): () => void {
        guardHandler = handler
        const off = (): void => {
          if (guardHandler === handler) guardHandler = undefined
        }
        disposers.push(off)
        return off
      },
    },
    get(): undefined {
      return undefined
    },
  }

  return {
    ctx: ctx as unknown as Context,
    emitCreated(agent: FakeAgent): void {
      listener?.({ agent })
    },
    guard: () => guardHandler,
    dispose(): void {
      for (const disposer of disposers.reverse()) disposer()
      disposers.length = 0
    },
  }
}

/** 假 agent：agent.ctx.effect 的清理钩子随 agent 卸载一起跑。 */
function fakeAgent(sessionId: string, origin?: 'subagent'): FakeAgent & { dispose(): void } {
  const disposers: (() => void)[] = []
  return {
    session: { id: sessionId, header: origin === undefined ? {} : { origin } },
    ctx: {
      effect(execute: () => () => void): (() => void) | void {
        const disposer = execute()
        disposers.push(disposer)
        return disposer
      },
    },
    dispose(): void {
      for (const disposer of disposers.reverse()) disposer()
      disposers.length = 0
    },
  }
}

function validate(value: unknown): unknown {
  const standard = (Config as unknown as {
    '~standard': { validate(input: unknown): { value?: unknown; issues?: unknown } }
  })['~standard']
  const result = standard.validate(value)
  assert.equal(result.issues, undefined)
  return result.value
}

test('预设配置：allowModelEdit 默认真，也可显式关掉', () => {
  assert.deepEqual(validate(undefined), { allowModelEdit: true })
  assert.deepEqual(validate({}), { allowModelEdit: true })
  assert.deepEqual(validate({ allowModelEdit: false }), { allowModelEdit: false })
})

test('收窄：只放行 config_view / config_edit / skill，其余给拒绝原因', () => {
  const harnessed = harness()
  apply(harnessed.ctx, { allowModelEdit: true })
  const guard = harnessed.guard()
  assert.ok(guard)

  assert.equal(guard({ name: 'config_view' }), undefined)
  assert.equal(guard({ name: 'config_edit' }), undefined)
  assert.equal(guard({ name: 'skill' }), undefined)
  assert.match(guard({ name: 'bash' }) ?? '', /项目工具/)
  assert.match(guard({ name: 'read' }) ?? '', /项目工具/)

  harnessed.dispose()
  assert.equal(harnessed.guard(), undefined)
})

test('收窄：allowModelEdit=false 时 config_edit 被明确拒绝，config_view 仍然放行', () => {
  const harnessed = harness()
  apply(harnessed.ctx, { allowModelEdit: false })
  const guard = harnessed.guard()
  assert.ok(guard)

  assert.match(guard({ name: 'config_edit' }) ?? '', /关闭了模型编辑/)
  assert.equal(guard({ name: 'config_view' }), undefined)
  assert.equal(guard({ name: 'skill' }), undefined)
  harnessed.dispose()
})

test('收窄：子 AI 的 config_edit 被拒绝，config_view 放行', () => {
  const harnessed = harness()
  apply(harnessed.ctx, { allowModelEdit: true })
  const guard = harnessed.guard()
  assert.ok(guard)

  assert.match(guard({ name: 'config_edit', agent: fakeAgent('s-child', 'subagent') }) ?? '', /子 AI/)
  assert.equal(guard({ name: 'config_view', agent: fakeAgent('s-child', 'subagent') }), undefined)
  harnessed.dispose()
})

test('标记：主 agent 被打标，子 AI 不标，agent 卸载与预设卸载都会清', () => {
  const harnessed = harness()
  apply(harnessed.ctx, { allowModelEdit: true })

  const primary = fakeAgent('s-primary')
  harnessed.emitCreated(primary)
  assert.equal(isEditingSession('s-primary'), true)

  const child = fakeAgent('s-child', 'subagent')
  harnessed.emitCreated(child)
  assert.equal(isEditingSession('s-child'), false)

  primary.dispose()
  assert.equal(isEditingSession('s-primary'), false)

  const again = fakeAgent('s-again')
  harnessed.emitCreated(again)
  assert.equal(isEditingSession('s-again'), true)
  harnessed.dispose()
  assert.equal(isEditingSession('s-again'), false, '预设卸载清掉本半端打的标记')
})

test('标记：allowModelEdit=false 时不打标', () => {
  const harnessed = harness()
  apply(harnessed.ctx, { allowModelEdit: false })
  const agent = fakeAgent('s-no-edit')
  harnessed.emitCreated(agent)
  assert.equal(isEditingSession('s-no-edit'), false)
  harnessed.dispose()
})

test('标记：幂等清理不误删别的会话', () => {
  const other = { session: { id: 's-other' } }
  markEditingAgent(other)
  try {
    const harnessed = harness()
    apply(harnessed.ctx, { allowModelEdit: true })
    const agent = fakeAgent('s-mine')
    harnessed.emitCreated(agent)
    harnessed.dispose()
    assert.equal(isEditingSession('s-mine'), false)
    assert.equal(isEditingSession('s-other'), true, '只清自己打的标记')
  } finally {
    unmarkEditingAgent(other)
  }
})

test('标记：同一会话多个 agent 用计数，先卸载一个不清掉另一个', () => {
  const session = { session: { id: 's-shared' } }
  const duplicate = { session: { id: 's-shared' } }
  assert.equal(markEditingAgent(session), true)
  assert.equal(markEditingAgent(duplicate), true)
  assert.equal(markEditingAgent(session), false, '同一 agent 重复标记不重复计数')

  assert.equal(isEditingSession('s-shared'), true)
  unmarkEditingAgent(session)
  assert.equal(isEditingSession('s-shared'), true, '还有另一个 agent 持有标记')
  unmarkEditingAgent(duplicate)
  assert.equal(isEditingSession('s-shared'), false)
  unmarkEditingAgent(duplicate) // 重复取消是 no-op
  assert.equal(isEditingSession('s-shared'), false)
})

test('package 的 ./host 入口只转出 apply / inject / Config', () => {
  assert.equal(hostEntry.apply, apply)
  assert.deepEqual(hostEntry.inject, ['tools'])
  assert.equal(hostEntry.Config, Config)
})
