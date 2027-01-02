/**
 * The anonymous-accessible pages the browser suite covers, and how each one loads.
 *
 * One table, read by every spec that walks the site: the runtime-error smoke tests (pages.spec.js) and the
 * accessibility gate (a11y.spec.js). Adding a page here therefore opts it into **both** — which is the point. A new
 * page is held to the standards the existing ones meet unless someone writes down a reason it can't be, rather than
 * silently escaping them by not appearing on a list.
 *
 * Entry fields are `loadAndSettle`'s (fixtures.js): `mapbox` / `makeabilityLab` install network stubs before
 * navigating, `loadingOverlay` waits for the shared #page-loading overlay to hide, `untouched` leaves the mouse
 * still, and `waitFor` is an extra page-specific readiness wait.
 *
 * Registered-user pages are not here — they need a session, so they live in dashboard.spec.js with its storageState —
 * and neither are admin pages, which admin-pages.spec.js loads signed in as the admin.
 */
const PAGES = [
  // Deferred landing maps (#4486): wait until they're built so their init errors land inside the settle window.
  {path: '/', waitFor: (page) => page.waitForFunction(() => window.choropleth && window.deploymentMap)},
  {path: '/signIn'},
  {path: '/signUp'},
  {path: '/forgotPassword'},
  // The Continue page (#6145) makes an account and leaves at the first input, so it is checked untouched.
  {path: '/anonSignUp', untouched: true},
  {path: '/terms'},
  // The list comes from the newsletter's bucket (the page still loads, with a notice, when that can't be reached);
  // the issue it frames is a stand-in, so what the browser loads doesn't change with each issue.
  {path: '/newsletter', newsletterIssue: true},
  {path: '/serviceHoursInstructions'},
  // /about hydrates from the Makeability Lab API (stubbed for determinism) and lazy-builds its map.
  {path: '/about', makeabilityLab: true},
  {path: '/leaderboard'},
  {path: '/routes'},
  {path: '/stories'},
  // Region 18 (Tyron Park) is the one region in CI's seed (fixtures/ci-seed.sql). By its slug, since the id URL
  // redirects there and the gate checks the page landed where it asked.
  {path: '/report/neighborhood/tyron-park'},
  // The city's neighborhoods (#6041); its map runs on the city's own tile archive.
  {path: '/reports'},
  {path: '/labelingGuide'},
  {path: '/labelingGuide/curbRamps'},
  {path: '/labelingGuide/surfaceProblems'},
  {path: '/labelingGuide/obstacles'},
  {path: '/labelingGuide/noSidewalk'},
  {path: '/labelingGuide/occlusion'},
  // Every label card photo, 339 lazy thumbnails, with its full credit (#6148).
  {path: '/labelingGuide/photoCredits'},
  {path: '/api'},
  {path: '/v3/api-docs'},
  {path: '/v3/api-docs/dataset'},
  {path: '/v3/api-docs/labelTypes'},
  // Every api-docs page below that carries `mapbox` builds a live Mapbox preview map (in
  // frontend/js/api-docs/*Preview.js), so each needs the style/tile stub. The cities page's map is MapLibre.
  {path: '/v3/api-docs/cities'},
  {path: '/v3/api-docs/labelTags'},
  {path: '/v3/api-docs/labelCards'},
  {path: '/v3/api-docs/rawLabels', mapbox: true},
  {path: '/v3/api-docs/labelClusters', mapbox: true},
  {path: '/v3/api-docs/streets', mapbox: true},
  {path: '/v3/api-docs/streetTypes'},
  {path: '/v3/api-docs/sidewalkPresence', mapbox: true},
  {path: '/v3/api-docs/regions', mapbox: true},
  {path: '/v3/api-docs/places', mapbox: true},
  {path: '/v3/api-docs/accessScoreStreets', mapbox: true},
  {path: '/v3/api-docs/streetGrade', mapbox: true},
  {path: '/v3/api-docs/accessScoreIntersections', mapbox: true},
  {path: '/v3/api-docs/accessScoreRegions', mapbox: true},
  {path: '/v3/api-docs/validations'},
  {path: '/v3/api-docs/validation-result-types'},
  {path: '/v3/api-docs/labelEdits'},
  {path: '/v3/api-docs/user-stats'},
  {path: '/v3/api-docs/overall-stats'},
  {path: '/v3/api-docs/overall-stats-by-day'},
  {path: '/v3/api-docs/aggregate-stats'},
  {path: '/v3/api-docs/aggregate-stats-by-day'},
  {path: '/gallery', loadingOverlay: true},
  {path: '/gallery?rapidValidation=true', loadingOverlay: true},
  {path: '/labelMap', mapbox: true, loadingOverlay: true},
  {path: '/accessScore', mapbox: true, loadingOverlay: true},
  {path: '/routeBuilder', mapbox: true},
  {path: '/cities'},
  {path: '/mobileLanding'},
];

module.exports = {PAGES};
