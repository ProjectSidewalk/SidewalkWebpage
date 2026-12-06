/**
 * Walks Rio Linda's street 397 on its real Mapillary imagery (#6055): every pano Graph's search returned around the
 * street on 2026-12-06, with both of its positions (test/js/fixtures/rioLindaStreet397Mapillary.json). There the
 * SfM positions of one capture sequence bow up to 50 m off a straight street while the GPS fixes stay on it, and a
 * labeler walking it was jumped ~280 m past the bow, never credited for it, and never let off the street.
 *
 * Everything that picks a pano is the real code: MapillaryViewer's search and ranking, StreetSweep's forward step, and
 * Task's coverage and walk position. Graph is a stub that answers a box search the way Graph does, filtering on each
 * image's GPS fix. The walk before #6055 is the same viewer shown images whose GPS fix is their SfM position, which is
 * all the old code read: it then ranks by the SfM position and stands there, while Graph still filters on the fix.
 */

import fs from 'fs';
import path from 'path';
import * as turf from '@turf/turf';
import { loadModules, REPO_ROOT } from './loader.js';
import { loadMapillaryViewer, mapillaryImage } from './support/streetImageryHarness.js';
import { fakeTracker } from './fakes.js';

const FIXTURE = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'test/js/fixtures/rioLindaStreet397Mapillary.json'),
  'utf8'));
// The street-credit rule as the server hands it to Explore (StreetCoverage.asJson), from the file it reads.
const RULE = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'conf/street-coverage.json'), 'utf8'));
const COVERAGE = {
  max_uncovered_m: RULE.maxUncoveredM, min_covered_frac: RULE.minCoveredFrac, pano_window_m: RULE.panoWindowM,
  max_hop_m: RULE.maxHopM,
};
const meters = { units: /** @type {const} */ ('meters') };
const STREET = turf.lineString(FIXTURE.street);
const STREET_LENGTH_M = turf.length(STREET, meters);

const { MapillaryViewer, FakeMapillaryViewer } = await loadMapillaryViewer();
const { Task, StreetSweep } = await loadModules('frontend/js/explore/task/Task.js',
  'frontend/js/explore/navigation/StreetSweep.js');

/** Street 397 as /tasks serves it, walked from its north end. */
function streetFeature() {
  const [lng, lat] = FIXTURE.street[0];
  return {
    type: 'Feature',
    geometry: { type: 'LineString', coordinates: FIXTURE.street },
    properties: { street_edge_id: 397, task_start: '2026-12-01T13:16:45Z', current_lng: lng, current_lat: lat },
  };
}

/** How far along the street a point projects, in meters. */
const metersAlong = ({ lat, lng }) => turf.nearestPointOnLine(STREET, turf.point([lng, lat]), meters)
  .properties.location;

/** How far off the street a point lies, in meters. */
const metersOff = ({ lat, lng }) => turf.pointToLineDistance(turf.point([lng, lat]), STREET, meters);

/** A [lng, lat] pair as {lat, lng}. */
const latLng = ([lng, lat]) => ({ lat, lng });

/**
 * Walks street 397 from its north end by repeated forward steps, the way the spacebar does, until no step is left.
 * @param {boolean} withRawFix - Whether the viewer sees each image's GPS fix (false: as the code before #6055 did).
 * @returns {Promise<{task: object, landings: {panoId: string, alongM: number, offM: number}[]}>} The task walked,
 *   and each pano stood at, with where the walk stood along and off the street.
 */
async function walkStreet397(withRawFix) {
  const images = new Map(FIXTURE.images.map((image) => [image.id, image]));
  // What Graph returns for a box: every image whose GPS fix is inside it.
  window.fetch = vi.fn(async (url) => {
    const [west, south, east, north] = new URL(url).searchParams.get('bbox').split(',').map(Number);
    const data = FIXTURE.images
      .filter(({ geometry: [lng, lat] }) => lng >= west && lng <= east && lat >= south && lat <= north)
      .map(({ id, sequence, captured_at: capturedAt, geometry, computed_geometry: computed }) => ({
        id, sequence, captured_at: capturedAt, width: 8192, camera_type: 'spherical',
        geometry: { type: 'Point', coordinates: withRawFix ? geometry : computed },
        computed_geometry: { type: 'Point', coordinates: computed },
      }));
    return { ok: true, json: async () => ({ data }) };
  });

  document.body.innerHTML = '<div id="pano-mount"></div>';
  // The pano the labeler starts on: the one nearest the street's north end, as Explore's first search finds it.
  const start = [...images.values()].reduce((best, image) => (metersAlong(latLng(image.geometry))
    < metersAlong(latLng(best.geometry)) ? image : best));
  FakeMapillaryViewer.images = { [start.id]: mapillaryImage(start.id) };
  const viewer = await MapillaryViewer.create(document.getElementById('pano-mount'), {
    accessToken: 'MLY|token', startPanoId: start.id, defaultNavigation: false,
  });

  const task = new Task(streetFeature(), COVERAGE, false);
  let current = start.id;
  // Standing on a pano: the SDK's Image carries the SfM position as lngLat and the GPS fix as originalLngLat.
  const standOn = (id) => {
    const { sequence, captured_at: capturedAt, geometry, computed_geometry: computed } = images.get(id);
    viewer.currImage = mapillaryImage(id, {
      sequenceId: sequence,
      capturedAt,
      lngLat: latLng(computed),
      originalLngLat: latLng(withRawFix ? geometry : computed),
    });
    current = id;
  };
  // Where the labeler stands, as PanoManager.getPosition() answers it.
  const getPosition = () => {
    const { lat, lng } = viewer.getPosition();
    const { lat: rawLat, lng: rawLng } = viewer.getRawPosition();
    return task.walkPosition({ lat, lng, rawLat, rawLng });
  };
  const panoData = (id) => ({
    getPanoId: () => id,
    getProperty: (key) => (key === 'captureDate' ? new Date(images.get(id).captured_at) : undefined),
  });
  const panoManager = { panoViewer: viewer, getPanoId: () => current, getPosition };
  const sweep = new StreetSweep({}, {}, { getCurrentTask: () => task }, { getPanoData: panoData }, panoManager, {},
    {}, {}, fakeTracker());

  const land = (id) => {
    standOn(id);
    const here = getPosition();
    task.recordVisit(here);
    task.updateTheFurthestPointReached(here);
    return { panoId: id, alongM: metersAlong(here), offM: metersOff(here) };
  };
  const landings = [land(start.id)];
  for (let step = 0; step < images.size; step += 1) {
    sweep.rememberStanding();
    const hit = await sweep.findLanding(task);
    if (!hit) break;
    landings.push(land(hit.panoId));
  }
  return { task, landings };
}

/** The steps between landings, in meters along the street. */
const stepsOf = (landings) => landings.slice(1).map(({ alongM }, i) => alongM - landings[i].alongM);

describe('Walking Rio Linda street 397 on its real Mapillary imagery (#6055)', () => {
  let before;
  let after;

  beforeAll(async () => {
    before = await walkStreet397(false);
    after = await walkStreet397(true);
  });

  it('is the street #6055 was reported on: a straight street, one sequence bowed tens of meters off it', () => {
    expect(STREET_LENGTH_M).toBeGreaterThan(650);
    const sfmOffM = FIXTURE.images.map(({ computed_geometry: c }) => metersOff(latLng(c)));
    const gpsOffM = FIXTURE.images.map(({ geometry: g }) => metersOff(latLng(g)));
    expect(Math.max(...sfmOffM)).toBeGreaterThan(40);
    expect(FIXTURE.images.filter((_, i) => sfmOffM[i] >= 25 && gpsOffM[i] < 25).length).toBeGreaterThan(20);
  });

  it('reproduces the report before the fix: a step past max_hop_m, a stretch never credited, a street never done',
    () => {
      expect(Math.max(...stepsOf(before.landings))).toBeGreaterThan(COVERAGE.max_hop_m);
      expect(before.task.isCoveredEnough()).toBe(false);
    });

  it('walks it end to end after the fix: every step within max_hop_m, none backwards, and the street credited',
    () => {
      const steps = stepsOf(after.landings);
      expect(Math.max(...steps)).toBeLessThanOrEqual(COVERAGE.max_hop_m);
      expect(Math.min(...steps)).toBeGreaterThan(0);
      expect(after.landings.at(-1).alongM).toBeGreaterThan(STREET_LENGTH_M - COVERAGE.max_uncovered_m);
      expect(after.task.isCoveredEnough()).toBe(true);
    });

  it('makes, before the fix, the very jump the labeler\'s log recorded on 2026-12-01, and lands on the pano reported',
    () => {
      const ids = before.landings.map(({ panoId }) => panoId);
      const jumpFrom = ids.indexOf('1187287753230187');
      expect(jumpFrom).toBeGreaterThan(0);
      expect(ids[jumpFrom + 1]).toBe('3092288980971909');
      expect(before.landings[jumpFrom + 1].alongM - before.landings[jumpFrom].alongM).toBeGreaterThan(250);
      expect(ids).toContain('1215692307316235');
    });

  it('stands within the on-street bound at every landing after the fix, through the stretch it used to jump', () => {
    expect(Math.max(...after.landings.map(({ offM }) => offM))).toBeLessThan(Task.ON_STREET_MAX_DISTANCE_M);
    const inTheGap = after.landings.filter(({ alongM }) => alongM > 200 && alongM < 480);
    expect(inTheGap.length).toBeGreaterThan(20);
  });

  it('credits the whole street after the fix, against well under two thirds of it before', () => {
    expect(after.task.getCoveredDistanceM()).toBeGreaterThan(STREET_LENGTH_M - 1);
    expect(before.task.getCoveredDistanceM()).toBeLessThan(STREET_LENGTH_M * 0.6);
    const longest = (walk) => Math.max(...stepsOf(walk.landings));
    expect(longest(after)).toBeLessThan(longest(before));
  });
});
