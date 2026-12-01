/**
 * Picking a street up where an earlier session left it, rather than starting it over (#5370).
 *
 * The server now hands back an open `audit_task` row for a street the labeler walked partway, and everything on the
 * client that would restart such a street has to recognize it: its direction is already fixed by the row, its
 * `task_start` bounds the no-imagery report window (#4922), its walked metres are already inside the server's
 * mission progress, and the labeler will land mid-street rather than at either endpoint. Each of those is one
 * `isResumed()` guard, and each guard is a place where over-reaching would break a fresh street instead — so the
 * fresh-street behavior is pinned beside every one of them.
 *
 * Real turf for the geometry cases: the questions are about distance
 * along real street geometry, and a stub that got it slightly wrong would pass for the wrong reason.
 */

import * as turf from '@turf/turf';
import { loadModules, mockModule, unmockModule } from './loader.js';
import { fakeTracker } from './fakes.js';


const STREET_START = [-77.02, 38.9];
const STREET_LENGTH_M = 200;
const WALKED_M = 71;

/** A straight street `lengthM` long heading due east from `start`, as [lng, lat] pairs. */
function straightStreet(start, lengthM) {
  return [start, turf.destination(turf.point(start), lengthM / 1000, 90).geometry.coordinates];
}

/** The point `alongM` from `from` in the direction of `towards`. */
function pointAlong(from, towards, alongM) {
  const bearing = turf.bearing(turf.point(from), turf.point(towards));
  return turf.destination(turf.point(from), alongM / 1000, bearing).geometry.coordinates;
}

/**
 * A /tasks feature for a street, with whatever audit state a case needs on it.
 *
 * The coordinates are copied because `Task.reverseCoordinates` reverses the array in place — a shared one would let
 * one case's reversal rewrite the street every later case measures against.
 */
function feature(coordinates, properties = {}) {
  return {
    type: 'Feature',
    geometry: { type: 'LineString', coordinates: coordinates.map((coord) => [...coord]) },
    properties: {
      street_edge_id: 1,
      task_start: '2026-09-16T12:00:00Z',
      current_lng: coordinates[0][0],
      current_lat: coordinates[0][1],
      ...properties,
    },
  };
}

describe('Task resumed from an earlier session', () => {
  const street = straightStreet(STREET_START, STREET_LENGTH_M);
  // The row says the labeler started from the far end, so the walked stretch is measured back from there.
  const stopped = pointAlong(street[1], street[0], WALKED_M);

  /** The street as the server hands it back after a part-walked session. */
  const openTaskFeature = () => feature(street, {
    audit_task_id: 9385,
    completed: false,
    start_point_reversed: true,
    current_lng: stopped[0],
    current_lat: stopped[1],
  });

  let Task;

  const makeTask = (geojson) => new Task(geojson, {}, false);

  beforeEach(async () => {
    ({ Task } = await loadModules('frontend/js/explore/task/Task.js'));
  });

  it('starts where the labeler stopped, at the end the row says they started from', () => {
    const task = makeTask(openTaskFeature());

    expect(task.isResumed()).toBe(true);
    // Reversed first, then the saved position: reversing re-seeds the furthest point, so the other order loses it.
    expect(task.getStartCoordinate()).toEqual({ lat: street[1][1], lng: street[1][0] });
    expect(task.getFurthestPointReached().geometry.coordinates).toEqual(stopped);
    expect(task.getAuditedDistance({ units: 'meters' })).toBeCloseTo(WALKED_M, 1);
  });

  describe('with its coverage saved', () => {
    const WINDOW_M = 10;
    const coverage = { pano_window_m: WINDOW_M, max_hop_m: 50, max_uncovered_m: 50, min_covered_frac: 0.5 };

    /**
     * An open row whose furthest pano stood 120 m along the (eastward) street, so 130 m of it is covered, with the
     * labeler last saved `alongM` along and `asideM` north of it.
     */
    const openTask = (alongM, asideM, properties = {}) => {
      const onStreet = pointAlong(street[0], street[1], alongM);
      const [lng, lat] = turf.destination(turf.point(onStreet), asideM / 1000, 0).geometry.coordinates;
      const open = { audit_task_id: 9385, completed: false, current_lng: lng, current_lat: lat };
      const geojson = feature(street, { ...open, covered_ranges: [[0, 120 + WINDOW_M]], ...properties });
      return { task: new Task(geojson, coverage, false), lat, lng };
    };

    it('keeps its place when the saved position is too far off the street to advance it (#6056)', () => {
      // 30 m aside is over the 25 m limit for moving the furthest point, so the update a page load makes is refused.
      const { task, lat, lng } = openTask(125, 30);

      task.updateTheFurthestPointReached({ lat, lng });

      expect(task.getAuditedDistance({ units: 'meters' })).toBeCloseTo(120, 0);
      // The street runs east and the labeler stands north of it, so onward is south-east; back to the start is west.
      const heading = task.headingAlongRoute({ lat, lng });
      expect(heading).toBeGreaterThan(90);
      expect(heading).toBeLessThan(180);
    });

    it('keeps its place when the labeler walked back, or wandered off the street, before leaving', () => {
      expect(openTask(40, 0).task.getAuditedDistance({ units: 'meters' })).toBeCloseTo(120, 0);
      // 100 m aside is another street: where that falls along this one says nothing about what was walked here.
      expect(openTask(180, 100).task.getAuditedDistance({ units: 'meters' })).toBeCloseTo(120, 0);
    });

    it('measures a street walked from its far end from that end', () => {
      // The ranges stay in the server's frame, so a walk 120 m in from the far end covers the last 130 m.
      const farEnd = [[STREET_LENGTH_M - 120 - WINDOW_M, STREET_LENGTH_M]];
      const { task } = openTask(40, 0, { start_point_reversed: true, covered_ranges: farEnd });

      expect(task.getAuditedDistance({ units: 'meters' })).toBeCloseTo(120, 0);
      expect(task.getEntryCoordinate().lng).toBeCloseTo(pointAlong(street[1], street[0], 120)[0], 5);
    });

    it('starts over on a row that has seen none of the street, as a drop-in\'s has (#4451)', () => {
      // A drop-in's row is created holding the searched address, before the labeler has stood anywhere.
      const { task } = openTask(120, 20, { covered_ranges: [] });

      expect(task.isResumed()).toBe(true);
      expect(task.getAuditedDistance({ units: 'meters' })).toBeCloseTo(0, 3);
      expect(task.getEntryCoordinate()).toEqual({ lat: street[0][1], lng: street[0][0] });
    });
  });

  it('treats a finished street and an untouched one as nothing to resume', () => {
    const finished = makeTask(feature(street, { audit_task_id: 9385, completed: true }));
    const untouched = makeTask(feature(street, { completed: false }));

    expect(finished.isResumed()).toBe(false);
    expect(untouched.isResumed()).toBe(false);
    // An untouched street's furthest point is its own start, so none of it reads as walked.
    expect(untouched.getFurthestPointReached().geometry.coordinates).toEqual(street[0]);
    expect(untouched.getAuditedDistance({ units: 'meters' })).toBeCloseTo(0, 3);
  });

  it('hands over its pre-walked distance exactly once', () => {
    // setCurrentTask can run twice for the same street (a re-render, a jump that resolves to the street already
    // current), and a second claim would subtract those metres from the mission offset all over again.
    const task = makeTask(openTaskFeature());

    expect(task.claimSavedProgress()).toBeCloseTo(WALKED_M / 1000, 4);
    expect(task.claimSavedProgress()).toBe(0);
  });

  describe('isConnectedTo a part-walked street', () => {
    // A street sharing the junction our finished street ends at, walked 70 m in from it.
    const junction = street[1];
    const onward = straightStreet(junction, STREET_LENGTH_M);
    const JUMP_THRESHOLD_KM = 0.025;

    const finishedTask = () => makeTask(feature(street, {}));
    const onwardTask = (properties) => makeTask(feature(onward, properties));

    it('is not connected, because the labeler lands 70 m down it, not at the junction', () => {
      const walkedIn = pointAlong(onward[0], onward[1], 70);
      const target = onwardTask({
        audit_task_id: 9386, completed: false, current_lng: walkedIn[0], current_lat: walkedIn[1],
      });

      expect(finishedTask().isConnectedTo(target, JUMP_THRESHOLD_KM, { units: 'kilometers' })).toBe(false);
    });

    it('is connected when the same street is fresh, so today\'s silent switch is unchanged', () => {
      expect(finishedTask().isConnectedTo(onwardTask({}), JUMP_THRESHOLD_KM, { units: 'kilometers' }))
        .toBe(true);
    });
  });
});

describe('TaskContainer handing out a part-walked street', () => {
  let container;
  let tracker;

  /** A candidate street for the non-route next-task pick, in whichever state a case needs. */
  const makeTask = ({ resumed = false, auditTaskId = null, prewalkedKm = 0, fromTaskList = true } = {}) => ({
    getWalkOrder: () => null,
    getStreetEdgeId: () => 101,
    getStreetPriority: () => 1,
    getStreetPriorityDiscretized: () => 3,
    getGeoJSON: () => ({ type: 'Feature' }),
    getStartCoordinate: () => ({ lat: 38.9, lng: -77.02 }),
    getEndCoordinate: () => ({ lat: 38.9, lng: -77.01 }),
    getFurthestPointReached: () => ({ type: 'Point' }),
    getAuditTaskId: () => auditTaskId,
    getAuditedDistance: () => prewalkedKm,
    isComplete: () => false,
    isConnectedTo: () => false,
    wasGivenUpOnImagery: () => false,
    isLeftToWalk: () => true,
    isResumed: () => resumed,
    cameFromTaskList: () => fromTaskList,
    getProperty: () => null,
    claimSavedProgress: vi.fn()
      .mockImplementationOnce(() => prewalkedKm)
      .mockImplementation(() => 0),
    setStreetEdgeDirection: vi.fn(),
    reverseStreetDirection: vi.fn(),
    setProperty: vi.fn(),
    minimapKey: () => 'street-101',
    minimapLines: () => [],
  });

  /** A just-finished street to hand nextTask, standing where the next one begins. */
  const finishedTask = () => ({
    ...makeTask(),
    getStreetEdgeId: () => 100,
  });

  beforeEach(async () => {
    // Only the two turf calls nextTask itself makes; the geometry questions are covered above against real turf.
    mockModule('@turf/turf',
      () => ({ point: (coords) => ({ type: 'Point', coordinates: coords }), pointToLineDistance: () => 0 }));
    tracker = fakeTracker();
    const { TaskContainer } = await loadModules('frontend/js/explore/task/TaskContainer.js');
    container = new TaskContainer(finishedTask(), {}, { isRoute: false }, { setStreetLines: vi.fn() }, {}, {},
      tracker);
  });

  describe('nextTask', () => {
    it('leaves a part-walked street\'s direction and task_start alone', () => {
      const resumed = makeTask({ resumed: true, auditTaskId: 9385 });
      container._tasks = [resumed];

      expect(container.nextTask(finishedTask())).toBe(resumed);
      expect(resumed.setStreetEdgeDirection).not.toHaveBeenCalled();
      expect(resumed.reverseStreetDirection).not.toHaveBeenCalled();
      expect(resumed.setProperty).not.toHaveBeenCalledWith('taskStart', expect.anything());
    });

    it('still points a fresh street at the labeler and stamps its start', () => {
      const fresh = makeTask();
      container._tasks = [fresh];

      expect(container.nextTask(finishedTask())).toBe(fresh);
      expect(fresh.setStreetEdgeDirection).toHaveBeenCalled();
      expect(fresh.setProperty).toHaveBeenCalledWith('taskStart', expect.any(Date));
    });
  });

  describe('setCurrentTask', () => {
    let missionContainer;
    let tasks;

    /** The real MissionContainer adopting each street the container switches to, as it does in production. */
    beforeEach(async () => {
      const { MissionContainer } = await loadModules('frontend/js/explore/mission/MissionContainer.js');
      tasks = container;
      missionContainer = new MissionContainer({}, { setMessage: () => {} }, { on: () => {} }, {}, tasks, {});
      missionContainer.setTasksMissionsOffset(500);
      // The mission the streets are adopted into; its start is marked only on a fresh street, which this isn't.
      const currentTask = { setProperty: () => {}, getProperty: () => true };
      vi.spyOn(tasks, 'getCurrentTask').mockReturnValue(currentTask);
      missionContainer.setCurrentMission({ getProperty: (k) => ({ missionId: 7, distanceProgress: 1 })[k] });
    });

    it('takes the pre-walked metres back out of the mission offset, once', () => {
      // Those metres are already in the server's mission progress, which the page load folded into the offset;
      // counting them again would jump the mission bar the moment the labeler switches streets.
      const resumed = makeTask({ resumed: true, auditTaskId: 9385, prewalkedKm: 0.071 });

      tasks.setCurrentTask(resumed);
      expect(missionContainer.getTasksMissionsOffset()).toBeCloseTo(429, 6);

      tasks.setCurrentTask(resumed);
      expect(missionContainer.getTasksMissionsOffset()).toBeCloseTo(429, 6);
    });

    it('leaves the offset alone for a fresh street', () => {
      tasks.setCurrentTask(makeTask());

      expect(missionContainer.getTasksMissionsOffset()).toBe(500);
    });

    it('moves the interaction log onto the resumed task and says the street was resumed', () => {
      tasks.setCurrentTask(makeTask({ resumed: true, auditTaskId: 9385 }));

      expect(tracker.setAuditTaskID).toHaveBeenCalledWith(9385);
      expect(tracker.push).toHaveBeenCalledWith(
        'TaskStart', { resumed: true, auditTaskId: 9385, source: 'switch' },
      );
    });

    it('marks the page payload\'s own task as a page load, not a resume of an abandoned street', () => {
      // An ordinary reload of the street in progress, and every free-exploration drop-in, carry an open row
      // too — so counting `resumed` alone would count them as pick-ups of abandoned streets.
      tasks.setCurrentTask(makeTask({ resumed: true, auditTaskId: 9385, fromTaskList: false }));

      expect(tracker.push).toHaveBeenCalledWith(
        'TaskStart', { resumed: true, auditTaskId: 9385, source: 'pageLoad' },
      );
    });

    it('logs a fresh street with no note', () => {
      tasks.setCurrentTask(makeTask());

      expect(tracker.push).toHaveBeenCalledWith('TaskStart', undefined);
    });
  });
});

describe('TaskContainer.fetchTasks', () => {
  beforeAll(() => unmockModule('@turf/turf'));

  const openStreet = straightStreet(STREET_START, STREET_LENGTH_M);
  const freshStreet = straightStreet([-77.05, 38.95], STREET_LENGTH_M);
  const stopped = pointAlong(openStreet[0], openStreet[1], WALKED_M);

  let container;

  beforeEach(async () => {
    const { Task, TaskContainer } = await loadModules('frontend/js/explore/task/Task.js',
      'frontend/js/explore/task/TaskContainer.js');

    window.fetch = vi.fn(() => Promise.resolve({
      json: () => Promise.resolve({
        features: [
          feature(openStreet, {
            street_edge_id: 1,
            audit_task_id: 9385,
            completed: false,
            current_lng: stopped[0],
            current_lat: stopped[1],
          }),
          feature(freshStreet, { street_edge_id: 2, completed: false }),
          feature(straightStreet([-77.06, 38.96], STREET_LENGTH_M), {
            street_edge_id: 4, completed: false, reported_no_imagery: true,
          }),
        ],
      }),
    }));

    const regionModel = { isRoute: false, currentRegion: () => ({ getRegionId: () => 5 }) };
    container = makeContainer(Task, TaskContainer, regionModel);
  });

  /** A container born with the page's own street, which fetchTasks skips by id. */
  const makeContainer = (Task, TaskContainer, regionModel) => {
    const initialTask = new Task(feature(straightStreet([-77.1, 38.8], 50), { street_edge_id: 3 }), {}, false);
    return new TaskContainer(initialTask, { streetCoverage: {} }, regionModel, {}, {}, {}, fakeTracker());
  };

  it('seeds an open task at its saved position and a fresh one at its own start', async () => {
    await container.fetchTasks({ getProperty: () => 7, pushATaskToTheRoute: vi.fn() });

    const [, open, fresh] = container.getTasks();
    expect(open.isResumed()).toBe(true);
    // What separates a real pick-up from a reload in the logs; the page payload's task never comes through here.
    expect(open.cameFromTaskList()).toBe(true);
    expect(open.getFurthestPointReached().geometry.coordinates).toEqual(stopped);
    expect(open.getAuditedDistance({ units: 'meters' })).toBeCloseTo(WALKED_M, 1);

    // current_lat/lng comes back for every street; on a fresh one it is only the street's start point, so
    // nothing about it should read as walked.
    expect(fresh.isResumed()).toBe(false);
    expect(fresh.getFurthestPointReached().geometry.coordinates).toEqual(freshStreet[0]);
  });

  it('skips a street the labeler reported in an earlier session, without crediting it (#5017)', async () => {
    await container.fetchTasks({ getProperty: () => 7, pushATaskToTheRoute: vi.fn() });

    const reported = container.getTasks().find((task) => task.getStreetEdgeId() === 4);
    expect(reported.isLeftToWalk()).toBe(false);
    expect(container.getUnwalkedTasks()).not.toContain(reported);
    expect(container.getWalkedTasks()).not.toContain(reported);
  });

  it("counts a route's reported street as this walk's give-up (#5008)", async () => {
    const { Task, TaskContainer } = await loadModules('frontend/js/explore/task/Task.js',
      'frontend/js/explore/task/TaskContainer.js');
    const onRoute = makeContainer(Task, TaskContainer, { isRoute: true });

    await onRoute.fetchTasks({ getProperty: () => 7, pushATaskToTheRoute: vi.fn() });

    const reported = onRoute.getTasks().find((task) => task.getStreetEdgeId() === 4);
    expect(reported.wasGivenUpOnImagery()).toBe(true);
    expect(onRoute.getWalkedTasks()).toContain(reported);
  });
});
