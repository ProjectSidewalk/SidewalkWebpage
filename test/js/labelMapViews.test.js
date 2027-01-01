/**
 * Tests for the Label Map's view coordinator (frontend/js/ps-map/LabelMapViews.js, #6150): switching between Labels
 * and Progress, selecting a neighborhood from the map and from the list, the
 * card's focus hand-off, the sidebar's "Show progress for" choice, the URL, and the activity log. The layer, panel, card and legend are the real ones over a
 * recording map.
 */

import { loadModules, useUtil } from './loader.js';
import {
  mapWithRegions, region, regionCollection, regionProps, sidebarHtml, stubI18n, stubImageryAge, stubMapLibre,
} from './support/regionProgressHarness.js';

describe('LabelMapViews', () => {
  let LabelMapViews;
  let map;
  let claimed;
  let viewChanges;
  let narrow;

  beforeEach(async () => {
    vi.useFakeTimers();
    vi.stubGlobal('requestAnimationFrame', (fn) => { fn(); return 1; });
    narrow = false;
    vi.stubGlobal('matchMedia', (query) => ({ matches: query.includes('600px') ? narrow : false }));
    window.logWebpageActivity = vi.fn();
    window.history.replaceState({}, '', '/labelMap');
    stubI18n();
    stubMapLibre();
    stubImageryAge();
    useUtil({
      isMobile: () => false, isMetric: () => true,
      longDistanceToString: (km, _precision, withUnit = true) => `${km.toFixed(1)}${withUnit ? ' km' : ''}`,
      distanceToString: (m) => `${m} m`,
    });
    ({ LabelMapViews } = await loadModules('frontend/js/ps-map/LabelMapViews.js'));
    claimed = false;
    viewChanges = [];
  });

  afterEach(() => {
    delete window.logWebpageActivity;
  });

  /**
   * Builds the page's sidebar and the views over it.
   * @param {object} [options]
   * @param {string} [options.view='labels'] - The view the server rendered.
   * @param {object[]} [options.props] - The neighborhoods.
   * @param {string} [options.url] - The page address.
   * @param {(regions: object) => void} [options.reshape] - Edits the neighborhoods' GeoJSON before it is used.
   * @param {(sidebar: HTMLElement) => void} [options.beforeBuild] - Edits the sidebar before the views read it.
   * @returns {object} The views.
   */
  function build({
    view = 'labels', props = regionProps(), url = null, reshape = () => {}, beforeBuild = () => {},
  } = {}) {
    document.body.innerHTML = sidebarHtml({ view });
    if (url) window.history.replaceState({}, '', url);
    map = mapWithRegions();
    const regions = regionCollection(props);
    reshape(regions);
    beforeBuild(document.getElementById('filter-sidebar'));
    return new LabelMapViews(map, {
      sidebar: document.getElementById('filter-sidebar'),
      regions,
      mapName: 'labelmap-choropleth',
      claims: () => claimed,
      onViewChange: (v) => viewChanges.push(v),
    });
  }

  /** A stand-in for MapSidebarFilter that records what the views ask of it. */
  function fakeFilter() {
    return {
      hidden: [],
      defaults: [],
      memory: { streets: ['audited-street'], chosen: true },
      setLabelLayersHidden(hidden) { this.hidden.push(hidden); },
      useStreetDefaults(defaults, memory) { this.defaults.push([defaults, memory]); },
      streetMemory() { return this.memory; },
    };
  }

  const sidebar = () => document.getElementById('filter-sidebar');
  const choose = (name, value) => {
    const radio = document.querySelector(`input[name="${name}"][value="${value}"]`);
    radio.checked = true;
    radio.dispatchEvent(new Event('change', { bubbles: true }));
  };
  const rows = () => [...document.querySelectorAll('.ps-region-progress__row')];
  const card = () => document.querySelector('.ps-region-card');
  const clickMap = (regionId, lngLat = [0.5, 0.5]) => {
    map.rendered['region-polygons'] = regionId === null ? [] : [{ properties: { region_id: regionId } }];
    return map.fire('click', { point: { x: 9, y: 9 }, lngLat });
  };
  const logged = () => window.logWebpageActivity.mock.calls.map(([activity]) => activity);
  const query = () => Object.fromEntries(new URLSearchParams(window.location.search));
  const status = () => document.getElementById('labelmap-view-status').textContent;
  const legend = () => document.querySelector('.ps-region-legend');
  /** The sidebar's "Show progress for" radio for a measure. */
  const measure = (name) => document.querySelector(`input[name="labelmap-progress-measure"][value="${name}"]`);
  /** Chooses a measure as a reader would: the radio is checked, then says so. */
  const count = (name) => choose('labelmap-progress-measure', name);
  const listed = () => rows().map((row) => row.querySelector('.ps-region-progress__name').textContent);
  const shadedBy = () => map.paint['region-polygons.fill-color'][3][2][1];
  const mapPercents = () => Object.fromEntries(map.sources['region-progress-labels'].data.features
    .map((f) => [f.properties.name, f.properties.label_percent]));
  /** @returns {string[]} The open card's bars, top first, by what each counts. */
  const cardBars = () => [...card().querySelectorAll('.ps-region-card__bar')].map((bar) => bar.dataset.measure);
  const caretAt = () => {
    const caret = legend().querySelector('.ps-map-legend__caret');
    return caret.hidden ? null : caret.style.left;
  };

  describe('opening', () => {
    it('opens on the view the server rendered', () => {
      expect(build().view()).toBe('labels');
      expect(build().isProgress()).toBe(false);
      expect(legend()).toBeNull();
      const views = build({ view: 'progress' });
      expect(views.isProgress()).toBe(true);
      expect(legend()).not.toBeNull();
      expect(map.layout['region-progress-percent.visibility']).toBe('visible');
    });

    it('puts no count on the switch: the list says what needs help', () => {
      build();
      expect(document.querySelector('#labelmap-view-progress').closest('label').textContent.trim()).toBe('progress');
    });

    it('shades and lists by the percent the backend reports, with one legend', () => {
      build({ view: 'progress' });
      expect(legend().querySelector('.ps-map-legend__title').textContent).toBe('progress-legend');
      expect(map.paint['region-polygons.fill-color'][3][2]).toEqual(['get', 'explored_percent']);
      expect(rows().map((row) => row.querySelector('.ps-region-progress__name').textContent))
        .toEqual(['Argonne Park', 'Cedar Lane']);
    });

    it('ignores a measure an older link carries, and leaves it where it is', () => {
      build({ view: 'progress', url: '/labelMap?view=progress&measure=uptodate' });
      expect(map.paint['region-polygons.fill-color'][3][2]).toEqual(['get', 'explored_percent']);
    });
  });

  describe('switching views', () => {
    it('shows the Progress view everywhere at once, logs it and says so', () => {
      const views = build();
      choose('labelmap-view', 'progress');
      expect(views.view()).toBe('progress');
      expect(sidebar().dataset.mapView).toBe('progress');
      expect(legend()).not.toBeNull();
      expect(map.layout['region-polygons-casing.visibility']).toBe('visible');
      expect(viewChanges).toEqual(['progress']);
      expect(logged()).toEqual(['Click_module=MapSidebar_View_view=progress']);
      expect(status()).toBe('view-announce-progress');
      expect(query()).toEqual({ view: 'progress' });
    });

    it('returns to Labels with the legend gone and the default left out of the URL', () => {
      build({ view: 'progress', url: '/labelMap?view=progress&lat=1&lng=2' });
      choose('labelmap-view', 'labels');
      expect(sidebar().dataset.mapView).toBe('labels');
      expect(legend()).toBeNull();
      expect(status()).toBe('view-announce-labels');
      expect(query()).toEqual({ lat: '1', lng: '2' });
    });

    it('names the map for what the view shows', () => {
      build();
      expect(map.canvas.getAttribute('aria-label')).toBe('map-title');
      choose('labelmap-view', 'progress');
      expect(map.canvas.getAttribute('aria-label')).toBe('progress-map-title');
      choose('labelmap-view', 'labels');
      expect(map.canvas.getAttribute('aria-label')).toBe('map-title');
    });

    it('does nothing for the view already showing, or a radio being unchecked', () => {
      build();
      choose('labelmap-view', 'labels');
      const radio = document.getElementById('labelmap-view-progress');
      radio.dispatchEvent(new Event('change', { bubbles: true }));
      expect(viewChanges).toEqual([]);
      expect(logged()).toEqual(['Click_module=MapSidebar_View_view=labels']);
    });

    it('hides the label layers and swaps the street rows through the filter, remembering each view', () => {
      const views = build();
      const filter = fakeFilter();
      const urlSync = { scheduleWrite: vi.fn() };
      views.attachFilter(filter);
      views.attachUrlSync(urlSync);
      expect(filter.hidden).toEqual([false]);
      expect(filter.defaults).toEqual([[{ defaultStreets: ['unaudited-street'], streetsFromZoom: 15 }, undefined]]);
      expect(map.moves.slice(-3).map((move) => move.id))
        .toEqual(['region-progress-percent', 'region-progress-name', 'region-progress-marked']);

      choose('labelmap-view', 'progress');
      expect(filter.hidden).toEqual([false, true]);
      expect(filter.defaults[1]).toEqual(
        [{ defaultStreets: ['outdated-street', 'unaudited-street'], streetsFromZoom: 13.5 }, null]);
      expect(urlSync.scheduleWrite).toHaveBeenCalledTimes(1);

      filter.memory = { streets: [], chosen: true };
      choose('labelmap-view', 'labels');
      expect(filter.hidden).toEqual([false, true, false]);
      expect(filter.defaults[2][1]).toEqual({ streets: ['audited-street'], chosen: true });
      choose('labelmap-view', 'progress');
      expect(filter.defaults[3][1]).toEqual({ streets: [], chosen: true });
    });

    it('applies a Progress link to a filter attached later', () => {
      const views = build({ view: 'progress' });
      const filter = fakeFilter();
      views.attachFilter(filter);
      expect(filter.hidden).toEqual([true]);
      expect(filter.defaults[0][0].streetsFromZoom).toBe(13.5);
    });
  });

  describe('a neighborhood that is explored but has streets on older imagery', () => {
    it('is not listed while all explored streets count, and its card shows both counts', async () => {
      build({ view: 'progress' });
      expect(listed()).toEqual(['Argonne Park', 'Cedar Lane']);
      await clickMap(3);
      expect([...card().querySelectorAll('.ps-region-card__value')].map((value) => value.textContent)).toEqual([
        'progress-bar-value percent=100% covered=10.0 total=10.0 km',
        'progress-bar-value percent=50% covered=5.0 total=10.0 km',
      ]);
      // Explored, so its report leads, and the second pass is the quieter link.
      expect(card().querySelector('.ps-region-card__cta.button--primary').textContent).toBe('progress-cta-report');
      expect(card().querySelector('.ps-region-card__cta.button--secondary').textContent).toBe('progress-cta-explore');
    });

    it('reads the same in the Labels view\'s tooltip and card', async () => {
      build();
      map.rendered['region-polygons'] = [{ properties: { region_id: 3 } }];
      await map.fire('mousemove', { point: { x: 1, y: 1 }, lngLat: [3, 1] });
      vi.advanceTimersByTime(1000);
      expect(document.querySelector('.ps-region-tooltip').textContent)
        .toBe('progress-tooltip name=Phelps Park value=progress-explored percent=100%');
      await clickMap(3);
      expect(cardBars()).toEqual(['explored', 'current']);
      expect(card().querySelector('.ps-region-card__value').textContent).toContain('percent=100%');
    });
  });

  describe('"Show progress for"', () => {
    it('counts all explored streets until the reader chooses otherwise', () => {
      build({ view: 'progress' });
      expect(measure('explored').checked).toBe(true);
      expect(measure('current').checked).toBe(false);
      expect(shadedBy()).toBe('explored_percent');
      expect(query()).toEqual({});
    });

    it('switches the shading, the map\'s percents, the list and the legend at once, logs it and writes the URL', () => {
      build({ view: 'progress', props: [...regionProps(), region(6, 'Stale Hill', 1, { outdated: 9000 })] });
      expect(listed()).toEqual(['Argonne Park', 'Cedar Lane']);
      count('current');
      expect(shadedBy()).toBe('current_imagery_percent');
      expect(mapPercents()).toMatchObject({ 'Cedar Lane': '50%', 'Stale Hill': '10%', 'Windsor Park': '100%' });
      expect(listed()).toEqual(['Stale Hill', 'Argonne Park', 'Cedar Lane', 'Phelps Park']);
      expect(legend().querySelector('.ps-map-legend__title').textContent).toBe('progress-legend-current');
      expect(logged()).toEqual(['Click_module=LabelMapProgress_Measure_measure=current']);
      expect(query()).toEqual({ view: 'progress', current: '1' });
    });

    it('goes back with the first option, and takes the param out of the URL', () => {
      build({ view: 'progress' });
      count('current');
      count('explored');
      expect(shadedBy()).toBe('explored_percent');
      expect(mapPercents()).toMatchObject({ 'Cedar Lane': '64%' });
      expect(listed()).toEqual(['Argonne Park', 'Cedar Lane']);
      expect(legend().querySelector('.ps-map-legend__title').textContent).toBe('progress-legend');
      expect(logged()).toEqual([
        'Click_module=LabelMapProgress_Measure_measure=current',
        'Click_module=LabelMapProgress_Measure_measure=explored',
      ]);
      expect(query()).toEqual({ view: 'progress' });
    });

    it('opens that way from a link, with nothing logged', () => {
      build({ view: 'progress', url: '/labelMap?view=progress&current=1' });
      expect(measure('current').checked).toBe(true);
      expect(shadedBy()).toBe('current_imagery_percent');
      expect(legend().querySelector('.ps-map-legend__title').textContent).toBe('progress-legend-current');
      expect(listed()).toEqual(['Argonne Park', 'Cedar Lane', 'Phelps Park']);
      expect(rows()[2].querySelector('.ps-region-progress__percent').textContent).toBe('50%');
      expect(logged()).toEqual([]);
    });

    it('takes only "1" for it', () => {
      build({ view: 'progress', url: '/labelMap?view=progress&current=true' });
      expect(measure('explored').checked).toBe(true);
      expect(shadedBy()).toBe('explored_percent');
    });

    it('leaves the card as it is: the same two bars in the same order, the same button filled', async () => {
      build({ view: 'progress' });
      await clickMap(3);
      const drawn = card();
      expect(cardBars()).toEqual(['explored', 'current']);
      expect(card().querySelector('.button--primary').dataset.cardAction).toBe('report');
      count('current');
      expect(card()).toBe(drawn);
      expect(cardBars()).toEqual(['explored', 'current']);
      expect(card().querySelector('.button--primary').dataset.cardAction).toBe('report');
      expect(query()).toEqual({ view: 'progress', regionId: '3', current: '1' });
      await clickMap(1);
      expect(cardBars()).toEqual(['explored', 'current']);
    });

    it('moves the legend\'s caret and words the tooltip by it', async () => {
      build({ view: 'progress' });
      await clickMap(3);
      expect(caretAt()).toBe('100%');
      count('current');
      expect(caretAt()).toBe('50%');
      map.rendered['region-polygons'] = [{ properties: { region_id: 1 } }];
      await map.fire('mousemove', { point: { x: 1, y: 1 }, lngLat: [1, 1] });
      vi.advanceTimersByTime(1000);
      expect(document.querySelector('.ps-region-tooltip').textContent)
        .toBe('progress-tooltip name=Cedar Lane value=progress-explored-current percent=50%');
    });

    it('is the Progress view\'s choice: the Labels view counts every explored street, and the choice waits', () => {
      build({ view: 'progress' });
      count('current');
      choose('labelmap-view', 'labels');
      expect(query()).toEqual({});
      choose('labelmap-view', 'progress');
      expect(measure('current').checked).toBe(true);
      expect(shadedBy()).toBe('current_imagery_percent');
      expect(query()).toEqual({ view: 'progress', current: '1' });
    });

    it('waits in a Labels link too, for the reader to switch views', () => {
      build({ url: '/labelMap?current=1' });
      expect(query()).toEqual({ current: '1' });
      choose('labelmap-view', 'progress');
      expect(measure('current').checked).toBe(true);
      expect(shadedBy()).toBe('current_imagery_percent');
      expect(query()).toEqual({ view: 'progress', current: '1' });
    });
  });

  describe('a click on the map', () => {
    it('opens the neighborhood card where it was clicked, without taking focus', async () => {
      build({ view: 'progress' });
      await clickMap(1, [1.2, 0.3]);
      expect(card().querySelector('.ps-region-card__name').textContent).toBe('Cedar Lane');
      expect(card().contains(document.activeElement)).toBe(false);
      expect(map.stateOf(1)).toMatchObject({ selected: true });
      expect(rows()[1].getAttribute('aria-current')).toBe('true');
      expect(logged()).toEqual(['Click_module=LabelMapProgress_Region_regionId=1_source=map_view=progress']);
      expect(query()).toEqual({ view: 'progress', regionId: '1' });
      expect(legend().querySelector('.ps-map-legend__caret').style.left).toBe('64%');
    });

    it('opens the same card in the Labels view, and keeps regionId out of that view\'s URL', async () => {
      build();
      await clickMap(2);
      expect(card().querySelector('.ps-region-card__cta').getAttribute('href')).toBe('/explore?regionId=2');
      expect(logged()).toEqual(['Click_module=LabelMapProgress_Region_regionId=2_source=map_view=labels']);
      expect(query()).toEqual({});
    });

    it('moves the card to another neighborhood', async () => {
      build({ view: 'progress' });
      await clickMap(1);
      await clickMap(2);
      expect(document.querySelectorAll('.ps-region-card')).toHaveLength(1);
      expect(card().querySelector('.ps-region-card__name').textContent).toBe('Argonne Park');
      expect(map.stateOf(1)).toMatchObject({ selected: false });
    });

    it('makes way, unlogged, for a click that belonged to a label or street', async () => {
      build();
      await clickMap(1);
      claimed = true;
      window.logWebpageActivity.mockClear();
      await clickMap(1);
      expect(card()).toBeNull();
      expect(logged()).toEqual([]);
    });

    it('closes on a click outside every neighborhood, and logs it', async () => {
      build({ view: 'progress' });
      await clickMap(1);
      await clickMap(null);
      expect(card()).toBeNull();
      expect(logged().at(-1)).toBe('Click_module=LabelMapProgress_CardClose_regionId=1_via=map');
      expect(query()).toEqual({ view: 'progress' });
      window.logWebpageActivity.mockClear();
      await clickMap(null);
      expect(logged()).toEqual([]);
    });

    it('nudges the map when the card would open under the sidebar', async () => {
      build({ view: 'progress' });
      sidebar().getBoundingClientRect = () => ({ right: 350 });
      const realRect = Element.prototype.getBoundingClientRect;
      vi.spyOn(Element.prototype, 'getBoundingClientRect').mockImplementation(function rect() {
        return this.classList.contains('maplibregl-popup') ? { left: 300 } : realRect.call(this);
      });
      await clickMap(1);
      expect(map.pans).toEqual([{ offset: [-62, 0], options: { duration: 200 } }]);
    });

    it('leaves the map alone when the card is clear of the sidebar, or the sidebar is closed', async () => {
      build({ view: 'progress' });
      sidebar().getBoundingClientRect = () => ({ right: 350 });
      vi.spyOn(Element.prototype, 'getBoundingClientRect').mockReturnValue({ left: 400 });
      await clickMap(1);
      sidebar().classList.add('filter-sidebar--hidden');
      vi.spyOn(Element.prototype, 'getBoundingClientRect').mockReturnValue({ left: 10 });
      await clickMap(2);
      expect(map.pans).toEqual([]);
    });
  });

  describe('a row of the list', () => {
    it('flies to the neighborhood, then opens its card with focus on the button', async () => {
      build({ view: 'progress' });
      rows()[1].dispatchEvent(new MouseEvent('click', { bubbles: true, detail: 1 }));
      expect(map.fits[0].options.animate).toBe(true);
      expect(card()).toBeNull();
      await map.fire('once:moveend');
      expect(document.activeElement).toBe(card().querySelector('.ps-region-card__cta'));
      expect(logged()).toEqual(['Click_module=LabelMapProgress_Region_regionId=1_source=list_view=progress']);
      expect(query()).toEqual({ view: 'progress', regionId: '1' });
    });

    it('gives way to a neighborhood picked while the map was still flying to this one', async () => {
      build({ view: 'progress' });
      rows()[1].dispatchEvent(new MouseEvent('click', { bubbles: true, detail: 1 }));
      await clickMap(2);
      await map.fire('once:moveend');
      expect(document.querySelectorAll('.ps-region-card')).toHaveLength(1);
      expect(card().querySelector('.ps-region-card__name').textContent).toBe('Argonne Park');
    });

    it('opens nothing after a flight if the reader closed the card on the way', async () => {
      build({ view: 'progress' });
      await clickMap(2);
      rows()[1].dispatchEvent(new MouseEvent('click', { bubbles: true, detail: 1 }));
      await clickMap(null);
      await map.fire('once:moveend');
      expect(card()).toBeNull();
    });

    it('opens nothing for a neighborhood with no shape to stand a card on', () => {
      build({ view: 'progress', reshape: (regions) => { regions.features[1].geometry = null; } });
      expect(rows()[0].textContent).toContain('Argonne Park');
      rows()[0].click();
      expect(card()).toBeNull();
      expect(map.fits).toEqual([]);
      expect(query()).toEqual({});
    });

    it('jumps for a keyboard activation and opens at once', () => {
      build({ view: 'progress' });
      rows()[0].click();
      expect(map.fits[0].options.animate).toBe(false);
      expect(card().querySelector('.ps-region-card__name').textContent).toBe('Argonne Park');
    });

    it('jumps for a reader who asked for less motion', () => {
      vi.stubGlobal('matchMedia', (query) => ({ matches: query.includes('reduced-motion') }));
      build({ view: 'progress' });
      rows()[0].dispatchEvent(new MouseEvent('click', { bubbles: true, detail: 1 }));
      expect(map.fits[0].options.animate).toBe(false);
      expect(card()).not.toBeNull();
    });

    it('closes the drawer first on a phone, where it covers the map, and leaves focus alone for a tap', async () => {
      narrow = true;
      build({ view: 'progress' });
      const close = vi.fn();
      document.getElementById('filter-sidebar-close').addEventListener('click', close);
      rows()[0].dispatchEvent(new MouseEvent('click', { bubbles: true, detail: 1 }));
      await map.fire('once:moveend');
      expect(close).toHaveBeenCalledTimes(1);
      expect(card().contains(document.activeElement)).toBe(false);
    });

    it('takes a keyboard\'s focus into the card in a narrow window, where the drawer just hid its row', () => {
      narrow = true;
      build({ view: 'progress' });
      rows()[0].click();
      expect(document.activeElement).toBe(card().querySelector('.ps-region-card__cta'));
    });

    it('outlines the neighborhood a row is pointing at', () => {
      build({ view: 'progress' });
      rows()[0].dispatchEvent(new MouseEvent('mouseover', { bubbles: true }));
      expect(map.stateOf(2)).toEqual({ hover: true });
    });

    it('logs expanding the list', () => {
      const props = Array.from({ length: 8 }, (_, i) => region(i + 1, `Area ${i}`, i / 10));
      build({ view: 'progress', props });
      document.querySelector('.ps-region-progress__more').click();
      expect(logged()).toEqual(['Click_module=LabelMapProgress_ShowAll_expanded=true']);
      expect(status()).toBe('progress-showing-all count=8');
    });

    it('logs a search of a big city\'s neighborhoods once, without what was typed, and says how many match', () => {
      vi.useFakeTimers();
      try {
        const props = Array.from({ length: 20 }, (_, i) => region(i + 1, `Area ${i}`, i / 25));
        build({ view: 'progress', props });
        const input = document.querySelector('.ps-region-progress__find-input');
        for (const value of ['a', 'area 1']) {
          input.value = value;
          input.dispatchEvent(new Event('input', { bubbles: true }));
        }
        expect(logged()).toEqual(['LabelMapProgress_Find']);
        vi.advanceTimersByTime(1000);
        expect(status()).toBe('progress-find-count count=11');
      } finally {
        vi.useRealTimers();
      }
    });
  });

  describe('hovering the map', () => {
    it('marks the list row and the legend for the neighborhood under the pointer', async () => {
      build({ view: 'progress' });
      map.rendered['region-polygons'] = [{ properties: { region_id: 2 } }];
      await map.fire('mousemove', { point: { x: 1, y: 1 }, lngLat: [2, 0] });
      expect(rows()[0].classList.contains('ps-region-progress__row--hover')).toBe(true);
      expect(legend().querySelector('.ps-map-legend__caret').style.left).toBe('20%');
      await map.fire('mouseout');
      expect(legend().querySelector('.ps-map-legend__caret').hidden).toBe(true);
    });

    it('leaves the caret off for a neighborhood without streets', async () => {
      build({ view: 'progress' });
      map.rendered['region-polygons'] = [{ properties: { region_id: 5 } }];
      await map.fire('mousemove', { point: { x: 1, y: 1 }, lngLat: [5, 0] });
      expect(legend().querySelector('.ps-map-legend__caret').hidden).toBe(true);
    });
  });

  describe('closing the card', () => {
    it('returns focus to the row that opened it when closed from inside', () => {
      build({ view: 'progress' });
      rows()[1].click();
      card().querySelector('.ps-region-card__close').click();
      expect(card()).toBeNull();
      expect(document.activeElement).toBe(rows()[1]);
      expect(logged().at(-1)).toBe('Click_module=LabelMapProgress_CardClose_regionId=1_via=button');
      expect(map.stateOf(1)).toMatchObject({ selected: false });
    });

    it('answers Escape from inside the card and logs it as a shortcut', () => {
      build({ view: 'progress' });
      rows()[1].click();
      card().querySelector('.ps-region-card__cta')
        .dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
      expect(card()).toBeNull();
      expect(document.activeElement).toBe(rows()[1]);
      expect(logged().at(-1)).toBe('KeyboardShortcut_module=LabelMapProgress_CardClose_regionId=1');
    });

    it('sends focus to the map when the row is gone, or the card was opened from the map', async () => {
      build({ view: 'progress' });
      await clickMap(4);
      card().querySelector('.ps-region-card__cta').focus();
      card().querySelector('.ps-region-card__close').click();
      expect(map.canvas.focus).toHaveBeenCalledTimes(1);
    });

    it('never moves focus for a card opened and closed by a pointer', async () => {
      build({ view: 'progress' });
      await clickMap(1);
      card().querySelector('.ps-region-card__close').click();
      expect(map.canvas.focus).not.toHaveBeenCalled();
      expect(document.activeElement).toBe(document.body);
    });

    it('answers Escape from anywhere else on the page', async () => {
      build({ view: 'progress' });
      await clickMap(1);
      document.body.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
      expect(card()).toBeNull();
    });

    it('leaves Escape to a text field, an open dialog, a handler that took it, or no card at all', async () => {
      build({ view: 'progress' });
      document.body.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
      expect(logged()).toEqual([]);
      await clickMap(1);
      const input = document.body.appendChild(document.createElement('input'));
      input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
      // Controls with their own use for the key: a select, the address search's suggestions, the download panel.
      document.body.insertAdjacentHTML('beforeend', `
        <select id="a-select"></select>
        <div id="labelmap-search-box"><button id="a-suggestion"></button></div>
        <div class="map-download-control"><button id="a-format"></button></div>`);
      for (const id of ['a-select', 'a-suggestion', 'a-format']) {
        document.getElementById(id).dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
      }
      expect(card()).not.toBeNull();
      document.body.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
      const taken = new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true });
      taken.preventDefault();
      document.body.dispatchEvent(taken);
      const dialog = document.body.appendChild(document.createElement('dialog'));
      dialog.setAttribute('open', '');
      document.body.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
      expect(card()).not.toBeNull();
    });

    it('leaves Escape to an explanation that is open, wherever focus is, and takes the next one', async () => {
      build({ view: 'progress' });
      await clickMap(1);
      const tip = document.body.appendChild(document.createElement('div'));
      tip.className = 'ps-tooltip ps-tooltip--visible';
      // As psTooltip does, on the same press, before anything that bubbles up to the document hears it.
      const closeTip = () => tip.classList.remove('ps-tooltip--visible');
      document.body.addEventListener('keydown', closeTip, { once: true });
      const info = document.querySelector('.ps-region-progress .info-button');
      info.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
      expect(tip.classList.contains('ps-tooltip--visible')).toBe(false);
      expect(card()).not.toBeNull();
      info.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
      expect(card()).toBeNull();
    });
  });

  describe('a link to a neighborhood', () => {
    it('reopens it in the Progress view, framed', () => {
      build({ view: 'progress', url: '/labelMap?view=progress&regionId=1' });
      expect(card().querySelector('.ps-region-card__name').textContent).toBe('Cedar Lane');
      expect(map.fits).toHaveLength(1);
      expect(map.fits[0].options.animate).toBe(false);
      expect(card().contains(document.activeElement)).toBe(false);
      expect(logged()).toEqual([]);
    });

    it('lets an explicit viewport in the link win over the framing', () => {
      build({ view: 'progress', url: '/labelMap?view=progress&regionId=1&lat=1&lng=2&zoom=14' });
      expect(card()).not.toBeNull();
      expect(map.fits).toEqual([]);
    });

    it('reads no neighborhood from a link that names none, even where one is numbered 0', () => {
      const props = [...regionProps(), region(0, 'Zero Acres', 0.5)];
      build({ view: 'progress', props, url: '/labelMap?view=progress' });
      expect(card()).toBeNull();
      build({ view: 'progress', props, url: '/labelMap?view=progress&regionId=' });
      expect(card()).toBeNull();
    });

    it('ignores a neighborhood it does not know, and leaves regionId to the page in the Labels view', () => {
      build({ view: 'progress', url: '/labelMap?view=progress&regionId=99' });
      expect(card()).toBeNull();
      build({ url: '/labelMap?regionId=1' });
      expect(card()).toBeNull();
      expect(map.fits).toEqual([]);
    });
  });

  it('keeps the selection through a view switch, and drops regionId from the Labels URL', async () => {
    build({ view: 'progress' });
    await clickMap(1);
    choose('labelmap-view', 'labels');
    expect(card()).not.toBeNull();
    expect(query()).toEqual({});
    choose('labelmap-view', 'progress');
    expect(query()).toEqual({ view: 'progress', regionId: '1' });
  });

  it('leaves alone a regionId the link brought to the Labels view, where it means "frame this neighborhood"', async () => {
    build({ url: '/labelMap?regionId=1' });
    await clickMap(2);
    expect(query()).toEqual({ regionId: '1' });
    await clickMap(null);
    expect(query()).toEqual({ regionId: '1' });
    // In the Progress view the param is the selection, and there is none.
    choose('labelmap-view', 'progress');
    expect(query()).toEqual({ view: 'progress' });
  });

  it('takes up a view chosen on the switch before the views existed to hear it', () => {
    const views = build({
      beforeBuild: (sidebar) => { sidebar.querySelector('#labelmap-view-progress').checked = true; },
    });
    expect(views.view()).toBe('progress');
    expect(sidebar().dataset.mapView).toBe('progress');
    expect(viewChanges).toEqual(['progress']);
    expect(query()).toEqual({ view: 'progress' });
    expect(logged()).toEqual([]);
  });

  it('asks the filter\'s URL sync to rewrite only on a view switch, never for a card', async () => {
    const views = build({ view: 'progress' });
    const urlSync = { scheduleWrite: vi.fn() };
    views.attachUrlSync(urlSync);
    await clickMap(1);
    await clickMap(null);
    expect(urlSync.scheduleWrite).not.toHaveBeenCalled();
    choose('labelmap-view', 'labels');
    expect(urlSync.scheduleWrite).toHaveBeenCalledTimes(1);
  });

  it('works without a view-change callback or a logger', () => {
    delete window.logWebpageActivity;
    document.body.innerHTML = sidebarHtml();
    map = mapWithRegions();
    new LabelMapViews(map, {
      sidebar: document.getElementById('filter-sidebar'), regions: regionCollection(), mapName: 'm', claims: () => false,
    });
    expect(() => choose('labelmap-view', 'progress')).not.toThrow();
    window.logWebpageActivity = vi.fn();
  });
});
