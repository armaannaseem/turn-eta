// Learning from past Antigravity transcripts:
//   ~/.gemini/antigravity/brain/<id>/.system_generated/logs/transcript.jsonl
//   ~/.gemini/antigravity-cli/brain/<id>/.system_generated/logs/transcript.jsonl
//   ~/.gemini/antigravity-ide/brain/<id>/.system_generated/logs/transcript.jsonl
//
// Only timing data, tool/command keys, model names, and salted word hashes are kept.
// Prompt text is dropped during parsing.

import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'

import {
  classify,
  evaluate,
  hashStr,
  MAX_TURNS,
  toolKey,
  words,
  type Model,
} from '../../hooks/core'
import { replay, type Trace, type TraceEvent } from '../../hooks/transcripts'

export const AGY_HUMAN_TOOLS = new Set(['ask_question', 'AskUserQuestion'])
export const AGY_FAST_TOOLS = new Set([
  'read_file',
  'view_file',
  'edit_file',
  'write_file',
  'write_to_file',
  'replace_file_content',
  'multi_replace_file_content',
  'list_dir',
  'grep_search',
  'update_steps',
  'update_focus',
])
export const AGY_META_TOOLS = new Set(['update_steps', 'update_focus'])

const NON_TOOL_TYPES = new Set([
  'PLANNER_RESPONSE',
  'USER_INPUT',
  'SYSTEM_MESSAGE',
  'CHECKPOINT',
  'EPHEMERAL_MESSAGE',
  'ERROR_MESSAGE',
  'CONVERSATION_HISTORY',
])

const IDLE_GAP = 10 * 60_000
const MAX_TURN = 3 * 60 * 60_000
const MAX_CMD_LEARN_MS = 30 * 60_000
const LEARN_MAX_FILES = 200
const LEARN_MAX_BYTES = 400 * 1024 * 1024

type AgyToolCall = { name?: unknown; args?: unknown; id?: unknown }

type AgyEntry = {
  step_index?: number
  source?: string
  type?: string
  status?: string
  created_at?: string
  model?: string
  content?: unknown
  tool_calls?: AgyToolCall[]
}

/** Split trailing thinking/effort tier: "gemini-4-neon-high" → { model: "gemini-4-neon", effort: "high" }. */
export const parseModelAndEffort = (raw: string): { model: string; effort: string } => {
  const s = (raw ?? '').trim()
  if (!s) return { model: '', effort: '' }
  const m = s.match(/^(.*?)-((?:xhigh|high|medium|low))$/i)
  if (m && m[1]) return { model: m[1], effort: m[2]!.toLowerCase() }
  return { model: s, effort: '' }
}

/** Extract the user's request text from `<USER_REQUEST>...</USER_REQUEST>` wrappers. */
export const extractUserRequest = (content: string): string => {
  const wrapped = content.match(/<USER_REQUEST>([\s\S]*?)<\/USER_REQUEST>/)
  if (wrapped) return wrapped[1]!.trim()
  return content.replace(/<ADDITIONAL_METADATA>[\s\S]*?<\/ADDITIONAL_METADATA>/g, '').trim()
}

/**
 * Antigravity transcripts store each value in `tool_calls[i].args` as a JSON-encoded string
 * (e.g. `{ CommandLine: "\"npm test\"" }`). Decode each value safely while passing through
 * already-parsed values unchanged.
 */
export const parseTranscriptArgs = (rawArgs: unknown): Record<string, unknown> => {
  if (!rawArgs || typeof rawArgs !== 'object' || Array.isArray(rawArgs)) return {}
  const out: Record<string, unknown> = {}
  for (const [k, v] of Object.entries(rawArgs as Record<string, unknown>)) {
    if (typeof v === 'string') {
      try {
        out[k] = JSON.parse(v)
      } catch {
        out[k] = v
      }
    } else {
      out[k] = v
    }
  }
  return out
}

/** Parse `Created At:` / `Completed At:` timestamps from a tool result step's header. */
export const parseStepTimes = (
  content: unknown,
  fallbackMs: number,
): { startMs: number; endMs: number | null } => {
  if (typeof content !== 'string') return { startMs: fallbackMs, endMs: null }
  const head = content.slice(0, 300)
  const createdMatch = head.match(/Created At:\s*([^\n\r]+)/)
  const completedMatch = head.match(/Completed At:\s*([^\n\r]+)/)
  const parsedStart = createdMatch ? Date.parse(createdMatch[1]!.trim()) : NaN
  const parsedEnd = completedMatch ? Date.parse(completedMatch[1]!.trim()) : NaN
  return {
    startMs: Number.isFinite(parsedStart) ? parsedStart : fallbackMs,
    endMs: Number.isFinite(parsedEnd) ? parsedEnd : null,
  }
}

const inferProjectHint = (entries: AgyEntry[]): string => {
  const counts = new Map<string, number>()
  for (const e of entries) {
    if (!Array.isArray(e.tool_calls)) continue
    for (const tc of e.tool_calls) {
      const args = parseTranscriptArgs(tc.args)
      const p =
        typeof args.Path === 'string'
          ? args.Path
          : typeof args.AbsolutePath === 'string'
            ? args.AbsolutePath
            : typeof args.TargetFile === 'string'
              ? args.TargetFile
              : null
      if (!p || !p.startsWith('/')) continue
      // Skip ~/.gemini internal files when guessing the workspace root.
      if (p.includes('/.gemini/')) continue
      const parts = p.split('/').filter(Boolean)
      if (parts.length >= 3) {
        const root = '/' + parts.slice(0, Math.min(4, parts.length - 1)).join('/')
        counts.set(root, (counts.get(root) ?? 0) + 1)
      }
    }
  }
  let best = ''
  let bestN = 0
  for (const [k, n] of counts) {
    if (n > bestN) {
      best = k
      bestN = n
    }
  }
  return best
}

const entryMs = (e: AgyEntry): number => {
  if (typeof e.created_at !== 'string') return NaN
  return Date.parse(e.created_at)
}

/** Parse one Antigravity `transcript.jsonl` file into replayable turn traces. */
export const parseAntigravityTranscript = (text: string, salt: number, projHint = ''): Trace[] => {
  const entries: (AgyEntry & { ms: number })[] = []
  for (const line of text.split('\n')) {
    if (line.length < 10) continue
    let e: AgyEntry
    try {
      e = JSON.parse(line) as AgyEntry
    } catch {
      continue
    }
    const ms = entryMs(e)
    if (!Number.isFinite(ms)) continue
    entries.push({ ...e, ms })
  }
  entries.sort((a, b) => {
    if (typeof a.step_index === 'number' && typeof b.step_index === 'number' && a.step_index !== b.step_index) {
      return a.step_index - b.step_index
    }
    return a.ms - b.ms
  })

  const inferredProj = projHint || inferProjectHint(entries)
  const proj = hashStr(inferredProj, 0)

  const traces: Trace[] = []
  let i = 0
  while (i < entries.length) {
    const startEntry = entries[i]!
    if (startEntry.type !== 'USER_INPUT' || startEntry.source !== 'USER_EXPLICIT') {
      i++
      continue
    }
    const rawContent = typeof startEntry.content === 'string' ? startEntry.content : ''
    const prompt = extractUserRequest(rawContent)

    // Turn continues until the next explicit USER_INPUT.
    let j = i + 1
    while (j < entries.length) {
      const n = entries[j]!
      if (n.type === 'USER_INPUT' && n.source === 'USER_EXPLICIT') break
      j++
    }
    const turn = entries.slice(i, j)
    i = j

    const plannerEntries = turn.filter(x => x.type === 'PLANNER_RESPONSE')
    if (plannerEntries.length === 0) continue

    const start = startEntry.ms
    const waits: [number, number][] = []
    const toolEnds: { name: string; input: Record<string, unknown>; s: number; e: number }[] = []
    const stepMs: number[] = []
    const plans: { ms: number; args: Record<string, unknown> }[] = []
    const pendingCalls: { name: string; args: Record<string, unknown>; callMs: number }[] = []
    let model = ''
    let prev = start
    let lastEnd = plannerEntries[plannerEntries.length - 1]!.ms

    for (let k = 0; k < turn.length; k++) {
      const x = turn[k]!
      if (pendingCalls.length === 0 && x.ms - prev > IDLE_GAP) {
        waits.push([prev, x.ms])
      }
      prev = x.ms

      if (x.type === 'PLANNER_RESPONSE') {
        stepMs.push(x.ms)
        if (x.ms > lastEnd) lastEnd = x.ms
        if (typeof x.model === 'string' && x.model) {
          model = parseModelAndEffort(x.model).model
        }
        if (Array.isArray(x.tool_calls)) {
          for (const tc of x.tool_calls) {
            const name = typeof tc.name === 'string' ? tc.name : ''
            if (!name) continue
            const args = parseTranscriptArgs(tc.args)
            pendingCalls.push({ name, args, callMs: x.ms })
            if (name === 'update_steps') {
              plans.push({ ms: x.ms, args })
            }
          }
        }
        continue
      }

      if (x.type && NON_TOOL_TYPES.has(x.type)) {
        continue
      }

      // Tool result step: pair FIFO with the pending call queue from PLANNER_RESPONSE.
      const tc = pendingCalls.shift()
      if (!tc) continue
      const times = parseStepTimes(x.content, x.ms)
      const nextStep = turn[k + 1]
      const endMs = times.endMs ?? (nextStep && nextStep.ms >= times.startMs ? nextStep.ms : times.startMs)
      if (endMs > lastEnd) lastEnd = endMs
      if (endMs > prev) prev = endMs

      const gap = endMs - times.startMs
      if (AGY_HUMAN_TOOLS.has(tc.name) && gap > 0) {
        waits.push([times.startMs, endMs])
      } else if (AGY_FAST_TOOLS.has(tc.name) && gap > 5000) {
        waits.push([times.startMs + 5000, endMs])
      } else if (!AGY_META_TOOLS.has(tc.name) && gap >= 0) {
        toolEnds.push({ name: tc.name, input: tc.args, s: times.startMs, e: endMs })
      }
    }

    const merged = waits
      .sort((a, b) => a[0] - b[0])
      .reduce<[number, number][]>((acc, w) => {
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

    const total = active(lastEnd)
    if (total <= 0 || total > MAX_TURN) continue

    const events: TraceEvent[] = []
    for (const s of stepMs) events.push({ t: active(s), k: 'step' })
    for (const p of plans) events.push({ t: active(p.ms), k: 'plan', args: p.args })
    for (const t of toolEnds) {
      const dur = t.e - t.s
      const learn = t.name === 'run_command' ? dur <= MAX_CMD_LEARN_MS : true
      events.push({
        t: active(t.e),
        k: 'tool',
        key: toolKey(t.name, t.input),
        start: active(t.s),
        learn,
      })
    }
    events.sort((a, b) => a.t - b.t)

    traces.push({
      at: start,
      kind: classify(prompt),
      words: words(prompt, salt, 40),
      len: prompt.length,
      proj,
      model,
      cont: prompt.trim() === '',
      total,
      steps: stepMs.length,
      events,
    })
  }
  return traces
}

export type TranscriptFile = { path: string; size: number; mtimeMs: number }

const collectBrainRoot = (brainRoot: string, excludePath: string | undefined, seen: Set<string>, out: TranscriptFile[]) => {
  if (!existsSync(brainRoot)) return
  let dirs: string[]
  try {
    dirs = readdirSync(brainRoot)
  } catch {
    return
  }
  for (const d of dirs) {
    const p = join(brainRoot, d, '.system_generated', 'logs', 'transcript.jsonl')
    if (p === excludePath || seen.has(p)) continue
    try {
      const st = statSync(p)
      if (!st.isFile() || st.size === 0) continue
      seen.add(p)
      out.push({ path: p, size: st.size, mtimeMs: st.mtimeMs })
    } catch {
      continue
    }
  }
}

/**
 * Find Antigravity transcripts across App, CLI, and IDE directories, newest first,
 * capped at 200 files / 400 MB.
 */
export const discoverAntigravityTranscripts = (
  excludePath?: string,
  opts?: { maxFiles?: number; maxBytes?: number; roots?: string[] },
): TranscriptFile[] => {
  const maxFiles = opts?.maxFiles ?? LEARN_MAX_FILES
  const maxBytes = opts?.maxBytes ?? LEARN_MAX_BYTES
  const home = homedir()
  const roots = opts?.roots ?? [
    join(home, '.gemini', 'antigravity', 'brain'),
    join(home, '.gemini', 'antigravity-cli', 'brain'),
    join(home, '.gemini', 'antigravity-ide', 'brain'),
  ]
  const extraRoots = [...roots]
  if (excludePath) {
    // Expected layout: <brainRoot>/<convId>/.system_generated/logs/transcript.jsonl
    const candidate = dirname(dirname(dirname(dirname(excludePath))))
    if (candidate.endsWith('brain') && !extraRoots.includes(candidate)) {
      extraRoots.push(candidate)
    }
  }
  const seen = new Set<string>()
  const all: TranscriptFile[] = []
  for (const r of extraRoots) collectBrainRoot(r, excludePath, seen, all)
  all.sort((a, b) => b.mtimeMs - a.mtimeMs)
  const files: TranscriptFile[] = []
  let bytes = 0
  for (const f of all) {
    if (files.length >= maxFiles || bytes + f.size > maxBytes) continue
    files.push(f)
    bytes += f.size
  }
  return files
}

export type LearnResult = {
  model: Model
  learnedTurns: number
  filesRead: number
  bytesRead: number
  backtestError: number | null
  coverage: number | null
}

/** Replay past Antigravity transcripts into `model` in time order. */
export const learnFromAntigravityHistory = (
  model: Model,
  excludePath?: string,
  opts?: { maxFiles?: number; maxBytes?: number; roots?: string[] },
): LearnResult => {
  const files = discoverAntigravityTranscripts(excludePath, opts)
  let bytesRead = 0
  let traces: Trace[] = []
  for (const f of files) {
    try {
      const text = readFileSync(f.path, 'utf8')
      bytesRead += f.size
      traces = traces.concat(parseAntigravityTranscript(text, model.salt))
    } catch {
      continue
    }
  }
  const since = model.importedUntil ?? 0
  const firstLive = model.turns.find(r => r.at > since)?.at ?? Infinity
  const fresh = traces.filter(t => t.at > since && t.at < firstLive).sort((a, b) => a.at - b.at)
  if (fresh.length === 0) {
    return {
      model,
      learnedTurns: 0,
      filesRead: files.length,
      bytesRead,
      backtestError: null,
      coverage: null,
    }
  }
  const replayed = replay(model, fresh)
  const until = fresh.reduce((a, t) => Math.max(a, t.at), since)
  const nextModel: Model = {
    ...replayed,
    turns: [...replayed.turns].sort((a, b) => a.at - b.at).slice(-MAX_TURNS),
    importedUntil: until,
  }
  const rep = evaluate(nextModel.turns.filter(r => r.at <= until))
  return {
    model: nextModel,
    learnedTurns: fresh.length,
    filesRead: files.length,
    bytesRead,
    backtestError: rep.overall.shown,
    coverage: rep.coverage,
  }
}
