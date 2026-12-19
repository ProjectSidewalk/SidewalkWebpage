You are reviewing a design plan for Project Sidewalk (a crowdsourcing web tool where volunteers "walk" street-view panoramas along street segments and label sidewalk accessibility features). You have no repository access; everything you need is below. Do not use tools; answer from the text.

Your job is adversarial review. Poke holes. I want the strongest objections you can make, ranked by severity, on:
1. The premise itself (missions should start and end at intersections). Is it right? What does it cost? Is there a better unit?
2. End-point detection (section B): the three arrival rules, the 10 m window, applying it only to the final street, the "arrived -> complete" triggers.
3. The stay-in-place handoff (section C), including the jump-as-transition and the sizing rule.
4. Data integrity and crediting: which streets get credited as audited, mission rows, client-trusted values, reload/resume, races.
5. UX and motivation (the inspiration is first-person video games: reach the flag, it becomes your start).
6. Anything missing, any simpler design that gets 90% of the value, and any flaw in the evidence (the simulation).

For each objection: state it concretely, say what would go wrong and for whom, and propose what you would do instead. Say explicitly where you think the plan is right. Be specific, not generic. Do not pad.

The maintainer's request, in substance: "I think we should aim to start and end missions at intersections if at all possible. It's cleanest (though I could be wrong; push back). Even if we don't, we need to do a better job of determining when you are at the end point (red flag) of a mission. And once you complete it, you stay at the same pano and that becomes your start flag (replace red with green), like first-person video games."

Background facts not in the plan:
- Imagery comes from Google Street View (panos ~10 m apart, linked graph), Mapillary (10-15 m, positions can drift, some images are not full 360), Panoramax, Infra3D. Each pano created is billable for Google.
- A street is credited as audited server-side from the stretches its panos covered (10 m either side of each on-street pano, plus gaps under 50 m between consecutive panos): complete once the unseen part is at most 50 m and at most half the street. The client's "completed" flag is not trusted for streets.
- The walk planner orders a neighborhood's unwalked streets into one walk on the client, deterministic for the same streets, priorities and start. It replans when a street is given up for missing imagery or when other users' audits change street priorities. Priorities arrive with every task POST.
- Volunteers are a mix of first-time visitors, students in mapathons, and a few power users. Mission count feeds badges and a leaderboard.

Key source excerpts (tracked code):

```js
// MinimapMissionProgress.js: where the finish flag goes today
static missionFinish(mission, task) {
  const totalMeters = mission.getDistance('meters');
  if (!totalMeters || !task) return null;
  const remainingKm = Math.max(0, totalMeters - (mission.getProperty('distanceProgress') || 0)) / 1000;
  const remainder = task.unwalkedRemainder();
  if (remainingKm > turf.length(remainder)) return null;
  const [lng, lat] = turf.along(remainder, remainingKm).geometry.coordinates;
  return { lat, lng };
}
```

```js
// StreetProgress.js #afterLanding: when a street ends today (END_OF_STREET_THRESHOLD = 25 m search radius)
if (task && task.isAtEnd(position, StreetProgress.#END_OF_STREET_THRESHOLD) && task.isCoveredEnough()) {
  const finalRouteStreet = this.#regionModel.isRoute && !this.#taskContainer.nextTask(task);
  const streetLen = task.lineDistance({ units: 'meters' });
  const walkedMostOfStreet = streetLen > 0
    && task.getDistanceFromStart(position, { units: 'meters' }) / streetLen >= 0.9;
  if (!finalRouteStreet || walkedMostOfStreet) this.#endStreet(task, currentMission);
}
```

```js
// TaskContainer.js: mission progress = finished streets at full length + furthest point on the current one
getCompletedTaskDistance(units) {
  let distance = 0;
  for (const task of this.getWalkedTasks()) distance += turf.length(task.getGeoJSON(), units);
  if (!this.#currentTask.isComplete() && !this.#currentTask.wasGivenUpOnImagery()) {
    distance += this.getCurrentTaskDistance(units);
  }
  return distance;
}
```

```js
// MissionContainer.setCurrentMission: where a new mission's start is recorded today
if (mission.getProperty('distanceProgress') < 1.0 && !currTask.getProperty('tutorialTask')) {
  const position = this.#panoManager.getPosition();
  const currPos = turf.point([position.lng, position.lat]);
  const missionStart = turf.nearestPointOnLine(currTask.getGeoJSON(), currPos).geometry.coordinates;
  currTask.setMissionStart(missionId, { lat: missionStart[1], lng: missionStart[0] });
}
```

```scala
// MissionTable.updateExploreProgress: the server clamps progress to the mission's distance
if (~=(distanceProgress, missionDistance, precision = 0.00001d)) {
  missionToUpdate.update((Some(missionDistance), now, auditTaskId))
} else if (distanceProgress < missionDistance) {
  missionToUpdate.update((Some(distanceProgress), now, auditTaskId))
} else {
  logger.error("Trying to update mission progress with distance greater than total mission distance.")
  missionToUpdate.update((Some(missionDistance), now, auditTaskId))
}
```

The simulation behind the table (iid draws of open-street lengths per city):

```python
def sim(lens, T, lo, hi, n=20000):
    snapped = 0; totals = []
    for _ in range(n):
        P = 0.0
        while True:
            L = random.choice(lens)
            nxt = P + L
            if P >= lo*T and (nxt > hi*T or abs(nxt - T) >= abs(P - T)):
                snapped += 1; totals.append(P); break
            if nxt > hi*T and P < lo*T:
                totals.append(T); break      # mid-block fallback
            P = nxt
```

=== THE PLAN ===

# Mission end points: plan v1

Scope: Explore's neighborhood missions (the distance-quota missions), with the route walk and the in-street flags of
https://github.com/ProjectSidewalk/SidewalkWebpage/pull/6228 brought under the same rule. Planning only; nothing here
is implemented. Paths are relative to the repo root at `develop` 8086f9ac6.

## 0. What happens today (verified in code)

1. **A mission is a distance quota.** The server sizes it: 76.2 m, 76.2 m, then 152.4 m for every later mission in a
   region, capped at what the user has left (`app/models/mission/MissionTable.scala:76-77`,
   `app/service/MissionService.scala:312-328`). A route walk is the exception: one mission sized to the whole route
   (`MissionService.scala:228-242`).
2. **Progress is whole finished streets plus how far the labeler is along the current one**
   (`frontend/js/explore/task/TaskContainer.js:453-462`, `Task.getAuditedDistance` at `Task.js:502`). The mission
   completes when progress / distance > 0.999 (`frontend/js/explore/mission/MissionController.js:212`), wherever
   the labeler happens to stand.
3. **The finish flag is a distance, not a place.** It is "the remaining metres, walked along the current street from
   the furthest point reached", and null until the remainder fits on the current street
   (`frontend/js/explore/navigation/MinimapMissionProgress.js:126-134`). So it lands mid-block in most missions and is
   invisible for the first part of most missions.
4. **A street ends up to 25 m before its end.** A landing within `PanoViewer.SEARCH_RADIUS_M` (25 m, capped at 40% of
   the street) of the end, with coverage satisfied, ends the street (`StreetProgress.js:27`, `:245`,
   `Task.isAtEnd` at `Task.js:649-661`). `endTask` then counts the street at its full length, so progress steps up by
   as much as 25 m in one landing. **This is the bug in
   https://github.com/ProjectSidewalk/SidewalkWebpage/issues/4683:** whenever the flag falls in a street's last 25 m,
   the mission completes that far short of it. (The 25 m no longer decides *credit*, which is by coverage since
   https://github.com/ProjectSidewalk/SidewalkWebpage/issues/4640; it still decides *when the street hands over*.)
5. **The next mission already starts where the labeler stands.** No jump happens at mission complete. The modal's
   primary button just closes it (`ModalMissionComplete.js:467-471`), the next mission arrives in the task POST's
   response (`Form.js:312`), and its start is the labeler's position snapped onto the *current* street
   (`MissionContainer.js:134-139`). Because of (4) the current street is often already the next one, and the position
   is up to 25 m short of the old flag, so the green flag does not appear where the red one stood.
   https://github.com/ProjectSidewalk/SidewalkWebpage/issues/5378 fixed the timing of the swap, not the position.
6. **Routes already do most of what is being asked for.** A route's last street waits until 90% of it is walked
   (`StreetProgress.js:246-255`), then a toast asks for a look around, and the route completes once 90% of the pano
   has been viewed or the compass is clicked (`MissionController.js:34`, `:154-178`).
7. **Intersections are already modelled.** `intersection` (degree >= 3, centroid, `grade_separated`) and
   `intersection_street_edge` (which end of which street) are rebuilt nightly
   (`app/models/intersection/IntersectionTable.scala:16-48`, evolution 381). Explore does not read them yet.

## A. Verdict on "start and end missions at intersections"

**Yes, as a target with a tolerance, not as an invariant.** Precisely: a mission ends at a *street end* (which is an
intersection 87-94% of the time), chosen as the street end nearest the quota inside a window; when no street end
falls in the window, it ends mid-block as today.

Reasons to do it:
- **It removes the bug class rather than patching it.** When the flag *is* a street end, "street ended" and "mission
  ended" are one event. There is no gap between crediting the street and reaching the flag.
- **Streets are the unit of credit.** `audit_task.completed` is per street. A mission made of whole streets needs
  none of the offset arithmetic that mid-block ends require (`MissionContainer.js:153-159`, `:177-183`, and the
  negative-progress hotfix at `:219-225`).
- **The work is at the intersection.** Curb ramps, crosswalks and signals cluster there, so "finish here, look
  around" asks for attention where it pays off. A mid-block end has nothing special to label.
- **It is the stated direction already**: `docs/architecture.md:154-156`.
- **Jumps can fall between missions** instead of inside them (see C).

Measured on the dev database (open streets, `status = 'open'`; method in `analysis/sim.py`):

| City | Street ends at a degree >= 3 intersection | Dead end | Degree-2 pseudo-node | Other |
|---|---|---|---|---|
| Seattle (36,196 ends) | 89.5% | 6.6% | 2.3% | 1.6% |
| Niteroi | 88.0% | 5.8% | 3.8% | 2.4% |
| Goiania | 87.1% | 2.8% | 5.8% | 4.3% |
| Tel Aviv | 88.6% | 4.8% | 3.3% | 3.3% |
| Rio Linda | 86.8% | 9.9% | 2.6% | 0.6% |
| Laurens | 94.2% | 5.5% | 0% | 0.3% |

Share of missions that can end at a street end, simulated by drawing street lengths at random from each city (nearest
street end to the quota T inside [lo x T, hi x T], else mid-block):

| City (median street) | T = 76.2 m, [0.5, 2.0] | T = 152.4 m, [0.5, 1.5] | T = 152.4 m, [0.5, 2.0] | mission length p10 / p50 / p90 at T = 152.4, [0.5, 2.0] |
|---|---|---|---|---|
| Seattle (99 m) | 71.5% | 88.5% | 95.6% | 99 / 161 / 215 m |
| Niteroi (82 m) | 72.0% | 81.5% | 92.1% | 110 / 153 / 230 m |
| Goiania (85 m) | 78.5% | 91.7% | 98.2% | 107 / 156 / 213 m |
| Tel Aviv (66 m) | 86.7% | 92.5% | 97.6% | 115 / 153 / 202 m |
| Rio Linda (109 m) | 57.1% | 71.2% | 82.2% | 100 / 152 / 238 m |

The simulation ignores network structure (it draws lengths independently), so treat it as an estimate.

Where the premise fails, and the fallback:
- **A long street straddles the window** (26% of Seattle's streets exceed 152 m, 42% of Rio Linda's). Fallback: end
  mid-block at the quota, as today, with the detection fixes in B.
- **The first two missions (76.2 m)** hit a street end only 57-87% of the time, because the window is narrower than a
  typical block. See decision 3.
- **A street end that is not an intersection.** A dead end is a fine place to stop (there is nothing further).
  A degree-2 pseudo-node (a way split, a region-border cut) and a `grade_separated` node (a bridge the import
  planarized, https://github.com/ProjectSidewalk/SidewalkWebpage/issues/5095) are not places; the rule walks through
  them as if mid-street.
- **No imagery at the intersection.** The flag stays at the intersection; arrival falls back to the last reachable
  pano on the street (B, rule ii).
- **Variable mission length.** "500 ft" becomes "about 500 ft" (roughly 330-700 ft at p10-p90). This is the real cost
  of the premise, and it is decision 1.

"Start at an intersection" needs no separate mechanism: a mission starts where the last one ended, and a session's
first street is entered at a street end (`AuditTaskTable.selectANewTask`, `AuditTaskTable.scala:661`). The exceptions
are a reload mid-street (the start is persisted in `audit_task.current_mission_start`, so the flag is right) and the
mission after a mid-block fallback.

Not in scope: free exploration (`?lat&lng`, no mission end), the tutorial, Validate, mobile (Explore redirects phones,
`ExploreController.scala:61-64`).

## B. Knowing the labeler is "at the end point"

Three states for the finish, replacing the single distance test: **ahead -> arrived -> complete**.

**The end point** is a `(street_edge_id, 'start' | 'end')` pair plus a point. The point is the intersection's centroid
(`intersection.geom`) when that street end meets one, else the street's own end coordinate. The centroid is the honest
place for the flag and the answer to https://github.com/ProjectSidewalk/SidewalkWebpage/issues/4679 for flags. For a
mid-block fallback it is the point at the quota along the street.

**Arrived** is decided per pano, on each landing on the mission's final street, and always requires
`task.isCoveredEnough()` (otherwise the existing dead-end path of
https://github.com/ProjectSidewalk/SidewalkWebpage/issues/6096 applies unchanged). The pano counts as the end pano
when any of:
- **(i) It sees the end.** It is on the street (`Task.ON_STREET_MAX_DISTANCE_M`) and within `panoWindowM` (10 m,
  `conf/street-coverage.json`) of the street's end, measured along the street. The coverage rule already says a pano
  sees 10 m either side of itself, so this reuses a number three consumers agree on instead of adding one.
- **(ii) It is the last pano there is.** No pano further down the street can be reached: the check
  `StreetProgress.#settleLastPano` already makes (`StreetProgress.js:272-313`). This is the imagery-gap case.
- **(iii) It is at or past the end.** It projects onto the street's end and is within 25 m of the end point: a pano
  inside the intersection. This is `Task.isAtEnd`'s existing second clause.

Why not keep 25 m: that number is the search radius, chosen so the *next search* finds the next street's panos. It is
a navigation constant. With GSV panos about 10 m apart and Mapillary's 10-15 m, 25 m ends a street two or three panos
early.

The tighter test applies **only to the mission's final street**. Every other street keeps the 25 m handover, so
ordinary walking does not change. The route's "90% of the last street" special case (`StreetProgress.js:246-255`)
is deleted in favour of this rule.

For a mid-block end, arrived means the first pano at or past (flag - 5 m) along the street: the pano nearest the flag
rather than the first one beyond it.

**Complete** (arrived -> complete) is where "the end point area must be labeled" lives. Recommendation: do not require
labels. A label count cannot tell a careful look at a corner with nothing wrong from no look at all, it invites
filler labels, and some ends have nothing to label. Instead the mission completes on the first of:
- **Looked around:** 90% of the pano viewed, the route rule that exists (`MissionController.js:34`, `:165-178`).
- **Said so:** a click on the compass prompt ("I'm done here"), the existing finish click.
- **Tried to walk on:** a forward step along the route. The step is not taken; it completes the mission instead, so
  the labeler is still on the end pano when the modal opens.

Sideways and backward steps inside the intersection (to see another corner) keep the arrived state while the labeler
stays within 25 m of the end point. Which trigger fired is logged, so whether people actually look around becomes a
measured number and the gate can be hardened later (decision 2).

On arrival the compass shows "You reached the flag. Look around and label this intersection to finish." and the
in-street flag switches to its arrived look (the "raise the flag" / "label zone" ideas noted on
https://github.com/ProjectSidewalk/SidewalkWebpage/issues/6212). The progress bar reads about 95-99% until the
street's remaining metres are credited at completion.

**Completion becomes an event, not a threshold**, for any mission with a street-end finish: the `> 0.999` test
(`MissionController.js:204-225`) is skipped for it the way it is skipped for routes at `:210`. The threshold stays for
mid-block fallbacks and for a reload that finds the final street already finished server-side.

## C. End flag becomes start flag, labeler stays put

Sequence at completion: `endTask(final street)` -> the mission is completed -> modal. The labeler has not moved.
On "Next mission":

- **Next street joins here (the common case).** It becomes the current street. The new mission's start is **the end
  point itself**, the same coordinates the finish flag had, not the pano's position snapped onto the new street
  (`MissionContainer.js:134-139` changes). Minimap and in-street flag change colour in place. The pano does not change.
- **Next street is elsewhere (a planned jump).** Staying put and planting a green flag that the first move teleports
  away from would be the worst outcome. Instead the jump is the transition: "Next mission" moves the labeler to the
  next street's entry, and the green flag is planted there. A jump reads as a level change rather than an
  interruption mid-mission. The modal's map shows where the next mission starts, and the button says so.
  The sizing rule (below) also prefers to end a mission *at* a forced jump once at least lo x T is walked, so most
  jumps move to a mission boundary.
- **Region exhausted.** Unchanged: no next street, the modal offers a new neighborhood
  (`ModalMissionComplete.js:389-403`). No start flag. The server already caps the last mission at what is left.
- **Route.** One mission per route, ending at the route's last street end under rule B. Afterwards "keep exploring
  here" already seeds free exploration at the same pano (`ModalMissionComplete.js:457-466`).
- **Reload.** The start flag is persisted per task (`current_mission_start`). The planned end is persisted on the
  mission (D), so the finish flag does not move if a replan reorders streets.
- **Mid-block fallback.** Start is the labeler's snapped position, as today.

**Sizing rule** (client, from the walk plan of
https://github.com/ProjectSidewalk/SidewalkWebpage/issues/5526, constants from the server): walk the plan from the
mission's start. At each *stop* (a street end that is a degree >= 3 intersection not grade-separated, a dead end, or
the end before a jump), with P the progress if the mission ended there:
- stop here if P >= lo x T and the next stop would be further from T than this one, or beyond hi x T;
- if one street carries P from below lo x T to above hi x T, end mid-block at T.

Defaults lo = 0.5, hi = 2.0, from `application.conf` like `walk-planner.*`, passed to the page. The rule is
deterministic given the plan, so the flag is known when the mission starts (it may be several streets ahead; the
in-street flag is already ghosted when occluded and hidden beyond 250 m).

## D. Implementation, in three PRs

### PR 1: make the flag honest (client only, no schema). Fixes #4683 as titled.
- `MinimapMissionProgress.missionFinish` (`:126-134`): when the quota point falls within 25 m of the current street's
  end, the flag is the street's end. A new small module `frontend/js/explore/mission/MissionEnd.js` owns "where does
  this mission end, and is the labeler there": the three states and rules (i)-(iii).
- `StreetProgress.#afterLanding` (`:245-255`): on the mission's final street use the arrival rule; delete the
  route-only 90% case. `#endStreet` on that street raises "arrived" instead of handing over.
- `MissionController`: skip the distance test for a street-end finish; complete on look-around, click, or forward
  step. Generalize `onRouteReadyToFinish` / `maybeAutoCompleteRoute` to any mission end.
- `MissionContainer.setCurrentMission` (`:134-139`): start = previous end point when the mission follows one.
- `NavigationService`: a forward step while arrived calls the completion instead of moving.
- The overshoot (at most 25 m past the quota) is already handled: `Form.js:146` caps what is posted and
  `finishMission` takes the overshoot off the offset.
- i18n: one arrived string in the 7 locales (`public/locales/*/audit.json`).

### PR 2: end at intersections (schema + server + client)
- **Evolution 440** on `mission`: `target_distance_meters DOUBLE PRECISION` (the quota, backfilled from
  `distance_meters`), `end_street_edge_id INT REFERENCES street_edge`, `end_street_end TEXT CHECK (IN ('start','end'))`,
  both null for a mid-block or legacy mission. `distance_meters` stays "the mission's size", so its few readers
  (`MissionTable.updateExploreProgress` at `:374-397`) stay right.
- **Server:** `mission-end.lo` / `.hi` in `application.conf`; `/tasks` gains each street end's `intersection_id`,
  degree, `grade_separated` and centroid (join `intersection_street_edge`); a `planEnd` action on the mission POST
  takes `{plannedDistance, endStreetEdgeId, endStreetEnd}`, checks lo x target <= planned <= hi x target and that the
  street is open, and writes `distance_meters` and the end. `updateExploreProgress` no longer logs an error for the
  resized case.
- **Client:** the sizing rule in `MissionEnd.js` (pure, table-tested), run when a mission starts or the plan changes;
  the jump-as-transition in `ModalMissionComplete.#closeModal` + `StreetProgress.jumpToANewTask`; the mission panel and
  bar read the resized distance.
- Rebase https://github.com/ProjectSidewalk/SidewalkWebpage/pull/6228 on it: `StreetFlags.setFlag` gains a state
  (`ahead` / `arrived` / `complete`).

### PR 3: hardening
- Server accepts `completed` for a street-end mission only if the end street's `audit_task` is complete by coverage,
  or progress >= distance.
- First-mission tuning (decision 3). Intersection-centre drop point for task starts (#4679).

### Tests
- `test/js/exploreMissionEnd.test.js`: the sizing rule as a table (window hit, long street, jump, dead end,
  pseudo-node, grade-separated, region exhausted); arrival rules (i)-(iii).
- Extend `exploreStreetProgress.test.js`, `exploreMissionController.test.js`, `minimapMissionFlags.test.js`,
  `exploreMissionContainer.test.js`.
- Scala: `MissionServiceSpec` for `planEnd` bounds; the evolution's backfill.
- `test/e2e/explore-mission-end.spec.js` (Google stubbed; the only way to test a pano page): walk to a street-end
  finish and assert no modal before the end pano, the arrived prompt, completion on look-around, and after "Next
  mission" the same pano id with the start flag at the old finish coordinates. Variants: no pano within 10 m of the
  end; next street is a jump.

### Logging (`docs/logged-events.md`)
- `MissionEnd_Planned` {missionId, kind: intersection | deadEnd | jump | midBlock, targetM, plannedM, streets}
- `MissionEnd_Arrived` {via: window | lastPano | past, distToEndPointM}
- `MissionEnd_Confirmed` {trigger: lookAround | click | stepForward, fractionObserved, secondsAtEnd, labelsWithin25m}
- `MissionComplete` gains `plannedDistanceMeters` and `endKind`.

### Docs
`docs/architecture.md` "Streets, regions, and routes": a bullet on mission ends. `docs/logged-events.md`.

## E. Decisions for Jon

1. **Variable mission length.** Accept roughly 0.5-2x the quota (p10-p90 of about 100-215 m for a 152 m mission)? And
   show the resized distance, or "about 500 ft"?
2. **The completion gate at the end point:** soft (look around, click, or a forward step; recommended, measured),
   hard (look around or click only), or label-based.
3. **First two 250 ft missions** hit a street end only 57-87% of the time. Leave them, widen their window, or make
   them "to the next intersection"?
4. **A jump at a mission boundary:** jump on "Next mission" (recommended) or stay and prompt as today?
5. **Which street ends count as stops:** intersections and dead ends, not pseudo-nodes or grade-separated nodes?
6. **Persist the planned end on the mission** (evolution 440) or recompute it on every load?
7. **Flag at the intersection centroid** or at the street's end coordinate?
8. **Ship PR 1 alone first?** It fixes #4683 without the premise.

## Related issues
- https://github.com/ProjectSidewalk/SidewalkWebpage/issues/4683 (mission finishes before the flag)
- https://github.com/ProjectSidewalk/SidewalkWebpage/issues/6212 and https://github.com/ProjectSidewalk/SidewalkWebpage/pull/6228 (in-street flags)
- https://github.com/ProjectSidewalk/SidewalkWebpage/issues/4679 (drop point is the street end, not the intersection centre)
- https://github.com/ProjectSidewalk/SidewalkWebpage/issues/5378 (flag colour swap after a mission; closed)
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
