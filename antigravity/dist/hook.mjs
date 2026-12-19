// src/hook.ts
import { readFileSync as readFileSync2 } from "node:fs";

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
var normalizeStepsArg = (raw2) => {
  let parsed = raw2;
  if (typeof raw2 === "string") {
    try {
      parsed = JSON.parse(raw2);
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
var sanitizeId = (id) => id.replace(/[^a-zA-Z0-9._-]/g, "_").slice(0, 128) || "default";
var livePath = (convId) => join(getDataDir(), "live", `${sanitizeId(convId)}.json`);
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
var loadLive = (convId) => {
  return readJson(livePath(convId));
};
var saveLive = (rec) => {
  writeJsonAtomic(livePath(rec.conversationId), rec);
};
var activeMs = (turn, wall) => {
  const pausing = turn.pauseIds.length > 0 ? Math.max(0, wall - turn.pauseStart) : 0;
  return Math.max(0, wall - turn.wallStart - turn.pausedMs - pausing);
};

// ../hooks/transcripts.ts
var IDLE_GAP = 10 * 6e4;
var MAX_TURN = 3 * 60 * 6e4;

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
var IDLE_GAP2 = 10 * 6e4;
var MAX_TURN2 = 3 * 60 * 6e4;
var MAX_CMD_LEARN_MS = 30 * 6e4;
var LEARN_MAX_BYTES = 400 * 1024 * 1024;
var parseModelAndEffort = (raw2) => {
  const s = (raw2 ?? "").trim();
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

// src/hook.ts
var SAMPLE_EVERY_MS = 5e3;
var MAX_BACKFILL_STEPS = 720;
var writeOut = (obj) => {
  process.stdout.write(JSON.stringify(obj) + "\n");
};
var pauseTurn = (t, id, wall) => {
  if (t.pauseIds.includes(id)) return;
  if (t.pauseIds.length === 0) t.pauseStart = wall;
  t.pauseIds.push(id);
};
var resumeTurn = (t, id, wall) => {
  const idx = t.pauseIds.indexOf(id);
  if (idx === -1) return;
  t.pauseIds.splice(idx, 1);
  if (t.pauseIds.length === 0) t.pausedMs += Math.max(0, wall - t.pauseStart);
};
var backfillSamples = (m, t, nowActive) => {
  if (t.pauseIds.length > 0) return;
  let count = 0;
  while (t.lastSampleT + SAMPLE_EVERY_MS <= nowActive && count < MAX_BACKFILL_STEPS) {
    const sampleT = Math.max(0, t.lastSampleT + SAMPLE_EVERY_MS);
    const snapLive = {
      ...t.live,
      t: sampleT,
      running: t.running.map((r) => ({ key: r.key, start: r.start }))
    };
    const e = estimate(m, snapLive);
    if (e) t.samples.push(makeSample(snapLive, e, false));
    t.lastSampleT = sampleT;
    count++;
  }
};
var extractStepTitles = (args) => {
  let raw2 = args.steps ?? args.items;
  if (typeof raw2 === "string") {
    try {
      raw2 = JSON.parse(raw2);
    } catch {
      return void 0;
    }
  }
  if (!Array.isArray(raw2)) return void 0;
  return raw2.map((it, i) => {
    const obj = it ?? {};
    const text = typeof obj.title === "string" ? obj.title : typeof obj.content === "string" ? obj.content : "";
    return text.trim().slice(0, 120) || `Step ${i + 1}`;
  });
};
var resolveCwd = (p) => p.cwd || p.workspacePaths?.[0] || "";
var handle = (payload) => {
  const event = payload.hookEventName ?? "";
  const convId = payload.conversationId || "default";
  const now = Date.now();
  let m = loadModel();
  if (event === "SessionStart") {
    const existing = loadLive(convId);
    const cwd = resolveCwd(payload) || existing?.cwd || "";
    const rec = {
      conversationId: convId,
      cwd,
      proj: hashStr(cwd, 0),
      transcriptPath: payload.transcriptPath || existing?.transcriptPath,
      modelName: payload.modelName || existing?.modelName || "",
      updatedAt: now,
      state: existing?.state === "last" ? "last" : "idle",
      last: existing?.last
    };
    saveLive(rec);
    return {};
  }
  if (event === "PreInvocation") {
    const existing = loadLive(convId);
    const cwd = resolveCwd(payload) || existing?.cwd || "";
    const proj = hashStr(cwd, 0);
    const { model, effort } = parseModelAndEffort(payload.modelName || existing?.modelName || "");
    const isTurnStart = payload.invocationNum === 0 || !existing || existing.state !== "active" || !existing.turn;
    if (isTurnStart) {
      const prompt = extractUserRequest(payload.lastUserInput ?? "");
      const turn2 = {
        live: {
          ...newLive({
            kind: classify(prompt),
            words: words(prompt, m.salt, 40),
            len: prompt.length,
            proj,
            model,
            effort,
            cont: prompt === ""
          }),
          steps: 1
        },
        wallStart: now,
        pausedMs: 0,
        pauseIds: [],
        pauseStart: 0,
        samples: [],
        lastSampleT: -SAMPLE_EVERY_MS,
        lastStepT: 0,
        running: []
      };
      backfillSamples(m, turn2, 0);
      const rec = {
        conversationId: convId,
        cwd,
        proj,
        transcriptPath: payload.transcriptPath || existing?.transcriptPath,
        modelName: payload.modelName || existing?.modelName || "",
        updatedAt: now,
        state: "active",
        turn: turn2,
        last: existing?.last
      };
      saveLive(rec);
      if (m.inlineEta !== false) {
        const e = estimate(m, { ...turn2.live, t: 0, running: [] });
        if (e) {
          const extra = !e.confident && !e.basis.includes("still learning") ? " \xB7 still learning" : "";
          const md = `\u23F1 **ETA ${fmtRange(e.lo, e.hi)}** \xB7 ${e.basis}${extra}`;
          return {
            injectSteps: [
              {
                systemMessage: {
                  systemMessage: "",
                  metadata: {
                    user_markdown: md
                  }
                }
              }
            ]
          };
        }
      }
      return {};
    }
    const turn = existing.turn;
    const nowActive = activeMs(turn, now);
    backfillSamples(m, turn, nowActive);
    if (model) {
      turn.live = { ...turn.live, model, effort };
    }
    if (turn.lastStepT !== null && nowActive > turn.lastStepT) {
      m = learnSpeed(m, `${turn.live.model}|${turn.live.effort}`, nowActive - turn.lastStepT);
      saveModel(m);
    }
    turn.lastStepT = nowActive;
    turn.live = { ...turn.live, t: nowActive, steps: turn.live.steps + 1 };
    saveLive({
      ...existing,
      cwd,
      proj,
      transcriptPath: payload.transcriptPath || existing.transcriptPath,
      modelName: payload.modelName || existing.modelName,
      updatedAt: now,
      turn
    });
    return {};
  }
  if (event === "PreToolUse") {
    const existing = loadLive(convId);
    if (!existing || existing.state !== "active" || !existing.turn) return {};
    const turn = existing.turn;
    const name = payload.toolCall?.name ?? "";
    const args = payload.toolCall?.args ?? {};
    const id = payload.toolCall?.id || `${name}:${payload.stepIdx ?? now}`;
    const nowActive = activeMs(turn, now);
    backfillSamples(m, turn, nowActive);
    if (AGY_HUMAN_TOOLS.has(name)) {
      pauseTurn(turn, id, now);
    } else if (name === "update_steps") {
      const before = { ...turn.live, t: nowActive };
      turn.live = applyPlan(before, args, m.salt);
      const titles = extractStepTitles(args);
      if (titles) turn.stepTitles = titles;
      let learned = false;
      for (const [w, hint, ms] of finishedSteps(before, turn.live)) {
        m = learnStep(m, w, hint, ms);
        learned = true;
      }
      if (learned) saveModel(m);
    } else if (name && !AGY_META_TOOLS.has(name)) {
      turn.running.push({
        id,
        key: toolKey(name, args),
        name,
        start: nowActive,
        wallStart: now
      });
    }
    turn.live = {
      ...turn.live,
      t: activeMs(turn, now),
      running: turn.running.map((r) => ({ key: r.key, start: r.start }))
    };
    saveLive({ ...existing, updatedAt: now, turn });
    return {};
  }
  if (event === "PostToolUse") {
    const existing = loadLive(convId);
    if (!existing || existing.state !== "active" || !existing.turn) return {};
    const turn = existing.turn;
    const name = payload.toolCall?.name ?? "";
    const id = payload.toolCall?.id || `${name}:${payload.stepIdx ?? now}`;
    if (AGY_HUMAN_TOOLS.has(name)) {
      resumeTurn(turn, id, now);
    } else {
      let idx = turn.running.findIndex((r) => r.id === id);
      if (idx === -1 && name) idx = turn.running.findIndex((r) => r.name === name);
      if (idx !== -1) {
        const [entry] = turn.running.splice(idx, 1);
        const wallDur = Math.max(0, now - entry.wallStart);
        if (AGY_FAST_TOOLS.has(name) && wallDur > 5e3) {
          turn.pausedMs += wallDur - 5e3;
        } else {
          const dur = Math.max(0, activeMs(turn, now) - entry.start);
          m = learnTool(m, turn.live.proj, entry.key, dur);
          saveModel(m);
        }
      }
    }
    const nowActive = activeMs(turn, now);
    backfillSamples(m, turn, nowActive);
    turn.live = {
      ...turn.live,
      t: nowActive,
      running: turn.running.map((r) => ({ key: r.key, start: r.start }))
    };
    saveLive({ ...existing, updatedAt: now, turn });
    return {};
  }
  if (event === "Stop") {
    const existing = loadLive(convId);
    if (!existing || existing.state !== "active" || !existing.turn) {
      return { decision: "allow" };
    }
    const turn = existing.turn;
    for (const id of [...turn.pauseIds]) resumeTurn(turn, id, now);
    const totalActive = activeMs(turn, now);
    backfillSamples(m, turn, totalActive);
    if (payload.terminationReason === "NO_TOOL_CALL" && totalActive > 0) {
      const finishedLive = { ...turn.live, t: totalActive, running: [] };
      m = finishTurn(m, finishedLive, turn.samples, now);
      saveModel(m);
      const first = turn.samples[0];
      const last = {
        took: fmt(totalActive),
        tookMs: Math.round(totalActive),
        predicted: first ? fmtRange(first.lo, first.hi) : null,
        inside: first ? totalActive - first.t >= first.lo && totalActive - first.t <= first.hi : null,
        finishedAt: now
      };
      saveLive({
        ...existing,
        updatedAt: now,
        state: "last",
        turn: void 0,
        last
      });
    } else {
      saveLive({
        ...existing,
        updatedAt: now,
        state: "idle",
        turn: void 0
      });
    }
    return { decision: "allow" };
  }
  return {};
};
var raw = "";
var eventName = "";
try {
  raw = readFileSync2(0, "utf8");
  if (!raw.trim()) {
    writeOut({});
    process.exit(0);
  }
  const payload = JSON.parse(raw);
  eventName = payload.hookEventName ?? "";
  writeOut(handle(payload));
} catch {
  writeOut(eventName === "Stop" ? { decision: "allow" } : {});
}
