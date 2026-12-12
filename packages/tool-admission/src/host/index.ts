/**
 * `dsh-tool-admission/host` 的包入口（package.json 的 `exports["./host"]`）。
 * 只做转出：预设半端的实现与配置都在 `./edit/index.js`，这里不放逻辑。
 */

export { apply, inject, Config } from './edit/index.js'
export type { EditPresetConfig } from './edit/index.js'
