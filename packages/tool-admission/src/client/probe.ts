/**
 * 首屏前的一次性只读探测：读 Host 的界面策略（目前只有 `showSwitcher`）。
 *
 * 为什么存在：输入区切换器要在**注册之前**决定「注不注册」，而浏览器侧拿不到
 * 行配置（`dsh.client` 的 boot 行只有 id/url/inject/immediately），这个值只能
 * 由 Host 下发。整张 `snapshot` 太重（要算配置、图、工具目录），所以协议里有
 * 一个只回 `{ ui }` 的读 op。
 *
 * 为什么在 `apply` 里 await：cordis 的 fiber 在 `apply` 返回前一直是 LOADING，
 * web boot 的 `entries.start()` 会 `await loader.await()`，而后者等的是
 * `fiber.inertia`（即 `apply` 的 Promise）。所以这里的延迟是**整个首屏**的延迟，
 * 不是「切换器晚出现」——必须又小又有硬上限，且任何失败都只回 null。
 *
 * 超时用 `Promise.race` 而不是「到点 abort 请求」：boot 阶段主线程会被别的插件
 * 的同步 `apply` 占住，定时器回调可能晚到；如果那时响应其实已经回来了（它的
 * resolve 任务排在定时器后面），abort 会把一次**成功**的探测变成失败，白白退回
 * A3。race 让「先到者」说话；到点后再给 {@link PROBE_GRACE_MS} 的宽限接住
 * 已经被饿住的响应，abort 只在两者都没有时才用来收尾。
 *
 * 约束：本文件必须能用 Node 的类型环境编译（单测在 `node --test` 里跑），
 * 所以不碰 `window`/`document`，只用 fetch / AbortController / setTimeout。
 */

import { ENDPOINT_PATH } from './protocol.js'
import type { UiView } from './protocol.js'

/** 探测的硬上限；到点就放弃并按「开关未知」处理（调用方按 true 兜底）。 */
export const SWITCHER_PROBE_TIMEOUT_MS = 600

/**
 * 超时之后的宽限：boot 阶段主线程被别的插件的同步 `apply` 成段占住时，Fetch 的
 * resolve 与读体任务都排在定时器后面，600ms 定时器可能实际到 ~1s 才跑。
 * 实测冷启动（隔离 profile、本机）：探测 ~1.0s 发起；定时器 +1031ms 才执行，
 * 响应头几乎同时到（+1032），响应体再排 ~44ms（+1075）。宽限 300ms 覆盖这个尾巴。
 *
 * 宽限只在「定时器已经跑过、boot 还在忙」的窗口里生效，那段墙钟本来也被别的
 * 插件占着；真正的代价只在 Host 完全不可达时：600ms + 300ms 后回 null，不会无限等。
 */
export const PROBE_GRACE_MS = 300

/**
 * 解析成功信封里的 `ui`。
 *
 * 失败与「没有 ui 字段」都折成 null：调用方据此按默认 true 处理。
 * @param parsed - 已 JSON.parse 的响应体。
 * @returns `{showSwitcher}`（可缺字段），或 null。
 */
export function parseUiEnvelope(parsed: unknown): UiView | null {
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return null
  const envelope = parsed as { ok?: unknown; data?: unknown }
  if (envelope.ok !== true) return null
  if (typeof envelope.data !== 'object' || envelope.data === null || Array.isArray(envelope.data)) return null
  const ui = (envelope.data as { ui?: unknown }).ui
  if (typeof ui !== 'object' || ui === null || Array.isArray(ui)) return null
  const showSwitcher = (ui as { showSwitcher?: unknown }).showSwitcher
  // 只认显式 boolean：字段缺失（老 Host）留空，调用方按 true 处理。
  return typeof showSwitcher === 'boolean' ? { showSwitcher } : {}
}

/**
 * 发一次 `{op:'ui'}`，返回 Host 的界面策略。
 *
 * 永不上抛：网络错误、非 2xx、信封 `ok:false`、坏 JSON、超时、外部取消
 * 一律返回 null。返回 null 不等于「关掉」——调用方必须按 true 兜底。
 * @param timeoutMs - 硬上限毫秒；缺省 {@link SWITCHER_PROBE_TIMEOUT_MS}。
 * @param signal - 插件卸载时用来取消的可选信号。
 * @returns `{showSwitcher}`（可缺字段），或 null 表示本次没读到。
 */
export async function probeUi(
  timeoutMs: number = SWITCHER_PROBE_TIMEOUT_MS,
  signal?: AbortSignal,
): Promise<UiView | null> {
  if (typeof fetch !== 'function') return null
  if (signal?.aborted === true) return null

  const controller = new AbortController()
  const onAbort = (): void => { controller.abort() }
  signal?.addEventListener('abort', onAbort, { once: true })

  const read = async (): Promise<UiView | null> => {
    try {
      const response = await fetch(ENDPOINT_PATH, {
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ op: 'ui' }),
        signal: controller.signal,
      })
      const text = await response.text()
      if (!response.ok || text === '') return null
      try {
        return parseUiEnvelope(JSON.parse(text))
      } catch {
        return null
      }
    } catch {
      return null
    }
  }

  let timer: ReturnType<typeof setTimeout> | undefined
  let graceTimer: ReturnType<typeof setTimeout> | undefined
  try {
    const request = read()
    if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) return await request

    const timeout = new Promise<null>((resolve) => {
      timer = setTimeout(() => { resolve(null) }, timeoutMs)
    })
    const result = await Promise.race([request, timeout])
    if (result !== null) return result

    // 到点了，但响应可能只是被 boot 的同步任务饿住；给一个很短的宽限窗口。
    const grace = await Promise.race([
      request,
      new Promise<null>((resolve) => {
        graceTimer = setTimeout(() => { resolve(null) }, PROBE_GRACE_MS)
      }),
    ])
    // 仍然没有：让在途请求收尾，别留一个挂在 boot 上的 socket。
    if (grace === null) controller.abort()
    return grace
  } finally {
    if (timer !== undefined) clearTimeout(timer)
    if (graceTimer !== undefined) clearTimeout(graceTimer)
    signal?.removeEventListener('abort', onAbort)
  }
}
