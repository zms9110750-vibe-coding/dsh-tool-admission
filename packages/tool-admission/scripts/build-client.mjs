/**
 * 把浏览器半端打成 Host 要发的那一个文件：`lib/client.js`。
 *
 * 平台契约（@deepseek-ai/dsh-client-modules 的懒加载模型）：脚本执行时只登记一个工厂，
 * 副作用都留在工厂闭包里；工厂的 `require` 只解析种子模块与模块表里的包 id，
 * **不解析相对路径**，所以这里必须 bundle 成单文件。
 *
 * 没有用 `--jsx=automatic`：自动运行时要 `react/jsx-runtime`，而经典转换只要
 * `React.createElement`，前者多一条模块表依赖，后者零新增依赖。
 */
import { build } from 'esbuild'

/** 工厂外壳；id 必须等于包名（`dsh.client` 的 entry 名）。 */
const BANNER = [
  "window.__ModuleLoader__.load({id:'dsh-tool-admission',factory:function(require){",
  'var module={exports:{}};var exports=module.exports;',
].join('')

const FOOTER = 'return module.exports;}});'

await build({
  entryPoints: ['src/client/index.ts'],
  outfile: 'lib/client.js',
  bundle: true,
  format: 'cjs',
  platform: 'browser',
  target: 'es2022',
  jsx: 'transform',
  // 宿主的模块表提供这些；打进产物会多一份 React 实例，且被平台纯度检查拒绝。
  external: ['react', 'react-dom'],
  banner: { js: BANNER },
  footer: { js: FOOTER },
  legalComments: 'none',
  logLevel: 'info',
})
