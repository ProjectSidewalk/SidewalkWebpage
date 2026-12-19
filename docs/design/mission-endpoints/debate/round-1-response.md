Here is an adversarial review of **Mission end points: plan v1**, ranked by severity, followed by a simpler design that captures ~90% of the value and the parts of the plan worth keeping.

---

## Critical Objections (will ship stuck missions, stranded users, or broken data)

### 1. Persisted `end_street_edge_id` collides with dynamic walk-planner replanning *(Handoff & Data Integrity)*
- **The hole:** Section C persists `end_street_edge_id` on the mission "so the finish flag does not move if a replan reorders streets," while Section D (PR 2) re-runs `MissionEnd.js` "when a mission starts **or the plan changes**." Those directly contradict each other, and neither works as designed:
  - **If `end_street_edge_id` stays fixed:** During a mapathon, priorities arrive on *every* task POST and the client replans whenever another student audits a street or the user gives up a street for missing imagery. If the walk planner routes away from `end_street_edge_id` (or the user gives up `end_street_edge_id` itself via `wasGivenUpOnImagery()`), the `> 0.999` distance threshold is disabled for street-end missions — **the mission can never complete**, even if the user walks 500 m on other streets.
  - **If `planEnd` mutates on replan:** The finish flag jumps mid-mission, can shrink `distance_meters` below already-persisted `distance_progress`, or fail `planEnd`'s `planned >= lo * target` check when giving up a street leaves < 76.2 m walkable in the region.
- **Who gets hurt:** Mapathon students (constant concurrent priority shifts) and anyone hitting missing imagery.
- **Do instead:** Either don't pre-commit `end_street_edge_id` multiple streets ahead (snap only on the final street — see *Simpler 90% Design*), or pin the current mission's ordered street list in the walk planner so priority updates only reorder streets *after* the active mission, with an explicit imagery-give-up escape hatch that allows `planned < lo * target` when no other street is left.

### 2. Rule (i)'s 10 m window + "forward step completes without moving" traps users 10 m short of the intersection *(End-Point Detection & UX)*
- **The hole:** With ~10 m GSV spacing (10–15 m Mapillary), a pano 9 m before the street end fires Rule (i) → `arrived`, even when another linked pano sits at 0 m right inside the intersection. The user sees the red flag 9–15 m *ahead* at the actual crosswalks (where the curb ramps are) and clicks forward to walk up to it. `NavigationService` intercepts that forward click as "Tried to walk on," refuses to move, and completes the mission 9 m short of the intersection. On "Next mission," the red flag 9 m *in front* of them turns green. Worse, users who double-click or tap forward rhythmically down a block will land at 9 m on click 1 and accidentally fire completion on click 2 (~0.3 s later) before noticing the prompt. This recreates `[#4683](https://github.com/ProjectSidewalk/SidewalkWebpage/issues/4683)` at 10 m instead of 25 m and actively blocks users from stepping into intersections to see cross-street curb ramps.
- **Who gets hurt:** Careful labelers trying to inspect all four corners, and fast/keyboard walkers.
- **Do instead:** Replace "within 10 m" with **"closest reachable on-street pano to the end point (within ~15 m)"**: if a linked pano closer to the end point exists (0 m vs. 9 m), stay `ahead` and let the user step into the intersection. Never swallow the very first forward click after arrival — let users move freely inside the 25 m intersection zone and complete only on explicit confirmation or when they actually *exit* the intersection onto the next street.

### 3. Server-side coverage credits the final street up to 55 m early — breaking reload and hollowing out PR 3 *(Data Integrity & Crediting)*
- **The hole:** Server-side credit marks a street complete once the unseen stretch is `<= 50 m` and `<= 50%` of street length, with each pano covering 10 m ahead. On a 120 m street, landing at 65 m covers 0–75 m (45 m unseen ≤ 50 m and ≤ 60 m), so **the server already marks the final street's `audit_task` complete 55 m before the intersection**.
  - **Reload bug:** Section B keeps the `> 0.999` threshold "for a reload that finds the final street already finished server-side." Anyone who refreshes or resumes anywhere in the last 55 m (including *while in `arrived` state*!) gets the street treated as already done and the mission auto-completes on load without ever reaching or finishing the intersection.
  - **PR 3 bypass:** PR 3 accepts `completed` if "the end street's `audit_task` is complete by coverage, **or** progress >= distance." That passes 55 m early on coverage, *and* the `or progress >= distance` branch trusts client-reported `distanceProgress`, completely defeating server-side enforcement.
- **Who gets hurt:** Users who refresh/resume near a mission end; data quality on intersection curb ramps; leaderboard integrity.
- **Do instead:** Keep the active mission's `end_street_edge_id` resumable until arrival/completion even after 50 m coverage credit triggers (don't auto-complete on reload unless a pano actually reached the end zone). In PR 3, drop `or progress >= distance` for street-end missions and require server-verified pano arrival at `end_street_end` (or logged dead-end settlement) alongside task coverage.

### 4. Rule (ii) (imagery dead-end) + "stay in place" strands users on pano-disconnected intersections *(End-Point Detection & Handoff)*
- **The hole:** Suppose imagery on Street 1 ends 30 m before the intersection (still `isCoveredEnough()` on a ≥ 60 m street). Rule (ii) (`#settleLastPano`) fires `arrived` while the red flag sits 30 m ahead at the intersection and the compass falsely says *"You reached the flag. Look around and label this intersection to finish."* Then Section C decides stay-in-place vs. jump purely by whether Street 2 joins topologically in the road graph. Because Street 2 shares the node, "Next mission" keeps the user on Street 1's dead-end pano (where `#settleLastPano` just proved no pano further down the street is reachable!) and turns the unreachable flag 30 m away green — stranding the user with no link into Street 2. The exact same failure hits unlinked GSV captures across divided roads and separate Mapillary/Panoramax sequences.
- **Who gets hurt:** Users on Mapillary, Panoramax, and Infra3D, and GSV users hitting coverage breaks at intersections.
- **Do instead:** Gate stay-in-place on **pano reachability** onto the next street, not just road-graph adjacency. If arrival fired via Rule (ii) or the current pano has no navigable link/proximity to the next street's entry, trigger the jump-as-transition flow and show non-intersection arrival copy ("Imagery ends here...").

### 5. 90% look-around auto-complete interrupts labeling mid-intersection and fails on non-360° Mapillary imagery *(End-Point Detection & UX)*
- **The hole:** Completing on the **first** of `{90% viewed, click, step forward}` punishes thorough labeling. A volunteer arrives at a 4-way corner, labels corners 1–3, and pans onto corner 4 — crossing 90% horizontal FOV *the instant corner 4 enters view*. The Mission Complete modal pops up right in their face before they can place corner 4's labels. Worse, if the next street is a planned jump (or region end), clicking "Next mission" teleports them away before they can label corner 4. Separately, **Mapillary includes non-360° images** where viewing 90% of 360° is impossible; the plan never mentions them. Finally, a route-finale gate designed to fire *once* per multi-block route becomes naggy when repeated every ~150 m in Explore.
- **Who gets hurt:** Careful volunteers (interrupted mid-labeling), Mapillary users on non-360° imagery, power users.
- **Do instead:** Do not auto-pop the modal solely from panning. Show a clear, non-blocking finish button/hotkey once arrived (optionally highlighting it after the user looks around, measured against the pano's *actual available FOV*, not hardcoded 360°), and complete on explicit click/hotkey or when exiting the intersection onto the next street.

---

## High Objections (flawed premise economics, broken schema/races, biased simulation)

### 6. Evolution 440 overloads `NULL` for three states, `planEnd` races with progress POSTs, and PR 1 breaks on reload *(Data Integrity)*
- **The hole:**
  - **Three-way `NULL` ambiguity:** `end_street_edge_id IS NULL` means (a) a brand-new mission before `planEnd` runs, (b) a planned mid-block fallback, and (c) a legacy pre-migration mission. Reloading a mid-block mission makes the client think it's unplanned, re-run `MissionEnd.js`, and move the flag mid-mission.
  - **Async `planEnd` race:** `Form.js` receives Mission N+1 from the server (`distance_meters = 152.4`, `end_street_edge_id = NULL`), then the client fires a separate `planEnd` POST. Fast walking, a dropped request, closing the tab on the modal, or two open tabs causes `MissionTable.updateExploreProgress` to clamp against the un-resized `152.4 m` and desync client/server state. Client `turf.length` vs. server PostGIS spheroid differences can also trigger spurious 400s right at the `lo`/`hi` boundary.
  - **PR 1 reload & mid-block contradiction:** PR 1 has no schema; during the ≤ 25 m overshoot, `Form.js` caps `distanceProgress` at `target`, so on reload `distanceProgress == distance_meters` and `remainingKm == 0`. Section B also contradicts itself on mid-block ends: it defines a `flag - 5 m` arrival state while keeping the `> 0.999` threshold (completing at `flag - 5 m` leaves `progress < distance`, conflicting with PR 3), and PR 1 adds only *one* i18n string ("label this intersection") even for mid-block and dead-end stops.
- **Who gets hurt:** Users on flaky networks, multi-tab power users, anyone reloading mid-mission, and all mid-block fallback users.
- **Do instead:** Add an explicit `end_kind` column (`unplanned | intersection | dead_end | mid_block`), send the next mission's plan **inside the completion POST** (or guard `planEnd` with `WHERE end_kind = 'unplanned'` and a small metric tolerance), keep mid-block missions purely on the distance rule (no mid-block look-around prompt), and add distinct i18n copy for dead ends vs. intersections.

### 7. The premise doesn't actually remove the bug class or offset code — and a 4× length spread breaks fairness & onboarding *(Premise & Motivation)*
- **The hole:**
  - **More code, not less:** Section A claims intersection-ending "removes the bug class" and eliminates mid-block offset arithmetic (`MissionContainer.js:153-159`, `:177-183`, `:219-225`). Because mid-block fallbacks remain (18% in Rio Linda at 152 m; 13–43% on 76.2 m missions), you must maintain **both** completion engines forever — and the mid-block path will rot silently in Seattle (4.4%) while breaking in suburban/rural cities.
  - **4× mission-length spread breaks badges/leaderboards:** At `[0.5, 2.0]`, missions range from 76 m to 305 m. Because block length is spatially clustered, this doesn't average out in a mapathon: a student on 85 m downtown blocks completes **2.5× more missions** per km than a classmate on 240 m suburban blocks. Worse, client-controlled `planEnd` lets a trivial client tweak halve every mission to `0.5 * T` for 2× badge/leaderboard farming.
  - **Onboarding damage:** The first two 76.2 m missions exist as quick wins for first-time visitors, yet 76.2 m is shorter than a single median block in Seattle (99 m) and Rio Linda (109 m). Under `[0.5, 2.0]`, onboarding either falls back to mid-block 13–43% of the time or stretches to 152 m (2× as long), hurting first-session completion.
  - **UI honesty & downstream readers:** Showing erratic resized numbers ("280 ft", then "960 ft") looks broken without block/landmark framing; saying "about 500 ft" for a 980 ft mission feels dishonest. The plan also assumes only `updateExploreProgress` reads `mission.distance_meters` without checking analytics, badges, or remaining-region calculations.
- **Who gets hurt:** First-time visitors, mapathon students competing on mission count, and maintainers supporting two parallel mission systems.
- **Do instead:** Decouple badges/leaderboards from raw mission count (use audited distance or streets audited) before allowing wide length variance; narrow `[lo, hi]` (e.g., `[0.7, 1.35]`) or use the simpler final-street snap below; and replace the first two 76.2 m missions with **"1 block (to the next intersection, capped at ~150 m)"** so onboarding is consistently coherent.

### 8. The simulation (`sim.py`) systematically overstates snap rates and contradicts Section C's jump rule *(Flaws in Evidence)*
- **The hole:** Four concrete flaws make the Section A table too optimistic:
  1. **Ignores its own stop filter:** `sim.py` allows stopping after every raw `street_edge`, ignoring degree-2 pseudo-nodes (2.3–5.8%) and grade-separated / unexplained "Other" ends (up to 4.3% in Goiania) that the sizing rule walks through — concatenating edges into longer blocks.
  2. **Misses mid-block continuation chains (length bias):** Every trial starts fresh at `P = 0.0` (an intersection) and draws uniformly by street *count*. In reality, a 600 m arterial produces 3 consecutive mid-block missions, not 1 failed trial; starting mid-street on the remainder changes the distribution substantially in heavy-tailed cities like Rio Linda.
  3. **IID draws erase spatial autocorrelation:** Contiguous suburban neighborhoods have runs of 200–350 m blocks (near-0% snap rate or all ~250 m missions), while downtown grids have runs of 70–90 m blocks. City-wide p10–p90 hides huge per-neighborhood disparity.
  4. **Prose vs. algorithm contradiction on jumps:** Section C says the sizing rule "prefers to end a mission *at* a forced jump once at least `lo * T` is walked," yet **neither the stated sizing rule nor `sim.py` gives jumps any preference** (if Street 1 = 80 m + jump and Street 2 = 70 m, `|150 - 152.4| < |80 - 152.4|`, so the rule puts the jump mid-mission!). If you *do* force-stop at jumps, fragmented mapathon neighborhoods collapse toward `lo * T` (76 m) missions.
- **Who gets hurt:** Maintainer choosing `lo`/`hi`, onboarding sizing, and PR 2 scope from overstated numbers.
- **Do instead:** Replay the **actual deterministic walk planner** on real regions across all 6 dev-DB cities (filtering pseudo-nodes/grade-separated nodes, carrying mid-block remainders forward, and simulating concurrent mapathon fragmentation), and report *per-neighborhood* mission-length spread alongside city-wide medians.

---

## Medium Objections (real edge cases, UX friction, missing requirements)

### 9. "Forward step along the route" is ambiguous at turns/dead ends, and keeping 25 m on non-final streets leaves intermediate intersections broken *(Detection & Handoff)*
- **The hole:**
  - At a 90° turn onto the next street, stepping into the cross-street to inspect a corner *is* stepping along the route — colliding with "sideways steps inside the intersection keep the arrived state." At dead ends and forced jumps, there is no continuing route at all, so the forward-step trigger can never fire.
  - Keeping the 25 m handover on non-final streets means intermediate intersections inside a 2–3 street mission still hand over 2–3 panos early, jumping the progress bar by 25 m mid-block (including *before* degree-2 pseudo-nodes on mid-block fallbacks) and de-emphasizing intermediate intersections' curb ramps.
  - Rule (iii) ("projects onto street end and within 25 m of end point") can trigger prematurely on curved streets, acute junctions, or drifted Mapillary GPS. Table 1 never defines **"Other"** (up to 4.3% in Goiania), and the plan ignores **doubled intersections** on divided boulevards (`[#5095](https://github.com/ProjectSidewalk/SidewalkWebpage/issues/5095)`, `[#5245](https://github.com/ProjectSidewalk/SidewalkWebpage/issues/5245)`), where `intersection.geom` can sit 15–25 m away from the street edge's actual end coordinate.
- **Who gets hurt:** Users auditing turning routes, divided arterials, and Mapillary cities.
- **Do instead:** Define intersection-zone exit geometrically (leaving a ~25 m zone *onto* the next street) rather than by click direction; investigate tightening street handover on *all* streets (now that `[#4640](https://github.com/ProjectSidewalk/SidewalkWebpage/issues/4640)` / `[#5733](https://github.com/ProjectSidewalk/SidewalkWebpage/issues/5733)` decoupled credit from 25 m); document "Other" ends; and fall back to the street's own end coordinate whenever `intersection.geom` is > ~15 m away.

### 10. Missing UX/a11y/operational details: flag-under-feet, camera orientation, colorblindness, orphan tails, modal timing, billing *(Handoff, UX & Missing)*
- **Flag underfoot & camera spin:** Standing *on* the centroid puts an in-street flag (`[PR #6228](https://github.com/ProjectSidewalk/SidewalkWebpage/pull/6228)`) 0–2 m from the camera (clipped, underfoot, or blocking curb-ramp clicks). After panning 90% to finish, the user may be facing backward down the completed street — the plan doesn't say whether "Next mission" rotates POV toward the new street (disorienting if not).
- **Red-to-green a11y bug:** Relying on red → green to signal finish → start fails ~8% of male users with red-green color vision deficiency; keyboard-only navigation for arrival/completion is also unaddressed.
- **Orphan region tails:** With 170 m left in a region (150 m + 20 m), the sizing rule stops at 150 m (`|150 - 152.4| < |170 - 152.4|`), stranding an absurd 20 m (1-pano) final mission.
- **Modal/POST ordering on jumps:** Because Mission N+1 is returned inside `Form.js`'s completion POST *while the modal is still open*, `MissionContainer.setCurrentMission` must not snap the pre-jump pano onto the jumped-to street before the user clicks "Next mission" (or if they reload while the modal is open).
- **GSV billing & async `#settleLastPano`:** Walking an extra 15 m to the end on dead ends/jumps adds 1–2 billable GSV panos per such mission (minor, since continuing streets would walk them next mission anyway), and if `#settleLastPano` is async on every final-street landing, rapid clicks can outrace it.
- **Do instead:** Use distinct flag shapes/icons (checkered finish vs. start pin) + ARIA status announcements; hide/fade the in-street start flag within ~3–5 m of the camera while keeping it crisp on the minimap; add a directional cue toward the next street after "Next mission"; absorb region tails `< lo * T` when total `<= hi * T`; initialize jump-mission start coords from the next street's entry point rather than the current pano; and confirm `#settleLastPano` is synchronous or cancellation-safe.

---

## Simpler Design That Gets ~90% of the Value

You can fix `[#4683](https://github.com/ProjectSidewalk/SidewalkWebpage/issues/4683)`, deliver the red-to-green stay-in-place handoff, and land most missions at intersections **without DB schema changes, `planEnd` races, replanning bugs, or a 4× length spread**:

1. **Fix early handover and arrival cleanly (client-only):**
   - On the mission's final street (ideally *all* streets, once verified), replace the 25 m handover with **"closest reachable on-street pano to the end point (within ~15 m), or last reachable pano."** Progress no longer leaps 25 m ahead of the user.
   - Replace the auto-popping 90% look-around trigger with a clear non-blocking finish CTA/hotkey + "exit intersection onto next street" completion.
   - On "Next mission," reuse the previous finish coordinates for the new start flag when the next street is **pano-reachable**; otherwise jump-as-transition.
2. **Dynamic final-street snap instead of multi-street pre-commitment:**
   - Keep missions as a scalar distance quota while walking earlier streets (100% immune to mapathon replanning and missing-imagery skips!).
   - Only when the user enters the street that crosses `T` (so `remaining <= streetLen + snapM`), snap the finish flag to that street's end if it falls within a tight tolerance (e.g., **±35–40 m**, roughly `[0.75T, 1.25T]`, skipping pseudo-nodes/grade-separated ends); otherwise end cleanly mid-block at `T` without an intersection look-around prompt.
   - Change the first two onboarding missions from 76.2 m to **"1 block (capped at ~150 m)"** so every new visitor's first mission ends cleanly at a real corner.
   - For the small ≤ 40 m overshoot on snapped missions, update `distance_meters` once on completion (or absorb via a bounded server tolerance) — no `planEnd` round trip, no 3-way `NULL` schema ambiguity, and fair ~115–190 m missions across neighborhoods.

If you later still want flags planted 2–3 blocks ahead at mission start, you can layer PR 2 on top *after* pinning mission streets in the walk planner, moving badges/leaderboards off raw mission count, and running the real-graph simulation.

---

## Where the Plan Is Right

- **Root-cause diagnosis (Section 0):** Accurately pins `[#4683](https://github.com/ProjectSidewalk/SidewalkWebpage/issues/4683)` and the remaining position mismatch after `[#5378](https://github.com/ProjectSidewalk/SidewalkWebpage/issues/5378)` on the 25 m handover radius and `MissionContainer.setCurrentMission` snapping the pano position instead of reusing the finish coordinates.
- **Soft target with fallback, not an invariant (Section A):** Essential — long suburban/rural blocks make a strict intersection invariant unusable.
- **Three-state model (`ahead -> arrived -> complete`) without label-count gating (Section B):** Right call; requiring labels to finish would invite garbage filler labels on clean intersections.
- **Walking through degree-2 pseudo-nodes and `grade_separated` nodes, while stopping at dead ends (Section A):** Geometrically sound (once "Other" ends and divided-road centroids are handled).
- **Jump-as-transition at mission boundaries (Section C):** Strong UX instinct — turning a jarring mid-mission teleport into a "next level" transition is genuinely better, once the sizing rule actually prioritizes stopping at jumps and stay-in-place checks pano connectivity.
- **Empirical logging before hardening gates (`MissionEnd_*`) and staging PR 1 first (Section D / Decision 8):** Good engineering discipline, provided PR 1 fixes its own reload-overshoot, 10 m-trap, and mid-block-copy issues first.
