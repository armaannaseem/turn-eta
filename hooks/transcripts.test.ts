import { expect, test } from 'claude-code/testing'
import { emptyModel, evaluate } from './core'
import { parseTranscript, replay, sampleTimes } from './transcripts'

// A synthetic transcript in Claude Code's format (only the fields the parser reads).
const T0 = Date.parse('2026-12-01T10:00:00.000Z')
const at = (s: number) => new Date(T0 + s * 1000).toISOString()
const user = (s: number, content: unknown, extra: Record<string, unknown> = {}) =>
  JSON.stringify({ type: 'user', timestamp: at(s), cwd: '/p', permissionMode: 'bypassPermissions', turnOrigin: 'human', message: { content }, ...extra })
const asst = (s: number, id: string, content: unknown[]) =>
  JSON.stringify({ type: 'assistant', timestamp: at(s), message: { id, model: 'claude-x', content } })
const toolUse = (id: string, name: string, input: unknown = {}) => ({ type: 'tool_use', id, name, input })
const toolResult = (id: string) => [{ type: 'tool_result', tool_use_id: id, content: 'big output '.repeat(50) }]

const lines = [
  // Turn 1: 100s, with a 40s npm test, and a 300s AskUserQuestion wait that must not count.
  user(0, 'run the tests and fix them please'),
  asst(5, 'm1', [toolUse('a', 'Bash', { command: 'npm test' })]),
  user(45, toolResult('a'), { turnOrigin: undefined }),
  asst(50, 'm2', [toolUse('q', 'AskUserQuestion', {})]),
  user(350, toolResult('q'), { turnOrigin: undefined }),
  asst(400, 'm3', [{ type: 'text', text: 'done' }]),
  // A local shell command: not a Claude turn.
  user(500, '<bash-input>ls</bash-input>'),
  // Turn 2: an Edit that waited 60s on a permission prompt (default mode): 55s of that is removed.
  user(600, 'rename the variable', { permissionMode: 'default' }),
  asst(602, 'm4', [toolUse('e', 'Edit', {})]),
  user(662, toolResult('e'), { turnOrigin: undefined }),
  asst(670, 'm5', [{ type: 'text', text: 'ok' }]),
  'not json',
  JSON.stringify({ type: 'api-request-blob', timestamp: at(1) }),
]

test('turns, waits and tool timings come out of a transcript; no text is kept', async () => {
  const traces = parseTranscript(lines.join('\n'), 3)
  expect(traces.length).toBe(2)
  const [a, b] = traces
  // 400s wall minus the 300s question = 100s active
  expect(a!.total).toBe(100_000)
  expect(a!.steps).toBe(3)
  expect(a!.kind).toBe('small')
  const npm = a!.events.find(e => e.k === 'tool')
  expect(npm).toEqual({ t: 45_000, k: 'tool', key: 'Bash:npm test', start: 5000, learn: true })
  // 70s wall minus 55s permission wait = 15s
  expect(b!.total).toBe(15_000)
  expect(JSON.stringify(traces)).not.toContain('rename')
  expect(JSON.stringify(traces)).not.toContain('tests')
})

test('commands in sessions that ask before running are not learned as command timings', async () => {
  const ask = lines.map(l => l.replace('"bypassPermissions"', '"default"')).join('\n')
  const tool = parseTranscript(ask, 3)[0]!.events.find(e => e.k === 'tool')
  expect(tool && tool.k === 'tool' && tool.learn).toBe(false)
})

test('sampleTimes matches the live mod: every 5s, at most 24', async () => {
  expect(sampleTimes(12_000)).toEqual([0, 5000, 10_000])
  expect(sampleTimes(3_600_000).length).toBe(24)
})

test('replay learns tool times and back-tests each turn before learning from it', async () => {
  const traces = parseTranscript(lines.join('\n'), 3)
  const many = Array.from({ length: 20 }, (_, i) => traces.map(t => ({ ...t, at: t.at + i * 86_400_000 }))).flat()
  const m = replay(emptyModel(3), many)
  expect(m.turns.length).toBe(40)
  expect(m.tools['*|Bash:npm test']!.n).toBe(20)
  const rep = evaluate(m.turns)
  expect(rep.samples).toBeGreaterThan(0)
  // identical repeated turns: it should become accurate
  expect(evaluate(m.turns.slice(-10)).overall.shown!).toBeLessThan(0.6)
})
