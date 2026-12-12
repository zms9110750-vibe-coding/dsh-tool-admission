import { test } from 'node:test'
import assert from 'node:assert/strict'
import { installInterception } from '../src/host/intercept.js'
import type {
  AdmissionChecker,
  AdmissionInput,
  MinimalCtx,
  MinimalToolExec,
  PreExecuteHandler,
  PreToolDecision,
  ToolGuardHandler,
} from '../src/host/intercept.js'
import type { MessagePart } from '../src/host/messages.js'

interface FakeCtx {
  readonly ctx: MinimalCtx
  readonly hooks: Array<{ handler: PreExecuteHandler; options?: { prepend?: boolean } }>
  readonly guards: ToolGuardHandler[]
  readonly warnings: string[]
  readonly disposals: { pre: number; guard: number }
}

/** 假 ctx：只记录注册，不模拟管线内部；handler 由测试手动触发，方便断言返回值。 */
function fakeCtx(): FakeCtx {
  const hooks: FakeCtx['hooks'] = []
  const guards: ToolGuardHandler[] = []
  const warnings: string[] = []
  const disposals = { pre: 0, guard: 0 }
  const ctx: MinimalCtx = {
    on(_event, handler, options) {
      hooks.push({ handler, options })
      return () => {
        disposals.pre += 1
      }
    },
    tools: {
      guard(handler) {
        guards.push(handler)
        return () => {
          disposals.guard += 1
        }
      },
    },
    logger(_name) {
      return {
        warn(message: string) {
          warnings.push(message)
        },
      }
    },
  }
  return { ctx, hooks, guards, warnings, disposals }
}

function execOf(tool: string, sessionId: string | undefined = 'session-1'): MinimalToolExec {
  return sessionId === undefined
    ? { name: tool }
    : { name: tool, agent: { session: { id: sessionId } } }
}

/** 静态 checker：check 永远返回给定结果；checkSync 只在显式给了才存在。 */
function staticChecker(asyncParts: MessagePart[], syncParts?: MessagePart[]): AdmissionChecker {
  const checker: AdmissionChecker = {
    async check() {
      return asyncParts
    },
  }
  if (syncParts !== undefined) checker.checkSync = () => syncParts
  return checker
}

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

test('有拦截 → pre-execute 返回 deny，理由含每条配置的话术且占位已替换', async () => {
  const fake = fakeCtx()
  const seen: AdmissionInput[] = []
  installInterception(
    fake.ctx,
    {
      async check(input) {
        seen.push(input)
        return [
          { config: '全局', message: '{tool} 被「{config}」收回' },
          { config: '全局/读写', message: '「{config}」也不给 {tool}' },
        ]
      },
    },
    { fallbackMessage: '兜底' },
  )

  assert.equal(fake.hooks.length, 1)
  assert.equal(fake.hooks[0]?.options?.prepend, true, '必须 prepend，抢在已有监听器之前表态')

  const spy = nextSpy()
  const decision = await fake.hooks[0]!.handler(execOf('bash'), spy.next)
  if (!decision || decision.kind !== 'deny') assert.fail(`应当返回 deny，实际：${String(decision?.kind)}`)

  assert.match(decision.reason, /配置「全局」：\nbash 被「全局」收回/)
  assert.match(decision.reason, /配置「全局\/读写」：\n「全局\/读写」也不给 bash/)
  assert.ok(!decision.reason.includes('{tool}'))
  assert.ok(!decision.reason.includes('{config}'))
  assert.ok(
    decision.reason.indexOf('bash 被「全局」收回') < decision.reason.indexOf('也不给 bash'),
    '段落顺序应与责任链一致',
  )
  assert.equal(spy.calls(), 0, '拒绝时不得继续后续链')
  assert.deepEqual(seen, [{ tool: 'bash', sessionId: 'session-1' }])
})

test('无拦截 → 不表态：决定权交还后续监听器（无后续可交时才返回 undefined）', async () => {
  const fake = fakeCtx()
  installInterception(fake.ctx, staticChecker([]), { fallbackMessage: '兜底' })
  const handler = fake.hooks[0]!.handler

  const spy = nextSpy()
  assert.deepEqual(await handler(execOf('bash'), spy.next), { kind: 'allow' })
  assert.equal(spy.calls(), 1)

  // 退化形态：没有 next（真管线不会这样）时无话可说，只能返回 undefined。
  assert.equal(await handler(execOf('bash')), undefined)
})

test('checker 抛错 → 不抛、不表态，只记一笔', async () => {
  const fake = fakeCtx()
  installInterception(
    fake.ctx,
    {
      async check() {
        throw new Error('存储炸了')
      },
    },
    { fallbackMessage: '兜底' },
  )

  const spy = nextSpy()
  const decision = await fake.hooks[0]!.handler(execOf('bash'), spy.next)
  assert.deepEqual(decision, { kind: 'allow' })
  assert.equal(spy.calls(), 1)
  assert.equal(fake.warnings.length, 1)
})

test('工具名兼容：name 优先，其次 tool.name 与 toolName', async () => {
  const fake = fakeCtx()
  const seen: string[] = []
  installInterception(
    fake.ctx,
    {
      async check(input) {
        seen.push(input.tool)
        return []
      },
    },
    { fallbackMessage: '兜底' },
  )
  const handler = fake.hooks[0]!.handler

  await handler({ name: 'run_code', tool: { name: 'shadowed' }, toolName: 'also-shadowed' }, nextSpy().next)
  await handler({ tool: { name: 'write' } }, nextSpy().next)
  await handler({ toolName: 'bash' }, nextSpy().next)
  await handler({}, nextSpy().next)

  // 最后一个没有名字：不查、不表态，因此不会出现在 seen 里。
  assert.deepEqual(seen, ['run_code', 'write', 'bash'])
})

test('guard 兜底：有 checkSync 且拦下 → 返回拼接后的话术', async () => {
  const fake = fakeCtx()
  installInterception(
    fake.ctx,
    staticChecker([], [
      { config: '全局', message: '{config} 收回 {tool}' },
      { config: '任务板', message: '只读，因为要留证据' },
    ]),
    { fallbackMessage: '兜底' },
  )

  assert.equal(fake.guards.length, 1)
  const denial = fake.guards[0]!(execOf('write'))
  assert.equal(typeof denial, 'string')
  assert.match(denial as string, /配置「全局」：\n全局 收回 write/)
  assert.match(denial as string, /配置「任务板」：\n只读，因为要留证据/)
})

test('guard 兜底：没有 checkSync → 不表态', async () => {
  const fake = fakeCtx()
  installInterception(fake.ctx, staticChecker([{ config: '全局', message: '收回' }]), {
    fallbackMessage: '兜底',
  })

  assert.equal(fake.guards[0]!(execOf('write')), undefined)
})

test('两条配置都没写话术 → 用 fallback，且按配置各出现一次', async () => {
  const fake = fakeCtx()
  installInterception(fake.ctx, staticChecker([{ config: '甲' }, { config: '乙' }]), {
    fallbackMessage: '本会话不能使用 {tool}，请先问用户。',
  })

  const decision = await fake.hooks[0]!.handler(execOf('bash'), nextSpy().next)
  if (!decision || decision.kind !== 'deny') assert.fail('应当返回 deny')

  const hits = decision.reason.split('本会话不能使用 bash').length - 1
  assert.equal(hits, 2, '每个配置各一段，兜底因此出现两次')
  assert.match(decision.reason, /配置「甲」：\n本会话不能使用 bash/)
  assert.match(decision.reason, /配置「乙」：\n本会话不能使用 bash/)
})

test('总 disposer 同时摘掉 pre-execute 与 guard，重复调用只生效一次', () => {
  const fake = fakeCtx()
  const dispose = installInterception(fake.ctx, staticChecker([]), { fallbackMessage: '兜底' })

  dispose()
  dispose()
  assert.deepEqual(fake.disposals, { pre: 1, guard: 1 })
})
