/**
 * Where Explore's walk stands on a Mapillary pano (#6055). Mapillary gives each pano a structure-from-motion position
 * and a raw GPS fix. On Rio Linda's street 397 the SfM positions bowed up to 50 m off a straight 659 m street while
 * the GPS stayed on it, so the forward step skipped ~280 m, that stretch was never credited, and the street could
 * never end. Task.walkPosition picks between the two by the street; these specs pin the rule, then walk a replica of
 * street 397 end to end through the real StreetSweep and Task.
 *
 * Real Task, StreetSweep and turf; the viewer is a fake that answers findPanoNear() the way MapillaryViewer does
 * (its own ranking is pinned in mapillaryViewerLocationSearch.test.js).
 */

import * as turf from '@turf/turf';
import { loadModules } from './loader.js';
import { fakeTracker } from './fakes.js';

const START = [-121.4754, 38.6855];
const STREET_LENGTH_M = 659;
const COVERAGE = { pano_window_m: 10, max_hop_m: 50, max_uncovered_m: 50, min_covered_frac: 0.5 };
const meters = { units: /** @type {const} */ ('meters') };

/** The point `alongM` east of START and `northM` north of the street, as {lat, lng}. */
function at(alongM, northM = 0) {
  const along = turf.destination(turf.point(START), alongM / 1000, 90);
  const [lng, lat] = turf.destination(along, northM / 1000, 0).geometry.coordinates;
  return { lat, lng };
}

/** A straight street STREET_LENGTH_M long heading due east from START, as /tasks serves it. */
function streetFeature() {
  const end = at(STREET_LENGTH_M);
  return {
    type: 'Feature',
    geometry: { type: 'LineString', coordinates: [[...START], [end.lng, end.lat]] },
    properties: { street_edge_id: 397, task_start: '2026-12-01T13:16:45Z', current_lng: START[0], current_lat: START[1] },
  };
}

/** How far along the street a position projects, in meters. */
const metersAlong = (street, { lat, lng }) => turf.nearestPointOnLine(street, turf.point([lng, lat]), meters)
  .properties.location;

describe('Task.walkPosition', () => {
  let task;

  beforeEach(async () => {
    const { Task } = await loadModules('frontend/js/explore/task/Task.js');
    task = new Task(streetFeature(), COVERAGE, false);
  });

  /** A pano 100 m along whose SfM position sits `sfmM` and whose GPS fix sits `rawM` north of the street. */
  const pano = (sfmM, rawM) => {
    const sfm = at(100, sfmM);
    const raw = at(100, rawM);
    return { panoId: 'p', lat: sfm.lat, lng: sfm.lng, rawLat: raw.lat, rawLng: raw.lng };
  };

  it('keeps the SfM position while it is on the street, even with the GPS fix bounced off it', () => {
    const canyon = pano(2, 30);
    expect(task.walkPosition(canyon)).toBe(canyon);
  });

  it('keeps the SfM position while it is on the street, even with the GPS fix on the street and nearer it', () => {
    const both = pano(20, 2);
    expect(task.walkPosition(both)).toBe(both);
  });

  it('stands at the GPS fix when only it is on the street, keeping the pano\'s other fields', () => {
    const bowed = pano(45, 1);
    expect(task.walkPosition(bowed)).toEqual({ ...bowed, lat: bowed.rawLat, lng: bowed.rawLng });
  });

  it('keeps the SfM position when neither is on the street', () => {
    const offStreet = pano(45, 30);
    expect(task.walkPosition(offStreet)).toBe(offStreet);
  });

  it('keeps a position with no separate raw fix, or one whose fix is the same point', () => {
    const { panoId, lat, lng } = pano(45, 1);
    const noRaw = { panoId, lat, lng };
    const same = { panoId, lat, lng, rawLat: lat, rawLng: lng };
    expect(task.walkPosition(noRaw)).toBe(noRaw);
    expect(task.walkPosition(same)).toBe(same);
  });
});

describe('Walking a street whose SfM positions bow off it (Rio Linda street 397)', () => {
  let Task;
  let StreetSweep;

  beforeEach(async () => {
    ({ Task, StreetSweep } = await loadModules('frontend/js/explore/task/Task.js',
      'frontend/js/explore/navigation/StreetSweep.js'));
  });

  /**
   * Panos every 7.5 m down the street, as one capture sequence: the GPS fix on the street, the SfM position bowed
   * `bowM` north at mid-street and pushed up to `shiftM` further along, as street 397's were (50 m and 18 m).
   */
  function sequence(bowM, shiftM = 18) {
    const panos = new Map();
    for (let alongM = 3; alongM < STREET_LENGTH_M; alongM += 7.5) {
      const bend = Math.sin((Math.PI * alongM) / STREET_LENGTH_M);
      const raw = at(alongM, 0.5);
      panos.set(`pano-${alongM}`, { raw, sfm: bowM || shiftM ? at(alongM + shiftM * bend, bowM * bend) : raw });
    }
    return panos;
  }

  /**
   * Walks the street from its first pano by repeated forward steps, the way the spacebar does, until no step is left.
   * @param {Map<string, {raw: {lat: number, lng: number}, sfm: {lat: number, lng: number}}>} panos
   * @param {boolean} withRawFix - Whether the viewer reports each pano's raw fix (false: the viewer before #6055).
   * @returns {Promise<{task: object, alongs: number[]}>} The task walked, and where each landing stood along it.
   */
  async function walk(panos, withRawFix) {
    const task = new Task(streetFeature(), COVERAGE, false);
    const street = task.getGeoJSON();
    let current = panos.keys().next().value;
    const panoData = new Map([...panos.keys()].map((id) => [id, { panoId: id }]));

    // What findPanoNear() answers, as MapillaryViewer does: Graph's box filters on the GPS fix, a candidate is ranked
    // by its SfM position, and (since #6055) the fix is reported too.
    const findPanoNear = async (latLng, excluded) => {
      const skipped = new Set([...excluded].map((data) => data.panoId));
      const target = turf.point([latLng.lng, latLng.lat]);
      const distM = (p) => turf.distance(target, turf.point([p.lng, p.lat]), meters);
      let best = null;
      for (const [panoId, { raw, sfm }] of panos) {
        if (skipped.has(panoId) || distM(raw) > 25) continue;
        const rank = distM(sfm);
        if (!best || rank < best.rank) best = { panoId, rank, raw, sfm };
      }
      if (!best) return null;
      const hit = { panoId: best.panoId, lat: best.sfm.lat, lng: best.sfm.lng };
      return withRawFix ? { ...hit, rawLat: best.raw.lat, rawLng: best.raw.lng } : hit;
    };
    const viewer = { findPanoNear, supportsLocationSearch: () => true, findPanoNearCanMiss: () => false };
    // Where the labeler stands, as PanoManager.getPosition() answers it.
    const getPosition = () => {
      const { raw, sfm } = panos.get(current);
      return withRawFix ? task.walkPosition({ ...sfm, rawLat: raw.lat, rawLng: raw.lng }) : sfm;
    };
    const panoManager = { panoViewer: viewer, getPanoId: () => current, getPosition };
    const sweep = new StreetSweep({}, {}, { getCurrentTask: () => task }, { getPanoData: (id) => panoData.get(id) },
      panoManager, {}, {}, {}, fakeTracker());

    const land = () => {
      const here = getPosition();
      task.recordVisit(here);
      task.updateTheFurthestPointReached(here);
      return metersAlong(street, here);
    };
    const alongs = [land()];
    for (let step = 0; step < panos.size; step += 1) {
      sweep.rememberStanding();
      const hit = await sweep.findLanding(task);
      if (!hit) break;
      current = hit.panoId;
      alongs.push(land());
    }
    return { task, alongs };
  }

  it('reproduces the bug without the raw fix: a long skip, and a street that can never count as covered', async () => {
    const { task, alongs } = await walk(sequence(50), false);

    const longestStepM = Math.max(...alongs.slice(1).map((alongM, i) => alongM - alongs[i]));
    expect(longestStepM).toBeGreaterThan(COVERAGE.max_hop_m);
    expect(task.isCoveredEnough()).toBe(false);
  });

  it('walks it end to end with the raw fix: no skip, never backwards, and the street counts as covered', async () => {
    const { task, alongs } = await walk(sequence(50), true);

    const steps = alongs.slice(1).map((alongM, i) => alongM - alongs[i]);
    expect(Math.max(...steps)).toBeLessThanOrEqual(COVERAGE.max_hop_m);
    expect(Math.min(...steps)).toBeGreaterThan(0);
    expect(alongs.at(-1)).toBeGreaterThan(STREET_LENGTH_M - 10);
    expect(task.isCoveredEnough()).toBe(true);
  });

  it('walks a street whose two positions agree exactly as before', async () => {
    const before = await walk(sequence(0, 0), false);
    const after = await walk(sequence(0, 0), true);

    expect(after.alongs).toEqual(before.alongs);
    expect(after.task.isCoveredEnough()).toBe(true);
  });

  it('stands at the SfM position all the way down a street it stays on, however its GPS fixes scatter', async () => {
    const panos = sequence(0, 0);
    // An urban canyon: every GPS fix bounced 20 m off the street, the SfM positions on it. Not further: Graph's box
    // filters on the GPS fix, so a pano whose fix lands past the search radius is never returned at all.
    for (const [i, pano] of [...panos.values()].entries()) pano.raw = at(3 + 7.5 * i, 20);
    const { task, alongs } = await walk(panos, true);

    expect(task.isCoveredEnough()).toBe(true);
    expect(alongs).toEqual((await walk(sequence(0, 0), false)).alongs);
  });
});

describe('Free exploration\'s step along a street whose SfM positions bow off it (#6055)', () => {
  it('lands on a pano ahead by its GPS fix, though its SfM position lies behind and off the street', async () => {
    const { Task, StreetSweep } = await loadModules('frontend/js/explore/task/Task.js',
      'frontend/js/explore/navigation/StreetSweep.js');
    const task = new Task(streetFeature(), COVERAGE, false);
    const raw = at(120, 1);
    const sfm = at(97, 45);
    const viewer = {
      supportsLocationSearch: () => true,
      findPanoNearCanMiss: () => false,
      findPanoNear: async () => ({ panoId: 'ahead', lat: sfm.lat, lng: sfm.lng, rawLat: raw.lat, rawLng: raw.lng }),
    };
    let current = 'here';
    const panoManager = {
      panoViewer: viewer,
      getPanoId: () => current,
      getPosition: () => at(100),
      setPanorama: vi.fn(async (panoId) => { current = panoId; }),
    };
    const alerts = { showAlert: vi.fn() };
    const sweep = new StreetSweep({}, {}, { getCurrentTask: () => task }, { getPanoData: () => null }, panoManager,
      alerts, {}, {}, fakeTracker());

    await expect(sweep.stepAlongStreet(true)).resolves.toBe('ahead');
    expect(panoManager.setPanorama).toHaveBeenCalledWith('ahead');
  });
});
