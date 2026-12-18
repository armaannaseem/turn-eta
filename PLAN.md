# turn-eta: design notes and roadmap

## Goals

1. **Measured accuracy, not claimed accuracy.** Every prediction is scored; `/eta` and
   `scripts/backtest.sh` report it.
2. **Honest ranges.** An 80% range should hold the real finish about 80% of the time.
3. **About zero tokens.** Everything runs locally from hook timing data; the one feature that
   costs tokens (step hints) is opt-in and has to prove itself in `/eta`.

## What's built (0.5.0)

| Piece | Where |
| --- | --- |
| Active time: pauses on permission prompts, questions, plan approval | `hooks/register.tsx` |
| Built-in guess by request kind (cold start), conditioned on elapsed time | `core.ts` `priorEstimate` |
| Similar past turns, conditioned on elapsed time (weighted kNN, survival-style) | `core.ts` `knnEstimate` |
| Task-list steps: wording regression + shrunk within-turn correction | `core.ts` `planEstimate` |
| Pace: requests left × request-cycle time per model/effort | `core.ts` `paceEstimate` |
| Running-command floor, per command and project | `core.ts` `toolRemaining` |
| Inverse-variance blend, weights from measured error per stretch of a turn | `core.ts` `estimate` |
| Online interval calibration toward 80% coverage | `core.ts` `finishTurn` |
| Accuracy report incl. v1 baseline | `core.ts` `evaluate`, `/eta` |
| Optional calibrated step hints from Claude | `/eta hints on` |
| Learning from past transcripts (also a back-test) | `hooks/transcripts.ts`, `/eta learn` |

## Results so far

One real back-test (one person's 2,595 turns, 200 sessions, median turn 65s): typical error
144% after learning, 265% cold, 802% for v1; 80% ranges held 79–80%.

## Tried and removed

On that back-test, none of these beat the plain blend (144%):

- A learned combiner over the estimators plus turn-state signals (all steps done, time since
  the last action, steps so far, running-command floor), fitted online by least squares: 152%.
- The same, by online median (L1) regression: 152%.
- A separate combiner per stretch of the turn: 150%.

Lesson: with the signals available, the remaining uncertainty is mostly irreducible. Bigger
gains need new information, not cleverer combining.

## Not yet verified

- The live wiring in `register.tsx` (clock pausing, tool timing, task-list tracking) is checked
  by code review and the band's rendering tests, but the test kit can't raise real turn events.
- `/eta learn`'s file reading and timer slicing inside the app. The parsing and replay it runs
  are tested and were run on real transcripts by `scripts/backtest.sh`.

## Ideas with headroom

- **Step hints** (built, off by default): measure with `/eta hints on` whether Claude's own
  per-step guesses, once calibrated, beat the wording regression.
- **A cheap model call to size the request** at turn start (a few hundred tokens). Must beat the
  free estimators on the back-test to be worth its cost; opt-in only.
- **End-of-turn signal**: the biggest errors are in the last stretch of a turn, where nothing says
  the turn is about to end. A streaming signal that the final answer has started would help.
- **Export of anonymized replay data** (hashes and timings only), so contributors can test
  changes on more than their own history.
- Background subagents and background shell tasks as separate signals.

## Ground rules for changes

Run `scripts/backtest.sh` before and after. Keep a change only if it lowers the typical error
without moving 80% coverage away from 80%, and say in the PR what it was tested on.
