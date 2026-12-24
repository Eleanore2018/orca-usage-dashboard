// 打包侧栏纯展示与交互代码（自包含构建，不依赖仓库外部文件或 HTTP 调用）。
import { readFileSync, writeFileSync } from 'node:fs'
import { Script } from 'node:vm'

const parts = ['i18n.js', 'renderer.js', 'pagination.js', 'bridge.js'].map((name) =>
  readFileSync(new URL(name, import.meta.url), 'utf8').replace(/[ \t]+$/gm, '')
)

const joined = parts.join('\n\n')
if (/\b(fetch|apiPost|apiGet|runAction)\s*\(|\/api\//.test(joined)) {
  throw new Error('侧栏打包产物中出现非法网络操作')
}

const bundle =
  '// 由 preview/build.mjs 从 i18n.js、renderer.js、pagination.js 与 bridge.js 打包生成。\n' +
  '(() => {\n' +
  '  "use strict";\n' +
  joined +
  '\n})();\n'

new Script(bundle)
writeFileSync(new URL('usage.js', import.meta.url), bundle)
