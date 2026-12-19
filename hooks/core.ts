// turn-eta estimator core: pure functions over plain JSON data, no engine calls.
// Everything here is unit-tested and replayable (see evaluate()).
//
// Times are "active" milliseconds: wall time minus time spent waiting on the person
// (permission prompts, questions, plan approval). All estimates work in log space,
// because turn and step durations are roughly log-normal.

// ---------- types ----------

/** A learned running distribution of log(ms), with slow forgetting. */
export type LogStat = { n: number; mean: number; m2: number }

/** One prediction made during a turn, kept to measure accuracy afterwards. */
export type Sample = {
  /** active ms elapsed when the prediction was made */
  t: number
  /** predicted remaining ms per source (null: source had nothing to say) */
  knn: number | null
  plan: number | null
  pace: number | null
  /** the built-in cold-start prior */
  prior?: number | null
  /** v1's method, recomputed, as a baseline */
  v1: number | null
  /** the combined estimate shown, and its 80% range */
  mid: number
  lo: number
  hi: number
  /** whether task-list hints from Claude were in use */
  hinted: boolean
  /** the error-stats bucket the prediction was made in */
  b: string
}

/** A finished turn, as remembered. Holds no prompt text: only salted word hashes. */
export type TurnRecord = {
  at: number
  words: number[]
  len: number
  proj: number
  model: string
  effort: string
  cont: boolean
  /** active ms the turn took */
  total: number
  /** model requests in the turn */
  steps: number
  samples: Sample[]
}

/** Per-source error stats in log space, bucketed by elapsed active time. */
export type ErrStats = Record<string, { n: number; sse: number }>

export type Model = {
  version: 2
  salt: number
  turns: TurnRecord[]
  /** tool durations keyed "proj|tool key" and "*|tool key" */
  tools: Record<string, LogStat>
  /** model-request durations keyed "model|effort" */
  speed: Record<string, LogStat>
  /** per-step regression on log(ms): bias + word weights */
  stepBias: number
  stepW: Record<string, number>
  stepN: number
  /** hint calibration: log(actual) ≈ a + b·log(hint) */
  hint: { n: number; sx: number; sy: number; sxx: number; sxy: number }
  err: ErrStats
  /** interval width multiplier, tuned online so 80% ranges hold ~80% of the time */
  widen: number
  cover: { n: number; hits: number }
  hintsOn: boolean
  /** Antigravity-only: whether to inject a zero-token turn-start ETA banner (default true) */
  inlineEta?: boolean
  /** latest start time (epoch ms) of a turn learned from past transcripts */
  importedUntil?: number
}

export const MAX_TURNS = 300
const MAX_SAMPLES = 24
const MAX_TOOL_KEYS = 600
const MAX_STEP_WORDS = 4000
const Z80 = 1.2816

export const emptyModel = (salt: number): Model => ({
  version: 2,
  salt,
  turns: [],
  tools: {},
  speed: {},
  stepBias: Math.log(45_000),
  stepW: {},
  stepN: 0,
  hint: { n: 0, sx: 0, sy: 0, sxx: 0, sxy: 0 },
  err: {},
  widen: 1,
  cover: { n: 0, hits: 0 },
  hintsOn: false,
})

// ---------- small math ----------

const ln = (ms: number) => Math.log(Math.max(ms, 0) + 1000)
const unln = (x: number) => Math.max(0, Math.exp(x) - 1000)

/** Update a LogStat with one duration, forgetting old data slowly (window ~40). */
export const observe = (s: LogStat | undefined, ms: number): LogStat => {
  const x = ln(ms)
  const prev = s ?? { n: 0, mean: x, m2: 0 }
  const n = prev.n + 1
  const a = Math.max(1 / n, 1 / 40)
  const d = x - prev.mean
  const mean = prev.mean + a * d
  const m2 = (1 - a) * (prev.m2 + a * d * d)
  return { n, mean, m2 }
}

export const sd = (s: LogStat) => (s.n < 2 ? 0.8 : Math.sqrt(Math.max(s.m2, 0.0025)))

export const median = (xs: number[]): number | null => {
  if (xs.length === 0) return null
  const s = [...xs].sort((a, b) => a - b)
  const m = Math.floor(s.length / 2)
  return s.length % 2 ? s[m]! : (s[m - 1]! + s[m]!) / 2
}

/** Weighted quantile of values. */
export const wquantile = (vals: number[], ws: number[], q: number): number => {
  const idx = vals.map((_, i) => i).sort((a, b) => vals[a]! - vals[b]!)
  const total = ws.reduce((a, b) => a + b, 0)
  let acc = 0
  for (const i of idx) {
    acc += ws[i]!
    if (acc >= q * total) return vals[i]!
  }
  return vals[idx[idx.length - 1]!]!
}

// ---------- text features (hashed, salted; no text stored) ----------

const STOP = new Set(
  'the and for you that this with have can are but not was what your from just like will its it\'s then them they there their into also when how all any out get got use make please want need some could would should about thing things'.split(' '),
)

const fnv = (s: string, salt: number) => {
  let h = (0x811c9dc5 ^ salt) >>> 0
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i)
    h = Math.imul(h, 0x01000193) >>> 0
  }
  return h & 0xfffff
}

export const words = (text: string, salt: number, cap = 60): number[] => {
  const out = new Set<number>()
  for (const w of text.toLowerCase().split(/[^a-z0-9_]+/)) {
    if (w.length < 3 || STOP.has(w)) continue
    out.add(fnv(w, salt))
    if (out.size >= cap) break
  }
  return [...out]
}

export const hashStr = (s: string, salt: number) => fnv(s, salt)

/** Group a Bash command by its program and subcommand: "npm test", "git status". */
export const commandKey = (cmd: string): string => {
  let c = cmd.trim()
  // drop leading `cd dir &&` and env assignments
  c = c.replace(/^(cd\s+("[^"]*"|'[^']*'|\S+)\s*(&&|;)\s*)+/, '')
  c = c.replace(/^(\w+=("[^"]*"|'[^']*'|\S*)\s+)+/, '')
  const parts = c.split(/\s+/).filter(Boolean)
  const prog = (parts[0] ?? '').split('/').pop() ?? ''
  const sub = parts[1] && /^[a-z][\w:-]*$/i.test(parts[1]) ? ` ${parts[1]}` : ''
  return `${prog}${sub}`.slice(0, 60)
}

export const toolKey = (tool: string, input: Record<string, unknown>): string => {
  if (tool === 'Bash' && typeof input.command === 'string') return `Bash:${commandKey(input.command)}`
  if (tool === 'Agent' && typeof input.subagent_type === 'string') return `Agent:${input.subagent_type}`
  if (tool === 'run_command' && typeof input.CommandLine === 'string') return `run_command:${commandKey(input.CommandLine)}`
  if (tool === 'invoke_subagent') {
    if (typeof input.TypeName === 'string') return `invoke_subagent:${input.TypeName}`
    if (Array.isArray(input.Subagents)) {
      const first = input.Subagents[0] as Record<string, unknown> | undefined
      if (typeof first?.TypeName === 'string') return `invoke_subagent:${first.TypeName}`
    }
  }
  if (tool === 'call_mcp_tool' && typeof input.ServerName === 'string' && typeof input.ToolName === 'string') {
    return `mcp:${input.ServerName}/${input.ToolName}`
  }
  return tool
}

// ---------- learning tool and model-step durations ----------

const capKeys = <T>(rec: Record<string, T>, max: number): Record<string, T> => {
  const keys = Object.keys(rec)
  if (keys.length <= max) return rec
  const out: Record<string, T> = {}
  for (const k of keys.slice(keys.length - max)) out[k] = rec[k]!
  return out
}

export const learnTool = (m: Model, proj: number, key: string, ms: number): Model => {
  const tools = { ...m.tools }
  const local = `${proj}|${key}`
  const global = `*|${key}`
  delete tools[local] // re-insert at the end so capKeys drops the least recently used
  delete tools[global]
  tools[local] = observe(m.tools[local], ms)
  tools[global] = observe(m.tools[global], ms)
  return { ...m, tools: capKeys(tools, MAX_TOOL_KEYS) }
}

/** Typical duration of a tool, preferring this project's history. */
export const toolTypical = (m: Model, proj: number, key: string): { mid: number; s: number; n: number } | null => {
  const s = m.tools[`${proj}|${key}`]
  const use = s && s.n >= 2 ? s : m.tools[`*|${key}`]
  if (!use || use.n < 2) return null
  return { mid: unln(use.mean), s: sd(use), n: use.n }
}

/** Expected remaining ms of a running tool, given how long it has run (log-normal, conditioned). */
export const toolRemaining = (m: Model, proj: number, key: string, ranMs: number): number | null => {
  const t = toolTypical(m, proj, key)
  if (!t) return null
  // Median of the distribution conditioned on having lasted ranMs: sample-free approximation.
  const mu = ln(t.mid)
  const x = ln(ranMs)
  if (x < mu) return Math.max(0, t.mid - ranMs)
  // Past its median: expect roughly another (1 sd)-scaled fraction of what it has run.
  return Math.max(1000, unln(x + t.s * 0.7) - ranMs)
}

export const learnSpeed = (m: Model, key: string, ms: number): Model => ({
  ...m,
  speed: capKeys({ ...m.speed, [key]: observe(m.speed[key], ms) }, 60),
})

// ---------- per-step regression (task-list steps) ----------

const stepFeatures = (w: number[]) => w.map(String)

export const predictStep = (m: Model, w: number[], hint: number | null): number => {
  let x = m.stepBias
  for (const f of stepFeatures(w)) x += m.stepW[f] ?? 0
  if (hint !== null && hint > 0 && m.hint.n >= 5) {
    const h = m.hint
    const varx = h.sxx / h.n - (h.sx / h.n) ** 2
    const b = varx > 1e-6 ? (h.sxy / h.n - (h.sx / h.n) * (h.sy / h.n)) / varx : 1
    const a = h.sy / h.n - b * (h.sx / h.n)
    const fromHint = a + Math.max(0, Math.min(1.5, b)) * Math.log(hint * 1000)
    // Trust the hint more as its calibration data grows.
    const k = Math.min(0.7, h.n / 40)
    x = (1 - k) * x + k * fromHint
  } else if (hint !== null && hint > 0) {
    x = 0.7 * x + 0.3 * Math.log(hint * 1000)
  }
  return Math.exp(x)
}

export const learnStep = (m: Model, w: number[], hint: number | null, ms: number): Model => {
  const y = Math.log(Math.max(ms, 500))
  let x = m.stepBias
  const fs = stepFeatures(w)
  for (const f of fs) x += m.stepW[f] ?? 0
  const err = y - x
  const lr = 0.08
  const stepW = { ...m.stepW }
  for (const f of fs) stepW[f] = (stepW[f] ?? 0) + (lr * err) / Math.sqrt(fs.length + 1) - 0.002 * (stepW[f] ?? 0)
  let hint2 = m.hint
  if (hint !== null && hint > 0) {
    const hx = Math.log(hint * 1000)
    hint2 = { n: m.hint.n + 1, sx: m.hint.sx + hx, sy: m.hint.sy + y, sxx: m.hint.sxx + hx * hx, sxy: m.hint.sxy + hx * y }
  }
  return {
    ...m,
    stepBias: m.stepBias + lr * err * 0.5,
    stepW: capKeys(stepW, MAX_STEP_WORDS),
    stepN: m.stepN + 1,
    hint: hint2,
  }
}

// ---------- the live turn ----------

export type PlanStep = { w: number[]; hint: number | null; status: 'pending' | 'in_progress' | 'completed'; doneMs?: number }

export type LiveTurn = {
  /** rough kind of request, from its wording (for the cold-start prior only) */
  kind: Kind
  words: number[]
  len: number
  proj: number
  model: string
  effort: string
  cont: boolean
  /** active ms so far */
  t: number
  steps: number
  plan: PlanStep[]
  /** active ms at which the current plan step started */
  stepStart: number
  /** running tools: key and active-ms start */
  running: { key: string; start: number }[]
}

// ---------- estimators (each returns remaining ms as a log-normal: mid and log-sd) ----------

export type Est = { mid: number; s: number }

const similarity = (a: LiveTurn, b: TurnRecord): number => {
  const sa = new Set(a.words)
  let inter = 0
  for (const w of b.words) if (sa.has(w)) inter++
  const union = sa.size + b.words.length - inter
  let s = union === 0 ? 0.3 : inter / union
  s += 0.25 * Math.exp(-Math.abs(Math.log((a.len + 20) / (b.len + 20))))
  if (a.proj === b.proj) s *= 1.5
  if (a.model === b.model) s *= 1.15
  if (a.effort === b.effort) s *= 1.15
  if (a.cont === b.cont) s *= 1.3
  return s
}

/**
 * Similar past turns, conditioned on elapsed time: of turns like this one that ran
 * at least t, how much longer did they go? Gives its own honest spread.
 */
export const knnEstimate = (m: Model, live: LiveTurn): (Est & { support: number }) | null => {
  const n = m.turns.length
  if (n === 0) return null
  const vals: number[] = []
  const ws: number[] = []
  m.turns.forEach((r, i) => {
    if (r.total <= live.t) return
    const age = n - 1 - i
    const w = (similarity(live, r) ** 2 + 0.01) * 0.5 ** (age / 150)
    vals.push(ln(r.total - live.t))
    ws.push(w)
  })
  if (vals.length === 0) {
    // Longer than every remembered turn: no data. Be honest: wide, about half again.
    return { mid: Math.max(30_000, live.t * 0.5), s: 1.0, support: 0 }
  }
  const support = ws.reduce((a, b) => a + b, 0)
  const mid = wquantile(vals, ws, 0.5)
  const lo = wquantile(vals, ws, 0.1)
  const hi = wquantile(vals, ws, 0.9)
  const spread = Math.max((hi - lo) / (2 * Z80), 0.25)
  // Few or dissimilar neighbours: widen.
  const s = spread * (vals.length < 5 ? 1.5 : 1)
  return { mid: unln(mid), s, support }
}

/** Within-turn correction: mean log(actual/predicted) of finished steps, shrunk toward 0. */
const planCorrection = (m: Model, live: LiveTurn) => {
  const done = live.plan.filter(p => p.status === 'completed' && p.doneMs !== undefined)
  let logC = 0
  for (const d of done) logC += Math.log(Math.max(d.doneMs!, 500)) - Math.log(predictStep(m, d.w, d.hint))
  return { c: Math.exp(logC / (done.length + 2)), done }
}

/** The current task-list step: its number, the list's length, and what's left of it. */
export type StepEta = { n: number; of: number; remaining: number; long: boolean }

export const stepEstimate = (m: Model, live: LiveTurn): StepEta | null => {
  const i = live.plan.findIndex(p => p.status !== 'completed')
  if (i < 0) return null
  const { c } = planCorrection(m, live)
  const pred = predictStep(m, live.plan[i]!.w, live.plan[i]!.hint) * c
  const inStep = live.t - live.stepStart
  return { n: i + 1, of: live.plan.length, remaining: Math.max(pred - inStep, pred * 0.15), long: inStep > pred }
}

/** Task-list progress: predicted length of each remaining step, corrected by how this turn is going. */
export const planEstimate = (m: Model, live: LiveTurn): Est | null => {
  const left = live.plan.filter(p => p.status !== 'completed')
  if (live.plan.length === 0 || left.length === 0) return null
  const { c, done } = planCorrection(m, live)
  let rem = stepEstimate(m, live)!.remaining
  left.slice(1).forEach(p => (rem += predictStep(m, p.w, p.hint) * c))
  // Sum of independent steps is relatively tighter; fewer finished steps: wider.
  const s = 0.35 + 0.6 / Math.sqrt(left.length) + 0.4 / (done.length + 1)
  return { mid: rem, s }
}

/** Pace: remaining model requests (from similar turns) × this model's typical request time. */
export const paceEstimate = (m: Model, live: LiveTurn): Est | null => {
  // Imported history has no effort level: fall back to the model's own key.
  const exact = m.speed[`${live.model}|${live.effort}`]
  const sp = exact && exact.n >= 5 ? exact : m.speed[`${live.model}|`]
  if (!sp || sp.n < 5) return null
  const counts: number[] = []
  const ws: number[] = []
  for (const r of m.turns) {
    if (r.steps <= live.steps) continue
    counts.push(r.steps - live.steps)
    ws.push(similarity(live, r) ** 2 + 0.01)
  }
  if (counts.length < 3) return null
  const left = wquantile(counts, ws, 0.5)
  // A request's time includes the tool work that follows it, as speed learns it.
  return { mid: left * unln(sp.mean), s: 0.9 }
}

// ---------- cold start: a built-in prior that needs no history ----------

export type Kind = 'question' | 'small' | 'build' | 'cont' | 'other'

/**
 * Rough kind of a request, from its wording. Runs on the raw text at turn start;
 * only the kind is kept.
 */
export const classify = (text: string): Kind => {
  const t = text.trim().toLowerCase()
  if (t === '') return 'cont'
  const build = /\b(build|implement|create|make (me |a |an )|write (a|an|the) |refactor|migrate|redesign|rewrite|set ?up|scaffold|add (a|an|support)|port|integrate|plan out|research)\b/
  const small = /\b(fix|rename|change|update|tweak|bump|remove|delete|move|typo|format|lint|commit|push|run)\b/
  const question = /^(what|why|how|when|where|who|which|is|are|does|do|did|should|explain)\b|\?\s*$/
  // "can you build…?" is a request, not a question
  const request = /^(can|could|would|will) you\b|\bplease\b/
  if (t.length > 600) return 'build'
  if (question.test(t) && !request.test(t) && t.length < 300) return 'question'
  if (build.test(t)) return 'build'
  if (small.test(t)) return 'small'
  return 'other'
}

/**
 * Typical active length by kind, as median ms and log-sd. These are hand-set starting
 * guesses, not measurements: they only matter until your own turns replace them.
 */
export const PRIOR: Record<Kind, { median: number; s: number }> = {
  question: { median: 20_000, s: 0.9 },
  small: { median: 75_000, s: 1.0 },
  build: { median: 360_000, s: 1.0 },
  cont: { median: 45_000, s: 1.1 },
  other: { median: 60_000, s: 1.2 },
}

const erf = (x: number) => {
  // Abramowitz–Stegun 7.1.26, |error| < 1.5e-7
  const sgn = Math.sign(x)
  const a = Math.abs(x)
  const k = 1 / (1 + 0.3275911 * a)
  const y = 1 - ((((1.061405429 * k - 1.453152027) * k + 1.421413741) * k - 0.284496736) * k + 0.254829592) * k * Math.exp(-a * a)
  return sgn * y
}
export const Phi = (z: number) => 0.5 * (1 + erf(z / Math.SQRT2))
export const PhiInv = (p: number) => {
  let lo = -8
  let hi = 8
  for (let i = 0; i < 60; i++) {
    const mid = (lo + hi) / 2
    if (Phi(mid) < p) lo = mid
    else hi = mid
  }
  return (lo + hi) / 2
}

/**
 * Remaining ms at quantile q of a log-normal total (median, s), given it has already
 * run t: solve S(t + r) = q·S(t).
 */
export const conditionalRemaining = (median: number, s: number, t: number, q: number) => {
  const mu = Math.log(median)
  const St = t > 0 ? 1 - Phi((Math.log(t) - mu) / s) : 1
  const target = Math.max(1e-12, q * St)
  const total = Math.exp(mu + s * PhiInv(1 - target))
  return Math.max(0, total - t)
}

/** The cold-start prior, conditioned on elapsed time; fades as your own turns accumulate. */
export const priorEstimate = (m: Model, live: LiveTurn): Est => {
  const p = PRIOR[live.kind] ?? PRIOR.other
  const mid = conditionalRemaining(p.median, p.s, live.t, 0.5)
  const lo = conditionalRemaining(p.median, p.s, live.t, 0.9)
  const hi = conditionalRemaining(p.median, p.s, live.t, 0.1)
  const spread = Math.max((ln(hi) - ln(lo)) / (2 * Z80), 0.3)
  // Worth about 5 turns of your own history; after that it steps back.
  return { mid, s: spread * Math.sqrt(1 + m.turns.length / 5) }
}

/** v1's method, kept only as the baseline that accuracy stats compare against. */
export const v1Estimate = (m: Model, live: LiveTurn): number | null => {
  const done = live.plan.filter(p => p.status === 'completed' && p.doneMs !== undefined)
  const left = live.plan.length - done.length
  if (done.length > 0 && left > 0) {
    const avg = done.reduce((a, p) => a + p.doneMs!, 0) / done.length
    return Math.max(0, avg * left - (live.t - live.stepStart))
  }
  const typ = median(m.turns.map(r => r.total))
  return typ === null ? null : Math.max(0, typ - live.t)
}

export const bucket = (t: number, hasPlanDone: boolean) => {
  const b = t < 10_000 ? 0 : t < 30_000 ? 1 : t < 90_000 ? 2 : t < 300_000 ? 3 : 4
  return `${b}${hasPlanDone ? 'p' : ''}`
}

/** Learned log-error sd of a source in a bucket, or the fallback until there's enough data. */
const learnedS = (m: Model, source: string, b: string, fallback: number) => {
  const e = m.err[`${source}:${b}`]
  if (!e || e.n < 8) return fallback
  return Math.sqrt(e.sse / e.n)
}

export type Estimate = {
  mid: number
  lo: number
  hi: number
  basis: string
  confident: boolean
  parts: { prior: number; knn: number | null; plan: number | null; pace: number | null; v1: number | null }
  tool?: { key: string; remaining: number | null }
  /** the current task-list step alone; never more than the whole turn's middle estimate */
  step?: StepEta
}

/** Combine the sources by inverse variance (in log space), then apply the online calibration. */
export const estimate = (m: Model, live: LiveTurn): Estimate | null => {
  const knn = knnEstimate(m, live)
  const prior = priorEstimate(m, live)
  const plan = planEstimate(m, live)
  const pace = paceEstimate(m, live)
  const v1 = v1Estimate(m, live)
  const hasPlanDone = live.plan.some(p => p.status === 'completed')
  const b = bucket(live.t, hasPlanDone)
  const srcs: [string, Est | null][] = [
    ['prior', prior],
    ['knn', knn],
    ['plan', plan],
    ['pace', pace],
  ]
  let num = 0
  let den = 0
  let minS = Infinity
  for (const [name, e] of srcs) {
    if (!e) continue
    const s = learnedS(m, name, b, e.s)
    const w = 1 / (s * s)
    num += w * ln(e.mid)
    den += w
    minS = Math.min(minS, s)
  }
  // A tool known to be running sets a floor on what's left.
  let tool: Estimate['tool']
  let floor = 0
  if (live.running.length > 0) {
    const r = live.running[0]!
    const rem = toolRemaining(m, live.proj, r.key, live.t - r.start)
    tool = { key: r.key, remaining: rem }
    if (rem !== null) floor = rem
  }
  if (den === 0) return null
  const mu = num / den
  // Sources overlap in what they know, so don't let combining shrink the range below the best one.
  const s = Math.max(Math.sqrt(1 / den), minS * 0.85) * m.widen
  const parts = { prior: prior.mid, knn: knn?.mid ?? null, plan: plan?.mid ?? null, pace: pace?.mid ?? null, v1 }
  let mid = unln(mu)
  if (mid < floor) mid = floor
  const lo = Math.max(floor, unln(mu - Z80 * s))
  const hi = Math.max(mid, unln(mu + Z80 * s))
  const done = live.plan.filter(p => p.status === 'completed').length
  const basis =
    live.plan.length > 0
      ? `step ${Math.min(done + 1, live.plan.length)}/${live.plan.length}`
      : m.turns.length < 5
        ? 'rough guess, still learning'
        : knn && knn.support > 0.5
          ? 'similar past turns'
          : 'all past turns'
  const confident = m.turns.length >= 10 && s < 0.9
  let step = stepEstimate(m, live) ?? undefined
  if (step) {
    // A running command belongs to the current step; the step can't outlast the whole turn.
    const r = Math.min(Math.max(step.remaining, floor), Math.max(mid, floor))
    step = { ...step, remaining: r }
  }
  return {
    step,
    mid,
    lo,
    hi,
    basis,
    confident,
    parts,
    tool,
  }
}

// ---------- recording a finished turn: learn from its samples ----------

export const thinSamples = (xs: Sample[], max = MAX_SAMPLES): Sample[] => {
  if (xs.length <= max) return xs
  const out: Sample[] = []
  for (let i = 0; i < max; i++) out.push(xs[Math.round((i * (xs.length - 1)) / (max - 1))]!)
  return out
}

export const finishTurn = (m: Model, live: LiveTurn, samples: Sample[], at: number): Model => {
  const total = live.t
  const err = { ...m.err }
  let { n, hits } = m.cover
  let widen = m.widen
  for (const s of samples) {
    const actual = total - s.t
    if (actual < 0) continue
    const b = s.b
    const add = (name: string, pred: number | null) => {
      if (pred === null) return
      const d = ln(pred) - ln(actual)
      const key = `${name}:${b}`
      const prev = err[key] ?? { n: 0, sse: 0 }
      // forget slowly so the stats follow changes in how you work
      const decay = prev.n >= 200 ? 199 / 200 : 1
      err[key] = { n: Math.min(prev.n + 1, 200), sse: prev.sse * decay + d * d }
    }
    add('prior', s.prior ?? null)
    add('knn', s.knn)
    add('plan', s.plan)
    add('pace', s.pace)
    const hit = actual >= s.lo && actual <= s.hi
    n++
    if (hit) hits++
    // Online calibration toward 80% coverage: equilibrium where 0.8·ln(0.99) + 0.2·ln(1.04) ≈ 0.
    widen = Math.min(3, Math.max(0.5, widen * (hit ? 0.99 : 1.04)))
  }
  const rec: TurnRecord = {
    at,
    words: live.words,
    len: live.len,
    proj: live.proj,
    model: live.model,
    effort: live.effort,
    cont: live.cont,
    total,
    steps: live.steps,
    samples: thinSamples(samples),
  }
  return { ...m, err, widen, cover: { n, hits }, turns: [...m.turns, rec].slice(-MAX_TURNS) }
}

// ---------- accuracy report (also the offline replay evaluator) ----------

export type Report = {
  turns: number
  samples: number
  /** median relative error, overall and by how far through the turn the prediction was made */
  byFrac: { label: string; n: number; shown: number | null; v1: number | null }[]
  overall: { shown: number | null; v1: number | null; prior: number | null; knn: number | null; plan: number | null; pace: number | null }
  coverage: number | null
  hinted: { n: number; err: number | null }
  unhinted: { n: number; err: number | null }
}

const relErr = (pred: number, actual: number) => Math.exp(Math.abs(ln(pred) - ln(actual))) - 1

export const evaluate = (turns: TurnRecord[]): Report => {
  const fr = [
    { label: '0–25%', lo: 0, hi: 0.25 },
    { label: '25–50%', lo: 0.25, hi: 0.5 },
    { label: '50–75%', lo: 0.5, hi: 0.75 },
    { label: '75–100%', lo: 0.75, hi: 1.01 },
  ]
  const acc: Record<string, number[]> = {}
  const push = (k: string, v: number) => (acc[k] ??= []).push(v)
  let samples = 0
  let inside = 0
  for (const r of turns) {
    for (const s of r.samples) {
      const actual = r.total - s.t
      if (actual < 0 || r.total <= 0) continue
      samples++
      const f = s.t / r.total
      const b = fr.find(x => f >= x.lo && f < x.hi)!.label
      const e = relErr(s.mid, actual)
      push('shown', e)
      push(`shown:${b}`, e)
      push(s.hinted ? 'hinted' : 'unhinted', s.plan === null ? e : relErr(s.plan, actual))
      if (actual >= s.lo && actual <= s.hi) inside++
      for (const k of ['prior', 'knn', 'plan', 'pace', 'v1'] as const) {
        const p = s[k]
        if (p === null || p === undefined) continue
        push(k, relErr(p, actual))
        if (k === 'v1') push(`v1:${b}`, relErr(p, actual))
      }
    }
  }
  const med = (k: string) => median(acc[k] ?? [])
  return {
    turns: turns.length,
    samples,
    byFrac: fr.map(x => ({ label: x.label, n: (acc[`shown:${x.label}`] ?? []).length, shown: med(`shown:${x.label}`), v1: med(`v1:${x.label}`) })),
    overall: { shown: med('shown'), v1: med('v1'), prior: med('prior'), knn: med('knn'), plan: med('plan'), pace: med('pace') },
    coverage: samples ? inside / samples : null,
    hinted: { n: (acc.hinted ?? []).length, err: med('hinted') },
    unhinted: { n: (acc.unhinted ?? []).length, err: med('unhinted') },
  }
}

// ---------- formatting ----------

export const fmt = (ms: number) => {
  const sec = Math.max(0, Math.round(ms / 1000))
  if (sec < 60) return `${sec}s`
  const m = Math.floor(sec / 60)
  if (m < 60) return sec < 600 ? `${m}m ${String(sec % 60).padStart(2, '0')}s` : `${m}m`
  return `${Math.floor(m / 60)}h ${m % 60}m`
}

/** "2–4m", "40s–1m 30s": a range that reads at a glance. */
export const fmtRange = (lo: number, hi: number) => {
  const r = (ms: number) => (ms >= 120_000 ? Math.round(ms / 60_000) * 60_000 : ms >= 20_000 ? Math.round(ms / 10_000) * 10_000 : Math.round(ms / 5000) * 5000)
  const f = (ms: number) => (ms >= 120_000 ? `${Math.round(ms / 60_000)}m` : fmt(ms))
  const a = r(lo)
  const b = Math.max(r(hi), a)
  return a === b ? `~${f(a)}` : `${f(a)}–${f(b)}`
}

const pct = (x: number | null) => (x === null ? '—' : `${Math.round(x * 100)}%`)

export const formatReport = (r: Report, m: Model, opts?: { showHints?: boolean }): string => {
  if (r.samples === 0) return 'turn-eta: no finished turns measured yet. Stats appear after a few turns.'
  const showHints = opts?.showHints ?? true
  const lines = [
    `turn-eta accuracy over ${r.turns} turns (${r.samples} predictions)`,
    ``,
    `Typical error of the ETA shown (median, lower is better):`,
    `  overall           ${pct(r.overall.shown)}   (v1 method: ${pct(r.overall.v1)})`,
    ...r.byFrac.map(b => `  at ${b.label.padEnd(8)} of turn ${pct(b.shown).padStart(5)}   (v1: ${pct(b.v1)})   n=${b.n}`),
    ``,
    `80% range held the real finish: ${pct(r.coverage)} of the time (target 80%)`,
    ``,
    `By source: built-in guess ${pct(r.overall.prior)} · similar turns ${pct(r.overall.knn)} · task list ${pct(r.overall.plan)} · pace ${pct(r.overall.pace)}`,
  ]
  if (showHints) {
    lines.push(
      `Claude's step hints: ${m.hintsOn ? 'on' : 'off'} · task-list error with hints ${pct(r.hinted.err)} (n=${r.hinted.n}), without ${pct(r.unhinted.err)} (n=${r.unhinted.n})`,
    )
  }
  return lines.join('\n')
}

/** The record of one prediction, for accuracy stats. */
const rnd = (x: number | null) => (x === null ? null : Math.round(x))

export const makeSample = (live: LiveTurn, e: Estimate, hinted: boolean): Sample => ({
  t: Math.round(live.t),
  prior: Math.round(e.parts.prior),
  knn: rnd(e.parts.knn),
  plan: rnd(e.parts.plan),
  pace: rnd(e.parts.pace),
  v1: rnd(e.parts.v1),
  mid: Math.round(e.mid),
  lo: Math.round(e.lo),
  hi: Math.round(e.hi),
  hinted,
  b: bucket(live.t, live.plan.some(p => p.status === 'completed')),
})

export const newLive = (f: { kind?: Kind; words: number[]; len: number; proj: number; model: string; effort: string; cont: boolean }): LiveTurn => ({
  ...f,
  kind: f.kind ?? (f.cont ? 'cont' : 'other'),
  t: 0,
  steps: 0,
  plan: [],
  stepStart: 0,
  running: [],
})

type PlanItemIn = { content?: unknown; status?: unknown; est_s?: unknown }

const normalizeStepsArg = (raw: unknown): PlanItemIn[] | null => {
  let parsed: unknown = raw
  if (typeof raw === 'string') {
    try {
      parsed = JSON.parse(raw)
    } catch {
      return null
    }
  }
  if (!Array.isArray(parsed)) return null
  return parsed.map(item => {
    const s = (item ?? {}) as Record<string, unknown>
    const status =
      s.status === 'done' || s.status === 'skipped' || s.status === 'failed'
        ? 'completed'
        : s.status === 'in_progress'
          ? 'in_progress'
          : 'pending'
    return {
      content: typeof s.title === 'string' ? s.title : '',
      status,
    }
  })
}

/**
 * Apply a task-list update (Claude Code's update_plan or Antigravity's update_steps)
 * to the live turn. Accepts { items }, { steps }, { advance }, { done, start }.
 */
export const applyPlan = (live: LiveTurn, args: Record<string, unknown>, salt: number): LiveTurn => {
  let plan = live.plan.map(p => ({ ...p }))
  let stepStart = live.stepStart
  const finish = (idx: number[]) => {
    const fresh = idx.filter(i => plan[i] && plan[i]!.status !== 'completed')
    if (fresh.length === 0) return
    const each = (live.t - stepStart) / fresh.length
    for (const i of fresh) plan[i] = { ...plan[i]!, status: 'completed', doneMs: each }
    stepStart = live.t
  }
  const rawItems = Array.isArray(args.items) ? (args.items as PlanItemIn[]) : normalizeStepsArg(args.steps)
  if (rawItems) {
    const items = rawItems
    const sameList = items.length === plan.length
    const newlyDone: number[] = []
    const next: PlanStep[] = items.map((it, i) => {
      const w = words(typeof it.content === 'string' ? it.content : '', salt, 20)
      const prev = sameList ? plan[i] : plan.find(p => p.w.join() === w.join())
      const hint = typeof it.est_s === 'number' && it.est_s > 0 ? it.est_s : prev?.hint ?? null
      const wasDone = prev?.status === 'completed'
      if (it.status === 'completed') {
        if (wasDone) return { w, hint, status: 'completed', doneMs: prev!.doneMs }
        newlyDone.push(i)
        return { w, hint, status: 'pending' }
      }
      return { w, hint, status: it.status === 'in_progress' ? 'in_progress' : 'pending' }
    })
    plan = next
    finish(newlyDone)
  }
  const cur = () => plan.findIndex(p => p.status !== 'completed')
  if (args.advance === true) {
    const i = cur()
    if (i >= 0) finish([i])
  }
  if (Array.isArray(args.done)) finish((args.done as unknown[]).filter((x): x is number => typeof x === 'number').map(x => x - 1))
  return { ...live, plan, stepStart }
}

/** Plan steps that just finished, for learning: [features, hint, ms]. */
export const finishedSteps = (before: LiveTurn, after: LiveTurn): [number[], number | null, number][] => {
  const out: [number[], number | null, number][] = []
  after.plan.forEach((p, i) => {
    const was = before.plan[i]
    if (p.status === 'completed' && p.doneMs !== undefined && !(was && was.status === 'completed' && was.w.join() === p.w.join())) out.push([p.w, p.hint, p.doneMs])
  })
  return out
}
