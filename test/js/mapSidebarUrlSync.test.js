/**
 * Tests for MapSidebarUrlSync (frontend/js/ps-map/MapSidebarUrlSync.js, issue #4696): the two-way sync between
 * the LabelMap's filter sidebar + viewport and the page URL.
 *
 * Pins the URL contract both ways — reading (params validated against the rendered controls, applied through
 * MapSidebarFilter) and writing (debounced replaceState, defaults omitted, foreign params preserved) — plus the
 * regression the issue calls out explicitly: the two URL writers on the page (this sync and
 * LabelDetail.syncUrlLabelId) must compose rather than clobber each other.
 *
 * jsdom's real History API backs the URL assertions.
 */

import { loadModules, mockModule } from './loader.js';

mockModule('i18next', () => ({ default: { t: (key) => key, language: 'en' } }));

// The layer helpers drive a MapLibre map; here they only record that the restore reached them.
const filterLabelLayers = vi.fn();
const filterStreetLayer = vi.fn();
const toggleLabelLayer = vi.fn();
mockModule('frontend/js/ps-map/psMapUtilities.js', async (importOriginal) => ({
  ...await importOriginal(), filterLabelLayers, filterStreetLayer, toggleLabelLayer,
}));

const LABEL_TYPES = ['CurbRamp', 'Obstacle'];
// Three real-world tag shapes the URL contract has to survive: "shared" repeats across types ("narrow" is both a
// curb ramp's tag and a sidewalk's), "cycle lane: faded paint" carries a colon of its own so the labelType:tag
// delimiter has to be the *first* colon, and the yellow-box tag carries a comma so the param can't be a
// comma-joined list (#4783).
const COMMA_TAG = 'yellow box, accessibility features not visible';
const TAGS_BY_TYPE = {
  CurbRamp: ['narrow', 'shared', 'cycle lane: faded paint'],
  Obstacle: ['shared', COMMA_TAG],
};

/** The label source the sidebar carries (#6105), as filterSidebar.scala.html renders it from the backend enum. */
const SOURCE_CONFIG = { value: 'all', default: 'all', aiPlaced: { all: null, ai: true, human: false } };

/**
 * Builds the sidebar markup the classes bind to, mirroring the Twirl partial's hooks and default state.
 * @param {object} [options]
 * @param {?object} [options.source] - The sidebar's `data-label-source` config, or null to render none.
 * @param {boolean} [options.admin=false] - Render the admin block's source select and low-quality checkbox.
 */
function buildFixture({ source = null, admin = false } = {}) {
  const severityCells = [0, 1, 2, 3].map((severity) => `
        <div class="filter-sidebar__severity-cell">
          <button type="button" class="severity-button" data-severity="${severity}" aria-pressed="true">
            <img class="severity-button__icon" data-selected-src="on.svg" data-unselected-src="off.svg" alt="">
            <span class="severity-button__label">sev ${severity}</span>
          </button>
        </div>`).join('');

  const typeRows = LABEL_TYPES.map((type) => `
        <li class="filter-sidebar__item filter-sidebar__item--expandable">
          <div class="filter-sidebar__item-row">
            <input type="checkbox" id="${type}-checkbox" class="filter-sidebar__checkbox" checked
                   data-filter-type="label-type" disabled>
            <label class="filter-sidebar__item-label" for="${type}-checkbox">
              <span class="filter-sidebar__item-name">${type}</span>
            </label>
            <button type="button" class="filter-sidebar__tag-toggle" aria-expanded="false">
              <img src="down.svg" data-down-src="down.svg" data-up-src="up.svg" alt="">
            </button>
          </div>
          <div class="filter-sidebar__tag-pills" hidden>
            ${TAGS_BY_TYPE[type].map((tag) => `
              <button type="button" class="tag-pill" data-tag="${tag}" data-label-type="${type}">
                <span class="tag-pill__label">${tag}</span>
              </button>`).join('')}
          </div>
        </li>`).join('');

  const validationRows = ['correct', 'incorrect', 'unsure', 'unvalidated'].map((option) => `
        <li class="filter-sidebar__item">
          <input type="checkbox" id="${option}" class="filter-sidebar__checkbox"
                 ${option === 'incorrect' ? '' : 'checked'} data-filter-type="label-validations" disabled>
          <label class="filter-sidebar__item-label" for="${option}">
            <span class="filter-sidebar__item-name">${option}</span>
          </label>
        </li>`).join('');

  const streetRows = ['audited-street', 'unaudited-street'].map((id) => `
        <li class="filter-sidebar__item">
          <input type="checkbox" id="${id}" class="filter-sidebar__checkbox" data-filter-type="streets" disabled>
          <label class="filter-sidebar__item-label" for="${id}">
            <span class="filter-sidebar__item-name">${id}</span>
          </label>
        </li>`).join('');

  document.body.innerHTML = `
      <div id="filter-sidebar" ${source ? `data-label-source='${JSON.stringify(source)}'` : ''}>
        <button type="button" id="filter-sidebar-close">close</button>
        ${admin ? `<section class="ps-admin-only">
          <select id="labelmap-source" disabled>
            <option value="all">All</option><option value="ai">AI</option><option value="human">People</option>
          </select>
          <input type="checkbox" id="include-low-quality" data-filter-type="admin-quality" disabled>
        </section>` : ''}
        <section class="filter-sidebar__section">
          <button type="button" class="filter-sidebar__deselect-all" data-section="severity">Deselect all</button>
          <div class="filter-sidebar__severity-toggles">${severityCells}</div>
        </section>
        <section class="filter-sidebar__section">
          <button type="button" class="filter-sidebar__deselect-all" data-section="label-type">Deselect all</button>
          <ul class="filter-sidebar__list">${typeRows}</ul>
        </section>
        <section class="filter-sidebar__section">
          <button type="button" class="filter-sidebar__deselect-all" data-section="label-validations">Deselect all</button>
          <ul class="filter-sidebar__list">${validationRows}</ul>
        </section>
        <section class="filter-sidebar__section">
          <ul class="filter-sidebar__list">${streetRows}</ul>
        </section>
      </div>
      <button type="button" id="filter-sidebar-open">open</button>
      <div id="filter-sidebar-resize-handle"></div>`;
}

/** Builds the mapData tracker at its defaults, mirroring CreateMapLayerTracker's shape. */
function buildMapData() {
  const mapData = {
    correct: true,
    incorrect: false,
    unsure: true,
    unvalidated: true,
    lowQualityUsers: false,
    notAdminValidated: false,
    severities: { 0: true, 1: true, 2: true, 3: true },
    selectedTags: {},
    sortedLabels: {},
    layerNames: {},
  };
  for (const type of LABEL_TYPES) {
    mapData.sortedLabels[type] = [];
    mapData.layerNames[type] = `${type}-layer`;
    mapData.selectedTags[type] = new Set();
  }
  return mapData;
}

describe('MapSidebarUrlSync', () => {
  let MapSidebarFilter;
  let MapSidebarUrlSync;
  let LabelDetail;
  let mapData;
  let map;
  let mapHandlers;

  const search = () => window.location.search;
  const sevBtn = (severity) => document.querySelector(`.severity-button[data-severity="${severity}"]`);
  const checkbox = (id) => document.getElementById(id);
  const tagPill = (type, tag) => document.querySelector(`.tag-pill[data-label-type="${type}"][data-tag="${tag}"]`);

  /**
   * Builds the sidebar + URL sync over the fixture with a stub map; the URL should be set before calling.
   * @param {object} [options]
   * @param {boolean} [options.severityOnly=false] - Drop every section but severity, as a host page may.
   * @param {?object} [options.source] - The sidebar's label source config (#6105), or null for none.
   * @param {boolean} [options.admin=false] - Render the admin block.
   * @returns {MapSidebarUrlSync} The sync under test.
   */
  function build({ severityOnly = false, source = null, admin = false } = {}) {
    buildFixture({ source, admin });
    if (severityOnly) {
      document.querySelectorAll('.filter-sidebar__section').forEach((section) => {
        if (!section.querySelector('.severity-button')) section.remove();
      });
    }
    mapData = buildMapData();
    const sidebarFilter = new MapSidebarFilter(map, mapData);
    return new MapSidebarUrlSync(sidebarFilter, map);
  }

  beforeAll(async () => {
    window.logWebpageActivity = vi.fn();
    ({ MapSidebarFilter, MapSidebarUrlSync, LabelDetail } = await loadModules(
      'frontend/js/ps-map/MapSidebarFilter.js', 'frontend/js/ps-map/MapSidebarUrlSync.js',
      'frontend/js/common/label-detail/LabelDetail.js'));
  });

  beforeEach(() => {
    vi.useFakeTimers();
    window.history.replaceState({}, '', '/labelMap');
    mapHandlers = {};
    map = {
      getLayer: () => true,
      easeTo: () => {},
      setPadding: () => {},
      on: (event, handler) => { mapHandlers[event] = handler; },
      getCenter: () => ({ lat: 47.61234567, lng: -122.33456789 }),
      getZoom: () => 11.256,
      jumpTo: vi.fn(),
    };
  });

  describe('viewport statics', () => {
    it('reports and applies a complete lat/lng(/zoom) viewport', () => {
      window.history.replaceState({}, '', '/labelMap?lat=47.6&lng=-122.3&zoom=14.5');

      expect(MapSidebarUrlSync.hasUrlViewport()).toBe(true);
      expect(MapSidebarUrlSync.applyUrlViewport(map)).toBe(true);
      expect(map.jumpTo).toHaveBeenCalledWith({ center: [-122.3, 47.6], zoom: 14.5 });
    });

    it('applies lat/lng without a zoom, leaving the map\'s zoom alone', () => {
      window.history.replaceState({}, '', '/labelMap?lat=47.6&lng=-122.3');

      expect(MapSidebarUrlSync.applyUrlViewport(map)).toBe(true);
      expect(map.jumpTo).toHaveBeenCalledWith({ center: [-122.3, 47.6] });
    });

    it('does not move the map on an incomplete or invalid viewport', () => {
      for (const query of ['', '?lat=47.6', '?lng=-122.3', '?lat=abc&lng=-122.3']) {
        window.history.replaceState({}, '', `/labelMap${query}`);
        expect(MapSidebarUrlSync.hasUrlViewport()).toBe(false);
        expect(MapSidebarUrlSync.applyUrlViewport(map)).toBe(false);
      }
      expect(map.jumpTo).not.toHaveBeenCalled();
    });
  });

  describe('reading filters from the URL', () => {
    it('restores every filter section onto the controls and the map', () => {
      const query = 'severities=null,2&labelTypes=CurbRamp&validationOptions=correct&tags=CurbRamp:shared';
      window.history.replaceState({}, '', `/labelMap?${query}&streets=audited`);
      build();

      expect(sevBtn(0).getAttribute('aria-pressed')).toBe('true');
      expect(sevBtn(1).getAttribute('aria-pressed')).toBe('false');
      expect(sevBtn(2).getAttribute('aria-pressed')).toBe('true');
      expect(sevBtn(3).getAttribute('aria-pressed')).toBe('false');
      expect(mapData.severities).toEqual({ 0: true, 1: false, 2: true, 3: false });

      expect(checkbox('CurbRamp-checkbox').checked).toBe(true);
      expect(checkbox('Obstacle-checkbox').checked).toBe(false);

      expect(checkbox('correct').checked).toBe(true);
      expect(checkbox('unsure').checked).toBe(false);
      expect(checkbox('unvalidated').checked).toBe(false);
      expect(mapData.correct).toBe(true);
      expect(mapData.unsure).toBe(false);
      expect(mapData.unvalidated).toBe(false);

      expect(checkbox('audited-street').checked).toBe(true);
      expect(checkbox('unaudited-street').checked).toBe(false);
      expect(filterStreetLayer).toHaveBeenCalled();

      // The restore ran the full pipeline: layer filters reapplied, the hidden type's layer toggled off.
      expect(filterLabelLayers).toHaveBeenCalled();
      expect(toggleLabelLayer).toHaveBeenCalledWith('Obstacle', false, map, mapData);
    });

    it('activates a restored tag on checked types only, with its drawer opened', () => {
      window.history.replaceState({}, '', '/labelMap?labelTypes=CurbRamp&tags=CurbRamp:shared');
      build();

      expect(tagPill('CurbRamp', 'shared').classList.contains('tag-pill--active')).toBe(true);
      expect(mapData.selectedTags.CurbRamp.has('shared')).toBe(true);
      const drawer = tagPill('CurbRamp', 'shared').closest('.filter-sidebar__tag-pills');
      expect(drawer.hidden).toBe(false);

      // Obstacle also renders "shared", but the URL excluded the type; implying it on would break round-trips.
      expect(tagPill('Obstacle', 'shared').classList.contains('tag-pill--active')).toBe(false);
      expect(checkbox('Obstacle-checkbox').checked).toBe(false);
      expect(mapData.selectedTags.Obstacle.size).toBe(0);
    });

    it('scopes a tag to the type it was paired with, leaving a sibling type carrying the same name alone', () => {
      // Both types render "shared" and both stay checked, so only the pairing says which one was narrowed.
      window.history.replaceState({}, '', '/labelMap?tags=CurbRamp:shared');
      build();

      expect(checkbox('Obstacle-checkbox').checked).toBe(true);
      expect(tagPill('CurbRamp', 'shared').classList.contains('tag-pill--active')).toBe(true);
      expect(tagPill('Obstacle', 'shared').classList.contains('tag-pill--active')).toBe(false);
      expect(mapData.selectedTags.Obstacle.size).toBe(0);
    });

    it('drops unknown tokens and treats a fully-invalid param as absent', () => {
      window.history.replaceState({}, '', '/labelMap?labelTypes=CurbRamp,Bogus&severities=9,foo&tags=Bogus:x');
      build();

      // "Bogus" is dropped but "CurbRamp" survives, so the param still narrows the types.
      expect(checkbox('CurbRamp-checkbox').checked).toBe(true);
      expect(checkbox('Obstacle-checkbox').checked).toBe(false);

      // No severity token was valid, so the section stays at its default (everything on).
      for (const severity of [0, 1, 2, 3]) {
        expect(sevBtn(severity).getAttribute('aria-pressed')).toBe('true');
      }

      // A tag pair naming a type or tag the sidebar doesn't render activates nothing.
      expect(document.querySelectorAll('.tag-pill--active')).toHaveLength(0);
    });

    it('restores a deselected section as empty rather than falling back to its default', () => {
      window.history.replaceState({}, '', '/labelMap?severities=&labelTypes=&validationOptions=');
      build();

      for (const severity of [0, 1, 2, 3]) {
        expect(sevBtn(severity).getAttribute('aria-pressed')).toBe('false');
      }
      expect(mapData.severities).toEqual({ 0: false, 1: false, 2: false, 3: false });

      for (const type of LABEL_TYPES) {
        expect(checkbox(`${type}-checkbox`).checked).toBe(false);
      }

      for (const option of ['correct', 'incorrect', 'unsure', 'unvalidated']) {
        expect(checkbox(option).checked).toBe(false);
        expect(mapData[option]).toBe(false);
      }
    });
  });

  describe('writing filters to the URL', () => {
    it('writes the changed section after the debounce, always stamping the viewport', () => {
      build();
      sevBtn(0).click();
      expect(search()).toBe(''); // Nothing until the debounce elapses.

      vi.advanceTimersByTime(300);

      expect(search()).toBe('?severities=1,2,3&lat=47.61235&lng=-122.33457&zoom=11.26');
    });

    it('writes only the severities on a page whose sidebar has no other section', () => {
      build({ severityOnly: true });
      sevBtn(3).click();
      vi.advanceTimersByTime(300);

      expect(search()).toBe('?severities=null,1,2&lat=47.61235&lng=-122.33457&zoom=11.26');
    });

    it('deletes a param when its section returns to the rendered default', () => {
      build();
      sevBtn(0).click();
      vi.advanceTimersByTime(300);
      expect(search()).toContain('severities=1,2,3');

      sevBtn(0).click();
      vi.advanceTimersByTime(300);

      expect(search()).not.toContain('severities');
      expect(search()).toContain('lat=');
    });

    it('serializes each filter section under its own param', () => {
      build();
      checkbox('Obstacle-checkbox').click();
      checkbox('incorrect').click();
      tagPill('CurbRamp', 'narrow').click();
      checkbox('audited-street').click();
      vi.advanceTimersByTime(300);

      const params = new URLSearchParams(search());
      expect(params.get('labelTypes')).toBe('CurbRamp');
      expect(params.get('validationOptions')).toBe('correct,incorrect,unsure,unvalidated');
      expect(params.get('tags')).toBe('CurbRamp:narrow');
      expect(params.get('streets')).toBe('audited');
    });

    it('leaves the labelType:tag colon literal rather than percent-encoding it (#4782)', () => {
      build();
      tagPill('CurbRamp', 'narrow').click();
      vi.advanceTimersByTime(300);

      expect(search()).toContain('tags=CurbRamp:narrow');
      expect(search()).not.toContain('%3A');
    });

    it('round-trips a tag whose own name contains a colon', () => {
      build();
      tagPill('CurbRamp', 'cycle lane: faded paint').click();
      vi.advanceTimersByTime(300);

      // Both colons are literal in the URL; only the first separates the label type from the tag.
      expect(search()).toContain('tags=CurbRamp:cycle+lane:+faded+paint');
      expect(search()).not.toContain('%3A');

      window.history.replaceState({}, '', `/labelMap${search()}`);
      build();
      expect(Array.from(mapData.selectedTags.CurbRamp)).toEqual(['cycle lane: faded paint']);
    });

    it('round-trips a tag whose name contains a comma (#4783)', () => {
      build();
      tagPill('Obstacle', COMMA_TAG).click();
      vi.advanceTimersByTime(300);

      // One occurrence per tag, so the comma inside the name is never mistaken for a separator.
      expect(new URLSearchParams(search()).getAll('tags')).toEqual([`Obstacle:${COMMA_TAG}`]);

      window.history.replaceState({}, '', `/labelMap${search()}`);
      build();
      expect(Array.from(mapData.selectedTags.Obstacle)).toEqual([COMMA_TAG]);
    });

    it('writes one occurrence per tag rather than a comma-joined list', () => {
      build();
      tagPill('CurbRamp', 'narrow').click();
      tagPill('Obstacle', 'shared').click();
      vi.advanceTimersByTime(300);

      const tags = new URLSearchParams(search()).getAll('tags');
      expect(tags).toEqual(['CurbRamp:narrow', 'Obstacle:shared']);

      window.history.replaceState({}, '', `/labelMap${search()}`);
      build();
      expect(Array.from(mapData.selectedTags.CurbRamp)).toEqual(['narrow']);
      expect(Array.from(mapData.selectedTags.Obstacle)).toEqual(['shared']);
    });

    it('still restores a link written in the older comma-joined form', () => {
      window.history.replaceState({}, '', '/labelMap?tags=CurbRamp:narrow,Obstacle:shared');
      build();

      expect(Array.from(mapData.selectedTags.CurbRamp)).toEqual(['narrow']);
      expect(Array.from(mapData.selectedTags.Obstacle)).toEqual(['shared']);
    });

    it('rescues a comma-carrying tag from an older comma-joined link when it stands alone', () => {
      // The whole value matches a rendered pill, so it is taken before any comma splitting happens.
      window.history.replaceState({}, '', `/labelMap?tags=Obstacle:${COMMA_TAG}`);
      build();

      expect(Array.from(mapData.selectedTags.Obstacle)).toEqual([COMMA_TAG]);
    });

    it('round-trips a tag back onto its own type only', () => {
      build();
      tagPill('CurbRamp', 'shared').click();
      vi.advanceTimersByTime(300);
      expect(new URLSearchParams(search()).get('tags')).toBe('CurbRamp:shared');

      window.history.replaceState({}, '', `/labelMap${search()}`);
      build();

      expect(Array.from(mapData.selectedTags.CurbRamp)).toEqual(['shared']);
      expect(mapData.selectedTags.Obstacle.size).toBe(0);
    });

    it('round-trips a deselected section, which the default-omitting rule must not swallow', () => {
      build();
      document.querySelector('.filter-sidebar__deselect-all[data-section="severity"]').click();
      document.querySelector('.filter-sidebar__deselect-all[data-section="label-type"]').click();
      vi.advanceTimersByTime(300);

      const params = new URLSearchParams(search());
      expect(params.get('severities')).toBe('');
      expect(params.get('labelTypes')).toBe('');

      window.history.replaceState({}, '', `/labelMap${search()}`);
      build();

      expect(sevBtn(0).getAttribute('aria-pressed')).toBe('false');
      expect(mapData.severities).toEqual({ 0: false, 1: false, 2: false, 3: false });
      expect(checkbox('CurbRamp-checkbox').checked).toBe(false);
      expect(checkbox('Obstacle-checkbox').checked).toBe(false);
    });

    it('coalesces a burst of clicks into one URL write', () => {
      build();
      const replaceState = vi.spyOn(window.history, 'replaceState');
      sevBtn(0).click();
      sevBtn(1).click();
      checkbox('Obstacle-checkbox').click();
      vi.advanceTimersByTime(300);

      expect(replaceState).toHaveBeenCalledTimes(1);
      expect(search()).toContain('severities=2,3');
      expect(search()).toContain('labelTypes=CurbRamp');
      replaceState.mockRestore();
    });

    it('preserves foreign params, keeping their commas readable', () => {
      window.history.replaceState({}, '', '/labelMap?regions=1,2&labelId=42');
      build();
      sevBtn(0).click();
      vi.advanceTimersByTime(300);

      expect(search()).toContain('regions=1,2');
      expect(search()).toContain('labelId=42');
      expect(search()).toContain('severities=1,2,3');
      expect(search()).not.toContain('%2C');
    });

    it('writes the viewport on a user-initiated move only', () => {
      build();

      mapHandlers.moveend({}); // Programmatic move: no originalEvent.
      vi.advanceTimersByTime(300);
      expect(search()).toBe('');

      mapHandlers.moveend({ originalEvent: {} });
      vi.advanceTimersByTime(300);
      expect(search()).toBe('?lat=47.61235&lng=-122.33457&zoom=11.26');
    });
  });

  // The label source (#6105): written when it isn't the default, deleted otherwise, and never the admin's
  // low-quality toggle, which isn't shareable.
  describe('the label source', () => {
    /** Picks a source the way an admin would, so the change event fires. */
    function chooseSource(value) {
      const select = /** @type {HTMLSelectElement} */ (checkbox('labelmap-source'));
      select.value = value;
      select.dispatchEvent(new Event('change'));
    }

    it('writes a non-default source, and deletes it again for the default', () => {
      build({ source: SOURCE_CONFIG, admin: true });
      chooseSource('ai');
      vi.advanceTimersByTime(300);
      expect(search()).toContain('source=ai');

      chooseSource('all');
      vi.advanceTimersByTime(300);
      expect(search()).not.toContain('source=');
    });

    it('keeps the source a page opened on through another filter\'s write, with no control at all', () => {
      window.history.replaceState({}, '', '/labelMap?source=human');
      build({ source: { ...SOURCE_CONFIG, value: 'human' } });
      sevBtn(0).click();
      vi.advanceTimersByTime(300);
      expect(search()).toContain('source=human');
    });

    it('drops a value the server did not recognize on the next write', () => {
      // The server parsed ?source=garbage to the default, so that is what the sidebar carries.
      window.history.replaceState({}, '', '/labelMap?source=garbage&regions=1');
      build({ source: SOURCE_CONFIG });
      sevBtn(0).click();
      vi.advanceTimersByTime(300);
      expect(search()).not.toContain('source=');
      expect(search()).toContain('regions=1');
    });

    // Guard: the toggle was never written before #6105 either; this keeps it that way now there is one.
    it('never writes the low-quality toggle', () => {
      build({ source: SOURCE_CONFIG, admin: true });
      checkbox('include-low-quality').click();
      vi.advanceTimersByTime(300);
      expect(search()).not.toContain('Quality');
      expect(search()).not.toContain('include-low-quality');
    });
  });

  // The Label Map's two views (#6150). Each view has its own default street rows, drawn only once the map is zoomed
  // in while they are untouched; and the Progress view hides the labels, whose filters then stay out of the URL.
  describe('the Label Map views', () => {
    const LABELS_VIEW = { defaultStreets: ['unaudited-street'], streetsFromZoom: 15 };
    const PROGRESS_VIEW = { defaultStreets: ['audited-street', 'unaudited-street'], streetsFromZoom: 13.5 };
    let zoom;

    /**
     * Builds the filter with a view's street defaults in force, then the sync, in the page's order.
     * @param {object} [defaults] - The view's street defaults.
     * @returns {{filter: object, sync: object}}
     */
    function buildView(defaults = LABELS_VIEW) {
      buildFixture();
      document.querySelector('.filter-sidebar__list:last-of-type')
        .insertAdjacentHTML('afterend', '<p class="filter-sidebar__streets-note" hidden></p>');
      mapData = buildMapData();
      map.getZoom = () => zoom;
      const filter = new MapSidebarFilter(map, mapData);
      filter.useStreetDefaults(defaults);
      return { filter, sync: new MapSidebarUrlSync(filter, map) };
    }
    const heldBack = () => filterStreetLayer.mock.calls.at(-1)[1];
    const note = () => document.querySelector('.filter-sidebar__streets-note');

    beforeEach(() => {
      zoom = 12;
      filterStreetLayer.mockClear();
      toggleLabelLayer.mockClear();
    });

    it('checks the view\'s default rows, and holds them back until the map is zoomed in', () => {
      const { filter } = buildView();
      expect(checkbox('unaudited-street').checked).toBe(true);
      expect(checkbox('audited-street').checked).toBe(false);
      expect(heldBack()).toEqual(['unaudited-street']);
      expect(note().hidden).toBe(false);
      expect(filter.streetsChosen()).toBe(false);
      expect(filter.streetDefaults()).toEqual(['unaudited-street']);
    });

    it('draws them once the zoom reaches the view\'s threshold, and hides them again below it', () => {
      buildView();
      filterStreetLayer.mockClear();
      zoom = 14.9;
      mapHandlers.zoom();
      expect(filterStreetLayer).not.toHaveBeenCalled();
      zoom = 15;
      mapHandlers.zoom();
      expect(heldBack()).toEqual([]);
      expect(note().hidden).toBe(true);
      zoom = 14;
      mapHandlers.zoom();
      expect(heldBack()).toEqual(['unaudited-street']);
      expect(note().hidden).toBe(false);
    });

    it('leaves untouched defaults out of the URL', () => {
      buildView();
      sevBtn(0).click();
      vi.advanceTimersByTime(300);
      expect(search()).toContain('severities=1,2,3');
      expect(search()).not.toContain('streets');
    });

    it('draws a reader\'s choice at every zoom and writes it, even when it equals the defaults', () => {
      const { filter } = buildView();
      checkbox('unaudited-street').click();
      checkbox('unaudited-street').click();
      vi.advanceTimersByTime(300);
      expect(filter.streetsChosen()).toBe(true);
      expect(heldBack()).toEqual([]);
      expect(note().hidden).toBe(true);
      expect(new URLSearchParams(search()).get('streets')).toBe('unaudited');
    });

    it('takes a link\'s streets as a choice, so it reopens ungated', () => {
      window.history.replaceState({}, '', '/labelMap?streets=audited');
      const { filter } = buildView();
      expect(checkbox('audited-street').checked).toBe(true);
      expect(checkbox('unaudited-street').checked).toBe(false);
      expect(filter.streetsChosen()).toBe(true);
      expect(heldBack()).toEqual([]);
    });

    it('swaps to another view\'s defaults, and comes back to a view as it was left', () => {
      const { filter } = buildView();
      checkbox('audited-street').click();
      const left = filter.streetMemory();
      expect(left).toEqual({ streets: ['audited-street', 'unaudited-street'], chosen: true });

      filter.useStreetDefaults(PROGRESS_VIEW);
      expect(filter.streetsChosen()).toBe(false);
      expect(heldBack()).toEqual(['audited-street', 'unaudited-street']);
      zoom = 13.5;
      mapHandlers.zoom();
      expect(heldBack()).toEqual([]);

      checkbox('audited-street').click();
      filter.useStreetDefaults(LABELS_VIEW, left);
      expect(checkbox('audited-street').checked).toBe(true);
      expect(filter.streetsChosen()).toBe(true);
    });

    it('never calls streets chosen on a map without per-view defaults', () => {
      buildFixture();
      mapData = buildMapData();
      const filter = new MapSidebarFilter(map, mapData);
      checkbox('audited-street').click();
      expect(filter.streetsChosen()).toBe(false);
      expect(filter.streetDefaults()).toBeNull();
      expect(mapHandlers.zoom).toBeUndefined();
    });

    it('takes the label layers off the map and puts back only the ones the filters show', () => {
      const { filter } = buildView();
      checkbox('Obstacle-checkbox').click();
      toggleLabelLayer.mockClear();
      filter.setLabelLayersHidden(true);
      filter.setLabelLayersHidden(true);
      expect(filter.labelLayersHidden()).toBe(true);
      expect(toggleLabelLayer.mock.calls.map(([type, visible]) => [type, visible])).toEqual([['CurbRamp', false]]);

      toggleLabelLayer.mockClear();
      checkbox('Obstacle-checkbox').click();
      expect(toggleLabelLayer).not.toHaveBeenCalled();
      filter.setLabelLayersHidden(false);
      expect(toggleLabelLayer.mock.calls.map(([type, visible]) => [type, visible]).sort())
        .toEqual([['CurbRamp', true], ['Obstacle', true]]);
    });

    it('leaves the label filters out of the URL while the labels are hidden, and writes them again after', () => {
      const { filter, sync } = buildView();
      sevBtn(0).click();
      checkbox('Obstacle-checkbox').click();
      checkbox('incorrect').click();
      tagPill('CurbRamp', 'narrow').click();
      vi.advanceTimersByTime(300);
      expect(search()).toContain('severities=');

      filter.setLabelLayersHidden(true);
      sync.scheduleWrite();
      vi.advanceTimersByTime(300);
      const hidden = new URLSearchParams(search());
      expect(['severities', 'labelTypes', 'validationOptions', 'tags'].filter((name) => hidden.has(name))).toEqual([]);
      expect(hidden.get('zoom')).toBe('12.00');

      filter.setLabelLayersHidden(false);
      sync.scheduleWrite();
      vi.advanceTimersByTime(300);
      const shown = new URLSearchParams(search());
      expect(shown.get('severities')).toBe('1,2,3');
      expect(shown.get('labelTypes')).toBe('CurbRamp');
      expect(shown.get('tags')).toBe('CurbRamp:narrow');
    });

    it('leaves a non-default label source out of the URL while the labels are hidden', () => {
      window.history.replaceState({}, '', '/labelMap?source=human');
      buildFixture({ source: { ...SOURCE_CONFIG, value: 'human' } });
      mapData = buildMapData();
      const filter = new MapSidebarFilter(map, mapData);
      const sync = new MapSidebarUrlSync(filter, map);
      filter.setLabelLayersHidden(true);
      sync.scheduleWrite();
      vi.advanceTimersByTime(300);
      expect(search()).not.toContain('source=');
    });
  });

  describe('composition with LabelDetail.syncUrlLabelId', () => {
    it('the two URL writers compose rather than clobber (#4696)', () => {
      build();
      sevBtn(0).click();
      vi.advanceTimersByTime(300);
      expect(search()).toContain('severities=1,2,3');

      // Opening a label popup writes labelId without touching the filter params — the two writers have to
      // agree byte for byte on how commas and colons are serialized or they rewrite each other's params.
      tagPill('CurbRamp', 'narrow').click();
      vi.advanceTimersByTime(300);
      LabelDetail.syncUrlLabelId(123);
      expect(search()).toContain('labelId=123');
      expect(search()).toContain('severities=1,2,3');
      expect(search()).toContain('tags=CurbRamp:narrow');
      expect(search()).not.toContain('%2C');
      expect(search()).not.toContain('%3A');

      // A further filter change keeps the open label's id in the URL.
      checkbox('Obstacle-checkbox').click();
      vi.advanceTimersByTime(300);
      expect(search()).toContain('labelId=123');
      expect(search()).toContain('labelTypes=CurbRamp');

      // Closing the popup removes only labelId.
      LabelDetail.syncUrlLabelId(null);
      expect(search()).not.toContain('labelId');
      expect(search()).toContain('severities=1,2,3');
      expect(search()).toContain('labelTypes=CurbRamp');
    });
  });
});
