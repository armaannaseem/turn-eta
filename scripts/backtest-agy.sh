#!/bin/sh
# Back-test turn-eta on your own Antigravity transcripts, locally.
# Usage: scripts/backtest-agy.sh [max files, default 200]
# Replays the estimator over past turns from an empty start and prints the accuracy report.
set -e
here=$(cd "$(dirname "$0")/.." && pwd)
if [ ! -f "$here/antigravity/dist/mcp.mjs" ]; then
  echo "Run: npm --prefix antigravity run build" >&2
  exit 1
fi
node --input-type=module - "$here" "${1:-200}" <<'JS'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { createRequire } from 'node:module'
import { execFileSync } from 'node:child_process'
import { pathToFileURL } from 'node:url'

const here = process.argv[2]
const max = Number(process.argv[3] ?? 200)
const tmpCode = `
import { readFileSync } from 'node:fs'
import { emptyModel, evaluate, formatReport } from './hooks/core.ts'
import { replay } from './hooks/transcripts.ts'
import { discoverAntigravityTranscripts, parseAntigravityTranscript } from './antigravity/src/transcripts.ts'

const max = Number(process.argv[2] ?? 200)
const files = discoverAntigravityTranscripts(undefined, { maxFiles: max })
const salt = 12345
let traces = []
for (const f of files) {
  try {
    const text = readFileSync(f.path, 'utf8')
    traces = traces.concat(parseAntigravityTranscript(text, salt))
  } catch {}
}
if (traces.length === 0) {
  console.log('No Antigravity turns found in ~/.gemini/{antigravity,antigravity-cli,antigravity-ide}/brain')
  process.exit(0)
}
const m = replay(emptyModel(salt), traces)
const totals = traces.map(t => t.total).sort((a, b) => a - b)
console.log(\`\${files.length} transcripts, \${traces.length} turns; median turn \${Math.round(totals[totals.length >> 1] / 1000)}s\`)
console.log(formatReport(evaluate(m.turns), m, { showHints: false }))
const coldCount = Math.min(50, traces.length)
const first = evaluate(replay(emptyModel(salt), [...traces].sort((a, b) => a.at - b.at).slice(0, coldCount)).turns)
const s = first.overall.shown === null ? '—' : Math.round(first.overall.shown * 100) + '%'
const v = first.overall.v1 === null ? '—' : Math.round(first.overall.v1 * 100) + '%'
const c = first.coverage === null ? '—' : Math.round(first.coverage * 100) + '%'
console.log(\`\\nFirst \${coldCount} turns only (cold start): shown \${s}, v1 \${v}, range held \${c}\`)
`
// Use esbuild from antigravity/node_modules if available, otherwise fall back to Node native strip-types.
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
const tmp = mkdtempSync(join(tmpdir(), 'turn-eta-agy-'))
try {
  const entry = join(tmp, 'run.ts')
  const out = join(tmp, 'run.mjs')
  const abs = (p) => join(here, p)
  writeFileSync(entry, tmpCode
    .replace('./hooks/core.ts', abs('hooks/core.ts'))
    .replace('./hooks/transcripts.ts', abs('hooks/transcripts.ts'))
    .replace('./antigravity/src/transcripts.ts', abs('antigravity/src/transcripts.ts')))
  const esbuildPath = join(here, 'antigravity', 'node_modules', 'esbuild', 'lib', 'main.js')
  const { build } = await import(pathToFileURL(esbuildPath).href)
  await build({ entryPoints: [entry], outfile: out, platform: 'node', format: 'esm', target: 'node18', bundle: true, tsconfigRaw: '{}' })
  execFileSync(process.execPath, [out, String(max)], { stdio: 'inherit' })
} finally {
  rmSync(tmp, { recursive: true, force: true })
}
JS
