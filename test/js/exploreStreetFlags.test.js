/**
 * The mission flags standing in the street on the pano (#6212): where a flag's foot projects for the camera, how tall
 * it is drawn for its distance, and when it hides (too near, too far, behind the camera).
 *
 * Real turf and the real projection (util.pano.centeredPovToCanvasCoord); the pano manager is a stand-in.
 */

import { loadModules, mockModule } from './loader.js';
import { fakePanoManager } from './fakes.js';

mockModule('i18next', () => ({ default: { t: (key, { meters }) => `${meters} m` } }));

const HERE = { lat: 47.6, lng: -122.33 };
const M_PER_DEG_LAT = 111195;
/** A point `meters` due north of HERE. */
const north = (meters) => ({ lat: HERE.lat + meters / M_PER_DEG_LAT, lng: HERE.lng });

const WIDTH = 720;
const HEIGHT = 480;
const HFOV = 90;
const LEVEL_NORTH = { heading: 0, pitch: 0, zoom: 1 };

describe('StreetFlags.place', () => {
  let StreetFlags;

  beforeEach(async () => {
    ({ StreetFlags } = await loadModules('frontend/js/explore/panorama/StreetFlags.js'));
  });

  test('a flag straight ahead stands centered, below the horizon', () => {
    const placement = StreetFlags.place(HERE, north(20), LEVEL_NORTH, WIDTH, HEIGHT, HFOV, 1);
    expect(placement.x).toBeCloseTo(WIDTH / 2, 0);
    // The foot is on the ground, so below the view's middle by f·tan(atan(2.5 / 20)) = 360·0.125 = 45 px.
    expect(placement.y).toBeCloseTo(HEIGHT / 2 + 45, 0);
    expect(placement.distanceM).toBeCloseTo(20, 0);
  });

  test('a nearer flag is drawn taller and lower', () => {
    const far = StreetFlags.place(HERE, north(60), LEVEL_NORTH, WIDTH, HEIGHT, HFOV, 1);
    const near = StreetFlags.place(HERE, north(15), LEVEL_NORTH, WIDTH, HEIGHT, HFOV, 1);
    expect(near.heightPx).toBeGreaterThan(far.heightPx);
    expect(near.y).toBeGreaterThan(far.y);
  });

  test('the drawn height stays inside the clamps, which follow the UI scale', () => {
    const veryFar = StreetFlags.place(HERE, north(240), LEVEL_NORTH, WIDTH, HEIGHT, HFOV, 1);
    expect(veryFar.heightPx).toBe(StreetFlags.MIN_HEIGHT_PX);
    const veryNear = StreetFlags.place(HERE, north(3), LEVEL_NORTH, WIDTH, HEIGHT, HFOV, 1);
    expect(veryNear.heightPx).toBe(StreetFlags.MAX_HEIGHT_PX);
    const scaled = StreetFlags.place(HERE, north(240), LEVEL_NORTH, WIDTH, HEIGHT, HFOV, 1.5);
    expect(scaled.heightPx).toBe(StreetFlags.MIN_HEIGHT_PX * 1.5);
  });

  test('hides a flag the user is standing on, or one past the far limit', () => {
    expect(StreetFlags.place(HERE, north(1), LEVEL_NORTH, WIDTH, HEIGHT, HFOV, 1)).toBeNull();
    expect(StreetFlags.place(HERE, north(400), LEVEL_NORTH, WIDTH, HEIGHT, HFOV, 1)).toBeNull();
  });

  test('hides a flag behind the camera', () => {
    const lookingSouth = { heading: 180, pitch: 0, zoom: 1 };
    expect(StreetFlags.place(HERE, north(30), lookingSouth, WIDTH, HEIGHT, HFOV, 1)).toBeNull();
  });

  test('a flag to the right of the view direction lands right of center', () => {
    const lookingNorthWest = { heading: 340, pitch: 0, zoom: 1 };
    const placement = StreetFlags.place(HERE, north(30), lookingNorthWest, WIDTH, HEIGHT, HFOV, 1);
    expect(placement.x).toBeGreaterThan(WIDTH / 2);
  });
});

describe('StreetFlags drawing', () => {
  let StreetFlags;
  let layer;
  let flags;
  let viewer;

  beforeEach(async () => {
    window.ResizeObserver = class { observe() {} };
    ({ StreetFlags } = await loadModules('frontend/js/explore/panorama/StreetFlags.js'));
    layer = document.createElement('div');
    Object.defineProperty(layer, 'offsetWidth', { value: WIDTH });
    Object.defineProperty(layer, 'offsetHeight', { value: HEIGHT });
    document.body.appendChild(layer);
    viewer = { getPosition: () => HERE, getPov: () => LEVEL_NORTH };
    flags = new StreetFlags(layer, fakePanoManager(viewer), 'gsv');
  });

  afterEach(() => layer.remove());

  test('plants a flag in view with its distance, and hides it when removed', () => {
    flags.setFlag('finish', north(40));
    const el = layer.querySelector('.street-flag--finish');
    expect(el.hidden).toBe(false);
    expect(el.getAttribute('aria-hidden')).toBe('true');
    expect(el.querySelector('.street-flag-distance').textContent).toBe('40 m');

    flags.setFlag('finish', null);
    expect(el.hidden).toBe(true);
  });

  test('a turn that puts the flag behind the camera hides it on the next draw', () => {
    flags.setFlag('start', north(40));
    const el = layer.querySelector('.street-flag--start');
    expect(el.hidden).toBe(false);

    viewer.getPov = () => ({ heading: 180, pitch: 0, zoom: 1 });
    flags.draw();
    expect(el.hidden).toBe(true);
  });
});

describe('StreetFlags.isLikelyOccluded', () => {
  let StreetFlags;
  let turf;

  // Meters east/north of HERE as [lng, lat].
  const M_PER_DEG_LNG = M_PER_DEG_LAT * Math.cos((HERE.lat * Math.PI) / 180);
  const at = (eastM, northM) => [HERE.lng + eastM / M_PER_DEG_LNG, HERE.lat + northM / M_PER_DEG_LAT];
  const latLng = ([lng, lat]) => ({ lat, lng });

  beforeEach(async () => {
    ({ StreetFlags } = await loadModules('frontend/js/explore/panorama/StreetFlags.js'));
    turf = await import('@turf/turf');
  });

  test('a flag down a straight street is in the open', () => {
    const street = turf.lineString([at(0, -20), at(0, 200)]);
    expect(StreetFlags.isLikelyOccluded(HERE, latLng(at(0, 120)), [street])).toBe(false);
  });

  test('a flag around a corner is behind the corner lot', () => {
    // North 60 m to an intersection, then east 60 m: the straight sight line cuts across the corner.
    const north = turf.lineString([at(0, 0), at(0, 60)]);
    const east = turf.lineString([at(0, 60), at(60, 60)]);
    expect(StreetFlags.isLikelyOccluded(HERE, latLng(at(60, 60)), [north, east])).toBe(true);
  });

  test('a flag just past the corner, still visible from the street, is in the open', () => {
    const north = turf.lineString([at(0, 0), at(0, 60)]);
    const east = turf.lineString([at(0, 60), at(60, 60)]);
    expect(StreetFlags.isLikelyOccluded(HERE, latLng(at(8, 60)), [north, east])).toBe(false);
  });

  test('without streets to judge by, or up close, nothing is called hidden', () => {
    expect(StreetFlags.isLikelyOccluded(HERE, latLng(at(60, 60)), [])).toBe(false);
    const elsewhere = turf.lineString([at(500, 500), at(600, 500)]);
    expect(StreetFlags.isLikelyOccluded(HERE, latLng(at(5, 5)), [elsewhere])).toBe(false);
  });
});

describe('StreetFlags ghosting', () => {
  test('a flag around a corner is drawn as a ghost, one down the street is not', async () => {
    window.ResizeObserver = class { observe() {} };
    const { StreetFlags } = await loadModules('frontend/js/explore/panorama/StreetFlags.js');
    const turf = await import('@turf/turf');
    const M_PER_DEG_LNG = M_PER_DEG_LAT * Math.cos((HERE.lat * Math.PI) / 180);
    const at = (eastM, northM) => ({ lat: HERE.lat + northM / M_PER_DEG_LAT, lng: HERE.lng + eastM / M_PER_DEG_LNG });
    const line = (...points) => turf.lineString(points.map(({ lat, lng }) => [lng, lat]));
    const streets = [line(at(0, 0), at(0, 60)), line(at(0, 60), at(60, 60))];

    const layer = document.createElement('div');
    Object.defineProperty(layer, 'offsetWidth', { value: WIDTH });
    Object.defineProperty(layer, 'offsetHeight', { value: HEIGHT });
    document.body.appendChild(layer);
    const viewer = { getPosition: () => HERE, getPov: () => ({ heading: 20, pitch: 0, zoom: 1 }) };
    const flags = new StreetFlags(layer, fakePanoManager(viewer), 'gsv', () => streets);

    flags.setFlag('finish', at(40, 60));
    const el = layer.querySelector('.street-flag--finish');
    expect(el.hidden).toBe(false);
    expect(el.classList.contains('street-flag--ghost')).toBe(true);

    flags.setFlag('finish', at(0, 50));
    expect(el.classList.contains('street-flag--ghost')).toBe(false);
    layer.remove();
  });
});

describe('StreetFlags.toPovFrame', () => {
  let StreetFlags;

  beforeEach(async () => {
    ({ StreetFlags } = await loadModules('frontend/js/explore/panorama/StreetFlags.js'));
  });

  test('a level camera leaves a direction as it is', () => {
    const level = { rotation: [Math.PI / 2, 0, 0], cameraHeading: 0 };
    const out = StreetFlags.toPovFrame({ heading: 10, pitch: -3 }, level);
    expect(out.heading).toBeCloseTo(10, 6);
    expect(out.pitch).toBeCloseTo(-3, 6);
  });

  test('on an image pitched up, a point on the ground ahead sits that much lower on the image', () => {
    // Laurens, IA image 1158220129847573 (GoPro Max): its pose says the camera points 28.4° up, and a flag drawn
    // with its level pitch floated far above the road there.
    const frame = { rotation: [1.0758093985493, 0.034504730720723, -0.16381816708776], cameraHeading: 352.958 };
    const out = StreetFlags.toPovFrame({ heading: 352.958, pitch: -3.3 }, frame);
    expect(out.pitch).toBeCloseTo(-3.3 - 28.4, 0);
    expect(Math.abs(((out.heading - 352.958 + 540) % 360) - 180)).toBeLessThan(3); // Its 3.4° roll shifts it a little.
  });
});
