/**
 * Phase-1 smoke tests (issue #4504): load each core anonymous-accessible page and fail on any uncaught
 * page error or non-allowlisted console error. Catches load-time breakage (stale bundles, missing globals,
 * broken init) that compile and lint can't see.
 *
 * No sign-in: these pages render sessionless (#4643), so anything one fetches at init has to tolerate a visitor
 * with no account. A page behind a SecuredAction doesn't belong here: it sends such a visitor to the Continue
 * page, which waits for a person (#6145), so its spec starts with `test.use({account: 'anonymous'})`.
 * Registered-user pages live in dashboard.spec.js; /explore and /validate (which need working street-view
 * imagery) are phase 2 — see explore-validate.spec.js.
 *
 * The page table is shared with the accessibility gate — see pages.js.
 */
const {test, expect, loadAndSettle} = require('./fixtures');
const {PAGES} = require('./pages');

for (const p of PAGES) {
  test(`${p.path} loads without console errors`, async ({page, context, consoleErrors}) => {
    await loadAndSettle(page, context, p);
    expect(consoleErrors).toEqual([]);
  });
}
