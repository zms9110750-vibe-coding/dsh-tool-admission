/**
 * 话术渲染：只做占位替换与多段拼接，不判定、不 I/O。
 * 话术属于配置，引擎的职责只是把它准确送达模型；所以这里既不挑段、也不改写语义。
 */

/** 模板里允许出现的占位。只认这两个：其它花括号原样保留，避免把配置里的普通文字吃掉。 */
export interface MessageVars {
  readonly tool: string
  readonly config: string
}

/** 责任链上被拦下的一条配置，以及它自己的话术（可能没写）。 */
export interface MessagePart {
  readonly config: string
  readonly message?: string
}

const PLACEHOLDER = /\{(tool|config)\}/g

/** 段落之间空一行：模型侧是单个 text block，换行原样保留，靠空行才读得开是两段。 */
const PARAGRAPH_SEPARATOR = '\n\n'

/** 替换 `{tool}`、`{config}`；未知占位（如 `{space}`）原样保留。 */
export function renderMessage(template: string, vars: MessageVars): string {
  // 用函数式替换而不是替换字符串：话术里出现 `$&`、`$1` 时不会被 String.replace 当成替换模式。
  return template.replace(PLACEHOLDER, (matched, name: string) => {
    if (name === 'tool' || name === 'config') return vars[name]
    return matched
  })
}

/** 空串与纯空白也算"没写"：留一段空白会把一条拒绝静默吞掉，而规矩是每条拦下的配置都要出声。 */
function hasText(value: string | undefined): value is string {
  return value !== undefined && value.trim() !== ''
}

/**
 * 把责任链上每个拦下的配置各渲染成一段，全部给出、不挑一个、不折中。
 * - 某配置没写话术 → 用引擎兜底 `fallback`（兜底也要过一遍占位替换）。
 * - 每段前标明是哪条配置说的，这样模型能看出限制来自哪里。
 * - `parts` 为空表示没人拦，返回空串；真正的"不表态"由调用方转成不返回 deny。
 */
export function joinMessages(
  parts: ReadonlyArray<MessagePart>,
  tool: string,
  fallback: string,
): string {
  const paragraphs = parts.map((part) => {
    const template = hasText(part.message) ? part.message : fallback
    const body = renderMessage(template, { tool, config: part.config })
    return `配置「${part.config}」：\n${body}`
  })
  return paragraphs.join(PARAGRAPH_SEPARATOR)
}
