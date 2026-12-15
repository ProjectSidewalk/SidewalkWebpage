/**
 * Tests for the shared FilterSidebar controller (frontend/js/common/filter-sidebar/FilterSidebar.js, issue #4585).
 *
 * FilterSidebar is the host-agnostic half of the filter sidebar: it owns the controls and their interaction rules,
 * while hosts (LabelMap's MapSidebarFilter today, Gallery next) apply the resulting state. These tests pin the
 * rules that the hosts depend on — what a click does to the DOM, what `getState()` reports, and what the change
 * descriptor carries — so the Gallery adoption can't silently redefine them.
 */

import { loadModules, mockModule } from './loader.js';

// A key comes back as itself, with its interpolation values appended when it has any, so a test can read both.
mockModule('i18next', () => ({
  default: { t: (key, values) => (values ? `${key} ${JSON.stringify(values)}` : key), language: 'en' },
}));

/** Label types the fixture renders, mirroring the real sidebar's ids (`<LabelType>-checkbox`). */
const LABEL_TYPES = ['CurbRamp', 'NoCurbRamp', 'Obstacle'];

/**
 * A section's heading row as the Twirl partial emits it: the heading folds the section (#6150), beside the action
 * that flips the whole section.
 * @param {string} section - The section name its controls carry.
 * @param {string} text - The heading's words.
 * @returns {string} The row's markup.
 */
function headingRow(section, text) {
  return `
          <div class="filter-sidebar__heading-row">
            <h2 class="filter-sidebar__heading ps-disclosure__heading">
              <button type="button" class="ps-disclosure filter-sidebar__section-toggle" aria-expanded="true"
                      aria-controls="filter-sidebar-${section}-body" data-section="${section}">
                <img class="ps-disclosure__chevron" src="open.svg" data-down-src="folded.svg" data-up-src="open.svg"
                     alt="">
                <span class="filter-sidebar__heading-text">${text}</span>
                <span class="ps-disclosure__hint filter-sidebar__section-summary"></span>
              </button>
            </h2>
            <button type="button" class="filter-sidebar__deselect-all" data-section="${section}">Deselect all</button>
          </div>`;
}

/** Builds sidebar markup with the same hooks the Twirl partial emits. */
function buildFixture() {
  const labelTypeRows = LABEL_TYPES.map((type) => `
        <li class="filter-sidebar__item filter-sidebar__item--expandable">
          <div class="filter-sidebar__item-row">
            <input type="checkbox" id="${type}-checkbox" class="filter-sidebar__checkbox" checked
                   data-filter-type="label-type" disabled>
            <label class="filter-sidebar__item-label" for="${type}-checkbox">
              <span class="filter-sidebar__item-name">${type}</span>
            </label>
            <span class="filter-sidebar__right-slot">
              <span class="filter-sidebar__count" data-count-for="${type}"></span>
              <button type="button" class="filter-sidebar__only" data-section="label-type" data-value="${type}">
                Only
              </button>
            </span>
            <button type="button" class="filter-sidebar__tag-toggle" aria-expanded="false">
              <img src="down.svg" data-down-src="down.svg" data-up-src="up.svg" alt="">
            </button>
          </div>
          <div class="filter-sidebar__tag-pills" hidden>
            <button type="button" class="tag-pill" data-tag="${type.toLowerCase()}-tag" data-label-type="${type}">
              <span class="tag-pill__label">tag</span>
            </button>
          </div>
        </li>`).join('');

  const severityCells = [0, 1, 2, 3].map((severity) => `
        <div class="filter-sidebar__severity-cell">
          <button type="button" class="severity-button" data-severity="${severity}" aria-pressed="true">
            <img class="severity-button__icon" src="sev-${severity}-filled.svg"
                 data-selected-src="sev-${severity}-filled.svg" data-unselected-src="sev-${severity}.svg" alt="">
            <span class="severity-button__label">sev ${severity}</span>
          </button>
          <button type="button" class="filter-sidebar__only" data-section="severity" data-value="${severity}">
            Only
          </button>
        </div>`).join('');

  document.body.innerHTML = `
      <div id="filter-sidebar" class="filter-sidebar filter-sidebar--loading">
        <section class="filter-sidebar__section">
          ${headingRow('severity', 'Severity')}
          <div class="filter-sidebar__section-body" id="filter-sidebar-severity-body">
            <div class="filter-sidebar__severity-toggles">${severityCells}</div>
          </div>
        </section>
        <section class="filter-sidebar__section">
          ${headingRow('label-type', 'Label Type')}
          <ul class="filter-sidebar__list filter-sidebar__section-body" id="filter-sidebar-label-type-body">
            ${labelTypeRows}
          </ul>
        </section>
        <section class="filter-sidebar__section">
          ${headingRow('label-validations', 'Validations')}
          <ul class="filter-sidebar__list filter-sidebar__section-body" id="filter-sidebar-label-validations-body">
            <li class="filter-sidebar__item">
              <input type="checkbox" id="correct" class="filter-sidebar__checkbox" checked
                     data-filter-type="label-validations" disabled>
              <label class="filter-sidebar__item-label" for="correct">
                <span class="filter-sidebar__item-name">Validated correct</span>
              </label>
              <span class="filter-sidebar__right-slot">
                <span class="filter-sidebar__count" data-count-for="correct"></span>
                <button type="button" class="filter-sidebar__only" data-section="label-validations" data-value="correct">
                  Only
                </button>
              </span>
            </li>
            <li class="filter-sidebar__item">
              <input type="checkbox" id="incorrect" class="filter-sidebar__checkbox"
                     data-filter-type="label-validations" disabled>
              <label class="filter-sidebar__item-label" for="incorrect">
                <span class="filter-sidebar__item-name">Validated incorrect</span>
              </label>
              <span class="filter-sidebar__right-slot">
                <span class="filter-sidebar__count" data-count-for="incorrect"></span>
                <button type="button" class="filter-sidebar__only" data-section="label-validations" data-value="incorrect">
                  Only
                </button>
              </span>
            </li>
          </ul>
        </section>
      </div>`;
  return document.getElementById('filter-sidebar');
}

describe('FilterSidebar', () => {
  let FilterSidebar;
  let root;
  let changes;
  let sectionToggles;

  /** @returns {HTMLInputElement} The checkbox for a label type. */
  const typeBox = (type) => root.querySelector(`#${type}-checkbox`);
  /** @returns {HTMLElement} A section's "Deselect all"/"Select all" action. */
  const sectionAction = (section) => root.querySelector(`.filter-sidebar__deselect-all[data-section="${section}"]`);
  /** @returns {HTMLElement} A row's "Only" button. */
  const onlyBtn = (section, value) =>
    root.querySelector(`.filter-sidebar__only[data-section="${section}"][data-value="${value}"]`);
    /** @returns {HTMLElement} A label type's single tag pill. */
  const tagPill = (type) => root.querySelector(`.tag-pill[data-label-type="${type}"]`);
  /** @returns {HTMLElement} A severity toggle. */
  const sevBtn = (severity) => root.querySelector(`.severity-button[data-severity="${severity}"]`);

  /**
     * Builds a sidebar over the fixture, recording every change descriptor it emits. The controls render disabled
     * (the real markup waits for the host's data), so enable() runs by default — a disabled input ignores clicks.
     */
  function build({ enable = true } = {}) {
    changes = [];
    sectionToggles = [];
    const sidebar = new FilterSidebar(root, {
      onChange: (change) => changes.push(change),
      onSectionToggle: (toggle) => sectionToggles.push(toggle),
    });
    if (enable) sidebar.enable();
    return sidebar;
  }

  beforeAll(() => {
  });

  beforeEach(async () => {
    localStorage.clear();
    root = buildFixture();
    ({ FilterSidebar } = await loadModules('frontend/js/common/filter-sidebar/FilterSidebar.js'));
  });

  describe('getState', () => {
    it('reports the default state read off the markup', () => {
      const state = build().getState();

      expect(state.severities).toEqual([0, 1, 2, 3]);
      expect(state.sections['label-type']).toEqual(LABEL_TYPES);
      expect(state.sections['label-validations']).toEqual(['correct']);
    });

    it('includes every label type in tags, so hosts can clear ones with no selection', () => {
      const sidebar = build();
      tagPill('Obstacle').click();

      expect(sidebar.getState().tags).toEqual({
        CurbRamp: [], NoCurbRamp: [], Obstacle: ['obstacle-tag'],
      });
    });

    it('drops a label type from the state when its checkbox is unchecked', () => {
      const sidebar = build();
      typeBox('NoCurbRamp').click();

      expect(sidebar.getState().sections['label-type']).toEqual(['CurbRamp', 'Obstacle']);
    });
  });

  describe('option toggles', () => {
    it('emits a change carrying the section, semantic value, and new state', () => {
      build();
      typeBox('CurbRamp').click();

      expect(changes).toEqual([
        { kind: 'option', section: 'label-type', value: 'CurbRamp', checked: false },
      ]);
    });

    it('reports validation options by their control id', () => {
      build();
      root.querySelector('#incorrect').click();

      expect(changes[0]).toMatchObject({ section: 'label-validations', value: 'incorrect', checked: true });
    });

    it('carries the severity as a number, with 0 for the no-severity toggle', () => {
      build();
      sevBtn(0).click();

      expect(changes[0]).toEqual({ kind: 'option', section: 'severity', value: 0, checked: false });
      expect(sevBtn(0).getAttribute('aria-pressed')).toBe('false');
      expect(sevBtn(0).querySelector('.severity-button__icon').src).toContain('sev-0.svg');
    });

    it('clears a label type\'s tag filters when the type is hidden', () => {
      const sidebar = build();
      tagPill('CurbRamp').click();
      expect(tagPill('CurbRamp').classList.contains('tag-pill--active')).toBe(true);

      typeBox('CurbRamp').click();

      expect(tagPill('CurbRamp').classList.contains('tag-pill--active')).toBe(false);
      expect(typeBox('CurbRamp').classList.contains('checkbox--partial')).toBe(false);
      expect(sidebar.getState().tags.CurbRamp).toEqual([]);
    });
  });

  describe('section actions', () => {
    it('deselects the whole section and relabels itself "Select all"', () => {
      const sidebar = build();
      sectionAction('label-type').click();

      expect(sidebar.getState().sections['label-type']).toEqual([]);
      expect(sectionAction('label-type').textContent).toBe('labelmap:select-all');
      expect(changes).toEqual([{ kind: 'selectAll', section: 'label-type', checked: false }]);
    });

    it('reselects the whole section on a second click', () => {
      const sidebar = build();
      sectionAction('label-type').click();
      sectionAction('label-type').click();

      expect(sidebar.getState().sections['label-type']).toEqual(LABEL_TYPES);
      expect(sectionAction('label-type').textContent).toBe('labelmap:deselect-all');
    });

    it('clears every tag filter when deselecting all label types', () => {
      const sidebar = build();
      tagPill('CurbRamp').click();
      tagPill('Obstacle').click();

      sectionAction('label-type').click();

      expect(root.querySelectorAll('.tag-pill--active')).toHaveLength(0);
      expect(root.querySelectorAll('.checkbox--partial')).toHaveLength(0);
      expect(sidebar.getState().tags).toEqual({ CurbRamp: [], NoCurbRamp: [], Obstacle: [] });
    });

    it('leaves the section fully selected with no tags after deselect-all then select-all', () => {
      const sidebar = build();
      tagPill('CurbRamp').click();

      sectionAction('label-type').click(); // Deselect all, which also clears the tag filters.
      sectionAction('label-type').click(); // Select all: the cleared tags do not come back.

      expect(sidebar.getState().sections['label-type']).toEqual(LABEL_TYPES);
      expect(sidebar.getState().tags.CurbRamp).toEqual([]);
      expect(root.querySelectorAll('.checkbox--partial')).toHaveLength(0);
    });

    it('offers "Select all" as soon as anything in the section is off', () => {
      build();
      expect(sectionAction('label-type').textContent).toBe('labelmap:deselect-all');

      typeBox('NoCurbRamp').click();

      expect(sectionAction('label-type').textContent).toBe('labelmap:select-all');
    });

    it('offers "Select all" after "Only" leaves one option standing', () => {
      build();
      onlyBtn('label-type', 'Obstacle').click();

      expect(sectionAction('label-type').textContent).toBe('labelmap:select-all');
    });

    it('restores the whole section from a partial state rather than clearing it', () => {
      const sidebar = build();
      onlyBtn('label-type', 'Obstacle').click();

      sectionAction('label-type').click();

      expect(sidebar.getState().sections['label-type']).toEqual(LABEL_TYPES);
      expect(changes.at(-1)).toEqual({ kind: 'selectAll', section: 'label-type', checked: true });
    });

    it('starts as "Select all" for a section whose defaults are not all on', () => {
      build();

      // "Validated incorrect" ships unchecked, so the validations section is partial from the first paint.
      expect(sectionAction('label-validations').textContent).toBe('labelmap:select-all');
    });

    it('turns every severity toggle off together', () => {
      const sidebar = build();
      sectionAction('severity').click();

      expect(sidebar.getState().severities).toEqual([]);
      expect(sevBtn(2).getAttribute('aria-pressed')).toBe('false');
    });
  });

  describe('"Only"', () => {
    it('isolates one label type within its section', () => {
      const sidebar = build();
      onlyBtn('label-type', 'Obstacle').click();

      expect(sidebar.getState().sections['label-type']).toEqual(['Obstacle']);
      expect(changes).toEqual([{ kind: 'only', section: 'label-type', value: 'Obstacle' }]);
    });

    it('does nothing while the host is loading', () => {
      const sidebar = build();
      const before = sidebar.getState().sections['label-type'];
      sidebar.disable();
      onlyBtn('label-type', 'Obstacle').click();

      expect(sidebar.getState().sections['label-type']).toEqual(before);
      expect(changes).toEqual([]);
    });

    it('clears the tag filters of the types it turns off', () => {
      const sidebar = build();
      tagPill('CurbRamp').click();

      onlyBtn('label-type', 'Obstacle').click();

      expect(sidebar.getState().tags.CurbRamp).toEqual([]);
      expect(typeBox('CurbRamp').classList.contains('checkbox--partial')).toBe(false);
    });

    it('keeps the isolated type\'s own tags, and its partial glyph with them', () => {
      const sidebar = build();
      tagPill('CurbRamp').click();

      onlyBtn('label-type', 'CurbRamp').click();

      expect(sidebar.getState().tags.CurbRamp).toEqual(['curbramp-tag']);
      expect(typeBox('CurbRamp').classList.contains('checkbox--partial')).toBe(true);
    });

    it('isolates one severity, comparing values as strings from the dataset', () => {
      const sidebar = build();
      onlyBtn('severity', '2').click();

      expect(sidebar.getState().severities).toEqual([2]);
      expect(sevBtn(0).getAttribute('aria-pressed')).toBe('false');
    });

    it('names its row for screen readers', () => {
      build();

      expect(onlyBtn('label-type', 'Obstacle').getAttribute('aria-label')).toBe('common:only: Obstacle');
    });

    it('isolates one validation option, leaving every tag filter alone', () => {
      const sidebar = build();
      tagPill('CurbRamp').click();

      onlyBtn('label-validations', 'incorrect').click();

      expect(sidebar.getState().sections['label-validations']).toEqual(['incorrect']);
      expect(sidebar.getState().tags.CurbRamp).toEqual(['curbramp-tag']);
    });
  });

  describe('tags', () => {
    it('marks the type partially filtered and reports the tag', () => {
      const sidebar = build();
      tagPill('CurbRamp').click();

      expect(typeBox('CurbRamp').classList.contains('checkbox--partial')).toBe(true);
      expect(sidebar.getState().tags.CurbRamp).toEqual(['curbramp-tag']);
      expect(changes[0]).toMatchObject({
        kind: 'tag', labelType: 'CurbRamp', tag: 'curbramp-tag', checked: true, typeTurnedOn: false,
      });
    });

    it('turns a hidden label type back on, and says so in the change', () => {
      const sidebar = build();
      typeBox('CurbRamp').click();
      changes.length = 0;

      tagPill('CurbRamp').click();

      expect(typeBox('CurbRamp').checked).toBe(true);
      expect(changes[0]).toMatchObject({ typeTurnedOn: true });
      expect(sidebar.getState().sections['label-type']).toContain('CurbRamp');
    });

    it('shows the partial glyph on a type that arrives already tagged', () => {
      // Gallery renders the URL's tags as applied, so the glyph has to say so from the first paint.
      tagPill('CurbRamp').classList.add('tag-pill--active');

      new FilterSidebar(root, { onChange: () => {} });

      expect(typeBox('CurbRamp').classList.contains('checkbox--partial')).toBe(true);
      expect(typeBox('Obstacle').classList.contains('checkbox--partial')).toBe(false);
    });

    it('drops the partial glyph when the last tag is deselected', () => {
      build();
      tagPill('CurbRamp').click();
      tagPill('CurbRamp').click();

      expect(typeBox('CurbRamp').classList.contains('checkbox--partial')).toBe(false);
    });

    it('expands and collapses the drawer, swapping the chevron', () => {
      build();
      const toggle = root.querySelector('.filter-sidebar__tag-toggle');
      const pills = root.querySelector('.filter-sidebar__tag-pills');

      toggle.click();
      expect(toggle.getAttribute('aria-expanded')).toBe('true');
      expect(pills.hidden).toBe(false);
      expect(toggle.querySelector('img').src).toContain('up.svg');

      toggle.click();
      expect(pills.hidden).toBe(true);
      expect(toggle.querySelector('img').src).toContain('down.svg');
    });
  });

  describe('the admin-only filter', () => {
    it('reports its change, though it has no section action to relabel', () => {
      // As the admin dashboard's map renders it (#6105): the shared admin-only block, whose heading has no "Select
      // all", and whose checkboxes sit in rows with no "Only".
      root.insertAdjacentHTML('beforeend', `
        <section class="ps-admin-only filter-sidebar__section" aria-labelledby="ps-admin-only-heading">
          <h2 class="ps-admin-only__heading" id="ps-admin-only-heading">Admin</h2>
          <div class="ps-admin-only__check">
            <input type="checkbox" id="not-admin-validated" data-filter-type="admin-validation" disabled>
            <label for="not-admin-validated">Not validated by an admin</label>
          </div>
        </section>`);
      const sidebar = build();
      root.querySelector('#not-admin-validated').click();

      expect(changes).toEqual([
        { kind: 'option', section: 'admin-validation', value: 'not-admin-validated', checked: true },
      ]);
      expect(sidebar.getState().sections['admin-validation']).toEqual(['not-admin-validated']);
    });
  });

  describe('counts and loading', () => {
    it('renders counts into the slots that ask for them, localized', () => {
      const sidebar = build();
      sidebar.setCounts({ CurbRamp: 5088, correct: 202 });

      expect(root.querySelector('[data-count-for="CurbRamp"]').textContent).toBe('5,088');
      expect(root.querySelector('[data-count-for="correct"]').textContent).toBe('202');
    });

    it('leaves a slot alone when the host reports no count for it', () => {
      const sidebar = build();
      sidebar.setCounts({ CurbRamp: 1 });

      expect(root.querySelector('[data-count-for="Obstacle"]').textContent).toBe('');
    });

    it('enables the controls and drops the loading class', () => {
      const sidebar = build({ enable: false });
      expect(typeBox('CurbRamp').disabled).toBe(true);

      sidebar.enable();

      expect(root.classList.contains('filter-sidebar--loading')).toBe(false);
      expect(typeBox('CurbRamp').disabled).toBe(false);
    });
  });

  describe('folding sections (#6150)', () => {
    /** @returns {HTMLElement} A section's heading button. */
    const sectionToggle = (section) => root.querySelector(`.filter-sidebar__section-toggle[data-section="${section}"]`);
    /** @returns {HTMLElement} What a section's heading folds. */
    const sectionBody = (section) => root.querySelector(`#filter-sidebar-${section}-body`);
    /** @returns {string} The words beside a section's heading saying how much of it is selected. */
    const summary = (section) => sectionToggle(section).querySelector('.filter-sidebar__section-summary').textContent;
    /** @returns {string[]} The folded sections this browser remembers. */
    const stored = () => JSON.parse(localStorage.getItem(FilterSidebar.FOLDED_SECTIONS_KEY));

    it('opens every section when the browser remembers nothing', () => {
      build();

      for (const section of ['severity', 'label-type', 'label-validations']) {
        expect(sectionToggle(section).getAttribute('aria-expanded')).toBe('true');
        expect(sectionBody(section).hidden).toBe(false);
        expect(sectionAction(section).hidden).toBe(false);
      }
    });

    it('folds a section from its heading: body and action hidden, chevron turned, state on the button', () => {
      build();
      sectionToggle('label-type').click();

      expect(sectionToggle('label-type').getAttribute('aria-expanded')).toBe('false');
      expect(sectionBody('label-type').hidden).toBe(true);
      expect(sectionAction('label-type').hidden).toBe(true);
      expect(sectionToggle('label-type').querySelector('img').getAttribute('src')).toBe('folded.svg');
      // The others stay as they were.
      expect(sectionBody('severity').hidden).toBe(false);
    });

    it('unfolds on a second click', () => {
      build();
      sectionToggle('label-type').click();
      sectionToggle('label-type').click();

      expect(sectionToggle('label-type').getAttribute('aria-expanded')).toBe('true');
      expect(sectionBody('label-type').hidden).toBe(false);
      expect(sectionAction('label-type').hidden).toBe(false);
      expect(sectionToggle('label-type').querySelector('img').getAttribute('src')).toBe('open.svg');
    });

    it('remembers the folded sections for the next page load', () => {
      build();
      sectionToggle('severity').click();
      sectionToggle('label-validations').click();
      expect(stored()).toEqual(['severity', 'label-validations']);

      root = buildFixture();
      build();

      expect(sectionBody('severity').hidden).toBe(true);
      expect(sectionBody('label-validations').hidden).toBe(true);
      expect(sectionBody('label-type').hidden).toBe(false);
    });

    it('forgets a section once it is unfolded', () => {
      build();
      sectionToggle('severity').click();
      sectionToggle('severity').click();

      expect(stored()).toEqual([]);
    });

    it('keeps a fold made in another tab since this page loaded', () => {
      build();
      localStorage.setItem(FilterSidebar.FOLDED_SECTIONS_KEY, JSON.stringify(['streets']));
      sectionToggle('severity').click();

      expect(stored()).toEqual(['streets', 'severity']);
    });

    it.each([
      ['not JSON', '{nope'],
      ['not a list', '{"severity":true}'],
      ['a list of the wrong things', '[1,null,{"a":1}]'],
    ])('opens every section when the stored value is %s', (_name, value) => {
      localStorage.setItem(FilterSidebar.FOLDED_SECTIONS_KEY, value);
      build();

      expect(sectionBody('severity').hidden).toBe(false);
      expect(sectionBody('label-type').hidden).toBe(false);
    });

    it('still folds for this page load when storage refuses the write', () => {
      const setItem = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
        throw new DOMException('denied', 'SecurityError');
      });
      build();

      expect(() => sectionToggle('severity').click()).not.toThrow();
      expect(sectionBody('severity').hidden).toBe(true);
      setItem.mockRestore();
    });

    it('opens every section when storage cannot be read at all', () => {
      const getItem = vi.spyOn(Storage.prototype, 'getItem').mockImplementation(() => {
        throw new DOMException('denied', 'SecurityError');
      });

      expect(() => build()).not.toThrow();
      expect(sectionBody('severity').hidden).toBe(false);
      getItem.mockRestore();
    });

    it('can restore the folds before the controller exists, for a host that shows the sidebar first', () => {
      localStorage.setItem(FilterSidebar.FOLDED_SECTIONS_KEY, JSON.stringify(['label-validations']));

      FilterSidebar.restoreFolds(root);

      expect(sectionToggle('label-validations').getAttribute('aria-expanded')).toBe('false');
      expect(sectionBody('label-validations').hidden).toBe(true);
      expect(sectionAction('label-validations').hidden).toBe(true);
      expect(summary('label-validations')).toBe('labelmap:section-summary {"count":1,"total":2}');
      expect(sectionBody('label-type').hidden).toBe(false);

      // Nothing is bound yet, and building the controller afterwards leaves the folds as restored.
      sectionToggle('label-type').click();
      expect(sectionBody('label-type').hidden).toBe(false);
      build();
      expect(sectionBody('label-validations').hidden).toBe(true);
      expect(sectionBody('label-type').hidden).toBe(false);
    });

    it('tells the host about a fold, and never as a filter change', () => {
      build();
      sectionToggle('label-type').click();
      sectionToggle('label-type').click();

      expect(sectionToggles).toEqual([
        { section: 'label-type', expanded: false },
        { section: 'label-type', expanded: true },
      ]);
      expect(changes).toEqual([]);
    });

    it('works for a host that does not listen for folds', () => {
      const sidebar = new FilterSidebar(root, { onChange: () => {} });
      sidebar.enable();

      expect(() => sectionToggle('severity').click()).not.toThrow();
      expect(sectionBody('severity').hidden).toBe(true);
    });

    it('leaves the filters as they were', () => {
      const sidebar = build();
      typeBox('Obstacle').click();
      const before = sidebar.getState();
      sectionToggle('label-type').click();

      expect(sidebar.getState()).toEqual(before);
    });

    it('says nothing beside a heading whose section is fully selected', () => {
      build();

      expect(summary('severity')).toBe('');
      expect(summary('label-type')).toBe('');
    });

    it('says how much is selected as soon as that is not everything, on arrival too', () => {
      build();

      // "Validated incorrect" starts off in the fixture, as it does on the map.
      expect(summary('label-validations')).toBe('labelmap:section-summary {"count":1,"total":2}');
    });

    it('keeps the summary in step with options, severities, "Only" and the section action', () => {
      build();

      typeBox('Obstacle').click();
      expect(summary('label-type')).toBe('labelmap:section-summary {"count":2,"total":3}');

      sevBtn(2).click();
      expect(summary('severity')).toBe('labelmap:section-summary {"count":3,"total":4}');

      onlyBtn('severity', '1').click();
      expect(summary('severity')).toBe('labelmap:section-summary {"count":1,"total":4}');

      sectionAction('label-type').click();
      expect(summary('label-type')).toBe('');

      sectionAction('label-type').click();
      expect(summary('label-type')).toBe('labelmap:section-summary {"count":0,"total":3}');
    });

    it('counts a type that a tag turned back on, and the tag with it', () => {
      build();
      typeBox('Obstacle').click();
      tagPill('Obstacle').click();

      expect(summary('label-type')).toBe('labelmap:section-summary-tags {"count":1}');
    });

    it('counts the tags narrowing a section, which a checked row alone would hide', () => {
      const sidebar = build();
      tagPill('CurbRamp').click();
      // Every type is still on, so the tags are the whole of what the folded heading has to say.
      expect(summary('label-type')).toBe('labelmap:section-summary-tags {"count":1}');

      typeBox('Obstacle').click();
      expect(summary('label-type'))
        .toBe('labelmap:section-summary {"count":2,"total":3} · labelmap:section-summary-tags {"count":1}');

      sidebar.clearAllTags();
      expect(summary('label-type')).toBe('labelmap:section-summary {"count":2,"total":3}');

      sidebar.applyTags([{ labelType: 'CurbRamp', tag: 'curbramp-tag' }]);
      expect(summary('label-type'))
        .toBe('labelmap:section-summary {"count":2,"total":3} · labelmap:section-summary-tags {"count":1}');
      sidebar.clearTags('CurbRamp');
      expect(summary('label-type')).toBe('labelmap:section-summary {"count":2,"total":3}');
    });

    it('keeps the summary current while the section is folded and the host sets it', () => {
      const sidebar = build();
      sectionToggle('label-type').click();
      sidebar.setSection('label-type', (type) => type === 'CurbRamp');

      expect(summary('label-type')).toBe('labelmap:section-summary {"count":1,"total":3}');
    });
  });

  describe('applyTags', () => {
    it('activates the pill, opens its drawer, and marks the type partially filtered', () => {
      const sidebar = build();
      sidebar.applyTags([{ labelType: 'CurbRamp', tag: 'curbramp-tag' }]);

      expect(tagPill('CurbRamp').classList.contains('tag-pill--active')).toBe(true);
      expect(typeBox('CurbRamp').classList.contains('checkbox--partial')).toBe(true);
      const item = tagPill('CurbRamp').closest('.filter-sidebar__item');
      expect(item.querySelector('.filter-sidebar__tag-pills').hidden).toBe(false);
      expect(item.querySelector('.filter-sidebar__tag-toggle').getAttribute('aria-expanded')).toBe('true');
    });

    it('skips pills whose label type is unchecked, rather than implying the type on', () => {
      const sidebar = build();
      typeBox('Obstacle').click();

      sidebar.applyTags([{ labelType: 'Obstacle', tag: 'obstacle-tag' }]);

      expect(tagPill('Obstacle').classList.contains('tag-pill--active')).toBe(false);
      expect(typeBox('Obstacle').checked).toBe(false);
      expect(sidebar.getState().tags.Obstacle).toEqual([]);
    });

    it('activates a tag name only on the type it was paired with', () => {
      // The same name on two types: activating one must leave the other's pill alone.
      tagPill('Obstacle').dataset.tag = 'curbramp-tag';
      const sidebar = build();

      sidebar.applyTags([{ labelType: 'CurbRamp', tag: 'curbramp-tag' }]);

      expect(tagPill('CurbRamp').classList.contains('tag-pill--active')).toBe(true);
      expect(tagPill('Obstacle').classList.contains('tag-pill--active')).toBe(false);
      expect(sidebar.getState().tags.Obstacle).toEqual([]);
    });

    it('takes several tags for one type, activating whichever it renders', () => {
      const sidebar = build();
      sidebar.applyTags([{ labelType: 'CurbRamp', tag: 'gone-tag' }, { labelType: 'CurbRamp', tag: 'curbramp-tag' }]);

      expect(sidebar.getState().tags.CurbRamp).toEqual(['curbramp-tag']);
    });

    it('does not fire onChange', () => {
      build().applyTags([
        { labelType: 'CurbRamp', tag: 'curbramp-tag' },
        { labelType: 'Obstacle', tag: 'obstacle-tag' },
      ]);

      expect(changes).toEqual([]);
    });

    it('handles tag names that need CSS escaping in the selector', () => {
      // Real tag names can carry a colon (e.g. "parallel lines:yes"), which would break a raw selector.
      tagPill('CurbRamp').dataset.tag = 'parallel lines:yes';
      const sidebar = build();

      sidebar.applyTags([{ labelType: 'CurbRamp', tag: 'parallel lines:yes' }]);

      expect(tagPill('CurbRamp').classList.contains('tag-pill--active')).toBe(true);
    });
  });
});
