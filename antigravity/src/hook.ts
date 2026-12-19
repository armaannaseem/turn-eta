// Antigravity lifecycle hook handler for turn-eta.
// Reads a camelCase JSON payload on stdin, updates the local timing model and
// active-turn snapshot atomically, and writes strict protojson to stdout.
// Never logs debug output to stdout.

import { readFileSync } from 'node:fs'

import {
  applyPlan,
  classify,
  estimate,
  finishTurn,
  finishedSteps,
  fmt,
  fmtRange,
  hashStr,
  learnSpeed,
  learnStep,
  learnTool,
  makeSample,
  newLive,
  toolKey,
  words,
  type Model,
} from '../../hooks/core'
import {
  activeMs,
  loadLive,
  loadModel,
  saveLive,
  saveModel,
  type ActiveTurn,
  type LiveRecord,
} from './store'
import {
  AGY_FAST_TOOLS,
  AGY_HUMAN_TOOLS,
  AGY_META_TOOLS,
  extractUserRequest,
  parseModelAndEffort,
} from './transcripts'

const SAMPLE_EVERY_MS = 5000
const MAX_BACKFILL_STEPS = 720 // cap at 1h of 5s samples per hook call

type HookPayload = {
  hookEventName?: string
  conversationId?: string
  workspacePaths?: string[]
  transcriptPath?: string
  artifactDirectoryPath?: string
  modelName?: string
  lastUserInput?: string
  cwd?: string
  invocationNum?: number
  initialNumSteps?: number
  stepIdx?: number
  terminationReason?: string
  toolCall?: {
    id?: string
    name?: string
    args?: Record<string, unknown>
  }
}

const writeOut = (obj: Record<string, unknown>): void => {
  process.stdout.write(JSON.stringify(obj) + '\n')
}

const pauseTurn = (t: ActiveTurn, id: string, wall: number): void => {
  if (t.pauseIds.includes(id)) return
  if (t.pauseIds.length === 0) t.pauseStart = wall
  t.pauseIds.push(id)
}

const resumeTurn = (t: ActiveTurn, id: string, wall: number): void => {
  const idx = t.pauseIds.indexOf(id)
  if (idx === -1) return
  t.pauseIds.splice(idx, 1)
  if (t.pauseIds.length === 0) t.pausedMs += Math.max(0, wall - t.pauseStart)
}

const backfillSamples = (m: Model, t: ActiveTurn, nowActive: number): void => {
  if (t.pauseIds.length > 0) return
  let count = 0
  while (t.lastSampleT + SAMPLE_EVERY_MS <= nowActive && count < MAX_BACKFILL_STEPS) {
    const sampleT = Math.max(0, t.lastSampleT + SAMPLE_EVERY_MS)
    const snapLive = {
      ...t.live,
      t: sampleT,
      running: t.running.map(r => ({ key: r.key, start: r.start })),
    }
    const e = estimate(m, snapLive)
    if (e) t.samples.push(makeSample(snapLive, e, false))
    t.lastSampleT = sampleT
    count++
  }
}

const extractStepTitles = (args: Record<string, unknown>): string[] | undefined => {
  let raw: unknown = args.steps ?? args.items
  if (typeof raw === 'string') {
    try {
      raw = JSON.parse(raw)
    } catch {
      return undefined
    }
  }
  if (!Array.isArray(raw)) return undefined
  return raw.map((it, i) => {
    const obj = (it ?? {}) as Record<string, unknown>
    const text = typeof obj.title === 'string' ? obj.title : typeof obj.content === 'string' ? obj.content : ''
    return text.trim().slice(0, 120) || `Step ${i + 1}`
  })
}

const resolveCwd = (p: HookPayload): string => p.cwd || p.workspacePaths?.[0] || ''

const handle = (payload: HookPayload): Record<string, unknown> => {
  const event = payload.hookEventName ?? ''
  const convId = payload.conversationId || 'default'
  const now = Date.now()
  let m = loadModel()

  if (event === 'SessionStart') {
    const existing = loadLive(convId)
    const cwd = resolveCwd(payload) || existing?.cwd || ''
    const rec: LiveRecord = {
      conversationId: convId,
      cwd,
      proj: hashStr(cwd, 0),
      transcriptPath: payload.transcriptPath || existing?.transcriptPath,
      modelName: payload.modelName || existing?.modelName || '',
      updatedAt: now,
      state: existing?.state === 'last' ? 'last' : 'idle',
      last: existing?.last,
    }
    saveLive(rec)
    return {}
  }

  if (event === 'PreInvocation') {
    const existing = loadLive(convId)
    const cwd = resolveCwd(payload) || existing?.cwd || ''
    const proj = hashStr(cwd, 0)
    const { model, effort } = parseModelAndEffort(payload.modelName || existing?.modelName || '')
    const isTurnStart = payload.invocationNum === 0 || !existing || existing.state !== 'active' || !existing.turn

    if (isTurnStart) {
      const prompt = extractUserRequest(payload.lastUserInput ?? '')
      const turn: ActiveTurn = {
        live: {
          ...newLive({
            kind: classify(prompt),
            words: words(prompt, m.salt, 40),
            len: prompt.length,
            proj,
            model,
            effort,
            cont: prompt === '',
          }),
          steps: 1,
        },
        wallStart: now,
        pausedMs: 0,
        pauseIds: [],
        pauseStart: 0,
        samples: [],
        lastSampleT: -SAMPLE_EVERY_MS,
        lastStepT: 0,
        running: [],
      }
      backfillSamples(m, turn, 0)
      const rec: LiveRecord = {
        conversationId: convId,
        cwd,
        proj,
        transcriptPath: payload.transcriptPath || existing?.transcriptPath,
        modelName: payload.modelName || existing?.modelName || '',
        updatedAt: now,
        state: 'active',
        turn,
        last: existing?.last,
      }
      saveLive(rec)

      if (m.inlineEta !== false) {
        const e = estimate(m, { ...turn.live, t: 0, running: [] })
        if (e) {
          const extra = !e.confident && !e.basis.includes('still learning') ? ' · still learning' : ''
          const md = `⏱ **ETA ${fmtRange(e.lo, e.hi)}** · ${e.basis}${extra}`
          return {
            injectSteps: [
              {
                systemMessage: {
                  systemMessage: '',
                  metadata: {
                    user_markdown: md,
                  },
                },
              },
            ],
          }
        }
      }
      return {}
    }

    const turn = existing.turn!
    const nowActive = activeMs(turn, now)
    backfillSamples(m, turn, nowActive)
    if (model) {
      turn.live = { ...turn.live, model, effort }
    }
    if (turn.lastStepT !== null && nowActive > turn.lastStepT) {
      m = learnSpeed(m, `${turn.live.model}|${turn.live.effort}`, nowActive - turn.lastStepT)
      saveModel(m)
    }
    turn.lastStepT = nowActive
    turn.live = { ...turn.live, t: nowActive, steps: turn.live.steps + 1 }
    saveLive({
      ...existing,
      cwd,
      proj,
      transcriptPath: payload.transcriptPath || existing.transcriptPath,
      modelName: payload.modelName || existing.modelName,
      updatedAt: now,
      turn,
    })
    return {}
  }

  if (event === 'PreToolUse') {
    const existing = loadLive(convId)
    if (!existing || existing.state !== 'active' || !existing.turn) return {}
    const turn = existing.turn
    const name = payload.toolCall?.name ?? ''
    const args = (payload.toolCall?.args ?? {}) as Record<string, unknown>
    const id = payload.toolCall?.id || `${name}:${payload.stepIdx ?? now}`
    const nowActive = activeMs(turn, now)
    backfillSamples(m, turn, nowActive)

    if (AGY_HUMAN_TOOLS.has(name)) {
      pauseTurn(turn, id, now)
    } else if (name === 'update_steps') {
      const before = { ...turn.live, t: nowActive }
      turn.live = applyPlan(before, args, m.salt)
      const titles = extractStepTitles(args)
      if (titles) turn.stepTitles = titles
      let learned = false
      for (const [w, hint, ms] of finishedSteps(before, turn.live)) {
        m = learnStep(m, w, hint, ms)
        learned = true
      }
      if (learned) saveModel(m)
    } else if (name && !AGY_META_TOOLS.has(name)) {
      turn.running.push({
        id,
        key: toolKey(name, args),
        name,
        start: nowActive,
        wallStart: now,
      })
    }
    turn.live = {
      ...turn.live,
      t: activeMs(turn, now),
      running: turn.running.map(r => ({ key: r.key, start: r.start })),
    }
    saveLive({ ...existing, updatedAt: now, turn })
    return {}
  }

  if (event === 'PostToolUse') {
    const existing = loadLive(convId)
    if (!existing || existing.state !== 'active' || !existing.turn) return {}
    const turn = existing.turn
    const name = payload.toolCall?.name ?? ''
    const id = payload.toolCall?.id || `${name}:${payload.stepIdx ?? now}`

    if (AGY_HUMAN_TOOLS.has(name)) {
      resumeTurn(turn, id, now)
    } else {
      let idx = turn.running.findIndex(r => r.id === id)
      if (idx === -1 && name) idx = turn.running.findIndex(r => r.name === name)
      if (idx !== -1) {
        const [entry] = turn.running.splice(idx, 1)
        const wallDur = Math.max(0, now - entry!.wallStart)
        if (AGY_FAST_TOOLS.has(name) && wallDur > 5000) {
          // Fast tool waited on a permission prompt: exclude excess from active time and skip learning.
          turn.pausedMs += wallDur - 5000
        } else {
          const dur = Math.max(0, activeMs(turn, now) - entry!.start)
          m = learnTool(m, turn.live.proj, entry!.key, dur)
          saveModel(m)
        }
      }
    }

    const nowActive = activeMs(turn, now)
    backfillSamples(m, turn, nowActive)
    turn.live = {
      ...turn.live,
      t: nowActive,
      running: turn.running.map(r => ({ key: r.key, start: r.start })),
    }
    saveLive({ ...existing, updatedAt: now, turn })
    return {}
  }

  if (event === 'Stop') {
    const existing = loadLive(convId)
    if (!existing || existing.state !== 'active' || !existing.turn) {
      return { decision: 'allow' }
    }
    const turn = existing.turn
    for (const id of [...turn.pauseIds]) resumeTurn(turn, id, now)
    const totalActive = activeMs(turn, now)
    backfillSamples(m, turn, totalActive)

    if (payload.terminationReason === 'NO_TOOL_CALL' && totalActive > 0) {
      const finishedLive = { ...turn.live, t: totalActive, running: [] }
      m = finishTurn(m, finishedLive, turn.samples, now)
      saveModel(m)
      const first = turn.samples[0]
      const last = {
        took: fmt(totalActive),
        tookMs: Math.round(totalActive),
        predicted: first ? fmtRange(first.lo, first.hi) : null,
        inside: first ? totalActive - first.t >= first.lo && totalActive - first.t <= first.hi : null,
        finishedAt: now,
      }
      saveLive({
        ...existing,
        updatedAt: now,
        state: 'last',
        turn: undefined,
        last,
      })
    } else {
      saveLive({
        ...existing,
        updatedAt: now,
        state: 'idle',
        turn: undefined,
      })
    }
    return { decision: 'allow' }
  }

  return {}
}

let raw = ''
let eventName = ''
try {
  raw = readFileSync(0, 'utf8')
  if (!raw.trim()) {
    writeOut({})
    process.exit(0)
  }
  const payload = JSON.parse(raw) as HookPayload
  eventName = payload.hookEventName ?? ''
  writeOut(handle(payload))
} catch {
  // Always fail open so turn-eta never blocks the agent loop.
  writeOut(eventName === 'Stop' ? { decision: 'allow' } : {})
}
