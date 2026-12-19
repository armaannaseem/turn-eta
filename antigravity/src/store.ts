// Persistent atomic storage for turn-eta in Antigravity.
// Shared between the short-lived hook process and the long-lived MCP server.

import { randomBytes } from 'node:crypto'
import { mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { basename, join } from 'node:path'

import {
  emptyModel,
  estimate,
  fmt,
  fmtRange,
  toolTypical,
  type LiveTurn,
  type Model,
  type Sample,
} from '../../hooks/core'

export type RunningTool = {
  id: string
  key: string
  name: string
  start: number
  wallStart: number
}

export type ActiveTurn = {
  live: LiveTurn
  wallStart: number
  pausedMs: number
  pauseIds: string[]
  pauseStart: number
  samples: Sample[]
  lastSampleT: number
  lastStepT: number | null
  running: RunningTool[]
  /** Ephemeral display-only titles for the active turn's checklist; dropped on Stop. */
  stepTitles?: string[]
}

export type LastTurnSummary = {
  took: string
  tookMs: number
  predicted: string | null
  inside: boolean | null
  finishedAt: number
}

export type LiveRecord = {
  conversationId: string
  cwd: string
  proj: number
  transcriptPath?: string
  modelName: string
  updatedAt: number
  state: 'active' | 'last' | 'idle'
  turn?: ActiveTurn
  last?: LastTurnSummary
}

export type LiveView =
  | {
      kind: 'live'
      range: string | null
      basis: string
      elapsed: string
      elapsedMs: number
      paused: boolean
      tool: string | null
      confident: boolean
      over: boolean
      loMs: number | null
      hiMs: number | null
    }
  | {
      kind: 'last'
      took: string
      tookMs: number
      predicted: string | null
      inside: boolean | null
      finishedAt: number
    }
  | { kind: 'idle' }

export type ConversationSnapshot = {
  conversationId: string
  project: string
  model: string
  updatedAt: number
  state: 'active' | 'last' | 'idle'
  view: LiveView
  planSteps: {
    title: string
    status: 'pending' | 'in_progress' | 'completed'
    doneMs: number | null
  }[]
  runningTools: { key: string; name: string; ranMs: number; typicalMs: number | null }[]
}

const STALE_ACTIVE_MS = 2 * 60 * 60_000
const PRUNE_IDLE_MS = 24 * 60 * 60_000

export const getDataDir = (): string => {
  const dir = process.env.PLUGIN_DATA || join(homedir(), '.gemini', 'antigravity', 'turn-eta-data')
  mkdirSync(join(dir, 'live'), { recursive: true })
  return dir
}

const modelPath = () => join(getDataDir(), 'model-v2.json')

const sanitizeId = (id: string) => id.replace(/[^a-zA-Z0-9._-]/g, '_').slice(0, 128) || 'default'

const livePath = (convId: string) => join(getDataDir(), 'live', `${sanitizeId(convId)}.json`)

const readJson = <T>(filePath: string): T | null => {
  try {
    return JSON.parse(readFileSync(filePath, 'utf8')) as T
  } catch {
    return null
  }
}

const writeJsonAtomic = (filePath: string, data: unknown): void => {
  const tmp = `${filePath}.${process.pid}.${Date.now()}.${randomBytes(3).toString('hex')}.tmp`
  writeFileSync(tmp, JSON.stringify(data), 'utf8')
  renameSync(tmp, filePath)
}

const randomSalt = () => randomBytes(4).readUInt32LE(0)

export const loadModel = (): Model => {
  const stored = readJson<Model>(modelPath())
  if (stored && stored.version === 2) return stored
  const fresh: Model = { ...emptyModel(randomSalt()), inlineEta: true }
  writeJsonAtomic(modelPath(), fresh)
  return fresh
}

export const saveModel = (m: Model): void => {
  writeJsonAtomic(modelPath(), m)
}

export const loadLive = (convId: string): LiveRecord | null => {
  return readJson<LiveRecord>(livePath(convId))
}

export const saveLive = (rec: LiveRecord): void => {
  writeJsonAtomic(livePath(rec.conversationId), rec)
}

export const listLives = (nowWall = Date.now()): LiveRecord[] => {
  const liveDir = join(getDataDir(), 'live')
  let files: string[]
  try {
    files = readdirSync(liveDir)
  } catch {
    return []
  }
  const out: LiveRecord[] = []
  for (const f of files) {
    if (!f.endsWith('.json')) continue
    const full = join(liveDir, f)
    const rec = readJson<LiveRecord>(full)
    if (!rec || !rec.conversationId) continue
    const age = nowWall - (rec.updatedAt ?? 0)
    if (rec.state !== 'active' && age > PRUNE_IDLE_MS) {
      try {
        rmSync(full, { force: true })
      } catch {
        // ignore cleanup errors
      }
      continue
    }
    if (rec.state === 'active' && age > STALE_ACTIVE_MS) {
      const cleaned: LiveRecord = { ...rec, state: 'idle', turn: undefined, updatedAt: nowWall }
      try {
        writeJsonAtomic(full, cleaned)
      } catch {
        // ignore
      }
      out.push(cleaned)
      continue
    }
    out.push(rec)
  }
  out.sort((a, b) => {
    const ar = a.state === 'active' ? 0 : a.state === 'last' ? 1 : 2
    const br = b.state === 'active' ? 0 : b.state === 'last' ? 1 : 2
    if (ar !== br) return ar - br
    return (b.updatedAt ?? 0) - (a.updatedAt ?? 0)
  })
  return out
}

/** Active ms of an Antigravity turn: wall time minus time spent waiting on the person. */
export const activeMs = (turn: ActiveTurn, wall: number): number => {
  const pausing = turn.pauseIds.length > 0 ? Math.max(0, wall - turn.pauseStart) : 0
  return Math.max(0, wall - turn.wallStart - turn.pausedMs - pausing)
}

export const formatToolLabel = (model: Model, proj: number, key: string): string => {
  const typ = toolTypical(model, proj, key)
  const name = key.replace(/^(Bash|run_command):/, '')
  return typ ? `${name} running, usually ${fmt(typ.mid)}` : `${name} running`
}

export const computeView = (model: Model, rec: LiveRecord, nowWall = Date.now()): LiveView => {
  if (rec.state === 'active' && rec.turn) {
    const t = rec.turn
    const elapsedMs = activeMs(t, nowWall)
    const live: LiveTurn = {
      ...t.live,
      t: elapsedMs,
      running: t.running.map(r => ({ key: r.key, start: r.start })),
    }
    const paused = t.pauseIds.length > 0
    const e = estimate(model, live)
    const r = t.running[0]
    const tool = r ? formatToolLabel(model, rec.proj, r.key) : null
    return {
      kind: 'live',
      range: e ? fmtRange(e.lo, e.hi) : null,
      basis: e ? e.basis : 'learning your turn times',
      elapsed: fmt(elapsedMs),
      elapsedMs,
      paused,
      tool,
      confident: e?.confident ?? false,
      over: e !== null && e.hi < 1000,
      loMs: e ? Math.round(e.lo) : null,
      hiMs: e ? Math.round(e.hi) : null,
    }
  }
  if (rec.state === 'last' && rec.last) {
    return {
      kind: 'last',
      took: rec.last.took,
      tookMs: rec.last.tookMs,
      predicted: rec.last.predicted,
      inside: rec.last.inside,
      finishedAt: rec.last.finishedAt,
    }
  }
  return { kind: 'idle' }
}

export const toConversationSnapshot = (
  model: Model,
  rec: LiveRecord,
  nowWall = Date.now(),
): ConversationSnapshot => {
  const view = computeView(model, rec, nowWall)
  const project = rec.cwd ? basename(rec.cwd) : 'Workspace'
  const planSteps =
    rec.state === 'active' && rec.turn
      ? rec.turn.live.plan.map((p, i) => ({
          title: rec.turn?.stepTitles?.[i] ?? `Step ${i + 1}`,
          status: p.status,
          doneMs: p.doneMs ?? null,
        }))
      : []
  const runningTools =
    rec.state === 'active' && rec.turn
      ? rec.turn.running.map(r => {
          const elapsed = activeMs(rec.turn!, nowWall)
          const typ = toolTypical(model, rec.proj, r.key)
          return {
            key: r.key,
            name: r.key.replace(/^(Bash|run_command):/, ''),
            ranMs: Math.max(0, elapsed - r.start),
            typicalMs: typ ? Math.round(typ.mid) : null,
          }
        })
      : []
  return {
    conversationId: rec.conversationId,
    project,
    model: rec.modelName || rec.turn?.live.model || '',
    updatedAt: rec.updatedAt,
    state: rec.state,
    view,
    planSteps,
    runningTools,
  }
}
