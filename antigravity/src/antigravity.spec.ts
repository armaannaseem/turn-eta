import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'

import { emptyModel, evaluate } from '../../hooks/core.ts'
import { replay } from '../../hooks/transcripts.ts'
import {
  extractUserRequest,
  parseAntigravityTranscript,
  parseModelAndEffort,
  parseStepTimes,
  parseTranscriptArgs,
} from './transcripts.ts'

const HERE = dirname(fileURLToPath(import.meta.url))
const DIST = process.env.TURN_ETA_DIST || join(HERE, '..', 'dist')

const runHook = (dataDir: string, payload: Record<string, unknown>): Promise<Record<string, unknown>> =>
  new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [join(DIST, 'hook.mjs')], {
      env: { ...process.env, PLUGIN_DATA: dataDir },
      stdio: ['pipe', 'pipe', 'pipe'],
    })
    let out = ''
    let err = ''
    child.stdout.setEncoding('utf8')
    child.stderr.setEncoding('utf8')
    child.stdout.on('data', c => (out += c))
    child.stderr.on('data', c => (err += c))
    child.on('error', reject)
    child.on('close', code => {
      if (code !== 0) return reject(new Error(`hook exited ${code}: ${err}`))
      try {
        resolve(JSON.parse(out.trim()))
      } catch (e) {
        reject(new Error(`invalid hook JSON "${out}": ${String(e)}`))
      }
    })
    child.stdin.write(JSON.stringify(payload))
    child.stdin.end()
  })

const mcpSession = async (
  dataDir: string,
  requests: Record<string, unknown>[],
): Promise<Record<string, unknown>[]> => {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [join(DIST, 'mcp.mjs')], {
      env: { ...process.env, PLUGIN_DATA: dataDir },
      stdio: ['pipe', 'pipe', 'pipe'],
    })
    let buf = ''
    let err = ''
    const expected = requests.filter(r => r.id !== undefined).length
    const replies: Record<string, unknown>[] = []
    child.stdout.setEncoding('utf8')
    child.stderr.setEncoding('utf8')
    child.stdout.on('data', chunk => {
      buf += chunk
      let nl: number
      while ((nl = buf.indexOf('\n')) !== -1) {
        const line = buf.slice(0, nl).trim()
        buf = buf.slice(nl + 1)
        if (!line) continue
        try {
          replies.push(JSON.parse(line))
        } catch (e) {
          child.kill()
          return reject(new Error(`invalid MCP JSON "${line}": ${String(e)}`))
        }
        if (replies.length >= expected) {
          child.stdin.end()
        }
      }
    })
    child.stderr.on('data', c => (err += c))
    child.on('error', reject)
    child.on('close', code => {
      if (code !== 0 && replies.length < expected) {
        return reject(new Error(`mcp exited ${code}: ${err}`))
      }
      resolve(replies)
    })
    for (const r of requests) child.stdin.write(JSON.stringify(r) + '\n')
    if (expected === 0) child.stdin.end()
  })
}

const wait = (ms: number) => new Promise(r => setTimeout(r, ms))

test('parseModelAndEffort splits thinking tier suffix', () => {
  assert.deepEqual(parseModelAndEffort('gemini-4-neon-high'), { model: 'gemini-4-neon', effort: 'high' })
  assert.deepEqual(parseModelAndEffort('gemini-4-hydrogen-medium'), { model: 'gemini-4-hydrogen', effort: 'medium' })
  assert.deepEqual(parseModelAndEffort('gemini-4-neon-xhigh'), { model: 'gemini-4-neon', effort: 'xhigh' })
  assert.deepEqual(parseModelAndEffort('auto'), { model: 'auto', effort: '' })
})

test('extractUserRequest strips wrappers and metadata', () => {
  assert.equal(
    extractUserRequest('<USER_REQUEST>\nFix the login bug\n</USER_REQUEST>\n<ADDITIONAL_METADATA>x</ADDITIONAL_METADATA>'),
    'Fix the login bug',
  )
  assert.equal(extractUserRequest('Plain prompt<ADDITIONAL_METADATA>meta</ADDITIONAL_METADATA>'), 'Plain prompt')
})

test('parseTranscriptArgs decodes JSON-stringified values safely', () => {
  assert.deepEqual(
    parseTranscriptArgs({
      CommandLine: '"npm test"',
      WaitMsBeforeAsync: '5000',
      steps: '[{"status":"done","title":"Inspect"}]',
      rawText: 'not-json',
    }),
    {
      CommandLine: 'npm test',
      WaitMsBeforeAsync: 5000,
      steps: [{ status: 'done', title: 'Inspect' }],
      rawText: 'not-json',
    },
  )
})

test('parseStepTimes parses Created At and Completed At headers', () => {
  const t = parseStepTimes('Created At: 2026-12-01T10:00:05Z\nCompleted At: 2026-12-01T10:00:25Z\nok', 0)
  assert.equal(t.startMs, Date.parse('2026-12-01T10:00:05Z'))
  assert.equal(t.endMs, Date.parse('2026-12-01T10:00:25Z'))
})

test('parseAntigravityTranscript extracts active times, waits, tools, and strips prompt text', () => {
  const T0 = Date.parse('2026-12-01T10:00:00Z')
  const iso = (s: number) => new Date(T0 + s * 1000).toISOString()
  const lines = [
    JSON.stringify({
      step_index: 0,
      source: 'USER_EXPLICIT',
      type: 'USER_INPUT',
      status: 'DONE',
      created_at: iso(0),
      content: '<USER_REQUEST>\nrun the tests and fix the secretword bug\n</USER_REQUEST>',
    }),
    JSON.stringify({
      step_index: 1,
      source: 'MODEL',
      type: 'PLANNER_RESPONSE',
      status: 'DONE',
      created_at: iso(1),
      model: 'gemini-4-neon-high',
      tool_calls: [
        { name: 'update_steps', args: { steps: JSON.stringify([{ status: 'in_progress', title: 'Run tests' }]) } },
        { name: 'run_command', args: { CommandLine: '"npm test"' } },
      ],
    }),
    JSON.stringify({
      step_index: 2,
      source: 'MODEL',
      type: 'GENERIC',
      status: 'DONE',
      created_at: iso(2),
      content: `Created At: ${iso(2)}\nCompleted At: ${iso(3)}\nOK`,
    }),
    JSON.stringify({
      step_index: 3,
      source: 'MODEL',
      type: 'GENERIC',
      status: 'DONE',
      created_at: iso(3),
      content: `Created At: ${iso(3)}\nCompleted At: ${iso(43)}\nCommand exited with code 0`,
    }),
    JSON.stringify({
      step_index: 4,
      source: 'MODEL',
      type: 'PLANNER_RESPONSE',
      status: 'DONE',
      created_at: iso(44),
      model: 'gemini-4-neon-high',
      tool_calls: [{ name: 'ask_question', args: { questions: '[]' } }],
    }),
    JSON.stringify({
      step_index: 5,
      source: 'MODEL',
      type: 'GENERIC',
      status: 'DONE',
      created_at: iso(45),
      content: `Created At: ${iso(45)}\nCompleted At: ${iso(345)}\nA1: yes`,
    }),
    // Fast tool that waited 30s on permission prompt -> 25s excess removed.
    JSON.stringify({
      step_index: 6,
      source: 'MODEL',
      type: 'PLANNER_RESPONSE',
      status: 'DONE',
      created_at: iso(346),
      model: 'gemini-4-neon-high',
      tool_calls: [{ name: 'edit_file', args: { Path: '"/Users/me/proj/a.ts"' } }],
    }),
    JSON.stringify({
      step_index: 7,
      source: 'MODEL',
      type: 'GENERIC',
      status: 'DONE',
      created_at: iso(347),
      content: `Created At: ${iso(347)}\nCompleted At: ${iso(377)}\nEdited`,
    }),
    JSON.stringify({
      step_index: 8,
      source: 'MODEL',
      type: 'PLANNER_RESPONSE',
      status: 'DONE',
      created_at: iso(385),
      model: 'gemini-4-neon-high',
    }),
    'not-json',
  ]

  const traces = parseAntigravityTranscript(lines.join('\n'), 7)
  assert.equal(traces.length, 1)
  const tr = traces[0]!
  // Wall: 385s - ask_question (300s) - fast tool wait excess (25s) = 60s
  assert.equal(tr.total, 60_000)
  assert.equal(tr.model, 'gemini-4-neon')
  assert.equal(tr.steps, 4)
  assert.equal(tr.kind, 'small')
  const npm = tr.events.find(e => e.k === 'tool' && e.key === 'run_command:npm test')
  assert.ok(npm && npm.k === 'tool')
  assert.equal(npm.t - npm.start, 40_000)
  assert.equal(npm.learn, true)
  // No raw prompt text stored anywhere
  assert.ok(!JSON.stringify(traces).includes('secretword'))

  // Replay learns tool time and produces accuracy metrics
  const repeated = Array.from({ length: 12 }, (_, i) => ({ ...tr, at: tr.at + i * 86_400_000 }))
  const m = replay(emptyModel(7), repeated)
  assert.equal(m.turns.length, 12)
  assert.equal(m.tools['*|run_command:npm test']?.n, 12)
  assert.ok(evaluate(m.turns).samples > 0)
})

test('hook E2E: emits valid protojson, tracks active time, pauses on ask_question, respects inlineEta', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'turn-eta-hook-'))
  try {
    const common = {
      conversationId: 'conv-123',
      cwd: '/tmp/my-project',
      workspacePaths: ['/tmp/my-project'],
      modelName: 'gemini-4-neon-high',
    }

    const rStart = await runHook(dir, { ...common, hookEventName: 'SessionStart' })
    assert.deepEqual(rStart, {})

    const turnWallStart = Date.now()
    const rPre0 = await runHook(dir, {
      ...common,
      hookEventName: 'PreInvocation',
      invocationNum: 0,
      lastUserInput: '<USER_REQUEST>\nbuild a settings page\n</USER_REQUEST>',
    })
    assert.ok(Array.isArray(rPre0.injectSteps))
    const step = (rPre0.injectSteps as { systemMessage?: { systemMessage?: string; metadata?: { user_markdown?: string } } }[])[0]
    assert.equal(step?.systemMessage?.systemMessage, '')
    assert.match(step?.systemMessage?.metadata?.user_markdown ?? '', /^⏱ \*\*ETA /)

    await runHook(dir, {
      ...common,
      hookEventName: 'PreToolUse',
      stepIdx: 1,
      toolCall: {
        id: 't-steps',
        name: 'update_steps',
        args: { steps: [{ title: 'Inspect files', status: 'in_progress' }, { title: 'Write code', status: 'pending' }] },
      },
    })
    await runHook(dir, {
      ...common,
      hookEventName: 'PostToolUse',
      stepIdx: 1,
      toolCall: { id: 't-steps', name: 'update_steps', args: {} },
    })

    await runHook(dir, {
      ...common,
      hookEventName: 'PreToolUse',
      stepIdx: 2,
      toolCall: { id: 't-cmd', name: 'run_command', args: { CommandLine: 'npm test' } },
    })
    await wait(60)
    await runHook(dir, {
      ...common,
      hookEventName: 'PostToolUse',
      stepIdx: 2,
      toolCall: { id: 't-cmd', name: 'run_command', args: { CommandLine: 'npm test' } },
    })

    // Human question pauses the clock
    await runHook(dir, {
      ...common,
      hookEventName: 'PreToolUse',
      stepIdx: 3,
      toolCall: { id: 't-ask', name: 'ask_question', args: { questions: [] } },
    })
    const pauseWallStart = Date.now()
    await wait(350)
    const pausedWall = Date.now() - pauseWallStart
    await runHook(dir, {
      ...common,
      hookEventName: 'PostToolUse',
      stepIdx: 3,
      toolCall: { id: 't-ask', name: 'ask_question', args: { questions: [] } },
    })

    const rPre1 = await runHook(dir, { ...common, hookEventName: 'PreInvocation', invocationNum: 1 })
    assert.deepEqual(rPre1, {})

    const rStop = await runHook(dir, {
      ...common,
      hookEventName: 'Stop',
      terminationReason: 'NO_TOOL_CALL',
    })
    const turnWallTotal = Date.now() - turnWallStart
    assert.deepEqual(rStop, { decision: 'allow' })

    const model = JSON.parse(readFileSync(join(dir, 'model-v2.json'), 'utf8'))
    assert.equal(model.turns.length, 1)
    // Active time must exclude the ask_question pause.
    assert.ok(
      model.turns[0].total < turnWallTotal - pausedWall + 120,
      `expected active (${model.turns[0].total}ms) < wall (${turnWallTotal}ms) - paused (${pausedWall}ms) + 120ms`,
    )
    assert.ok(model.tools['*|run_command:npm test'])

    const live = JSON.parse(readFileSync(join(dir, 'live', 'conv-123.json'), 'utf8'))
    assert.equal(live.state, 'last')
    assert.equal(live.turn, undefined)

    // Disable inline ETA via MCP app_action and verify PreInvocation(0) emits {}
    const replies = await mcpSession(dir, [
      { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-03-26' } },
      { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'app_action', arguments: { action: 'inline_off' } } },
    ])
    assert.equal(replies.length, 2)

    const rSuppressed = await runHook(dir, {
      ...common,
      hookEventName: 'PreInvocation',
      invocationNum: 0,
      lastUserInput: 'fix typo',
    })
    assert.deepEqual(rSuppressed, {})
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('MCP server E2E: serves UI resource, entrypoints, visibility, and live state', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'turn-eta-mcp-'))
  try {
    // Seed an active turn first
    await runHook(dir, {
      conversationId: 'conv-live',
      cwd: '/tmp/demo-repo',
      modelName: 'gemini-4-neon-high',
      hookEventName: 'PreInvocation',
      invocationNum: 0,
      lastUserInput: 'implement feature X',
    })

    const replies = await mcpSession(dir, [
      { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-03-26' } },
      { jsonrpc: '2.0', id: 2, method: 'resources/list' },
      { jsonrpc: '2.0', id: 3, method: 'resources/read', params: { uri: 'ui://turn-eta/panel.html' } },
      { jsonrpc: '2.0', id: 4, method: 'tools/list' },
      { jsonrpc: '2.0', id: 5, method: 'tools/call', params: { name: 'open_eta_panel', arguments: { action: 'status' } } },
      { jsonrpc: '2.0', id: 6, method: 'tools/call', params: { name: 'app_get_state', arguments: {} } },
      { jsonrpc: '2.0', id: 7, method: 'tools/call', params: { name: 'app_action', arguments: { action: 'reset' } } },
    ])

    const byId = new Map(replies.map(r => [r.id, r.result as Record<string, unknown>]))
    const init = byId.get(1)!
    assert.deepEqual((init.capabilities as Record<string, unknown>), { tools: {}, resources: {} })

    const resList = (byId.get(2)!.resources as { uri: string; mimeType: string }[])
    assert.equal(resList[0]?.uri, 'ui://turn-eta/panel.html')
    assert.equal(resList[0]?.mimeType, 'text/html;profile=mcp-app')

    const html = (byId.get(3)!.contents as { text: string; mimeType: string }[])[0]!
    assert.equal(html.mimeType, 'text/html;profile=mcp-app')
    assert.ok(html.text.includes('<!doctype html>'))
    assert.ok(!html.text.includes('/*__SCRIPT__*/'))
    assert.ok(Buffer.byteLength(html.text) < 10 * 1024 * 1024)

    const tools = byId.get(4)!.tools as { name: string; _meta?: Record<string, unknown> }[]
    const openTool = tools.find(t => t.name === 'open_eta_panel')!
    const agyMeta = openTool._meta?.['com.google.antigravity/ui'] as { entrypoints: { type: string }[] }
    assert.deepEqual(agyMeta.entrypoints.map(e => e.type), ['aux_pane', 'global'])
    const getStateTool = tools.find(t => t.name === 'app_get_state')!
    assert.deepEqual((getStateTool._meta?.ui as { visibility: string[] }).visibility, ['app'])

    const liveCall = byId.get(6)!.structuredContent as { conversations: { conversationId: string; state: string; view: { kind: string } }[] }
    assert.equal(liveCall.conversations[0]?.conversationId, 'conv-live')
    assert.equal(liveCall.conversations[0]?.state, 'active')
    assert.equal(liveCall.conversations[0]?.view.kind, 'live')

    const resetCall = byId.get(7)!.structuredContent as { notice?: string; summary: { totalTurns: number } }
    assert.match(resetCall.notice ?? '', /deleted/i)
    assert.equal(resetCall.summary.totalTurns, 0)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
