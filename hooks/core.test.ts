import { expect, test } from 'claude-code/testing'
import {
  stepEstimate,
  applyPlan,
  classify,
  conditionalRemaining,
  commandKey,
  emptyModel,
  estimate,
  evaluate,
  finishTurn,
  finishedSteps,
  fmtRange,
  learnStep,
  makeSample,
  newLive,
  toolKey,
  type LiveTurn,
  type Model,
  type Sample,
  words,
} from './core'

// Deterministic RNG so the simulation is repeatable.
const rng = (seed: number) => () => {
  seed = (seed * 1664525 + 1013904223) >>> 0
  return seed / 2 ** 32
}
const lognormal = (r: () => number, median: number, s: number) => {
  const u = Math.max(r(), 1e-9)
  const v = r()
  const z = Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * v)
  return median * Math.exp(s * z)
}

const KINDS = [
  { prompt: 'fix the typo in the readme heading', median: 12_000, steps: 0 },
  { prompt: 'explain what this function does', median: 25_000, steps: 0 },
  { prompt: 'build the settings page with tests and wire up the api', median: 400_000, steps: 5 },
  { prompt: 'run the test suite and fix failing tests', median: 180_000, steps: 3 },
]

/** Play one simulated turn through the model, sampling predictions every 5s like the mod does. */
const play = (m: Model, r: () => number, kind: (typeof KINDS)[number]): { m: Model; samples: Sample[] } => {
  const salt = m.salt
  let live: LiveTurn = newLive({ kind: classify(kind.prompt), words: words(kind.prompt, salt), len: kind.prompt.length, proj: 1, model: 'opus', effort: 'high', cont: false })
  const samples: Sample[] = []
  // Step lengths vary a lot: first step short (reading), middle long.
  const stepMs = kind.steps ? Array.from({ length: kind.steps }, (_, i) => lognormal(r, (kind.median / kind.steps) * (i === 0 ? 0.3 : 1.2), 0.4)) : []
  const total = kind.steps ? stepMs.reduce((a, b) => a + b, 0) : lognormal(r, kind.median, 0.35)
  if (kind.steps) live = applyPlan(live, { items: stepMs.map((_, i) => ({ content: i === 0 ? 'read the code' : 'implement and test part', status: i === 0 ? 'in_progress' : 'pending' })) }, salt)
  let nextBoundary = stepMs[0] ?? Infinity
  let si = 0
  for (let t = 0; t < total; t += 5000) {
    while (t >= nextBoundary && si < stepMs.length - 1) {
      live = { ...live, t: nextBoundary }
      const before = live
      live = applyPlan(live, { advance: true }, salt)
      for (const [w, h, ms] of finishedSteps(before, live)) m = learnStep(m, w, h, ms)
      si++
      nextBoundary += stepMs[si]!
    }
    live = { ...live, t, steps: Math.floor(t / 15_000) }
    const e = estimate(m, live)
    if (e) samples.push(makeSample(live, e, false))
  }
  live = { ...live, t: total }
  return { m: finishTurn(m, live, samples, 0), samples }
}

test('commandKey groups commands by program and subcommand', async () => {
  expect(commandKey('npm test -- --watch=false')).toBe('npm test')
  expect(commandKey('cd "/a b" && NODE_ENV=test npx jest src')).toBe('npx jest')
  expect(commandKey('/usr/bin/git status')).toBe('git status')
  expect(commandKey('ls -la')).toBe('ls')
})

test('words are salted hashes, never text', async () => {
  const a = words('Build the settings page', 1)
  const b = words('Build the settings page', 2)
  expect(a.length).toBe(3)
  expect(a.join()).not.toBe(b.join())
  expect(a.every(x => typeof x === 'number')).toBe(true)
})

test('cold start: an honest wide estimate from the first turn, by kind of request', async () => {
  const m = emptyModel(1)
  const q = estimate(m, newLive({ kind: classify('what does this function do?'), words: [], len: 27, proj: 1, model: 'm', effort: 'high', cont: false }))!
  const b = estimate(m, newLive({ kind: classify('build the settings page with tests'), words: [], len: 34, proj: 1, model: 'm', effort: 'high', cont: false }))!
  expect(q.mid).toBeLessThan(b.mid)
  expect(q.basis).toBe('rough guess, still learning')
  expect(q.confident).toBe(false)
  // the range is wide: at least 4x from low to high
  expect(b.hi / Math.max(b.lo, 1)).toBeGreaterThan(4)
})

test('cold start: "taking longer" moves the estimate out instead of hitting zero', async () => {
  const live = newLive({ kind: 'question', words: [], len: 10, proj: 1, model: 'm', effort: 'high', cont: false })
  const later = estimate(emptyModel(1), { ...live, t: 120_000 })!
  expect(later.mid).toBeGreaterThan(10_000)
})

test('classify', async () => {
  expect(classify('')).toBe('cont')
  expect(classify('why is the build failing?')).toBe('question')
  expect(classify('fix the typo in the header')).toBe('small')
  expect(classify('implement oauth login')).toBe('build')
  expect(classify('can you build me a settings page?')).toBe('build')
})

test('conditionalRemaining: median of a fresh log-normal is its median', async () => {
  expect(Math.round(conditionalRemaining(60_000, 1, 0, 0.5) / 1000)).toBe(60)
})

test('task list: advance finishes the current step with the time since the last check-off', async () => {
  let live = newLive({ words: [], len: 10, proj: 1, model: 'm', effort: 'high', cont: false })
  live = applyPlan(live, { items: [{ content: 'a', status: 'in_progress' }, { content: 'b', status: 'pending' }, { content: 'c', status: 'pending' }] }, 1)
  live = applyPlan({ ...live, t: 30_000 }, { advance: true }, 1)
  live = applyPlan({ ...live, t: 50_000 }, { done: [2], start: 3 }, 1)
  expect(live.plan.map(p => p.doneMs ?? null)).toEqual([30_000, 20_000, null])
  // A re-sent list keeps finished steps' times.
  live = applyPlan({ ...live, t: 60_000 }, { items: [{ content: 'a', status: 'completed' }, { content: 'b', status: 'completed' }, { content: 'c', status: 'in_progress' }] }, 1)
  expect(live.plan.map(p => p.doneMs ?? null)).toEqual([30_000, 20_000, null])
})

test('the row: whole-turn range first, the current step alone beside it', async () => {
  const m = emptyModel(3)
  let live = newLive({ words: [], len: 40, proj: 1, model: 'm', effort: 'high', cont: false })
  live = applyPlan(live, { items: ['a', 'b', 'c', 'd'].map((c, i) => ({ content: c, status: i === 0 ? 'in_progress' : 'pending' })) }, 1)
  live = applyPlan({ ...live, t: 20_000 }, { advance: true }, 1)
  live = { ...live, t: 25_000 }
  const st = stepEstimate(m, live)!
  expect([st.n, st.of, st.long]).toEqual([2, 4, false])
  const e = estimate(m, live)!
  // The step is one of three left, so it's well under the whole turn's estimate.
  expect(e.step!.remaining).toBeLessThan(e.mid)
  expect(e.step!.remaining).toBeGreaterThan(0)
  // A step running far past its prediction says so instead of counting down.
  expect(stepEstimate(m, { ...live, t: 3_600_000 })!.long).toBe(true)
})

test('fmtRange reads at a glance', async () => {
  expect(fmtRange(118_000, 245_000)).toBe('2m–4m')
  expect(fmtRange(40_000, 92_000)).toBe('40s–1m 30s')
  expect(fmtRange(11_000, 12_000)).toBe('~10s')
})

test('simulation: beats the v1 method and calibrates its 80% range', async () => {
  const r = rng(42)
  let m = emptyModel(7)
  const kinds = () => KINDS[Math.floor(r() * KINDS.length)]!
  // Cold start: the first 10 turns, with only the built-in guess and what it learns as it goes.
  for (let i = 0; i < 10; i++) m = play(m, r, kinds()).m
  const cold = evaluate(m.turns)
  expect(cold.samples).toBeGreaterThan(0)
  expect(cold.overall.shown!).toBeLessThan(1.5)
  // Train.
  for (let i = 0; i < 240; i++) m = play(m, r, kinds()).m
  // Measure on the next 120 turns, each predicted before it was learned from.
  for (let i = 0; i < 120; i++) m = play(m, r, kinds()).m
  const rep = evaluate(m.turns.slice(-120))
  expect(rep.overall.shown!).toBeLessThan(rep.overall.v1! * 0.8)
  expect(rep.coverage!).toBeGreaterThan(0.65)
  expect(rep.coverage!).toBeLessThan(0.95)
})

test('toolKey maps Antigravity tools alongside Claude Code tools', async () => {
  expect(toolKey('Bash', { command: 'npm test' })).toBe('Bash:npm test')
  expect(toolKey('Agent', { subagent_type: 'research' })).toBe('Agent:research')
  expect(toolKey('run_command', { CommandLine: 'cd app && npm test -- --watch=false' })).toBe('run_command:npm test')
  expect(toolKey('invoke_subagent', { TypeName: 'browser' })).toBe('invoke_subagent:browser')
  expect(toolKey('invoke_subagent', { Subagents: [{ TypeName: 'research' }] })).toBe('invoke_subagent:research')
  expect(toolKey('call_mcp_tool', { ServerName: 'github', ToolName: 'list_prs' })).toBe('mcp:github/list_prs')
  expect(toolKey('read_file', { Path: '/tmp/a.ts' })).toBe('read_file')
})

test('applyPlan handles Antigravity update_steps arrays and JSON strings', async () => {
  let live = newLive({ words: [], len: 10, proj: 1, model: 'm', effort: 'high', cont: false })
  live = applyPlan(
    live,
    {
      steps: JSON.stringify([
        { title: 'Inspect files', status: 'in_progress' },
        { title: 'Edit code', status: 'pending' },
        { title: 'Run tests', status: 'pending' },
        { title: 'Optional check', status: 'pending' },
      ]),
    },
    1,
  )
  expect(live.plan.length).toBe(4)
  expect(live.plan[0]?.status).toBe('in_progress')

  live = applyPlan(
    { ...live, t: 25_000 },
    {
      steps: [
        { title: 'Inspect files', status: 'done' },
        { title: 'Edit code', status: 'in_progress' },
        { title: 'Run tests', status: 'failed' },
        { title: 'Optional check', status: 'skipped' },
      ],
    },
    1,
  )
  expect(live.plan.map(p => p.status)).toEqual(['completed', 'in_progress', 'completed', 'completed'])
  // 3 newly completed steps split 25s equally; preserved on next update
  const each = 25_000 / 3
  expect(Math.abs((live.plan[0]?.doneMs ?? 0) - each) < 0.01).toBe(true)
  expect(live.plan[1]?.doneMs).toBeUndefined()
  expect(Math.abs((live.plan[2]?.doneMs ?? 0) - each) < 0.01).toBe(true)
  expect(Math.abs((live.plan[3]?.doneMs ?? 0) - each) < 0.01).toBe(true)
})
