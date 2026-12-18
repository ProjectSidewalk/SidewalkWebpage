# Addendum: replay with Jon's rules (2026-12-18)

Follows `plan-final.md`. Jon's feedback: a mission should never end before its quota; the first two missions exist as
an early win that still contributes real data; the red-to-green swap lives on the minimap only; routes move to the
same Finish flow. This addendum reruns the replay under those rules and recommends one window and one first-mission
rule. Full output: `analysis/replay_results_v2.txt`; script: `analysis/replay_v2_body.mjs`. No agy this time.

## Recommendations

- **Later missions: quota 152.4 m, window [1.0, 2.0].** End at the first stop at or after the quota if it is within
  2x the quota; otherwise mid-block at the quota. Word it "at least 500 ft".
- **First two missions: end at the first stop at least 50 m in, capped at 150 m.** If no stop comes by 150 m, end
  mid-block at 150 m.

## A. Later missions (quota 152.4 m)

A stop is a non-grade-separated degree >= 3 intersection, a dead end, or the end before a planned jump. Real
`WalkPlanner.js`, every region, up to 10 starts per region, orphan-tail rule kept.

| City (walks) | Window | Ends at an intersection | Ends before a jump | Mid-block | Length p10 / p50 / p90 (m) | Jumps inside a mission (today) | Mean length per region walk, p50 (m) |
|---|---|---|---|---|---|---|---|
| Seattle (468) | [0.5, 2.0] nearest (plan-final) | 54.1% | 39.0% | 6.4% | 92 / 155 / 218 | 0.084 (0.453) | 159 |
| Seattle | [1.0, 1.5] | 38.1% | 21.8% | 39.5% | 152 / 166 / 210 | 0.303 | 174 |
| Seattle | **[1.0, 2.0]** | 53.8% | 31.4% | 14.1% | 152 / 197 / 270 | 0.289 | 202 |
| Seattle | [0.85, 2.0] | 54.9% | 32.6% | 11.9% | 148 / 189 / 262 | 0.249 | 194 |
| Niteroi (482) | [1.0, 1.5] | 37.7% | 14.6% | 46.6% | 152 / 156 / 212 | 0.245 (0.346) | 171 |
| Niteroi | **[1.0, 2.0]** | 54.1% | 21.3% | 23.3% | 152 / 188 / 267 | 0.238 | 195 |
| Goiania (39) | [1.0, 1.5] | 48.1% | 14.7% | 36.9% | 152 / 165 / 214 | 0.254 (0.350) | 174 |
| Goiania | **[1.0, 2.0]** | 67.3% | 20.2% | 12.2% | 152 / 193 / 264 | 0.259 | 200 |
| Tel Aviv (69) | [1.0, 1.5] | 51.6% | 18.7% | 28.9% | 152 / 171 / 212 | 0.367 (0.479) | 175 |
| Tel Aviv | **[1.0, 2.0]** | 65.2% | 24.0% | 9.8% | 153 / 189 / 254 | 0.380 | 195 |
| Rio Linda (29) | [1.0, 1.5] | 27.1% | 12.2% | 60.2% | 152 / 152 / 202 | 0.163 (0.261) | 167 |
| Rio Linda | **[1.0, 2.0]** | 45.5% | 18.2% | 35.6% | 152 / 174 / 274 | 0.152 | 191 |
| Laurens (25) | **[1.0, 2.0]** | 61.1% | 25.6% | 10.4% | 152 / 220 / 270 | 0.163 (0.297) | 215 |
| Juneau (39) | **[1.0, 2.0]** | 48.2% | 20.3% | 28.8% | 152 / 181 / 253 | 0.231 (0.344) | 190 |

What "never before the quota" costs, compared with the two-sided window in `plan-final.md`:
- **Missions get about 30% longer on average** (median about 190-200 m, mean about 190-215 m, against 152 m today).
  That is about a quarter fewer missions per kilometre, which matters for mission-count badges.
- **Mid-block ends roughly double** (Seattle 6% -> 14%; Rio Linda 27% -> 36%).
- **Jumps inside a mission stay well above the two-sided rule** (Seattle 0.29 against 0.08), because a stop just
  short of the quota that precedes a jump can no longer be taken. Still below today (0.45).

Why [1.0, 2.0] and not the others:
- **[1.0, 1.5] puts 29-60% of missions mid-block**, which gives up most of the point.
- **[0.85, 2.0] buys little** (2-6 points fewer mid-block ends) and breaks the "never before the quota" rule.
- **Lowering the quota to offset the longer missions backfires**: at a 120 m quota with [1.0, 2.0] the mean returns to
  about 155 m, but mid-block rises to 15-46% (Seattle 24.5%) because the window is narrower in metres.

Not run, worth a look if the jump number bothers: allow ending before a *jump* (only) from 0.85x the quota.

## B and C. The first two missions

**Where a newcomer's first mission starts (checked in code):** the server picks a random highest-priority street in
the region and enters it at its stored first coordinate (`AuditTaskTable.scala:762-776`, `:680-681`). That is a
street end, not a random mid-block point. In the replay it is an intersection for 76-100% of sessions, a dead end
for 0-21%, and a pseudo-node or other for 3-13%. So "to the first intersection" usually means one whole block. The
second mission starts where the first ended.

Rule: end at the first stop at least `min` metres in; if none by `cap`, end mid-block at `cap`. Both missions pooled:

| City (missions) | min / cap | Ends at a stop | Mid-block at the cap | Under 40 m | One street only | Length p10 / p50 / p90 (m) |
|---|---|---|---|---|---|---|
| Seattle (936) | 0 / 150 | 77.1% | 22.9% | 9.0% | 98.9% | 42 / 97 / 150 |
| Seattle | 30 / 150 | 75.3% | 24.7% | 2.2% | 91.7% | 52 / 98 / 150 |
| Seattle | **50 / 150** | 72.5% | 27.5% | 0% | 83.7% | 70 / 102 / 150 |
| Seattle | 50 / 200 | 81.9% | 18.1% | 0% | 82.9% | 76 / 103 / 200 |
| Niteroi (964) | 0 / 150 | 72.9% | 27.1% | 18.9% | 95.3% | 26 / 85 / 150 |
| Niteroi | 30 / 150 | 69.5% | 30.5% | 7.8% | 83.0% | 43 / 99 / 150 |
| Niteroi | **50 / 150** | 64.8% | 35.2% | 0% | 69.8% | 63 / 116 / 150 |
| Niteroi | 50 / 200 | 79.0% | 21.0% | 0% | 70.6% | 63 / 114 / 200 |
| Goiania (78) | **50 / 150** | 78.2% | 21.8% | 0% | 74.4% | 64 / 97 / 150 |
| Tel Aviv (138) | 0 / 150 | 87.7% | 12.3% | 21.7% | 94.2% | 29 / 62 / 150 |
| Tel Aviv | **50 / 150** | 81.9% | 18.1% | 0% | 62.3% | 55 / 87 / 150 |
| Rio Linda (58) | **50 / 150** | 48.3% | 51.7% | 0% | 82.8% | 78 / 150 / 150 |
| Rio Linda | 50 / 200 | 58.6% | 41.4% | 0% | 84.5% | 81 / 163 / 200 |
| Laurens (50) | **50 / 150** | 88.0% | 12.0% | 0% | 96.0% | 89 / 112 / 150 |
| Juneau (78) | **50 / 150** | 66.7% | 33.3% | 0% | 78.2% | 58 / 98 / 150 |

(Today both are a fixed 76.2 m and end mid-block every time.)

Why min 50 m, cap 150 m:
- **No minimum makes 9-22% of first missions under 40 m** (three or four panos), which is an early win but hardly
  real data. A 30 m minimum still leaves 2-12%. At 50 m there are none.
- **Median about 100 m** (87-116 m in most cities), against 76 m today: a little longer, and it ends at a corner
  65-88% of the time in grid cities.
- **A 150 m cap keeps the worst case at today's ordinary mission length.** A 200 m cap cuts mid-block ends by
  about 10 points but makes roughly one first mission in ten 200 m, 2.6x today's. For an early win the cap matters
  more than the last 10 points.
- **Most first missions are a single street** (62-96% at min 50). The rest crossed a short street first.
- If the early win matters more than data, **30 / 150** is the shorter alternative (median 67-99 m).

## Caveats

- **Dev database only.** Priorities are stale copies, so the start streets and the planner's jump pattern will
  differ on production. Seattle and Niteroi carry the weight; Goiania, Tel Aviv, Rio Linda, Laurens, Juneau have
  25-70 walks, and Tucson (5 walks) is left out of the tables as too small.
- **The replay walks each region as a fresh user would, start to finish.** It does not model which region a
  newcomer is assigned, the tutorial before the first mission, or other labelers changing priorities mid-walk.
- **Long-block cities fall back to mid-block far more often** (Rio Linda 36% of later missions, 52% of first ones).
  Any city like it will look closer to today's behavior than to Seattle's.
- **It is a model of the rule, not the implementation**; imagery gaps and pano positions are not in it.
