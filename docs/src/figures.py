"""Diagrams and animations for the README. Run: python3 docs/src/figures.py (needs matplotlib, numpy, pillow).

Everything here is an illustration of the methods in hooks/core.ts, drawn with made-up data,
except backtest.png, which plots the numbers from one real back-test (see README).
"""
import math
import os

import matplotlib

matplotlib.use("Agg")
import matplotlib.pyplot as plt
import numpy as np
from matplotlib import animation
from matplotlib.patches import FancyBboxPatch

OUT = os.path.join(os.path.dirname(__file__), "..", "img")
BG, PANEL, LINE, TEXT, DIM = "#17181b", "#202226", "#2e3036", "#e6e6e6", "#9a9ca3"
TEAL, ORANGE, BLUE, RED, GREEN = "#3fb6a8", "#e8a65b", "#7aa2f7", "#e07a6e", "#7cc47f"

plt.rcParams.update({
    "figure.facecolor": BG, "axes.facecolor": BG, "savefig.facecolor": BG,
    "text.color": TEXT, "axes.labelcolor": DIM, "xtick.color": DIM, "ytick.color": DIM,
    "axes.edgecolor": LINE, "font.size": 11, "font.family": "sans-serif",
    "axes.spines.top": False, "axes.spines.right": False,
})


def fmt(sec):
    sec = max(0, round(sec))
    if sec < 60:
        return f"{sec}s"
    m = sec // 60
    if m < 60:
        return f"{m}m {sec % 60:02d}s" if sec < 600 else f"{m}m"
    return f"{m // 60}h {m % 60}m"


TIME_TICKS = [5, 15, 30, 60, 120, 300, 600, 1800, 3600]
TICK_LABELS = {5: "5s", 15: "15s", 30: "30s", 60: "1m", 120: "2m", 300: "5m", 600: "10m", 1800: "30m", 3600: "1h"}


def time_axis(ax, lo=4, hi=4000):
    ax.set_xscale("log")
    ax.set_xlim(lo, hi)
    ax.set_xticks([t for t in TIME_TICKS if lo <= t <= hi])
    ax.set_xticklabels([TICK_LABELS[t] for t in TIME_TICKS if lo <= t <= hi])
    ax.minorticks_off()


def save_gif(fig, update, frames, name, fps=8):
    anim = animation.FuncAnimation(fig, update, frames=frames, blit=False)
    anim.save(os.path.join(OUT, name), writer=animation.PillowWriter(fps=fps), dpi=100)
    plt.close(fig)


# ---------------------------------------------------------------- pipeline.png
def pipeline():
    fig, ax = plt.subplots(figsize=(12, 6.4))
    ax.set_xlim(0, 12)
    ax.set_ylim(0, 6.4)
    ax.axis("off")

    def box(x, y, w, h, title, lines, color):
        ax.add_patch(FancyBboxPatch((x, y), w, h, boxstyle="round,pad=0.02,rounding_size=0.12", fc=PANEL, ec=color, lw=1.6))
        ax.text(x + 0.18, y + h - 0.3, title, color=color, fontsize=11.5, fontweight="bold", va="top")
        for i, l in enumerate(lines):
            ax.text(x + 0.18, y + h - 0.72 - i * 0.36, l, color=TEXT, fontsize=10, va="top")

    def arrow(x1, y1, x2, y2, color=DIM, style="-|>", rad=0.0):
        ax.annotate("", xy=(x2, y2), xytext=(x1, y1),
                    arrowprops=dict(arrowstyle=style, color=color, lw=1.4, shrinkA=2, shrinkB=2, connectionstyle=f"arc3,rad={rad}"))

    box(0.2, 1.2, 2.6, 3.7, "1  What it watches", [
        "your request (as salted", "  word hashes only)", "Claude's task list",
        "each tool call + command", "each model request", "waits on you (paused)",
    ], BLUE)
    box(3.4, 1.2, 3.0, 3.7, "2  Four estimators", [
        "built-in guess by request kind", "similar past turns, given", "  time already spent",
        "task-list steps, by wording", "pace: requests left × speed", "+ floor: running command",
    ], TEAL)
    box(7.0, 2.55, 2.2, 2.35, "3  Blend", [
        "weight = 1 / error²", "errors measured on", "your finished turns",
    ], ORANGE)
    box(7.0, 0.4, 2.2, 1.85, "4  Calibrate", [
        "widen or narrow until", "80% ranges hold 80%",
    ], ORANGE)
    box(9.8, 2.05, 2.0, 1.6, "ETA row", ["ETA 50s–2m", "step 4/5 · …"], GREEN)
    arrow(2.8, 3.05, 3.4, 3.05)
    arrow(6.4, 3.6, 7.0, 3.6)
    arrow(8.1, 2.55, 8.1, 2.25)
    arrow(9.2, 1.4, 9.8, 2.5, rad=0.25)
    ax.annotate("", xy=(4.9, 4.95), xytext=(10.8, 3.7),
                arrowprops=dict(arrowstyle="-|>", color=DIM, lw=1.2, ls="--", connectionstyle="arc3,rad=0.42"))
    ax.text(8.4, 5.55, "after each turn: score every prediction it made, and learn", color=DIM, fontsize=10, ha="center")
    ax.text(0.2, 6.15, "How turn-eta estimates", fontsize=15, fontweight="bold")
    fig.savefig(os.path.join(OUT, "pipeline.png"), dpi=150, bbox_inches="tight")
    plt.close(fig)


# ---------------------------------------------------------------- conditional.gif
def conditional():
    rng = np.random.default_rng(4)
    past = np.exp(rng.normal(math.log(90), 1.0, 500))  # lengths of similar past turns, seconds
    bins = np.logspace(math.log10(4), math.log10(4000), 36)
    fig, ax = plt.subplots(figsize=(9, 4.6))
    ts = list(np.concatenate([np.zeros(4), np.geomspace(3, 600, 44), np.full(6, 600)]))

    def update(i):
        t = ts[i]
        ax.clear()
        time_axis(ax)
        alive = past[past > t]
        ax.hist(past[past <= t], bins=bins, color="#3a3c42", edgecolor=BG)
        ax.hist(alive, bins=bins, color=TEAL, edgecolor=BG)
        rem = alive - t
        q10, q50, q90 = np.quantile(rem, [0.1, 0.5, 0.9])
        top = ax.get_ylim()[1]
        if t > 0:
            ax.axvline(max(t, 4), color=ORANGE, lw=2)
            ax.text(max(t, 4) * 1.04, top * 0.97, f"elapsed {fmt(t)}", color=ORANGE, va="top", fontsize=10.5)
        y = top * 0.8
        ax.plot([t + q10, t + q90], [y, y], color=TEXT, lw=3, solid_capstyle="round")
        ax.plot([t + q50], [y], "o", color=TEXT, ms=8)
        ax.text(t + q90 * 1.05, y, f"  ETA {fmt(q10)}–{fmt(q90)}", color=TEXT, va="center", fontsize=11, fontweight="bold")
        ax.set_ylabel("similar past turns")
        ax.set_xlabel("how long the turn takes in total")
        ax.set_title(
            "Similar past turns, given the time already spent\n"
            "grey: ended before now, so ruled out · teal: still possible · bar: 80% range of what's left",
            fontsize=11, color=TEXT, loc="left")

    save_gif(fig, update, len(ts), "conditional.gif", fps=7)


# ---------------------------------------------------------------- plan-steps.gif
def plan_steps():
    steps = ["Read the code", "Add the toggle", "Write tests", "Run the tests", "Fix failures"]
    pred = np.array([20, 45, 40, 50, 35.0])   # from wording, seconds (illustrative)
    actual = np.array([34, 70, 62, 48, 30.0])  # what really happened
    fig, ax = plt.subplots(figsize=(9, 5))
    fig.subplots_adjust(left=0.2, right=0.97, top=0.8)
    frames = []
    for done in range(0, 5):
        frames += [done] * 9

    def update(i):
        done = frames[i]
        ax.clear()
        logc = sum(math.log(actual[k]) - math.log(pred[k]) for k in range(done)) / (done + 2)
        c = math.exp(logc)
        y = np.arange(len(steps))[::-1]
        for k in range(len(steps)):
            if k < done:
                ax.barh(y[k], actual[k], color=TEAL, height=0.55)
                ax.barh(y[k], pred[k], color="none", edgecolor=DIM, ls="--", height=0.55)
                ax.text(actual[k] + 2, y[k], f"took {fmt(actual[k])} (guessed {fmt(pred[k])})", va="center", color=DIM, fontsize=10)
            else:
                ax.barh(y[k], pred[k] * c, color=ORANGE, alpha=0.85 if k == done else 0.55, height=0.55)
                ax.text(pred[k] * c + 2, y[k], f"~{fmt(pred[k] * c)}", va="center", color=TEXT, fontsize=10)
        ax.set_yticks(y)
        ax.set_yticklabels([("✓ " if k < done else "   ") + s for k, s in enumerate(steps)], color=TEXT)
        ax.set_xlim(0, 120)
        ax.set_xlabel("seconds")
        left = sum(pred[k] * c for k in range(done, len(steps)))
        ax.set_title(
            f"Task-list steps: guessed from wording, then corrected by how this turn is going\n"
            f"finished steps ran ×{math.exp(logc * (done + 2) / max(done, 1)) if done else 1:.2f} their guesses  →  remaining scaled ×{c:.2f}\n"
            f"(shrunk toward ×1 until more steps finish)  ·  ~{fmt(left)} left",
            fontsize=10.5, color=TEXT, loc="left")

    save_gif(fig, update, len(frames), "plan-steps.gif", fps=6)


# ---------------------------------------------------------------- blend.png
def blend():
    x = np.linspace(math.log(5), math.log(3600), 600)
    srcs = [("similar turns", math.log(150), 0.9, BLUE), ("task list", math.log(95), 0.45, TEAL), ("pace", math.log(70), 0.7, ORANGE)]
    w = [1 / s ** 2 for _, _, s, _ in srcs]
    mu = sum(wi * m for wi, (_, m, _, _) in zip(w, srcs)) / sum(w)
    best = min(s for _, _, s, _ in srcs)
    s = max(math.sqrt(1 / sum(w)), best * 0.85)
    fig, ax = plt.subplots(figsize=(9, 4.4))
    for (name, m, sd, col), wi in zip(srcs, w):
        y = np.exp(-0.5 * ((x - m) / sd) ** 2) / sd
        ax.plot(np.exp(x), y, color=col, lw=1.6, alpha=0.9, label=f"{name}: typical error ×{math.exp(sd):.1f} → weight {wi / sum(w):.0%}")
    y = np.exp(-0.5 * ((x - mu) / s) ** 2) / s
    ax.fill_between(np.exp(x), y, color=TEXT, alpha=0.12)
    ax.plot(np.exp(x), y, color=TEXT, lw=2.6, label=f"blend: ~{fmt(math.exp(mu))}")
    time_axis(ax, 5, 3600)
    ax.set_yticks([])
    ax.set_xlabel("time left")
    ax.legend(frameon=False, loc="upper right", fontsize=10)
    ax.set_title("Blending: each estimator counts by how accurate it has been for you\n"
                 "(inverse-variance weights in log-time; the range never gets narrower than the best single estimator)",
                 fontsize=11, color=TEXT, loc="left")
    fig.savefig(os.path.join(OUT, "blend.png"), dpi=150, bbox_inches="tight")
    plt.close(fig)


# ---------------------------------------------------------------- calibration.gif
def calibration():
    rng = np.random.default_rng(7)
    n = 1500
    z80 = 1.2816
    true_sd, pred_sd = 1.0, 0.55  # the raw estimates are overconfident
    widen, cover, ws = 1.0, [], []
    hits = []
    for _ in range(n):
        err = rng.normal(0, true_sd)
        hit = abs(err) <= z80 * pred_sd * widen
        hits.append(hit)
        widen = min(3, max(0.5, widen * (0.99 if hit else 1.04)))
        ws.append(widen)
        win = hits[-150:]
        cover.append(sum(win) / len(win))
    fig, (a1, a2) = plt.subplots(2, 1, figsize=(9, 5), sharex=True, gridspec_kw={"height_ratios": [3, 2]})
    marks = np.linspace(20, n, 45).astype(int)

    def update(i):
        k = marks[i]
        for a in (a1, a2):
            a.clear()
        a1.axhline(0.8, color=ORANGE, ls="--", lw=1.2)
        a1.text(n, 0.81, "target 80% ", color=ORANGE, ha="right", va="bottom", fontsize=10)
        a1.plot(range(k), cover[:k], color=TEAL, lw=2)
        a1.set_ylim(0.3, 1)
        a1.set_xlim(0, n)
        a1.set_ylabel("ranges that held\n(last 150)")
        a2.plot(range(k), ws[:k], color=BLUE, lw=2)
        a2.set_ylim(0.8, 2.6)
        a2.set_ylabel("width ×")
        a2.set_xlabel("predictions scored")
        a1.set_title("Calibration: after each turn, every range it showed is checked\n"
                     "held → narrow by 1% · missed → widen by 4% · settles where 80% of ranges hold",
                     fontsize=11, color=TEXT, loc="left")

    save_gif(fig, update, len(marks), "calibration.gif", fps=8)


# ---------------------------------------------------------------- active-time.png
def active_time():
    fig, ax = plt.subplots(figsize=(10, 2.6))
    segs = [(0, 40, "work"), (40, 95, "permission"), (95, 150, "work"), (150, 230, "your answer"), (230, 290, "work")]
    for a, b, kind in segs:
        col = TEAL if kind == "work" else "#3a3c42"
        ax.barh(1, b - a, left=a, color=col, height=0.5, edgecolor=BG)
        if kind != "work":
            ax.text((a + b) / 2, 1, f"{kind}\n(paused)", ha="center", va="center", color=DIM, fontsize=9.5)
    x = 0
    for a, b, kind in segs:
        if kind == "work":
            ax.barh(0, b - a, left=x, color=TEAL, height=0.5, edgecolor=BG)
            x += b - a
    ax.text(x + 4, 0, f"active time {fmt(x)}: what ETAs and history use", va="center", color=TEXT, fontsize=10)
    ax.text(294, 1, f"wall time {fmt(290)}", va="center", color=DIM, fontsize=10)
    ax.set_yticks([0, 1])
    ax.set_yticklabels(["active", "wall clock"], color=TEXT)
    ax.set_xlim(0, 420)
    ax.set_xticks([])
    ax.spines["bottom"].set_visible(False)
    ax.set_title("Time Claude spends waiting on you doesn't count", fontsize=11.5, color=TEXT, loc="left")
    fig.savefig(os.path.join(OUT, "active-time.png"), dpi=150, bbox_inches="tight")
    plt.close(fig)


# ---------------------------------------------------------------- backtest.png (real numbers)
def backtest():
    rows = [("v1: flat average step time", 8.02, RED), ("turn-eta, cold start\n(built-in guess, first 50 turns)", 2.65, ORANGE),
            ("turn-eta after learning\n(last 300 of 2,595 turns)", 1.44, TEAL)]
    fig, ax = plt.subplots(figsize=(9, 3.4))
    for i, (name, e, col) in enumerate(rows):
        ax.barh(i, e * 100, color=col, height=0.55)
        ax.text(e * 100 + 12, i, f"{e:.0%}  (off by ×{1 + e:.1f})", va="center", color=TEXT, fontsize=10.5)
    ax.set_yticks(range(len(rows)))
    ax.set_yticklabels([r[0] for r in rows], color=TEXT, fontsize=10)
    ax.invert_yaxis()
    ax.set_xlim(0, 1050)
    ax.set_xlabel("typical (median) error of the ETA shown; lower is better")
    ax.set_title("One real back-test: 2,595 turns from one person's 200 sessions\n"
                 "80% ranges held 80% of the time after learning, 79% cold. Your numbers will differ: run /eta.",
                 fontsize=11, color=TEXT, loc="left")
    fig.savefig(os.path.join(OUT, "backtest.png"), dpi=150, bbox_inches="tight")
    plt.close(fig)


if __name__ == "__main__":
    os.makedirs(OUT, exist_ok=True)
    pipeline()
    blend()
    active_time()
    backtest()
    conditional()
    plan_steps()
    calibration()
    print("figures written to docs/img")
