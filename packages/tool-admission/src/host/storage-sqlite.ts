/**
 * `dsh-tool-admission/storage-sqlite` 的行门面：只把 SQLite 后端插件的形状原样转出，
 * 供 `cordis.patch.yml` 里那行 `storage-sqlite` 通过**本包**的 `exports` 解析。
 *
 * 为什么不直接写 `@deepseek-ai/dsh-storage-sqlite`：Loader 用 profile 目录当锚点做
 * 裸名解析（`cordis-plugin-loader/src/config/tree.ts:192` 的 `internal.import(name, ctx.baseUrl)`，
 * `ctx.baseUrl` = profile 目录 URL，`dsh-app-boot/src/index.ts:1242`）。那个包不随 DSH 发行，
 * 只有本包的 `dependencies` 里有；行名走本包子路径，才能借本包在 profile 里的位置解析到它。
 *
 * 显式命名转出而不是 `export *`：只暴露插件形状（`apply` / `Config` / `inject` / `name`），
 * 不把上游的 `SqliteStorageBackend` 等实现细节带成我们的公共面。
 *
 * **不要从 `src/index.ts` 引这个文件**：主入口一旦转出它，加载本包时就会连带拉
 * `node:sqlite` 与 SQLite 后端，那是这行的职责，不是主入口的。
 */

export { apply, Config, inject, name } from '@deepseek-ai/dsh-storage-sqlite'
