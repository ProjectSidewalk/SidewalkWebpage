/**
 * One street to audit: its geometry (oriented the way it is walked), how far along it the labeler has been, and its
 * state. TaskContainer decides how it is drawn on the minimap; this only says what its lines are.
 */

import * as turf from '@turf/turf';
import { PanoViewer } from '../../common/pano-viewer/PanoViewer.js';
/** @typedef {import('../navigation/Minimap.js').MinimapStreetLine} MinimapStreetLine */

/**
 * The street-credit rule (#5733, #5669), as the backend (StreetCoverage) states it.
 * @typedef {object} StreetCoverage
 * @property {number} pano_window_m - Meters either side of a pano that count as seen.
 * @property {number} max_hop_m - The longest hop between on-street panos that still counts as walked.
 * @property {number} max_uncovered_m - How much of a street may stay unseen for it to count as covered.
 * @property {number} min_covered_frac - How much of a street must be seen for it to count as covered.
 */

export class Task {
  // Ceiling on any "am I at the end of this street?" threshold, as a fraction of the street's length. Keeps a
  // fixed metre distance from swallowing most of a short street.
  static END_PROXIMITY_MAX_FRACTION = 0.4;
  // How far from the street's line a position may sit and still count as on the street: past it a pano can neither
  // advance the furthest point reached nor finish the street. GsvViewer holds Google's replies to the search radius
  // (#5114); Mapillary and Panoramax search a square box of that half-width, so it bounds their landings only roughly.
  static ON_STREET_MAX_DISTANCE_M = PanoViewer.SEARCH_RADIUS_M;
  // How far past the furthest point reached (m) a pano must sit for the walk to step to it. Imagery that turns off
  // the street gets nowhere, and stepping onto it sends the labeler back and forth (#5918). Kept under the spacing
  // of the densest imagery, so no usable pano is skipped.
  static MIN_STEP_ADVANCE_M = 2;
  // How far (km) from a street's line the labeler may stand and still count as on it: advancing along it, the
  // compass's on-route check, and picking up the next street all use it.
  static CLOSE_TO_ROUTE_KM = 0.05;

  #streetCoverage;
  #geojson;

  // This street's step in a neighborhood mission's planned walk (#5526), and whether the minimap previews it as one
  // of the next streets. Kept off #properties, which get serialized: both change on every replan and are never saved.
  #plannedPosition = null;
  #plannedAhead = false;

  /** @type {GeoJSON.Feature<GeoJSON.Point>} Where the walk has got furthest. */
  #furthestPoint;
  // Meters along the street the walk has got. A distance, since a loop's start and end are one point (#6112).
  #furthestM = 0;
  /** @type {?number} Where the labeler last stood along the street (m); see #readAlong. */
  #standingM = null;
  /** @type {?number} Meters round a street that closes on itself; null on any other. See #distanceRoundM. */
  #roundM = null;

  /** @type {Array<[number, number]>} Merged [start_m, end_m] pairs seen, in the server's frame (#5733). */
  #coveredRanges = [];
  // The previous on-street pano's position along the street, so the stretch to the next one can count as walked.
  #lastOnStreetM = null;

  #missionStarts = {};
  /** @type {{[missionId: number]: number}} How far along the street (m) each mission began. */
  #missionStartsM = {};
  #status = {
    isComplete: false,
    // Set when this session gave the street up for lack of imagery. Deliberately not isComplete: that flag is
    // submitted as audit_task.completed (Form.js), and a no-imagery verdict may not claim an audit (#4922).
    givenUpOnImagery: false,
    // Reported in an earlier session (#5017): skipped like a give-up, but that session's progress was already banked.
    reportedNoImagery: false,
    // Set when the server hands this street back as unfinished work rather than as a fresh street (#5370). Anything
    // that would restart the street — flipping its direction, restamping task_start, drawing it as untouched — has to
    // leave such a task alone, or the labeler re-walks and re-labels what they already did.
    resumed: false,
    // Whether this task came from the mid-session /tasks list rather than the page payload. What tells a genuine
    // pick-up of an abandoned street from an ordinary reload of the street in progress, which look identical on the
    // task itself — both carry an open audit_task row (#5370).
    fromTaskList: false,
    // Whether the distance walked before this session has been handed to the mission bar yet; see claimSavedProgress.
    progressClaimed: false,
  };

  #properties = {
    auditTaskId: null,
    streetEdgeId: null,
    completedByAnyUser: null,
    needsReaudit: false,
    mappedByThisUser: false,
    lastMappedAt: null,
    newImageryDate: null,
    priority: null,
    taskStart: null,
    currentMissionId: null,
    startPointReversed: false,
    tutorialTask: null,
    wayType: null,
    maxSpeed: null,
    routeStreetId: null,
    routeStreetPosition: null,
  };

  /**
   * @param {GeoJSON.Feature<GeoJSON.LineString>} geojson
   * @param {StreetCoverage} streetCoverage - The credit rule, for recordVisit and isCoveredEnough.
   * @param {boolean} tutorialTask
   */
  constructor(geojson, streetCoverage, tutorialTask) {
    this.#streetCoverage = streetCoverage;
    this.#properties.tutorialTask = tutorialTask;
    this.initialize(geojson);
  }

  /**
   * This method takes a task parameters and set up the current task.
   * @param {GeoJSON.Feature<GeoJSON.LineString>} geojson - The GeoJSON representation of the street
   */
  initialize(geojson) {
    this.#geojson = geojson;
    const currMissionId = this.#geojson.properties.current_mission_id;
    // Where the current mission began on this street, as ExploreFormats.pointWrites serializes it: {lat, lng}.
    // Read back so a resumed mission keeps its start (the minimap's start flag, the mission-complete map).
    const currMissionStart = this.#geojson.properties.current_mission_start;

    this.setProperty('streetEdgeId', this.#geojson.properties.street_edge_id);
    this.setProperty('completedByAnyUser', this.#geojson.properties.completed_by_any_user);
    // Audited before, but every completed audit predates newer imagery (#4895). `lastMappedAt` follows
    // `mappedByThisUser`: their own last audit if they mapped it, the street's otherwise.
    this.setProperty('needsReaudit', Boolean(this.#geojson.properties.needs_reaudit));
    this.setProperty('mappedByThisUser', Boolean(this.#geojson.properties.mapped_by_this_user));
    this.setProperty('lastMappedAt', this.#geojson.properties.last_mapped_at ?? null);
    this.setProperty('newImageryDate', this.#geojson.properties.new_imagery_date ?? null);
    this.setProperty('priority', this.#geojson.properties.priority);
    this.setProperty('currentMissionId', currMissionId);
    this.setProperty('auditTaskId', this.#geojson.properties.audit_task_id);
    this.setProperty('wayType', this.#geojson.properties.way_type);
    this.setProperty('maxSpeed', this.#geojson.properties.max_speed);
    this.setProperty('routeStreetId', this.#geojson.properties.route_street_id);
    this.setProperty('routeStreetPosition', this.#geojson.properties.route_street_position);
    this.setProperty('taskStart', new Date(this.#geojson.properties.task_start));
    if (this.#geojson.properties.completed) {
      this.#status.isComplete = true;
    }
    if (this.#geojson.properties.reported_no_imagery) {
      this.#status.reportedNoImagery = true;
    }
    // An audit_task row that isn't complete is work in progress: this street was left part-walked (#5370).
    if (this.#geojson.properties.audit_task_id && !this.#geojson.properties.completed) {
      this.#status.resumed = true;
    }
    if (this.#geojson.properties.start_point_reversed) {
      this.reverseStreetDirection();
    }
    // Clipped to turf's length: the server's can run a few decimeters longer, which the minimap slicing can't take.
    const lengthM = this.lineDistance({ units: 'meters' });
    this.#roundM = this.#distanceRoundM(lengthM);
    const { covered_ranges: served, current_lat: lat, current_lng: lng } = this.#geojson.properties;
    // Set after the direction, never before it: reversing restarts the walk from the new first coordinate, so a
    // walked stretch applied first would be thrown away and measured from the wrong end.
    this.#setFurthestM(0);
    if (Array.isArray(served)) {
      this.#coveredRanges = Task.mergeRanges(served, lengthM);
      if (this.#status.resumed) this.#setFurthestM(this.#furthestSeenM(lengthM));
    } else if (this.#status.resumed) {
      // An open row from before coverage was tracked (#5669): the walk from the start to where they stopped is
      // credited, or the rest alone would fail the rule and file the street as imagery-less. Only on such a row is
      // current_lat/lng all there is to go on; a fresh street's is just its start (#5370).
      const walkedM = this.getDistanceFromStart({ lat, lng }, { units: 'meters' });
      /** @type {[number, number]} */
      const walked = this.#properties.startPointReversed ? [lengthM - walkedM, lengthM] : [0, walkedM];
      this.#coveredRanges = Task.mergeRanges([walked], lengthM);
      this.#furthestM = walkedM;
      this.#furthestPoint = turf.point([lng, lat]);
    }
    // After the furthest point: where the mission began is read from how far the walk has got.
    if (currMissionId && currMissionStart) {
      this.setMissionStart(currMissionId, { lat: currMissionStart.lat, lng: currMissionStart.lng });
    }
  }

  /**
   * How far an open row's walk got, read from what it has seen of the street: the last saved position can be behind
   * that, or off the street. A pano credits a window either side of itself, so it stood a window short of the far end
   * (nearer than that when the window ran off the street's end, which the next pano makes up).
   *
   * @param {number} lengthM - The street's length in meters.
   * @returns {number} Meters from the street's start; 0 when the row has seen none of the street.
   */
  #furthestSeenM(lengthM) {
    // The ranges sit in the server's frame; a reversed street is walked from its other end.
    const seen = this.#properties.startPointReversed
      ? this.#coveredRanges.map(([startM, endM]) => [lengthM - endM, lengthM - startM]).reverse()
      : this.#coveredRanges;
    const windowM = this.#streetCoverage.pano_window_m;
    // Where a street closes on itself, a pano by its start can have seen its last stretch (#6112): one a pano search
    // from the start reaches, plus its window. What begins that near the end is no sign the walk got there.
    const fromStartM = lengthM - Task.ON_STREET_MAX_DISTANCE_M - windowM;
    const walked = this.#roundM === null ? seen : seen.filter(([startM]) => startM < fromStartM);
    return walked.length > 0 ? Math.max(walked.at(-1)[1] - windowM, 0) : 0;
  }

  /** @param {number} furthestM - How far along the street (m) the walk has got; the point is put on its line. */
  #setFurthestM(furthestM) {
    this.#furthestM = furthestM;
    this.#furthestPoint = turf.along(this.#geojson, furthestM, { units: 'meters' });
  }

  reverseStreetDirection() {
    this.reverseCoordinates();
    this.#properties.startPointReversed = !this.#properties.startPointReversed;
    this.#setFurthestM(0);
    this.#standingM = null;
  }

  /**
   * Choose whether to reverse street direction based on the current position (should be where prev task ends).
   * @param {{lat: number, lng: number}} currentLatLng - User's current position
   */
  setStreetEdgeDirection(currentLatLng) {
    const coords = this.#geojson.geometry.coordinates;
    const here = turf.point([currentLatLng.lng, currentLatLng.lat]);
    const d1 = turf.distance(coords[0], here, { units: 'meters' });
    const d2 = turf.distance(coords[coords.length - 1], here, { units: 'meters' });

    // If current position is closer to the end point than the start point, reverse the street direction.
    if (d2 < d1) {
      this.reverseStreetDirection();
    }
  }

  /**
   * The current street as the minimap draws it: the audited half and the walk-this-way half (#4639).
   * @returns {MinimapStreetLine[]}
   */
  #currentStreetLines() {
    return [
      { kind: 'audited', coordinates: this.#walkedCoordinates() },
      { kind: 'remaining', coordinates: this.unwalkedRemainder().geometry.coordinates },
    ];
  }

  #walkedCoordinates() {
    return this.#stretch(0, this.#furthestM).geometry.coordinates;
  }

  /**
   * The street's line between two distances along it, never between two points: a loop's start and end are one (#6112).
   * @param {number} fromM - Meters from the street's start.
   * @param {number} toM - Meters from the street's start.
   * @returns {GeoJSON.Feature<GeoJSON.LineString>} With nothing between the two, one point twice.
   */
  #stretch(fromM, toM) {
    const meters = { units: /** @type {const} */ ('meters') };
    const lengthM = this.lineDistance(meters);
    const from = Math.min(Math.max(fromM, 0), lengthM);
    const to = Math.min(Math.max(toM, 0), lengthM);
    if (to - from <= 0) {
      const at = turf.along(this.#geojson, from, meters).geometry.coordinates;
      return turf.lineString([at, at]);
    }
    return turf.cleanCoords(turf.lineSliceAlong(this.#geojson, from, to, meters));
  }

  /**
   * The part of the street a mission covered: from where the mission began on it (else its start) to its end once
   * complete, else to the furthest point reached.
   * @param {number} missionId
   * @returns {GeoJSON.Position[]} One point twice when the mission covered none of it.
   */
  coordinatesWalkedIn(missionId) {
    const beganAtM = this.#missionStartsM[missionId];
    if (beganAtM === undefined && this.isComplete()) return this.#geojson.geometry.coordinates;
    const reachedM = this.isComplete() ? this.lineDistance({ units: 'meters' }) : this.#furthestM;
    const fromM = beganAtM ?? 0;
    return this.#stretch(Math.min(fromM, reachedM), Math.max(fromM, reachedM)).geometry.coordinates;
  }

  /**
   * @param {number} missionId
   * @returns {?GeoJSON.Position[]} The part of the street walked before the mission began on it; null when the
   *   mission did not begin on this street.
   */
  coordinatesWalkedBefore(missionId) {
    const beganAtM = this.#missionStartsM[missionId];
    return beganAtM === undefined ? null : this.#stretch(0, beganAtM).geometry.coordinates;
  }

  /**
   * Closing on itself: the street's end is within a pano search of its start, as on a loop or a street that curls
   * back (#6112), so a pano by the gap is beside both ends. The length cap leaves out a short straight street.
   * @param {number} lengthM - The street's length in meters.
   * @returns {?number} Meters round the street and back across the gap to its start; null when it doesn't close.
   */
  #distanceRoundM(lengthM) {
    const coords = this.#geojson.geometry.coordinates;
    const gapM = turf.distance(coords[0], coords[coords.length - 1], { units: 'meters' });
    const closes = gapM < Math.min(Task.ON_STREET_MAX_DISTANCE_M, lengthM * Task.END_PROXIMITY_MAX_FRACTION);
    return closes ? lengthM + gapM : null;
  }

  /**
   * On a street that closes on itself, reads a distance the short way round from a place along it: below 0 is behind
   * the start, over the length past the end.
   * @param {number} alongM - Meters from the street's start to the nearest point on its line.
   * @param {number} [fromM] - The place to read from; where the labeler last stood, else the furthest point reached.
   * @returns {number} The same distance on any other street.
   */
  #readAlong(alongM, fromM = this.#standingM ?? this.#furthestM) {
    if (this.#roundM === null) return alongM;
    return alongM + Math.round((fromM - alongM) / this.#roundM) * this.#roundM;
  }

  /**
   * Where a pano stands along the street when the walk's search found it near a point of the street. Where a street
   * closes on itself the pano's nearest point on the line can be on another stretch than the one searched, so it is
   * read from the point searched, and counts only within the search radius of that point along the street: the search
   * then takes panos in the street's order, however far apart they stand.
   * @param {{lat: number, lng: number}} latLng - Where the pano is.
   * @param {number} searchedAtM - How far along the street (m) the point searched is.
   * @returns {?number} Meters from the street's start; null when the pano belongs to another stretch.
   */
  placeNear(latLng, searchedAtM) {
    const meters = { units: /** @type {const} */ ('meters') };
    const snapped = turf.nearestPointOnLine(this.#geojson, turf.point([latLng.lng, latLng.lat]), meters);
    if (this.#roundM === null) return snapped.properties.location;
    const alongM = this.#readAlong(snapped.properties.location, searchedAtM);
    if (Math.abs(alongM - searchedAtM) > Task.ON_STREET_MAX_DISTANCE_M) return null;
    return Math.min(Math.max(alongM, 0), this.lineDistance(meters));
  }

  /**
   * Stands the labeler where the search found the pano it landed them on, so the landing is read as the search read
   * it. Read from where they stood before, a hop of over half the way round would count as a step back.
   * @param {{lat: number, lng: number}} latLng - Where the pano is.
   * @param {number} searchedAtM - How far along the street (m) the point searched is.
   */
  standWhereSearched(latLng, searchedAtM) {
    if (this.#roundM === null) return;
    const snapped = turf.nearestPointOnLine(this.#geojson, turf.point([latLng.lng, latLng.lat]), { units: 'meters' });
    this.#standingM = this.#readAlong(snapped.properties.location, searchedAtM);
  }

  /**
   * Set the isComplete status to true.
   */
  complete() {
    this.#status.isComplete = true;
    this.#properties.completedByAnyUser = true;
    this.#properties.needsReaudit = false;
    this.#properties.mappedByThisUser = true; // They have now mapped it, whoever did the earlier pass.
    this.#properties.priority = 1 / (1 + (1 / this.#properties.priority));
  }

  getAuditTaskId() {
    return this.#properties.auditTaskId;
  }

  /**
   * Get the GeoJSON representation of the street.
   * @returns {GeoJSON.Feature<GeoJSON.LineString>}
   */
  getGeoJSON() {
    return this.#geojson;
  }

  /**
   * Get the last coordinate in the geojson.
   * @returns {{lat: number, lng: number}}
   */
  getEndCoordinate() {
    const len = this.#geojson.geometry.coordinates.length - 1;
    return { lat: this.#geojson.geometry.coordinates[len][1], lng: this.#geojson.geometry.coordinates[len][0] };
  }

  /**
   * Return the property.
   * @param {string} key - Field name
   * @returns {null}
   */
  getProperty(key) {
    return key in this.#properties ? this.#properties[key] : null;
  }

  /**
   * Get the first coordinate in the geojson
   * @returns {{lat: number, lng: number}}
   */
  getStartCoordinate() {
    return { lat: this.#geojson.geometry.coordinates[0][1], lng: this.#geojson.geometry.coordinates[0][0] };
  }

  /**
   * Where a walk enters this street: its start, or on a part-walked street (#5370) the furthest point reached, since
   * the walked part is never walked again.
   * @returns {{lat: number, lng: number}}
   */
  getEntryCoordinate() {
    if (!this.isResumed()) return this.getStartCoordinate();
    const [lng, lat] = this.#furthestPoint.geometry.coordinates;
    return { lat, lng };
  }

  /**
   * Returns the street edge id of the current task.
   */
  getStreetEdgeId() {
    return this.#geojson.properties.street_edge_id;
  }

  getStreetPriority() {
    return this.#properties.priority;
  }

  /**
   * This task's place in a route's walking order, for sorting route tasks.
   *
   * Position is the real ordering — an editable route can insert a street mid-route, so the serial routeStreetId
   * only orders correctly for routes saved before editing existed.
   *
   * @returns {?number} null when the task isn't part of a route.
   */
  getWalkOrder() {
    return this.#properties.routeStreetPosition ?? this.#properties.routeStreetId;
  }

  /**
   * Stamps this street's step in the neighborhood mission's planned walk, which nextTask follows the way it follows a
   * route's saved order (#5526). Kept apart from getWalkOrder: the stuck-pano set and the crumbs memo key on a route's
   * order, which names a walk for good, while a planned position changes on every replan.
   *
   * @param {?number} position - The step index in the plan, or null to take the street out of the plan.
   */
  setPlannedPosition(position) {
    this.#plannedPosition = position;
  }

  /** @returns {?number} This street's step in the current planned walk, or null when it is not in one. */
  getPlannedPosition() {
    return this.#plannedPosition;
  }

  /**
   * Marks whether the minimap previews this street as one of the next few of the planned walk. WalkPlanLayer decides;
   * the task only remembers it so minimapLines can draw the street as the path ahead.
   *
   * @param {boolean} plannedAhead - True to draw the street as the route ahead, false for quiet context.
   */
  setPlannedAhead(plannedAhead) {
    this.#plannedAhead = plannedAhead;
  }

  /** @returns {boolean} Whether the minimap is previewing this street as part of the planned walk ahead. */
  isPlannedAhead() {
    return this.#plannedAhead;
  }

  /**
   * Returns an integer in the range 0 to n-1, where larger n means higher priority.
   *
   * Explanation:
   * We want to split the range [0,1] into n = 4 ranges, each sub-range has a length of 1 / n = 1 / 4 = 0.25.
   * To get the discretized order, we take the floor(priority / 0.25), which brings [0,0.25) -> 0, [0.25,0.5) -> 1,
   * [0.5,0.75) -> 2, [0.75,1) -> 3, and 1 -> 4. But we really want [0.75-1] -> 3, so instead of
   * floor(priority / (1 / n)), we have min(floor(priority / (1 / n)), n - 1).
   * @returns {number}
   */
  getStreetPriorityDiscretized() {
    const n = 4;
    return Math.min(Math.floor(this.#geojson.properties.priority / (1 / n)), n - 1);
  }

  /**
   * @param {{lat: number, lng: number}} latLng - Where a pano sits.
   * @param {number} [searchedAtM] - For a pano the walk's search found: how far along the street (m) it searched,
   *   which is where the pano is read from (placeNear). Left out, it is read from where the labeler stands.
   * @returns {boolean} Whether a step there advances the walk: on-street, MIN_STEP_ADVANCE_M past the furthest point.
   */
  advancesWalk(latLng, searchedAtM) {
    const meters = { units: /** @type {const} */ ('meters') };
    // Past the on-street bound a pano can't move the furthest point, so every search from it would start over.
    const point = turf.point([latLng.lng, latLng.lat]);
    if (turf.pointToLineDistance(point, this.#geojson, meters) >= Task.ON_STREET_MAX_DISTANCE_M) return false;
    const alongM = searchedAtM === undefined
      ? this.getDistanceFromStart(latLng, meters)
      : this.placeNear(latLng, searchedAtM);
    return alongM !== null && alongM - this.#furthestM >= Task.MIN_STEP_ADVANCE_M;
  }

  /**
   * Whether a step from one pano to another hops further down the street than recordVisit credits as walked, so the
   * ground between would go unseen. Never for a pano off the street, which is another street's.
   * @param {{lat: number, lng: number}} from - Where the labeler stands.
   * @param {{lat: number, lng: number}} to - Where the step would land.
   * @returns {boolean}
   */
  hopLeavesGap(from, to) {
    const meters = { units: /** @type {const} */ ('meters') };
    const offStreet = ({ lat, lng }) => (
      turf.pointToLineDistance(turf.point([lng, lat]), this.#geojson, meters) > Task.ON_STREET_MAX_DISTANCE_M
    );
    if (offStreet(from) || offStreet(to)) return false;
    const hopM = this.getDistanceFromStart(to, meters) - this.getDistanceFromStart(from, meters);
    return hopM > this.#streetCoverage.max_hop_m;
  }

  /**
   * @param {{units: import('@turf/turf').Units}} [units={units: 'kilometers'}] - The distance unit
   * @returns {number}
   */
  getAuditedDistance(units = { units: 'kilometers' }) {
    return turf.convertLength(this.#furthestM, 'meters', units.units);
  }

  /**
   * Credits what a pano shows of this street (#5733): a window either side of it, plus the stretch back to the previous
   * on-street pano when the hop is short enough to have been walked. A pano off the street breaks that chain.
   *
   * @param {{lat: number, lng: number}} latLng - The pano the labeler is standing at.
   * @returns {boolean} Whether the pano counted as on this street.
   */
  recordVisit(latLng) {
    const point = turf.point([latLng.lng, latLng.lat]);
    const snapped = turf.nearestPointOnLine(this.#geojson, point, { units: 'meters' });
    if (snapped.properties.dist > Task.ON_STREET_MAX_DISTANCE_M) {
      this.#lastOnStreetM = null;
      return false;
    }
    this.#standingM = this.#readAlong(snapped.properties.location);
    const lengthM = this.lineDistance({ units: 'meters' });
    // Measured from the server's first coordinate, so a revisit from the other end lands in the same frame.
    const alongM = this.#properties.startPointReversed
      ? lengthM - snapped.properties.location
      : snapped.properties.location;
    const windowM = this.#streetCoverage.pano_window_m;
    /** @type {Array<[number, number]>} */
    const ranges = [...this.#coveredRanges, [alongM - windowM, alongM + windowM]];
    if (this.#lastOnStreetM !== null && Math.abs(alongM - this.#lastOnStreetM) <= this.#streetCoverage.max_hop_m) {
      ranges.push([Math.min(alongM, this.#lastOnStreetM), Math.max(alongM, this.#lastOnStreetM)]);
    }
    this.#coveredRanges = Task.mergeRanges(ranges, lengthM);
    this.#lastOnStreetM = alongM;
    return true;
  }

  /**
   * Ends the chain of consecutive on-street panos when the labeler leaves for another street: coming back within a
   * hop of where they left would otherwise credit the stretch between as walked.
   */
  resetVisitChain() {
    this.#lastOnStreetM = null;
    this.#standingM = null;
  }

  /**
   * The same merge as the server's StreetCoverage.merge, so both sides agree on what a list means.
   *
   * @param {Array<[number, number]>} ranges - Any mix of ranges, in any order.
   * @param {number} lengthM - The street's length in meters.
   * @returns {Array<[number, number]>} Clipped to the street, sorted, disjoint, to a decimeter.
   */
  static mergeRanges(ranges, lengthM) {
    // Rounded first, then clipped: rounding after could push an end past the street, which turf can't slice.
    const roundDm = (m) => Math.round(m * 10) / 10;
    const clip = (m) => Math.min(Math.max(roundDm(m), 0), lengthM);
    const clipped = ranges
      .filter((range) => Array.isArray(range) && range.length === 2 && range.every(Number.isFinite))
      .map(([startM, endM]) => [clip(startM), clip(endM)])
      .filter(([startM, endM]) => endM > startM)
      .sort((a, b) => a[0] - b[0] || a[1] - b[1]);
    const merged = [];
    for (const [startM, endM] of clipped) {
      const last = merged[merged.length - 1];
      if (last && startM <= last[1]) last[1] = Math.max(last[1], endM);
      else merged.push([startM, endM]);
    }
    return merged;
  }

  /** @returns {Array<[number, number]>} A copy of the covered ranges, in the server's frame. */
  getCoveredRanges() {
    return this.#coveredRanges.map(([startM, endM]) => [startM, endM]);
  }

  /** @param {Array<[number, number]>} ranges - The server's merged list, which can hold an earlier session's. */
  setCoveredRanges(ranges) {
    this.#coveredRanges = Task.mergeRanges(ranges, this.lineDistance({ units: 'meters' }));
  }

  /** @returns {number} Meters of this street the covered ranges add up to. */
  getCoveredDistanceM() {
    return this.#coveredRanges.reduce((sum, [startM, endM]) => sum + (endM - startM), 0);
  }

  /**
   * Mirrors the server's StreetCoverage.coveredEnough, so the street ends and is drawn done the moment it counts.
   * @returns {boolean}
   */
  isCoveredEnough() {
    if (this.#coveredRanges.length === 0) return false;
    const lengthM = this.lineDistance({ units: 'meters' });
    const coveredM = this.getCoveredDistanceM();
    return Math.max(0, lengthM - coveredM) <= this.#streetCoverage.max_uncovered_m
      && coveredM >= this.#streetCoverage.min_covered_frac * lengthM;
  }

  /**
   * The covered ranges as pieces of the street's geometry, for the minimap.
   * @param {MinimapStreetLine['kind']} kind - The MinimapStyle line kind to draw them as.
   * @returns {MinimapStreetLine[]}
   */
  #coveredLines(kind) {
    const lengthM = this.lineDistance({ units: 'meters' });
    return this.#coveredRanges.map(([startM, endM]) => {
      // The ranges sit in the server's frame; the geometry may have been reversed to walk the other way.
      const [fromM, toM] = this.#properties.startPointReversed ? [lengthM - endM, lengthM - startM] : [startM, endM];
      const piece = turf.lineSliceAlong(this.#geojson, fromM, toM, { units: 'meters' });
      return { kind, coordinates: piece.geometry.coordinates };
    });
  }

  /**
   * How far along the street a position falls, from its start. Where a street closes on itself, a position by the
   * gap counts as the start or the end, whichever the labeler is nearer (#readAlong).
   *
   * @param {{lat: number, lng: number}} latLng - The position to measure to.
   * @param {{units: import('@turf/turf').Units}} [units] - The distance unit, default 'kilometers'
   * @returns {number} From 0 to the street's length, in the unit asked for.
   */
  getDistanceFromStart(latLng, units = { units: 'kilometers' }) {
    const meters = { units: /** @type {const} */ ('meters') };
    const snapped = turf.nearestPointOnLine(this.#geojson, turf.point([latLng.lng, latLng.lat]), meters);
    const alongM = Math.min(Math.max(this.#readAlong(snapped.properties.location), 0), this.lineDistance(meters));
    return turf.convertLength(alongM, 'meters', units.units);
  }

  /**
   * Whether a position counts as the end of this street.
   *
   * Two ways to qualify. Within `threshold` of the endpoint, where the threshold is capped at a fraction of the
   * street's length: a distance that reads as "basically at the end" of a full block is most of a short one, and
   * every caller inherits that, so the cap lives here rather than at each call site (#4640). Or past or beside it:
   * the position projects onto the street within that capped distance of the endpoint, is within the uncapped
   * `threshold` of it, and is close enough to the street's line to count as on the street at all. Imagery is under
   * no obligation to put a pano near a street's endpoint — Mapillary spacing is 10–15 m, and a divided road chops
   * residential streets into stubs shorter than that — so on the capped test alone a short street can be
   * unfinishable from every pano that exists, and the labeler cycles the panos around its endpoint forever (#5350).
   * The uncapped bound is what keeps a pano well down the next street from counting as the end of this one, and the
   * on-street bound is the same one updateTheFurthestPointReached applies, so a pano that could never have advanced
   * along the street cannot finish it either.
   *
   * On a street that closes on itself the first way counts only once the walk has come round to its end (#6112).
   *
   * @param {{lat: number, lng: number}} latLng - The user's current location
   * @param {number} [threshold=10] - Distance threshold in meters
   * @returns {boolean}
   */
  isAtEnd(latLng, threshold = 10) {
    const coords = this.#geojson.geometry.coordinates;
    const streetLengthM = this.lineDistance({ units: 'meters' });
    const effectiveThreshold = streetLengthM > 0
      ? Math.min(threshold, streetLengthM * Task.END_PROXIMITY_MAX_FRACTION)
      : threshold;
    const point = turf.point([latLng.lng, latLng.lat]);
    const distToEnd = turf.distance(point, coords[coords.length - 1], { units: 'meters' });
    if (distToEnd < effectiveThreshold && this.#roundM === null) return true;
    if (distToEnd >= threshold) return false;
    return turf.pointToLineDistance(point, this.#geojson, { units: 'meters' }) < Task.ON_STREET_MAX_DISTANCE_M
      && this.getDistanceFromStart(latLng, { units: 'meters' }) >= streetLengthM - effectiveThreshold;
  }

  /**
   * Returns if the task was completed or not.
   * @returns {boolean}
   */
  isComplete() {
    return this.#status.isComplete;
  }

  /**
   * Records that this session's imagery sweep ran out here and the labeler was moved on, so navigation stops
   * offering the street back and the minimap stops drawing it as unwalked. Nothing about this reaches the server.
   */
  giveUpOnImagery() {
    this.#status.givenUpOnImagery = true;
  }

  /**
   * @returns {boolean} Whether this session already gave up on the street for lack of imagery.
   */
  wasGivenUpOnImagery() {
    return this.#status.givenUpOnImagery;
  }

  /** @returns {boolean} Whether the labeler still has something to do here. */
  isLeftToWalk() {
    return !this.#status.isComplete && !this.#status.givenUpOnImagery && !this.#status.reportedNoImagery;
  }

  /**
   * Whether this street came back as the labeler's own unfinished work rather than as a fresh street (#5370).
   *
   * True of any task backed by an open audit_task row, which includes the street already in progress on an ordinary
   * page load and a free-exploration drop-in (#4451) — those carry an id too. That breadth is right for the guards
   * (none of them should restart such a street) but wrong for counting resumes; see `cameFromTaskList`.
   *
   * @returns {boolean} True when an incomplete audit_task row backs this task.
   */
  isResumed() {
    return this.#status.resumed;
  }

  /**
   * Records that this task came from the mid-session `/tasks` list rather than from the page payload.
   *
   * @returns {void}
   */
  markFromTaskList() {
    this.#status.fromTaskList = true;
  }

  /**
   * Whether this task came from the mid-session `/tasks` list.
   *
   * With `isResumed()`, this is what identifies the case #5370 is about: the chooser landing on a street the labeler
   * abandoned earlier. The page payload's task never reaches here, so a reload of the street in progress and a
   * drop-in session are both excluded.
   *
   * @returns {boolean}
   */
  cameFromTaskList() {
    return this.#status.fromTaskList;
  }

  /**
   * The distance already walked on this street before this session, handed over exactly once.
   *
   * The mission bar counts the current street's audited distance, so switching onto a street with metres already on
   * it would jump the bar by that much — the server's mission progress already includes them. Single-shot as a
   * defence against `setCurrentTask` being called twice for the same task (a re-render, a jump that resolves to the
   * street already current), which would otherwise subtract those metres from the offset a second time.
   *
   * @returns {number} Kilometres walked before this session, or 0 if they have already been claimed.
   */
  claimSavedProgress() {
    if (this.#status.progressClaimed) return 0;
    this.#status.progressClaimed = true;
    return this.getAuditedDistance();
  }

  /**
   * Checks if the current task is connected to the given task.
   *
   * A part-walked target is measured from where the labeler will actually land on it — its furthest point reached —
   * not from its endpoints. Connectivity is what decides whether the switch shows the label-before-jump prompt, so a
   * street that starts at this junction but was already walked 70 m in would otherwise teleport the labeler into the
   * middle of it with no warning (#5370).
   *
   * @param {Task} task - The task to check if this task is close to
   * @param {number} threshold - Distance threshold in km, unless specified in unit parameter
   * @param {{units: import('@turf/turf').Units}} [units] - The distance unit, default 'kilometers'
   * @returns {boolean} true this task's endpoint is within threshold distance of either endpoint of given task
   */
  isConnectedTo(task, threshold, units) {
    if (!units) units = { units: 'kilometers' };

    const lastCoordinate = this.getEndCoordinate();
    const p = turf.point([lastCoordinate.lng, lastCoordinate.lat]);
    const targetStart = task.getStartCoordinate();
    const targetEnd = task.getEndCoordinate();
    const targets = task.isResumed()
      ? [task.getFurthestPointReached()]
      : [turf.point([targetStart.lng, targetStart.lat]), turf.point([targetEnd.lng, targetEnd.lat])];

    return targets.some((target) => turf.distance(p, target, units) < threshold);
  }

  /**
   * Get the line distance of the task street edge
   * @param {{units: import('@turf/turf').Units}} [units] - The distance unit, default 'kilometers'
   * @returns {number} The length of the street in the given units
   */
  lineDistance(units) {
    if (!units) units = { units: 'kilometers' };
    return turf.length(this.#geojson, units);
  }

  /**
   * The point halfway along the street.
   *
   * Preferred over either endpoint when asking a geocoder what this street is called: endpoints sit at
   * intersections, where the nearest named thing is as likely to be the cross street.
   *
   * @returns {{lat: number, lng: number}} The midpoint of the street geometry.
   */
  getMidpoint() {
    const midpoint = turf.along(this.#geojson, this.lineDistance() / 2);
    return { lat: midpoint.geometry.coordinates[1], lng: midpoint.geometry.coordinates[0] };
  }

  /**
   * What identifies this task's lines on the minimap. A route can walk a street twice (out and back), as two tasks
   * with one street id, so on a route it's the route_street row; a region has each street once.
   * @returns {string}
   */
  minimapKey() {
    const routeStreetId = this.getProperty('routeStreetId') ?? null;
    return routeStreetId !== null ? `route-street-${routeStreetId}` : `street-${this.getStreetEdgeId()}`;
  }

  /**
   * This street's lines on the minimap, in the encoding that fits its state (see MinimapStyle.streetLayers). A half
   * that turf slices down to a single point, when the furthest point sits on an endpoint, is dropped by the minimap.
   *
   * @param {object} context - What the task can't know on its own.
   * @param {boolean} context.exploreAddressMode - Free exploration draws only what the labeler has earned (#5733,
   *   #4451): with no route, unwalked streets and the walk-this-way half stay off the map.
   * @param {boolean} context.current - Whether this is the street being walked.
   * @param {boolean} context.route - Whether the streets form a designated route.
   * @returns {MinimapStreetLine[]} Nothing to draw is an empty list.
   */
  minimapLines({ exploreAddressMode, current, route }) {
    const wholeStreet = (kind) => [{ kind, coordinates: this.#geojson.geometry.coordinates }];

    if (exploreAddressMode) {
      if (this.isComplete() || this.isCoveredEnough()) return wholeStreet('completed');
      if (this.#coveredRanges.length > 0) return this.#coveredLines('completed');
      return [];
    }

    // A street this session gave up on for lack of imagery draws as walked: the labeler did everything the tool let
    // them, and a grey gap in an otherwise finished route reads as their omission.
    if (this.isComplete() || this.wasGivenUpOnImagery()) return wholeStreet('completed');
    if (current) return this.#currentStreetLines();
    if (this.isResumed() && this.getAuditedDistance() > 0) {
      // Part-walked and not the street being walked right now: show the split, so the labeler can see at a glance
      // which of the streets they left behind still have something on them (#5370). Once it becomes the current
      // street the branch above draws the same split with the route styling.
      return [
        { kind: 'completed', coordinates: this.#walkedCoordinates() },
        {
          kind: this.#plannedAhead ? 'remaining' : 'other',
          coordinates: this.unwalkedRemainder().geometry.coordinates,
        },
      ];
    }
    // On a route every street ahead is part of the planned path, so it is painted as route-to-walk (dashed, with
    // chevrons, over a white casing), the same as the current street's remaining half and RouteBuilder, so the whole
    // route reads as one arrowed path. A neighborhood mission's planned walk gets the same treatment only for the next
    // few streets WalkPlanLayer previews (#5526), since chevrons on the whole region would bury the path ahead.
    return wholeStreet(route || this.#plannedAhead ? 'remaining' : 'other');
  }

  /**
   * The unwalked part of the street: from the furthest point the user has reached to the street's end. Shared by
   * the forward walk, the compass, and the minimap's forward crumbs so they agree on what "ahead" means.
   * @returns {GeoJSON.Feature<GeoJSON.LineString>}
   */
  unwalkedRemainder() {
    return this.#stretch(this.#furthestM, this.lineDistance({ units: 'meters' }));
  }

  /**
   * The heading from a position toward the next goal along the street: 15 m further along the unwalked remainder,
   * or its end if less remains. On route this is the way forward; off route it points back toward the route.
   * @param {{lat: number, lng: number}} latLng - Where the labeler stands.
   * @returns {number} Degrees clockwise from true north, in [0, 360).
   */
  headingAlongRoute(latLng) {
    const remainder = this.unwalkedRemainder();
    const distIncrement = Math.min(0.015, turf.length(remainder));
    const goalLoc = turf.along(remainder, distIncrement).geometry.coordinates;
    return (turf.bearing([latLng.lng, latLng.lat], goalLoc) + 360) % 360;
  }

  /** @returns {number} The way the street runs as it ends: degrees clockwise from true north, in [0, 360). */
  headingAtEnd() {
    const coords = this.#geojson.geometry.coordinates;
    const shortOfEnd = turf.along(this.#geojson, Math.max(turf.length(this.#geojson) - 0.015, 0)).geometry.coordinates;
    return (turf.bearing(shortOfEnd, coords[coords.length - 1]) + 360) % 360;
  }

  /**
   * The street from where a position falls on it to one of its ends, whatever has been walked: free exploration
   * steps along a street either way (#5968), where unwalkedRemainder() only leads on from the furthest point.
   * @param {{lat: number, lng: number}} latLng - Where the labeler stands.
   * @param {boolean} towardEnd - Toward the street's end; false for toward its start.
   * @returns {GeoJSON.Feature<GeoJSON.LineString>} Starts at the position's nearest point on the street.
   */
  streetFrom(latLng, towardEnd) {
    const here = turf.nearestPointOnLine(this.#geojson, turf.point([latLng.lng, latLng.lat]));
    const length = turf.length(this.#geojson);
    const at = Math.min(Math.max(here.properties.location, 0), length);
    // Cut by distance along the street, not between two points: on a loop the ends are one point, and two points on
    // one segment come back in the order named.
    const [from, to] = towardEnd ? [at, length] : [0, at];
    if (to - from <= 0) return turf.lineString([here.geometry.coordinates, here.geometry.coordinates]);
    const stretch = turf.lineSliceAlong(this.#geojson, from, to);
    if (!towardEnd) stretch.geometry.coordinates.reverse();
    return stretch;
  }

  /**
   * @param {{lat: number, lng: number}} latLng - Where the labeler stands.
   * @param {boolean} towardEnd - Toward the street's end; false for toward its start.
   * @returns {?number} Degrees clockwise from true north to 15 m down the street that way (its end if nearer); null
   *   when too little street is left that way for any pano to count as a step down it.
   */
  headingAlongStreet(latLng, towardEnd) {
    const stretch = this.streetFrom(latLng, towardEnd);
    const length = turf.length(stretch);
    if (length * 1000 < Task.MIN_STEP_ADVANCE_M) return null;
    const goalLoc = turf.along(stretch, Math.min(0.015, length)).geometry.coordinates;
    // From the labeler's place on the street, not where they stand: from off to one side, both ways would point in
    // at the street and the two arrows would close on each other.
    return (turf.bearing(stretch.geometry.coordinates[0], goalLoc) + 360) % 360;
  }

  /**
   * @param {GeoJSON.Feature<GeoJSON.LineString>} stretch - From streetFrom().
   * @param {{lat: number, lng: number}} latLng - Where a pano sits.
   * @returns {boolean} Whether a step there goes down the stretch: MIN_STEP_ADVANCE_M or more from its start. A pano
   *   behind or beside the start falls on the start itself.
   */
  static isStepDown(stretch, latLng) {
    const snapped = turf.nearestPointOnLine(stretch, turf.point([latLng.lng, latLng.lat]), { units: 'meters' });
    return snapped.properties.location >= Task.MIN_STEP_ADVANCE_M;
  }

  /**
   * Whether a position is close enough to this street to count as on its route.
   * @param {{lat: number, lng: number}} latLng
   * @returns {boolean}
   */
  isNearRoute(latLng) {
    return turf.pointToLineDistance(turf.point([latLng.lng, latLng.lat]), this.#geojson) < Task.CLOSE_TO_ROUTE_KM;
  }

  /**
   * Where a pano counts as standing for walking this street (#6055). Mapillary gives each pano two positions: its
   * structure-from-motion one (`lat/lng`) and its raw GPS fix (`rawLat/rawLng`). Either can be the wrong one. The SfM
   * position can bow tens of meters off a long straight street (Rio Linda's street 397 drifted 50 m while its GPS
   * stayed within 5 m), and raw GPS can bounce off tall buildings where SfM holds the street. The street itself says
   * which to trust: the SfM position while it is on the street, else the GPS fix if that is, else the SfM one.
   * Stored positions (pano_data, labels) keep the SfM one; this only decides where the walk stands.
   *
   * @example
   * // SfM 45 m off the street, GPS 1 m off: the walk stands at the GPS fix.
   * task.walkPosition({ panoId: 'p', lat: 38.6881, lng: -121.4759, rawLat: 38.6881, rawLng: -121.4754 });
   *
   * @template {{lat: number, lng: number, rawLat?: number, rawLng?: number}} P
   * @param {P} position - A pano's position, with its raw fix when the provider has a separate one.
   * @returns {P} The same object when the SfM position stands; otherwise a copy with `lat/lng` set to the raw fix.
   */
  walkPosition(position) {
    const { lat, lng, rawLat, rawLng } = position;
    if (!Number.isFinite(rawLat) || !Number.isFinite(rawLng) || (rawLat === lat && rawLng === lng)) return position;
    const meters = { units: /** @type {const} */ ('meters') };
    const offStreetM = (pLat, pLng) => turf.pointToLineDistance(turf.point([pLng, pLat]), this.#geojson, meters);
    if (offStreetM(lat, lng) < Task.ON_STREET_MAX_DISTANCE_M) return position;
    if (offStreetM(rawLat, rawLng) >= Task.ON_STREET_MAX_DISTANCE_M) return position;
    return { ...position, lat: rawLat, lng: rawLng };
  }

  /**
   * Flip the coordinates of the linestring if the last point is closer to the endpoint of the current street segment.
   */
  reverseCoordinates() {
    this.#geojson.geometry.coordinates.reverse();
  }

  setProperty(key, value) {
    this.#properties[key] = value;
  }

  getMissionStart(missionId) {
    return this.#missionStarts[missionId];
  }

  /**
   * @param {number} missionId
   * @param {{lat: number, lng: number}} missionStart - Where on this street the mission began.
   */
  setMissionStart(missionId, missionStart) {
    this.#missionStarts[missionId] = missionStart;
    // Read now, while the labeler stands there: later, a start by the gap of a street that closes on itself could
    // read as its end (#6112).
    this.#missionStartsM[missionId] = this.getDistanceFromStart(missionStart, { units: 'meters' });
  }

  getFurthestPointReached() {
    return this.#furthestPoint;
  }

  /**
   * Moves the furthest point reached up to a position that is on the street and further along it.
   * @param {{lat: number, lng: number}} currentLatLng - Where the labeler stands.
   */
  updateTheFurthestPointReached(currentLatLng) {
    const meters = { units: /** @type {const} */ ('meters') };
    const point = turf.point([currentLatLng.lng, currentLatLng.lat]);
    if (turf.pointToLineDistance(point, this.#geojson, meters) >= Task.ON_STREET_MAX_DISTANCE_M) return;
    const alongM = this.getDistanceFromStart(currentLatLng, meters);
    if (alongM <= this.#furthestM) return;
    this.#furthestM = alongM;
    this.#furthestPoint = point;
  }
}
