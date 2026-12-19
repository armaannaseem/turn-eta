// Zero-dependency MCP stdio server for turn-eta in Antigravity.
// Serves the live Turn ETA MCP App UI (ui://turn-eta/panel.html) alongside
// plain-text tool output so CLI, IDE, and App surfaces all work cleanly.
// Never writes debug text to stdout (stdout is strictly JSON-RPC 2.0).

import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

import { emptyModel, evaluate, formatReport, type Model } from '../../hooks/core'
import {
  listLives,
  loadModel,
  saveModel,
  toConversationSnapshot,
  type ConversationSnapshot,
} from './store'
import { learnFromAntigravityHistory } from './transcripts'

const APP_URI = 'ui://turn-eta/panel.html'
const APP_MIME = 'text/html;profile=mcp-app'
const SERVER_VERSION = '0.5.0'
const HERE = dirname(fileURLToPath(import.meta.url))

type JsonRpcRequest = {
  jsonrpc?: string
  id?: string | number | null
  method?: string
  params?: Record<string, unknown>
}

type StatePayload = {
  now: number
  conversations: ConversationSnapshot[]
  report: ReturnType<typeof evaluate>
  reportText: string
  summary: {
    totalTurns: number
    widen: number
    inlineEta: boolean
    importedUntil: number | null
  }
  notice?: string
}

const buildState = (m: Model, notice?: string): StatePayload => {
  const now = Date.now()
  const lives = listLives(now)
  const conversations = lives.map(rec => toConversationSnapshot(m, rec, now))
  const report = evaluate(m.turns)
  const reportText = formatReport(report, m, { showHints: false })
  return {
    now,
    conversations,
    report,
    reportText,
    summary: {
      totalTurns: m.turns.length,
      widen: m.widen,
      inlineEta: m.inlineEta !== false,
      importedUntil: m.importedUntil ?? null,
    },
    ...(notice ? { notice } : {}),
  }
}

const formatLiveSummary = (state: StatePayload): string => {
  const active = state.conversations.find(c => c.state === 'active')
  if (active && active.view.kind === 'live') {
    const v = active.view
    if (v.paused) return `ETA paused: waiting for you · ${v.elapsed} active`
    const head = v.range ? `ETA ${v.range} (${v.basis})` : v.basis
    const tool = v.tool ? ` · ${v.tool}` : ''
    return `${head}${tool} · ${v.elapsed} active`
  }
  const recent = state.conversations.find(c => c.state === 'last')
  if (recent && recent.view.kind === 'last') {
    const v = recent.view
    const was = v.predicted ? ` · first estimate ${v.predicted}${v.inside === null ? '' : v.inside ? ' ✓' : ' ✗'}` : ''
    return `Last turn took ${v.took} of active time${was}`
  }
  return ''
}

const runAction = (action: string): { model: Model; notice?: string; textOverride?: string } => {
  let m = loadModel()
  if (action === 'inline_on' || action === 'inline_off') {
    const on = action === 'inline_on'
    m = { ...m, inlineEta: on }
    saveModel(m)
    const msg = on
      ? 'turn-eta: inline turn-start ETA banners turned on (0 tokens).'
      : 'turn-eta: inline turn-start ETA banners turned off. The Turn ETA side panel still updates live.'
    return { model: m, notice: msg, textOverride: msg }
  }
  if (action === 'reset') {
    const fresh: Model = {
      ...emptyModel(Math.floor(Math.random() * 0xffffffff) >>> 0),
      inlineEta: m.inlineEta !== false,
    }
    saveModel(fresh)
    const msg = 'turn-eta: all learned data deleted.'
    return { model: fresh, notice: msg, textOverride: msg }
  }
  if (action === 'learn') {
    const lives = listLives()
    const currentTranscript = lives.find(l => l.state === 'active')?.transcriptPath
    const res = learnFromAntigravityHistory(m, currentTranscript)
    saveModel(res.model)
    if (res.learnedTurns === 0) {
      const msg =
        res.filesRead === 0
          ? 'turn-eta: no past Antigravity transcripts found.'
          : `turn-eta: scanned ${res.filesRead} transcript${res.filesRead === 1 ? '' : 's'} — no new past turns to learn.`
      return { model: res.model, notice: msg, textOverride: msg }
    }
    const errText = res.backtestError === null ? '—' : `${Math.round(res.backtestError * 100)}%`
    const covText = res.coverage === null ? '—' : `${Math.round(res.coverage * 100)}%`
    const mb = Math.max(0.1, res.bytesRead / 1048576).toFixed(1)
    const msg = `Learned ${res.learnedTurns} past turns from ${res.filesRead} transcripts (${mb} MB). Back-tested typical error: ${errText}, 80% range held: ${covText}.`
    return { model: res.model, notice: `turn-eta: ${msg}` }
  }
  return { model: m }
}

const loadHtml = (): string => {
  const htmlPath = process.env.TURN_ETA_APP_HTML || join(HERE, 'app.html')
  return readFileSync(htmlPath, 'utf8')
}

const TOOLS = [
  {
    name: 'open_eta_panel',
    title: 'Turn ETA',
    description:
      'Open the live Turn ETA panel and run turn-eta commands (status, accuracy stats, learn from past transcripts, toggle inline turn-start ETA, or reset learned data).',
    inputSchema: {
      type: 'object',
      properties: {
        action: {
          type: 'string',
          enum: ['status', 'stats', 'learn', 'reset', 'inline_on', 'inline_off'],
          description: 'Optional action to run.',
        },
      },
    },
    _meta: {
      ui: { resourceUri: APP_URI },
      'com.google.antigravity/ui': {
        entrypoints: [
          { type: 'aux_pane', title: 'Turn ETA' },
          { type: 'global', title: 'Turn ETA' },
        ],
      },
    },
  },
  {
    name: 'app_get_state',
    description: 'Fetch live ETA countdowns and accuracy stats for the Turn ETA UI panel.',
    inputSchema: {
      type: 'object',
      properties: {},
    },
    _meta: {
      ui: { visibility: ['app'] },
    },
  },
  {
    name: 'app_action',
    description: 'Run a Turn ETA panel action (learn, reset, toggle inline ETA) without model tokens.',
    inputSchema: {
      type: 'object',
      properties: {
        action: {
          type: 'string',
          enum: ['learn', 'reset', 'inline_on', 'inline_off'],
        },
      },
      required: ['action'],
    },
    _meta: {
      ui: { visibility: ['app'] },
    },
  },
]

const send = (obj: unknown): void => {
  process.stdout.write(JSON.stringify(obj) + '\n')
}

const reply = (id: string | number | null | undefined, result: unknown): void => {
  if (id === undefined) return
  send({ jsonrpc: '2.0', id, result })
}

const replyError = (id: string | number | null | undefined, code: number, message: string): void => {
  if (id === undefined) return
  send({ jsonrpc: '2.0', id, error: { code, message } })
}

const handleRequest = (req: JsonRpcRequest): void => {
  const { id, method, params } = req
  if (!method) {
    replyError(id, -32600, 'Invalid Request')
    return
  }

  // Notifications carry no id and expect no response.
  if (method.startsWith('notifications/')) return

  if (method === 'initialize') {
    const requestedVersion =
      typeof params?.protocolVersion === 'string' ? params.protocolVersion : '2025-03-26'
    reply(id, {
      protocolVersion: requestedVersion,
      capabilities: {
        tools: {},
        resources: {},
      },
      serverInfo: {
        name: 'turn-eta',
        version: SERVER_VERSION,
      },
    })
    return
  }

  if (method === 'ping') {
    reply(id, {})
    return
  }

  if (method === 'resources/list') {
    reply(id, {
      resources: [
        {
          uri: APP_URI,
          name: 'Turn ETA',
          description: 'Live countdown and accuracy dashboard for turn-eta',
          mimeType: APP_MIME,
          _meta: { ui: { prefersBorder: false } },
        },
      ],
    })
    return
  }

  if (method === 'resources/read') {
    const uri = typeof params?.uri === 'string' ? params.uri : ''
    if (uri !== APP_URI) {
      replyError(id, -32002, `Resource not found: ${uri}`)
      return
    }
    try {
      const html = loadHtml()
      reply(id, {
        contents: [
          {
            uri: APP_URI,
            mimeType: APP_MIME,
            text: html,
            _meta: { ui: { prefersBorder: false } },
          },
        ],
      })
    } catch (err) {
      replyError(id, -32603, `Failed to load Turn ETA UI: ${String(err)}`)
    }
    return
  }

  if (method === 'tools/list') {
    reply(id, { tools: TOOLS })
    return
  }

  if (method === 'tools/call') {
    const name = typeof params?.name === 'string' ? params.name : ''
    const args = (params?.arguments && typeof params.arguments === 'object'
      ? params.arguments
      : {}) as Record<string, unknown>

    try {
      if (name === 'app_get_state') {
        const state = buildState(loadModel())
        const live = formatLiveSummary(state)
        reply(id, {
          content: [{ type: 'text', text: live || state.reportText }],
          structuredContent: state,
        })
        return
      }

      if (name === 'app_action' || name === 'open_eta_panel') {
        const action = typeof args.action === 'string' ? args.action : ''
        const outcome =
          action && action !== 'status' && action !== 'stats'
            ? runAction(action)
            : { model: loadModel(), notice: undefined, textOverride: undefined }
        const state = buildState(outcome.model, outcome.notice)
        const parts: string[] = []
        if (outcome.textOverride) {
          parts.push(outcome.textOverride)
        } else {
          if (outcome.notice) parts.push(outcome.notice)
          const live = formatLiveSummary(state)
          if (live && action !== 'stats') parts.push(live)
          parts.push(state.reportText)
        }
        reply(id, {
          content: [{ type: 'text', text: parts.filter(Boolean).join('\n\n') }],
          structuredContent: state,
        })
        return
      }

      replyError(id, -32601, `Unknown tool: ${name}`)
    } catch (err) {
      reply(id, {
        isError: true,
        content: [{ type: 'text', text: `turn-eta error: ${String(err)}` }],
      })
    }
    return
  }

  replyError(id, -32601, `Method not found: ${method}`)
}

// Parse newline-delimited JSON-RPC messages (standard MCP stdio transport),
// while also tolerating LSP-style Content-Length framed messages just in case.
let buffer = ''
process.stdin.setEncoding('utf8')

const drain = (): void => {
  while (buffer.length > 0) {
    if (buffer.startsWith('Content-Length:')) {
      const headerEnd = buffer.indexOf('\r\n\r\n')
      if (headerEnd === -1) return
      const header = buffer.slice(0, headerEnd)
      const lenMatch = header.match(/Content-Length:\s*(\d+)/i)
      if (!lenMatch) {
        buffer = buffer.slice(headerEnd + 4)
        continue
      }
      const len = Number(lenMatch[1])
      const start = headerEnd + 4
      if (Buffer.byteLength(buffer.slice(start), 'utf8') < len) return
      const bytes = Buffer.from(buffer.slice(start), 'utf8')
      const body = bytes.subarray(0, len).toString('utf8')
      buffer = bytes.subarray(len).toString('utf8')
      if (!body.trim()) continue
      try {
        handleRequest(JSON.parse(body) as JsonRpcRequest)
      } catch {
        replyError(null, -32700, 'Parse error')
      }
      continue
    }

    const nl = buffer.indexOf('\n')
    if (nl === -1) return
    const line = buffer.slice(0, nl).trim()
    buffer = buffer.slice(nl + 1)
    if (!line) continue
    try {
      handleRequest(JSON.parse(line) as JsonRpcRequest)
    } catch {
      replyError(null, -32700, 'Parse error')
    }
  }
}

process.stdin.on('data', (chunk: string) => {
  buffer += chunk
  drain()
})

process.stdin.on('end', () => {
  if (buffer.trim()) {
    try {
      handleRequest(JSON.parse(buffer.trim()) as JsonRpcRequest)
    } catch {
      // ignore trailing incomplete line
    }
  }
})
