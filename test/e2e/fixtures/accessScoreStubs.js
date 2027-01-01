/**
 * The AccessScore tool's stubbed feeds (#5217), shared by its behavior spec and its accessibility-states spec: a
 * three-street fixture city served in place of the real feeds, so the checks read the same against a seeded dev
 * schema and CI's empty one. The engine config is the real endpoint's (it carries no data), with a gradient block
 * added where a test needs one.
 */

/** Three streets in one region: two audited (one all curb ramps, one all obstacles), one unaudited. */
function streetsFixture() {
  const zero = {'1': 0, '2': 0, '3': 0, 'null': 0};
  const counts = (over) => ({
    CurbRamp: zero, NoCurbRamp: zero, Obstacle: zero, SurfaceProblem: zero, Crosswalk: zero, Signal: zero,
    NoSidewalk: zero, ...over,
  });
  const tags = {CurbRamp: 0, NoCurbRamp: 0, Obstacle: 0, SurfaceProblem: 0, Crosswalk: 0, Signal: 0, NoSidewalk: 0};
  const line = (k) => ({type: 'LineString', coordinates: [[-74.01 + k * 0.001, 40.88], [-74.01 + k * 0.001, 40.881]]});
  // Two named streets and one unnamed way, so both title forms are exercised.
  const names = {1: 'Cedar Lane', 2: 'Teaneck Road'};
  const feature = (id, auditCount, severityCounts) => ({
    type: 'Feature',
    geometry: line(id),
    properties: {
      street_edge_id: id, osm_way_id: 1, street_name: names[id] ?? null, region_id: 1, score: null,
      audit_count: auditCount, length_meters: 100, label_count: 0, cluster_counts: {}, sub_scores: {},
      severity_counts: severityCounts, tag_adjustments: tags,
    },
  });
  return {
    type: 'FeatureCollection',
    features: [
      feature(1, 1, counts({CurbRamp: {'1': 2, '2': 0, '3': 0, 'null': 0}})),
      feature(2, 1, counts({Obstacle: {'1': 0, '2': 0, '3': 2, 'null': 0}})),
      feature(3, 0, counts({})),
    ],
  };
}

const REGIONS = {
  type: 'FeatureCollection',
  features: [{
    type: 'Feature',
    geometry: {type: 'MultiPolygon', coordinates: [[[[-74.02, 40.87], [-74.0, 40.87], [-74.0, 40.89], [-74.02, 40.89], [-74.02, 40.87]]]]},
    properties: {region_id: 1, name: 'Fixture'},
  }],
};
const COMPLETION = [{region_id: 1, name: 'Fixture', rate: 1, total_distance_m: 300, completed_distance_m: 200, outdated_distance_m: 0}];

/**
 * A second neighborhood, for the tests that need region rows to click: one neighborhood is nothing to rank against,
 * so the rank panel is out while that unit is in force (#5419).
 * @param {import('@playwright/test').Page} page - Routed on, overriding the context route in stubFeeds.
 * @returns {Promise<void>}
 */
async function stubTwoRegions(page) {
  await page.route((url) => url.pathname === '/regions/completionRates', (route) => route.fulfill({
    json: [...COMPLETION,
      {region_id: 2, name: 'Second', rate: 1, total_distance_m: 300, completed_distance_m: 300,
        outdated_distance_m: 0}],
  }));
}

/** Every validation the stubbed `/labelmap/validate` received in the current test, as parsed JSON bodies. */
const VALIDATIONS = [];

/** Serves the fixture in place of the city's feeds. */
async function stubFeeds(context) {
  VALIDATIONS.length = 0;
  // The map is fenced to the city's bounds; a dev database holding another city would leave the fixture outside them.
  // No tile archive, as on CI's app: the tool's own layers draw over a plain background, with the server's fonts.
  await context.route((url) => url.pathname === '/cityMapParams', (route) => route.fulfill({json: {
    city_center: {lat: 40.88, lng: -74.01}, southwest_boundary: {lat: 40.8, lng: -74.1},
    northeast_boundary: {lat: 40.95, lng: -73.9}, default_zoom: 12,
    basemap: {
      archives: [], glyphsUrl: '/basemap/glyphs/{fontstack}/{range}.pbf', spriteUrl: '/basemap/sprites/{flavor}',
    },
  }}));
  await context.route('**/labelmap/validate', (route) => {
    VALIDATIONS.push(route.request().postDataJSON());
    return route.fulfill({json: {}});
  });
  await context.route('**/v3/api/accessScoreStreets*', (route) => route.fulfill({json: streetsFixture()}));
  await context.route('**/v3/api/accessScoreIntersections*', (route) =>
    route.fulfill({json: {type: 'FeatureCollection', features: []}}));
  await context.route((url) => url.pathname === '/regions', (route) => route.fulfill({json: REGIONS}));
  await context.route((url) => url.pathname === '/regions/completionRates',
    (route) => route.fulfill({json: COMPLETION}));
  await context.route('**/v3/api/labelClusters*', (route) => route.fulfill({json: clustersFixture()}));
  // Stubbed for every test, not only the places ones: the live server has whatever its last refresh fetched, and the
  // sidebar's rows and counts would otherwise depend on it.
  await context.route('**/v3/api/places*', (route) => route.fulfill({json: placesFixture()}));
  await context.route('**/label/id/*', (route) => {
    const id = Number(route.request().url().split('/').pop());
    // Label 11 carries a (stubbed) crop so its chips are live; the rest have no picture to judge by. 12 and 13 are
    // the obstacle cluster's labels; the strip shows a cluster by its newest, 13.
    return route.fulfill({json: {label_id: id, label_type: id >= 12 ? 'Obstacle' : 'CurbRamp',
      severity: id >= 12 ? 3 : 1, crop_url: id === 11 ? '/assets/images/icons/label_type_icons/CurbRamp_small.svg' : null,
      backup_image_url: null, tags: [], num_agree: 2, num_disagree: 0, num_unsure: 0, user_validation: null,
      from_current_user: false, heading: 10, pitch: -5, zoom: 1, canvas_x: 300, canvas_y: 200}});
  });
}

/** Two clusters in the one region: the curb ramps on street 1 and the obstacles on street 2. */
function clustersFixture() {
  const cluster = (id, type, street, severity, labelIds) => ({
    type: 'Feature',
    geometry: {type: 'Point', coordinates: [-74.01 + street * 0.001, 40.8805]},
    properties: {
      label_cluster_id: id, label_type: type, street_edge_id: street, intersection_id: null, region_id: 1,
      region_name: 'Fixture', median_severity: severity, cluster_size: labelIds.length, label_ids: labelIds,
      agree_count: 0, disagree_count: 0, unsure_count: 0,
    },
  });
  return {
    type: 'FeatureCollection',
    features: [cluster(1, 'CurbRamp', 1, 1, [11]), cluster(2, 'Obstacle', 2, 3, [12, 13])],
  };
}

/** Three places: a school on street 1, a library with no street near it, and a bus stop on the unaudited street 3. */
function placesFixture() {
  const place = (id, category, name, lng, lat, streetId, distance) => ({
    type: 'Feature',
    geometry: {type: 'Point', coordinates: [lng, lat]},
    properties: {
      place_id: id, category, name, source: 'osm', osm_type: 'node', osm_id: 1000 + id,
      osm_url: `https://www.openstreetmap.org/node/${1000 + id}`, region_id: 1, region_name: 'Fixture',
      nearest_street_edge_id: streetId, nearest_street_distance_m: distance, fetched_at: '2026-09-17T09:00:00Z',
    },
  });
  return {
    type: 'FeatureCollection',
    features: [
      place(1, 'school', 'Fixture High School', -74.0089, 40.8805, 1, 12.5),
      place(2, 'library', 'Fixture Library', -74.015, 40.885, null, null),
      place(3, 'transit', null, -74.0069, 40.8805, 3, 4.2),
    ],
  };
}

/** Waits for the page to expose its model and map. */
async function waitForTool(page) {
  await page.waitForFunction(() => Boolean(window.accessScore && window.accessScore.model));
}

/**
 * Makes the fixture city a sampled one (#5223): the slope controls and the map's legend classes exist only where
 * the config carries a gradient block. Only street 1 gets a slope, a 12% steepest stretch — past the 8.3% ramp
 * limit, so the engine's own settings take the whole weight off it.
 * @param {import('@playwright/test').BrowserContext} context - The test's context, whose routes are added to.
 */
async function stubGradient(context) {
  await context.route('**/v3/api/accessScoreConfig', async (route) => {
    const config = await (await route.fetch()).json();
    config.grade = {
      walking_surface_limit: 0.05, ramp_limit: 1 / 12, map_class_breaks: [1 / 48, 0.05, 1 / 12, 0.125],
      region_steep_share_class_breaks: [0.05, 0.15, 0.3, 0.5], region_min_grade_coverage: 0.5,
      sources: [{dem_source: 'fixture-dem', title: 'Fixture DEM', credit: 'Elevation: Fixture Survey',
        licence: 'Public domain', url: 'https://example.org/dem', street_count: 1}],
    };
    return route.fulfill({json: config});
  });
  await context.route('**/v3/api/accessScoreStreets*', (route) => {
    const streets = streetsFixture();
    Object.assign(streets.features[0].properties, {
      mean_grade: 0.1, max_grade: 0.12, net_grade: 0.1, total_climb_meters: 10, total_descent_meters: 0,
      meters_over_5pct: 100, meters_over_8pct: 100, grade_confidence: 'high', grade_quality: 'measured',
      dem_source: 'fixture-dem', grade_term: -1,
    });
    return route.fulfill({json: streets});
  });
  await context.route('**/v3/api/streetGrade*', (route) => route.fulfill({json: {
    street_edge_id: 1, profile: {spacing_meters: 50, elevations_meters: [100, 105, 110]},
  }}));
}

/**
 * A city whose neighborhoods can be colored by grade (#6151): 1 'Fixture' is graded in full (70 of its 300 m steep) and
 * explored, 2 'Second' is explored with nothing graded, and 3 'Third' is graded in full (60 of 100 m) but barely
 * explored. Overrides the feeds `stubFeeds` set.
 * @param {import('@playwright/test').BrowserContext} context - The test's context, whose routes are added to.
 * @param {{regionFields?: boolean, coarse?: boolean}} [options] - `regionFields` false for a config from before the two
 *   neighborhood fields; `coarse` for a city whose streets carry an end-to-end grade and nothing else.
 * @returns {Promise<void>}
 */
async function stubRegionGrades(context, {regionFields = true, coarse = false} = {}) {
  await context.route('**/v3/api/accessScoreConfig', async (route) => {
    const config = await (await route.fetch()).json();
    config.grade = {
      walking_surface_limit: 0.05, ramp_limit: 1 / 12, map_class_breaks: [1 / 48, 0.05, 1 / 12, 0.125],
      ...(regionFields ? {region_steep_share_class_breaks: [0.05, 0.15, 0.3, 0.5], region_min_grade_coverage: 0.5} : {}),
      sources: [{dem_source: 'fixture-dem', title: 'Fixture DEM', credit: 'Elevation: Fixture Survey',
        licence: 'Public domain', url: 'https://example.org/dem', street_count: 4,
        confidence: coarse ? 'low' : 'high'}],
      approximate: coarse,
    };
    return route.fulfill({json: config});
  });
  const graded = (over5, over8, max) => ({
    mean_grade: coarse ? null : 0.04, max_grade: coarse ? null : max, net_grade: 0.06,
    total_climb_meters: coarse ? null : 4, total_descent_meters: coarse ? null : 0,
    meters_over_5pct: coarse ? null : over5, meters_over_8pct: coarse ? null : over8,
    grade_confidence: coarse ? 'low' : 'high', grade_quality: 'measured', dem_source: 'fixture-dem',
  });
  await context.route('**/v3/api/accessScoreStreets*', (route) => {
    const streets = streetsFixture();
    const [first, second, third] = streets.features;
    Object.assign(first.properties, graded(50, 15, 0.12));
    Object.assign(second.properties, graded(20, 0, 0.07));
    Object.assign(third.properties, graded(0, 0, 0.01));
    const extra = (id, region, slope) => ({
      ...first, properties: {...streetsFixture().features[0].properties, street_edge_id: id, region_id: region, ...slope},
    });
    streets.features.push(extra(4, 2, {}), extra(5, 3, graded(60, 0, 0.08)));
    return route.fulfill({json: streets});
  });
  const names = {1: 'Fixture', 2: 'Second', 3: 'Third'};
  await context.route((url) => url.pathname === '/regions', (route) => route.fulfill({json: {
    type: 'FeatureCollection',
    features: [1, 2, 3].map((id) => {
      const west = -74.02 + (id - 1) * 0.02;
      const ring = [[west, 40.87], [west + 0.02, 40.87], [west + 0.02, 40.89], [west, 40.89], [west, 40.87]];
      return {type: 'Feature', geometry: {type: 'MultiPolygon', coordinates: [[ring]]},
        properties: {region_id: id, name: names[id]}};
    }),
  }}));
  await context.route((url) => url.pathname === '/regions/completionRates', (route) => route.fulfill({
    json: [[1, 1], [2, 1], [3, 0.1]].map(([id, rate]) => ({region_id: id, name: names[id], rate, total_distance_m: 300,
      completed_distance_m: 300 * rate, outdated_distance_m: 0})),
  }));
}

module.exports = {
  streetsFixture, clustersFixture, VALIDATIONS, stubFeeds, stubTwoRegions, stubGradient, stubRegionGrades, waitForTool,
};
