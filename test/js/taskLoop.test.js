/**
 * A street that ends at the point it starts from, or beside it (#6112). A pano by that gap is beside both ends, and
 * where it falls along the street depends on which way the labeler came. Read wrong, a pano a few meters from the
 * start counts as the street's last and the street is given up as missing imagery with nothing seen.
 *
 * The loop is Chicago's 239264 as the client receives it, 172 m round a block. Real turf: the question is what a
 * projection onto real geometry says.
 */

import * as turf from '@turf/turf';
import { loadModules } from './loader.js';

let Task;

const COVERAGE = { pano_window_m: 10, max_hop_m: 50, max_uncovered_m: 50, min_covered_frac: 0.5 };
const METERS = { units: /** @type {const} */ ('meters') };
const LOOP = [
  [-87.6470665, 41.8665874], [-87.6473504, 41.8665829], [-87.6473957, 41.8665814], [-87.6474489, 41.8665811],
  [-87.6474572, 41.8668365], [-87.6473981, 41.8668383], [-87.6474008, 41.8669956], [-87.6474005, 41.8670115],
  [-87.6470644, 41.8670186], [-87.6470074, 41.8670198], [-87.6469772, 41.8665881], [-87.6470467, 41.8665878],
  [-87.6470665, 41.8665874],
];
const LOOP_M = turf.length(turf.lineString(LOOP), METERS);
// 3 m off the closing point, to either side of it. The nearest point on the line is on the loop's last stretch for
// one and on its first stretch for the other.
const BESIDE_THE_END = { lat: LOOP[0][1] + 0.00003, lng: LOOP[0][0] };
const BESIDE_THE_START = { lat: LOOP[0][1] - 0.00003, lng: LOOP[0][0] };

/**
 * @param {number[][]} coordinates - The street's [lng, lat] vertices.
 * @param {object} [properties] - Extra properties, as /tasks serves them.
 * @returns {object} A task over the street.
 */
function streetTask(coordinates, properties = {}) {
  return new Task({
    type: 'Feature',
    geometry: { type: 'LineString', coordinates: coordinates.map((coordinate) => [...coordinate]) },
    properties: { street_edge_id: 239264, task_start: '2026-12-08T18:00:00Z', ...properties },
  }, COVERAGE, false);
}
const loopTask = (properties) => streetTask(LOOP, properties);

/**
 * @param {number[][]} coordinates - The street's [lng, lat] vertices.
 * @param {number} alongM - Meters along it from its start.
 * @returns {{lat: number, lng: number}} The point on its line there.
 */
function onStreet(coordinates, alongM) {
  const [lng, lat] = turf.along(turf.lineString(coordinates), alongM, METERS).geometry.coordinates;
  return { lat, lng };
}
const onLoop = (alongM) => onStreet(LOOP, alongM);

/**
 * Stands the labeler on a pano, as a landing does: credited to the street, then the furthest point moved up.
 * @param {object} task - The street.
 * @param {{lat: number, lng: number}} position - Where the pano is.
 */
function standAt(task, position) {
  task.recordVisit(position);
  task.updateTheFurthestPointReached(position);
}

/**
 * Walks a street from its start, a pano every 10 m.
 * @param {object} task - The street.
 * @param {number} toM - How far along to walk.
 * @param {number[][]} [coordinates=LOOP] - The street's [lng, lat] vertices.
 */
function walkTo(task, toM, coordinates = LOOP) {
  for (let alongM = 10; alongM <= toM; alongM += 10) standAt(task, onStreet(coordinates, alongM));
}

describe('A loop street (#6112)', () => {
  beforeEach(async () => {
    ({ Task } = await loadModules('frontend/js/explore/task/Task.js'));
  });

  describe('before anything is walked', () => {
    it('has the whole loop left to walk', () => {
      const remainder = loopTask().unwalkedRemainder();

      expect(turf.length(remainder, METERS)).toBeCloseTo(LOOP_M, 1);
      expect(remainder.geometry.coordinates[0]).toEqual(LOOP[0]);
    });

    it('points the walk down the loop\'s first stretch', () => {
      const firstStretch = (turf.bearing(LOOP[0], LOOP[1]) + 360) % 360;
      const closingPoint = { lat: LOOP[0][1], lng: LOOP[0][0] };

      expect(loopTask().headingAlongRoute(closingPoint)).toBeCloseTo(firstStretch, 0);
    });

    it.each([
      ['its last stretch', BESIDE_THE_END],
      ['its first stretch', BESIDE_THE_START],
    ])('is not at its end on a pano beside the closing point, nearest %s', (_, position) => {
      const task = loopTask();
      standAt(task, position);

      expect(task.isAtEnd(position, 25)).toBe(false);
    });

    it('reads a pano nearest its last stretch as the start: the walk has got nowhere yet', () => {
      const task = loopTask();
      standAt(task, BESIDE_THE_END);

      expect(task.getDistanceFromStart(BESIDE_THE_END, METERS)).toBe(0);
      expect(task.getAuditedDistance(METERS)).toBe(0);
      expect(turf.length(task.unwalkedRemainder(), METERS)).toBeCloseTo(LOOP_M, 1);
    });

    it('takes a pano down the first stretch as a step on, and one back up the last stretch as none', () => {
      const task = loopTask();
      standAt(task, BESIDE_THE_END);

      expect(task.advancesWalk(onLoop(10))).toBe(true);
      expect(task.advancesWalk(onLoop(LOOP_M - 10))).toBe(false);
    });

    it('sees no long hop in a link back up the last stretch, 12 m away', () => {
      const task = loopTask();
      standAt(task, BESIDE_THE_START);

      expect(task.hopLeavesGap(BESIDE_THE_START, onLoop(LOOP_M - 12))).toBe(false);
    });
  });

  describe('part of the way round', () => {
    it('has the rest of the loop left, not the part already walked', () => {
      const task = loopTask();
      walkTo(task, 110);
      const remainder = task.unwalkedRemainder();

      expect(task.getAuditedDistance(METERS)).toBeCloseTo(110, 1);
      expect(turf.length(remainder, METERS)).toBeCloseTo(LOOP_M - 110, 1);
      expect(remainder.geometry.coordinates.at(-1)).toEqual(LOOP.at(-1));
    });

    it('draws the walked part and the part to walk as the two halves of the loop', () => {
      const task = loopTask();
      walkTo(task, 110);
      const [walked, toWalk] = task.minimapLines({ exploreAddressMode: false, current: true, route: false });

      expect(turf.length(turf.lineString(walked.coordinates), METERS)).toBeCloseTo(110, 1);
      expect(turf.length(turf.lineString(toWalk.coordinates), METERS)).toBeCloseTo(LOOP_M - 110, 1);
    });

    it('keeps its place when the labeler walks back to the closing point: that is the start, not the end', () => {
      const task = loopTask();
      walkTo(task, 130);
      for (let alongM = 120; alongM >= 10; alongM -= 10) standAt(task, onLoop(alongM));
      standAt(task, BESIDE_THE_START);
      standAt(task, BESIDE_THE_END);

      expect(task.getAuditedDistance(METERS)).toBeCloseTo(130, 1);
      expect(task.isAtEnd(BESIDE_THE_END, 25)).toBe(false);
    });
  });

  describe('coming back round to the closing point', () => {
    it.each([
      ['its last stretch', BESIDE_THE_END],
      ['its first stretch', BESIDE_THE_START],
    ])('reads a pano beside it, nearest %s, as the end', (_, position) => {
      const task = loopTask();
      walkTo(task, 160);

      expect(task.advancesWalk(position)).toBe(true);
      standAt(task, position);
      expect(task.getAuditedDistance(METERS)).toBeGreaterThan(LOOP_M - 4);
      expect(task.isAtEnd(position, 25)).toBe(true);
      expect(turf.length(task.unwalkedRemainder(), METERS)).toBeLessThan(4);
    });

    it('counts as seen enough once walked round', () => {
      const task = loopTask();
      standAt(task, BESIDE_THE_END);
      walkTo(task, 160);

      expect(task.isCoveredEnough()).toBe(true);
    });
  });

  describe('a pano the walk\'s search finds', () => {
    it('stands where the search was looking, however far round that is from the labeler', () => {
      const task = loopTask();
      standAt(task, BESIDE_THE_START);

      // Each further than half the way round from where the labeler stands.
      for (const alongM of [100, 130, 160]) {
        expect(task.placeNear(onLoop(alongM), alongM - 5)).toBeCloseTo(alongM, 1);
        expect(task.advancesWalk(onLoop(alongM), alongM - 5)).toBe(true);
      }
    });

    it('is the start when found from the loop\'s first points, and the end when found from its last', () => {
      const task = loopTask();
      standAt(task, BESIDE_THE_START);

      expect(task.placeNear(BESIDE_THE_END, 10)).toBe(0);
      expect(task.advancesWalk(BESIDE_THE_END, 10)).toBe(false);
      expect(task.placeNear(BESIDE_THE_END, LOOP_M - 10)).toBeGreaterThan(LOOP_M - 4);
      expect(task.placeNear(BESIDE_THE_START, LOOP_M - 10)).toBeCloseTo(LOOP_M, 1);
    });

    it('waits for the search to reach its stretch: from a point over a search radius short of it, it is no step', () => {
      const task = loopTask();
      standAt(task, BESIDE_THE_START);

      expect(task.placeNear(onLoop(100), 60)).toBeNull();
      expect(task.advancesWalk(onLoop(100), 60)).toBe(false);
      expect(task.advancesWalk(onLoop(100), 80)).toBe(true);
    });

    it('moves the walk up to where the search read it, on landing there', () => {
      const task = loopTask();
      standAt(task, BESIDE_THE_START);
      task.standWhereSearched(onLoop(130), 125);
      standAt(task, onLoop(130));

      expect(task.getAuditedDistance(METERS)).toBeCloseTo(130, 1);
    });
  });

  describe('drawn on the mission-complete map', () => {
    const lengthOf = (coordinates) => turf.length(turf.lineString(coordinates), METERS);

    it('is the whole loop for a mission that began on its first pano and walked it round', () => {
      const task = loopTask();
      standAt(task, BESIDE_THE_END);
      task.setMissionStart(5, BESIDE_THE_END);
      walkTo(task, 160);
      standAt(task, BESIDE_THE_END);
      task.complete();

      expect(lengthOf(task.coordinatesWalkedIn(5))).toBeCloseTo(LOOP_M, 1);
      expect(lengthOf(task.coordinatesWalkedBefore(5))).toBe(0);
    });

    it('splits at where a mission began part of the way round', () => {
      const task = loopTask();
      standAt(task, BESIDE_THE_START);
      walkTo(task, 60);
      task.setMissionStart(6, onLoop(60));
      for (let alongM = 70; alongM <= 110; alongM += 10) standAt(task, onLoop(alongM));

      expect(lengthOf(task.coordinatesWalkedBefore(6))).toBeCloseTo(60, 1);
      expect(lengthOf(task.coordinatesWalkedIn(6))).toBeCloseTo(50, 1);
      expect(task.coordinatesWalkedBefore(7)).toBeNull();
    });
  });

  describe('picked up again part-walked', () => {
    const resumed = (coveredRanges) => loopTask({ audit_task_id: 7, completed: false, covered_ranges: coveredRanges });

    it('carries on from how far the saved walk got', () => {
      const task = resumed([[0, 90]]);

      expect(task.getAuditedDistance(METERS)).toBeCloseTo(80, 1);
      expect(turf.length(task.unwalkedRemainder(), METERS)).toBeCloseTo(LOOP_M - 80, 1);
    });

    it('takes the last stretch seen from the starting pano as no sign of having walked there', () => {
      expect(resumed([[160, 173]]).getAuditedDistance(METERS)).toBe(0);
      expect(resumed([[0, 32], [160, 173]]).getAuditedDistance(METERS)).toBeCloseTo(22, 1);
    });

    it('counts a walk whose first step landed a little way in', () => {
      // Seen live on a Chicago circle: the first pano down the loop stood 11 m in, so what it saw began at 1 m.
      expect(resumed([[1, 33], [160, 173]]).getAuditedDistance(METERS)).toBeCloseTo(23, 1);
      expect(resumed([[12, 32], [160, 173]]).getAuditedDistance(METERS)).toBeCloseTo(22, 1);
    });

    it('counts what was walked past a gap in the imagery', () => {
      expect(resumed([[0, 40], [90, 130]]).getAuditedDistance(METERS)).toBeCloseTo(120, 1);
    });

    it('saves a walk that reads back the same: the starting pano\'s place, then two steps on', () => {
      const walked = loopTask();
      standAt(walked, BESIDE_THE_END);
      walkTo(walked, 20);

      expect(resumed(walked.getCoveredRanges()).getAuditedDistance(METERS)).toBeCloseTo(20, 0);
    });
  });
});

describe('A street whose ends nearly meet (#6112)', () => {
  // Two St. Louis streets as the client receives them, and where panos stood on the walks of each that were given
  // up as missing imagery within 13 seconds (2026-11-18 and 2026-11-26).
  // 14316: 53 m round a cul-de-sac's circle, its ends 13 m apart.
  const CIRCLE = [
    [-90.2808045, 38.5543395], [-90.2808834, 38.5543727], [-90.2809505, 38.5544073], [-90.2809907, 38.5544545],
    [-90.2809854, 38.5544912], [-90.2809371, 38.5545321], [-90.2808848, 38.5545373], [-90.2808311, 38.5545206],
    [-90.2807976, 38.5544922], [-90.2807324, 38.5544415],
  ];
  const CIRCLE_M = turf.length(turf.lineString(CIRCLE), METERS);
  const CIRCLE_START_PANO = { lat: 38.554349, lng: -90.280769 };
  const CIRCLE_NEXT_PANOS = [{ lat: 38.554412, lng: -90.280807 }, { lat: 38.554472, lng: -90.280736 }];
  // 10963: a 76 m path that curls back, its ends 16 m apart.
  const PATH = [
    [-90.2913242, 38.6338334], [-90.2913514, 38.6338207], [-90.2914091, 38.6338113], [-90.2914225, 38.6337987],
    [-90.2914413, 38.6337265], [-90.2914587, 38.6337097], [-90.2914909, 38.6337034], [-90.2916076, 38.6336971],
    [-90.2916223, 38.633672], [-90.291625, 38.6336374], [-90.2916036, 38.633629], [-90.2915714, 38.6336447],
    [-90.2915392, 38.6336615], [-90.2914815, 38.6336437], [-90.2914413, 38.6336406], [-90.2914158, 38.6336615],
    [-90.2913675, 38.6336971], [-90.2913139, 38.6337013], [-90.2912844, 38.6336971], [-90.291261, 38.6336973],
  ];
  const PATH_START_PANO = { lat: 38.633828, lng: -90.291346 };
  // 15 m from the start, and nearest the path's last stretch: the walk's search landed here as its first step.
  const PATH_PANO_BY_THE_END = { lat: 38.633694, lng: -90.291371 };

  beforeEach(async () => {
    ({ Task } = await loadModules('frontend/js/explore/task/Task.js'));
  });

  it('keeps the walk at the start on panos a few meters from it, though the line passes nearer them by its end', () => {
    const task = streetTask(CIRCLE);
    standAt(task, CIRCLE_START_PANO);
    CIRCLE_NEXT_PANOS.forEach((position) => standAt(task, position));

    expect(task.getAuditedDistance(METERS)).toBeLessThan(15);
    expect(turf.length(task.unwalkedRemainder(), METERS)).toBeGreaterThan(CIRCLE_M - 15);
    expect(task.isAtEnd(CIRCLE_NEXT_PANOS[1], 25)).toBe(false);
  });

  it('takes a pano by the end as no step on from the start, and one down the first stretch as one', () => {
    const task = streetTask(PATH);
    standAt(task, PATH_START_PANO);

    expect(task.advancesWalk(PATH_PANO_BY_THE_END)).toBe(false);
    expect(task.advancesWalk(onStreet(PATH, 12))).toBe(true);
  });

  it('takes a pano most of the way round as a step on, once the search looks near it', () => {
    // 38 m along the circle is nearer its start going back across the gap than going on round.
    const task = streetTask(CIRCLE);
    standAt(task, CIRCLE_START_PANO);
    const mostOfTheWayRound = onStreet(CIRCLE, 38);

    expect(task.advancesWalk(mostOfTheWayRound, 20)).toBe(true);
    task.standWhereSearched(mostOfTheWayRound, 20);
    standAt(task, mostOfTheWayRound);
    expect(task.getAuditedDistance(METERS)).toBeCloseTo(38, 1);
    expect(task.isCoveredEnough()).toBe(true);
  });

  it('leaves the pano by the path\'s end to the search points near the end', () => {
    const task = streetTask(PATH);
    standAt(task, PATH_START_PANO);

    const fromTheFirstPoints = [12, 22, 32].map((searchedAtM) => task.advancesWalk(PATH_PANO_BY_THE_END, searchedAtM));
    expect(fromTheFirstPoints).toEqual([false, false, false]);
    expect(task.advancesWalk(PATH_PANO_BY_THE_END, 60)).toBe(true);
  });

  it('reads a pano by the start as the end once the walk has come round', () => {
    const task = streetTask(CIRCLE);
    standAt(task, CIRCLE_START_PANO);
    walkTo(task, 40, CIRCLE);

    expect(task.advancesWalk(CIRCLE_START_PANO)).toBe(true);
    standAt(task, CIRCLE_START_PANO);
    expect(task.getAuditedDistance(METERS)).toBeCloseTo(CIRCLE_M, 1);
    expect(task.isAtEnd(CIRCLE_START_PANO, 25)).toBe(true);
  });

  it('picks the given-up walk up again at the start: the end it saw was seen from there', () => {
    // What that walk saved on prod.
    const saved = { audit_task_id: 12270, completed: false, covered_ranges: [[0, 10], [40.7, 53.3]] };

    expect(streetTask(CIRCLE, saved).getAuditedDistance(METERS)).toBe(0);
  });

  it('leaves a street alone that runs straight, however short', () => {
    const start = [-90.28, 38.55];
    const straight = [start, turf.destination(turf.point(start), 0.02, 90).geometry.coordinates];
    const task = streetTask(straight);
    standAt(task, onStreet(straight, 2));

    expect(task.getDistanceFromStart(onStreet(straight, 15), METERS)).toBeCloseTo(15, 1);
    expect(task.advancesWalk(onStreet(straight, 15))).toBe(true);
  });
});
