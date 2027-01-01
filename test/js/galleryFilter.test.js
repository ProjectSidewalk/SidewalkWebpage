/**
 * Tests for GalleryFilter (frontend/js/gallery/filter/GalleryFilter.js, issue #4585).
 *
 * GalleryFilter is Gallery's adapter for the shared FilterSidebar: it turns the sidebar's state into a card
 * query — the URL the page can be reloaded from, the refetch, and the tracker events — and keeps the severity block
 * in step with the selected label type. These tests pin that translation, since a wrong query param shows the wrong
 * cards without anything looking broken.
 */

import { loadModules, mockModule } from './loader.js';
import { fakeTracker } from './fakes.js';

const i18next = { t: (key) => key };
mockModule('i18next', () => ({ default: i18next }));

// GalleryFilter is the page's only writer of the address bar, so it reads the open label off LabelDetail to carry
// the ?labelId= deep link through its rewrite (#5446).
mockModule('frontend/js/common/label-detail/LabelDetail.js', () => ({
  LabelDetail: {
    urlLabelId: () => parseInt(new URLSearchParams(window.location.search).get('labelId'), 10) || null,
  },
}));

const LABEL_TYPES = ['CurbRamp', 'Crosswalk', 'Obstacle', 'NoSidewalk'];
const VALIDATIONS = ['correct', 'incorrect', 'unsure', 'unvalidated'];
const DEFAULT_VALIDATIONS = ['correct', 'unsure', 'unvalidated'];

/** Builds the sidebar markup Gallery renders: label types, severity toggles, validations. */
function buildFixture() {
  const typeRows = LABEL_TYPES.map((type) => `
        <li class="filter-sidebar__item filter-sidebar__item--expandable">
          <div class="filter-sidebar__item-row">
            <input type="checkbox" id="${type}-checkbox" class="filter-sidebar__checkbox" checked
                   data-filter-type="label-type">
            <label class="filter-sidebar__item-label" for="${type}-checkbox">
              <span class="filter-sidebar__item-name">${type}</span>
            </label>
            <button type="button" class="filter-sidebar__only" data-section="label-type" data-value="${type}">
              Only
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
            <img class="severity-button__icon" src="sev-${severity}-negative-filled.svg"
                 data-selected-src="sev-${severity}-negative-filled.svg"
                 data-unselected-src="sev-${severity}-negative.svg" alt="">
            <span class="severity-button__label">level ${severity}</span>
          </button>
          <button type="button" class="filter-sidebar__only" data-section="severity" data-value="${severity}">
            Only
          </button>
        </div>`).join('');

  const validationRows = VALIDATIONS.map((option) => `
        <li class="filter-sidebar__item">
          <input type="checkbox" id="${option}" class="filter-sidebar__checkbox"
                 ${DEFAULT_VALIDATIONS.includes(option) ? 'checked' : ''} data-filter-type="label-validations">
          <label class="filter-sidebar__item-label" for="${option}">
            <span class="filter-sidebar__item-name">${option}</span>
          </label>
          <button type="button" class="filter-sidebar__only" data-section="label-validations" data-value="${option}">
            Only
          </button>
        </li>`).join('');

  // The header sits outside #card-filter, as on the page: the loading class must not reach the disclosure.
  document.body.innerHTML = `
      <div class="gallery-filter-header">
        <h2 id="filter-header">Filter By</h2>
        <button type="button" id="clear-filters" class="button button--tiny button--secondary" hidden>
          <span aria-hidden="true">&#10006;</span><span>Clear Filters</span>
        </button>
      </div>
      <div id="card-filter">
        <section class="filter-sidebar__section" data-filter-section="severity">
          <div class="filter-sidebar__heading-row">
            <h3 class="filter-sidebar__heading ps-disclosure__heading">
              <button type="button" class="ps-disclosure filter-sidebar__section-toggle" aria-expanded="true"
                      aria-controls="filter-sidebar-severity-body" data-section="severity">
                <img class="ps-disclosure__chevron" src="open.svg" data-down-src="folded.svg" data-up-src="open.svg"
                     alt="">
                <span class="filter-sidebar__heading-text" data-i18n="common:severity">Severity</span>
                <span class="ps-disclosure__hint filter-sidebar__section-summary"></span>
              </button>
            </h3>
            <button type="button" class="filter-sidebar__deselect-all" data-section="severity">Deselect all</button>
          </div>
          <div class="filter-sidebar__section-body" id="filter-sidebar-severity-body">
            <div class="filter-sidebar__severity-toggles">${severityCells}</div>
          </div>
        </section>
        <section class="filter-sidebar__section" data-filter-section="label-type">
          <div class="filter-sidebar__heading-row">
            <h3 class="filter-sidebar__heading">Label Type</h3>
            <button type="button" class="filter-sidebar__deselect-all" data-section="label-type">Deselect all</button>
          </div>
          <ul class="filter-sidebar__list">${typeRows}</ul>
        </section>
        <section class="filter-sidebar__section" data-filter-section="validations">
          <div class="filter-sidebar__heading-row">
            <h3 class="filter-sidebar__heading">Validations</h3>
            <button type="button" class="filter-sidebar__deselect-all" data-section="label-validations">
              Select all
            </button>
          </div>
          <ul class="filter-sidebar__list">${validationRows}</ul>
        </section>
      </div>`;
}

describe('GalleryFilter', () => {
  let GalleryFilter;
  let filter;
  /** @type {{push: import('vitest').Mock}} */
  let tracker;
  /** @type {import('vitest').Mock} What the filter tells to refetch the cards. */
  let onUpdate;
  /** @type {import('vitest').Mock} What the filter tells to start over in a new order. */
  let onRestart;

  /** @returns {string} The path + query the page has pushed to the address bar. */
  const currentUrl = () => window.location.pathname + window.location.search;
  /** @returns {HTMLInputElement} A label type's checkbox. */
  const typeBox = (type) => document.querySelector(`#${type}-checkbox`);
  /** @returns {HTMLElement} A label type's single tag pill. */
  const tagPill = (type) => document.querySelector(`.tag-pill[data-label-type="${type}"]`);
  /** @returns {HTMLElement} A severity toggle. */
  const sevBtn = (severity) => document.querySelector(`.severity-button[data-severity="${severity}"]`);
  /** @returns {HTMLElement} The severity section. */
  const severitySection = () => document.querySelector('[data-filter-section="severity"]');
  /** @returns {HTMLElement} The clear-filters button. */
  const clearBtn = () => document.getElementById('clear-filters');

  /**
     * Builds the filter over the fixture.
     * @param {object} [initialFilters] Overrides for the filters the server parsed out of the URL.
     * @returns {GalleryFilter} The filter under test.
     */
  function build(initialFilters = {}, sortSelect = null) {
    buildFixture();
    const built = new GalleryFilter(document.getElementById('card-filter'), clearBtn(), sortSelect, {
      regionIds: [], aiValidationOptions: [], defaultValidationOptions: DEFAULT_VALIDATIONS, ...initialFilters,
    }, tracker);
    built.onUpdate(onUpdate);
    built.onRestart(onRestart);
    return built;
  }

  beforeAll(async () => {
    Object.assign(i18next, { t: (key) => key, language: 'en' });
    ({ GalleryFilter } = await loadModules('frontend/js/gallery/filter/GalleryFilter.js'));
  });

  beforeEach(() => {
    window.history.replaceState({}, '', '/gallery');
    // Before the filter is built: it folds the sections storage names as it starts.
    localStorage.clear();
    tracker = fakeTracker();
    onUpdate = vi.fn();
    onRestart = vi.fn();
    filter = build();
  });

  describe('the card query', () => {
    it('leaves the URL bare while every filter is at its default', () => {
      expect(currentUrl()).toBe('/gallery');
      expect(clearBtn().hidden).toBe(true);
      expect(filter.getStatus().currentLabelTypes).toEqual(LABEL_TYPES);
    });

    it('names the types that are left once the selection narrows, and refetches the cards', () => {
      typeBox('NoSidewalk').click();

      expect(currentUrl()).toBe('/gallery?labelType=CurbRamp,Crosswalk,Obstacle');
      expect(filter.getStatus().currentLabelTypes).toEqual(['CurbRamp', 'Crosswalk', 'Obstacle']);
      expect(onUpdate).toHaveBeenCalled();
      expect(clearBtn().hidden).toBe(false);
    });

    it('carries a ?labelId= deep link through the rewrite, and through a filter change', () => {
      // The rewrite used to drop it before ExpandedView could read it, so every shared deep link opened the
      // plain grid (#5446). The filter is constructed here with the param already in the URL, as on a load.
      window.history.replaceState({}, '', '/gallery?labelId=123');
      build();
      expect(currentUrl()).toBe('/gallery?labelId=123');

      typeBox('NoSidewalk').click();
      expect(currentUrl()).toBe('/gallery?labelType=CurbRamp,Crosswalk,Obstacle&labelId=123');
    });

    it('runs with no sidebar in the page at all, still writing the URL', () => {
      // Review-list mode renders neither the sidebar nor the reset (#5444), but this class still owns the
      // address bar, so it has to construct and keep working against nothing.
      window.history.replaceState({}, '', '/gallery?labelIds=5,6&labelId=6');
      buildFixture();
      const filter = new GalleryFilter(null, null, null, {
        regionIds: [], aiValidationOptions: [], defaultValidationOptions: DEFAULT_VALIDATIONS, labelIds: [5, 6],
      }, tracker);

      expect(currentUrl()).toBe('/gallery?labelIds=5,6&labelId=6');
      expect(filter.getStatus().currentLabelTypes).toEqual([]);
    });

    it('with no sidebar and no list, answers the empty defaults and writes a bare URL', () => {
      // The class promises every method is safe with nothing to read, so a caller never has to check first.
      document.body.innerHTML = '';
      const filter = new GalleryFilter(null, null, null, {
        regionIds: [], aiValidationOptions: [], defaultValidationOptions: DEFAULT_VALIDATIONS,
      }, tracker);
      filter.onUpdate(onUpdate);
      filter.clearFilters();
      filter.update();

      expect(currentUrl()).toBe('/gallery');
      expect(onUpdate).toHaveBeenCalledTimes(1);
      expect(filter.getStatus().currentLabelTypes).toEqual([]);
      expect(filter.getAppliedSeverities()).toEqual([]);
      expect(filter.getAppliedValidationOptions()).toEqual([]);
      expect(filter.getAppliedTagsByType()).toEqual({});
    });

    it('does not treat a deep link as a filter worth offering to clear', () => {
      window.history.replaceState({}, '', '/gallery?labelId=123');
      build();

      expect(clearBtn().hidden).toBe(true);
    });

    it('goes back to a bare URL when every type is checked again', () => {
      typeBox('NoSidewalk').click();
      typeBox('NoSidewalk').click();

      expect(currentUrl()).toBe('/gallery');
    });

    it('narrows to one type on "Only"', () => {
      document.querySelector('.filter-sidebar__only[data-section="label-type"][data-value="Obstacle"]').click();

      expect(currentUrl()).toBe('/gallery?labelType=Obstacle');
    });

    it('keeps each type\'s tags to itself, and lists them all in the URL', () => {
      tagPill('Obstacle').click();
      tagPill('CurbRamp').click();

      expect(filter.getAppliedTagsByType()).toEqual({
        CurbRamp: ['curbramp-tag'], Crosswalk: [], Obstacle: ['obstacle-tag'], NoSidewalk: [],
      });
      expect(filter.getAppliedTagNames()).toEqual(['curbramp-tag', 'obstacle-tag']);
      // One occurrence per tag, so a tag name is free to contain a comma (#4783).
      expect(currentUrl()).toBe('/gallery?tags=curbramp-tag&tags=obstacle-tag');
    });

    it('leaves a colon inside a tag name literal rather than percent-encoding it (#4782)', () => {
      // Real tag shape: the "cycle lane: ..." family carries a colon in the name itself.
      tagPill('CurbRamp').dataset.tag = 'cycle lane: faded paint';
      tagPill('CurbRamp').click();

      expect(currentUrl()).toBe('/gallery?tags=cycle+lane:+faded+paint');
    });

    it('keeps a comma inside a tag name out of the separator position (#4783)', () => {
      tagPill('CurbRamp').dataset.tag = 'yellow box, accessibility features not visible';
      tagPill('CurbRamp').click();
      tagPill('Obstacle').click();

      const tags = new URLSearchParams(window.location.search).getAll('tags');
      expect(tags).toEqual(['yellow box, accessibility features not visible', 'obstacle-tag']);
    });

    it('lists the severities that are left, with "null" for the N/A bucket', () => {
      sevBtn(0).click();

      expect(filter.getAppliedSeverities()).toEqual(['1', '2', '3']);
      expect(currentUrl()).toBe('/gallery?severities=1,2,3');
    });

    it('reports validation options sorted, and only once they leave the default', () => {
      expect(filter.getAppliedValidationOptions()).toEqual(DEFAULT_VALIDATIONS);
      expect(currentUrl()).toBe('/gallery');

      document.querySelector('#incorrect').click();

      expect(currentUrl()).toBe('/gallery?validationOptions=correct,incorrect,unsure,unvalidated');
    });

    it('keeps reporting the filters that have no UI of their own', () => {
      filter = build({ regionIds: [7, 9], aiValidationOptions: ['correct'] });

      expect(currentUrl()).toBe('/gallery?regions=7,9&aiValidationOptions=correct');
    });
  });

  describe('the severity block', () => {
    /** Leaves only the named types checked. */
    const selectOnly = (...types) => LABEL_TYPES.filter((t) => !types.includes(t)).forEach((t) => typeBox(t).click());

    it('disappears when nothing selected carries a rating', () => {
      selectOnly('NoSidewalk');

      expect(severitySection().hidden).toBe(true);
    });

    it('reads as "Quality" when every rated type reads that way, with those smileys and level names', () => {
      selectOnly('CurbRamp', 'Crosswalk');

      const heading = severitySection().querySelector('.filter-sidebar__heading-text');
      expect(heading.textContent).toBe('common:quality');
      expect(heading.dataset.i18n).toBe('common:quality');
      // The heading keeps the button that folds the section (#6150): only the words inside it changed.
      expect(severitySection().querySelector('.filter-sidebar__heading > .filter-sidebar__section-toggle'))
        .not.toBeNull();
      expect(sevBtn(3).querySelector('.severity-button__label').textContent).toBe('common:bad');
      expect(sevBtn(3).querySelector('.severity-button__icon').src).toContain('sev-3-positive-filled.svg');
    });

    it('falls back to the neutral wording when the selection mixes directions', () => {
      selectOnly('CurbRamp', 'Obstacle');

      expect(severitySection().hidden).toBe(false);
      expect(severitySection().querySelector('.filter-sidebar__heading-text').textContent).toBe('common:severity');
      expect(sevBtn(3).querySelector('.severity-button__label').textContent).toBe('common:high');
      expect(sevBtn(3).querySelector('.severity-button__icon').src).toContain('sev-3-negative-filled.svg');
    });

    it('ignores the types with no rating when deciding which way to read', () => {
      selectOnly('CurbRamp', 'NoSidewalk');

      expect(severitySection().hidden).toBe(false);
      expect(severitySection().querySelector('.filter-sidebar__heading-text').textContent).toBe('common:quality');
    });

    it('leaves a deselected toggle looking deselected when the icon set changes', () => {
      sevBtn(2).click();
      selectOnly('CurbRamp');

      expect(sevBtn(2).querySelector('.severity-button__icon').src).toContain('sev-2-positive.svg');
    });
  });

  describe('logging', () => {
    it('logs each kind of filter interaction under its section\'s event name', () => {
      typeBox('Obstacle').click();
      expect(tracker.push).toHaveBeenCalledWith('LabelTypeUnapply', null, { Label_Type: 'Obstacle' });

      sevBtn(0).click();
      expect(tracker.push).toHaveBeenCalledWith('SeverityUnapply', null, { Severity: 'null' });

      document.querySelector('#incorrect').click();
      expect(tracker.push)
        .toHaveBeenCalledWith('ValidationOptionApply', null, { ValidationOption: 'incorrect' });

      tagPill('Obstacle').click();
      expect(tracker.push)
        .toHaveBeenCalledWith('TagApply', null, { Tag: 'obstacle-tag', Label_Type: 'Obstacle' });
    });

    it('logs taking a tag or a validation option back off as an unapply', () => {
      tagPill('Obstacle').click();
      tagPill('Obstacle').click();
      expect(tracker.push)
        .toHaveBeenCalledWith('TagUnapply', null, { Tag: 'obstacle-tag', Label_Type: 'Obstacle' });

      document.querySelector('#correct').click();
      expect(tracker.push)
        .toHaveBeenCalledWith('ValidationOptionUnapply', null, { ValidationOption: 'correct' });
    });

    it('logs the batch actions the shared sidebar adds', () => {
      document.querySelector('.filter-sidebar__only[data-section="severity"][data-value="2"]').click();
      expect(tracker.push).toHaveBeenCalledWith('SeverityOnly', null, { Severity: '2' });

      document.querySelector('.filter-sidebar__deselect-all[data-section="label-validations"]').click();
      expect(tracker.push).toHaveBeenCalledWith('ValidationOptionSelectAll');

      document.querySelector('.filter-sidebar__deselect-all[data-section="label-type"]').click();
      expect(tracker.push).toHaveBeenCalledWith('LabelTypeDeselectAll');
    });

    it('logs a section folded and unfolded by its heading, without refetching the cards (#6150)', () => {
      onUpdate.mockClear();
      const toggle = /** @type {HTMLElement} */ (document.querySelector('.filter-sidebar__section-toggle'));

      toggle.click();
      expect(tracker.push).toHaveBeenLastCalledWith('FilterSectionCollapse', null, { Section: 'severity' });
      toggle.click();
      expect(tracker.push).toHaveBeenLastCalledWith('FilterSectionExpand', null, { Section: 'severity' });

      expect(onUpdate).not.toHaveBeenCalled();
    });
  });

  describe('clearing', () => {
    it('puts every filter back to its default', () => {
      typeBox('Obstacle').click();
      tagPill('CurbRamp').click();
      sevBtn(1).click();
      document.querySelector('#unsure').click();
      expect(currentUrl()).not.toBe('/gallery');

      clearBtn().click();

      expect(filter.getStatus().currentLabelTypes).toEqual(LABEL_TYPES);
      expect(filter.getAppliedSeverities()).toEqual(['null', '1', '2', '3']);
      expect(filter.getAppliedValidationOptions()).toEqual(DEFAULT_VALIDATIONS);
      expect(filter.getAppliedTagNames()).toEqual([]);
      expect(currentUrl()).toBe('/gallery');
      expect(clearBtn().hidden).toBe(true);
    });
  });

  describe('loading state', () => {
    it('blocks and restores interaction while cards load', () => {
      filter.disable();
      expect(document.getElementById('card-filter').classList.contains('filter-sidebar--loading')).toBe(true);
      expect(typeBox('Obstacle').disabled).toBe(true);
      // Outside the sidebar, so the loading class can't reach it.
      expect(clearBtn().disabled).toBe(true);

      filter.enable();

      expect(document.getElementById('card-filter').classList.contains('filter-sidebar--loading')).toBe(false);
      expect(typeBox('Obstacle').disabled).toBe(false);
      expect(clearBtn().disabled).toBe(false);
    });
  });

  // The admin's "Sort by" (#2705): an order, not a filter, so it rides in the URL and the card query without
  // counting as a filter — the reset neither appears for it nor touches it.
  describe('the sort select', () => {
    /** @returns {HTMLSelectElement} The sort select. */
    const sortSelect = () => document.getElementById('gallery-sort');

    /**
         * Builds the filter over the fixture plus the admin's sort select and footer, as the page renders them.
         * @returns {GalleryFilter} The filter under test.
         */
    function buildAsAdmin() {
      buildFixture();
      document.body.insertAdjacentHTML('afterbegin', `
              <div class="gallery-sort">
                <label for="gallery-sort">Sort By</label>
                <select id="gallery-sort" class="ps-select">
                  <option value="random" selected>Random</option>
                  <option value="newest">Newest first</option>
                  <option value="most_severe">Most severe first</option>
                  <option value="most_disputed">Most disputed first</option>
                </select>
                <p id="gallery-sort-note" class="gallery-sort__note" aria-live="polite"></p>
              </div>`);
      document.body.insertAdjacentHTML('beforeend', '<div id="gallery-footer">gallery:cards</div>');
      const built = new GalleryFilter(document.getElementById('card-filter'), clearBtn(), sortSelect(), {
        regionIds: [], aiValidationOptions: [], defaultValidationOptions: DEFAULT_VALIDATIONS,
      }, tracker);
      built.onUpdate(onUpdate);
      built.onRestart(onRestart);
      return built;
    }

    /** Picks an option the way a user would, so the change event fires. */
    function choose(value) {
      sortSelect().value = value;
      sortSelect().dispatchEvent(new Event('change'));
    }

    beforeEach(() => {
      Object.assign(i18next, { t: (key, opts) => (opts ? `${key}:${JSON.stringify(opts)}` : key), language: 'en' });
      filter = buildAsAdmin();
    });

    it('answers random with no select at all, as for everyone but an admin', () => {
      expect(build().getSort()).toBe('random');
    });

    it('puts a chosen order in the URL, logs it, and refetches in that order', () => {
      choose('most_severe');

      expect(filter.getSort()).toBe('most_severe');
      expect(currentUrl()).toBe('/gallery?sort=most_severe');
      expect(tracker.push).toHaveBeenCalledWith('SortApply', null, { Sort: 'most_severe' });
      expect(onRestart).toHaveBeenCalled();
      expect(onUpdate).not.toHaveBeenCalled();
    });

    it('leaves the reset hidden for a sort alone, and does not reset the sort', () => {
      choose('newest');
      expect(clearBtn().hidden).toBe(true);

      typeBox('Obstacle').click();
      expect(clearBtn().hidden).toBe(false);
      expect(currentUrl()).toBe('/gallery?labelType=CurbRamp,Crosswalk,NoSidewalk&sort=newest');

      clearBtn().click();
      expect(filter.getSort()).toBe('newest');
      expect(currentUrl()).toBe('/gallery?sort=newest');
      expect(clearBtn().hidden).toBe(true);
    });

    it('drops the param again for the random default', () => {
      choose('newest');
      choose('random');
      expect(currentUrl()).toBe('/gallery');
    });

    it('restates the footer for the order', () => {
      choose('most_severe');
      expect(document.getElementById('gallery-footer').textContent)
        .toBe('gallery:cards-sorted:{"sort":"gallery:sort-most-severe"}');

      choose('random');
      expect(document.getElementById('gallery-footer').textContent).toBe('gallery:cards');
    });

    it('is blocked and restored with the filters while cards load', () => {
      filter.disable();
      expect(sortSelect().disabled).toBe(true);
      filter.enable();
      expect(sortSelect().disabled).toBe(false);
    });

    // The choice stays (greying it out would have to rewrite the URL under the admin); the page says what it is
    // really showing instead.
    describe('when the filters leave the sort nothing to rank', () => {
      /** @returns {HTMLElement} The note under the select. */
      const note = () => document.getElementById('gallery-sort-note');
      /** @returns {string} The footer's text. */
      const footer = () => document.getElementById('gallery-footer').textContent;

      it('says so under the select and in the footer, and keeps the sort', () => {
        choose('most_disputed');
        expect(note().textContent).toBe('');

        // Validations default to correct + unvalidated; "Only" on unvalidated leaves nothing with a vote.
        document.querySelector('.filter-sidebar__only[data-section="label-validations"][data-value="unvalidated"]')
          .click();

        expect(note().textContent).toBe('gallery:sort-moot-no-validated');
        expect(footer()).toBe('gallery:cards-sorted-moot:{"sort":"gallery:sort-most-disputed"}');
        expect(filter.getSort()).toBe('most_disputed');
        expect(currentUrl()).toBe('/gallery?validationOptions=unvalidated&sort=most_disputed');
      });

      it('clears the note once a filter gives the sort something to rank again', () => {
        choose('most_disputed');
        document.querySelector('.filter-sidebar__only[data-section="label-validations"][data-value="unvalidated"]')
          .click();
        expect(note().textContent).not.toBe('');

        document.querySelector('#unsure').click();

        expect(note().textContent).toBe('');
        expect(footer()).toBe('gallery:cards-sorted:{"sort":"gallery:sort-most-disputed"}');
      });

      it('calls a severity sort moot once only one level, or no rated type, is left', () => {
        choose('most_severe');
        document.querySelector('.filter-sidebar__only[data-section="severity"][data-value="3"]').click();
        expect(note().textContent).toBe('gallery:sort-moot-one-severity');

        sevBtn(1).click();
        expect(note().textContent).toBe('');

        // Only NoSidewalk, which carries no rating, so the severity block itself hides.
        document.querySelector('.filter-sidebar__only[data-section="label-type"][data-value="NoSidewalk"]')
          .click();
        expect(note().textContent).toBe('gallery:sort-moot-no-rated-type');
      });

      it('is settled on construction, for a page opened with such a URL', () => {
        filter = buildAsAdmin();
        sortSelect().value = 'most_disputed';
        document.querySelector('.filter-sidebar__only[data-section="label-validations"][data-value="unvalidated"]')
          .click();
        filter = new GalleryFilter(document.getElementById('card-filter'), clearBtn(), sortSelect(), {
          regionIds: [], aiValidationOptions: [], defaultValidationOptions: DEFAULT_VALIDATIONS,
        }, tracker);
        expect(note().textContent).toBe('gallery:sort-moot-no-validated');
      });
    });

    // A keyboard user steps a closed select with the arrow keys, and each step fires a change and so a load
    // that disables the select; disabling the focused element drops focus to the body.
    it('hands focus back to the select after the load it started', () => {
      sortSelect().focus();
      expect(document.activeElement).toBe(sortSelect());
      onRestart.mockImplementation(() => filter.disable());

      choose('newest');
      // A browser drops focus to the body the moment the focused element is disabled; jsdom leaves it (and
      // won't blur a disabled element), so that is played by hand. What is pinned is the hand-back, which
      // the browser does not do on its own.
      document.body.tabIndex = -1;
      document.body.focus();
      expect(document.activeElement).toBe(document.body);

      filter.enable();
      expect(document.activeElement).toBe(sortSelect());
      document.body.removeAttribute('tabindex');
    });

    it('does not take focus back from somewhere the admin moved it during the load', () => {
      sortSelect().focus();
      onRestart.mockImplementation(() => filter.disable());
      choose('newest');
      const elsewhere = document.querySelector('.filter-sidebar__deselect-all');
      elsewhere.focus();

      filter.enable();
      expect(document.activeElement).toBe(elsewhere);
    });

    it('leaves focus where it was when the select did not have it', () => {
      typeBox('Obstacle').focus();
      filter.disable();
      filter.enable();
      expect(document.activeElement).not.toBe(sortSelect());
    });
  });

  // The admin block's "Placed by" and "Include low-quality users" (#6105). Like the sort, neither is a filter: each
  // rides in the URL when it isn't the default, starts the cards over, and is left alone by the reset.
  describe('the source select and the low-quality checkbox', () => {
    /** @returns {HTMLSelectElement} The source select. */
    const sourceSelect = () => document.getElementById('gallery-source');
    /** @returns {HTMLInputElement} The low-quality checkbox. */
    const lowQualityBox = () => document.getElementById('gallery-include-low-quality');
    const SOURCE_DEFAULTS = { source: 'all', defaultSource: 'all', includeLowQuality: false };

    /**
     * Builds the filter over the fixture plus the admin block's source select and checkbox, as the page renders them.
     * @param {object} [initialFilters] - Overrides for the filters the server parsed out of the URL.
     * @returns {GalleryFilter} The filter under test.
     */
    function buildAsAdmin(initialFilters = {}) {
      buildFixture();
      document.body.insertAdjacentHTML('afterbegin', `
              <select id="gallery-source" class="ps-select">
                <option value="all" selected>All</option>
                <option value="ai">AI</option>
                <option value="human">People</option>
              </select>
              <input type="checkbox" id="gallery-include-low-quality">`);
      const built = new GalleryFilter(document.getElementById('card-filter'), clearBtn(), null, {
        regionIds: [], aiValidationOptions: [], defaultValidationOptions: DEFAULT_VALIDATIONS, ...SOURCE_DEFAULTS,
        ...initialFilters,
      }, tracker, { sourceSelect: sourceSelect(), lowQualityBox: lowQualityBox() });
      built.onUpdate(onUpdate);
      built.onRestart(onRestart);
      return built;
    }

    /** Picks a source the way a user would, so the change event fires. */
    function chooseSource(value) {
      sourceSelect().value = value;
      sourceSelect().dispatchEvent(new Event('change'));
    }

    beforeEach(() => {
      filter = buildAsAdmin();
    });

    it('puts a chosen source in the URL, logs it, and starts the cards over', () => {
      chooseSource('ai');

      expect(filter.getSource()).toBe('ai');
      expect(currentUrl()).toBe('/gallery?source=ai');
      expect(tracker.push).toHaveBeenCalledWith('SourceApply', null, { Source: 'ai' });
      expect(onRestart).toHaveBeenCalled();
      expect(onUpdate).not.toHaveBeenCalled();

      chooseSource('all');
      expect(currentUrl()).toBe('/gallery');
    });

    it('puts the low-quality override in the URL while it is on, logs both ways, and starts the cards over', () => {
      lowQualityBox().click();
      expect(filter.getIncludeLowQuality()).toBe(true);
      expect(currentUrl()).toBe('/gallery?includeLowQuality=true');
      expect(tracker.push).toHaveBeenCalledWith('IncludeLowQualityApply');
      expect(onRestart).toHaveBeenCalledTimes(1);

      lowQualityBox().click();
      expect(currentUrl()).toBe('/gallery');
      expect(tracker.push).toHaveBeenCalledWith('IncludeLowQualityUnapply');
      expect(onRestart).toHaveBeenCalledTimes(2);
    });

    it('keeps a ?source= from the URL with no widget at all, as for everyone but an admin', () => {
      window.history.replaceState({}, '', '/gallery?source=ai&includeLowQuality=true');
      // What the server hands a non-admin for that link: the source kept, the override refused.
      filter = build({ ...SOURCE_DEFAULTS, source: 'ai' });

      expect(filter.getSource()).toBe('ai');
      expect(filter.getIncludeLowQuality()).toBe(false);
      expect(currentUrl()).toBe('/gallery?source=ai');
    });

    it('leaves the reset hidden for them, and is not reset by it', () => {
      chooseSource('human');
      lowQualityBox().click();
      expect(clearBtn().hidden).toBe(true);

      typeBox('Obstacle').click();
      clearBtn().click();

      expect(sourceSelect().value).toBe('human');
      expect(lowQualityBox().checked).toBe(true);
      expect(currentUrl()).toBe('/gallery?source=human&includeLowQuality=true');
    });

    it('is blocked and restored with the filters while cards load', () => {
      filter.disable();
      expect(sourceSelect().disabled).toBe(true);
      expect(lowQualityBox().disabled).toBe(true);
      filter.enable();
      expect(sourceSelect().disabled).toBe(false);
      expect(lowQualityBox().disabled).toBe(false);
    });

    // As for the sort: disabling the focused control drops focus to the body, which jsdom has to be told by hand.
    it.each([
      ['the source select', () => sourceSelect(), () => chooseSource('ai')],
      ['the low-quality checkbox', () => lowQualityBox(), () => lowQualityBox().click()],
    ])('hands focus back to %s after the load it started', (_name, control, act) => {
      control().focus();
      onRestart.mockImplementation(() => filter.disable());
      act();
      document.body.tabIndex = -1;
      document.body.focus();

      filter.enable();
      expect(document.activeElement).toBe(control());
      document.body.removeAttribute('tabindex');
    });

    // Guard: the server ignores both in list mode, so the address bar must not claim them.
    it('writes neither in review-list mode', () => {
      window.history.replaceState({}, '', '/gallery?labelIds=5,6&source=ai&includeLowQuality=true');
      buildFixture();
      new GalleryFilter(null, null, null, {
        regionIds: [], aiValidationOptions: [], defaultValidationOptions: DEFAULT_VALIDATIONS, labelIds: [5, 6],
        ...SOURCE_DEFAULTS, source: 'ai', includeLowQuality: true,
      }, tracker);

      expect(currentUrl()).toBe('/gallery?labelIds=5,6');
    });
  });

  describe('rapid validation (#6242)', () => {
    const LINK = { labelIds: [], rapidValidation: true };

    it('stays in the URL through the first rewrite and a filter change, without offering a reset', () => {
      window.history.replaceState({}, '', '/gallery?rapidValidation=true');
      filter = build(LINK);
      expect(currentUrl()).toBe('/gallery?rapidValidation=true');
      expect(clearBtn().hidden).toBe(true);

      typeBox('Obstacle').click();
      expect(new URLSearchParams(window.location.search).get('rapidValidation')).toBe('true');
      clearBtn().click();
      expect(currentUrl()).toBe('/gallery?rapidValidation=true');
    });

    it('keeps the animation the link asked for, but only along with the mode', () => {
      window.history.replaceState({}, '', '/gallery?rapidValidation=true&rapidAnimation=button');
      filter = build(LINK);
      typeBox('Obstacle').click();
      clearBtn().click();
      expect(currentUrl()).toBe('/gallery?rapidValidation=true&rapidAnimation=button');

      window.history.replaceState({}, '', '/gallery?rapidAnimation=button');
      filter = build({ rapidValidation: false });
      expect(currentUrl()).toBe('/gallery');
    });

    it('stays in a review list\'s URL', () => {
      window.history.replaceState({}, '', '/gallery?labelIds=5,6&rapidValidation=true');
      new GalleryFilter(null, null, null, {
        regionIds: [], aiValidationOptions: [], defaultValidationOptions: DEFAULT_VALIDATIONS, ...LINK,
        labelIds: [5, 6],
      }, tracker);

      expect(currentUrl()).toBe('/gallery?labelIds=5,6&rapidValidation=true');
    });

    it('is dropped when the server didn\'t honor it', () => {
      window.history.replaceState({}, '', '/gallery?rapidValidation=yes');
      filter = build({ rapidValidation: false });
      expect(currentUrl()).toBe('/gallery');
    });
  });
});
