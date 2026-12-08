/**
 * 「工具准入编辑」预设的宿主半端（patch 里的 `dsh-tool-admission/host` 行加载）。
 *
 * 做两件事：
 * 1. 给这个预设下创建的**主 agent** 打「编辑会话」标记（子 AI 不标，因此不能编辑）；
 * 2. 用一个预设作用域的 guard 把工具收窄到配置工具与技能加载，其余一律拒绝。
 *
 * 只用 guard 不用 `restrict()`：会议要求「工具表不动」（看得见、调不动），而 `restrict()`
 * 会把工具从可见定义里移除。guard 还带模型可见的拒绝原因，且没有 allow 结果，翻不回来。
 *
 * 事件与工具服务只 import 类型（`import type`）：运行时不加载 `@deepseek-ai/dsh-tools`，
 * 避免把随 DSH 发行的同一份包变成第二个副本；插件行仍由 Loader 以真实 cordis `Context` 调用。
 */

import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-agent'
import type { ToolGuard } from '@deepseek-ai/dsh-tools'
import { z } from 'zod'
import { markEditingAgent, unmarkEditingAgent } from './marks.js'

export const name = 'tool-admission-edit'

/** `tools` 提供 guard；不需要注入 `agents`——事件按 scope 过滤，预设作用域天然只收自己的 agent。 */
export const inject = ['tools']

/**
 * 预设里的「允许模型编辑」开关，默认真。
 * 为假时不打编辑标记（`config_edit` 因此不可用），guard 也直接给出明确拒绝原因；
 * `config_view` 保持常开，只读不构成编辑。
 */
export const Config = z
  .object({ allowModelEdit: z.boolean().default(true) })
  .default({ allowModelEdit: true })

export type EditPresetConfig = z.infer<typeof Config>

/** 编辑会话里唯一放行的工具：两个配置工具 + 预设自己挂的技能加载。 */
const CONFIG_VIEW = 'config_view'
const CONFIG_EDIT = 'config_edit'
const SKILL = 'skill'

/** 本半端实际用到的 agent 面：session id 与 header.origin（子 AI 判定）。 */
interface EditAgent {
  readonly session: {
    readonly id: string
    readonly header: { readonly origin?: 'subagent' }
  }
  readonly ctx: { effect(execute: () => () => void, label?: string): unknown }
}

/** 挂载预设半端：收窄工具 + 给主 agent 打编辑标记。 */
export function apply(ctx: Context, config: EditPresetConfig = { allowModelEdit: true }): void {
  const allowModelEdit = config.allowModelEdit !== false
  const marked = new Set<EditAgent>()

  // 收窄：除配置工具与技能加载外一律拒绝。预设作用域的 guard 会被该预设下每个 agent 继承。
  const guard: ToolGuard = (exec) => {
    const tool = exec.name
    if (tool === CONFIG_VIEW || tool === SKILL) return undefined
    if (tool === CONFIG_EDIT) {
      if (!allowModelEdit) {
        return '这个编辑预设关闭了模型编辑：config_edit 不可用，只能查看配置（config_view）或加载技能。'
      }
      if (exec.agent?.session.header.origin === 'subagent') {
        return '子 AI 不能编辑工具准入配置：只有编辑会话的主 agent 可以改。'
      }
      return undefined
    }
    return `编辑会话只做配置的查看与修改：「${tool}」这类项目工具在这个预设里不可调用。`
  }
  ctx.effect(() => ctx.tools.guard(guard), 'tool-admission.edit-guard')

  // 打标记。agent/created 是 serial 且创建完成前 await：第一次模型请求前标记必然已就位。
  ctx.effect(
    () =>
      ctx.on('agent/created', (payload) => {
        if (!allowModelEdit) return undefined
        const agent = payload.agent
        // 子 AI 继承同一预设，但没有编辑权；只有主 agent 能被标记。
        if (agent.session.header.origin === 'subagent') return undefined
        if (!markEditingAgent(agent)) return undefined
        marked.add(agent)
        try {
          // 标记是模块级状态，agent.ctx 的 effect 只是它和 agent 生命周期之间的清理钩子。
          agent.ctx.effect(
            () => () => {
              marked.delete(agent)
              unmarkEditingAgent(agent)
            },
            'tool-admission.edit-mark',
          )
        } catch (error) {
          // 挂不上清理钩子就立刻撤销标记：留下一个没人清的标记比拒绝编辑更危险。
          marked.delete(agent)
          unmarkEditingAgent(agent)
          warn(ctx, 'failed to attach the edit-mark cleanup; the session is not marked as editing', error)
        }
        return undefined
      }),
    'tool-admission.edit-marks',
  )

  // 预设卸载：清掉本半端打过的全部标记。agent 卸载由上面的 agent.ctx effect 负责。
  ctx.effect(
    () => () => {
      for (const agent of marked) unmarkEditingAgent(agent)
      marked.clear()
    },
    'tool-admission.edit-mark-cleanup',
  )
}

/** 记录失败不能反过来弄坏 agent 创建或插件卸载。 */
function warn(ctx: Context, message: string, error: unknown): void {
  try {
    const get = (ctx as unknown as { get?(name: string): unknown }).get
    const logger = typeof get === 'function' ? (get.call(ctx, 'logger') as { warn?(...args: unknown[]): void } | undefined) : undefined
    logger?.warn?.(`tool-admission: ${message}`, error)
  } catch {
    // 吞掉：日志本身的失败不该改变控制流。
  }
}
