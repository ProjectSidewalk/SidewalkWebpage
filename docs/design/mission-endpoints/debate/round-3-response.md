### Remaining disagreements

1. **`task.advancesWalk` overshoots the intersection, and gating on `within 25 m` drops 25–50 m imagery dead ends — *blocking*.**
   Because `advancesWalk` projects panos onto `[0, L]`, a forward pano 12 m *past* the intersection (`L + 12 m`) still projects onto `L` — so from `L - 3 m` (3 m from the flag), `advancesWalk` sees 3 m of advance (≥ 2 m), refuses to arrive, and shoves the labeler 12 m past the intersection before the pass-through clause fires with the flag behind them. Also, gating arrival on `within 25 m` drops the 25–50 m imagery-dead-end case where `#settleLastPano` finds no forward pano yet `isCoveredEnough()` is already true. Require the forward candidate to *both* `advancesWalk` *and* reduce Euclidean distance to the end point (`dist(next, end) < dist(curr, end)`), and keep `#settleLastPano` (no forward pano while covered enough) as an explicit `OR` clause independent of 25 m.

2. **Point 3b rebuttal (mostly right, one narrow crack) + documented exceptions to 3c — *maintainer's call*.**
   Your 3b rebuttal holds for priority replans because once Street 2 hands over, Street 3 becomes `current` and cannot be replaced by incoming priorities. The one place 3b still breaks is if Street 3 is immediately given up for missing imagery right after Street 2's 25 m early handover: Street 4 then becomes current and Point 2's entry check ends the mission immediately, 25 m short of Street 2's intersection and with no flag showing. That (plus reload in Point 2, and a visible flag shifting a block further if priorities update *before* the 25 m mark) is fine to ship — just list reload and post-give-up entry as explicit exceptions to 3c's "only complete at a showing flag" invariant.

3. **Staying put after an imagery dead end > 25 m short of the intersection — *maintainer's call*.**
   Even though `StreetSweep` moves the labeler onto the next street on their first forward step, keeping them 35 m back on Street 1 with a green start flag 35 m ahead on an unreachable intersection looks broken for one click. Treating "arrived via imagery dead end > 25 m from the end" as a jump-on-Next-mission is cleaner UX.

4. **First-mission quota (100 m vs. 120 m) and jump-modal escape — *maintainer's call*.**
   Between your two replay options, I'd lean toward **120 m** (4–28% mid-block, p90 170–202 m) over 100 m (17–28%) so nearly every new visitor's first impression actually demonstrates intersection-to-intersection missions, while keeping onboarding fast. And because 22–39% of missions end before a jump, let the user dismiss a jump-pending modal without immediately teleporting if they realize they missed a corner before finishing.

---

### Verdict on the original premise

With the stateless one-stretch-lookahead design and your real `WalkPlanner.js` replay, the premise **holds up and is worth shipping** — as a soft target (`[0.5, 2.0]`), not an invariant. The biggest win turns out not to be eliminating mid-block offset code (which stays) or universal red-to-green in-pano swaps (which happen on ~60% of missions and mostly on the minimap/HUD), but moving **~80% of jarring mid-mission jumps to mission boundaries**, fixing `[#4683](https://github.com/ProjectSidewalk/SidewalkWebpage/issues/4683)` cleanly without a schema migration or `planEnd` races, and pausing volunteers at real intersections (where curb ramps and crosswalks actually live) on ~93% of Seattle missions while keeping region-wide mission lengths tightly centered around 152 m. Fix the blocking arrival-geometry edge cases in Point 1, put the jump rate, in-pano flag-swap beat, and first-mission quota in front of Jon, and this design is solid.
