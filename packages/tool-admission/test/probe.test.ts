/**
 * 首屏探测：只读 `{op:'ui'}`，任何失败都折成 null（调用方按 true 兜底）。
 *
 * 这个模块不碰 DOM，所以能跟宿主测试跑在同一套 `npm test` 里；fetch 用全局
 * 的替换实现，不联网。
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { SWITCHER_PROBE_TIMEOUT_MS, parseUiEnvelope, probeUi } from '../src/client/probe.js'

interface Captured {
  readonly url: string
  readonly init: RequestInit | undefined
}

/** 替换全局 fetch；返回捕获的请求与恢复函数。 */
function stubFetch(handler: (url: string, init: RequestInit | undefined) => Promise<Response>): {
  readonly captured: Captured[]
  readonly restore: () => void
} {
  const captured: Captured[] = []
  const real = globalThis.fetch
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
    captured.push({ url, init })
    return await handler(url, init)
  }) as typeof fetch
  return { captured, restore: () => { globalThis.fetch = real } }
}

/** 一次成功回包。 */
function okResponse(data: unknown, status = 200): Response {
  return new Response(JSON.stringify({ ok: true, data }), {
    status,
    headers: { 'content-type': 'application/json' },
  })
}

test('成功：读 ui.showSwitcher，请求是 POST {op:"ui"} 且同源带 cookie', async () => {
  const stub = stubFetch(async () => okResponse({ ui: { showSwitcher: false } }))
  try {
    const ui = await probeUi()
    assert.deepEqual(ui, { showSwitcher: false })
    assert.equal(stub.captured.length, 1)
    assert.equal(stub.captured[0]?.url, 'api/tool-admission')
    assert.equal(stub.captured[0]?.init?.method, 'POST')
    assert.equal(stub.captured[0]?.init?.credentials, 'same-origin')
    assert.deepEqual(JSON.parse(String(stub.captured[0]?.init?.body)), { op: 'ui' })
  } finally {
    stub.restore()
  }
})

test('成功但字段缺失/类型不对：回空对象，由调用方按 true 处理', async () => {
  for (const [data, expected] of [
    [{ ui: {} }, {}],
    [{ ui: { showSwitcher: 'no' } }, {}],
    [{}, null],
  ] as const) {
    const stub = stubFetch(async () => okResponse(data))
    try {
      assert.deepEqual(await probeUi(), expected)
    } finally {
      stub.restore()
    }
  }
})

test('信封 ok:false、非 2xx、坏 JSON、空体：一律 null', async () => {
  const responses: Array<() => Promise<Response>> = [
    async () => new Response(JSON.stringify({ ok: false, error: { code: 'internal', message: 'x' } }), { status: 200 }),
    async () => new Response('nope', { status: 500 }),
    async () => new Response('<html>SPA fallback</html>', { status: 200 }),
    async () => new Response('', { status: 200 }),
  ]
  for (const respond of responses) {
    const stub = stubFetch(respond)
    try {
      assert.equal(await probeUi(), null)
    } finally {
      stub.restore()
    }
  }
})

test('网络错误：null，不上抛', async () => {
  const stub = stubFetch(async () => { throw new Error('network down') })
  try {
    assert.equal(await probeUi(), null)
  } finally {
    stub.restore()
  }
})

test('超时：有硬上限，不返回的请求不能拖住 apply', async () => {
  const stub = stubFetch(async (_url, init) => await new Promise<Response>((_resolve, reject) => {
    init?.signal?.addEventListener('abort', () => { reject(new Error('aborted')) }, { once: true })
  }))
  try {
    const started = Date.now()
    assert.equal(await probeUi(20), null)
    const elapsed = Date.now() - started
    // 20ms 超时 + 100ms 宽限 + 调度余量
    assert.ok(elapsed >= 15 && elapsed < 1000, `应在超时后很快放弃，实际 ${elapsed}ms`)
  } finally {
    stub.restore()
  }
})

test('宽限窗口：响应只是被主线程饿住（比超时晚一点）时仍然采用它', async () => {
  const stub = stubFetch(async () => {
    await new Promise((resolve) => setTimeout(resolve, 50))
    return okResponse({ ui: { showSwitcher: false } })
  })
  try {
    // 超时 10ms 会先到；宽限 100ms 内响应到达，必须返回响应而不是 null。
    assert.deepEqual(await probeUi(10), { showSwitcher: false })
  } finally {
    stub.restore()
  }
})

test('响应先到：即使定时器也快，拿响应说话（不误判超时）', async () => {
  const stub = stubFetch(async () => {
    await new Promise((resolve) => setTimeout(resolve, 10))
    return okResponse({ ui: { showSwitcher: false } })
  })
  try {
    assert.deepEqual(await probeUi(1000), { showSwitcher: false })
  } finally {
    stub.restore()
  }
})

test('parseUiEnvelope：只认 ok:true + 对象 ui + 显式 boolean', () => {
  assert.deepEqual(parseUiEnvelope({ ok: true, data: { ui: { showSwitcher: true } } }), { showSwitcher: true })
  assert.deepEqual(parseUiEnvelope({ ok: true, data: { ui: { showSwitcher: false } } }), { showSwitcher: false })
  assert.deepEqual(parseUiEnvelope({ ok: true, data: { ui: {} } }), {})
  assert.deepEqual(parseUiEnvelope({ ok: true, data: { ui: { showSwitcher: 'yes' } } }), {})
  assert.equal(parseUiEnvelope({ ok: false, error: {} }), null)
  assert.equal(parseUiEnvelope({ ok: true, data: {} }), null)
  assert.equal(parseUiEnvelope({ ok: true, data: [] }), null)
  assert.equal(parseUiEnvelope('x'), null)
  assert.equal(parseUiEnvelope(null), null)
})

test('外部已取消：直接 null，且不发请求', async () => {
  const stub = stubFetch(async () => okResponse({ ui: { showSwitcher: true } }))
  try {
    const controller = new AbortController()
    controller.abort()
    assert.equal(await probeUi(SWITCHER_PROBE_TIMEOUT_MS, controller.signal), null)
    assert.equal(stub.captured.length, 0)
  } finally {
    stub.restore()
  }
})

test('默认超时常量：首屏可接受的量级（<= 1s）', () => {
  assert.ok(SWITCHER_PROBE_TIMEOUT_MS > 0 && SWITCHER_PROBE_TIMEOUT_MS <= 1000, String(SWITCHER_PROBE_TIMEOUT_MS))
})
