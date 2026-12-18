# Mission end points: final plan

Planning only; nothing is implemented. Written by Fable 5.2 (claude-fable-5-2) and revised over three rounds of
adversarial review with Gemini Neon (`gemini-4-neon-xhigh`, via agy); see `debate-summary.md`. Paths are relative to
the SidewalkWebpage repo at `develop` 8086f9ac6. Evidence scripts and raw output are in `analysis/`.

## Summary

- **End missions at street ends, as a target with a tolerance, not as an invariant.** A mission still has a distance
  quota, but it ends at the street end nearest the quota, inside a window of 0.5-2x the quota. When no street end
  falls in the window (a long block), it ends mid-block as today.
- **The rule is stateless.** It is decided at each street end from the walk plan as it stands, one stretch ahead.
  Nothing is stored on the mission, so there is no schema change and a replan cannot orphan an end.
- **A mission completes only by arriving at a flag that is already showing**, never by a progress number crossing a
  threshold out of sight. That principle is what fixes
  https://github.com/ProjectSidewalk/SidewalkWebpage/issues/4683.
- **"Arrived" and "complete" are separate.** Arriving shows a prompt to look around and label; the labeler finishes
  with a Finish control or by pressing forward, which finishes instead of moving. No label count is required.
- **The labeler stays on the end pano**, and the new mission's start is the old finish point. When the next street
  is elsewhere, "Next mission" is the jump.
- **Measured on real walk plans:** 73-96% of 500 ft missions end at a street end (4-27% mid-block), and jumps inside
  a mission fall about fourfold (Seattle 0.45 -> 0.08 per mission). About a third of missions end just before a jump.

## 0. What happens today (verified in code)

1. **A mission is a distance quota**, sized by the server: 76.2 m, 76.2 m, then 152.4 m, capped at what is left in
   the region (`app/models/mission/MissionTable.scala:76-77`, `app/service/MissionService.scala:312-328`). A route
   walk is one mission sized to the route (`MissionService.scala:228-242`).
2. **Progress is finished streets at full length plus the furthest point on the current one**
   (`frontend/js/explore/task/TaskContainer.js:453-462`). The mission completes when progress / distance > 0.999
   (`frontend/js/explore/mission/MissionController.js:212`).
3. **The finish flag is a distance, not a place**: the remaining metres along the current street, and null until
   they fit on it (`frontend/js/explore/navigation/MinimapMissionProgress.js:126-134`).
4. **A street hands over up to 25 m before its end**: a landing within `PanoViewer.SEARCH_RADIUS_M` of the end, with
   coverage met (`StreetProgress.js:27`, `:245`; `Task.isAtEnd`, `Task.js:649-661`). `endTask` then counts the whole
   street, so progress steps up by as much as 25 m. **When the flag is in a street's last 25 m, the mission completes
   that far short of it. That is #4683.** Credit itself is by coverage and is not affected
   (https://github.com/ProjectSidewalk/SidewalkWebpage/issues/4640).
5. **The labeler already stays put at mission complete.** The modal's button just closes it
   (`ModalMissionComplete.js:467-471`). But the new start is the labeler's position snapped onto the *current* street
   (`MissionContainer.js:134-139`), which after (4) is often the next street and up to 25 m from the old flag. So the
   green flag does not appear where the red one stood
   (https://github.com/ProjectSidewalk/SidewalkWebpage/issues/5378 fixed when it swaps, not where).
6. **Routes already have an "arrived, look around, finish" flow** (`StreetProgress.js:246-255`,
   `MissionController.js:34`, `:154-178`).
7. **Intersections are modelled** but Explore does not read them: `intersection` (degree >= 3, centroid,
   `grade_separated`) and `intersection_street_edge` (`app/models/intersection/IntersectionTable.scala:16-48`).

## A. Verdict on the premise

**Yes, as a soft target.** Both reviewers ended in agreement on this.

Why:
- **The flag becomes a place.** When the flag is a street end, "street ended" and "mission ended" are one event.
- **The work is at the intersection** (curb ramps, crosswalks, signals), so pausing there pays off.
- **Jumps move to mission boundaries.** This turned out to be the largest measured gain.
- **It is already the stated direction** (`docs/architecture.md:154-156`).

What it does not do: it does not remove the mid-block path or the offset arithmetic in `MissionContainer`; long
blocks still need them.

### Evidence

Street ends of open streets, dev database:

| City | At a degree >= 3 intersection | Dead end | Degree-2 pseudo-node | Other |
|---|---|---|---|---|
| Seattle (36,196 ends) | 89.5% | 6.6% | 2.3% | 1.6% |
| Niteroi | 88.0% | 5.8% | 3.8% | 2.4% |
| Goiania | 87.1% | 2.8% | 5.8% | 4.3% |
| Tel Aviv | 88.6% | 4.8% | 3.3% | 3.3% |
| Rio Linda | 86.8% | 9.9% | 2.6% | 0.6% |

("Other" is an end with two or more neighbouring street ends but no row in `intersection_street_edge`; not yet
explained, and the rule treats it as not a stop.)

Replay of the real `WalkPlanner.js` over every region (live priorities, up to 3 starts per region, missions of 76.2,
76.2, then 152.4 m; pseudo-nodes and grade-separated nodes walked through; `analysis/replay_body.mjs`). 152.4 m
missions:

| City | Window | Ends at an intersection | Ends before a jump | Mid-block | Length p10 / p50 / p90 (m) | Jumps inside a mission (today) | Mean mission length per region walk, p10 / p50 / p90 (m) |
|---|---|---|---|---|---|---|---|
| Seattle | [0.5, 2.0] | 54.0% | 38.7% | 6.7% | 92 / 155 / 218 | 0.080 (0.448) | 151 / 159 / 169 |
| Seattle | [0.67, 1.5] | 46.4% | 29.0% | 24.1% | 123 / 152 / 203 | 0.184 | 157 / 161 / 167 |
| Seattle | [0.75, 1.25] | 32.5% | 19.4% | 47.6% | 131 / 152 / 173 | 0.252 | 150 / 152 / 154 |
| Niteroi | [0.5, 2.0] | 57.2% | 27.4% | 14.2% | 104 / 152 / 239 | 0.105 (0.349) | 154 / 164 / 177 |
| Goiania | [0.5, 2.0] | 67.8% | 26.5% | 5.4% | 93 / 154 / 224 | 0.100 (0.351) | 155 / 158 / 162 |
| Tel Aviv | [0.5, 2.0] | 63.6% | 31.4% | 4.3% | 99 / 152 / 213 | 0.176 (0.483) | 151 / 154 / 157 |
| Rio Linda | [0.5, 2.0] | 50.4% | 21.6% | 27.3% | 101 / 152 / 248 | 0.081 (0.265) | 164 / 167 / 179 |

- **"Ends before a jump" is still a street end**: a dead end, or an intersection where the planner's priority tier
  sends the walk elsewhere. It is where the labeler is teleported mid-mission today.
- **Single missions vary** (about 300-800 ft for a 500 ft quota), **but the mean over a neighborhood's walk stays
  within about 15% of the quota** in every city, so mission counts per kilometre stay comparable.
- **First two missions (76.2 m):** 24-61% mid-block at [0.5, 2.0]. At a 100 m quota: 17-28%. At 120 m: 4-28%.

Caveats: the replay walks every street of a region as a fresh user would, on the dev database; Rio Linda has few
regions (n = 9 walks).

### Where it fails, and what happens then
- **A long block straddles the window:** mid-block end at the quota, unchanged from today.
- **Degree-2 pseudo-nodes and grade-separated nodes**
  (https://github.com/ProjectSidewalk/SidewalkWebpage/issues/5095) are not stops; the walk passes through.
- **No imagery near the intersection:** the flag stays at the street end; the labeler arrives at the last reachable
  pano, with different wording.
- **A reload after the server has credited the last street by coverage** (it can, with up to 50 m unwalked): the
  street is not handed back, so the rule is evaluated where the labeler resumes and the last intersection can go
  unvisited. This is existing resume behavior; a known gap, not fixed here.

Not in scope: free exploration, the tutorial, Validate, mobile (Explore redirects phones,
`ExploreController.scala:61-64`).

## B. Knowing the labeler is at the end point

Three states for the finish: **ahead -> arrived -> complete**.

**The end point** is the street end the rule chose. Its point is the intersection centroid when that lies within
15 m of the street's own end coordinate, else the end coordinate (a doubled intersection,
https://github.com/ProjectSidewalk/SidewalkWebpage/issues/5245, can put the centroid far away).

**Arrived** is decided per landing on the final street, pano by pano. The street must be covered enough
(`Task.isCoveredEnough`; otherwise the dead-end path of
https://github.com/ProjectSidewalk/SidewalkWebpage/issues/6096 applies, unchanged). Then any of:
- **Nothing ahead gets closer.** The landing is within 25 m of the street's end, and the route-forward step from here
  (the forward link the walk would take, else the walk's forward search) does not both advance along this street
  (`Task.advancesWalk`) and reduce the straight-line distance to the end point. Only route-forward candidates count;
  a cross-street link nearer the centroid is ignored.
- **Imagery ends here.** No pano further down the street is reachable (`StreetProgress.#settleLastPano`,
  `StreetProgress.js:272-313`), however far the end is. Gets its own wording ("This is as close as the imagery gets").
- **Passed it.** Any landing that is past the street's end or no longer on the street. The labeler arrives late
  rather than never.

This applies only to the mission's final street. Other streets keep the 25 m handover, so ordinary walking is
unchanged. The route-only "90% of the last street" case (`StreetProgress.js:246-255`) is replaced by this rule.

**Complete.** No label count is required: it cannot tell a careful look from none, and it invites filler labels. The
mission completes when the labeler:
- **clicks Finish** (or its hotkey). On arrival the blue route-forward arrow becomes the Finish control; or
- **presses forward** (spacebar or that arrow). The step is not taken; it finishes the mission, so the labeler is
  still on the end pano. A press within about 700 ms of arriving is ignored, so a held or rhythmic spacebar does not
  skip the intersection.

Looking around does not complete anything. It fills the flag's ring and emphasizes Finish. Other link arrows move
freely, so the labeler can step into the intersection to see another corner. Stepping back down the street reverts
to "ahead". Leaving forward onto another street completes (nobody is left in "arrived").

**Mid-block ends** have no arrived state and no prompt. They complete by position: the first pano at or past the flag
along its street, not by the progress number (so a 25 m handover across a pseudo-node cannot finish it short).

**Backstops, never disabled:** if progress passes the quota with no flag showing, a flag is planted at once (the
current street's end when within 2x the quota, else just ahead); any mission completes once progress reaches 2x the
quota. Two documented exceptions to "only at a showing flag": a reload that lands past the quota, and a street given
up for imagery right after a handover; both evaluate the rule at the street entry where the labeler stands.

## C. Finish flag becomes start flag; the labeler stays put

Order at completion: the final street is ended and submitted, the mission completes, the modal opens. The labeler
has not moved. On "Next mission":

- **Next street joins here.** It becomes current. The new mission's start is the end point's coordinates, not the
  pano's position snapped onto the new street (`MissionContainer.js:134-139`). The view then turns to face down the
  next street.
- **Next street is elsewhere (about a third of missions).** "Next mission" is the jump; the green flag is planted
  where the labeler lands. The start is recorded at the landing, not when the server's response arrives under the
  open modal. The modal can be dismissed without jumping, to label a missed corner first.
- **Region exhausted.** Unchanged (`ModalMissionComplete.js:389-403`); this path already completes the mission
  whatever its progress (`MissionController.js:117-148`).
- **Route.** One mission, ending at the route's last street end under B; "keep exploring here" already stays on the
  pano (`ModalMissionComplete.js:457-466`).
- **Mid-block end.** Start is the labeler's snapped position, as today.

**The swap is mostly out of view in the pano**: the in-street flag hides within 2 m and the view turns away. It needs
a deliberate beat (flag changes colour, then the view turns), or it lives on the minimap. The two flags also need a
difference other than colour, and an `aria-live` announcement on arrival and completion.

### The sizing rule
Evaluated when the labeler reaches a stop, when a street becomes current, and at page load. A *stop* is a street end
that is a degree >= 3 intersection (not grade-separated), a dead end, or the end before a planned jump. With P the
mission's progress at this stop, P' at the next stop per the plan as it stands, T the quota:

- end here if P >= lo x T and (the next step is a jump, or P' > hi x T, or P' is further from T than P is);
- but walk on if what would remain in the region afterwards is under lo x T and fits within hi x T (no orphan tail);
- if P passes T on a stretch whose end is beyond hi x T, end mid-block.

lo = 0.5, hi = 2.0, in `application.conf` beside `walk-planner.*` and passed to the page. The finish flag shows for
the stretch whose end will be the mission's end, so normally for the whole last block.

## D. Implementation: two PRs, no evolution

### PR 1: the flag is a place (client only). Fixes #4683.
- New `frontend/js/explore/mission/MissionEnd.js`: owns where the mission ends and the ahead / arrived / complete
  state. Pure functions for the arrival tests, so they are table-tested.
- `MinimapMissionProgress.missionFinish` (`:126-134`): a quota point within 25 m of the current street's end becomes
  that street's end.
- `StreetProgress.#afterLanding` (`:245-255`) and `#settleLastPano`: the final street raises "arrived" instead of
  handing over; the route-only case goes.
- `MissionController` (`:204-225`): completion by arrival at a showing flag; Finish and forward-press triggers; the
  700 ms grace. `NavigationService`: the route-forward action is consumed while arrived.
- `MissionContainer.setCurrentMission` (`:134-139`): start = the previous end point; set at the landing after a jump.
- `NavArrows` / compass: the Finish control and the arrival wording (intersection, dead end, imagery ends here).
- No server change: the overshoot is at most 25 m, which `Form.js:146` and `finishMission` already absorb.

### PR 2: end at street ends (server config + client)
- **Server:** `mission-end.lo` / `.hi` in `application.conf`; `/tasks` gains, per street end, whether it meets a
  non-grade-separated intersection and that centroid (join `intersection_street_edge`);
  `MissionTable.updateExploreProgress` (`:374-397`) clamps at hi x distance; on completion `distance_meters` is set to
  the length walked (at most hi x the quota, no lower bound, guarded by `NOT completed`). `distance_meters` has no
  other reader (`grep` of `app/`); the leaderboard's distance comes from street lengths.
- **Client:** the sizing rule in `MissionEnd.js`; the jump on "Next mission" (`ModalMissionComplete.#closeModal`,
  `StreetProgress.jumpToANewTask`); the mission panel and both progress bars read the planned length once a flag
  shows.
- **Flags:** rebase https://github.com/ProjectSidewalk/SidewalkWebpage/pull/6228; `StreetFlags.setFlag` gains a
  state, and the swap beat.

### Tests
- `test/js/exploreMissionEnd.test.js`: the sizing rule as a table (window hit, long block, jump, dead end,
  pseudo-node, grade-separated, orphan tail, region exhausted, replan mid-stretch, load past the quota); the arrival
  tests (pano past the end, cross-street link nearer the centroid, imagery ends 40 m short, pass-through).
- Extend `exploreStreetProgress.test.js`, `exploreMissionController.test.js`, `exploreMissionContainer.test.js`,
  `minimapMissionFlags.test.js`. Scala: the clamp and the completion write.
- `test/e2e/explore-mission-end.spec.js` (Google stubbed; the only way to test a pano page): no modal before the end
  pano; the arrival prompt; a forward press finishes without moving; after "Next mission" the same pano id and the
  start flag at the old finish coordinates. Variants: next street is a jump; imagery ends short of the end; a fast
  repeated spacebar.

### Logging (`docs/logged-events.md`)
- `MissionEnd_Planned` {kind: intersection | deadEnd | jump | midBlock, targetM, plannedM}
- `MissionEnd_Arrived` {via: nothingCloser | imageryEnds | passed, distToEndPointM}
- `MissionEnd_Confirmed` {trigger: finish | forward | leftZone, fractionObserved, secondsAtEnd, labelsWithin25m}
- `MissionComplete` gains `targetMeters` and `endKind` (the quota is no longer recoverable from the row).

### Docs and i18n
`docs/architecture.md` ("Streets, regions, and routes"), `docs/logged-events.md`; about four new strings in the 7
locales of `public/locales/*/audit.json`.

## E. Decisions for Jon

1. **Variable mission length.** Accept about 0.5-2x the quota per mission (mean within about 15%)? The narrower
   windows in the table trade it against mid-block ends. Show the planned distance, or "about 500 ft"?
2. **Finishing at the flag:** Finish or a forward press (recommended), or Finish only (stricter), or bring back a
   look-around requirement?
3. **First two missions:** keep 76 m (24-61% mid-block), or raise to 100 m (17-28%) or 120 m (4-28%, p90 up to
   about 200 m)? Neon leans 120 m.
4. **About a third of missions end before a jump.** Is "Next mission moves you" acceptable as a primary flow, with
   the modal dismissible first?
5. **The red-to-green moment in the pano** is mostly out of view. Add a deliberate beat before the view turns, or
   let it live on the minimap?
6. **Imagery ends more than 25 m short of the intersection:** stay put (consistent), or treat it as a jump on "Next
   mission" (Neon's preference, avoids a green flag the labeler cannot stand at)?
7. **Routes:** move the route finish to the same Finish / forward-press flow, or keep its look-around auto-complete?
8. **Ship PR 1 alone first?** It fixes #4683 without changing mission length.

## Known gaps
- Reload after the server credits the last street by coverage (above).
- Intermediate intersections still hand over at 25 m; tightening that for every street is a separate change.
- "Other" street ends (1.6-4.3%) are unexplained.
- In-street flag placement on hills and non-level imagery is tracked on
  https://github.com/ProjectSidewalk/SidewalkWebpage/pull/6228.

## Related issues
- https://github.com/ProjectSidewalk/SidewalkWebpage/issues/4683 (mission finishes before the flag)
- https://github.com/ProjectSidewalk/SidewalkWebpage/issues/6212 and https://github.com/ProjectSidewalk/SidewalkWebpage/pull/6228 (in-street flags)
- https://github.com/ProjectSidewalk/SidewalkWebpage/issues/4679 (drop point is the street end, not the intersection centre)
- https://github.com/ProjectSidewalk/SidewalkWebpage/issues/5378 (flag colour swap; closed)
- https://github.com/ProjectSidewalk/SidewalkWebpage/issues/4640 (25 m threshold and credit; closed)
- https://github.com/ProjectSidewalk/SidewalkWebpage/issues/5526 (walk planner; closed)
- https://github.com/ProjectSidewalk/SidewalkWebpage/issues/3488 (routes across regions)
- https://github.com/ProjectSidewalk/SidewalkWebpage/issues/6096 and https://github.com/ProjectSidewalk/SidewalkWebpage/issues/6055 (unfinishable streets, imagery drift; closed)
- https://github.com/ProjectSidewalk/SidewalkWebpage/issues/5733 (credit by coverage; closed)
- https://github.com/ProjectSidewalk/SidewalkWebpage/issues/6071 (mission-complete screen redesign)
- https://github.com/ProjectSidewalk/SidewalkWebpage/issues/5906 (route walk with no street left)
- https://github.com/ProjectSidewalk/SidewalkWebpage/issues/5095 and https://github.com/ProjectSidewalk/SidewalkWebpage/issues/5245 (false and doubled intersections)
- https://github.com/ProjectSidewalk/SidewalkWebpage/issues/4717 (tiny street segments; closed)
- https://github.com/ProjectSidewalk/SidewalkWebpage/issues/4662 (compass messaging)
