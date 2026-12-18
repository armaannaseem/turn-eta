// Learning from past Claude Code transcripts (~/.claude/projects/*/*.jsonl).
//
// parseTranscript() turns one transcript's lines into turn traces: timing only, plus
// salted word hashes of each prompt (the text itself is dropped here). replay() then runs
// the live estimator over those traces in time order, exactly as if it had been installed
// back then: it learns tool, step and pace times, records predictions, and scores them.
// So an import is also a back-test.
//
// Transcripts don't record when Claude was waiting on the person, so waits are inferred:
// questions and plan approvals are removed entirely; a fast tool (edit, read, ...) that
// took more than 5s is assumed to have waited on a permission prompt for the excess; and
// any silent gap over 10 minutes outside a running tool is dropped. Other tools' waits
// can't be told apart from work, so turns from sessions that ask before running commands
// are kept but their command timings are not learned.

import {
  applyPlan,
  classify,
  estimate,
  finishTurn,
  finishedSteps,
  hashStr,
  learnSpeed,
  learnStep,
  learnTool,
  makeSample,
  newLive,
  toolKey,
  words,
  type Kind,
  type Model,
  type Sample,
} from './core'

export type TraceEvent =
  | { t: number; k: 'step' }
  | { t: number; k: 'plan'; args: Record<string, unknown> }
  | { t: number; k: 'tool'; key: string; start: number; learn: boolean }

export type Trace = {
  at: number
  kind: Kind
  words: number[]
  len: number
  proj: number
  model: string
  cont: boolean
  total: number
  steps: number
  events: TraceEvent[]
}

const HUMAN_TOOLS = new Set(['AskUserQuestion', 'ExitPlanMode', 'mcp__ccd_session__start_session', 'mcp__ccd_turn__wrap_up'])
const FAST_TOOLS = new Set([
  'Edit', 'Write', 'MultiEdit', 'NotebookEdit', 'Read', 'Glob', 'Grep', 'TodoWrite', 'ToolSearch', 'mcp__ccd_turn__update_plan',
])
const PERMISSIVE = new Set(['bypassPermissions', 'auto', 'dontAsk'])
const IDLE_GAP = 10 * 60_000
const MAX_TURN = 3 * 60 * 60_000

type Entry = {
  type?: string
  isSidechain?: boolean
  isMeta?: boolean
  timestamp?: string
  cwd?: string
  permissionMode?: string
  turnOrigin?: string
  message?: { id?: string; model?: string; content?: unknown }
}

type Block = { type?: string; text?: string; id?: string; name?: string; input?: unknown; tool_use_id?: string }

const promptText = (e: Entry): string | null => {
  const c = e.message?.content
  if (typeof c === 'string') return c
  if (Array.isArray(c)) {
    const blocks = c as Block[]
    if (blocks.some(b => b.type === 'tool_result')) return null
    const t = blocks.filter(b => b.type === 'text').map(b => b.text ?? '').join('\n')
    return t === '' ? null : t
  }
  return null
}

/** Is this user entry the start of a Claude turn (not a tool result, a note, or a local command)? */
const startsTurn = (e: Entry, text: string) => {
  if (e.isMeta) return false
  const head = text.trimStart().slice(0, 40)
  if (/^<(local-command|command-name|command-message|bash-input|bash-stdout|bash-stderr)/.test(head)) return false
  return true
}

export type SlimEntry = Entry & { ms: number }

const slimInput = (name: string, input: unknown): Record<string, unknown> => {
  const i = (input ?? {}) as Record<string, unknown>
  if (name === 'Bash') return { command: typeof i.command === 'string' ? i.command.slice(0, 300) : '' }
  if (name === 'Agent') return { subagent_type: i.subagent_type }
  if (name === 'mcp__ccd_turn__update_plan') return i
  return {}
}

/**
 * One transcript line → the few fields the parser needs, or null. Keeps memory small:
 * tool results, images and long texts are dropped here.
 */
export const slimLine = (line: string): SlimEntry | null => {
  if (line.length < 20) return null
  if (!line.includes('"type":"user"') && !line.includes('"type":"assistant"')) return null
  let e: Entry
  try {
    e = JSON.parse(line) as Entry
  } catch {
    return null
  }
  if ((e.type !== 'user' && e.type !== 'assistant') || e.isSidechain || !e.timestamp) return null
  const ms = Date.parse(e.timestamp)
  if (!Number.isFinite(ms)) return null
  const c = e.message?.content
  let content: unknown
  if (typeof c === 'string') content = c.slice(0, 4000)
  else if (Array.isArray(c)) {
    content = (c as Block[]).flatMap((b): Block[] => {
      if (b.type === 'text') return [{ type: 'text', text: (b.text ?? '').slice(0, 4000) }]
      if (b.type === 'tool_result') return [{ type: 'tool_result', tool_use_id: b.tool_use_id }]
      if (b.type === 'tool_use') return [{ type: 'tool_use', id: b.id, name: b.name, input: slimInput(b.name ?? '', b.input) }]
      return []
    })
  }
  return {
    type: e.type,
    isMeta: e.isMeta,
    timestamp: e.timestamp,
    cwd: e.cwd,
    permissionMode: e.permissionMode,
    turnOrigin: e.turnOrigin,
    message: { id: e.message?.id, model: e.message?.model, content },
    ms,
  }
}

/** One transcript's text → turn traces. */
export const parseTranscript = (text: string, salt: number): Trace[] =>
  parseEntries(text.split('\n').map(slimLine).filter((x): x is SlimEntry => x !== null), salt)

/** Slimmed entries of one transcript → turn traces. */
export const parseEntries = (input: SlimEntry[], salt: number): Trace[] => {
  const entries = [...input]
  entries.sort((a, b) => a.ms - b.ms)

  const traces: Trace[] = []
  let i = 0
  while (i < entries.length) {
    const e = entries[i]!
    const text = e.type === 'user' ? promptText(e) : null
    if (text === null || !startsTurn(e, text)) {
      i++
      continue
    }
    // The turn runs until the next turn start.
    let j = i + 1
    while (j < entries.length) {
      const n = entries[j]!
      const nt = n.type === 'user' ? promptText(n) : null
      if (nt !== null && startsTurn(n, nt)) break
      j++
    }
    const turn = entries.slice(i, j)
    i = j
    const lastAsst = [...turn].reverse().find(x => x.type === 'assistant')
    if (!lastAsst) continue

    const start = e.ms
    const permissive = PERMISSIVE.has(e.permissionMode ?? '')
    // Waits to remove: [fromMs, toMs] wall intervals.
    const waits: [number, number][] = []
    const open = new Map<string, { name: string; input: Record<string, unknown>; ms: number }>()
    const toolEnds: { name: string; input: Record<string, unknown>; s: number; e: number }[] = []
    const stepMs: number[] = []
    const plans: { ms: number; args: Record<string, unknown> }[] = []
    const seenMsg = new Set<string>()
    let model = ''
    let prev = start
    for (const x of turn) {
      if (x.ms > lastAsst.ms) break
      // Silent gap with no tool running: the person was away (or the session was idle).
      if (open.size === 0 && x.ms - prev > IDLE_GAP) waits.push([prev, x.ms])
      prev = x.ms
      const blocks = Array.isArray(x.message?.content) ? (x.message!.content as Block[]) : []
      if (x.type === 'assistant') {
        const id = x.message?.id ?? `${x.ms}`
        if (!seenMsg.has(id)) {
          seenMsg.add(id)
          stepMs.push(x.ms)
        }
        if (x.message?.model && !x.message.model.startsWith('<')) model = x.message.model
        for (const b of blocks) {
          if (b.type !== 'tool_use' || !b.id || !b.name) continue
          const input = (b.input ?? {}) as Record<string, unknown>
          open.set(b.id, { name: b.name, input, ms: x.ms })
          if (b.name === 'mcp__ccd_turn__update_plan') plans.push({ ms: x.ms, args: input })
        }
      } else {
        for (const b of blocks) {
          if (b.type !== 'tool_result' || !b.tool_use_id) continue
          const o = open.get(b.tool_use_id)
          if (!o) continue
          open.delete(b.tool_use_id)
          const gap = x.ms - o.ms
          if (HUMAN_TOOLS.has(o.name)) waits.push([o.ms, x.ms])
          else if (FAST_TOOLS.has(o.name) && gap > 5000) waits.push([o.ms + 5000, x.ms])
          else toolEnds.push({ name: o.name, input: o.input, s: o.ms, e: x.ms })
        }
      }
    }
    // Active time of a wall instant: wall offset minus the waits before it.
    const merged = waits.sort((a, b) => a[0] - b[0]).reduce<[number, number][]>((acc, w) => {
      const last = acc[acc.length - 1]
      if (last && w[0] <= last[1]) last[1] = Math.max(last[1], w[1])
      else acc.push([w[0], w[1]])
      return acc
    }, [])
    const active = (ms: number) => {
      let off = ms - start
      for (const [a, b] of merged) {
        if (a >= ms) break
        off -= Math.min(b, ms) - a
      }
      return Math.max(0, off)
    }
    const total = active(lastAsst.ms)
    if (total <= 0 || total > MAX_TURN) continue

    const events: TraceEvent[] = []
    for (const s of stepMs) events.push({ t: active(s), k: 'step' })
    for (const p of plans) events.push({ t: active(p.ms), k: 'plan', args: p.args })
    for (const t of toolEnds) {
      events.push({
        t: active(t.e),
        k: 'tool',
        key: toolKey(t.name, t.input),
        start: active(t.s),
        // Command timings only where nothing could have stopped to ask the person.
        learn: permissive || !(t.name === 'Bash' || t.name.startsWith('mcp__')),
      })
    }
    events.sort((a, b) => a.t - b.t)
    const cont = e.turnOrigin !== undefined && e.turnOrigin !== 'human'
    traces.push({
      at: start,
      kind: cont ? 'cont' : classify(text),
      words: words(cont ? '' : text, salt, 40),
      len: cont ? 0 : text.length,
      proj: hashStr(e.cwd ?? '', 0),
      model,
      cont,
      total,
      steps: stepMs.length,
      events,
    })
  }
  return traces
}

/** Times at which the live mod would have sampled a prediction: every 5s, thinned to 24. */
export const sampleTimes = (total: number): number[] => {
  const n = Math.floor(total / 5000)
  if (n <= 24) return Array.from({ length: n + 1 }, (_, i) => i * 5000).filter(t => t < total)
  return Array.from({ length: 24 }, (_, i) => Math.round((i * (total - 1)) / 23))
}

/**
 * Run the estimator over past turns in time order, learning as it goes, exactly as the
 * live mod would have. Each turn is predicted before it is learned from.
 */
export const replay = (m0: Model, traces: Trace[]): Model => {
  let m = m0
  for (const tr of [...traces].sort((a, b) => a.at - b.at)) {
    let live = newLive({ kind: tr.kind, words: tr.words, len: tr.len, proj: tr.proj, model: tr.model, effort: '', cont: tr.cont })
    const samples: Sample[] = []
    let ei = 0
    let lastStep: number | null = null
    const advanceTo = (t: number) => {
      while (ei < tr.events.length && tr.events[ei]!.t <= t) {
        const ev = tr.events[ei++]!
        live = { ...live, t: ev.t }
        if (ev.k === 'step') {
          if (lastStep !== null) m = learnSpeed(m, `${tr.model}|`, ev.t - lastStep)
          lastStep = ev.t
          live = { ...live, steps: live.steps + 1 }
        } else if (ev.k === 'plan') {
          const before = live
          live = applyPlan(live, ev.args, m.salt)
          for (const [w, h, ms] of finishedSteps(before, live)) m = learnStep(m, w, h, ms)
        } else if (ev.learn) {
          m = learnTool(m, tr.proj, ev.key, ev.t - ev.start)
        }
      }
    }
    for (const ts of sampleTimes(tr.total)) {
      advanceTo(ts)
      const running = tr.events
        .filter((ev): ev is Extract<TraceEvent, { k: 'tool' }> => ev.k === 'tool' && ev.start <= ts && ev.t > ts)
        .map(ev => ({ key: ev.key, start: ev.start }))
      live = { ...live, t: ts, running }
      const est = estimate(m, live)
      if (est) samples.push(makeSample(live, est, false))
    }
    advanceTo(Infinity)
    m = finishTurn(m, { ...live, t: tr.total, running: [] }, samples, tr.at)
  }
  return m
}
