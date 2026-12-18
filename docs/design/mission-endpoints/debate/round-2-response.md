The stateless rewrite is a major improvement — dropping `planEnd`, `end_street_edge_id`, and Evolution 440 eliminates the worst split-brain and schema bugs, and the real `WalkPlanner.js` replay changes the evidence materially. Below: where I now agree, the objections that still hold (including two real bugs in the revised design), and direct answers to **(a)–(d)**.

---

## Where I now agree

- **Stateless lookahead over persisted ends:** Dropping `planEnd` and the schema migration completely resolves Objections 1 and 6's core races and `NULL` ambiguity.
- **`[0.5, 2.0]` over `[0.75, 1.25]` and region-wide fairness:** Your replay settles this. `[0.75, 1.25]` leaves 48–62% of later missions mid-block, whereas `[0.5, 2.0]` gets 93% street-end finishes in Seattle and cuts mid-mission jumps 5.6× (0.448 → 0.080), while region-walk means stay tight (151–179 m across all five cities). My claim of a 2.5× downtown-vs.-suburb region disparity was wrong. (Only minor caveat: *short* 3–5 mission mapathon sessions still see ~2× single-session spread from the 92–248 m p10–p90.)
- **Removing look-around auto-complete & replacing the 10 m window:** Dropping auto-complete on pan fixes the 4th-corner interruption and non-360° Mapillary. Moving to nearest-reachable-pano + `holdWalkUntil` fixes the 9-m-short trap (subject to the critical off-route link bug below).
- **Split arrival copy, mid-block staying distance-only, jump start at landing, non-color flags + `aria-live`, and dropping PR 3's server check:** All resolved.
- **`StreetSweep` at unlinked junctions (Objection 4):** Conceded that the user isn't permanently stranded. One UX tweak still worth making: if arrival fired > 25 m before the intersection ("imagery ends here"), jumping immediately on "Next mission" is cleaner than leaving them 30 m back on Street 1 with a green start flag 30 m ahead only for `StreetSweep` to teleport them on their first step anyway.

---

## Remaining & newly exposed objections (by severity)

### 1. [Critical] Nearest-reachable-pano can be permanently bypassed at 4-way / divided intersections — a real stuck state *(answers a)*
- **The bug:** Arrival requires *"no reachable pano (**linked**, or found by the walk's forward search) is nearer the end point than this one."* At an ordinary 4-way intersection or divided road where the street's GSV track passes 6–8 m off `intersection.geom` (e.g., an eastbound carriageway or offset T-junction), an **off-route linked pano** on the cross-street (or opposite carriageway) often sits 2–4 m from `intersection.geom` — closer than *any* pano on the user's straight-through route:
  1. User lands at Pano A (8 m west of centroid). Linked cross-street Pano C is 2 m away → **not arrived**.
  2. User presses spacebar / route-forward straight across to Pano B (8.5 m east of centroid). Pano C (2 m) and Pano A (8 m) are both nearer → **not arrived**.
  3. Next two forward steps take the user to 18 m, then 28 m east (> 25 m from end point).
  4. Because `#endStreet` was held waiting for `arrived`, the final street never hands over. `currentTask` stays stuck on Street 1, `getCurrentTaskDistance` stays capped at Street 1's length (`P < hi * T`), Backstop 2 never fires, and **the mission is permanently stuck** while the user walks down Street 2.
- **Do instead:** Only compare distance against **route-forward** panos (the street's forward search / links along the route, not off-route cross-street links), AND add a hard pass-through clause: if the labeler was within 25 m (or projects onto the street's end) and the next route-forward pano is *farther* from the end point — or a step moves them past the end onto the next street — trigger `arrived` immediately.

### 2. [Critical] Early server-side coverage credit + `hi * T` clamping still breaks reload/resume *(rebuts Objection 3 rebuttal & answers b)*
- **The bug:** Your rebuttal assumes *"a reload in the last stretch re-evaluates the same rule from the live plan."* It can't, because **the server already removed the last stretch from the live plan up to 55 m before the intersection**:
  1. Street 1 = 100 m (done). Street 2 = 120 m (final stretch, end at 220 m).
  2. User walks 70 m into Street 2 (`P = 170 m`, 50 m left; pano covers to 80 m → 40 m unseen ≤ 50 m and ≤ half of 120 m). Server marks Street 2's `audit_task` complete and persists `distance_progress = 170.0` against `distance_meters = 152.4` (allowed by the new `hi * distance` clamp).
  3. User reloads. Street 2 is **gone** from `/tasks`; `WalkPlanner` drops them at the start of Street 3.
  4. Now `distance_progress = 170.0 > distance_meters = 152.4` (`progress / distance = 1.12 > 0.999`!):
     - If Street 3 is 150 m (`170 + 150 = 320 > hi * T`), Backstop 1 sees `P > T` and fires **instant mission completion on page load** with 0 m walked on Street 3 and Street 2's intersection never visited.
     - If Street 3 is 100 m (`170 + 100 = 270 <= hi * T`), `P = 170` is already past `T` at the *start* of Street 3, yet the rule only checks "on arriving at a stop" — forcing the user to walk an entire extra 100 m street (270 m mission, 320 m actually walked!) even though stopping at 170 m was 100 m closer to `T`.
     - Meanwhile, every client/UI reader that still checks `mission.distance - mission.distanceProgress` (like `MinimapMissionProgress.missionFinish`, progress bars, or remaining-distance copy) sees `152.4 - 170 = -17.6 m` during any reload in the overshoot zone.
- **Do instead:** Either (1) keep the rule evaluated at *mission load* as well as at stops (if a reload drops the user at a stop with `P >= T`, evaluate stopping right there rather than forcing another street — though note that still skips the intersection if Street 2 vanished), or better, (2) fix the root cause for reloads by not auto-dropping a street from the current user's active mission resume until the mission finishes or the user leaves it. Also audit every UI reader of `mission.distanceProgress / mission.distance` to ensure it uses the live planned length (not `distance_meters`) when `distanceProgress > distance_meters`.

### 3. [High] Inverted "no orphan tail" clause and three stateless-rule edge cases *(answers a)*
- **Inverted orphan-tail logic:** Your spec says: *"Also end here if what would remain in the region after this stop is under `lo * T` (no orphan tail)."* That **creates** the orphan tail instead of preventing it! With 170 m left (150 m + 20 m), remaining = 20 m < 76.2 m — ending at 150 m leaves a 20 m final mission. You meant: **do NOT end here** if remaining `< lo * T` and `P + remaining <= hi * T` (walk on to absorb the tail), **and** unconditionally end if `remaining == 0` (even when `P < lo * T`, e.g., after giving up the last other street in the region for missing imagery!).
- **Penultimate-street 25 m handover race with replanning:** Because non-final streets keep the 25 m early handover, suppose Street 2 (`P = 140 m`) is followed by Street 3 (20 m, `P' = 160 m`), so Street 2 is *not* final and hands over 25 m early. If a mapathon priority update on that task POST replaces Street 3 with a jump or a 100 m street, Street 2 *should* have been the final street — but already handed over 25 m short of the intersection, recreating `[#4683](https://github.com/ProjectSidewalk/SidewalkWebpage/issues/4683)`.
- **Mid-stretch replan after `P > T`:** On a multi-edge stretch across a degree-2 pseudo-node (e.g., `70 + 180 + 40 = 290 m <= 304.8 m`), if a priority update or imagery give-up changes the continuation past `304.8 m` after the user already passed `T = 152.4 m` (say at `P = 220 m`), Backstop 1 (`P >= T` and stretch end `> hi * T`) snaps the mission complete instantly mid-block with no flag ever shown there.
- **Pseudo-node mid-block remnant of `[#4683](https://github.com/ProjectSidewalk/SidewalkWebpage/issues/4683)`:** On a mid-block fallback whose quota `T` lands 0–25 m past a degree-2 pseudo-node, the edge before the pseudo-node hands over 25 m early and jumps progress across `T` 20 m short of the flag.
- **Do instead:** Fix the orphan-tail sign and add an explicit `remaining == 0` completion rule; on a mid-stretch replan when `P` is already `> T`, end at the *current street's end* (if `<= hi * T`) rather than instantly mid-block; and consider tightening the 25 m handover on pseudo-node transitions too.

### 4. [Medium] Open question: "consume route-forward" vs. "exit-completes"
I agree with your reasoning against pure exit-completes: keeping the user on the end pano when the modal opens is essential to the maintainer's request. Keep **consume route-forward**, with three concrete fixes:
1. **Never complete on stepping backward > 25 m:** Your line *"leaving the zone by any means also completes"* means stepping 26 m **backward** onto the street you just audited to label a missed curb ramp pops Mission Complete (and teleports you away on the 39% jump cases!). Leaving backward onto the current street must revert `arrived -> ahead`; only leaving *forward / onto another street* should complete.
2. **Add an arrival grace window (~600–800 ms) on spacebar:** `holdWalkUntil` prevents outrunning the async lookup, not a user's rhythmic spacebar taps (`space... space... space`) firing 400 ms after landing and accidentally skipping the intersection.
3. **Transform the blue route-forward button visually into "Finish" on arrival** (and don't force a pending jump if the user hits `Esc`/close to finish labeling a corner): at a wide 6-lane intersection where the nearest pano is on the near crosswalk, clicking a button that still looks like a walk-forward arrow and getting a modal instead feels broken; relabeling it "Finish" makes the behavior obvious.

---

## Direct answers to (a)–(d)

- **(a) Is the stateless rule free of stuck states?**
  **No — two concrete ones:** (1) the off-route cross-street link bug in Objection 1 permanently freezes progress on the final street below `hi * T`; (2) if a user gives up remaining streets for missing imagery when `P < lo * T` and 0 m remains in the region, none of `P >= lo * T`, Backstop 1, or Backstop 2 triggers unless `remaining == 0` is an explicit unconditional completion condition. Fixing those two + the inverted orphan-tail clause makes it sound.

- **(b) Any remaining data-integrity hole in "clamp at `hi * distance`, write actual length on completion"?**
  **Yes — three:**
  1. **Lower-bound clamp invents distance:** Bounding `distance_meters` to `[lo, hi] * quota` on completion will *clamp up* a short mission that exhausted the region below `lo * T` (e.g., 60 m walked → stored as 76.2 m) or fail to save it. Allow `actualLength < lo * quota` whenever the region has no remaining walkable streets.
  2. **Overwriting `distance_meters` erases the quota & risks legacy queries:** Verify no SQL query, badge, or leaderboard groups by exact `distance_meters` (76.2 / 152.4) or sums `mission.distance_meters` for remaining region distance, and guard the completion write with `WHERE NOT completed` so a retried POST can't re-bound against the already-overwritten `distance_meters`.
  3. **Reload while `distance_progress > distance_meters`:** As traced in Objection 2, server-side early coverage credit + `progress > distance` breaks reload assumptions and any UI computing `distance - distanceProgress`.

- **(c) First two 76.2 m missions: keep `[0.5, 2.0]` or change the quota?**
  **Change the quota (or first-mission cap).** At 24–61% mid-block, roughly half of all first-time visitors won't see intersection-to-intersection missions during onboarding — they'll see an inconsistent mix of mid-block (no prompt) and intersection (with prompt) on their very first two missions. Raise the first two missions to **~100 m** (with `[0.5, 2.0]`, i.e., cap ~200 m) — or keep 100 m mid-block fallback while letting Mission 1–2 snap to the **first stop up to ~180 m** ("walk 1 block"). That stays a fast first win while dropping the mid-block rate sharply.

- **(d) Anything in the maintainer's request the revised design still fails?**
  1. **The "replace red with green" visual moment is largely invisible in Street View:** Because you arrive at the pano closest to the centroid (often within 2 m, where in-street flags `[PR #6228](https://github.com/ProjectSidewalk/SidewalkWebpage/pull/6228)` hide!) AND "Next mission" rotates the camera down the next street, the red-to-green flag swap happens underfoot or behind the camera — visible only on the 2D minimap. Decide upfront whether a brief in-view flag-flip animation (or minimap-only swap) meets what Jon pictures.
  2. **Nearly 4 in 10 Seattle missions (22–39% across cities) jump instead of staying in place:** Moving those jumps out of mid-mission is strictly a win, but make sure Jon sees that headline number — the jump-modal transition isn't a rare fallback, it's a primary flow.
  3. **First-mission mid-block rate (24–61%)** undermines "start and end at intersections" right during a new visitor's first impression (see c).
