import { atom, read, update } from 'claude-code'
import type { EngineInterface, Register, Timer } from 'claude-code'

import type { View } from '../types'
import { parseEntries, replay, slimLine, type SlimEntry, type Trace } from './transcripts'
import {
  applyPlan,
  classify,
  emptyModel,
  estimate,
  evaluate,
  finishTurn,
  finishedSteps,
  fmt,
  fmtRange,
  formatReport,
  hashStr,
  learnSpeed,
  learnStep,
  learnTool,
  MAX_TURNS,
  makeSample,
  newLive,
  toolKey,
  toolTypical,
  words,
  type LiveTurn,
  type Model,
  type Sample,
} from './core'

const view = atom({ plugin: 'turn-eta', key: 'view' } as const, null)

const STORE_KEY = 'model-v2'
const PLAN_TOOL = 'mcp__ccd_turn__update_plan'
/** Tools whose whole run is the person deciding something: the clock pauses for them. */
const HUMAN_TOOLS = new Set(['AskUserQuestion', 'ExitPlanMode', 'mcp__ccd_session__start_session'])
const SAMPLE_EVERY_MS = 5000

const HINT_SECTION = {
  id: 'turn-eta:hints',
  scope: 'session',
  text: 'When you call mcp__ccd_turn__update_plan with items, add to each item an integer field est_s: your estimate, in seconds, of how long that step will take you.',
} as const

type Turn = {
  live: LiveTurn
  wallStart: number
  pausedMs: number
  pauseIds: Set<string>
  pauseStart: number
  samples: Sample[]
  lastSampleT: number
  lastStepT: number | null
  hinted: boolean
}

// Module state: rebuilt on reload; the learned model lives in $.store.
const S: {
  model: Model | null
  turn: Turn | null
  ticker: Timer | null
  proj: number
  lastModel: string
  lastEffort: string
  running: Map<string, { key: string; start: number }>
} = { model: null, turn: null, ticker: null, proj: 0, lastModel: '', lastEffort: '', running: new Map() }

async function loadModel($: EngineInterface): Promise<Model> {
  if (S.model) return S.model
  const stored = (await $.store.get(STORE_KEY)) as Model | undefined
  if (stored && stored.version === 2) S.model = stored
  else {
    const salt = Math.floor(Math.random() * 0xffffffff) >>> 0
    S.model = emptyModel(salt)
    await $.store.set(STORE_KEY, S.model)
  }
  return S.model
}

async function saveModel($: EngineInterface) {
  if (S.model) await $.store.set(STORE_KEY, S.model)
}

/** Active ms of the turn: wall time minus time spent waiting on the person. */
function activeMs(t: Turn, wall: number) {
  const pausing = t.pauseIds.size > 0 ? wall - t.pauseStart : 0
  return Math.max(0, wall - t.wallStart - t.pausedMs - pausing)
}

function pause(t: Turn, id: string, wall: number) {
  if (t.pauseIds.has(id)) return
  if (t.pauseIds.size === 0) t.pauseStart = wall
  t.pauseIds.add(id)
}

function resume(t: Turn, id: string, wall: number) {
  if (!t.pauseIds.delete(id)) return
  if (t.pauseIds.size === 0) t.pausedMs += wall - t.pauseStart
}

async function tick($: EngineInterface) {
  const t = S.turn
  const m = S.model
  if (!t || !m) return
  const wall = await $.clock.now()
  t.live = { ...t.live, t: activeMs(t, wall), running: [...S.running.values()] }
  const paused = t.pauseIds.size > 0
  const e = estimate(m, t.live)
  if (e && !paused && t.live.t - t.lastSampleT >= SAMPLE_EVERY_MS) {
    t.samples.push(makeSample(t.live, e, t.hinted))
    t.lastSampleT = t.live.t
  }
  let tool: string | null = null
  const r = t.live.running[0]
  if (r) {
    const typ = toolTypical(m, S.proj, r.key)
    const name = r.key.replace(/^Bash:/, '')
    tool = typ ? `${name} running, usually ${fmt(typ.mid)}` : `${name} running`
  }
  const st = e?.step
  const v: View = {
    kind: 'live',
    range: e ? fmtRange(e.lo, e.hi) : null,
    step: st ? `step ${st.n}/${st.of}: ${st.long ? 'running long' : `~${fmt(st.remaining)} left`}` : null,
    basis: e ? e.basis : 'learning your turn times',
    elapsed: fmt(t.live.t),
    paused,
    tool,
    confident: e?.confident ?? false,
    over: e !== null && e.hi < 1000,
  }
  await update($, view, () => v)
  $.ui.status(
    paused
      ? `ETA paused: waiting for you · ${v.elapsed} active`
      : v.range
        ? `All done in ${v.range}${v.step ? ` · ${v.step}` : ''} · ${v.elapsed} active`
        : `${v.elapsed} active · ETA after a few turns`,
  )
}

// ---------- learning from past transcripts (/eta learn) ----------
// Work is done a slice at a time on a timer (one 4 MiB read, or 50 turns replayed, per
// tick) so no single dispatch runs long, and the session stays responsive.

const LEARN_MAX_FILES = 200
const LEARN_MAX_BYTES = 400 * 1024 * 1024
const CHUNK = 4 * 1024 * 1024
const MAX_CARRY = 64 * 1024 * 1024

type LearnJob = {
  files: { path: string; size: number }[]
  fi: number
  offset: number
  carry: string
  slim: SlimEntry[]
  traces: Trace[]
  ri: number
}
let job: LearnJob | null = null

async function startLearn($: EngineInterface): Promise<string> {
  if (job) return 'turn-eta: already learning from your past transcripts; progress is in the status line.'
  const here = (await $.session.info()).transcriptPath
  const root = here.split('/').slice(0, -2).join('/')
  if (!root.endsWith('/projects')) return "turn-eta: couldn't find the transcripts folder (looked next to this session's transcript)."
  const all: { path: string; size: number; mtimeMs: number }[] = []
  for (const d of await $.fs.list(root)) {
    if (d.kind !== 'dir') continue
    try {
      for (const f of await $.fs.list(`${root}/${d.name}`)) {
        const path = `${root}/${d.name}/${f.name}`
        if (f.kind === 'file' && f.name.endsWith('.jsonl') && path !== here) all.push({ path, size: f.size, mtimeMs: f.mtimeMs })
      }
    } catch {
      continue
    }
  }
  all.sort((a, b) => b.mtimeMs - a.mtimeMs)
  const files: { path: string; size: number }[] = []
  let bytes = 0
  for (const f of all) {
    if (files.length >= LEARN_MAX_FILES || bytes + f.size > LEARN_MAX_BYTES) continue
    files.push({ path: f.path, size: f.size })
    bytes += f.size
  }
  if (files.length === 0) return 'turn-eta: no past transcripts found.'
  job = { files, fi: 0, offset: 0, carry: '', slim: [], traces: [], ri: 0 }
  $.clock.after(10, () => void learnTick($))
  return `turn-eta: learning from your ${files.length} most recent transcripts (${Math.round(bytes / 1048576)} MB), on this computer only. Progress shows in the status line; you can keep working.`
}

async function learnTick($: EngineInterface) {
  const j = job
  if (!j) return
  try {
    if (j.fi < j.files.length) {
      const f = j.files[j.fi]!
      const text = j.offset < f.size ? await $.fs.read(f.path, { offset: j.offset, length: CHUNK }) : ''
      j.offset += CHUNK
      const lines = (j.carry + text).split('\n')
      const atEnd = j.offset >= f.size || text === ''
      j.carry = atEnd ? '' : lines.pop() ?? ''
      if (j.carry.length > MAX_CARRY) j.carry = '' // one enormous line (an image): skip it
      for (const line of lines) {
        const e = slimLine(line)
        if (e) j.slim.push(e)
      }
      if (atEnd) {
        j.traces.push(...parseEntries(j.slim, (await loadModel($)).salt))
        j.slim = []
        j.fi++
        j.offset = 0
      }
      $.ui.status(`turn-eta: reading past transcripts ${Math.min(j.fi + 1, j.files.length)}/${j.files.length}…`)
    } else {
      const m = await loadModel($)
      if (j.ri === 0) {
        // Only turns older than anything learned live, and not imported before.
        const since = m.importedUntil ?? 0
        const firstLive = m.turns.find(r => r.at > since)?.at ?? Infinity
        j.traces = j.traces.filter(t => t.at > since && t.at < firstLive).sort((a, b) => a.at - b.at)
      }
      const batch = j.traces.slice(j.ri, j.ri + 50)
      if (batch.length > 0) {
        S.model = replay(m, batch)
        j.ri += batch.length
        $.ui.status(`turn-eta: learning ${j.ri}/${j.traces.length} past turns…`)
      } else {
        const until = j.traces.reduce((a, t) => Math.max(a, t.at), m.importedUntil ?? 0)
        S.model = { ...m, turns: [...m.turns].sort((a, b) => a.at - b.at).slice(-MAX_TURNS), importedUntil: until }
        await saveModel($)
        const rep = evaluate(S.model.turns.filter(r => r.at <= until))
        job = null
        $.ui.status(undefined)
        $.ui.toast(
          `turn-eta learned ${j.traces.length} past turns. Back-tested typical error: ${rep.overall.shown === null ? '—' : `${Math.round(rep.overall.shown * 100)}%`}. Run /eta for details.`,
        )
        return
      }
    }
  } catch (err) {
    job = null
    $.ui.status(undefined)
    $.ui.toast(`turn-eta: learning stopped: ${String(err).slice(0, 120)}`)
    return
  }
  $.clock.after(10, () => void learnTick($))
}

async function runCommand($: EngineInterface, args: string): Promise<string> {
  const m = await loadModel($)
  const a = args.trim().toLowerCase()
  if (a === 'hints on' || a === 'hints off') {
    S.model = { ...m, hintsOn: a === 'hints on' }
    await saveModel($)
    return a === 'hints on'
      ? 'turn-eta: Claude will now add a time estimate to each task-list step (a few tokens per step). Compare accuracy with and without in /eta after some turns.'
      : 'turn-eta: step hints off.'
  }
  if (a === 'reset') {
    S.model = emptyModel(Math.floor(Math.random() * 0xffffffff) >>> 0)
    await saveModel($)
    return 'turn-eta: all learned data deleted.'
  }
  if (a === 'learn') return startLearn($)
  if (a === '' || a === 'stats') return formatReport(evaluate(m.turns), m)
  return 'turn-eta: /eta (accuracy stats) · /eta learn (learn from past transcripts) · /eta hints on|off · /eta reset'
}

function isMain(e: { agentId?: string }) {
  return e.agentId === undefined
}

export const register: Register = on => {
  on('session.start', async ($, e, next) => {
    S.proj = hashStr(e.cwd, 0)
    await loadModel($)
    await $.command.register({
      name: 'eta',
      description: 'turn-eta accuracy stats; `/eta learn` from past transcripts; `/eta hints on|off`; `/eta reset`',
    })
    return next(e)
  })

  on('turn.start', async ($, e, next) => {
    if (!isMain(e)) return next(e)
    const m = await loadModel($)
    if (!S.proj) S.proj = hashStr(await $.session.cwd(), 0)
    const wall = await $.clock.now()
    S.running.clear()
    S.turn = {
      live: newLive({
        kind: classify(e.text),
        words: words(e.text, m.salt, 40),
        len: e.text.length,
        proj: S.proj,
        model: S.lastModel,
        effort: S.lastEffort,
        cont: e.text.trim() === '',
      }),
      wallStart: wall,
      pausedMs: 0,
      pauseIds: new Set(),
      pauseStart: 0,
      samples: [],
      lastSampleT: -SAMPLE_EVERY_MS,
      lastStepT: null,
      hinted: m.hintsOn,
    }
    S.ticker?.cancel()
    S.ticker = $.clock.every(1000, () => void tick($))
    return next(e)
  })

  // Each model request: count it, and learn the full request-to-request cycle (model + tools).
  on('turn.step', async function* ($, e, next) {
    const t = S.turn
    if (t && isMain(e)) {
      const now = activeMs(t, await $.clock.now())
      S.lastModel = e.model
      S.lastEffort = String(e.effort ?? '')
      if (t.live.steps === 0) t.live = { ...t.live, model: S.lastModel, effort: S.lastEffort }
      if (t.lastStepT !== null && S.model) S.model = learnSpeed(S.model, `${t.live.model}|${t.live.effort}`, now - t.lastStepT)
      t.lastStepT = now
      t.live = { ...t.live, steps: t.live.steps + 1 }
    }
    return yield* next(e)
  })

  // Permission prompts: pause the clock from the ask until the tool runs or is refused.
  on('tool.check', async ($, e, next) => {
    const r = await next(e)
    const t = S.turn
    if (t && isMain(e) && r.decision === 'ask' && e.approver !== 'host' && e.tool_use_id) {
      pause(t, e.tool_use_id, await $.clock.now())
    }
    return r
  })

  on('tool.call', async ($, e, next) => {
    const t = S.turn
    if (!t || !isMain(e)) return next(e)
    const id = e.tool_use_id ?? `${e.tool}:${Math.random()}`
    if (HUMAN_TOOLS.has(e.tool)) pause(t, id, await $.clock.now())
    if (e.tool === PLAN_TOOL && S.model) {
      t.live = { ...t.live, t: activeMs(t, await $.clock.now()) }
      const before = t.live
      t.live = applyPlan(t.live, e as unknown as Record<string, unknown>, S.model.salt)
      for (const [w, hint, ms] of finishedSteps(before, t.live)) S.model = learnStep(S.model, w, hint, ms)
    }
    try {
      return await next(e)
    } finally {
      resume(t, id, await $.clock.now())
    }
  })

  // The tool actually running (after any permission prompt): time it, per tool and command.
  on('tool.run', async ($, e, next) => {
    const t = S.turn
    if (!t || !isMain(e) || HUMAN_TOOLS.has(e.tool)) return next(e)
    const id = e.tool_use_id ?? `${e.tool}:${Math.random()}`
    const wall0 = await $.clock.now()
    resume(t, id, wall0)
    const key = toolKey(e.tool, e as unknown as Record<string, unknown>)
    const start = activeMs(t, wall0)
    S.running.set(id, { key, start })
    try {
      return await next(e)
    } finally {
      S.running.delete(id)
      const end = activeMs(t, await $.clock.now())
      if (S.model) S.model = learnTool(S.model, S.proj, key, end - start)
    }
  })

  on('turn.complete', async ($, e, next) => {
    const t = S.turn
    if (!t || !isMain(e as { agentId?: string })) return next(e)
    S.ticker?.cancel()
    S.ticker = null
    S.turn = null
    S.running.clear()
    const wall = await $.clock.now()
    for (const id of [...t.pauseIds]) resume(t, id, wall)
    const live = { ...t.live, t: activeMs(t, wall) }
    if (S.model && e.reason === 'answer') {
      S.model = finishTurn(S.model, live, t.samples, wall)
      const first = t.samples[0]
      const last: View = {
        kind: 'last',
        took: fmt(live.t),
        predicted: first ? fmtRange(first.lo, first.hi) : null,
        inside: first ? live.t - first.t >= first.lo && live.t - first.t <= first.hi : null,
      }
      await update($, view, () => last)
    } else {
      await update($, view, () => null)
    }
    await saveModel($)
    $.ui.status(undefined)
    return next(e)
  })

  // Optional: ask Claude for a per-step time hint on task lists (off by default).
  on('prompt.compose', async ($, e, next) => {
    const r = await next(e)
    if (!S.model?.hintsOn) return r
    return { sections: [...r.sections, HINT_SECTION] }
  })

  on('command.run', { command: 'eta' }, async ($, e) => ({
    text: await runCommand($, e.args),
    isTextDisplayOnly: true,
  }))

  on('ui.render', { component: 'AbovePrompt' }, async ($, e, next) => {
    if (e.props.hasSurvey) return next(e)
    const v = await read($, view)
    if (!v) return next(e)
    const { Box, Text } = $.ui.resolve(e)
    if (v.kind === 'last') {
      const was = v.predicted ? ` · first estimate ${v.predicted}${v.inside === null ? '' : v.inside ? ' ✓' : ' ✗'}` : ''
      return (
        <Box>
          <Text dimColor>
            ⏱ Last turn took {v.took} of active time{was}
          </Text>
        </Box>
      )
    }
    if (v.paused) {
      return (
        <Box>
          <Text bold>⏱ ETA paused: waiting for you</Text>
          <Text dimColor> · {v.elapsed} active</Text>
        </Box>
      )
    }
    const head = v.range === null ? 'Working' : v.over ? 'Running past its estimate' : `All done in ${v.range}`
    const detail = [
      v.range === null ? 'ETA appears after a few turns' : v.step ?? v.basis,
      v.tool,
      `${v.elapsed} active`,
      v.range !== null && !v.confident ? 'still learning' : null,
    ]
      .filter(Boolean)
      .join(' · ')
    return (
      <Box>
        <Text bold>⏱ {head}</Text>
        <Text dimColor> · {detail}</Text>
      </Box>
    )
  })
}
