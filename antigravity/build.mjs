import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { build } from 'esbuild'

const root = dirname(fileURLToPath(import.meta.url))
const dist = join(root, 'dist')
mkdirSync(dist, { recursive: true })

await build({
  entryPoints: [join(root, 'src', 'hook.ts')],
  outfile: join(dist, 'hook.mjs'),
  platform: 'node',
  format: 'esm',
  target: 'node18',
  bundle: true,
  minify: false,
  legalComments: 'none',
  tsconfigRaw: '{}',
})

await build({
  entryPoints: [join(root, 'src', 'mcp.ts')],
  outfile: join(dist, 'mcp.mjs'),
  platform: 'node',
  format: 'esm',
  target: 'node18',
  bundle: true,
  minify: false,
  legalComments: 'none',
  tsconfigRaw: '{}',
})

const uiRes = await build({
  entryPoints: [join(root, 'src', 'ui', 'app.ts')],
  platform: 'browser',
  format: 'iife',
  target: 'es2020',
  bundle: true,
  minify: true,
  write: false,
  legalComments: 'none',
  tsconfigRaw: '{}',
})

const js = uiRes.outputFiles[0].text
const css = readFileSync(join(root, 'src', 'ui', 'styles.css'), 'utf8')
const template = readFileSync(join(root, 'src', 'ui', 'index.html'), 'utf8')

// Escape </script> defensively so the inlined bundle can never close the tag early.
const safeJs = js.replace(/<\/script/gi, '<\\/script')
const safeCss = css.replace(/<\/style/gi, '<\\/style')

const html = template
  .replace('/*__STYLES__*/', () => safeCss)
  .replace('/*__SCRIPT__*/', () => safeJs)

writeFileSync(join(dist, 'app.html'), html, 'utf8')

console.log(
  `Built turn-eta Antigravity bundles into dist/ (app.html: ${(Buffer.byteLength(html) / 1024).toFixed(1)} KiB)`,
)
