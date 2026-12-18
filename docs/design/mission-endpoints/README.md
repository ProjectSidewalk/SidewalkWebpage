# Mission end points: planning record (2026-12-18)

Planning material for where Explore missions start and end, and how the finish (red) flag hands over to the next
start (green) flag. Nothing here is implemented yet. Related: #4683 (mission completes before the flag), #6212 and
draft PR #6228 (in-street flags). Kept on the `6212-street-flags` branch as a record; it is not reference
documentation, and its file:line citations are against `develop` at 8086f9ac6.

## How it was made

- Jon's prompt: aim to start and end missions at intersections where possible (premise open to challenge); detect
  arrival at the end point better; on completion stay on the same pano, which becomes the start flag (red becomes
  green, as in first-person games).
- Fable 5.2 (`claude-fable-5-2`) wrote `plan-v1.md`, then debated it over three rounds with Gemini Neon
  (`gemini-4-neon-xhigh`, via agy). Prompts and replies are in `debate/`; the outcome of each contested point is in
  `debate-summary.md`; the revised plan is `plan-final.md`.
- The numbers come from replaying the real `WalkPlanner.js` over dev-DB streets (`analysis/`). They are a model of
  the rule, not a test of an implementation, and dev-DB priorities differ from production.
- `plan-addendum.md` reruns the replay under Jon's answers below and supersedes the window and first-mission sizing
  in `plan-final.md`.

## Jon's answers so far (2026-12-18)

1. **Lower bound:** 0.5x the quota is too short; a mission should never end before its quota. The addendum tests
   [1.0, 2.0] and similar windows.
2. **Finishing at the flag:** explained (Finish control, forward press, or look-around); not yet decided.
3. **First two missions:** they exist to give newcomers an early win while still contributing real data. The
   addendum proposes "first stop at least 50 m in, capped at 150 m" (median about 100 m, usually one block).
4. **Jumps at mission boundaries:** disorienting, but unavoidable for about a fifth to a third of missions. Ideas:
   show where the next mission starts on the mission-complete map and fly the minimap there; prefer a connected next
   street in the walk planner; offer "keep exploring here".
5. **Red-to-green swap:** minimap only; no in-pano beat.
6. **Imagery ends short of the intersection:** explained; not yet decided (proposed hybrid: stay put if the last pano
   links onward to the next street, else jump on "Next mission").
7. **Routes:** move to the same Finish flow, for consistency.
8. **PR 1** (client-only fix for #4683: the flag is a place, completion on arrival, green flag where you stand): explained;
   whether to ship it first is not yet decided.

## Still open

- Accept missions about 30% longer under "never before the quota" (median about 175-220 m against 152 m), or allow an
  early end only just before a planned jump (not yet simulated)?
- First missions: minimum 50 m / cap 150 m, or 30 m / 150 m for shorter ones?
- Decisions 2, 6 and 8 above.

## Files

| File | What |
|---|---|
| `plan-v1.md` | First draft, before the debate |
| `plan-final.md` | Plan after three rounds with Neon |
| `plan-addendum.md` | Replay under Jon's answers; current sizing recommendation |
| `debate-summary.md` | Each contested point: objection, response, outcome |
| `debate/round-N-*.md` | The prompts sent to Neon and its replies |
| `analysis/replay_body.mjs`, `replay_v2_body.mjs` | Replay scripts (run in the web container against a dev-DB extract; the `DATA` input is not kept) |
| `analysis/replay_results*.txt` | Raw replay output |
| `analysis/sim.py` | Early i.i.d. street-length simulation, superseded by the replay |

🤖 Fable 5.2 (claude-fable-5-2) and Gemini Neon (gemini-4-neon-xhigh) wrote the plan and debate; Opus 5.5
(claude-opus-5-5) assembled this record.
