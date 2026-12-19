// src/mcp.ts
import { readFileSync as readFileSync3 } from "node:fs";
import { dirname as dirname2, join as join3 } from "node:path";
import { fileURLToPath } from "node:url";

// ../hooks/core.ts
var MAX_TURNS = 300;
var MAX_SAMPLES = 24;
var MAX_TOOL_KEYS = 600;
var MAX_STEP_WORDS = 4e3;
var Z80 = 1.2816;
var emptyModel = (salt) => ({
  version: 2,
  salt,
  turns: [],
  tools: {},
  speed: {},
  stepBias: Math.log(45e3),
  stepW: {},
  stepN: 0,
  hint: { n: 0, sx: 0, sy: 0, sxx: 0, sxy: 0 },
  err: {},
  widen: 1,
  cover: { n: 0, hits: 0 },
  hintsOn: false
});
var ln = (ms) => Math.log(Math.max(ms, 0) + 1e3);
var unln = (x) => Math.max(0, Math.exp(x) - 1e3);
var observe = (s, ms) => {
  const x = ln(ms);
  const prev = s ?? { n: 0, mean: x, m2: 0 };
  const n = prev.n + 1;
  const a = Math.max(1 / n, 1 / 40);
  const d = x - prev.mean;
  const mean = prev.mean + a * d;
  const m2 = (1 - a) * (prev.m2 + a * d * d);
  return { n, mean, m2 };
};
var sd = (s) => s.n < 2 ? 0.8 : Math.sqrt(Math.max(s.m2, 25e-4));
var median = (xs) => {
  if (xs.length === 0) return null;
  const s = [...xs].sort((a, b) => a - b);
  const m = Math.floor(s.length / 2);
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
};
var wquantile = (vals, ws, q) => {
  const idx = vals.map((_, i) => i).sort((a, b) => vals[a] - vals[b]);
  const total = ws.reduce((a, b) => a + b, 0);
  let acc = 0;
  for (const i of idx) {
    acc += ws[i];
    if (acc >= q * total) return vals[i];
  }
  return vals[idx[idx.length - 1]];
};
var STOP = new Set(
  "the and for you that this with have can are but not was what your from just like will its it's then them they there their into also when how all any out get got use make please want need some could would should about thing things".split(" ")
);
var fnv = (s, salt) => {
  let h = (2166136261 ^ salt) >>> 0;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 16777619) >>> 0;
  }
  return h & 1048575;
};
var words = (text, salt, cap = 60) => {
  const out = /* @__PURE__ */ new Set();
  for (const w of text.toLowerCase().split(/[^a-z0-9_]+/)) {
    if (w.length < 3 || STOP.has(w)) continue;
    out.add(fnv(w, salt));
    if (out.size >= cap) break;
  }
  return [...out];
};
var hashStr = (s, salt) => fnv(s, salt);
var commandKey = (cmd) => {
  let c = cmd.trim();
  c = c.replace(/^(cd\s+("[^"]*"|'[^']*'|\S+)\s*(&&|;)\s*)+/, "");
  c = c.replace(/^(\w+=("[^"]*"|'[^']*'|\S*)\s+)+/, "");
  const parts = c.split(/\s+/).filter(Boolean);
  const prog = (parts[0] ?? "").split("/").pop() ?? "";
  const sub = parts[1] && /^[a-z][\w:-]*$/i.test(parts[1]) ? ` ${parts[1]}` : "";
  return `${prog}${sub}`.slice(0, 60);
};
var toolKey = (tool, input) => {
  if (tool === "Bash" && typeof input.command === "string") return `Bash:${commandKey(input.command)}`;
  if (tool === "Agent" && typeof input.subagent_type === "string") return `Agent:${input.subagent_type}`;
  if (tool === "run_command" && typeof input.CommandLine === "string") return `run_command:${commandKey(input.CommandLine)}`;
  if (tool === "invoke_subagent") {
    if (typeof input.TypeName === "string") return `invoke_subagent:${input.TypeName}`;
    if (Array.isArray(input.Subagents)) {
      const first = input.Subagents[0];
      if (typeof first?.TypeName === "string") return `invoke_subagent:${first.TypeName}`;
    }
  }
  if (tool === "call_mcp_tool" && typeof input.ServerName === "string" && typeof input.ToolName === "string") {
    return `mcp:${input.ServerName}/${input.ToolName}`;
  }
  return tool;
};
var capKeys = (rec, max) => {
  const keys = Object.keys(rec);
  if (keys.length <= max) return rec;
  const out = {};
  for (const k of keys.slice(keys.length - max)) out[k] = rec[k];
  return out;
};
var learnTool = (m, proj, key, ms) => {
  const tools = { ...m.tools };
  const local = `${proj}|${key}`;
  const global = `*|${key}`;
  delete tools[local];
  delete tools[global];
  tools[local] = observe(m.tools[local], ms);
  tools[global] = observe(m.tools[global], ms);
  return { ...m, tools: capKeys(tools, MAX_TOOL_KEYS) };
};
var toolTypical = (m, proj, key) => {
  const s = m.tools[`${proj}|${key}`];
  const use = s && s.n >= 2 ? s : m.tools[`*|${key}`];
  if (!use || use.n < 2) return null;
  return { mid: unln(use.mean), s: sd(use), n: use.n };
};
var toolRemaining = (m, proj, key, ranMs) => {
  const t = toolTypical(m, proj, key);
  if (!t) return null;
  const mu = ln(t.mid);
  const x = ln(ranMs);
  if (x < mu) return Math.max(0, t.mid - ranMs);
  return Math.max(1e3, unln(x + t.s * 0.7) - ranMs);
};
var learnSpeed = (m, key, ms) => ({
  ...m,
  speed: capKeys({ ...m.speed, [key]: observe(m.speed[key], ms) }, 60)
});
var stepFeatures = (w) => w.map(String);
var predictStep = (m, w, hint) => {
  let x = m.stepBias;
  for (const f of stepFeatures(w)) x += m.stepW[f] ?? 0;
  if (hint !== null && hint > 0 && m.hint.n >= 5) {
    const h = m.hint;
    const varx = h.sxx / h.n - (h.sx / h.n) ** 2;
    const b = varx > 1e-6 ? (h.sxy / h.n - h.sx / h.n * (h.sy / h.n)) / varx : 1;
    const a = h.sy / h.n - b * (h.sx / h.n);
    const fromHint = a + Math.max(0, Math.min(1.5, b)) * Math.log(hint * 1e3);
    const k = Math.min(0.7, h.n / 40);
    x = (1 - k) * x + k * fromHint;
  } else if (hint !== null && hint > 0) {
    x = 0.7 * x + 0.3 * Math.log(hint * 1e3);
  }
  return Math.exp(x);
};
var learnStep = (m, w, hint, ms) => {
  const y = Math.log(Math.max(ms, 500));
  let x = m.stepBias;
  const fs = stepFeatures(w);
  for (const f of fs) x += m.stepW[f] ?? 0;
  const err = y - x;
  const lr = 0.08;
  const stepW = { ...m.stepW };
  for (const f of fs) stepW[f] = (stepW[f] ?? 0) + lr * err / Math.sqrt(fs.length + 1) - 2e-3 * (stepW[f] ?? 0);
  let hint2 = m.hint;
  if (hint !== null && hint > 0) {
    const hx = Math.log(hint * 1e3);
    hint2 = { n: m.hint.n + 1, sx: m.hint.sx + hx, sy: m.hint.sy + y, sxx: m.hint.sxx + hx * hx, sxy: m.hint.sxy + hx * y };
  }
  return {
    ...m,
    stepBias: m.stepBias + lr * err * 0.5,
    stepW: capKeys(stepW, MAX_STEP_WORDS),
    stepN: m.stepN + 1,
    hint: hint2
  };
};
var similarity = (a, b) => {
  const sa = new Set(a.words);
  let inter = 0;
  for (const w of b.words) if (sa.has(w)) inter++;
  const union = sa.size + b.words.length - inter;
  let s = union === 0 ? 0.3 : inter / union;
  s += 0.25 * Math.exp(-Math.abs(Math.log((a.len + 20) / (b.len + 20))));
  if (a.proj === b.proj) s *= 1.5;
  if (a.model === b.model) s *= 1.15;
  if (a.effort === b.effort) s *= 1.15;
  if (a.cont === b.cont) s *= 1.3;
  return s;
};
var knnEstimate = (m, live) => {
  const n = m.turns.length;
  if (n === 0) return null;
  const vals = [];
  const ws = [];
  m.turns.forEach((r, i) => {
    if (r.total <= live.t) return;
    const age = n - 1 - i;
    const w = (similarity(live, r) ** 2 + 0.01) * 0.5 ** (age / 150);
    vals.push(ln(r.total - live.t));
    ws.push(w);
  });
  if (vals.length === 0) {
    return { mid: Math.max(3e4, live.t * 0.5), s: 1, support: 0 };
  }
  const support = ws.reduce((a, b) => a + b, 0);
  const mid = wquantile(vals, ws, 0.5);
  const lo = wquantile(vals, ws, 0.1);
  const hi = wquantile(vals, ws, 0.9);
  const spread = Math.max((hi - lo) / (2 * Z80), 0.25);
  const s = spread * (vals.length < 5 ? 1.5 : 1);
  return { mid: unln(mid), s, support };
};
var planEstimate = (m, live) => {
  const left = live.plan.filter((p) => p.status !== "completed");
  if (live.plan.length === 0 || left.length === 0) return null;
  const done = live.plan.filter((p) => p.status === "completed" && p.doneMs !== void 0);
  let logC = 0;
  for (const d of done) logC += Math.log(Math.max(d.doneMs, 500)) - Math.log(predictStep(m, d.w, d.hint));
  logC /= done.length + 2;
  const c = Math.exp(logC);
  let rem = 0;
  left.forEach((p, i) => {
    const pred = predictStep(m, p.w, p.hint) * c;
    if (i === 0) {
      const inStep = live.t - live.stepStart;
      rem += Math.max(pred - inStep, pred * 0.15);
    } else rem += pred;
  });
  const s = 0.35 + 0.6 / Math.sqrt(left.length) + 0.4 / (done.length + 1);
  return { mid: rem, s };
};
var paceEstimate = (m, live) => {
  const exact = m.speed[`${live.model}|${live.effort}`];
  const sp = exact && exact.n >= 5 ? exact : m.speed[`${live.model}|`];
  if (!sp || sp.n < 5) return null;
  const counts = [];
  const ws = [];
  for (const r of m.turns) {
    if (r.steps <= live.steps) continue;
    counts.push(r.steps - live.steps);
    ws.push(similarity(live, r) ** 2 + 0.01);
  }
  if (counts.length < 3) return null;
  const left = wquantile(counts, ws, 0.5);
  return { mid: left * unln(sp.mean), s: 0.9 };
};
var classify = (text) => {
  const t = text.trim().toLowerCase();
  if (t === "") return "cont";
  const build = /\b(build|implement|create|make (me |a |an )|write (a|an|the) |refactor|migrate|redesign|rewrite|set ?up|scaffold|add (a|an|support)|port|integrate|plan out|research)\b/;
  const small = /\b(fix|rename|change|update|tweak|bump|remove|delete|move|typo|format|lint|commit|push|run)\b/;
  const question = /^(what|why|how|when|where|who|which|is|are|does|do|did|should|explain)\b|\?\s*$/;
  const request = /^(can|could|would|will) you\b|\bplease\b/;
  if (t.length > 600) return "build";
  if (question.test(t) && !request.test(t) && t.length < 300) return "question";
  if (build.test(t)) return "build";
  if (small.test(t)) return "small";
  return "other";
};
var PRIOR = {
  question: { median: 2e4, s: 0.9 },
  small: { median: 75e3, s: 1 },
  build: { median: 36e4, s: 1 },
  cont: { median: 45e3, s: 1.1 },
  other: { median: 6e4, s: 1.2 }
};
var erf = (x) => {
  const sgn = Math.sign(x);
  const a = Math.abs(x);
  const k = 1 / (1 + 0.3275911 * a);
  const y = 1 - ((((1.061405429 * k - 1.453152027) * k + 1.421413741) * k - 0.284496736) * k + 0.254829592) * k * Math.exp(-a * a);
  return sgn * y;
};
var Phi = (z) => 0.5 * (1 + erf(z / Math.SQRT2));
var PhiInv = (p) => {
  let lo = -8;
  let hi = 8;
  for (let i = 0; i < 60; i++) {
    const mid = (lo + hi) / 2;
    if (Phi(mid) < p) lo = mid;
    else hi = mid;
  }
  return (lo + hi) / 2;
};
var conditionalRemaining = (median2, s, t, q) => {
  const mu = Math.log(median2);
  const St = t > 0 ? 1 - Phi((Math.log(t) - mu) / s) : 1;
  const target = Math.max(1e-12, q * St);
  const total = Math.exp(mu + s * PhiInv(1 - target));
  return Math.max(0, total - t);
};
var priorEstimate = (m, live) => {
  const p = PRIOR[live.kind] ?? PRIOR.other;
  const mid = conditionalRemaining(p.median, p.s, live.t, 0.5);
  const lo = conditionalRemaining(p.median, p.s, live.t, 0.9);
  const hi = conditionalRemaining(p.median, p.s, live.t, 0.1);
  const spread = Math.max((ln(hi) - ln(lo)) / (2 * Z80), 0.3);
  return { mid, s: spread * Math.sqrt(1 + m.turns.length / 5) };
};
var v1Estimate = (m, live) => {
  const done = live.plan.filter((p) => p.status === "completed" && p.doneMs !== void 0);
  const left = live.plan.length - done.length;
  if (done.length > 0 && left > 0) {
    const avg = done.reduce((a, p) => a + p.doneMs, 0) / done.length;
    return Math.max(0, avg * left - (live.t - live.stepStart));
  }
  const typ = median(m.turns.map((r) => r.total));
  return typ === null ? null : Math.max(0, typ - live.t);
};
var bucket = (t, hasPlanDone) => {
  const b = t < 1e4 ? 0 : t < 3e4 ? 1 : t < 9e4 ? 2 : t < 3e5 ? 3 : 4;
  return `${b}${hasPlanDone ? "p" : ""}`;
};
var learnedS = (m, source, b, fallback) => {
  const e = m.err[`${source}:${b}`];
  if (!e || e.n < 8) return fallback;
  return Math.sqrt(e.sse / e.n);
};
var estimate = (m, live) => {
  const knn = knnEstimate(m, live);
  const prior = priorEstimate(m, live);
  const plan = planEstimate(m, live);
  const pace = paceEstimate(m, live);
  const v1 = v1Estimate(m, live);
  const hasPlanDone = live.plan.some((p) => p.status === "completed");
  const b = bucket(live.t, hasPlanDone);
  const srcs = [
    ["prior", prior],
    ["knn", knn],
    ["plan", plan],
    ["pace", pace]
  ];
  let num = 0;
  let den = 0;
  let minS = Infinity;
  for (const [name, e] of srcs) {
    if (!e) continue;
    const s2 = learnedS(m, name, b, e.s);
    const w = 1 / (s2 * s2);
    num += w * ln(e.mid);
    den += w;
    minS = Math.min(minS, s2);
  }
  let tool;
  let floor = 0;
  if (live.running.length > 0) {
    const r = live.running[0];
    const rem = toolRemaining(m, live.proj, r.key, live.t - r.start);
    tool = { key: r.key, remaining: rem };
    if (rem !== null) floor = rem;
  }
  if (den === 0) return null;
  const mu = num / den;
  const s = Math.max(Math.sqrt(1 / den), minS * 0.85) * m.widen;
  const parts = { prior: prior.mid, knn: knn?.mid ?? null, plan: plan?.mid ?? null, pace: pace?.mid ?? null, v1 };
  let mid = unln(mu);
  if (mid < floor) mid = floor;
  const lo = Math.max(floor, unln(mu - Z80 * s));
  const hi = Math.max(mid, unln(mu + Z80 * s));
  const done = live.plan.filter((p) => p.status === "completed").length;
  const basis = live.plan.length > 0 ? `step ${Math.min(done + 1, live.plan.length)}/${live.plan.length}` : m.turns.length < 5 ? "rough guess, still learning" : knn && knn.support > 0.5 ? "similar past turns" : "all past turns";
  const confident = m.turns.length >= 10 && s < 0.9;
  return {
    mid,
    lo,
    hi,
    basis,
    confident,
    parts,
    tool
  };
};
var thinSamples = (xs, max = MAX_SAMPLES) => {
  if (xs.length <= max) return xs;
  const out = [];
  for (let i = 0; i < max; i++) out.push(xs[Math.round(i * (xs.length - 1) / (max - 1))]);
  return out;
};
var finishTurn = (m, live, samples, at) => {
  const total = live.t;
  const err = { ...m.err };
  let { n, hits } = m.cover;
  let widen = m.widen;
  for (const s of samples) {
    const actual = total - s.t;
    if (actual < 0) continue;
    const b = s.b;
    const add = (name, pred) => {
      if (pred === null) return;
      const d = ln(pred) - ln(actual);
      const key = `${name}:${b}`;
      const prev = err[key] ?? { n: 0, sse: 0 };
      const decay = prev.n >= 200 ? 199 / 200 : 1;
      err[key] = { n: Math.min(prev.n + 1, 200), sse: prev.sse * decay + d * d };
    };
    add("prior", s.prior ?? null);
    add("knn", s.knn);
    add("plan", s.plan);
    add("pace", s.pace);
    const hit = actual >= s.lo && actual <= s.hi;
    n++;
    if (hit) hits++;
    widen = Math.min(3, Math.max(0.5, widen * (hit ? 0.99 : 1.04)));
  }
  const rec = {
    at,
    words: live.words,
    len: live.len,
    proj: live.proj,
    model: live.model,
    effort: live.effort,
    cont: live.cont,
    total,
    steps: live.steps,
    samples: thinSamples(samples)
  };
  return { ...m, err, widen, cover: { n, hits }, turns: [...m.turns, rec].slice(-MAX_TURNS) };
};
var relErr = (pred, actual) => Math.exp(Math.abs(ln(pred) - ln(actual))) - 1;
var evaluate = (turns) => {
  const fr = [
    { label: "0\u201325%", lo: 0, hi: 0.25 },
    { label: "25\u201350%", lo: 0.25, hi: 0.5 },
    { label: "50\u201375%", lo: 0.5, hi: 0.75 },
    { label: "75\u2013100%", lo: 0.75, hi: 1.01 }
  ];
  const acc = {};
  const push = (k, v) => (acc[k] ??= []).push(v);
  let samples = 0;
  let inside = 0;
  for (const r of turns) {
    for (const s of r.samples) {
      const actual = r.total - s.t;
      if (actual < 0 || r.total <= 0) continue;
      samples++;
      const f = s.t / r.total;
      const b = fr.find((x) => f >= x.lo && f < x.hi).label;
      const e = relErr(s.mid, actual);
      push("shown", e);
      push(`shown:${b}`, e);
      push(s.hinted ? "hinted" : "unhinted", s.plan === null ? e : relErr(s.plan, actual));
      if (actual >= s.lo && actual <= s.hi) inside++;
      for (const k of ["prior", "knn", "plan", "pace", "v1"]) {
        const p = s[k];
        if (p === null || p === void 0) continue;
        push(k, relErr(p, actual));
        if (k === "v1") push(`v1:${b}`, relErr(p, actual));
      }
    }
  }
  const med = (k) => median(acc[k] ?? []);
  return {
    turns: turns.length,
    samples,
    byFrac: fr.map((x) => ({ label: x.label, n: (acc[`shown:${x.label}`] ?? []).length, shown: med(`shown:${x.label}`), v1: med(`v1:${x.label}`) })),
    overall: { shown: med("shown"), v1: med("v1"), prior: med("prior"), knn: med("knn"), plan: med("plan"), pace: med("pace") },
    coverage: samples ? inside / samples : null,
    hinted: { n: (acc.hinted ?? []).length, err: med("hinted") },
    unhinted: { n: (acc.unhinted ?? []).length, err: med("unhinted") }
  };
};
var fmt = (ms) => {
  const sec = Math.max(0, Math.round(ms / 1e3));
  if (sec < 60) return `${sec}s`;
  const m = Math.floor(sec / 60);
  if (m < 60) return sec < 600 ? `${m}m ${String(sec % 60).padStart(2, "0")}s` : `${m}m`;
  return `${Math.floor(m / 60)}h ${m % 60}m`;
};
var fmtRange = (lo, hi) => {
  const r = (ms) => ms >= 12e4 ? Math.round(ms / 6e4) * 6e4 : ms >= 2e4 ? Math.round(ms / 1e4) * 1e4 : Math.round(ms / 5e3) * 5e3;
  const f = (ms) => ms >= 12e4 ? `${Math.round(ms / 6e4)}m` : fmt(ms);
  const a = r(lo);
  const b = Math.max(r(hi), a);
  return a === b ? `~${f(a)}` : `${f(a)}\u2013${f(b)}`;
};
var pct = (x) => x === null ? "\u2014" : `${Math.round(x * 100)}%`;
var formatReport = (r, m, opts) => {
  if (r.samples === 0) return "turn-eta: no finished turns measured yet. Stats appear after a few turns.";
  const showHints = opts?.showHints ?? true;
  const lines = [
    `turn-eta accuracy over ${r.turns} turns (${r.samples} predictions)`,
    ``,
    `Typical error of the ETA shown (median, lower is better):`,
    `  overall           ${pct(r.overall.shown)}   (v1 method: ${pct(r.overall.v1)})`,
    ...r.byFrac.map((b) => `  at ${b.label.padEnd(8)} of turn ${pct(b.shown).padStart(5)}   (v1: ${pct(b.v1)})   n=${b.n}`),
    ``,
    `80% range held the real finish: ${pct(r.coverage)} of the time (target 80%)`,
    ``,
    `By source: built-in guess ${pct(r.overall.prior)} \xB7 similar turns ${pct(r.overall.knn)} \xB7 task list ${pct(r.overall.plan)} \xB7 pace ${pct(r.overall.pace)}`
  ];
  if (showHints) {
    lines.push(
      `Claude's step hints: ${m.hintsOn ? "on" : "off"} \xB7 task-list error with hints ${pct(r.hinted.err)} (n=${r.hinted.n}), without ${pct(r.unhinted.err)} (n=${r.unhinted.n})`
    );
  }
  return lines.join("\n");
};
var rnd = (x) => x === null ? null : Math.round(x);
var makeSample = (live, e, hinted) => ({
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
  b: bucket(live.t, live.plan.some((p) => p.status === "completed"))
});
var newLive = (f) => ({
  ...f,
  kind: f.kind ?? (f.cont ? "cont" : "other"),
  t: 0,
  steps: 0,
  plan: [],
  stepStart: 0,
  running: []
});
var normalizeStepsArg = (raw) => {
  let parsed = raw;
  if (typeof raw === "string") {
    try {
      parsed = JSON.parse(raw);
    } catch {
      return null;
    }
  }
  if (!Array.isArray(parsed)) return null;
  return parsed.map((item) => {
    const s = item ?? {};
    const status = s.status === "done" || s.status === "skipped" || s.status === "failed" ? "completed" : s.status === "in_progress" ? "in_progress" : "pending";
    return {
      content: typeof s.title === "string" ? s.title : "",
      status
    };
  });
};
var applyPlan = (live, args, salt) => {
  let plan = live.plan.map((p) => ({ ...p }));
  let stepStart = live.stepStart;
  const finish = (idx) => {
    const fresh = idx.filter((i) => plan[i] && plan[i].status !== "completed");
    if (fresh.length === 0) return;
    const each = (live.t - stepStart) / fresh.length;
    for (const i of fresh) plan[i] = { ...plan[i], status: "completed", doneMs: each };
    stepStart = live.t;
  };
  const rawItems = Array.isArray(args.items) ? args.items : normalizeStepsArg(args.steps);
  if (rawItems) {
    const items = rawItems;
    const sameList = items.length === plan.length;
    const newlyDone = [];
    const next = items.map((it, i) => {
      const w = words(typeof it.content === "string" ? it.content : "", salt, 20);
      const prev = sameList ? plan[i] : plan.find((p) => p.w.join() === w.join());
      const hint = typeof it.est_s === "number" && it.est_s > 0 ? it.est_s : prev?.hint ?? null;
      const wasDone = prev?.status === "completed";
      if (it.status === "completed") {
        if (wasDone) return { w, hint, status: "completed", doneMs: prev.doneMs };
        newlyDone.push(i);
        return { w, hint, status: "pending" };
      }
      return { w, hint, status: it.status === "in_progress" ? "in_progress" : "pending" };
    });
    plan = next;
    finish(newlyDone);
  }
  const cur = () => plan.findIndex((p) => p.status !== "completed");
  if (args.advance === true) {
    const i = cur();
    if (i >= 0) finish([i]);
  }
  if (Array.isArray(args.done)) finish(args.done.filter((x) => typeof x === "number").map((x) => x - 1));
  return { ...live, plan, stepStart };
};
var finishedSteps = (before, after) => {
  const out = [];
  after.plan.forEach((p, i) => {
    const was = before.plan[i];
    if (p.status === "completed" && p.doneMs !== void 0 && !(was && was.status === "completed" && was.w.join() === p.w.join())) out.push([p.w, p.hint, p.doneMs]);
  });
  return out;
};

// src/store.ts
import { randomBytes } from "node:crypto";
import { mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, join } from "node:path";
var STALE_ACTIVE_MS = 2 * 60 * 6e4;
var PRUNE_IDLE_MS = 24 * 60 * 6e4;
var getDataDir = () => {
  const dir = process.env.PLUGIN_DATA || join(homedir(), ".gemini", "antigravity", "turn-eta-data");
  mkdirSync(join(dir, "live"), { recursive: true });
  return dir;
};
var modelPath = () => join(getDataDir(), "model-v2.json");
var readJson = (filePath) => {
  try {
    return JSON.parse(readFileSync(filePath, "utf8"));
  } catch {
    return null;
  }
};
var writeJsonAtomic = (filePath, data) => {
  const tmp = `${filePath}.${process.pid}.${Date.now()}.${randomBytes(3).toString("hex")}.tmp`;
  writeFileSync(tmp, JSON.stringify(data), "utf8");
  renameSync(tmp, filePath);
};
var randomSalt = () => randomBytes(4).readUInt32LE(0);
var loadModel = () => {
  const stored = readJson(modelPath());
  if (stored && stored.version === 2) return stored;
  const fresh = { ...emptyModel(randomSalt()), inlineEta: true };
  writeJsonAtomic(modelPath(), fresh);
  return fresh;
};
var saveModel = (m) => {
  writeJsonAtomic(modelPath(), m);
};
var listLives = (nowWall = Date.now()) => {
  const liveDir = join(getDataDir(), "live");
  let files;
  try {
    files = readdirSync(liveDir);
  } catch {
    return [];
  }
  const out = [];
  for (const f of files) {
    if (!f.endsWith(".json")) continue;
    const full = join(liveDir, f);
    const rec = readJson(full);
    if (!rec || !rec.conversationId) continue;
    const age = nowWall - (rec.updatedAt ?? 0);
    if (rec.state !== "active" && age > PRUNE_IDLE_MS) {
      try {
        rmSync(full, { force: true });
      } catch {
      }
      continue;
    }
    if (rec.state === "active" && age > STALE_ACTIVE_MS) {
      const cleaned = { ...rec, state: "idle", turn: void 0, updatedAt: nowWall };
      try {
        writeJsonAtomic(full, cleaned);
      } catch {
      }
      out.push(cleaned);
      continue;
    }
    out.push(rec);
  }
  out.sort((a, b) => {
    const ar = a.state === "active" ? 0 : a.state === "last" ? 1 : 2;
    const br = b.state === "active" ? 0 : b.state === "last" ? 1 : 2;
    if (ar !== br) return ar - br;
    return (b.updatedAt ?? 0) - (a.updatedAt ?? 0);
  });
  return out;
};
var activeMs = (turn, wall) => {
  const pausing = turn.pauseIds.length > 0 ? Math.max(0, wall - turn.pauseStart) : 0;
  return Math.max(0, wall - turn.wallStart - turn.pausedMs - pausing);
};
var formatToolLabel = (model, proj, key) => {
  const typ = toolTypical(model, proj, key);
  const name = key.replace(/^(Bash|run_command):/, "");
  return typ ? `${name} running, usually ${fmt(typ.mid)}` : `${name} running`;
};
var computeView = (model, rec, nowWall = Date.now()) => {
  if (rec.state === "active" && rec.turn) {
    const t = rec.turn;
    const elapsedMs = activeMs(t, nowWall);
    const live = {
      ...t.live,
      t: elapsedMs,
      running: t.running.map((r2) => ({ key: r2.key, start: r2.start }))
    };
    const paused = t.pauseIds.length > 0;
    const e = estimate(model, live);
    const r = t.running[0];
    const tool = r ? formatToolLabel(model, rec.proj, r.key) : null;
    return {
      kind: "live",
      range: e ? fmtRange(e.lo, e.hi) : null,
      basis: e ? e.basis : "learning your turn times",
      elapsed: fmt(elapsedMs),
      elapsedMs,
      paused,
      tool,
      confident: e?.confident ?? false,
      over: e !== null && e.hi < 1e3,
      loMs: e ? Math.round(e.lo) : null,
      hiMs: e ? Math.round(e.hi) : null
    };
  }
  if (rec.state === "last" && rec.last) {
    return {
      kind: "last",
      took: rec.last.took,
      tookMs: rec.last.tookMs,
      predicted: rec.last.predicted,
      inside: rec.last.inside,
      finishedAt: rec.last.finishedAt
    };
  }
  return { kind: "idle" };
};
var toConversationSnapshot = (model, rec, nowWall = Date.now()) => {
  const view = computeView(model, rec, nowWall);
  const project = rec.cwd ? basename(rec.cwd) : "Workspace";
  const planSteps = rec.state === "active" && rec.turn ? rec.turn.live.plan.map((p, i) => ({
    title: rec.turn?.stepTitles?.[i] ?? `Step ${i + 1}`,
    status: p.status,
    doneMs: p.doneMs ?? null
  })) : [];
  const runningTools = rec.state === "active" && rec.turn ? rec.turn.running.map((r) => {
    const elapsed = activeMs(rec.turn, nowWall);
    const typ = toolTypical(model, rec.proj, r.key);
    return {
      key: r.key,
      name: r.key.replace(/^(Bash|run_command):/, ""),
      ranMs: Math.max(0, elapsed - r.start),
      typicalMs: typ ? Math.round(typ.mid) : null
    };
  }) : [];
  return {
    conversationId: rec.conversationId,
    project,
    model: rec.modelName || rec.turn?.live.model || "",
    updatedAt: rec.updatedAt,
    state: rec.state,
    view,
    planSteps,
    runningTools
  };
};

// src/transcripts.ts
import { existsSync, readdirSync as readdirSync2, readFileSync as readFileSync2, statSync } from "node:fs";
import { homedir as homedir2 } from "node:os";
import { dirname, join as join2 } from "node:path";

// ../hooks/transcripts.ts
var IDLE_GAP = 10 * 6e4;
var MAX_TURN = 3 * 60 * 6e4;
var sampleTimes = (total) => {
  const n = Math.floor(total / 5e3);
  if (n <= 24) return Array.from({ length: n + 1 }, (_, i) => i * 5e3).filter((t) => t < total);
  return Array.from({ length: 24 }, (_, i) => Math.round(i * (total - 1) / 23));
};
var replay = (m0, traces) => {
  let m = m0;
  for (const tr of [...traces].sort((a, b) => a.at - b.at)) {
    let live = newLive({ kind: tr.kind, words: tr.words, len: tr.len, proj: tr.proj, model: tr.model, effort: "", cont: tr.cont });
    const samples = [];
    let ei = 0;
    let lastStep = null;
    const advanceTo = (t) => {
      while (ei < tr.events.length && tr.events[ei].t <= t) {
        const ev = tr.events[ei++];
        live = { ...live, t: ev.t };
        if (ev.k === "step") {
          if (lastStep !== null) m = learnSpeed(m, `${tr.model}|`, ev.t - lastStep);
          lastStep = ev.t;
          live = { ...live, steps: live.steps + 1 };
        } else if (ev.k === "plan") {
          const before = live;
          live = applyPlan(live, ev.args, m.salt);
          for (const [w, h, ms] of finishedSteps(before, live)) m = learnStep(m, w, h, ms);
        } else if (ev.learn) {
          m = learnTool(m, tr.proj, ev.key, ev.t - ev.start);
        }
      }
    };
    for (const ts of sampleTimes(tr.total)) {
      advanceTo(ts);
      const running = tr.events.filter((ev) => ev.k === "tool" && ev.start <= ts && ev.t > ts).map((ev) => ({ key: ev.key, start: ev.start }));
      live = { ...live, t: ts, running };
      const est = estimate(m, live);
      if (est) samples.push(makeSample(live, est, false));
    }
    advanceTo(Infinity);
    m = finishTurn(m, { ...live, t: tr.total, running: [] }, samples, tr.at);
  }
  return m;
};

// src/transcripts.ts
var AGY_HUMAN_TOOLS = /* @__PURE__ */ new Set(["ask_question", "AskUserQuestion"]);
var AGY_FAST_TOOLS = /* @__PURE__ */ new Set([
  "read_file",
  "view_file",
  "edit_file",
  "write_file",
  "write_to_file",
  "replace_file_content",
  "multi_replace_file_content",
  "list_dir",
  "grep_search",
  "update_steps",
  "update_focus"
]);
var AGY_META_TOOLS = /* @__PURE__ */ new Set(["update_steps", "update_focus"]);
var NON_TOOL_TYPES = /* @__PURE__ */ new Set([
  "PLANNER_RESPONSE",
  "USER_INPUT",
  "SYSTEM_MESSAGE",
  "CHECKPOINT",
  "EPHEMERAL_MESSAGE",
  "ERROR_MESSAGE",
  "CONVERSATION_HISTORY"
]);
var IDLE_GAP2 = 10 * 6e4;
var MAX_TURN2 = 3 * 60 * 6e4;
var MAX_CMD_LEARN_MS = 30 * 6e4;
var LEARN_MAX_FILES = 200;
var LEARN_MAX_BYTES = 400 * 1024 * 1024;
var parseModelAndEffort = (raw) => {
  const s = (raw ?? "").trim();
  if (!s) return { model: "", effort: "" };
  const m = s.match(/^(.*?)-((?:xhigh|high|medium|low))$/i);
  if (m && m[1]) return { model: m[1], effort: m[2].toLowerCase() };
  return { model: s, effort: "" };
};
var extractUserRequest = (content) => {
  const wrapped = content.match(/<USER_REQUEST>([\s\S]*?)<\/USER_REQUEST>/);
  if (wrapped) return wrapped[1].trim();
  return content.replace(/<ADDITIONAL_METADATA>[\s\S]*?<\/ADDITIONAL_METADATA>/g, "").trim();
};
var parseTranscriptArgs = (rawArgs) => {
  if (!rawArgs || typeof rawArgs !== "object" || Array.isArray(rawArgs)) return {};
  const out = {};
  for (const [k, v] of Object.entries(rawArgs)) {
    if (typeof v === "string") {
      try {
        out[k] = JSON.parse(v);
      } catch {
        out[k] = v;
      }
    } else {
      out[k] = v;
    }
  }
  return out;
};
var parseStepTimes = (content, fallbackMs) => {
  if (typeof content !== "string") return { startMs: fallbackMs, endMs: null };
  const head = content.slice(0, 300);
  const createdMatch = head.match(/Created At:\s*([^\n\r]+)/);
  const completedMatch = head.match(/Completed At:\s*([^\n\r]+)/);
  const parsedStart = createdMatch ? Date.parse(createdMatch[1].trim()) : NaN;
  const parsedEnd = completedMatch ? Date.parse(completedMatch[1].trim()) : NaN;
  return {
    startMs: Number.isFinite(parsedStart) ? parsedStart : fallbackMs,
    endMs: Number.isFinite(parsedEnd) ? parsedEnd : null
  };
};
var inferProjectHint = (entries) => {
  const counts = /* @__PURE__ */ new Map();
  for (const e of entries) {
    if (!Array.isArray(e.tool_calls)) continue;
    for (const tc of e.tool_calls) {
      const args = parseTranscriptArgs(tc.args);
      const p = typeof args.Path === "string" ? args.Path : typeof args.AbsolutePath === "string" ? args.AbsolutePath : typeof args.TargetFile === "string" ? args.TargetFile : null;
      if (!p || !p.startsWith("/")) continue;
      if (p.includes("/.gemini/")) continue;
      const parts = p.split("/").filter(Boolean);
      if (parts.length >= 3) {
        const root = "/" + parts.slice(0, Math.min(4, parts.length - 1)).join("/");
        counts.set(root, (counts.get(root) ?? 0) + 1);
      }
    }
  }
  let best = "";
  let bestN = 0;
  for (const [k, n] of counts) {
    if (n > bestN) {
      best = k;
      bestN = n;
    }
  }
  return best;
};
var entryMs = (e) => {
  if (typeof e.created_at !== "string") return NaN;
  return Date.parse(e.created_at);
};
var parseAntigravityTranscript = (text, salt, projHint = "") => {
  const entries = [];
  for (const line of text.split("\n")) {
    if (line.length < 10) continue;
    let e;
    try {
      e = JSON.parse(line);
    } catch {
      continue;
    }
    const ms = entryMs(e);
    if (!Number.isFinite(ms)) continue;
    entries.push({ ...e, ms });
  }
  entries.sort((a, b) => {
    if (typeof a.step_index === "number" && typeof b.step_index === "number" && a.step_index !== b.step_index) {
      return a.step_index - b.step_index;
    }
    return a.ms - b.ms;
  });
  const inferredProj = projHint || inferProjectHint(entries);
  const proj = hashStr(inferredProj, 0);
  const traces = [];
  let i = 0;
  while (i < entries.length) {
    const startEntry = entries[i];
    if (startEntry.type !== "USER_INPUT" || startEntry.source !== "USER_EXPLICIT") {
      i++;
      continue;
    }
    const rawContent = typeof startEntry.content === "string" ? startEntry.content : "";
    const prompt = extractUserRequest(rawContent);
    let j = i + 1;
    while (j < entries.length) {
      const n = entries[j];
      if (n.type === "USER_INPUT" && n.source === "USER_EXPLICIT") break;
      j++;
    }
    const turn = entries.slice(i, j);
    i = j;
    const plannerEntries = turn.filter((x) => x.type === "PLANNER_RESPONSE");
    if (plannerEntries.length === 0) continue;
    const start = startEntry.ms;
    const waits = [];
    const toolEnds = [];
    const stepMs = [];
    const plans = [];
    const pendingCalls = [];
    let model = "";
    let prev = start;
    let lastEnd = plannerEntries[plannerEntries.length - 1].ms;
    for (let k = 0; k < turn.length; k++) {
      const x = turn[k];
      if (pendingCalls.length === 0 && x.ms - prev > IDLE_GAP2) {
        waits.push([prev, x.ms]);
      }
      prev = x.ms;
      if (x.type === "PLANNER_RESPONSE") {
        stepMs.push(x.ms);
        if (x.ms > lastEnd) lastEnd = x.ms;
        if (typeof x.model === "string" && x.model) {
          model = parseModelAndEffort(x.model).model;
        }
        if (Array.isArray(x.tool_calls)) {
          for (const tc2 of x.tool_calls) {
            const name = typeof tc2.name === "string" ? tc2.name : "";
            if (!name) continue;
            const args = parseTranscriptArgs(tc2.args);
            pendingCalls.push({ name, args, callMs: x.ms });
            if (name === "update_steps") {
              plans.push({ ms: x.ms, args });
            }
          }
        }
        continue;
      }
      if (x.type && NON_TOOL_TYPES.has(x.type)) {
        continue;
      }
      const tc = pendingCalls.shift();
      if (!tc) continue;
      const times = parseStepTimes(x.content, x.ms);
      const nextStep = turn[k + 1];
      const endMs = times.endMs ?? (nextStep && nextStep.ms >= times.startMs ? nextStep.ms : times.startMs);
      if (endMs > lastEnd) lastEnd = endMs;
      if (endMs > prev) prev = endMs;
      const gap = endMs - times.startMs;
      if (AGY_HUMAN_TOOLS.has(tc.name) && gap > 0) {
        waits.push([times.startMs, endMs]);
      } else if (AGY_FAST_TOOLS.has(tc.name) && gap > 5e3) {
        waits.push([times.startMs + 5e3, endMs]);
      } else if (!AGY_META_TOOLS.has(tc.name) && gap >= 0) {
        toolEnds.push({ name: tc.name, input: tc.args, s: times.startMs, e: endMs });
      }
    }
    const merged = waits.sort((a, b) => a[0] - b[0]).reduce((acc, w) => {
      const last = acc[acc.length - 1];
      if (last && w[0] <= last[1]) last[1] = Math.max(last[1], w[1]);
      else acc.push([w[0], w[1]]);
      return acc;
    }, []);
    const active = (ms) => {
      let off = ms - start;
      for (const [a, b] of merged) {
        if (a >= ms) break;
        off -= Math.min(b, ms) - a;
      }
      return Math.max(0, off);
    };
    const total = active(lastEnd);
    if (total <= 0 || total > MAX_TURN2) continue;
    const events = [];
    for (const s of stepMs) events.push({ t: active(s), k: "step" });
    for (const p of plans) events.push({ t: active(p.ms), k: "plan", args: p.args });
    for (const t of toolEnds) {
      const dur = t.e - t.s;
      const learn = t.name === "run_command" ? dur <= MAX_CMD_LEARN_MS : true;
      events.push({
        t: active(t.e),
        k: "tool",
        key: toolKey(t.name, t.input),
        start: active(t.s),
        learn
      });
    }
    events.sort((a, b) => a.t - b.t);
    traces.push({
      at: start,
      kind: classify(prompt),
      words: words(prompt, salt, 40),
      len: prompt.length,
      proj,
      model,
      cont: prompt.trim() === "",
      total,
      steps: stepMs.length,
      events
    });
  }
  return traces;
};
var collectBrainRoot = (brainRoot, excludePath, seen, out) => {
  if (!existsSync(brainRoot)) return;
  let dirs;
  try {
    dirs = readdirSync2(brainRoot);
  } catch {
    return;
  }
  for (const d of dirs) {
    const p = join2(brainRoot, d, ".system_generated", "logs", "transcript.jsonl");
    if (p === excludePath || seen.has(p)) continue;
    try {
      const st = statSync(p);
      if (!st.isFile() || st.size === 0) continue;
      seen.add(p);
      out.push({ path: p, size: st.size, mtimeMs: st.mtimeMs });
    } catch {
      continue;
    }
  }
};
var discoverAntigravityTranscripts = (excludePath, opts) => {
  const maxFiles = opts?.maxFiles ?? LEARN_MAX_FILES;
  const maxBytes = opts?.maxBytes ?? LEARN_MAX_BYTES;
  const home = homedir2();
  const roots = opts?.roots ?? [
    join2(home, ".gemini", "antigravity", "brain"),
    join2(home, ".gemini", "antigravity-cli", "brain"),
    join2(home, ".gemini", "antigravity-ide", "brain")
  ];
  const extraRoots = [...roots];
  if (excludePath) {
    const candidate = dirname(dirname(dirname(dirname(excludePath))));
    if (candidate.endsWith("brain") && !extraRoots.includes(candidate)) {
      extraRoots.push(candidate);
    }
  }
  const seen = /* @__PURE__ */ new Set();
  const all = [];
  for (const r of extraRoots) collectBrainRoot(r, excludePath, seen, all);
  all.sort((a, b) => b.mtimeMs - a.mtimeMs);
  const files = [];
  let bytes = 0;
  for (const f of all) {
    if (files.length >= maxFiles || bytes + f.size > maxBytes) continue;
    files.push(f);
    bytes += f.size;
  }
  return files;
};
var learnFromAntigravityHistory = (model, excludePath, opts) => {
  const files = discoverAntigravityTranscripts(excludePath, opts);
  let bytesRead = 0;
  let traces = [];
  for (const f of files) {
    try {
      const text = readFileSync2(f.path, "utf8");
      bytesRead += f.size;
      traces = traces.concat(parseAntigravityTranscript(text, model.salt));
    } catch {
      continue;
    }
  }
  const since = model.importedUntil ?? 0;
  const firstLive = model.turns.find((r) => r.at > since)?.at ?? Infinity;
  const fresh = traces.filter((t) => t.at > since && t.at < firstLive).sort((a, b) => a.at - b.at);
  if (fresh.length === 0) {
    return {
      model,
      learnedTurns: 0,
      filesRead: files.length,
      bytesRead,
      backtestError: null,
      coverage: null
    };
  }
  const replayed = replay(model, fresh);
  const until = fresh.reduce((a, t) => Math.max(a, t.at), since);
  const nextModel = {
    ...replayed,
    turns: [...replayed.turns].sort((a, b) => a.at - b.at).slice(-MAX_TURNS),
    importedUntil: until
  };
  const rep = evaluate(nextModel.turns.filter((r) => r.at <= until));
  return {
    model: nextModel,
    learnedTurns: fresh.length,
    filesRead: files.length,
    bytesRead,
    backtestError: rep.overall.shown,
    coverage: rep.coverage
  };
};

// src/mcp.ts
var APP_URI = "ui://turn-eta/panel.html";
var APP_MIME = "text/html;profile=mcp-app";
var SERVER_VERSION = "0.5.0";
var HERE = dirname2(fileURLToPath(import.meta.url));
var buildState = (m, notice) => {
  const now = Date.now();
  const lives = listLives(now);
  const conversations = lives.map((rec) => toConversationSnapshot(m, rec, now));
  const report = evaluate(m.turns);
  const reportText = formatReport(report, m, { showHints: false });
  return {
    now,
    conversations,
    report,
    reportText,
    summary: {
      totalTurns: m.turns.length,
      widen: m.widen,
      inlineEta: m.inlineEta !== false,
      importedUntil: m.importedUntil ?? null
    },
    ...notice ? { notice } : {}
  };
};
var formatLiveSummary = (state) => {
  const active = state.conversations.find((c) => c.state === "active");
  if (active && active.view.kind === "live") {
    const v = active.view;
    if (v.paused) return `ETA paused: waiting for you \xB7 ${v.elapsed} active`;
    const head = v.range ? `ETA ${v.range} (${v.basis})` : v.basis;
    const tool = v.tool ? ` \xB7 ${v.tool}` : "";
    return `${head}${tool} \xB7 ${v.elapsed} active`;
  }
  const recent = state.conversations.find((c) => c.state === "last");
  if (recent && recent.view.kind === "last") {
    const v = recent.view;
    const was = v.predicted ? ` \xB7 first estimate ${v.predicted}${v.inside === null ? "" : v.inside ? " \u2713" : " \u2717"}` : "";
    return `Last turn took ${v.took} of active time${was}`;
  }
  return "";
};
var runAction = (action) => {
  let m = loadModel();
  if (action === "inline_on" || action === "inline_off") {
    const on = action === "inline_on";
    m = { ...m, inlineEta: on };
    saveModel(m);
    const msg = on ? "turn-eta: inline turn-start ETA banners turned on (0 tokens)." : "turn-eta: inline turn-start ETA banners turned off. The Turn ETA side panel still updates live.";
    return { model: m, notice: msg, textOverride: msg };
  }
  if (action === "reset") {
    const fresh = {
      ...emptyModel(Math.floor(Math.random() * 4294967295) >>> 0),
      inlineEta: m.inlineEta !== false
    };
    saveModel(fresh);
    const msg = "turn-eta: all learned data deleted.";
    return { model: fresh, notice: msg, textOverride: msg };
  }
  if (action === "learn") {
    const lives = listLives();
    const currentTranscript = lives.find((l) => l.state === "active")?.transcriptPath;
    const res = learnFromAntigravityHistory(m, currentTranscript);
    saveModel(res.model);
    if (res.learnedTurns === 0) {
      const msg2 = res.filesRead === 0 ? "turn-eta: no past Antigravity transcripts found." : `turn-eta: scanned ${res.filesRead} transcript${res.filesRead === 1 ? "" : "s"} \u2014 no new past turns to learn.`;
      return { model: res.model, notice: msg2, textOverride: msg2 };
    }
    const errText = res.backtestError === null ? "\u2014" : `${Math.round(res.backtestError * 100)}%`;
    const covText = res.coverage === null ? "\u2014" : `${Math.round(res.coverage * 100)}%`;
    const mb = Math.max(0.1, res.bytesRead / 1048576).toFixed(1);
    const msg = `Learned ${res.learnedTurns} past turns from ${res.filesRead} transcripts (${mb} MB). Back-tested typical error: ${errText}, 80% range held: ${covText}.`;
    return { model: res.model, notice: `turn-eta: ${msg}` };
  }
  return { model: m };
};
var loadHtml = () => {
  const htmlPath = process.env.TURN_ETA_APP_HTML || join3(HERE, "app.html");
  return readFileSync3(htmlPath, "utf8");
};
var TOOLS = [
  {
    name: "open_eta_panel",
    title: "Turn ETA",
    description: "Open the live Turn ETA panel and run turn-eta commands (status, accuracy stats, learn from past transcripts, toggle inline turn-start ETA, or reset learned data).",
    inputSchema: {
      type: "object",
      properties: {
        action: {
          type: "string",
          enum: ["status", "stats", "learn", "reset", "inline_on", "inline_off"],
          description: "Optional action to run."
        }
      }
    },
    _meta: {
      ui: { resourceUri: APP_URI },
      "com.google.antigravity/ui": {
        entrypoints: [
          { type: "aux_pane", title: "Turn ETA" },
          { type: "global", title: "Turn ETA" }
        ]
      }
    }
  },
  {
    name: "app_get_state",
    description: "Fetch live ETA countdowns and accuracy stats for the Turn ETA UI panel.",
    inputSchema: {
      type: "object",
      properties: {}
    },
    _meta: {
      ui: { visibility: ["app"] }
    }
  },
  {
    name: "app_action",
    description: "Run a Turn ETA panel action (learn, reset, toggle inline ETA) without model tokens.",
    inputSchema: {
      type: "object",
      properties: {
        action: {
          type: "string",
          enum: ["learn", "reset", "inline_on", "inline_off"]
        }
      },
      required: ["action"]
    },
    _meta: {
      ui: { visibility: ["app"] }
    }
  }
];
var send = (obj) => {
  process.stdout.write(JSON.stringify(obj) + "\n");
};
var reply = (id, result) => {
  if (id === void 0) return;
  send({ jsonrpc: "2.0", id, result });
};
var replyError = (id, code, message) => {
  if (id === void 0) return;
  send({ jsonrpc: "2.0", id, error: { code, message } });
};
var handleRequest = (req) => {
  const { id, method, params } = req;
  if (!method) {
    replyError(id, -32600, "Invalid Request");
    return;
  }
  if (method.startsWith("notifications/")) return;
  if (method === "initialize") {
    const requestedVersion = typeof params?.protocolVersion === "string" ? params.protocolVersion : "2025-03-26";
    reply(id, {
      protocolVersion: requestedVersion,
      capabilities: {
        tools: {},
        resources: {}
      },
      serverInfo: {
        name: "turn-eta",
        version: SERVER_VERSION
      }
    });
    return;
  }
  if (method === "ping") {
    reply(id, {});
    return;
  }
  if (method === "resources/list") {
    reply(id, {
      resources: [
        {
          uri: APP_URI,
          name: "Turn ETA",
          description: "Live countdown and accuracy dashboard for turn-eta",
          mimeType: APP_MIME,
          _meta: { ui: { prefersBorder: false } }
        }
      ]
    });
    return;
  }
  if (method === "resources/read") {
    const uri = typeof params?.uri === "string" ? params.uri : "";
    if (uri !== APP_URI) {
      replyError(id, -32002, `Resource not found: ${uri}`);
      return;
    }
    try {
      const html = loadHtml();
      reply(id, {
        contents: [
          {
            uri: APP_URI,
            mimeType: APP_MIME,
            text: html,
            _meta: { ui: { prefersBorder: false } }
          }
        ]
      });
    } catch (err) {
      replyError(id, -32603, `Failed to load Turn ETA UI: ${String(err)}`);
    }
    return;
  }
  if (method === "tools/list") {
    reply(id, { tools: TOOLS });
    return;
  }
  if (method === "tools/call") {
    const name = typeof params?.name === "string" ? params.name : "";
    const args = params?.arguments && typeof params.arguments === "object" ? params.arguments : {};
    try {
      if (name === "app_get_state") {
        const state = buildState(loadModel());
        const live = formatLiveSummary(state);
        reply(id, {
          content: [{ type: "text", text: live || state.reportText }],
          structuredContent: state
        });
        return;
      }
      if (name === "app_action" || name === "open_eta_panel") {
        const action = typeof args.action === "string" ? args.action : "";
        const outcome = action && action !== "status" && action !== "stats" ? runAction(action) : { model: loadModel(), notice: void 0, textOverride: void 0 };
        const state = buildState(outcome.model, outcome.notice);
        const parts = [];
        if (outcome.textOverride) {
          parts.push(outcome.textOverride);
        } else {
          if (outcome.notice) parts.push(outcome.notice);
          const live = formatLiveSummary(state);
          if (live && action !== "stats") parts.push(live);
          parts.push(state.reportText);
        }
        reply(id, {
          content: [{ type: "text", text: parts.filter(Boolean).join("\n\n") }],
          structuredContent: state
        });
        return;
      }
      replyError(id, -32601, `Unknown tool: ${name}`);
    } catch (err) {
      reply(id, {
        isError: true,
        content: [{ type: "text", text: `turn-eta error: ${String(err)}` }]
      });
    }
    return;
  }
  replyError(id, -32601, `Method not found: ${method}`);
};
var buffer = "";
process.stdin.setEncoding("utf8");
var drain = () => {
  while (buffer.length > 0) {
    if (buffer.startsWith("Content-Length:")) {
      const headerEnd = buffer.indexOf("\r\n\r\n");
      if (headerEnd === -1) return;
      const header = buffer.slice(0, headerEnd);
      const lenMatch = header.match(/Content-Length:\s*(\d+)/i);
      if (!lenMatch) {
        buffer = buffer.slice(headerEnd + 4);
        continue;
      }
      const len = Number(lenMatch[1]);
      const start = headerEnd + 4;
      if (Buffer.byteLength(buffer.slice(start), "utf8") < len) return;
      const bytes = Buffer.from(buffer.slice(start), "utf8");
      const body = bytes.subarray(0, len).toString("utf8");
      buffer = bytes.subarray(len).toString("utf8");
      if (!body.trim()) continue;
      try {
        handleRequest(JSON.parse(body));
      } catch {
        replyError(null, -32700, "Parse error");
      }
      continue;
    }
    const nl = buffer.indexOf("\n");
    if (nl === -1) return;
    const line = buffer.slice(0, nl).trim();
    buffer = buffer.slice(nl + 1);
    if (!line) continue;
    try {
      handleRequest(JSON.parse(line));
    } catch {
      replyError(null, -32700, "Parse error");
    }
  }
};
process.stdin.on("data", (chunk) => {
  buffer += chunk;
  drain();
});
process.stdin.on("end", () => {
  if (buffer.trim()) {
    try {
      handleRequest(JSON.parse(buffer.trim()));
    } catch {
    }
  }
});
