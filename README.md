# turn-eta: how long until Claude is done?

**A Claude Code plugin that shows a countdown while Claude works**, like this, right above
the message box:

```
⏱ ETA 50s–2m · step 4/5 · npm test running, usually 48s · 1m 25s active
```

Ask Claude Code to do something, and turn-eta tells you roughly when it'll finish, so you know
whether to wait, grab a coffee, or switch tasks. It works in the
[Claude Code](https://claude.com/claude-code) desktop app and in the terminal.

- **Learns your pace:** it times your own turns, task-list steps and commands, on your machine.
- **Honest:** it shows a range that holds the real finish about 80% of the time, and `/eta` tells you how accurate it has been for you.
- **Free:** it adds nothing to what's sent to Claude, so it costs zero tokens.
- **Two-line install:** see [Setup](#setup).

![turn-eta during a turn: the ETA row narrows as steps finish](docs/img/demo.gif)

<sub>All screenshots in this README are illustrations rendered from
[`docs/src/mock.html`](docs/src/mock.html), not captures of a real session.</sub>

- [What you see](#what-you-see)
- [Setup](#setup)
- [Commands](#commands)
- [How it works](#how-it-works)
- [How accurate is it?](#how-accurate-is-it)
- [Privacy](#privacy)
- [Limits](#limits)
- [Development](#development)

## What you see

![The ETA row while Claude works](docs/img/screenshot-live.png)

The row reads: **the range** Claude is likely to finish in (80% of the time the real finish
lands inside it), **what the estimate is based on** (a task-list step, similar past turns,
or the built-in guess), a **running command** and how long it usually takes, and the
**active time** so far.

![The four states of the row](docs/img/states.png)

| State | What it means |
| --- | --- |
| `ETA 50s–2m · step 4/5 · …` | Normal: an estimate, its basis, and what's running. |
| `ETA paused: waiting for you` | Claude is waiting on a permission prompt, a question, or a plan approval. That time doesn't count. |
| `ETA 1m–6m · rough guess, still learning` | Few or no past turns to learn from yet: a wide range from the built-in guess. |
| `Last turn took 2m 41s · first estimate 1m–6m ✓` | After each turn: the real time next to the first estimate, with ✓ or ✗ for whether the range held. |

## Setup

You need Claude Code (desktop app or CLI) with plugin support.

**1. Install the plugin.** From a terminal:

```bash
claude plugin marketplace add armaannaseem/turn-eta
```

```bash
claude plugin install turn-eta@turn-eta
```

Or in the desktop app: click **+** next to the prompt box → **Plugins** → **Add marketplace** →
enter `armaannaseem/turn-eta` → **Add plugin** → **turn-eta**.

**2. Start a new session.** Sessions that were already open pick the plugin up when they restart.

**3. (Recommended) Learn from your past sessions.** In any session, type:

```
/eta learn
```

This reads your recent Claude Code transcripts locally and replays them through the estimator,
so it starts out knowing your real turn, step and command times instead of guessing. Progress
shows in the status line; it ends with a notification of how accurate it would have been on your
history. Without this step it starts from a built-in guess and learns as you work.

**4. Check how it's doing**, any time:

```
/eta
```

To uninstall:

```bash
claude plugin uninstall turn-eta@turn-eta
```

## Commands

| Command | What it does |
| --- | --- |
| `/eta` | Accuracy report: typical error of the ETA shown, split by how far into the turn the prediction was made; how often the 80% range held; each estimator's error; and v1's method on the same turns for comparison. |
| `/eta learn` | Learn from your past transcripts (newest 200 files, up to 400 MB), on your machine. |
| `/eta hints on` / `off` | Optional: have Claude add a time guess to each task-list step. The only feature that costs tokens. [Details](#optional-step-hints-from-claude). |
| `/eta reset` | Delete everything it has learned. |

## How it works

![Pipeline: signals → four estimators → blend → calibrate → ETA row, with a feedback loop](docs/img/pipeline.png)

Every second while Claude works, turn-eta updates four independent estimates of the time left,
blends them by how accurate each has been for you, and widens or narrows the range so it holds
the real finish 80% of the time. After each turn it scores every prediction it made and
learns from the result. All of it runs locally inside Claude Code, from timing data the plugin
sees as hooks. Nothing is sent to the model.

### 1. Active time: waiting on you doesn't count

![Wall-clock time vs active time](docs/img/active-time.png)

All times are **active time**: the clock pauses from the moment a tool call needs your approval
until it runs or is refused, and for the whole time a question or plan approval is waiting on you.
A permission prompt you leave open over lunch doesn't make the ETA (or the history it learns
from) nonsense.

### 2. The four estimators

Everything is done in **log-time**, because how long work takes is roughly
[log-normal](https://en.wikipedia.org/wiki/Log-normal_distribution): being off by 2× matters
about as much at 10 seconds as at 10 minutes.

**a. Similar past turns, given the time already spent.** Your request is compared to past turns:
overlap of (salted, hashed) words, request length, same project, same model and effort level,
whether it's a continuation. Each past turn gets a weight from that similarity and from how recent
it is. Then the key step: **turns that ended before the current elapsed time are ruled out**, and
the ETA is the weighted median of *how much longer the remaining ones went*, with the 10th–90th
percentiles as the range. This is a conditional (survival) estimate, so a turn that's already
taken longer than usual gets a later ETA instead of "0s left".

![Similar past turns, conditioned on elapsed time](docs/img/conditional.gif)

**b. Task-list steps.** When Claude posts a checklist, each remaining step's length is predicted
from its wording by an online regression on hashed words (so "run the test suite" and "read the
file" learn different lengths). Within the turn, the finished steps are compared to their
predictions, and the remaining steps are scaled by the average ratio, **shrunk toward 1** (as if
two extra steps had matched their guesses exactly) so one slow step doesn't swing everything.

![Task-list steps corrected by how the turn is going](docs/img/plan-steps.gif)

**c. Pace.** How many more model requests similar turns needed, times how long one
request-to-request cycle (model plus the tools it called) usually takes for this model and
effort level.

**d. Built-in guess (cold start).** For the very first turns, the request is sorted by its
wording into a rough kind (question, small change, build job, continuation), each with a
hand-set typical length and a wide spread, conditioned on elapsed time the same way as (a).
These starting numbers are guesses, not measurements. The guess counts for about 5 turns of your
own data and fades as real history arrives.

**Plus a floor from running commands.** Shell commands are timed per command (`npm test`,
`pytest`, `xcodebuild`) and per project. While one runs, the ETA can't drop below what it usually
still needs, and the row shows `npm test running, usually 48s`.

### 3. Blending

![Inverse-variance blending in log-time](docs/img/blend.png)

The estimates are averaged in log-time with **inverse-variance weights**: each estimator's weight
is 1 / (its typical log-error)², where that error is **measured on your own finished turns**,
separately for each stretch of a turn (first 10s, 10–30s, 30–90s, 90s–5m, 5m+, and whether a
task-list step has finished yet). An estimator that's been accurate for you at this point in a
turn counts more. The estimators share information, so the blended range is never allowed to be
narrower than the best single one.

### 4. Calibration

![Calibration converging to 80% coverage](docs/img/calibration.gif)

A range is only useful if it means what it says. After every turn, each range the row showed is
checked against what really happened: if the real finish was inside, the width multiplier shrinks
by 1%; if not, it grows by 4%. That settles where 80% of ranges hold (0.8 × ln 0.99 + 0.2 × ln 1.04 ≈ 0).

### 5. Learning and self-measurement

Every 5 seconds of a turn, the prediction is recorded (the blend, each estimator, and v1's
method). When the turn ends, every recorded prediction is scored against the real remaining
time. Those scores feed the blend weights, the calibration, and `/eta`. Tool times, step-wording
weights and pace keep updating with slow forgetting, so it follows changes in how you work.

`/eta learn` runs the exact same loop over your past transcripts, in time order. Each past turn is
predicted *before* it's learned from, so importing your history is also an honest back-test.
Transcripts don't record when Claude was waiting on you, so the import infers waits: time on
questions and plan approvals is removed, a file edit or read that took over 5s is assumed to
have waited on a permission prompt for the excess, and silent gaps over 10 minutes are dropped.
Command timings are only learned from sessions where nothing stopped to ask you.

### Optional: step hints from Claude

`/eta hints on` adds one short line to the system prompt asking Claude to put a seconds estimate
(`est_s`) on each task-list step. Cost: a few dozen cached prompt tokens plus about 3 output
tokens per step. Claude's raw guesses aren't trusted: they're calibrated against real step times
with a running linear fit in log-time, and trusted more as that fit gets data. `/eta` shows
task-list error with and without hints, so you can see whether they're worth it for you.

## How accurate is it?

Honestly: **better than the obvious approach, honest about its uncertainty, but a single number
is still often off by 2× or more**, because how long a turn takes is genuinely uncertain.
Trust the range, not the middle.

![Back-test results](docs/img/backtest.png)

One real back-test: one person's 2,595 turns from 200 sessions (median turn 65s), replayed in
time order so every prediction was made before that turn was learned from.

| | Typical error of the ETA shown | 80% range held |
| --- | --- | --- |
| After learning (last 300 turns) | **144%** (off by about ×2.4) | **80%** |
| Cold start (first 50 turns, built-in guess only) | 265% (about ×3.6) | 79% |
| v1: average time of finished steps × steps left | 802% (about ×9) | — |

"Typical error" is the median of e^|ln(predicted) − ln(actual)| − 1, over every prediction
recorded during each turn, so it treats 2× too high and 2× too low the same. Near the very end
of a turn it's large by nature: a turn that ends in 3s when 30s were predicted counts as 900% off.

Your numbers will differ: run `/eta`, or back-test on your own history (below).

**Tried, measured, and removed** because they didn't beat the plain blend on that data: a learned
combiner (online least squares, and online median regression) over the estimators plus
turn-state signals such as "all steps done" and time since the last action; and a separate
combiner per stretch of the turn. They scored 150–152% against the blend's 144%.

## Privacy

- Everything stays on your machine, in the plugin's local store.
- **No prompt or transcript text is stored**: only salted 20-bit hashes of words (the salt is
  random per install), numbers, model names, and the program and subcommand of shell commands
  (`npm test`, `git status`).
- `/eta learn` reads transcripts locally and keeps only the same.
- `/eta reset` deletes everything.
- With hints off (the default), nothing is added to what's sent to Claude.

## Limits

- Without `/eta learn`, the first turns use the built-in guess: wide ranges, marked "rough guess, still learning".
- The request-kind sorting for the built-in guess only understands English.
- Turns that are unusual for you get wide ranges. That's the honest answer.
- Background subagents and background shell tasks aren't tracked separately.
- In auto mode, time the permission classifier takes counts as waiting on you.
- Because it observes every tool call, Claude Code turns off moving web fetches and searches to the
  background, and live output for served tool calls, while it's installed. That's an engine rule
  for any plugin that hooks all tools.

## Development

```
hooks/
  core.ts          the estimators, blending, calibration, scoring: pure functions
  transcripts.ts   past-transcript parsing and replay (/eta learn, back-tests)
  register.tsx     the Claude Code hooks: timing, pausing, the row, /eta
  *.test.ts(x)     tests
types/index.d.ts   the plugin's state contract
scripts/
  backtest.sh      back-test on your own transcripts (Node 22+)
docs/src/          sources for every image in this README
```

Check and test:

```bash
claude plugin validate .
```

```bash
claude plugin test .
```

Back-test on your own history (reads `~/.claude/projects` locally, prints the `/eta` report):

```bash
scripts/backtest.sh 200
```

Regenerate the images (needs Google Chrome, ffmpeg, and Python with matplotlib):

```bash
docs/src/render.sh && python3 docs/src/figures.py
```

**Contributing an accuracy change:** run `scripts/backtest.sh` before and after, and include both
reports. A change should lower the typical error without pushing the 80% range away from 80%.
`PLAN.md` lists what's been tried and what might still help.

## License

[MIT](LICENSE)
