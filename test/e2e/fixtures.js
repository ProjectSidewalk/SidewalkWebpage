/**
 * Shared fixtures and helpers for the browser smoke suite (issue #4504).
 *
 * The suite's primary assertion is "no uncaught errors": every spec collects `pageerror` events and
 * non-allowlisted `console.error` output via the `consoleErrors` fixture and asserts the list is empty
 * after the page settles.
 */
const base = require('@playwright/test');
const fs = require('fs');
const path = require('path');

// Where auth.setup.js saves the registered user's session for the specs that need one (dashboard.spec.js).
const STORAGE_STATE = 'test-results/.auth/registered.json';
// The admin's random name and password, which fixtures/ensure-admin.sh writes and git ignores.
const ADMIN_ACCOUNT_FILE = path.join(__dirname, '.admin-account.json');

// The phone profile the viewport specs measure at. defaultBrowserType is dropped because the suite's chromium
// project already fixes the browser; shared so the page walk and the checks that pin its rules can't drift apart.
const PHONE_DEVICE = {...base.devices['iPhone 13'], viewport: {width: 390, height: 844}};
delete PHONE_DEVICE.defaultBrowserType;

// Known-benign console errors ONLY. Keep this tight: every entry needs a comment explaining the cause, and
// entries are added only for observed, understood noise — never to get a red run green. `pageerror` (an
// uncaught exception) is NEVER allowlisted.
const CONSOLE_ERROR_ALLOWLIST = [
  // Mapbox telemetry; stubbed to 204 by stubMapbox but belt-and-braces for pages that skip the stub.
  /events\.mapbox\.com/,
  // The app ships CSP in REPORT-ONLY mode (conf/application.conf, reportOnly = true): the browser logs each
  // would-be violation as a console error but takes no action, so pages embedding external content (map SDKs,
  // Street View imagery) emit these on every load. Enforcement policy is a backend-config concern, not the
  // page-runtime breakage this suite exists to catch.
  /report-only Content Security Policy/,
  // The newsletter archive shows an issue in a frame that may run no script (#6083). This suite injects its own
  // init scripts into every frame, and the browser reports each one it refused there, which is the frame working.
  /Blocked script execution in '[^']*\/newsletter\/[^']*\/content' because the document's frame is sandboxed/,
];

// Minimal Mapbox style the app's runtime accepts: MapboxLanguage throws unless the style has a vector source
// based on mapbox-streets-v8, and addLayer rejects `text-field` layers (RouteBuilder's labels) unless the
// style declares `glyphs` — so both are stubbed, pointing at api.mapbox.com where the catch-all answers 204
// (a valid empty tile/glyph response). The map's `load` event fires, createPSMap's promise resolves, and
// runtime addSource/addLayer calls work.
const STUB_STYLE = {
  version: 8,
  name: 'ci-stub',
  sources: {composite: {type: 'vector', url: 'mapbox://mapbox.mapbox-streets-v8'}},
  glyphs: 'https://api.mapbox.com/fonts/v1/ci-stub/{fontstack}/{range}.pbf',
  layers: [],
};

// TileJSON metadata for the stub source above (mapbox-gl fetches it eagerly even with no layers using the
// source). The tiles template stays on api.mapbox.com so the catch-all intercepts any stray tile request
// with a 204, which mapbox-gl treats as a valid empty tile.
const STUB_TILEJSON = {
  tilejson: '2.2.0',
  name: 'ci-stub',
  tiles: ['https://api.mapbox.com/v4/ci-stub/{z}/{x}/{y}.vector.pbf'],
  vector_layers: [],
};

// Hand-encoded glyph PBF: one fontstack (name "stub", range "0-255") with zero glyphs. Glyph requests need a
// structurally valid protobuf — an empty 204 body parses to a fontstack missing its glyphs array, and
// mapbox-gl's glyph loader throws ("glyphs is not iterable") on every text layer render.
const STUB_GLYPH_PBF = Buffer.from([
  0x0a, 0x0d, // field 1 (fontstack), length 13
  0x0a, 0x04, 0x73, 0x74, 0x75, 0x62, // name = "stub"
  0x12, 0x05, 0x30, 0x2d, 0x32, 0x35, 0x35, // range = "0-255"
]);

/**
 * Stubs all Mapbox network traffic for a browser context. Use on pages that build a Mapbox map at init, or carry
 * Mapbox's search box: with CI's dummy MAPBOX_API_KEY the style request would 401, the map's `load` event would
 * never fire, and the page would wait on it forever. Intercepting even when a real key is configured (local dev)
 * keeps the suite deterministic in both environments.
 *
 * @param {import('@playwright/test').BrowserContext} context - The context whose requests to intercept.
 */
async function stubMapbox(context) {
  // Catch-all is registered first: Playwright matches the MOST RECENTLY registered route, so the more
  // specific TileJSON/style routes below win for their requests.
  await context.route(/https:\/\/(api|events)\.mapbox\.com\/.*/, (route) => route.fulfill({status: 204, body: ''}));
  await context.route(/https:\/\/api\.mapbox\.com\/v4\/.*\.json.*/, (route) => route.fulfill({json: STUB_TILEJSON}));
  await context.route(/https:\/\/api\.mapbox\.com\/fonts\/v1\/.*/, (route) =>
    route.fulfill({body: STUB_GLYPH_PBF, contentType: 'application/x-protobuf'}));
  await context.route(/https:\/\/api\.mapbox\.com\/styles\/v1\/.*/, (route) => route.fulfill({json: STUB_STYLE}));
}

// The fake Google Maps JS API (test/e2e/fixtures/google-maps-stub.js), read once per worker.
const GOOGLE_MAPS_STUB = fs.readFileSync(path.join(__dirname, 'fixtures', 'google-maps-stub.js'), 'utf8');

// 1x1 transparent PNG, so an <img> pointed at it fires `load` rather than `error`. Decoded once per worker.
const TRANSPARENT_PIXEL = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==',
  'base64');

// Every host the Maps JS API, Street View, or the Street View Static API fans out to. Nothing here may be reached
// from a test: Google bills per `StreetViewPanorama` / `Map` instantiation and per static image, and a request to
// any of these means a real one was built. Deliberately a fixed list — fonts.googleapis.com (free, and the app's
// web fonts) and the YouTube-side *-pa.googleapis.com endpoints the /help embeds call are not Maps.
const GOOGLE_MAPS_HOSTS = new RegExp(`^https://(${[
  'maps\\.googleapis\\.com', // The API bootstrap, its module chunks, the billing beacons, map tiles, metadata RPCs.
  'maps\\.gstatic\\.com', // Static assets the API loads (icons, the pegman sprite).
  'mapsresources-pa\\.googleapis\\.com', // Marker and style resources.
  'streetviewpixels-pa\\.googleapis\\.com', // Street View tiles.
  'geo\\d*\\.ggpht\\.com', // Street View thumbnails.
  'cbks?\\d*\\.google\\.com', // Legacy Street View tile hosts.
].join('|')})/`);

/**
 * Replaces the Google Maps JavaScript API with the local stub for a browser context, answers Street View static
 * images with a transparent pixel, and refuses every other request to Google's map hosts (issue #5129).
 *
 * The app's inline loader (main.scala.html) requests `https://maps.googleapis.com/maps/api/js?...` on the first
 * `google.maps.importLibrary()`; the stub answers it and releases the loader. Static images get the pixel because
 * their URL is signed with GOOGLE_MAPS_SECRET — a dummy in CI, absent from most dev setups — so a real request is
 * refused and Chromium logs a console error the suite reads as breakage. Anything else bound for a Google map host
 * is aborted and recorded in `leaks`. The `googleMapsLeaks` auto-fixture is the one install site and owns the
 * assertion; a hand-built context must do both itself, which is why `leaks` is not optional.
 *
 * @param {import('@playwright/test').BrowserContext} context - The context whose requests to intercept.
 * @param {string[]} leaks - Receives the URL of every refused request, for the caller's leak assertion.
 */
async function stubGoogleMaps(context, leaks) {
  // Broadest first: Playwright tries the most recently registered route first, so the specific ones below win.
  await context.route(GOOGLE_MAPS_HOSTS, (route) => {
    leaks.push(route.request().url());
    return route.abort('blockedbyclient');
  });
  await context.route(/https:\/\/maps\.googleapis\.com\/maps\/api\/streetview(\/|\?).*/, (route) =>
    route.fulfill({body: TRANSPARENT_PIXEL, contentType: 'image/png'}));
  await context.route(/^https:\/\/maps\.googleapis\.com\/maps\/api\/js(\?|$)/, (route) =>
    route.fulfill({status: 200, contentType: 'text/javascript', body: GOOGLE_MAPS_STUB}));
}

/**
 * Makes the Google Maps stub resolve every pano id on this context's pages, instead of only ids it has seen (its
 * default, Google's contract, which sends an expired pano down the Pannellum + backup path). Production's shape
 * when Google still serves a panorama our metadata check has retired — which a page that trusts the flag must
 * not take up (Validate, #5561), and one that asks the provider first renders through the primary viewer. Must
 * run before navigation: it is an init script the stub reads at install.
 *
 * @param {import('@playwright/test').BrowserContext} context - The context whose pages should see every pano resolve.
 */
async function serveAnyPano(context) {
  await context.addInitScript(() => {
    window.googleMapsStubOptions = {...window.googleMapsStubOptions, serveAnyPano: true};
  });
}

/**
 * Makes a person's first input, which a label opened from its link waits for before building its pano (#6161). A
 * spec that clicks its way to a label has already made one.
 * @param {import('@playwright/test').Page} page - The loaded page.
 */
async function actAsPerson(page) {
  await page.mouse.move(1, 1);
}

// The cookie `personInput.js` leaves at a person's first input, which the server reads too (#6145).
const PERSON_ACTED_COOKIE = 'sidewalk_person_acted';

/**
 * Forgets that anyone has acted in this context. With the cookie, the next page opens as it does for someone
 * already using the site, so a spec about a first visit that had to load a page beforehand clears it.
 * @param {import('@playwright/test').BrowserContext} context - The test's context.
 */
async function forgetPersonActed(context) {
  await context.clearCookies({name: PERSON_ACTED_COOKIE});
}

/**
 * Gives this context's pages a street whose imagery the spec lays out itself, links and gaps included (the stub's
 * header has the contract). Must run before navigation: it is an init script the stub reads at install.
 *
 * @param {import('@playwright/test').BrowserContext} context - The context whose pages should see the street.
 * @param {{panos: Array<{pano: string, lat: number, lng: number, links: Array<{pano: string, heading: number}>}>,
 *   emptyAreas?: Array<{lat: number, lng: number, radius: number}>}} imagery - The panos, and the ground with none.
 */
async function scriptStreetImagery(context, imagery) {
  await context.addInitScript((options) => {
    window.googleMapsStubOptions = {...window.googleMapsStubOptions, ...options};
  }, imagery);
}

/**
 * Reads the CSRF token off a form page, which also starts the session the form's POST has to carry.
 * @param {import('@playwright/test').APIRequestContext} request - A request client with a cookie jar.
 * @param {string} path - The form page, e.g. `/signIn`.
 * @returns {Promise<string>}
 */
async function csrfTokenFrom(request, path) {
  const token = (await (await request.get(path)).text()).match(/name="csrfToken" value="([^"]+)"/)?.[1];
  base.expect(token, `csrfToken hidden input not found in the ${path} HTML`).toBeTruthy();
  return token;
}

/**
 * Signs the context in as the admin fixtures/ensure-admin.sh makes. Per test, not a setup project, so a missing
 * admin fails only the admin specs.
 *
 * @param {import('@playwright/test').BrowserContext} context - The context to sign in.
 * @returns {Promise<string>} The admin's username.
 */
async function signInAsAdmin(context) {
  const missing = `no ${ADMIN_ACCOUNT_FILE}: run test/e2e/fixtures/ensure-admin.sh, which makes the admin`;
  base.expect(fs.existsSync(ADMIN_ACCOUNT_FILE), missing).toBe(true);
  const {username, password} = JSON.parse(fs.readFileSync(ADMIN_ACCOUNT_FILE, 'utf8'));
  const response = await context.request.post('/authenticate/credentials', {
    form: {csrfToken: await csrfTokenFrom(context.request, '/signIn'), email: username, password},
    maxRedirects: 0,
  });
  const refused = `signing in as ${username} was refused: run test/e2e/fixtures/ensure-admin.sh, which says why`;
  base.expect(response.status(), refused).toBe(303);
  base.expect(response.headers().location, refused).not.toContain('/signIn');
  return username;
}

/**
 * Stubs the Makeability Lab API that /about hydrates its team/publications/grants sections from. The empty
 * listing keeps every section on its server-rendered fallback, so the suite measures a deterministic DOM in
 * both environments — and an ML-site outage can't fail the run (Chromium logs its own console error for any
 * failed fetch, which no allowlist entry covers).
 *
 * @param {import('@playwright/test').BrowserContext} context - The context whose requests to intercept.
 */
async function stubMakeabilityLab(context) {
  await context.route('https://makeabilitylab.cs.washington.edu/**', (route) =>
    route.fulfill({json: {results: [], next: null}}));
}

/**
 * Stubs the region and street layers that createPSMap loads before a map's label feed.
 *
 * On a seeded schema those are ~7.4 MB (Seattle) that must download, parse, and reach the map before
 * createPSMap resolves — and only then can a label-feed assertion become true. That doesn't reliably fit the
 * 5s default expect timeout with four workers competing at the start of a run, and CI's empty database hides
 * it (#5081). Specs asserting feed behavior never read this data, so serving none of it costs them nothing.
 *
 * @param {import('@playwright/test').BrowserContext} context - The context whose requests to intercept.
 */
/**
 * Stands in for the issue the newsletter archive frames (#6083). The real one comes from the newsletter's bucket and
 * changes with every issue, so a fixed page keeps what the browser loads the same on every run.
 *
 * @param {import('@playwright/test').BrowserContext} context - The context whose requests to stub.
 * @returns {Promise<void>}
 */
async function stubNewsletterIssue(context) {
  await context.route((url) => /^\/newsletter\/[^/]+\/content$/.test(url.pathname), (route) => route.fulfill({
    contentType: 'text/html',
    body: '<!doctype html><html lang="en"><head><title>A stand-in issue</title></head><body><h1>A stand-in issue</h1>'
      + '<p><a href="https://projectsidewalk.org/">A link</a></p></body></html>',
  }));
}

async function stubMapBaseLayers(context) {
  const emptyGeoJson = {type: 'FeatureCollection', features: []};
  // Matched on the exact path: a `**/regions*` glob would also stub the public /v3/api/regions.
  await context.route((url) => url.pathname === '/regions', (route) => route.fulfill({json: emptyGeoJson}));
  await context.route((url) => url.pathname === '/regions/completionRates', (route) => route.fulfill({json: []}));
  await context.route('**/contribution/streets/all*', (route) => route.fulfill({json: emptyGeoJson}));
}

/**
 * Waits until the shared AppManager (frontend/js/common/AppManager.js, wired into every page by
 * app/views/common/main.scala.html) reports initialization complete.
 *
 * This is the WAIT, not the assertion: AppManager catches exceptions thrown by init tasks and ready
 * callbacks, console.error's them, and flips isReady to true anyway — so a broken page still "becomes
 * ready". The consoleErrors fixture is what actually catches the failure.
 *
 * @param {import('@playwright/test').Page} page - The page to wait on.
 */
async function waitForAppReady(page) {
  await page.waitForFunction(() => window.appManager && window.appManager.isReady === true);
}

/**
 * Navigates to a page-table entry and waits for it to settle — the one load protocol shared by
 * pages.spec.js, dashboard.spec.js, and phone-viewport.spec.js, so it can't drift between them.
 *
 * @param {import('@playwright/test').Page} page - The test's page.
 * @param {import('@playwright/test').BrowserContext} context - The page's context (route stubs are per-context).
 * @param {{path: string, mapbox?: boolean, makeabilityLab?: boolean, newsletterIssue?: boolean,
 *   loadingOverlay?: boolean, untouched?: boolean,
 *   waitFor?: function(import('@playwright/test').Page): Promise<void>}} p - The page-table entry: `mapbox` /
 *   `makeabilityLab` / `newsletterIssue` install the stubs above before navigating, `loadingOverlay` waits for the
 *   shared #page-loading overlay to hide, `untouched` leaves the mouse still for a page that moves on at the first
 *   input, and `waitFor` is an extra page-specific readiness wait.
 */
async function loadAndSettle(page, context, p) {
  if (p.mapbox) await stubMapbox(context);
  if (p.makeabilityLab) await stubMakeabilityLab(context);
  if (p.newsletterIssue) await stubNewsletterIssue(context);
  const response = await page.goto(p.path);
  base.expect(response.status(), `${p.path} responded ${response.status()}`).toBeLessThan(400);
  // Asserted before any waiting so a redirected load fails fast and legibly: a bounced session lands on
  // /signIn, and a page that gained a mobile-UA redirect lands on /mobileLanding — both with a clean console.
  base.expect(page.url(), `${p.path} landed on ${page.url()}`).toContain(p.path);
  await waitForAppReady(page);
  // The landing page defers its maps and validation grid behind util.onFirstInteractionOrIdle (#4486).
  // Headless Chromium generates no input events, so without a nudge deferred init would only start on the 5s
  // fallback — after the settle window below, silently costing coverage rather than failing.
  if (!p.untouched) await page.mouse.move(10, 10);
  if (p.waitFor) await p.waitFor(page);
  if (p.loadingOverlay) await page.locator('#page-loading').waitFor({state: 'hidden'});
  // Settle window: errors from late async work (post-ready fetches, image/map callbacks) land here.
  await page.waitForTimeout(1000);
}

/**
 * Skips a test the connected database has no data for, except on CI, whose seed always has it: there it fails, so a
 * regression that empties a page can't pass as a skip.
 * @param {boolean} present - Whether the data is there.
 * @param {string} what - The missing data, for the message.
 */
function requireData(present, what) {
  if (process.env.CI) base.expect(present, `CI's seed has no ${what}`).toBe(true);
  else base.test.skip(!present, `the connected database has no ${what}`);
}

/**
 * Loads Gallery and settles it, the cheap way to a label id on a database of any size.
 * @param {import('@playwright/test').Page} page - The test's page.
 * @param {import('@playwright/test').BrowserContext} context - The page's context.
 * @returns {Promise<string>} The first card's label id. Skips the test if there are no cards.
 */
async function firstGalleryLabelId(page, context) {
  await loadAndSettle(page, context, {path: '/gallery', loadingOverlay: true});
  const image = page.locator('.gallery-card .static-gallery-image').first();
  requireData(await image.count() > 0, 'Gallery cards');
  return (await image.getAttribute('id')).replace('label_id_', '');
}

// A crop serveLabelsAsLive() serves itself, so which labels have one on the connected database doesn't decide what runs.
const STAND_IN_CROP = '/cropImage/e2e-stand-in.png';

/**
 * Rewrites every label a card fetches as a live one, which the Maps stub then answers for, so whether its imagery is
 * still up doesn't decide what the card shows. Every pano CI's seed names is expired, and an expired label is shown
 * from our own copy, which Google doesn't bill.
 * @param {import('@playwright/test').BrowserContext} context - The browser context, before its page loads.
 * @param {Object} [opts] - Options.
 * @param {boolean} [opts.crop=true] - Whether the labels have a saved crop.
 */
async function serveLabelsAsLive(context, {crop = true} = {}) {
  await serveAnyPano(context);
  await context.route(`**${STAND_IN_CROP}`, (route) =>
    route.fulfill({body: TRANSPARENT_PIXEL, contentType: 'image/png'}));
  await context.route('**/label/id/*', async (route) => {
    const response = await route.fetch();
    const label = await response.json();
    await route.fulfill({response, json: {...label, expired: false, crop_url: crop ? STAND_IN_CROP : null}});
  });
}

/**
 * Finds a label and has it served as a live one.
 * @param {import('@playwright/test').Page} page - The test's page.
 * @param {import('@playwright/test').BrowserContext} context - The page's context.
 * @param {Object} [opts] - Options.
 * @param {boolean} [opts.crop=true] - Whether the label has a saved crop.
 * @returns {Promise<string>} The label's id. Skips the test if there are no labels.
 */
async function liveLabel(page, context, {crop = true} = {}) {
  base.test.slow();
  await stubMapbox(context);
  await serveLabelsAsLive(context, {crop});
  const labelId = await firstGalleryLabelId(page, context);
  // Loading Gallery moves the mouse, which is remembered (#6145). Left alone, the label would open as it does for
  // someone already using the site: with no wait.
  await forgetPersonActed(context);
  return labelId;
}

/**
 * Picks a labeler whose dashboard map shows at least two labels, the fewest such, so the walk stays short.
 *
 * The arrows step only among labels the map's filters show, and an admin's view opens with every filter open,
 * validated-incorrect labels included (#6191), so every label in the feed counts.
 * @param {import('@playwright/test').APIRequestContext} request - A request client signed in as an admin.
 * @returns {Promise<?{username: string, labelIds: number[]}>} The labeler and the label ids their map shows, in id
 *     order, or null if no one has two.
 */
async function labelerWithTwoLabels(request) {
  const stats = (await (await request.get('/adminapi/getUserStats')).json()).user_stats;
  const candidates = stats.filter((u) => u.labels >= 2).sort((a, b) => a.labels - b.labels);
  // The stat counts labels the map leaves out (no location, tutorial), so check candidates
  // against the feed itself, fewest first; the first that qualifies ends the search. Capped, generously, so data
  // where no one qualifies skips through requireData instead of running into the test timeout.
  for (const user of candidates.slice(0, 50)) {
    const response = await request.get(`/userapi/labels?userId=${user.user_id}`);
    if (!response.ok()) continue;
    const feed = await response.json();
    const labelIds = feed.features.map((f) => f.properties.label_id).sort((a, b) => a - b);
    if (labelIds.length >= 2) return {username: user.username, labelIds};
  }
  return null;
}

/**
 * @param {number[]} a - A [lng, lat] point.
 * @param {number[]} b - Another.
 * @returns {number} The distance between them in meters, flat-earth: close enough at a street's scale.
 */
function metersBetween([lng1, lat1], [lng2, lat2]) {
  const perDegree = 111320;
  return Math.hypot((lng1 - lng2) * perDegree * Math.cos((lat1 * Math.PI) / 180), (lat1 - lat2) * perDegree);
}

/**
 * Finds a street to drop a labeler onto in Explore. Open streets only: a drop-in anywhere else sends a new labeler to
 * the tutorial instead.
 * @param {import('@playwright/test').APIRequestContext} request - A request client.
 * @param {number} [minMeters] - How long the street's first segment must be.
 * @returns {Promise<number[][]>} The first segment's two [lng, lat] ends. Skips the test if no street qualifies.
 */
async function openStreetSegment(request, minMeters = 0) {
  const streets = await (await request.get('/v3/api/streets?status=open')).json();
  const segment = streets.features.map((f) => f.geometry.coordinates.slice(0, 2))
    .find(([a, b]) => metersBetween(a, b) >= minMeters);
  requireData(!!segment, `open street with a first segment of ${minMeters} m or more`);
  return segment;
}

/**
 * Finds a street to walk as a mission in Explore (`/explore?streetEdgeId=`), or skips the test if none qualifies.
 * @param {import('@playwright/test').APIRequestContext} request - A request client.
 * @param {number} minMeters - How long the whole street must be.
 * @param {number} [maxMeters] - How long it may be, for a spec that walks all of it.
 * @returns {Promise<{streetEdgeId: number, coords: number[][]}>} Its id and its [lng, lat] vertices.
 */
async function openStreet(request, minMeters, maxMeters = Infinity) {
  const streets = await (await request.get('/v3/api/streets?status=open')).json();
  const lengthOf = (coords) => coords.slice(1).reduce((sum, point, i) => sum + metersBetween(coords[i], point), 0);
  const street = streets.features.find((f) => {
    const meters = lengthOf(f.geometry.coordinates);
    return meters >= minMeters && meters <= maxMeters;
  });
  requireData(!!street, `open street between ${minMeters} m and ${maxMeters} m long`);
  return {streetEdgeId: street.properties.street_edge_id, coords: street.geometry.coordinates};
}

/**
 * Loads `/validate`, `/expertValidate` or `/mobile` and settles it. On CI it also fails without a mission (#4948): the
 * seed always makes one, so the mission-only checks would otherwise skip and stay green. A local database may have
 * none to give.
 * @param {import('@playwright/test').Page} page The test's page.
 * @param {string} path The page to load.
 * @returns {Promise<boolean>} True on the mission path, false on the no-mission modal.
 */
async function loadValidate(page, path) {
  const response = await page.goto(path);
  base.expect(response.status(), `${path} responded ${response.status()}`).toBeLessThan(400);
  // Checked before waiting, as in loadAndSettle: /mobile under a desktop UA lands on / and would otherwise time out.
  base.expect(page.url(), `${path} landed on ${page.url()}`).toContain(path);
  await waitForAppReady(page);
  const onMission = await waitForValidateTerminalState(page);
  await page.waitForTimeout(1000);
  if (process.env.CI) {
    base.expect(onMission, 'CI got no mission: the seed no longer makes one, or none of its labels\' imagery loaded '
      + '(#4810)').toBe(true);
  }
  return onMission;
}

/**
 * Waits out LabelContainer.VERDICT_GRACE_MS from the label appearing, inside which a verdict is a dropped double tap.
 * @param {import('@playwright/test').Page} page
 */
async function pastDoubleTapGuard(page) {
  await page.waitForFunction(() => {
    const labelContainer = window.svv.labelContainer;
    return Date.now() - labelContainer.getProperty('renderedTimestamp') > labelContainer.constructor.VERDICT_GRACE_MS;
  });
}

/**
 * Waits for Validate to move on from a label and finish loading the next one: the tool ignores input until then.
 * @param {import('@playwright/test').Page} page
 * @param {number} fromId The label just validated.
 */
async function nextLabel(page, fromId) {
  // A Pannellum load averages under 2 s but can run several times that on a slow runner.
  const timeout = 15_000;
  await base.expect.poll(() => currentLabelId(page), {message: 'the verdict did not move Validate to the next label',
    timeout}).not.toBe(fromId);
  await base.expect(page.locator('#svv-application-holder')).not.toHaveClass(/validate-disabled/, {timeout});
}

/**
 * @param {import('@playwright/test').Page} page
 * @returns {Promise<number>} The id of the label on screen.
 */
function currentLabelId(page) {
  return page.evaluate(() => window.svv.labelContainer.getCurrentLabel().getAuditProperty('labelId'));
}

/**
 * Through the page's session, so `user_validation` is this user's verdict.
 * @param {import('@playwright/test').Page} page
 * @param {number} id
 * @returns {Promise<Record<string, any>>} The GET /label/id/:id response.
 */
async function readLabel(page, id) {
  const response = await page.request.get(`/label/id/${id}`);
  base.expect(response.ok(), `GET /label/id/${id} responded ${response.status()}`).toBe(true);
  return response.json();
}

const NO_BACKUP_404 = /status of 404 .*\/backupImage\/[^/]+\/metadata\)$/;

/**
 * Drops the /backupImage 404s a dev database's expired panos log. CI's seed has a backup for every pano but its
 * Mapillary one, so there they still fail unless the spec says it can land on that pano.
 * @param {string[]} errors - The test's consoleErrors.
 * @param {{onCI?: boolean}} [options] - onCI: drop them on CI too.
 * @returns {string[]} The errors that count.
 */
function withoutMissingBackups(errors, {onCI = false} = {}) {
  return process.env.CI && !onCI ? errors : errors.filter((e) => !NO_BACKUP_404.test(e));
}

/**
 * Waits for Validate to settle into either of its two legitimate end states: a mission, or the "no new mission"
 * modal, which also covers a mission whose labels all lacked imagery (#4810). Callers let the console assertion
 * judge whichever ran.
 * @param {import('@playwright/test').Page} page The page under test.
 * @returns {Promise<boolean>} True if it settled on the mission path, false on the no-mission modal.
 */
async function waitForValidateTerminalState(page) {
  await page.waitForFunction(() => window.svv);
  // Both end states take the loading overlay down, so a stuck one is a failure on either path.
  await base.expect(page.locator('#page-loading')).toBeHidden();
  const noMission = await page.evaluate(() => window.svv.modalNoNewMission.isShowing());
  if (noMission) await base.expect(page.locator('#modal-mission-foreground')).toBeVisible();
  return !noMission;
}

/**
 * Measures horizontal overflow at the current viewport width (issue #4883): every element whose border box
 * extends past the right edge of the layout viewport, except content inside an `overflow-x: auto|scroll`
 * ancestor — a horizontal scroller is the sanctioned way to present wide content (tables, code) on a phone.
 *
 * Measuring layout (bounding boxes) rather than scrollbars is the point: `body {overflow-x: clip}` in
 * main.css means an overflowing page never shows a scrollbar, and a `position: fixed` element sized off the
 * overflowed initial containing block (the #4857 footer bug) never widens `scrollWidth` at all. The page-level
 * `scrollWidth` is still reported as a second, cheaper signal.
 *
 * Deliberately strict: content laid out wider than the viewport but clipped by an `overflow: hidden|clip`
 * ancestor is still reported — unreachable-but-laid-out-wide content is the #4883 bug class itself. UI
 * deliberately parked off-screen (an off-canvas drawer) should be display: none / visibility: hidden while
 * closed rather than exempted here. Known blind spot: `overflow-y: auto` computes `overflow-x: auto` on the
 * same box, so a vertical-only scroll pane (e.g. the auth pages' .au-body) exempts its descendants.
 *
 * `visibility: hidden` (and `collapse`) is exempt, so a page can take the parking advice above —
 * `.filter-sidebar--hidden` does, citing this file. It also keeps third-party probes out: the Google Maps SDK
 * measures font metrics with a hidden `<span style="position:absolute; font-size:300px">BESbswy</span>` on
 * `<body>`, ~1200px wide under an `overflow-x: hidden` div the scroller rule does not exempt, alive only until
 * the font resolves — so it lands in some runs and not others, and cost #5025 a full investigation to name.
 *
 * A hidden `position: fixed` box is reported anyway: that is the #4857 shape itself, and nothing else measures
 * it. Second known blind spot, therefore: a hidden `absolute` box is measured by nothing — it stretches no
 * ancestor to report in its place, and `body {overflow-x: clip}` keeps it out of `pageScrollWidth`.
 *
 * @param {import('@playwright/test').Page} page - The page to measure, already loaded and settled.
 * @returns {Promise<{viewportWidth: number, pageScrollWidth: number, offenders: string[], offenderCount: number}>}
 *   Offenders are CSS-selector-ish descriptions with their nearest ancestors
 *   (`div#gallery.sidebar right=612px width=270px in main.page < body`), capped at 10; offenderCount is the
 *   uncapped total.
 */
async function horizontalOverflowReport(page) {
  return page.evaluate(() => {
    const TOLERANCE_PX = 1; // Sub-pixel rounding at fractional device-pixel-ratios is not overflow.
    const ANCESTORS_SHOWN = 3; // Enough to place an element without turning the line into a full DOM path.
    const viewportWidth = document.documentElement.clientWidth;
    const describe = (node) => {
      const id = node.id ? `#${node.id}` : '';
      const cls = node.classList.length ? `.${[...node.classList].join('.')}` : '';
      return `${node.tagName.toLowerCase()}${id}${cls}`;
    };
    const offenders = [];
    for (const el of document.querySelectorAll('body *')) {
      const rect = el.getBoundingClientRect();
      if (rect.width === 0 || rect.height === 0 || rect.right <= viewportWidth + TOLERANCE_PX) continue;
      const style = getComputedStyle(el);
      // See the header: a parked or third-party-probe box, unless it is fixed — that one is the #4857 shape.
      if (['hidden', 'collapse'].includes(style.visibility) && style.position !== 'fixed') continue;
      let inScroller = false;
      // A fixed element's containing block is the viewport, so no ancestor scrolls or clips it (the #4857
      // footer bug shape); and the walk stops before body so a horizontally scrollable page can't exempt
      // everything on it.
      if (style.position !== 'fixed') {
        for (let a = el.parentElement; a && a !== document.body && !inScroller; a = a.parentElement) {
          inScroller = ['auto', 'scroll'].includes(getComputedStyle(a).overflowX);
        }
      }
      if (inScroller) continue;
      const ancestry = [];
      for (let a = el.parentElement; a && ancestry.length < ANCESTORS_SHOWN; a = a.parentElement) {
        ancestry.push(describe(a));
        if (a === document.body) break; // Everything is under html; naming it places nothing.
      }
      // An element with neither id nor class is unidentifiable from its tag alone, so those carry a text
      // sample too — that is the whole gap #5025 hit, where `span right=1284px` named no way to find it. Double
      // quotes become single so the sample can't close its own quoting mid-line.
      const bare = !el.id && !el.classList.length;
      const text = bare ? (el.textContent || '').trim().replace(/\s+/g, ' ').replace(/"/g, '\'').slice(0, 40) : '';
      offenders.push(`${describe(el)} right=${Math.round(rect.right)}px width=${Math.round(rect.width)}px` +
        `${ancestry.length ? ` in ${ancestry.join(' < ')}` : ''}${text ? ` text="${text}"` : ''}`);
    }
    return {
      viewportWidth,
      pageScrollWidth: document.scrollingElement.scrollWidth,
      offenders: offenders.slice(0, 10),
      offenderCount: offenders.length,
    };
  });
}

// The tutorial pano, as GsvViewer's custom-pano provider and evolution 360 serve it.
const TUTORIAL_PANO = {width: 4096, height: 2048, cameraHeading: 50.3866};

// The curb ramp the 'label-attribute-1' step in OnboardingStates.js asks for; its coordinates are 3.25x the pano's.
const CURB_RAMP_TARGET = {x: 1170 / 3.25, y: 3800 / 3.25};

/**
 * Takes a fresh user through the Explore tutorial's intro and places its curb ramp, leaving the label's context menu
 * open on the rating step. The tutorial gives every new user the same pano and POV, and runs on the Maps stub, so
 * nothing is billed (#5129); the stub draws no pano, but Explore takes clicks on its own layer and projects them
 * through the POV, which the stub keeps.
 * @param {import('@playwright/test').Page} page - A page in a context with no session yet.
 * @param {import('@playwright/test').BrowserContext} context - The page's context.
 * @param {object} [options]
 * @param {boolean} [options.readCardFirst] - Rest on the Curb Ramp button until its label card is up, then click it,
 *   as a labeler reading the card does (#6148).
 * @returns {Promise<{placed: Promise<import('@playwright/test').Response>, layer: {x: number, y: number,
 *   width: number, height: number}, target: {x: number, y: number}, pov: object}>} The save of the placed label
 *   (it is saved as soon as it is placed), and where it was placed.
 */
async function placeTutorialCurbRamp(page, context, {readCardFirst = false} = {}) {
  await stubMapbox(context);
  await page.goto('/explore');
  await waitForAppReady(page);
  await page.locator('#page-loading').waitFor({state: 'hidden'});

  const intro = page.locator('#tutorial-intro-next-btn');
  await intro.waitFor();
  for (let i = 0; i < 10 && await intro.isVisible(); i++) await intro.click();
  await base.expect(intro).toBeHidden();
  await page.locator('#onboarding-ok-button').click();
  if (readCardFirst) {
    await page.locator('#mode-switch-button-curb-ramp').hover();
    await base.expect(page.locator('#ps-tooltip.ps-tooltip--visible .ps-label-card')).toBeVisible();
  }
  await page.locator('#mode-switch-button-curb-ramp').click();
  if (readCardFirst) {
    // Closed by the click itself, with the pointer still on the button, not by the pointer moving off later.
    await base.expect(page.locator('#ps-tooltip.ps-tooltip--visible')).toBeHidden({timeout: 1000});
  }

  const placed = page.waitForResponse(async (r) => r.request().method() === 'POST' && r.ok()
    && new URL(r.url()).pathname === '/task' && (await r.json()).label_ids?.length > 0);
  const drawingLayer = page.locator('#label-drawing-layer');
  await base.expect(drawingLayer).toBeVisible();
  const layer = await drawingLayer.boundingBox();
  const pov = await page.evaluate(() => window.svl.panoManager.getPov());
  const target = povToCanvas(panoCoordToPov(CURB_RAMP_TARGET), pov, layer.width, layer.height);
  await page.mouse.click(layer.x + target.x, layer.y + target.y);
  // Only an accepted click reaches the rating step; a miss asks the user to delete the label.
  await base.expect(page.locator('#severity-menu'), 'the tutorial rejected the click as off target').toBeVisible();
  return {placed, layer, target, pov};
}

/**
 * Inverts util.pano.povToPanoCoord for the tutorial pano.
 * @param {{x: number, y: number}} coord - A point on the pano image.
 * @returns {{heading: number, pitch: number}} The POV that centers it.
 */
function panoCoordToPov(coord) {
  const {width, height, cameraHeading} = TUTORIAL_PANO;
  return {heading: (cameraHeading - 180 + 360 * coord.x / width + 720) % 360, pitch: 90 * (1 - 2 * coord.y / height)};
}

/**
 * Copy of util.pano.centeredPovToCanvasCoord at the zoomToFov field of view, which Explore's 3:2 canvas renders. A
 * copy because the bundle doesn't expose `util`, and its module can't load outside a browser.
 * @param {{heading: number, pitch: number}} centered - The POV that centers the point.
 * @param {{heading: number, pitch: number, zoom: number}} pov - The viewer's current POV.
 * @param {number} width - Canvas width in CSS px.
 * @param {number} height - Canvas height in CSS px.
 * @returns {{x: number, y: number}} Where the point sits on the canvas.
 */
function povToCanvas(centered, pov, width, height) {
  const rad = Math.PI / 180;
  const fov = (pov.zoom <= 2 ? 126.5 - pov.zoom * 36.75 : 195.93 / Math.pow(1.92, pov.zoom)) * rad;
  const f = (width / 2) / Math.tan(fov / 2);
  const [h, p, h0, p0] = [centered.heading * rad, centered.pitch * rad, pov.heading * rad, pov.pitch * rad];
  const [x, y, z] = [f * Math.cos(p) * Math.sin(h), f * Math.cos(p) * Math.cos(h), f * Math.sin(p)];
  const [x0, y0, z0] = [f * Math.cos(p0) * Math.sin(h0), f * Math.cos(p0) * Math.cos(h0), f * Math.sin(p0)];
  const t = (x0 * x0 + y0 * y0 + z0 * z0) / (x0 * x + y0 * y + z0 * z);
  const du = t * (x * Math.cos(h0) - y * Math.sin(h0));
  const dv = t * (-x * Math.sin(p0) * Math.sin(h0) - y * Math.sin(p0) * Math.cos(h0) + z * Math.cos(p0));
  return {x: width / 2 + du, y: height / 2 - dv};
}

const test = base.test.extend({
  /**
   * Whether the test starts with an account. A spec that opens a page that needs one (Explore, Validate) asks for
   * it with `test.use({account: 'anonymous'})`: such a page sends a visitor with none to the Continue page, which
   * makes one only once a person acts (#6145), and a spec's `goto` is not a person.
   */
  account: ['none', {option: true}],

  anonAccount: [async ({context, account}, use) => {
    if (account === 'anonymous') {
      // As a fetch, so the answer is a short JSON body and not a redirect to follow to the landing page.
      const response = await context.request.post('/anonSignUp', {headers: {'X-Requested-With': 'XMLHttpRequest'}});
      base.expect(response.ok(), `POST /anonSignUp responded ${response.status()}`).toBe(true);
    }
    await use();
  }, {auto: true}],

  /**
   * Installs the Google Maps stub on every context before any page opens, and fails the test afterwards if a
   * request still reached a Google map host — the structural form of "CI makes zero billable Google calls"
   * (#5129): a new page or spec that instantiates a real map or panorama cannot merge.
   *
   * Two checks, each covering the other's blind spot: no request reached a known host (negative), and whatever
   * `google.maps` a page ended up with is the stub's (positive) — so a loader moved to a host or scheme the list
   * doesn't name, or a vendored copy of the API, fails here rather than passing silently.
   */
  googleMapsLeaks: [async ({context}, use) => {
    const leaks = [];
    await stubGoogleMaps(context, leaks);
    await use(leaks);
    base.expect(leaks, 'requests reached a Google Maps host — every map and panorama must come from the stub')
      .toEqual([]);
    for (const page of context.pages()) {
      if (page.isClosed()) continue;
      // A page mid-navigation or torn down since the check above has nothing left to inspect.
      const version = await page.evaluate(() => window.google?.maps?.version).catch(() => undefined);
      // Undefined: the page never asked for Maps (most don't).
      if (version === undefined) continue;
      base.expect(version, `${page.url()} loaded a google.maps that is not the stub`).toBe('stub');
    }
  }, {auto: true}],

  /**
   * Collects uncaught exceptions and non-allowlisted console errors for the test's page. Specs assert
   * `expect(consoleErrors).toEqual([])` at the end; an empty diff prints the offending messages verbatim.
   */
  consoleErrors: async ({page}, use) => {
    const errors = [];
    page.on('pageerror', (err) => errors.push(`pageerror: ${err.message}`));
    page.on('console', (msg) => {
      if (msg.type() !== 'error') return;
      const entry = `console.error: ${msg.text()} (${msg.location().url})`;
      if (CONSOLE_ERROR_ALLOWLIST.some((re) => re.test(entry))) return;
      errors.push(entry);
    });
    await use(errors);
  },
});

module.exports = {
  test,
  expect: base.expect,
  stubMapbox,
  stubGoogleMaps,
  serveAnyPano,
  TRANSPARENT_PIXEL,
  actAsPerson,
  PERSON_ACTED_COOKIE,
  forgetPersonActed,
  scriptStreetImagery,
  csrfTokenFrom,
  signInAsAdmin,
  stubMakeabilityLab,
  stubMapBaseLayers,
  waitForAppReady,
  loadAndSettle,
  requireData,
  firstGalleryLabelId,
  serveLabelsAsLive,
  liveLabel,
  labelerWithTwoLabels,
  metersBetween,
  openStreetSegment,
  openStreet,
  loadValidate,
  pastDoubleTapGuard,
  nextLabel,
  currentLabelId,
  readLabel,
  withoutMissingBackups,
  horizontalOverflowReport,
  placeTutorialCurbRamp,
  PHONE_DEVICE,
  STORAGE_STATE,
};
