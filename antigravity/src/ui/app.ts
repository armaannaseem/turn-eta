import {
  App,
  applyDocumentTheme,
  applyHostStyleVariables,
} from '@modelcontextprotocol/ext-apps'

type LiveView =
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

type ConversationSnapshot = {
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

type Report = {
  turns: number
  samples: number
  byFrac: { label: string; n: number; shown: number | null; v1: number | null }[]
  overall: {
    shown: number | null
    v1: number | null
    prior: number | null
    knn: number | null
    plan: number | null
    pace: number | null
  }
  coverage: number | null
}

type StatePayload = {
  now: number
  conversations: ConversationSnapshot[]
  report: Report
  reportText: string
  summary: {
    totalTurns: number
    widen: number
    inlineEta: boolean
    importedUntil: number | null
  }
  notice?: string
}

const el = (id: string) => document.getElementById(id) as HTMLElement

const esc = (s: string) =>
  s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;')

const pct = (x: number | null | undefined) => (x === null || x === undefined ? '—' : `${Math.round(x * 100)}%`)

const fmtMs = (ms: number) => {
  const sec = Math.max(0, Math.round(ms / 1000))
  if (sec < 60) return `${sec}s`
  const m = Math.floor(sec / 60)
  return sec < 600 ? `${m}m ${String(sec % 60).padStart(2, '0')}s` : `${m}m`
}

let currentState: StatePayload | null = null
let activeTab: 'live' | 'accuracy' = 'live'
let selectedConvId = ''
let busyAction = ''
let resetArmedTimer: number | null = null
let lastNotice = ''
let pollTimer: number | null = null
let inFlight = false
let connected = false

const app = new App({ name: 'Turn ETA', version: '0.5.0' }, {})

const pickConversation = (s: StatePayload): ConversationSnapshot | null => {
  if (s.conversations.length === 0) return null
  if (selectedConvId) {
    const match = s.conversations.find(c => c.conversationId === selectedConvId)
    if (match) return match
  }
  return s.conversations[0] ?? null
}

const renderNotice = () => {
  const node = el('notice')
  const msg = lastNotice
  if (!msg) {
    node.hidden = true
    node.textContent = ''
    return
  }
  node.hidden = false
  node.textContent = msg
}

const renderSwitcher = (s: StatePayload, chosen: ConversationSnapshot | null) => {
  const node = el('conv-switcher')
  if (s.conversations.length <= 1) {
    node.hidden = true
    node.innerHTML = ''
    return
  }
  node.hidden = false
  node.innerHTML = s.conversations
    .slice(0, 6)
    .map(c => {
      const sel = chosen && chosen.conversationId === c.conversationId ? 'selected' : ''
      const dot = c.state === 'active' ? 'active' : ''
      return `<button type="button" class="conv-pill ${sel}" data-conv="${esc(c.conversationId)}"><span class="dot ${dot}"></span><span>${esc(c.project)}</span></button>`
    })
    .join('')
  node.querySelectorAll<HTMLButtonElement>('[data-conv]').forEach(btn => {
    btn.onclick = () => {
      selectedConvId = btn.dataset.conv ?? ''
      if (currentState) render(currentState)
    }
  })
}

const renderLive = (s: StatePayload, conv: ConversationSnapshot | null) => {
  const panel = el('panel-live')
  const pulse = el('pulse')
  pulse.className = 'pulse'

  if (!conv || conv.view.kind === 'idle') {
    const hasHistory = s.summary.totalTurns > 0
    panel.innerHTML = `
      <div class="card empty-state">
        <div class="hero-label">Standing by</div>
        <div class="hero-eta" style="font-size:20px">${hasHistory ? 'No active turn right now' : 'Ready to learn your pace'}</div>
        <p>${
          hasHistory
            ? `Learned from ${s.summary.totalTurns} turn${s.summary.totalTurns === 1 ? '' : 's'}. Start a task in chat and a live ETA countdown appears here automatically.`
            : 'Start a task in chat to begin timing turns, or learn from your past Antigravity transcripts right now (stays 100% local, zero tokens).'
        }</p>
        ${hasHistory ? '' : '<div><button id="empty-learn" type="button" class="btn btn-primary">Learn from past sessions</button></div>'}
      </div>
    `
    const emptyBtn = document.getElementById('empty-learn')
    if (emptyBtn) emptyBtn.onclick = () => void triggerAction('learn')
    return
  }

  const v = conv.view
  if (v.kind === 'last') {
    const check = v.inside === null ? '' : v.inside ? ' ✓' : ' ✗'
    const badgeClass = v.inside === true ? 'ok' : v.inside === false ? 'warn' : ''
    panel.innerHTML = `
      <div class="card">
        <div class="hero-label">Last turn · ${esc(conv.project)}</div>
        <div class="hero-eta">${esc(v.took)}</div>
        <div class="hero-sub">Active time (waits on you excluded)</div>
        <div class="meta-row">
          ${v.predicted ? `<span class="chip ${badgeClass}">First estimate ${esc(v.predicted)}${check}</span>` : ''}
          ${conv.model ? `<span class="chip">${esc(conv.model)}</span>` : ''}
        </div>
      </div>
    `
    return
  }

  pulse.className = v.paused ? 'pulse paused' : 'pulse live'
  const head = v.paused
    ? 'Paused: waiting for you'
    : v.range === null
      ? 'Working…'
      : v.over
        ? 'Past estimate'
        : v.range
  const etaClass = v.paused ? 'paused' : v.over ? 'over' : ''

  const chips: string[] = []
  chips.push(`<span class="chip">${esc(v.range === null ? 'ETA appears after a few turns' : v.basis)}</span>`)
  chips.push(`<span class="chip">${esc(v.elapsed)} active</span>`)
  if (v.range !== null && !v.confident) chips.push('<span class="chip warn">still learning</span>')
  if (v.tool) chips.push(`<span class="chip">${esc(v.tool)}</span>`)

  const stepsHtml =
    conv.planSteps.length > 0
      ? `
        <div class="card">
          <h2 class="section-title">Plan steps</h2>
          <ul class="steps">
            ${conv.planSteps
              .map(st => {
                const icon = st.status === 'completed' ? '✓' : st.status === 'in_progress' ? '●' : '○'
                const time = st.doneMs !== null ? `<span class="step-time">${esc(fmtMs(st.doneMs))}</span>` : ''
                return `<li class="step ${st.status}"><span class="step-mark ${st.status}">${icon}</span><span class="step-title">${esc(st.title)}</span>${time}</li>`
              })
              .join('')}
          </ul>
        </div>
      `
      : ''

  const toolsHtml =
    conv.runningTools.length > 0
      ? `
        <div class="card">
          <h2 class="section-title">Running now</h2>
          <div class="meta-row">
            ${conv.runningTools
              .map(t => {
                const typ = t.typicalMs ? ` · usually ${fmtMs(t.typicalMs)}` : ''
                return `<span class="chip">${esc(t.name)} · ${esc(fmtMs(t.ranMs))}${esc(typ)}</span>`
              })
              .join('')}
          </div>
        </div>
      `
      : ''

  panel.innerHTML = `
    <div class="card">
      <div class="hero-label">${v.paused ? 'ETA paused' : 'Estimated time remaining'} · ${esc(conv.project)}</div>
      <div class="hero-eta ${etaClass}">${esc(head)}</div>
      <div class="meta-row">${chips.join('')}</div>
    </div>
    ${stepsHtml}
    ${toolsHtml}
  `
}

const renderAccuracy = (s: StatePayload) => {
  const panel = el('panel-accuracy')
  const r = s.report
  if (r.samples === 0) {
    panel.innerHTML = `
      <div class="card empty-state">
        <div class="hero-label">No measurements yet</div>
        <p>Accuracy stats appear after a few completed turns, or click <strong>Learn history</strong> below to back-test on your past Antigravity transcripts.</p>
      </div>
    `
    return
  }

  const maxErr = Math.max(
    0.5,
    ...r.byFrac.map(b => b.shown ?? 0),
    r.overall.shown ?? 0,
  )

  const barsHtml = r.byFrac
    .map(b => {
      const width = b.shown === null ? 0 : Math.min(100, Math.round((b.shown / maxErr) * 100))
      return `
        <div class="bar-row">
          <span class="bar-label">${esc(b.label)}</span>
          <div class="bar-track"><div class="bar-fill" style="width:${width}%"></div></div>
          <span class="bar-val">${pct(b.shown)}</span>
        </div>
      `
    })
    .join('')

  panel.innerHTML = `
    <div class="kpi-grid">
      <div class="kpi">
        <div class="kpi-val">${pct(r.overall.shown)}</div>
        <div class="kpi-label">Typical error</div>
        <div class="kpi-sub">v1: ${pct(r.overall.v1)}</div>
      </div>
      <div class="kpi">
        <div class="kpi-val">${pct(r.coverage)}</div>
        <div class="kpi-label">80% range held</div>
        <div class="kpi-sub">target 80%</div>
      </div>
      <div class="kpi">
        <div class="kpi-val">${r.turns}</div>
        <div class="kpi-label">Turns</div>
        <div class="kpi-sub">${r.samples} samples</div>
      </div>
    </div>

    <div class="card">
      <h2 class="section-title">Median error by progress through turn</h2>
      <div class="table">${barsHtml}</div>
    </div>

    <div class="card">
      <h2 class="section-title">By estimator source</h2>
      <div class="source-grid">
        <div class="source-item"><span class="source-name">Built-in guess</span><span class="source-val">${pct(r.overall.prior)}</span></div>
        <div class="source-item"><span class="source-name">Similar turns</span><span class="source-val">${pct(r.overall.knn)}</span></div>
        <div class="source-item"><span class="source-name">Task list</span><span class="source-val">${pct(r.overall.plan)}</span></div>
        <div class="source-item"><span class="source-name">Pace</span><span class="source-val">${pct(r.overall.pace)}</span></div>
      </div>
    </div>
  `
}

const renderControls = (s: StatePayload) => {
  const learnBtn = el('btn-learn') as HTMLButtonElement
  const inlineBtn = el('btn-inline') as HTMLButtonElement
  const resetBtn = el('btn-reset') as HTMLButtonElement

  learnBtn.disabled = busyAction !== ''
  learnBtn.textContent = busyAction === 'learn' ? 'Learning…' : 'Learn history'

  inlineBtn.disabled = busyAction !== ''
  inlineBtn.textContent = `Inline ETA: ${s.summary.inlineEta ? 'On' : 'Off'}`

  resetBtn.disabled = busyAction !== ''
  if (resetArmedTimer !== null) {
    resetBtn.textContent = 'Confirm reset'
    resetBtn.classList.add('armed')
  } else {
    resetBtn.textContent = 'Reset'
    resetBtn.classList.remove('armed')
  }
}

const render = (s: StatePayload) => {
  currentState = s
  if (s.notice) lastNotice = s.notice
  const conv = pickConversation(s)
  renderNotice()
  renderSwitcher(s, conv)
  renderLive(s, conv)
  renderAccuracy(s)
  renderControls(s)

  const liveActive = activeTab === 'live'
  el('panel-live').hidden = !liveActive
  el('panel-accuracy').hidden = liveActive
  el('tab-live').classList.toggle('active', liveActive)
  el('tab-live').setAttribute('aria-selected', String(liveActive))
  el('tab-accuracy').classList.toggle('active', !liveActive)
  el('tab-accuracy').setAttribute('aria-selected', String(!liveActive))
}

const triggerAction = async (action: 'learn' | 'reset' | 'inline_on' | 'inline_off') => {
  if (busyAction || !connected) return
  busyAction = action
  if (currentState) renderControls(currentState)
  try {
    const res = await app.callServerTool({
      name: 'app_action',
      arguments: { action },
    })
    const payload = res.structuredContent as StatePayload | undefined
    if (payload) {
      lastNotice = payload.notice ?? ''
      render(payload)
    }
  } catch (err) {
    lastNotice = `Action failed: ${String(err)}`
    renderNotice()
  } finally {
    busyAction = ''
    if (currentState) renderControls(currentState)
  }
}

const poll = async () => {
  if (!connected || document.hidden || inFlight || busyAction) return
  inFlight = true
  try {
    const res = await app.callServerTool({
      name: 'app_get_state',
      arguments: {},
    })
    const payload = res.structuredContent as StatePayload | undefined
    if (payload) render(payload)
  } catch {
    // ignore transient poll failures while closing/reloading
  } finally {
    inFlight = false
  }
}

const startPolling = () => {
  if (pollTimer !== null) return
  pollTimer = window.setInterval(() => {
    void poll()
  }, 1000)
}

const stopPolling = () => {
  if (pollTimer !== null) {
    window.clearInterval(pollTimer)
    pollTimer = null
  }
}

el('tab-live').onclick = () => {
  activeTab = 'live'
  if (currentState) render(currentState)
}

el('tab-accuracy').onclick = () => {
  activeTab = 'accuracy'
  if (currentState) render(currentState)
}

el('btn-learn').onclick = () => void triggerAction('learn')

el('btn-inline').onclick = () => {
  const next = currentState?.summary.inlineEta ? 'inline_off' : 'inline_on'
  void triggerAction(next)
}

el('btn-reset').onclick = () => {
  if (resetArmedTimer === null) {
    resetArmedTimer = window.setTimeout(() => {
      resetArmedTimer = null
      if (currentState) renderControls(currentState)
    }, 4000)
    if (currentState) renderControls(currentState)
    return
  }
  window.clearTimeout(resetArmedTimer)
  resetArmedTimer = null
  void triggerAction('reset')
}

document.addEventListener('visibilitychange', () => {
  if (document.hidden) {
    stopPolling()
  } else {
    startPolling()
    void poll()
  }
})

// Register handlers BEFORE connect() so initial tool result is never missed.
app.ontoolresult = result => {
  const payload = result.structuredContent as StatePayload | undefined
  if (payload) {
    if (payload.notice) lastNotice = payload.notice
    render(payload)
  }
}

app.onhostcontextchanged = ctx => {
  if (ctx.theme) applyDocumentTheme(ctx.theme)
  if (ctx.styles?.variables) applyHostStyleVariables(ctx.styles.variables)
}

const boot = async () => {
  await app.connect()
  connected = true
  const ctx = app.getHostContext()
  if (ctx?.theme) applyDocumentTheme(ctx.theme)
  if (ctx?.styles?.variables) applyHostStyleVariables(ctx.styles.variables)
  if (!currentState) void poll()
  if (!document.hidden) startPolling()
}

void boot()
