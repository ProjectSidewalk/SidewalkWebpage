# Code style guide

This is the detailed style reference for Project Sidewalk. [`CONTRIBUTING.md`](../CONTRIBUTING.md) lists the
day-to-day essentials and links here for the full conventions; [`docs/architecture.md`](architecture.md) holds the
architecture. This page explains the conventions a linter can't, and the *why* behind the ones it can.

**The linters are the source of truth for mechanically-checkable rules.** JavaScript/CSS/HTML rules live in
[`eslint.config.js`](../eslint.config.js), [`stylelint.config.mjs`](../stylelint.config.mjs), and
[`.htmlhintrc`](../.htmlhintrc); Scala formatting lives in [`.scalafmt.conf`](../.scalafmt.conf). When this guide and a
config disagree, the config wins — fix the config and this doc together. **The linters are all blocking CI gates** —
ESLint (JS + translation JSON), Stylelint (CSS), HTMLHint (HTML), cross-locale key parity, the `frontend/css/` layout
check, the `frontend/js/` asset-path check, the JSDoc type check (`make lint-js-types`), and `make scalafmt` for
Scala (source and build files). The trees are kept fully lint-clean ([#2487](https://github.com/ProjectSidewalk/SidewalkWebpage/issues/2487)),
so run the relevant linter — or `make lint` for all of them — and get to zero before you push: `make lint-fix`
autofixes the mechanical JS/CSS findings, hand-fix the rest. CI wiring is in [`docs/testing-and-ci.md`](testing-and-ci.md).

## General

These apply across every language in the repo.

- **Line length: 120 characters max**, with sensible exceptions where a break would hurt readability (e.g. long
  URLs, string literals). For multi-line comments, treat 120 as a target, not a hard cap.
- **Indent with spaces, never tabs.** Scala, JS, CSS, HTML, shell and SQL use 2-space indent; Python uses 4, per
  PEP 8. Old evolutions are 4-space and stay that way, since Play hashes each applied one.
- **End every file with a single newline.** A missing final newline shows up as a red marker on the GitHub diff.
- **Comments explain _why_, not _what_** — well-named identifiers cover the *what*. Start a comment with a capital
  letter and end it with a period (full rules and the doc-header templates in [Comments](#comments) below):

  ```js
  // This is the correct style.
  //this is incorrect
  ```

- **Accessibility is part of style.** Any UI work must meet **WCAG 2.1/2.2 Level AA**.
- **Style from the design-system tokens in `main.css` `:root`.** Colors (`--color-*`), type (`--text-*`), spacing
  (`--space-*`), radii (`--border-radius*`), elevation (`--box-shadow*`), motion (`--transition-*`), stacking
  (`--z-index-*`), breakpoints (`--breakpoint-*` — reference values, since `var()` can't appear in a media query;
  write the px and name the token in a comment) and button styles come from our Figma "Design System Tokens";
  hardcoded values are what we're migrating away from. For type, use the composite `--text-*` tokens
  (`font: var(--text-body-regular);`) rather than building on the raw `--font-primary`/`--font-accent` stacks —
  they're complete `font` shorthands (weight, size/line-height, family) and bake in `--ui-scale`. If a token's
  line-height (or another single aspect) doesn't suit, keep the token and override that one property on the next
  line instead of hand-assembling the font. Long-form reading text takes `--text-prose-regular` (body size, looser
  leading); code blocks take `--text-code-regular`.
- **Use the component primitives in `main.css` before writing a new one.** Buttons are `.button` with a
  `.button--<variant>` and `.button--<size>` modifier; text inputs and textareas are `.ps-input`, `<select>`s are
  `.ps-select` (both take `--large` for a settings-style form); data tables are `.ps-table` (`--compact` for dense
  admin data, `.num` on a numeric cell, `.ps-table-wrapper` for the horizontal scroller); a centered page column is
  `.ps-container`; hide with the `hidden` attribute or `.ps-hidden` / `.ps-invisible` (`main.css` makes `[hidden]`
  win over any component's `display`, so no per-component `[hidden]` rule is needed), and `.sr-only` keeps text for
  screen readers only. A
  page-scoped class on top for layout (width, margin, a sticky header, a row-highlight state) is fine; re-declaring
  the font, border, padding, or hover/focus treatment is not — extend the primitive in `main.css` instead.
- **Hint text goes in `data-ps-tooltip`, not `title`** (`data-i18n-tooltip="ns:key"` when translated; see
  `psTooltip.js`). Keep `title` only as a plain-text fallback: the full text of an ellipsized value, the exact date
  behind a relative one, a plain permalink anchor, or a form field's pattern message.
- **A word that needs defining is a `.ps-term`** (`views/common/term`: dotted underline, its definition in a
  pinnable psTooltip card). A click, tap, Enter or Space pins the card, so it reaches touch and keyboard readers,
  and the word stays its own accessible name, which matters in a table header: an "i" button there would make the
  column's name the header plus its whole definition.
- **An "i" button has a short name and its explanation in a pinnable psTooltip card**, never the explanation as its
  `aria-label`: a screen reader would read a paragraph before it said "button". Use `views/common/term`'s markup
  drawn as `.info-button` (`ps-map/measureInfo.js`, `AccessScorePanelShell.infoHtml`): a `role="button"` span with
  `tabindex="0"`, `aria-haspopup="dialog"`, `aria-expanded="false"`, a short name, `data-ps-tooltip` and
  `data-ps-tooltip-pinnable`. psTooltip makes the card its description while it shows, and pinning is how touch and
  browse-mode screen-reader users reach it. Anything else that closes on Escape lets a showing card have that press
  (`common/tooltipShowing.js`, whose comment says where the check has to run).
- **Controls only admins see go in one `.ps-admin-only` block** (`views/common/adminOnly`: a dashed asphalt border on
  a faint neutral ground, and an "Admin" pill with a shield icon and a pinnable tooltip saying other users get the
  default). Mark the zone, not each control: one block per sidebar, holding every admin-only control there, so an
  admin can tell at a glance what other users don't get. It goes last in its sidebar, the same place on every page.
  Render it through the partial rather than by hand;
  `views/common/labelSourceSelect` is the "Placed by" select that Gallery and the Label Map put in it (#6105). A
  checkbox row inside it (`.ps-admin-only__check`) shares the filter sidebar's drawn 16px box, which
  `components/filter-sidebar.css` styles for both in one rule, so the block is meant to sit beside a filter sidebar.
- **A section that folds behind its heading is a `.ps-disclosure`** (`components/ps-disclosure.css`, run by
  `setFold` in `common/disclosure.js`): the heading holds a real `<button>` with `aria-expanded`, `aria-controls` and
  a chevron, and a `.ps-disclosure__hint` beside the words says what the fold hides ("Custom" weights, "8 of 9"
  filters). The AccessScore panels and the filter sidebar's sections (#6150) are the two users. A fold is a reading
  preference, not page state: the filter sidebar keeps it in `localStorage`, never in the URL.
- **A switch between a few views of one thing is a `.ps-segmented`** (`components/ps-segmented.css`): a
  `role="radiogroup"` of `<label class="ps-segmented__option">`, each wrapping its radio and its words, so arrow keys
  move between the options and Tab leaves the group. AccessScore's Streets | Regions and the Label Map's
  Labels | Progress (#6150) are the two users. It never wraps: segments are equal while the words fit and take their
  words' width once they don't, and a host whose column can get narrower than that shrinks the type with a container
  query (the Label Map does, at its sidebar's 280px minimum).
- **Base element styles live at the top of `main.css`** (`box-sizing`, the body type, heading and paragraph
  rhythm, links, form controls inheriting their font). There is no CSS framework underneath: an unstyled element
  looks the way that block says, so add to it rather than re-declaring a default in a page stylesheet.
- **Size in px, never `rem`.** The `--text-*` tokens are px, and so is every dimension around them; a lone `rem`
  is the one size on the page that doesn't say what it renders at.
- **Raleway (`--font-accent`) is display-only — and never for numbers.** Default to the primary font (Mulish); the
  accent font appears only in the tokens that already carry it (`--text-h1-bold`, `--text-h2-bold`,
  `--text-small-accent`, `--text-tool-name`). Raleway defaults to old-style (text) figures — digits vary in height and
  3/4/5/7/9 descend below the baseline — so any text containing digits (counts, timers, stats, dates) must use a
  primary-font token.
- **Write descriptive commit messages** that say what actually changed and why. `Fixes #880`, `Addresses PR
  feedback`, and `Update ModalMissionComplete.js` are all too vague to be useful in `git log` later.

## JavaScript

The frontend is vanilla ES modules, bundled per page by Vite (no transpiler, no framework). Never edit the
generated `public/build/` output. Most rules below are enforced by
[`eslint.config.js`](../eslint.config.js).

- **Write ES2022 for new and modernized code:** `const`/`let` (`no-var`), arrow functions, template literals
  (`prefer-template`), object shorthand, and `===`/`!==` (`eqeqeq`). When you're editing a file that is *entirely*
  ES5, you may match its style for consistency — but prefer modernizing it. See the migration guidance in
  [`CLAUDE.md`](../CLAUDE.md) (constructor-functions → `class` with `#private` fields).
- **One declaration per statement** (`one-var: never`) — the opposite of the old comma-chained `var` style:

  ```js
  const width = 640;
  const height = 480;
  ```

- **Single quotes** for string literals (`quotes: single`); use backticks when you need interpolation or multi-line
  strings.
- **Build HTML strings with template literals, never `+` concatenation.** Indent the markup inside the backticks to
  mirror its HTML nesting — ESLint deliberately doesn't reformat template-literal interiors, so the structure stays
  readable:

  ```js
  el.innerHTML = `
      <div class="card">
          <span class="card-title">${title}</span>
      </div>`;
  ```

  Two things to keep in mind:
  - The newlines/indentation become part of the string. That's fine between elements in block/flex/grid containers
    and in collapsible inline text, but when converting an old concatenation, check the target container's CSS — a
    plain inline container would gain a visible space between elements. And never break a line *inside* an attribute
    value: a newline in `title="..."` renders literally in the tooltip.
  - `eslint --fix` can't do this conversion for you (`prefer-template` only fires when a variable is involved, not on
    literal-plus-literal chains), so convert concatenated HTML by hand as you touch it.
  - Anything interpolated into that markup must be escaped exactly once — `util.escapeHTML(value)`, or, for a
    translated string, `interpolation: { escapeValue: true }` on the
    `i18next.t()` call (the `ps/i18n-escape-in-markup` rule blocks a build that forgets). i18next interpolates values
    verbatim by default, since most of them land in a text node: `docs/internationalization.md` → "Interpolated
    values and HTML".
  - The `ps/escape-in-markup` lint rule enforces this: any `${…}` that ends up as HTML must be escaped unless it's
    clearly safe (a number, a translation, an asset path, or a value from the same file it can trace). Escape where
    the value goes into the HTML, not where it's computed. If a value really is our own markup, add
    `// eslint-disable-next-line ps/escape-in-markup -- <why>` (inside a template: `${x /* eslint-disable-line … */}`).
  - `data-ps-tooltip` is plain text: escape once inside markup (as for any attribute), not at all through
    `setAttribute`. A card with markup goes in `data-ps-tooltip-html`, where outside text is escaped into the card
    and, in markup, the whole card escaped again for the attribute (see `psTooltip.js`).
  - Escaping doesn't make a link safe: check that an API-supplied `href` starts with http(s).
  - Markup you didn't write (an outside API's HTML) goes through `util.sanitizeHtml`, appended as nodes. To turn markup into plain text, use `util.htmlToText`, never a tag-stripping regex.
- **Semicolons required** (`semi`); always parenthesize arrow-function params (`arrow-parens`).
- **No space between a function name and its `(`**; **do** put a space before a block's `{` and around operators and
  keywords (`if`, `for`). Blank line before and after function declarations (`padding-line-between-statements`).

  ```js
  function doSomething(param) {
      if (param === 'firstOption') {
          doSomethingElse();
      } else {
          doSomethingElseElse();
      }
  }
  ```

- **Document with JSDoc** (`/** ... */`) on every `class` and non-trivial method, including `#private` ones — type
  annotations matter because there's no static checker. Full template and rules in [Comments](#comments).

## HTML / CSS

- **Style in CSS files, not inline** on elements. The exception is styling that genuinely has to be computed at
  runtime in JavaScript.
- **HTML attributes: no spaces around `=`** (`attr="value"`, not `attr = "value"`) — the one place we *don't* space
  around `=`. Lowercase tags and attributes, double-quoted attribute values, `alt` text on images
  ([`.htmlhintrc`](../.htmlhintrc)).
- **Prefer `data-i18n="ns:key"`** in HTML over hardcoded strings so translations stay in i18next and aren't
  duplicated (see [`CONTRIBUTING.md`](../CONTRIBUTING.md) → Internationalization).
- **CSS:** 2-space indent, `stylelint-config-standard` ([`stylelint.config.mjs`](../stylelint.config.mjs)). Use the
  `main.css` `:root` design tokens for colors/fonts/spacing.
- **Scale tool UI with `var(--ui-scale)`.** The Explore/Validate tools and the overlays layered over them are zoomed
  uniformly to fit the viewport (`util.applyToolScale` sets `--ui-scale` on `.tool-ui` and the document root). Author
  every fixed dimension for that UI as `calc(<base>px * var(--ui-scale, 1))` (paddings, gaps, sizes, borders, radii,
  and any raw `font-size`); prefer the `--text-*` type tokens, which already include it. A bare `px` there won't scale.
  Fixed page chrome (e.g. the navbar) stays unscaled on purpose. The size tokens resolve at `:root`, so in chrome that
  renders on a tool page (the navbar, the test-server banner) they scale with the tool too: keep the `font:` token
  and override `font-size`/`line-height` in px after it, and write spacing and radii in px (#6093).

## Frontend file & directory organization

The `public/` static-asset tree follows an industry-standard layout, settled in the #2292 reorg. Keep new files
consistent with it.

- **First-party assets split by type.** `frontend/js/` is **JavaScript only** — no `css/`, `img/`, or `audio/` dirs
  nested inside an app dir. Styles live in `frontend/css/`; media lives in `public/images/`, `public/audio/`, and
  `public/videos/`. App-private styles go to `css/pages/`, app-private images to `images/<app>/`.
- **A stylesheet is imported by the JS that needs it, never linked by hand** (#5651). A component's module imports
  the component's sheet (`Toast.js` → `components/toast.css`), a page's entry in `frontend/js/pages/` imports the
  page's own sheet (last, so it overrides the components'), and a sheet that only Twirl markup uses (`kpi.css`,
  `tables.css`, `pano-overlay-buttons.css`) is imported by the entry of each page showing that markup. Vite writes
  `public/build/css/`, one file per chunk, and the view emits the `<link>`s with `@ViteAssets.stylesheets("<entry>")`
  beside the entry's `<script>`. The helper reads Vite's manifest and links the chunks a page imports before the
  page's own sheet, and a sheet shared with other chunks before a chunk's own, so page rules win; a page inside the
  admin or user dashboard or the API docs names the shell as `alreadyLinked = "admin/shell"` (or `dashboard/shell`,
  `api-docs/layout`) so nothing is linked twice. The containers a page renders around a lazily loaded component get
  their sheet from the page's entry (`map-frame.css` for a map), since the component's sheet only arrives with its
  code. A rule that overrides a vendor stylesheet's (`.maplibregl-popup-content`) out-ranks it in specificity, since
  which `<link>` comes last varies by page. Never `@import`; a `url()` names the file by its root-absolute
  path under `public/`, as in `url("/images/…")`.
- **`frontend/css/` is organized by what each file is** (#5030), and its root has exactly four entries. `main.css` and
  `fonts.css` (tokens and `.ps-*` primitives, no layout knowledge). `css/components/` holds anything more than one page
  uses, one component per file with a `ps-` or component-named class prefix (`page-shell.css` — the sidebar + content +
  TOC template the API docs, both dashboards, and the labeling guide build on, `kpi.css`, `tables.css`, `pager.css`,
  `label-detail.css`, `toast.css`, …). `css/pages/` holds everything page-specific: a single file for a single page
  (`about.css`, `auth.css`, `admin-dashboard.css`, `user-dashboard.css`, …) and a subdir for a page family with several
  files (`pages/explore/`, `pages/validate/`, `pages/gallery/`, `pages/api-docs/`). Four rules keep the split honest,
  all enforced by `make lint-css-layout` (`tools/lint/check-css-layout.mjs`, a blocking CI step): every entry under
  `pages/` is registered in the lint's `PAGES` map with the modules that may import it — its entry and its own JS
  folder (the two legacy exceptions, `homepage.css` and `auth.css`, are registered to the shell entry) — and an
  unregistered file fails the lint, so when a second page needs a rule, it moves to `css/components/`; every
  stylesheet is imported by something; a page's class prefix (`ud-`, `ac-`/`ov-`/`dq-`/…, `svl-`, `svv-`, `gallery-`)
  is defined only in that page's stylesheet(s); and a view that loads an entry's JS asks for that entry's styles.
- **Third-party code comes from npm** and is `import`ed by the module that uses it, stylesheet included
  (`import 'mapbox-gl/dist/mapbox-gl.css'`); `package.json` pins each version exactly, and
  [`docs/upgrading-libraries.md`](upgrading-libraries.md) says how to bump one and what to watch. **Nothing
  under `node_modules/` is ever edited or linted.**
- **Never hardcode an `/assets/...` URL in JavaScript** (#4893). Name the asset by its logical path under `public/`
  and resolve it with **`util.assetPath('images/icons/openhand.cur')`** (defined in `frontend/js/common/utilities.js`,
  loaded on every page). Staged builds content-fingerprint assets and serve the fingerprinted copy `immutable` for a
  year; a hardcoded path gets the one-hour default, so a returning visitor re-asks about every asset once an hour and
  a swapped file reaches a cached client only after that hour. Twirl's equivalent is `assets.path(...)` — also
  mandatory, for the same reason. `make lint-asset-paths` enforces this; the full mechanism is in
  [`docs/deployment-and-stages.md`](deployment-and-stages.md) → "Asset caching".

**Naming conventions:**

- **Directories → kebab-case** (`user-dashboard/`, `ps-map/`, `label-detail/`), with one exception: a directory
  named after a label type keeps the `LabelType` spelling, as in `public/images/label-cards/CurbRamp/`, because the
  backend builds those paths from the enum (the same reason as the `id`/`class` exception below).
- **CSS files → kebab-case**, always (`labeling-guide.css`, `user-dashboard.css`, `filter-sidebar.css`).
- **JS files → Airbnb "filename matches what it defines":** **PascalCase** for a file that defines a
  class/constructor (`AppManager.js`, `LabelPopup.js`, `GsvViewer.js`), **camelCase** for a function/utility/entry
  file (`main.js`, `aggregateStats.js`, `labelMapLocationSearch.js`). Kebab-case is **not** used for JS files.
- **HTML `id`/`class` values → kebab-case** (`page-loading`, `severity-button`, `nav-user-menu`), with two deliberate
  exceptions:
  - **BEM** element/modifier syntax is allowed — `__` for elements, `--` for modifiers
    (`severity-button__icon`, `label-detail__col--severity`, `ps-progress-bar__fill--segmented`).
  - **`id`/`class` values that embed a backend-sourced domain value keep the backend spelling.** Label types are
    PascalCase (`label-count-CurbRamp-today`, matching the `LabelType` enum, the icon filenames, and
    `/v3/api/labelTypes`); stat/filter keys are snake_case
    (`user-count-explore-all-all_time-no_task_constraint-any_quality`). JS builds and queries these ids by
    concatenating those backend values, so kebab-casing them would break the lookups and drift from the source of
    truth (see the "backend is the source of truth" rule in [`CLAUDE.md`](../CLAUDE.md)).

  Because of those two exceptions, the htmlhint `id-class-value` rule is left **off** — its `dash` mode enforces strict
  kebab-case and can express neither BEM nor the backend-sourced values, so it can't be brought to zero. New markup
  should still default to kebab-case.
- **State classes → `is-*`** (`is-active`, `is-open`, `is-chosen`, `is-highlighted`), toggled from JS and styled
  scoped to their component (`.navbar-item.is-open`). A bare word like `active` is a global name that an unscoped
  rule or a vendor library can hit. The one global state class is `.is-disabled` (below).
- **Switched-off controls** get their "not allowed" cursor from one rule in `main.css`. A button or input takes the
  `disabled` attribute; a control that would strand a keyboard user by losing focus when it switches itself off (the
  pano zoom buttons, the label card's paging arrows and vote buttons, AccessScore's sheet arrows) takes
  `aria-disabled="true"` and checks it in its click handler and shortcuts; anything else takes `.is-disabled`.

**Icons.** SVG icons live as **their own files** in `public/images/icons/` — **never inlined** in Twirl templates
(inlined SVGs are hard to find, reuse, and review — see #4058). Default to icons from the **feather** and **material**
sets in the "Design System Tokens" Figma, named `<icon>-<set>.svg` (`map-pin-feather.svg`, `comment-material.svg`);
**lucide** (Feather's successor, ISC, the same stroke style) fills the gaps Feather has, such as the place-category
glyphs (`bus-white-lucide.svg`).
How to show one depends on where its color comes from:

- **Color baked into the file: an `<img>`**, e.g.
  `<img src='@assets.path("images/icons/map-pin-feather.svg")' alt="">` (empty `alt` when the icon sits next to a
  text label). Feather/material SVGs carry a **fixed** stroke color (`#242424` for the standard dark icon), so another
  color this way is a **separate file** with a color qualifier (`chevron-right-white-feather.svg`).
- **Color set in CSS: a mask.** When the color is a token or changes with state (hover, correct/incorrect,
  error/info), give an empty `<span>` the **`.ps-mask-icon`** primitive from `main.css`, then set its file with
  `mask-image` (plus the `-webkit-mask-image` copy), its size, and its `color`. One file then serves every color, as
  in `.au-icon` on the auth pages and `.mst-arrow-icon` in the mission-start carousel. Only the file's shape is used,
  so a stroke-drawn icon needs a stroke color in the file or nothing shows. Put the mask on a child `<span>`, never on
  a button or link itself, since it would hide their focus ring too.

**Tool logos.** AccessScore, Gallery, Label Map and Reports each have a mark, drawn as one family from the Project
Sidewalk logo's four colors and its wheel (#5958). They live in `public/images/logos/tools/`
(`access-score.svg`, `gallery.svg`, `label-map.svg`, `reports.svg`), each on a 64-unit grid.

- **Show one through `@common.toolHeader("<tool>")`**, which pairs the mark with the tool's name as the header of
  that tool's left sidebar. Don't assemble the pair by hand: the component is what keeps the size, face
  (`--text-tool-name`, Raleway ExtraBold) and spacing the same on all four pages.
- **A report leads with its place** (the `place` parameter): the city or neighborhood large beside the mark, in the
  primary font since a region name can hold digits and Raleway doesn't render them, and the kind of report ("City
  Report", "Neighborhood Report", the `name` parameter) as a small caption under it, with any badge after it (`after`).
  The subject outranks the page type, so the head reads as one block.
- **The name is also the page's `<h1>`**, except on a report, where the place is: on `/reports` the header's place,
  and on a neighborhood report the page's own heading, which the header's place echoes (hidden on a phone, where the
  heading sits just below). In Gallery and on `/reports` the header is the `<h1>`, kept outside the part of the sidebar that folds on a
  phone so the page's heading never disappears (Gallery's review-list mode shows no sidebar, so neither). A map panel can be collapsed, which hides it from
  assistive technology, so Label Map and AccessScore pass `asHeading = false` and state the name in a visually hidden
  `<h1>` ahead of the map (`views.ToolLockup.name`).
- **Sidebar section headings take their level from the page.** `common.filterSidebar` and
  `common.accessScoreWeights` take a `headingLevel`, since the pages that share them sit at different depths.
- **"AccessScore" is a wordmark** and is written that way in every language. "Gallery", "Label Map" and "Reports"
  are ordinary words and are translated (`gallery`, `navbar.labelmap`, `report.tool.name`). `LabelMap` as one word
  is the code and API identifier only, never text a user reads.
- **Drawn for light surfaces.** Their white outlines keep them readable on asphalt, but Gallery's frames and the
  other asphalt parts merge into it, and no dark variant has been drawn. Draw one before a mark goes on a dark
  surface. The navbar's Tools menu keeps its line icons, like every other entry in it.
- **Never recolor, redraw or crop a mark**, and don't use one below 16px, where the detail inside it closes up. A
  mark stands for its tool; a control that merely *does* something map- or photo-like takes an icon instead.

## Scala

Formatting is handled by **scalafmt** ([`.scalafmt.conf`](../.scalafmt.conf)) — run `make scalafmt-fix` before
pushing (`make scalafmt` is a blocking CI gate). Conventions scalafmt doesn't cover:

- **Follow the request flow** `routes → Controller → Service → Table (DAO)`; keep controllers thin and put business
  logic in services. (See [`CLAUDE.md`](../CLAUDE.md) / [`docs/architecture.md`](architecture.md).)
- **Declare value types where it aids clarity** — prefer `val x: Int = 5` over `val x = 5`. Use discretion when the
  type is long/uninformative (often the case with Slick types) or when an explicit annotation would push a line past
  120 chars or hurt readability.
- **Write `given`, `using`, and `extension`, not `implicit`** — `given` for a value the compiler supplies (a JSON
  format, a Slick mapper), `using` for a parameter that receives one, `extension` for methods added to a type. A
  `given` defined beside the type it serves (in the type's companion, or the object the type is declared in) is found
  with no import. Any other needs one, and a wildcard doesn't bring it in: `import X.given`, or `import X.{given, *}`
  when the file uses the object's other names too. The one `implicit` left is Play's
  `implicit request =>` on an action block, which has no shorter Scala 3 spelling.
- **Use Slick for database access**, not raw SQL, wherever possible — you get compile-time type checking. When you
  must write SQL, **avoid table aliases**.
- **Read query results by name, not by position** — return a case class rather than a tuple, so nothing reads `row._3`.
- **Measure geographic distances geodesically** — `ST_Length(geom::geography)` in raw SQL, the `lengthGeodesic`
  extension method in Slick, turf.js on the frontend. Never measure by projecting to a fixed SRID: a projection is
  only accurate near its own meridian (measuring every city through UTM zone 18N overstated street distances by up
  to +51% — issue #4641).
- **Two performance gotchas:** count rows with `.size.result` (emits `COUNT(*)`), **not** `.length.result` (which
  loads every row into memory); for CPU-heavy work use the `cpu-intensive` `ExecutionContext` rather than the default
  (see existing usages).
- **Document with ScalaDoc** (`/** ... */`) on every class/trait/object and non-trivial method, including `private`
  ones. Full template and rules in [Comments](#comments).
- **Evolutions** have their own rules — numbering, ownership, constraints, prod-scale SQL — in
  [`docs/evolutions.md`](evolutions.md).

## Public API (`/v3`)

The API has its own naming contract: **output field names are `snake_case`** (JSON, GeoJSON properties, CSV headers,
GeoPackage fields) while **query/REST parameters are `camelCase`**; Shapefile is the one exception. New API DTOs go
in `app/models/api/`. The full convention — including the snake_case `JsonConfiguration` pattern and the
`StreamingApiType` serialization shape — is in [`docs/architecture.md`](architecture.md) → "The public API".

## Comments

Comments communicate **why** code makes a choice, not **what** it does (well-named identifiers handle that). Follow
the language-specific conventions below so that IDEs, documentation generators, and the next developer can consume
them.

### Scala (ScalaDoc)

Use `/** ... */` for all ScalaDoc. Every class, trait, object, and non-trivial method gets one, including `private`
methods: private methods are read by the next developer, not just public API consumers.

**Method / function:**

```scala
/**
 * One-line summary of what this does or returns.
 *
 * Longer description when the contract, preconditions, or edge cases need more room.
 * Separate from the summary with a blank line; keep each line under 120 chars.
 *
 * @param name  Description. Don't repeat the type — it is already in the signature.
 * @param other Description. Align multi-param descriptions for readability.
 * @return      What is returned and meaningful edge cases (e.g. `None` if absent,
 *              `Left(ApiError)` if malformed, `Right(Some(...))` if valid).
 */
```

**Class / trait / object / companion:**

```scala
/**
 * One-line description of this type's single responsibility.
 *
 * Longer description if construction semantics, lifecycle, or thread-safety matter.
 *
 * @param cc  Description of constructor param (omit `using`/DI-only params).
 */
```

Rules:

- Use `@return` (not `@returns`) — that is the ScalaDoc standard.
- Align `@param` descriptions when there are multiple, consistent with Play/Slick/Scala stdlib style.
- Omit `@throws` unless the exception is part of the intentional public contract.
- Do not document `using` params that are pure DI plumbing.
- Trivial one-line helpers (simple delegators, obvious getters) may omit the header.

### JavaScript (JSDoc)

Use `/** ... */` for all JSDoc. Every `class` and every non-trivial method gets one, including `#private` methods.
The types are checked: `make lint-js-types` runs TypeScript over `frontend/js/`
([`tools/lint/check-js-types.mjs`](../tools/lint/check-js-types.mjs)), so a type that doesn't match the code fails the build.

**Method / function:**

```javascript
/**
 * One-line summary.
 *
 * Longer description when needed. Keep lines under 120 chars.
 *
 * @param {string} name - Description. Mark optional params as {string} [name] = defaultValue.
 * @param {number} count - Description.
 * @returns {boolean} What is returned; include edge cases (null if not found, etc.).
 */
```

**Class:**

```javascript
/**
 * One-line description of the class's single responsibility.
 */
class Foo {
    /**
     * @param {string} name - Description.
     */
    constructor(name) { ... }
}
```

Rules:

- Use `@returns` (not `@return`) — that is the JSDoc standard (opposite of ScalaDoc).
- Always include `{Type}` in `@param` and `@returns`.
- Separate a `@param` name from its description with ` - `, and start `@param` and `@returns` descriptions with a
  capital letter unless it opens with a code identifier (`this`, `true`, `util`).
- Write types TypeScript-style: `object` and `string` (not `Object`/`String`), `Record<string, number>` for a map,
  and an arrow signature like `(id: number) => void` (not Closure's `function(number)`, which TypeScript can't read)
  for a callback.
  `make eslint` checks that every `@param` and `@returns` has a type and that it parses, that `@param` names match
  the real parameters, that each `@param` description follows a hyphen, that each tag is on its own line, and that
  tag names are valid.
- Don't put `@private` on a `#private` member; the `#` already says it.
- Use `object` only for a value whose properties you don't read. If you read them, name them inline
  (`{{id: number, name: string}}`), or with a `@typedef` when several places share the shape. A free-form bag (page
  params from a view, log notes) is `Record<string, any>`.
- When you know more than TypeScript can see, cast in place: `/** @type {HTMLInputElement} */ (el)`. Selector lookups
  (`querySelector`, `closest`) already return `HTMLElement`; `event.target` and `getElementById` often need a cast.
- Every file in `frontend/js/` is type-checked. Globals that no file in `frontend/js/` declares (the Google Maps API,
  values a view sets on `window`) go in [`tools/lint/js-types/globals.d.ts`](../tools/lint/js-types/globals.d.ts),
  which also gives mapbox-gl's, maplibre-gl's and GeoJSON's types the bare names JSDoc uses (`mapboxgl.Map`,
  `GeoJSON.Feature<GeoJSON.Point>`). Every other library's types come with its package.
- Use `{Type} [paramName]` (square brackets) for optional parameters, and `{Type} [paramName=default]` when a
  default exists and is non-obvious.
- Trivial one-line helpers may omit the header.

### Inline comments

Use `//` for inline comments within a body. Write the **why**, never the what:

```scala
// bbox takes precedence over region filters per the v3 API contract (#3871).
val finalBbox = if (bboxActive) parsedBbox else ...
```

not:

```scala
// check if bbox is active   ← restates the code; adds no value
val finalBbox = if (bboxActive) parsedBbox else ...
```

Good targets for inline comments: non-obvious algorithmic choices or ordering constraints; business rules and domain
invariants that aren't apparent from identifiers; workarounds for external bugs or framework quirks; why a specific
constant or threshold was chosen (link the issue); branches where the "looks-wrong" path is actually correct;
validation sequences where the order of checks matters.

### What not to comment

- Do not restate what the code obviously does.
- Do not describe what the code *used to* do, or narrate a change — that is changelog, and git history already
  records it. This is the single most common offender: a diff renames or replaces something, and a comment gets
  added to explain the *before*. The reader only needs the current contract; if a comment is only meaningful read
  against the diff, delete it. Applies everywhere, but especially in tests and `models/` DAO/DTO files:

  ```scala
  // BAD — narrates the rename; only makes sense next to the diff:
  // region_id + region_name replace the old neighborhood field (#3980).
  body must not include "neighborhood" // now region_name (#3980)

  // GOOD — the assertions already state the current contract; no comment needed:
  body must include("region_id,region_name")
  body must not include "neighborhood"
  ```

  Tells that you are writing one of these and should stop: *used to*, *previously*, *formerly*, *replaces the old*,
  *renamed to/from*, *no longer*. A `PostToolUse` hook in `.claude/settings.json` flags these on save.
- Do not leave `TODO`/`FIXME` in committed code without a linked tracking issue.
- Do not add a header just because a function was touched; only add one if it is missing and the function is
  non-trivial.
