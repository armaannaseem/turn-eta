#!/bin/sh
# Back-test turn-eta on your own Claude Code transcripts, locally.
# Usage: scripts/backtest.sh [max files, default 200]
# Replays the estimator over past turns from an empty start and prints the accuracy report.
set -e
here=$(cd "$(dirname "$0")/.." && pwd)
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
for f in core transcripts; do
  sed -E "s#from '\./([a-z]+)'#from './\1.ts'#" "$here/hooks/$f.ts" > "$tmp/$f.ts"
done
cat > "$tmp/run.ts" <<'TS'
import { readdirSync, statSync, createReadStream } from 'node:fs'
import { createInterface } from 'node:readline'
import { join } from 'node:path'
import { homedir } from 'node:os'
import { emptyModel, evaluate, formatReport } from './core.ts'
import { parseEntries, replay, slimLine, type SlimEntry, type Trace } from './transcripts.ts'
const max = Number(process.argv[2] ?? 200)
const root = join(homedir(), '.claude', 'projects')
const files = readdirSync(root).flatMap(d => {
  try { return readdirSync(join(root, d)).filter(f => f.endsWith('.jsonl')).map(f => join(root, d, f)) } catch { return [] }
}).map(f => ({ f, m: statSync(f).mtimeMs })).sort((a, b) => b.m - a.m).slice(0, max)
const salt = 12345
let traces: Trace[] = []
for (const { f } of files) {
  const slim: SlimEntry[] = []
  for await (const line of createInterface({ input: createReadStream(f, { encoding: 'utf8' }), crlfDelay: Infinity })) {
    const e = slimLine(line)
    if (e) slim.push(e)
  }
  traces = traces.concat(parseEntries(slim, salt))
}
const m = replay(emptyModel(salt), traces)
const totals = traces.map(t => t.total).sort((a, b) => a - b)
console.log(`${files.length} transcripts, ${traces.length} turns; median turn ${Math.round(totals[totals.length >> 1]! / 1000)}s`)
console.log(formatReport(evaluate(m.turns), m))
const first = evaluate(replay(emptyModel(salt), [...traces].sort((a, b) => a.at - b.at).slice(0, 50)).turns)
console.log(`\nFirst 50 turns only (cold start): shown ${Math.round(first.overall.shown! * 100)}%, v1 ${first.overall.v1 === null ? '—' : Math.round(first.overall.v1 * 100) + '%'}, range held ${Math.round(first.coverage! * 100)}%`)
TS
node "$tmp/run.ts" "$@"
