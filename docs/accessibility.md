# Accessibility

Project Sidewalk is a tool about physical accessibility, so the website itself has to be accessible. This page
records the target we hold ourselves to, the automated gate that enforces the mechanical half of it, and the manual
checks that cover everything a tool can't see.

Related: [`docs/testing-and-ci.md`](testing-and-ci.md) (what CI runs and what blocks a merge),
[`test/e2e/README.md`](../test/e2e/README.md) (the browser suite the gate lives in),
[`docs/style-guide.md`](style-guide.md) (the design tokens most contrast questions are settled by).

## The target

**WCAG 2.1 Level AA.** New and reworked UI should also satisfy the additions in **WCAG 2.2 AA** (notably 2.4.11
*Focus Not Obscured*, 2.5.7 *Dragging Movements*, and 2.5.8 *Target Size (Minimum)*) — 2.2 is a superset of 2.1, so
meeting it is never a conflict. The automated gate is pinned to 2.1 AA because that is what axe-core's rule tags
cover; 2.2's additions are checked by hand.

Two things this target is *not*:

- It is not a claim about the **street-view tools**. Explore and Validate are built on a mouse-driven panorama
  canvas, and making the core labeling action reachable without a mouse is open design work
  ([#4227](https://github.com/ProjectSidewalk/SidewalkWebpage/issues/4227),
  [#4233](https://github.com/ProjectSidewalk/SidewalkWebpage/issues/4233)), not a bug fix. They are held to the same
  standard as a goal and are not in the gate yet — see [Tool UIs](#tool-uis-explore-and-validate).
- It is not satisfied by a green automated run. Automated rules catch on the order of a third of WCAG failures. The
  [manual checklist](#manual-audit-checklist) is the other part of the commitment.

## The automated gate

`test/e2e/a11y.spec.js` runs [axe-core](https://github.com/dequelabs/axe-core) (via `@axe-core/playwright`) against
each page in `test/e2e/pages.js`, tagged `wcag2a` + `wcag2aa` + `wcag21aa`, and fails on any violation the page's
allowlist does not already track. It rides inside the existing Playwright browser suite, so it loads each page
through the same `loadAndSettle()` protocol the runtime-error gate uses — what axe measures is the same settled DOM.

```bash
make test-e2e args="--project=a11y"         # just the accessibility gate
make test-e2e                               # the whole browser suite, gate included
```

A failure prints one line per offending element — rule id, impact, selector, and the Deque help URL:

```
color-contrast [serious] .some-banner-link — Elements must meet minimum color contrast ratio
  thresholds (https://dequeuniversity.com/rules/axe/4.13/color-contrast)
```

axe's `best-practice` tag is **not** enabled as a whole, because a gate that fails for things outside WCAG gets ignored.
The exception is its page-structure rules (#6167), listed in `AXE_OPTIONS` in `a11y-allowlist.js`: screen-reader users
navigate by that structure, search engines read it, and UW's DubBot site scanner reports on it. Every page needs:

- **One `<main>`, with all content inside a landmark.** Each page adds its own, since the shared layout has none: the
  navbar is rendered inside each page's content. The navbar's skip link leads there, or to a screen covering it that is
  marked `data-skip-target`.
- **One `<h1>`, no empty headings, and no skipped levels.** A page with no room for a title, such as a full-window
  map, gets an `.sr-only` `<h1>`.
- **A different name for each landmark of the same kind.** The map libraries name every map "Map", so give each its
  own name (`titleKey` in `createPSMap`, `Map.Title` elsewhere).

### Which pages are in the gate

**All of them, by default.** The gate reads `test/e2e/pages.js` — the one page table the browser suite shares — so
coverage is **opt-out**: add a page there and it is held to WCAG 2.1 AA from that moment, alongside the
runtime-error check. Nobody has to remember to opt a new page in, and a page cannot quietly escape the standard by
not appearing on a second list.

Getting out takes one of two deliberate acts, and the two mean different things:

- **`EXEMPT_PAGES`** (in `a11y-allowlist.js`) drops the whole page. That is a claim that we are not holding the page
  to AA yet — a big claim, so it wants a reason and a plan. It should stay empty.
- **The allowlist** forgives specific known violations on a page that is otherwise gated. Almost always the right
  tool. See below.

Registered-user and admin pages are the current gap: they need a session, so they are not in `pages.js` at all.

### Forced render states

A page walk measures whatever state the database puts a page in, which for a seeded schema is always the healthy
render. `test/e2e/a11y-api-docs-states.spec.js` covers the other one: it intercepts an api-docs preview's endpoint,
serves a truncated body or an empty result, and scans the message the preview shows instead of its chart. That
markup — small low-contrast text on a tinted ground — is where the contrast risk actually sits, and it is what a
reader meets during an API outage or on a deployment with nothing recorded yet.

One state per distinct DOM shape, not one per page: twelve previews share the same `.message-error` markup, so the
table in that file lists a page once, when it is the first to render a shape. Each case asserts the state is on
screen before axe runs — a preview that quietly recovered would otherwise be scanned as a healthy page and pass for
the wrong reason.

Allowlist keys for these carry a ` [state]` suffix (`/v3/api-docs/rawLabels [feed error]`), so an entry written for
a page's healthy render cannot silently cover its error render. `EXEMPT_PAGES` keys never take the suffix:
exemption is looked up by bare path, and it drops every state of the page — a page nobody is holding to AA yet
cannot be held to it the moment its feed fails.

`label-card-paging.spec.js` also scans a state from outside the gate: Gallery with a card open (`/gallery [expanded
card]`), the whole page, so the faded cards behind the open one are checked too. Its key is listed in
`OTHER_FORCED_STATES` in `a11y-allowlist.js`, so the stale-key check accepts it.

### Announcing what was injected

axe has no rule for a message nobody hears. A preview that swaps its chart for "Failed to load…" long after page
load changes nothing a screen reader announces unless the injected node says what it is, so every one of these
carries a live-region role:

- **`role="alert"`** when something failed — a feed error, a malformed response. Assertive: it interrupts.
- **`role="status"`** when nothing failed — no labels in this region, no data in this period, no contributors yet.
  Polite, because an empty result is an ordinary answer, not a fault.

The split is asserted directly in `a11y-api-docs-states.spec.js`, since no axe rule will catch its loss. Ordinary
descriptive text rendered as part of a normal result (`.preview-note` summarizing a chart) takes neither role — it
is there on load, and a live region would announce it for no reason.

This covers every message the api-docs previews emit, including the one rendered from a Twirl view
(`apiDocs/cities.scala.html`) rather than a `*Preview.js` module.

### Third-party embeds

No gated page embeds a third-party frame today. If one does, note that axe descends into same-page frames, so an
embedded player's own chrome reports as our violations in markup we cannot touch. **Exclude** such frames from the
`AxeBuilder` run (by element selector — axe's frame-path exclude syntax does not reach frames that
`@axe-core/playwright` injects into itself) rather than allowlisting them: an allowlist entry claims a work item,
and there is no work to do.

Excluding the frame takes our own `<iframe>` tag out of scope with it, so the accessible name on it — the thing a
screen reader announces in place of the embedded content — needs its own test in `a11y.spec.js` (a `title` or
`aria-label` on every excluded frame).

A third-party widget rendered into **our** DOM is a different case: it *is* fixable — report it upstream, shim it,
or replace the widget — so an allowlist entry only holds the place until one of those lands. The Mapbox search box
is the worked example ([#5087](https://github.com/ProjectSidewalk/SidewalkWebpage/issues/5087)): Search JS writes
`aria-expanded` on its `role="combobox"` input only from its own show/hide-results handlers, so a box nobody had
typed into yet was missing it. Both mount sites now seed the attribute and let the component take it from there.
Note the selector they use — `input[role="combobox"]`, scoped to the element we mounted — because the component
hashes its class names and results-list id per mount (`.mbx0420900a--Input` one load, `.mbx00a6ef43--Input` the
next).

### Where it runs in CI

In the `e2e-smoke` job, as its own **blocking** step (`--project=a11y`), ahead of the runtime-error smoke suite —
also blocking since #5115. The gate is a Playwright project rather than a `--grep` so the two halves are partitioned
by which file a spec lives in, not by how its title is worded.

Gating is safe this early precisely because a page is only in the table once its violations are fixed or tracked, so
a failure is a regression against a standard we already meet. Adding a page is what takes judgment; keeping the ones
already there green is not.

One caveat on what that gate sees: CI's seed (`test/e2e/fixtures/ci-seed.sql`) puts a handful of gallery cards
and leaderboard rows on the page, not the thousands a dev DB holds. Violations that only appear at volume — a
wrapped long username, a grid that only overflows past N cards — are checked when the suite runs against a seeded
DB, not by CI, so it is still worth running both.

`E2E smoke (Playwright)` is a required status check, so a failing gate blocks the merge — see
[`docs/testing-and-ci.md`](testing-and-ci.md). The open data portal pages
([#5058](https://github.com/ProjectSidewalk/SidewalkWebpage/issues/5058)) join the table when they land.

### The allowlist

`test/e2e/a11y-allowlist.js` maps each page path — optionally with a ` [state]` suffix, see *Forced render
states* above — to the violations it is currently allowed to have. **It is a work
queue, not an exemption list.** Every entry needs:

- `rule` — the axe rule id (`color-contrast`, `link-name`, `region`, …).
- `selector` — optional, but use it. It must match whole names in the node's target, so `.au-body` covers
  `#main > .au-body` but not `.au-body-title`. Without one, every instance on the *whole page* is silenced.
- `issue` — **required**, and it must point at a real tracked issue. An entry with no issue behind it is a bug in
  the file.
- `note` — what the violation actually is, so a reader can tell a known-and-scheduled failure from one nobody has
  looked at.

```js
{rule: 'color-contrast', selector: '.some-banner-link', issue: '#1234',
  note: 'link blue on the amber band is 3.98:1; the token is tuned for white and fails on any tint'},
```

Matching is **per element**, not per rule: if a rule fires on three elements and the allowlist names one, the other
two still fail. Entries that no longer match anything are reported as a `stale-a11y-allowlist` annotation rather than
a failure (a violation can stop firing because it was fixed *or* because the page rendered differently that run) —
when you fix an issue, delete its entry.

**Adding an entry is a last resort.** Fix the violation if you can; most are a token swap or a missing
`aria-label`. File an issue and allowlist it only when the fix is a real design decision.

## Manual audit checklist

Run this against any page you substantially change, and against the whole set periodically.

**Keyboard only** (unplug the mouse):

- Every interactive control is reachable with <kbd>Tab</kbd> and operable with <kbd>Enter</kbd>/<kbd>Space</kbd>.
- The focus indicator is always visible and never clipped or covered by sticky chrome (WCAG 2.4.11).
- Tab order follows the visual order; nothing traps focus except a modal, which must trap it *and* release it on
  <kbd>Esc</kbd>.
- A skip-to-content link is the first stop
  ([#4236](https://github.com/ProjectSidewalk/SidewalkWebpage/issues/4236)).

**Screen reader** — test on at least one of each engine, since they diverge:

- Windows: **NVDA** + Firefox or Chrome.
- macOS: **VoiceOver** + Safari.
- Walk the page by heading (`H`) and by landmark (`D`/rotor): the heading levels descend without gaps, and the
  page has `main`, `nav`, and `footer` landmarks.
- Every control announces a short name, a role, and its state. An "i" button's name is "More information" or the
  like, never its explanation (the "i" button rule in `docs/style-guide.md`). Dynamic updates (a validation result,
  a toast, a loaded section) are announced via a live region.
- Images carry meaningful `alt` text, and decorative ones carry `alt=""` or `aria-hidden="true"`.

**Zoom and reflow:**

- 200% browser zoom, and 400% at a 1280px viewport (WCAG 1.4.10): no content or function is lost, and nothing needs
  horizontal scrolling except a sanctioned wide-content scroller (a table, a code block).
- 390px-wide phone viewport: no horizontal overflow. This half is automated —
  `test/e2e/phone-viewport.spec.js` ([#4883](https://github.com/ProjectSidewalk/SidewalkWebpage/issues/4883)), and
  for `/label/:id`, `test/e2e/label-page.spec.js` ([#6095](https://github.com/ProjectSidewalk/SidewalkWebpage/issues/6095)).

**Motion and color:**

- With `prefers-reduced-motion: reduce` set, non-essential animation stops.
- No information is carried by color alone — a severity, a status, or a label type needs a shape, an icon, or text
  too.
- Text contrast: 4.5:1 for body text, 3:1 for large text and for UI component boundaries. Style from the
  `main.css` design tokens and this mostly settles itself. The trap is that a link color has a second floor: 3:1
  against the copy around it (1.4.1), since the hue is the only thing marking it. `--color-link-200` clears 4.5:1
  on every surface we put it on, but reaches only 2.4:1 against `--color-neutral-900` and 2.2:1 against
  `--color-asphalt-500`, so links inside copy in those colors need an underline.

**Forms:**

- Every input has a visible, programmatically associated `<label>` (not just a placeholder).
- Errors are announced, name the field, and say how to fix it.

## Tool UIs (Explore and Validate)

The content pages and the tool pages are held to the same standard but handled differently.

Explore and Validate center on a street-view panorama the user labels by clicking, and much of their chrome is
non-semantic `div`s from the pre-2024 codebase. Bringing them to AA is a sequence of design questions — what a
keyboard path to "place a label at this point in the image" even looks like — tracked as
[#4227](https://github.com/ProjectSidewalk/SidewalkWebpage/issues/4227),
[#4233](https://github.com/ProjectSidewalk/SidewalkWebpage/issues/4233), and
[#4234](https://github.com/ProjectSidewalk/SidewalkWebpage/issues/4234).

Validate announces each label once its imagery is up and nothing covers it, through one hidden live region
(`#svv-announcer`, `ValidateAnnouncer.js`): the question, the label's place in the mission, then what the label card
shows. A mission's first label is introduced with the mission's title. The mission-complete screen and the dead ends are
announced there too, as they don't take focus; once they do (#4234), drop those two announcements or they are heard
twice. An edit on Expert Validate isn't announced, as the control that made it says so; the region is emptied instead, so
it never contradicts the card. The slow-load status and the toasts are polite live regions of their own, so one can be
read beside a label.

So they are **not in the automated gate yet**: a page whose allowlist would be longer than its violation list
teaches nobody anything, and a gate that is red by design gets muted. They join once the backlog above has closed
enough that an allowlist is a work queue rather than a snapshot. In the meantime they are covered by the manual
checklist and by the IRB-approved usability studies, which is where screen-reader users evaluate the real task
rather than the markup.

When you touch tool UI in the meantime, the going-forward rule is the ordinary one: new controls are real semantic
elements (`<button>`, `<a>`, `<input>`) with names and keyboard handlers, never a `div` with a click listener.

**Label cards** (#6125) are the one hover card in the tools that holds links, so psTooltip has an opt-in
*interactive* mode for them (`data-ps-tooltip-interactive`), built to WCAG 1.4.13 (content on hover or focus):

- *Hoverable:* the card takes the pointer and stays up while the pointer crosses to it; it closes 200 ms after the
  pointer has left both card and trigger, and passing over another trigger on the way doesn't swap it.
- *Dismissible:* Escape closes the card and only the card. psTooltip takes the key in the capture phase and swallows
  its keyup too, so Explore's context menu (which closes on Escape at keyup) stays open; the next Escape is the page's.
- *Keyboard and screen readers:* focus on the trigger opens the card at once. The trigger's `aria-describedby`
  names only the card's headline, rule and a hint, not its photo credit, so a screen reader hears what the tag means without
  the whole card. The hint (visible only on a card focus opened, until focus moves in) says Alt+Up (Option+Up on a Mac) moves
  focus into the card; there it is a
  dialog named by its title, Tab cycles its links (and a compact card's "More" disclosure) and then
  returns to the trigger, and
  Escape returns focus to the trigger. Explore's shortcuts never act with Alt held. Whether a screen reader
  passes Alt+Up through to the page needs checking with VoiceOver and NVDA, which no automated test can do.
- *Compact cards* (#6148) keep the rule in a closed `<details>`, and the trigger's description still names it: an
  `aria-describedby` reference reads hidden text. Whether VoiceOver and NVDA both read it from a closed disclosure
  needs checking by hand.
- *Photo credit:* one line in the 10 px type, asphalt-200 on the card's asphalt-500 (5.2:1, so AA at any size), and
  its one link, Credits, keeps its underline, since its color matches the text around it (WCAG 1.4.1).
- *Touch:* a long-press (500 ms) opens the card pinned, so its links can be tapped. A tap on a card's trigger still
  does what the trigger does and opens no card: neither the tap's compatibility mouseover nor the focus it gives the
  trigger counts. A tap anywhere else closes an open card, and plain tooltips open on a tap as they always have. The
  browser's long-press callout is turned off on card triggers.
- *Out of the way:* a card closes with whatever it belongs to. Closing Explore's context menu closes its tag's card,
  and using a ribbon button (a click or its key) closes that button's card, which would otherwise sit over the pano
  just as the labeler goes to place the label (provisional, #6148).
- *Known gap:* the ribbon's label-type buttons and Other-menu entries can't take focus (they never could), so their
  whole card, not just its links, is out of keyboard and screen-reader reach, as the key tooltip it replaces was. It
  opens only by pointer or long-press. Making the ribbon keyboard-operable is
  [#4233](https://github.com/ProjectSidewalk/SidewalkWebpage/issues/4233).
- Links say they open a new tab, to screen readers; images carry alt text.

Immersive mode (Explore #5085, Validate #5560) moves controls on screen but not in the DOM, so the tab order and
the shortcuts are the boxed page's; the toggle button carries the state in its name ("Enter" / "Exit immersive
mode") and a one-time toast names the <kbd>F</kbd> key that leaves it. Everything floating over imagery sits on the
asphalt scrim or a white pill, never as bare text.

## Reporting a problem

Open an issue with the **`Website Accessibility`** label. Include the page, the assistive technology and browser (with
versions), what you expected, and what happened. If axe found it, paste its line — the rule id and selector are
usually enough to reproduce.
