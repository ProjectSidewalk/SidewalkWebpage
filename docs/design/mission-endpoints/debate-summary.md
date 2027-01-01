# Debate summary: Fable 5.2 vs. Gemini Neon (gemini-4-neon-xhigh, via agy)

Three rounds, one conversation (`e5aaf715-1a55-4006-87bc-63fcbfd930db`). Prompts and replies:
`round-N-prompt.md` / `round-N-response.md`. Neon saw only the plan text and short quotes of tracked code. Every
Neon claim below that changed the plan was checked against the code or the replay first.

Outcome in one line: Neon ended by endorsing the premise as a soft target, after its objections removed the schema
change, the persisted end, the look-around auto-complete and the 10 m window from plan v1.

## Conceded to Neon (the plan changed)

| # | Neon's objection | Response | Result |
|---|---|---|---|
| 1 | Storing the mission's end street contradicts replanning: a replan or imagery give-up orphans it and the mission can never complete. | True; v1 said both "persist" and "recompute on replan". Rule made stateless: decided at each stop, one stretch ahead, with distance backstops that cannot be turned off. | Conceded. Evolution 440 and `planEnd` dropped. |
| 2 | The 10 m arrival window fires 9 m short of an intersection that has a pano at 0 m, and consuming the forward press then traps the labeler there. | True. Arrival is now pano-level: nothing route-forward gets closer. | Conceded. |
| 3 | Look-around auto-complete pops the modal as the fourth corner pans into view, and is impossible on non-360 Mapillary images. | True for a neighborhood mission. Looking around now only gives feedback. | Conceded. |
| 4 | `NULL` end meant three things; a separate `planEnd` POST races with progress POSTs. | Moot once nothing is persisted. | Conceded. |
| 5 | The iid simulation ignored the stop filter, mid-block carry-over, spatial clustering, and gave jumps no preference although the prose said it did. | True. Replaced by a replay of the real `WalkPlanner.js` on every region of five cities. | Conceded; the replay then refuted two of Neon's own claims (below). |
| 6 | (Round 2) "Nearest pano to the centroid" can be bypassed for good when a cross-street link sits nearer the centroid: the street never hands over and the mission is stuck. | Valid stuck state. Only route-forward candidates count, plus a pass-through clause. | Conceded. |
| 7 | (Round 3) `advancesWalk` projects a pano 12 m past the intersection onto the street's end, so it "advances" and the labeler is pushed past the flag; and a 25 m gate drops imagery dead ends 25-50 m short. | Verified in `Task.js:470-479`. Candidate must advance along the street and reduce straight-line distance to the end point; "imagery ends here" is its own clause with no 25 m gate. | Conceded. |
| 8 | (Round 2) The orphan-tail clause was written backwards. | True, a wording error. Fixed. | Conceded. |
| 9 | (Round 2) A replan after progress passed the quota completes the mission instantly, mid-block, with no flag; a 25 m handover across a pseudo-node finishes a mid-block mission short. | True. New principle: a mission completes only by arriving at a showing flag; mid-block flags complete by position. | Conceded. |
| 10 | "Leaving the zone by any means completes" would finish the mission when the labeler steps back to fix a missed label. | True. Stepping back reverts to "ahead". | Conceded. |
| 11 | A rhythmic spacebar finishes the mission 400 ms after arriving; an arrow that looks like "walk" but finishes feels broken. | Accepted: about 700 ms grace; the arrow becomes a Finish control. | Conceded. |
| 12 | Clamping the stored length up to 0.5x the quota invents distance when a region runs out; a retried POST could re-bound. | Accepted: no lower bound; write guarded by `NOT completed`. | Conceded. |
| 13 | Smaller items: separate wording for dead ends and "imagery ends"; start coordinate must not be set under the open modal before a jump; turn the view down the next street; flags need a non-colour difference and an announcement; centroid can be far from the street end at doubled intersections. | All accepted. | Conceded. |
| 14 | PR 3's server check of mission completion verified nothing (coverage credits a street up to about 50 m early; the other branch trusted the client). | True. PR 3 dropped; mission completion stays a client flag as it is today. | Conceded. |

## Rebutted (Neon accepted)

| # | Neon's objection | Response | Result |
|---|---|---|---|
| 15 | A 4x length spread means 2.5x more missions per km downtown than in long-block neighborhoods. | Replay: mean mission length over a region's walk has p10-p90 of 151-179 m in every city. The nearest-stop rule centers on the quota. | Rebutted; Neon: "my claim was wrong". It keeps a minor caveat: a short 3-5 mission session still sees about 2x spread. |
| 16 | Snap only on the final street within about 25% of the quota gets 90% of the value. | Replay at [0.75, 1.25]: 30-62% of missions mid-block and three times the jumps inside missions. | Rebutted; Neon now prefers [0.5, 2.0]. Its structural point (decide late, store nothing) was adopted. |
| 17 | An imagery dead end plus stay-in-place strands the labeler. | The route-forward step already falls back to a forward search along the next street (`StreetSweep`); that is how unlinked junctions are crossed today. | Rebutted on stranding; Neon keeps a UX preference (unresolved 3 below). |
| 18 | A penultimate street hands over 25 m early, then a replan makes it the final one. | A replan starts from the current street, and after handover the next street is current. | Rebutted for replans. Neon found one crack: the next street is given up for imagery at once. Listed as a documented exception. |
| 19 | Two completion engines forever. | The mid-block engine is the existing code; the new one generalizes the route finish and deletes a special case. | Neon dropped it, and correctly notes the offset arithmetic stays (v1 overclaimed; fixed in the final plan). |

## Unresolved, for Jon

1. **How "arrived" becomes "complete".** Neon first wanted explicit Finish or completion on *exiting* the
   intersection; Fable wanted the forward press consumed so the labeler is still on the end pano. Neon came round to
   consuming the forward press, with the grace period and Finish control. Still Jon's call whether a forward press
   should finish at all, or only an explicit Finish (decision 2).
2. **First-mission quota.** Fable offers 76 / 100 / 120 m with the measured mid-block rates; Neon leans 120 m so a
   first-time visitor nearly always sees an intersection-to-intersection mission. Fable has no strong preference
   between 100 and 120 (decision 3).
3. **Imagery ends more than 25 m short of the intersection.** Neon: jump on "Next mission", since a green flag 35 m
   ahead that the labeler cannot stand at looks broken. Fable: staying put is consistent and the first forward step
   crosses anyway. Either is defensible (decision 6).
4. **Reload after the server credits the last street by coverage.** Neon wants the street kept resumable until the
   mission finishes. Fable agrees it is a real gap but it is existing resume behavior for every street, and changing
   it is a separate change. Listed as a known gap.
5. **Intermediate intersections.** Neon suggests tightening the 25 m handover on every street. Fable keeps it out of
   scope: 25 m is the navigation search radius and changing it affects all walking. Follow-up.

## Not verified
- That a street complete by coverage is never handed back on resume (Neon's reload trace assumes it; the plan treats
  it as true, the conservative reading).
- The "Other" street ends (1.6-4.3%).
- Nothing was run in a browser; the replay is a model of the rule, not the implementation.
