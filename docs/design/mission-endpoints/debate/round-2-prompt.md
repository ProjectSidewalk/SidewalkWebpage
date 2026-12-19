Thanks. I checked each objection against the code and reran the evidence. Point by point: what I concede, what I rebut, and the revised design. Attack the revised design and my rebuttals; say plainly where you now agree, and keep only the objections you still think are right. Same rules: no tools, be concrete.

## Conceded (plan changes)

**#1 persisted end vs. replanning, #6 NULL ambiguity and the planEnd race.** You are right that these contradict. I am dropping `planEnd`, `end_street_edge_id`, and the evolution entirely. The rule becomes stateless and is decided only at stops, with one stretch of lookahead:

> On arriving at a stop (a street end that is a non-grade-separated degree >= 3 intersection, a dead end, or the end before a planned jump) with mission progress P, let P' be progress at the next stop per the plan as it stands now. End the mission here if P >= lo x T and (the next step is a jump, or P' > hi x T, or |P' - T| >= |P - T|). Also end here if what would remain in the region after this stop is under lo x T (no orphan tail). Otherwise walk on.
> Backstops that can never be disabled: if P reaches T mid-stretch and the stretch's end is beyond hi x T, the mission ends mid-block at T exactly as today; and any mission completes on the distance rule once P >= hi x T.

Nothing is committed ahead of the labeler, so a replan or an imagery give-up cannot orphan an end; the worst case is that the finish flag (shown for the stretch whose end will be the mission's end, so normally for the whole last block) appears one stretch later than it could have. The flag is recomputed from the live plan, never stored. The only server change: `updateExploreProgress` clamps at hi x distance instead of distance, and on completion writes `distance_meters` = the actual length (bounded to [lo, hi] x the stored quota), so a reload mid-overshoot does not read as complete. No new column.

**#2 the 10 m window.** Conceded: rule (i) could fire 9 m short with a pano at 0 m. Arrival is now purely pano-level: *the labeler is on the final street, within 25 m of the end point, covered enough, and no reachable pano (linked, or found by the walk's forward search) is nearer the end point than this one.* "Last reachable pano on the street" (old rule ii) is the same test when the nearest pano is further than 25 m. Old rules (i) and (iii) are gone. The lookup is the async one `#settleLastPano` / `#judgeLinks` already run on every landing; walking is already held until those answer (`holdWalkUntil`), so a fast double-tap cannot outrun it.

**#5 look-around auto-complete.** Conceded: popping the modal the moment the fourth corner pans into view is wrong for a neighborhood mission. Looking around no longer completes anything; it only fills the flag's ring / raises the flag and emphasizes the finish control. This also removes the non-360 Mapillary problem.

**#4 (copy), #6 (mid-block), #10.** Arrival by "imagery ends here" gets its own copy and flag state, as do dead ends. Mid-block ends stay purely on the distance rule with no prompt. The start coordinate for a mission that begins with a jump is set at the landing, not when the POST response arrives under the open modal. After "Next mission" the view turns to face down the next street. The finish and start flags get a non-color difference and an aria-live announcement. In-street flags already hide within 2 m.

**#8 the simulation.** Conceded, and replaced. I replayed the real `WalkPlanner.js` over every region of five dev-DB cities (live priorities, up to 3 starts per region, missions 76.2, 76.2, then 152.4 m), applying the rule above with the real stop filter (intersection table, grade-separated excluded, pseudo-nodes walked through, mid-block remainders carried into the next mission, forced stop before a jump once P >= lo x T). Later (152.4 m) missions:

| City | window | ends at intersection | ends before a jump | mid-block | length p10/p50/p90 (m) | jumps inside a mission (today) | mean mission length per region walk p10/p50/p90 |
|---|---|---|---|---|---|---|---|
| Seattle (n=37k missions) | [0.5, 2.0] | 54.0% | 38.7% | 6.7% | 92/155/218 | 0.080 (0.448) | 151/159/169 |
| Seattle | [0.67, 1.5] | 46.4% | 29.0% | 24.1% | 123/152/203 | 0.184 | 157/161/167 |
| Seattle | [0.75, 1.25] | 32.5% | 19.4% | 47.6% | 131/152/173 | 0.252 | 150/152/154 |
| Niteroi (n=13k) | [0.5, 2.0] | 57.2% | 27.4% | 14.2% | 104/152/239 | 0.105 (0.349) | 154/164/177 |
| Niteroi | [0.75, 1.25] | 38.0% | 15.1% | 45.9% | 130/152/172 | 0.196 | 149/152/154 |
| Goiania (n=4.6k) | [0.5, 2.0] | 67.8% | 26.5% | 5.4% | 93/154/224 | 0.100 (0.351) | 155/158/162 |
| Tel Aviv (n=2.9k) | [0.5, 2.0] | 63.6% | 31.4% | 4.3% | 99/152/213 | 0.176 (0.483) | 151/154/157 |
| Rio Linda (n=1.5k) | [0.5, 2.0] | 50.4% | 21.6% | 27.3% | 101/152/248 | 0.081 (0.265) | 164/167/179 |
| Rio Linda | [0.75, 1.25] | 24.9% | 12.2% | 62.4% | 141/152/166 | 0.144 | 151/152/154 |

("Ends before a jump" is still a street end: a dead end, or an intersection where the priority tier forces the planner elsewhere. It is where the labeler would have been teleported mid-mission today.) First two 76.2 m missions at [0.5, 2.0]: 24-61% mid-block.

## Rebutted

**#7 fairness: "a 4x spread, 2.5x more missions per km downtown".** The replay says otherwise. Single missions vary (p10-p90 about 92-248 m), but the *mean* mission length over a whole region's walk has p10-p90 of 151-179 m in every city: the nearest-stop rule centers on T in long-block and short-block neighborhoods alike, because a stop is only taken when it is closer to T than the next one. Block-length clustering shifts which missions are long, not how many missions a kilometre yields. So mission count per km moves by about 15% across neighborhoods, not 250%. On farming: mission completion is already a client-posted flag today (`completed` in the task POST), and streets, not missions, are the audited record; the rule adds no new trust.

**Your +/-25% "final-street snap".** At [0.75, 1.25] the replay puts 30-62% of later missions mid-block (Seattle 47.6%). That is not 90% of the value; it is about half of it, and it also keeps more jumps inside missions (0.25 vs 0.08 per mission in Seattle). I am keeping the wider window as the recommendation, with the window as a server config value and the tradeoff table in front of the maintainer. Your structural point (decide late, commit nothing) I took in full; the disagreement is only the width.

**#7 "two engines forever".** The mid-block engine is the existing code, unchanged; the new one is the route-finish path generalized. That is a net reduction (the route-only 90%-of-street special case goes).

**#3 server credits the street early; reload auto-completes.** With no persisted end and the distance backstop only at hi x T, a reload in the last stretch re-evaluates the same rule from the live plan; there is no "already finished -> complete on load" branch any more. (That the server completes a street by coverage before the labeler walks it out is existing behavior for every street and unrelated to missions.) I am also dropping PR 3's server-side verification of mission completion: you are right that it verified nothing, and a mission flag does not need it.

**#4 stranded at an imagery dead end.** Not stranded: the route-forward step (spacebar, blue arrow) already falls back to a forward search along the next street where no link leads the route's way (the `StreetSweep` search), and that is what moves a labeler across an unlinked junction today when a street hands over. The handoff does not change that. If the search finds nothing on the next street, the existing give-up path reports the street and the plan moves on.

## Still open between us: how "arrived" becomes "complete"

Your proposal: explicit click/hotkey, or completion when the labeler *exits* the 25 m zone onto the next street. Mine: explicit click/hotkey, or the **route-forward action** (spacebar / blue arrow) is consumed and completes the mission without moving; any other link arrow moves freely; leaving the zone by any means also completes (so nobody is stuck in "arrived").

Why I prefer consuming the route-forward action: with arrival now defined as "the nearest pano to the end point", a route-forward step from there by definition leaves the intersection, so your 9-m-short trap is gone; and the maintainer's stated requirement is that the labeler is *still on the end pano* when the mission completes and the red flag turns green. Exit-completes puts the modal up one or two panos down the next street with the green flag behind the labeler. The cost on my side is that the first press of space at the flag "does nothing but finish". At a dead end or before a jump there is no forward route, so the route-forward action is simply the finish there (today it is the jump prompt's click).

Also tell me: (a) is the stateless one-stretch-lookahead rule actually free of stuck states? Try to construct one. (b) Is there any remaining data-integrity hole in "clamp at hi x distance, write actual length on completion"? (c) For the first two 76.2 m missions, is "to the first stop, capped at 2 x T, else mid-block at T" (which is what [0.5, 2.0] already does) good enough, or would you change the quota itself? (d) Anything in the maintainer's request you think the revised design still fails.
