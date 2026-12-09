/**
 * Walks a street with the spacebar, end to end, where a link leads 130 m down it in one step (#6096). With no imagery
 * in between, more goes unseen than the credit rule allows: reaching the end can't end the street, and the links
 * there only lead back and forth between its last panos. With another drive's panos in between, the walk has to step
 * through them instead of taking the link.
 *
 * Also walks a street that ends at its start or beside it (#6112): a pano by that gap is beside both ends, and the
 * walk has to go all the way round before the street ends.
 *
 * Everything that decides a step is real: KeyboardManager's spacebar, NavigationService's moves, StreetProgress after
 * each landing, StreetSweep's search and Task's coverage. The imagery is a scripted viewer: panos along the street's
 * line, each linked to its neighbors.
 */

import * as turf from '@turf/turf';
import { loadModules, mockModule, useUtil } from './loader.js';
import { fakeGate, fakePanoManager, fakeTracker } from './fakes.js';

mockModule('i18next', () => ({ default: { t: (key) => key } }));

const COVERAGE = { pano_window_m: 10, max_hop_m: 50, max_uncovered_m: 50, min_covered_frac: 0.5 };
const ORIGIN = [-121.4756, 38.6914];
const STREET_M = 300;

/**
 * @param {number} eastM - Meters east of ORIGIN.
 * @param {number} [northM=0] - Meters north of it.
 * @returns {number[]} The point there, as [lng, lat].
 */
function place(eastM, northM = 0) {
  const east = turf.destination(turf.point(ORIGIN), eastM / 1000, 90);
  return turf.destination(east, northM / 1000, 0).geometry.coordinates;
}

/**
 * A straight street heading east, as /tasks serves one.
 * @param {number} streetEdgeId - Its id.
 * @param {number} fromEastM - Where it starts, in meters east of ORIGIN.
 * @param {number} toEastM - Where it ends.
 * @param {number} [northM=0] - How far north of ORIGIN it runs.
 * @returns {object} The street's GeoJSON feature.
 */
function streetFeature(streetEdgeId, fromEastM, toEastM, northM = 0) {
  const [lng, lat] = place(fromEastM, northM);
  return {
    type: 'Feature',
    geometry: { type: 'LineString', coordinates: [[lng, lat], place(toEastM, northM)] },
    properties: {
      street_edge_id: streetEdgeId,
      task_start: '2026-12-06T15:33:00Z',
      current_lng: lng,
      current_lat: lat,
    },
  };
}

/**
 * Panos along an east-west line, each linked to its neighbors within 15 m.
 * @param {string} prefix - What their ids start with; the rest is how far east each stands.
 * @param {number[]} eastsM - Where they stand, in meters east of ORIGIN.
 * @param {number} [northM=0] - How far north of ORIGIN the line runs.
 * @returns {object[]} The panos, in that order.
 */
function panoLine(prefix, eastsM, northM = 0) {
  const panos = eastsM.map((eastM) => {
    const [lng, lat] = place(eastM, northM);
    return { panoId: `${prefix}${eastM}`, eastM, lat, lng, links: [] };
  });
  panos.forEach((pano) => {
    pano.links = panos
      .filter((other) => other !== pano && Math.abs(other.eastM - pano.eastM) <= 15)
      .map((other) => ({ panoId: other.panoId, heading: other.eastM > pano.eastM ? 90 : 270 }));
  });
  return panos;
}

// A 200 m loop round a block, closing at its south-west corner: it runs east along the south side first and comes
// back down the west side last.
const LOOP_CORNERS = [[0, 0], [60, 0], [60, 40], [0, 40], [0, 0]].map(([eastM, northM]) => place(eastM, northM));

// A 135 m street that curls back to end 15 m north of its start: 60 m east, 15 m north, and 60 m back west.
const CURL_CORNERS = [[0, 0], [60, 0], [60, 15], [0, 15]].map(([eastM, northM]) => place(eastM, northM));

/**
 * A street through the given corners, as /tasks serves one.
 * @param {number} streetEdgeId - Its id.
 * @param {number[][]} corners - Its [lng, lat] vertices.
 * @returns {object} The street's GeoJSON feature.
 */
function cornersFeature(streetEdgeId, corners) {
  const [lng, lat] = corners[0];
  return {
    type: 'Feature',
    geometry: { type: 'LineString', coordinates: corners.map((corner) => [...corner]) },
    properties: {
      street_edge_id: streetEdgeId,
      task_start: '2026-12-08T18:00:00Z',
      current_lng: lng,
      current_lat: lat,
    },
  };
}

/**
 * Panos on a loop's line, named `loop-<meters round it>`.
 * @param {number[]} alongsM - Where they stand, in meters round the loop from its start.
 * @param {boolean} linked - Whether each links to those within 15 m of it round the loop, as Street View's do.
 * @param {number[][]} [corners=LOOP_CORNERS] - The loop's [lng, lat] vertices.
 * @returns {object[]} The panos, in that order.
 */
function panoLoop(alongsM, linked, corners = LOOP_CORNERS) {
  const line = turf.lineString(corners);
  const lengthM = turf.length(line, { units: 'meters' });
  const panos = alongsM.map((alongM) => {
    const [lng, lat] = turf.along(line, alongM, { units: 'meters' }).geometry.coordinates;
    return { panoId: `loop-${alongM}`, alongM, lat, lng, links: [] };
  });
  if (!linked) return panos;
  panos.forEach((pano) => {
    const apartM = (other) => Math.abs(other.alongM - pano.alongM);
    pano.links = panos
      .filter((other) => other !== pano && Math.min(apartM(other), lengthM - apartM(other)) <= 15)
      .map((other) => ({
        panoId: other.panoId,
        heading: (turf.bearing([pano.lng, pano.lat], [other.lng, other.lat]) + 360) % 360,
      }));
  });
  return panos;
}

describe('Walking a street by spacebar', () => {
  let Task;
  let walkedStreet;
  let nextStreet;
  let currentTask;
  let standing;
  let landings;
  let reportNoImagery;
  let tracker;
  let streetProgress;
  let taskContainer;
  let keyboardLock;

  // The holed street: imagery for its first 80 m and from 210 m on, then on past its end down the road beyond.
  const HOLED = [0, 10, 20, 30, 40, 50, 60, 70, 80, 210, 220, 230, 240, 250, 260, 270, 280, 290, 297, 304, 314, 324];
  // What another drive shot of the stretch between.
  const BETWEEN = [90, 100, 110, 120, 130, 140, 150, 160, 170, 180, 190, 200];
  const NEXT = [0, 10, 20, 30, 40, 50];

  /**
   * Presses a key, then lets the move, the beat after it and every lookup it starts run their course.
   * @param {string} key - The key's `KeyboardEvent.key`.
   * @param {string} code - Its `KeyboardEvent.code`.
   * @returns {Promise<void>}
   */
  const press = async (key, code) => {
    const init = { key, code, bubbles: true, cancelable: true };
    document.body.dispatchEvent(new KeyboardEvent('keydown', init));
    document.body.dispatchEvent(new KeyboardEvent('keyup', init));
    await vi.advanceTimersByTimeAsync(3000);
  };
  const pressSpace = () => press(' ', 'Space');

  /**
   * Builds the page's walking parts around a street with the given panos, and stands the labeler on its first one.
   * @param {object[]} streetPanos - The street's panos, the first being where the walk starts.
   * @param {object} [street] - The street's GeoJSON feature; a straight one, STREET_M long, when left out.
   */
  const setUp = async (streetPanos, street = streetFeature(1, 0, STREET_M)) => {
    vi.useFakeTimers();
    window.sessionStorage.clear();
    reportNoImagery = vi.fn(() => Promise.resolve());
    useUtil({ misc: { reportNoImagery } });
    let Gate;
    let StreetSweep;
    let NavigationService;
    let StreetProgress;
    let KeyboardManager;
    ({ Gate, Task, StreetSweep, NavigationService, StreetProgress, KeyboardManager } = await loadModules(
      'frontend/js/common/Gate.js', 'frontend/js/explore/task/Task.js',
      'frontend/js/explore/navigation/StreetSweep.js', 'frontend/js/explore/navigation/NavigationService.js',
      'frontend/js/explore/task/StreetProgress.js', 'frontend/js/explore/keyboard/KeyboardManager.js',
    ));

    const panos = new Map([...streetPanos, ...panoLine('next-', NEXT, 500)].map((pano) => [pano.panoId, pano]));
    [standing] = streetPanos;
    landings = [standing.panoId];
    const viewer = {
      getPanoId: () => standing.panoId,
      getPosition: () => ({ lat: standing.lat, lng: standing.lng }),
      getPov: () => ({ heading: 90, pitch: 0, zoom: 1 }),
      getLinkedPanos: () => standing.links,
      getLinkedPanoPositions: async () => standing.links.map((link) => {
        const { lat, lng } = panos.get(link.panoId);
        return { ...link, lat, lng };
      }),
      supportsLocationSearch: () => true,
      findPanoNearCanMiss: () => false,
      prefetchLocation: vi.fn(),
      preloadPanoNear: vi.fn(),
      clearPrefetchCache: vi.fn(),
      // The nearest pano in the search box that the caller hasn't ruled out, as Mapillary's search answers.
      findPanoNear: async (latLng, excluded) => {
        const ruledOut = new Set([...excluded].map((pano) => pano.getPanoId()));
        const center = turf.point([latLng.lng, latLng.lat]);
        const metersAway = (pano) => turf.distance(center, turf.point([pano.lng, pano.lat]), { units: 'meters' });
        const [nearest] = [...panos.values()]
          .filter((pano) => !ruledOut.has(pano.panoId) && metersAway(pano) <= 25)
          .sort((a, b) => metersAway(a) - metersAway(b));
        return nearest ? { panoId: nearest.panoId, lat: nearest.lat, lng: nearest.lng } : null;
      },
    };
    const panoData = new Map();
    const panoStore = {
      getPanoData: (panoId) => {
        if (!panoData.has(panoId)) panoData.set(panoId, { getPanoId: () => panoId });
        return panoData.get(panoId);
      },
    };
    const panoManager = fakePanoManager(viewer, {
      panning: fakeGate(),
      turnTo: vi.fn(),
      setPanorama: async (panoId) => {
        standing = panos.get(panoId);
        landings.push(panoId);
      },
    });

    walkedStreet = new Task(street, COVERAGE, false);
    nextStreet = new Task(streetFeature(2, 0, 100, 500), COVERAGE, false);
    currentTask = walkedStreet;
    // As Main starts a street: the pano the labeler is dropped on counts.
    walkedStreet.updateTheFurthestPointReached(viewer.getPosition());
    walkedStreet.recordVisit(viewer.getPosition());
    let armedJump = null;
    const streetChangeListeners = [];
    taskContainer = {
      tasksLoaded: () => true,
      getCurrentTask: () => currentTask,
      setCurrentTask: (task) => {
        currentTask = task;
        streetChangeListeners.forEach((listener) => listener(task));
      },
      onCurrentTaskChanged: (listener) => streetChangeListeners.push(listener),
      nextTask: (task) => (task === walkedStreet ? nextStreet : null),
      endTask: vi.fn(),
      updateCurrentTask: () => currentTask.updateTheFurthestPointReached(panoManager.getPosition()),
      getNextTaskAfterJump: () => armedJump,
      setNextTaskAfterJump: (task) => { armedJump = task; },
      renderTask: vi.fn(),
      hasWalkPlan: () => false,
    };

    tracker = fakeTracker();
    const mission = { getProperty: () => 32, pushATaskToTheRoute: vi.fn() };
    const missionContainer = { getCurrentMission: () => mission };
    const alertController = { showAlert: vi.fn() };
    const labelModes = {
      onModeChanged: vi.fn(), getMode: () => 'Walk', isUsable: () => true, backToWalk: vi.fn(), switchTo: vi.fn(),
    };
    const el = () => document.createElement('div');
    keyboardLock = new Gate();
    const sweep = new StreetSweep({ isExploreAddressMode: false, mapboxApiKey: 'mapbox-token' }, missionContainer,
      taskContainer, panoStore, panoManager, alertController, { announceSkippedStreetNear: vi.fn() },
      { submitData: vi.fn(() => Promise.resolve()) }, tracker);
    const nav = new NavigationService({ modeSwitchWalk: el(), viewControlLayer: el(), drawingLayer: el() },
      panoStore, panoManager, sweep, { onMarkerClick: vi.fn() }, labelModes,
      { hide: vi.fn(), show: vi.fn(), reset: vi.fn() }, keyboardLock, alertController);
    // As Main wires it: a pano left by any kind of step is one the search won't lead back to.
    nav.onMoveStarted(() => sweep.rememberStanding());
    streetProgress = new StreetProgress({ isExploreAddressMode: false, isOnboarding: false },
      { currentRegion: () => ({}), isRoute: false, isRouteOrRegionComplete: () => false, setComplete: vi.fn() },
      { updateMissionProgress: vi.fn() }, missionContainer, taskContainer, panoManager, nav, sweep,
      { onClickJumpMessage: vi.fn() }, tracker);
    // Which way the route goes from here, as Compass.getTargetAngle answers the spacebar.
    const compass = { getTargetAngle: () => currentTask.headingAlongRoute(panoManager.getPosition()) };
    new KeyboardManager(keyboardLock, { showLabelHoverInfo: vi.fn() },
      { isOpen: () => false, onTextFieldFocusChanged: vi.fn(), hide: vi.fn() }, nav, labelModes,
      { zoomIn: vi.fn(), zoomOut: vi.fn() }, panoManager, compass, streetProgress, { toggle: vi.fn() }, tracker);
  };

  afterEach(() => {
    // The manager's window listeners can't be removed, so the next test's presses must not reach this one.
    keyboardLock.hold('test-over');
  });

  /**
   * Presses the spacebar until the walk leaves the street.
   * @param {number} limit - The most presses to try, so a walk that paces ends the test.
   * @returns {Promise<number>} How many presses it took.
   */
  const walkUntilOffTheStreet = async (limit) => {
    let presses = 0;
    while (currentTask === walkedStreet && presses < limit) {
      await pressSpace();
      presses += 1;
    }
    return presses;
  };

  describe('where a link leads 130 m down it, with no imagery in between (#6096)', () => {
    beforeEach(() => setUp(panoLine('holed-', HOLED)));

    it('hops the hole, walks on to the end, and is moved to the next street instead of pacing there', async () => {
      const presses = await walkUntilOffTheStreet(60);

      // One press per pano down the street, the hole hopped in one, and one more at the end to be moved on.
      expect(presses).toBe(HOLED.indexOf(304) + 1);
      expect(landings.slice(0, -1)).toEqual(HOLED.slice(0, HOLED.indexOf(304) + 1).map((eastM) => `holed-${eastM}`));
      expect(landings.at(-1)).toBe('next-0');
      expect(currentTask).toBe(nextStreet);
    });

    it('never stands on a pano twice on the way', async () => {
      await walkUntilOffTheStreet(60);
      expect(new Set(landings).size).toBe(landings.length);
    });

    it('gives the street up as it leaves: reported once, left unfinished, with what was seen kept', async () => {
      await walkUntilOffTheStreet(60);

      expect(reportNoImagery).toHaveBeenCalledExactlyOnceWith(walkedStreet, 32);
      expect(walkedStreet.wasGivenUpOnImagery()).toBe(true);
      expect(taskContainer.endTask).not.toHaveBeenCalled();
      expect(walkedStreet.isCoveredEnough()).toBe(false);
      expect(walkedStreet.getCoveredRanges().map((range) => range.map(Math.round))).toEqual([[0, 90], [200, STREET_M]]);
      expect(tracker.push)
        .toHaveBeenCalledWith('NoImageryStreetGivenUp', { streetEdgeId: 1, coveredM: 190, lengthM: STREET_M });
    });

    it('is a dead end only on the last pano: until then the spacebar still steps by link', async () => {
      while (standing.panoId !== 'holed-297') await pressSpace();
      // A pano still lies ahead here, past the street's end point but on its line.
      expect(streetProgress.isAtDeadEnd()).toBe(false);

      await pressSpace();
      expect(standing.panoId).toBe('holed-304');
      expect(streetProgress.isAtDeadEnd()).toBe(true);
      expect(tracker.push).toHaveBeenLastCalledWith('KeyboardShortcut_MoveForwardAlongRoute', { usedRoute: false });

      await pressSpace();
      expect(streetProgress.isAtDeadEnd()).toBe(false);
      expect(tracker.push).toHaveBeenLastCalledWith('KeyboardShortcut_MoveForwardAlongRoute', { usedRoute: true });
    });
  });

  describe('where a link leads 130 m down it, with another drive\'s panos in between (#6096)', () => {
    const named = (prefix, eastsM) => eastsM.map((eastM) => [eastM, `${prefix}${eastM}`]);
    const inOrder = [...named('drive-', HOLED), ...named('other-', BETWEEN)]
      .sort(([a], [b]) => a - b).map(([, panoId]) => panoId);

    beforeEach(() => {
      const drive = panoLine('drive-', HOLED);
      const at = (eastM) => drive.find((pano) => pano.eastM === eastM);
      // One drive's panos either side of the stretch link straight across it, as Street View links them.
      at(80).links.push({ panoId: 'drive-210', heading: 90 });
      at(210).links.push({ panoId: 'drive-80', heading: 270 });
      return setUp([...drive, ...panoLine('other-', BETWEEN)]);
    });

    it('skips the link across the stretch: the step there is the walk\'s, to the next pano along', async () => {
      while (standing.panoId !== 'drive-80') await pressSpace();
      expect(streetProgress.skippedLinks()).toEqual(['drive-210']);
      expect(tracker.push)
        .toHaveBeenCalledWith('FarLinkSkipped', { linkPanoId: 'drive-210', hopM: 130, landingPanoId: 'other-90' });

      await pressSpace();
      expect(standing.panoId).toBe('other-90');
      expect(tracker.push).toHaveBeenLastCalledWith('KeyboardShortcut_MoveForwardAlongRoute', { usedRoute: true });
      expect(streetProgress.skippedLinks()).toEqual([]);
    });

    it('keeps the link once the stretch it crosses is walked: after walking back, it is the way to catch up',
      async () => {
        while (standing.panoId !== 'drive-250') await pressSpace();
        // Back along the drive's own links, the last of them the one across the stretch.
        for (let presses = 0; presses < 5; presses += 1) await press('ArrowDown', 'ArrowDown');

        expect(standing.panoId).toBe('drive-80');
        expect(streetProgress.skippedLinks()).toEqual([]);
      });

    it('walks every pano down the street in order, and it ends seen in full with nothing reported', async () => {
      let presses = 0;
      while (!streetProgress.isLabelBeforeJumpArmed() && presses < 60) {
        await pressSpace();
        presses += 1;
      }

      expect(streetProgress.isLabelBeforeJumpArmed()).toBe(true);
      expect(landings).toEqual(inOrder.slice(0, landings.length));
      expect(landings).toContain('drive-210');
      expect(walkedStreet.isCoveredEnough()).toBe(true);
      expect(walkedStreet.getCoveredRanges().map((range) => range.map(Math.round))[0][0]).toBe(0);
      expect(walkedStreet.getCoveredRanges()).toHaveLength(1);
      expect(reportNoImagery).not.toHaveBeenCalled();
      expect(walkedStreet.wasGivenUpOnImagery()).toBe(false);
    });
  });

  describe('round a loop, which ends at the point it starts from (#6112)', () => {
    const LOOP_M = 200;
    // A pano every 10 m round the loop from the one the walk starts on, which is 3 m from the closing point.
    const panosFrom = (startM) => Array.from({ length: 20 }, (_, i) => (startM + 10 * i) % LOOP_M);
    // The street ends once a landing is within 25 m of its end with enough of it seen.
    const walkedFrom = (startM) => panosFrom(startM).filter((alongM, i) => i === 0 || alongM < LOOP_M - 15);

    describe.each([
      ['its last stretch, by Street View\'s links', 197, true],
      ['its first stretch, by Street View\'s links', 3, true],
      ['its last stretch, by the walk\'s own search', 197, false],
      ['its first stretch, by the walk\'s own search', 3, false],
    ])('from a pano beside the closing point, nearest %s', (_, startM, linked) => {
      beforeEach(() => setUp(panoLoop(panosFrom(startM), linked), cornersFeature(1, LOOP_CORNERS)));

      it('starts with the whole loop to walk and no dead end', async () => {
        streetProgress.checkStartingPano();
        await vi.advanceTimersByTimeAsync(3000);

        expect(walkedStreet.getAuditedDistance({ units: 'meters' })).toBeLessThan(4);
        expect(turf.length(walkedStreet.unwalkedRemainder(), { units: 'meters' })).toBeGreaterThan(LOOP_M - 4);
        expect(streetProgress.isAtDeadEnd()).toBe(false);
      });

      it('walks every pano round it in order, and it ends seen in full with nothing reported', async () => {
        let presses = 0;
        while (!streetProgress.isLabelBeforeJumpArmed() && presses < 60) {
          await pressSpace();
          presses += 1;
        }

        expect(streetProgress.isLabelBeforeJumpArmed()).toBe(true);
        expect(landings).toEqual(walkedFrom(startM).map((alongM) => `loop-${alongM}`));
        expect(walkedStreet.isCoveredEnough()).toBe(true);
        expect(walkedStreet.getCoveredDistanceM()).toBeGreaterThan(LOOP_M - 10);
        expect(reportNoImagery).not.toHaveBeenCalled();
        expect(walkedStreet.wasGivenUpOnImagery()).toBe(false);
      });
    });
  });

  describe('round a small loop with one pano ahead, over half the way round (#6112)', () => {
    // 70 m round. Its second pano is nearer the first going back past the closing point than going on round.
    const SMALL_LOOP = [[0, 0], [20, 0], [20, 15], [0, 15], [0, 0]].map(([eastM, northM]) => place(eastM, northM));

    beforeEach(() => setUp(panoLoop([3, 47], false, SMALL_LOOP), cornersFeature(1, SMALL_LOOP)));

    it('steps on to it, and the loop ends seen enough with nothing reported', async () => {
      await pressSpace();

      expect(standing.panoId).toBe('loop-47');
      expect(walkedStreet.getAuditedDistance({ units: 'meters' })).toBeCloseTo(47, 0);
      expect(walkedStreet.isCoveredEnough()).toBe(true);
      expect(streetProgress.isLabelBeforeJumpArmed()).toBe(true);
      expect(reportNoImagery).not.toHaveBeenCalled();
    });
  });

  describe('round a street that curls back to end beside its start (#6112)', () => {
    // Where its panos stand, as [east, north] in meters, in walking order. None stands in its first 30 m, so the pano
    // nearest the walk's first search point is the last one, across the gap by the street's end.
    const SPOTS = [
      [0, 0], [30, 0], [40, 0], [50, 0], [60, 5], [55, 15], [45, 15], [35, 15], [25, 15], [15, 15], [5, 15],
    ];

    beforeEach(() => {
      const panos = SPOTS.map(([eastM, northM], i) => {
        const [lng, lat] = place(eastM, northM);
        return { panoId: `curl-${i}`, lat, lng, links: [] };
      });
      return setUp(panos, cornersFeature(1, CURL_CORNERS));
    });

    it('steps down the street, not across the gap to its end, and walks it round with nothing reported', async () => {
      await pressSpace();
      expect(standing.panoId).toBe('curl-1');

      let presses = 1;
      while (!streetProgress.isLabelBeforeJumpArmed() && presses < 30) {
        await pressSpace();
        presses += 1;
      }

      expect(streetProgress.isLabelBeforeJumpArmed()).toBe(true);
      expect(landings).toEqual(SPOTS.slice(0, landings.length).map((_, i) => `curl-${i}`));
      expect(walkedStreet.isCoveredEnough()).toBe(true);
      expect(reportNoImagery).not.toHaveBeenCalled();
      expect(walkedStreet.wasGivenUpOnImagery()).toBe(false);
    });
  });
});
