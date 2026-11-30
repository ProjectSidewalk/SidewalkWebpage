/**
 * Tests for frontend/js/report/ReportPage.js: when the maps exist. A browser has room for about 16 WebGL contexts and a
 * region can have fifty streets, so what's pinned is that the page never holds more than its budget, however the reader
 * scrolls, and that the sidebar's controls reach every section.
 */

import { beforeEach, describe, expect, test, vi } from 'vitest';
import { loadModules, mockModule, useUtil } from './loader.js';

mockModule('i18next', () => ({ default: { language: 'en', t: (key) => key } }));
mockModule('frontend/js/common/LabelMiniCard.js', () => ({ LabelMiniCard: { placeholder: () => {
  const el = document.createElement('div');
  el.className = 'test-placeholder';
  return el;
} } }));
useUtil({ misc: { getIconImagePaths: () => ({ iconImagePath: '/icon.svg' }), labelTypeName: (type) => type } });

const STREET_COUNT = 8;
const flush = () => new Promise((resolve) => { setTimeout(resolve); });
/** @param {object} grade - The config's `grade`. @returns {Function} `util.fetchJson`, answering the config only. */
const fetchJsonStub = (grade) => vi.fn(async () => ({ grade }));

describe('ReportPage', () => {
  let ReportPage;
  let observers;
  let maps;
  let deps;
  const data = () => ({
    regionId: 10,
    cityId: 'seattle',
    basemap: { tilesUrl: null, glyphsUrl: '' },
    edges: Array.from({ length: STREET_COUNT }, (_, i) => ({
      id: i, score: 0.5, explored: true, coordinates: [[-122.33, 47.6], [-122.32, 47.6]],
    })),
    streets: Array.from({ length: STREET_COUNT }, (_, i) => ({ id: 100 + i, score: 0.5, edgeIds: [i], cards: [] })),
    places: [{ name: 'School', category: 'school', lat: 47.6, lng: -122.33, edgeId: 0, distance: 20 }],
    fixes: [{ labelId: 55, streetId: 100, edgeIds: [0], locations: [{ clusterId: 9, labelType: 'Obstacle', lat: 47.6, lng: -122.33 }] }],
  });

  /** @param {Element} target - Reports it as near the viewport or not to whichever observer watches it. */
  const intersect = (target, isIntersecting) => {
    for (const observer of observers) {
      if (observer.observed.includes(target)) observer.callback([{ target, isIntersecting }]);
    }
  };
  const live = () => maps.filter((m) => !m.destroy.mock.calls.length);

  beforeEach(async () => {
    observers = [];
    maps = [];
    vi.stubGlobal('IntersectionObserver', class {
      constructor(callback) { this.callback = callback; this.observed = []; observers.push(this); }

      observe(el) { this.observed.push(el); }

      disconnect() { this.observed = []; }
    });
    document.body.innerHTML = `
      <ol><li class="report-rank__row" data-street="100"><a href="#street-100">A</a></li></ol>
      <div id="report-region-map"></div>
      ${Array.from({ length: STREET_COUNT }, (_, i) => `<li class="report-street" id="street-${100 + i}" data-street="${100 + i}">
        <div data-street-map></div><ul data-street-cards></ul><button data-street-more hidden></button></li>`).join('')}
      <li class="report-fix" data-label-id="55"><a data-fix-map></a><a data-fix-photo></a></li>
      <fieldset id="report-color-by" hidden>
        <input type="radio" name="c" id="report-color-score" value="score" checked>
        <input type="radio" name="c" id="report-color-slope" value="slope">
        <ul id="report-slope-legend" hidden></ul>
      </fieldset>
      <div id="report-map-controls" hidden>
        <input type="checkbox" id="report-sidewalks-toggle"><ul id="report-sidewalk-legend" hidden></ul>
      </div>`;
    ({ ReportPage } = await loadModules('frontend/js/report/ReportPage.js'));
    deps = {
      createMap: vi.fn((host, options) => {
        const map = {
          host,
          options,
          destroy: vi.fn(),
          lightStreet: vi.fn(),
          setSidewalks: vi.fn(),
          setSidewalksVisible: vi.fn(),
          colorBy: vi.fn(),
          snapshot: vi.fn(async () => 'data:image/png;base64,AAAA'),
        };
        maps.push(map);
        return map;
      }),
      fetchCards: vi.fn(async (ids) => new Map(ids.map((id) => [id, { label: { label_id: id } }]))),
      buildCard: vi.fn(() => ({ render: vi.fn(), refitTags: vi.fn(), loadImage: vi.fn(() => Promise.resolve(true)) })),
      log: vi.fn(),
    };
  });

  test('builds no map until its section nears the viewport', () => {
    new ReportPage(data(), deps).start();
    expect(deps.createMap).not.toHaveBeenCalled();
    intersect(document.querySelector('[data-street="100"].report-street'), true);
    expect(deps.createMap).toHaveBeenCalledTimes(1);
  });

  test('never holds more live maps than its budget, however many sections are near', () => {
    new ReportPage(data(), deps).start();
    for (const element of document.querySelectorAll('.report-street')) {
      intersect(element, true);
      expect(live().length).toBeLessThanOrEqual(ReportPage.MAX_LIVE_MAPS);
    }
    expect(live()).toHaveLength(ReportPage.MAX_LIVE_MAPS);
  });

  test('a section that went without a map gets one when another leaves, though it never moved itself', () => {
    new ReportPage(data(), deps).start();
    const elements = [...document.querySelectorAll('.report-street')];
    for (const element of elements) intersect(element, true);
    const before = maps.length;

    intersect(elements[0], false);
    expect(live()).toHaveLength(ReportPage.MAX_LIVE_MAPS);
    expect(maps).toHaveLength(before + 1);
  });

  test('gives its maps to the sections closest to the viewport, not the first to arrive', () => {
    const elements = [...document.querySelectorAll('.report-street')];
    elements.forEach((element, i) => {
      // The last section is on screen; the rest run away from it.
      const top = (elements.length - 1 - i) * 2000;
      element.getBoundingClientRect = () => ({ top, bottom: top + 100 });
    });
    new ReportPage(data(), deps).start();
    for (const element of elements) intersect(element, true);
    const lit = elements.filter((element) => {
      const host = element.querySelector('[data-street-map]');
      return live().some((map) => map.host === host);
    });
    expect(lit).toEqual(elements.slice(-ReportPage.MAX_LIVE_MAPS));
  });

  test('frees a map when its section leaves, and rebuilds it on return', () => {
    new ReportPage(data(), deps).start();
    const element = document.querySelector('.report-street');
    intersect(element, true);
    intersect(element, false);
    expect(live()).toHaveLength(0);
    intersect(element, true);
    expect(live()).toHaveLength(1);
    expect(maps).toHaveLength(2);
  });

  test('every map gets the places and its own "Places" switch, whose flips are logged by map', () => {
    const page = new ReportPage(data(), deps);
    page.start();
    intersect(document.getElementById('report-region-map'), true);
    intersect(document.getElementById('street-100'), true);
    const [region, street] = maps;
    expect(region.options.places).toEqual(data().places);
    expect(street.options.places).toEqual(data().places);
    region.options.onPlacesToggle(false);
    expect(deps.log).toHaveBeenCalledWith('Report_PlacesToggle_Shown=false_Map=Region');
    street.options.onPlacesToggle(false);
    expect(deps.log).toHaveBeenCalledWith('Report_PlacesToggle_Shown=false_Map=Street');
  });

  test('passes every map the city\'s basemap', () => {
    new ReportPage(data(), deps).start();
    intersect(document.querySelector('.report-street'), true);
    expect(maps[0].options.basemap).toEqual({ tilesUrl: null, glyphsUrl: '' });
  });

  test('links a list row and the region map, both ways', () => {
    new ReportPage(data(), deps).start();
    intersect(document.getElementById('report-region-map'), true);
    const row = document.querySelector('.report-rank__row');

    row.dispatchEvent(new MouseEvent('mouseenter'));
    expect(maps[0].lightStreet).toHaveBeenLastCalledWith(100);
    row.dispatchEvent(new MouseEvent('mouseleave'));
    expect(maps[0].lightStreet).toHaveBeenLastCalledWith(null);

    maps[0].options.onStreetHover(100);
    expect(row.classList.contains('is-highlighted')).toBe(true);
    maps[0].options.onStreetHover(null);
    expect(row.classList.contains('is-highlighted')).toBe(false);
  });

  test('a click anywhere on a list row follows its name; its other links and a text selection keep their own', () => {
    document.querySelector('.report-rank__row').innerHTML = `
      <span class="report-rank__position">1</span>
      <span><a class="report-rank__name" href="#street-100">A</a><span class="report-place" title="School"></span></span>
      <a class="report-rank__score" href="#tool">1.5</a>`;
    new ReportPage(data(), deps).start();
    const name = /** @type {HTMLElement} */ (document.querySelector('.report-rank__name'));
    const follow = vi.spyOn(name, 'click');

    /** @type {HTMLElement} */ (document.querySelector('.report-rank__position')).click();
    /** @type {HTMLElement} */ (document.querySelector('.report-place')).click();
    expect(follow).toHaveBeenCalledTimes(2);

    /** @type {HTMLElement} */ (document.querySelector('.report-rank__score')).click();
    expect(follow).toHaveBeenCalledTimes(2);

    const selection = vi.spyOn(window, 'getSelection').mockReturnValue(/** @type {any} */ ({ toString: () => 'A' }));
    /** @type {HTMLElement} */ (document.querySelector('.report-rank__position')).click();
    expect(follow).toHaveBeenCalledTimes(2);
    selection.mockRestore();
  });

  test('clicking a segment on the region map shows its row, opening the fold it may be in; an unlisted one does nothing', () => {
    document.getElementById('report-region-map').insertAdjacentHTML('beforebegin',
      '<details><ol><li class="report-rank__row" data-street="300"><a href="/accessScore">Far</a></li></ol></details>');
    new ReportPage(data(), deps).start();
    intersect(document.getElementById('report-region-map'), true);
    const row = document.querySelector('[data-street="300"].report-rank__row');
    row.scrollIntoView = vi.fn();
    maps[0].options.onStreetClick(999);
    expect(deps.log).not.toHaveBeenCalledWith('Report_RegionMapClick');
    maps[0].options.onStreetClick(300);
    expect(row.closest('details').open).toBe(true);
    expect(row.classList.contains('is-selected')).toBe(true);
    expect(row.scrollIntoView).toHaveBeenCalled();
    expect(maps[0].lightStreet).toHaveBeenLastCalledWith(300);
    expect(window.location.hash).not.toBe('#street-300');
  });

  test('sidewalks start off; the switch reaches every map and shows its key', () => {
    new ReportPage(data(), deps).start();
    intersect(document.querySelector('.report-street'), true);
    expect(maps[0].setSidewalksVisible).toHaveBeenLastCalledWith(false);
    const toggle = document.getElementById('report-sidewalks-toggle');
    toggle.checked = true;
    toggle.dispatchEvent(new Event('change'));
    expect(maps[0].setSidewalksVisible).toHaveBeenLastCalledWith(true);
    expect(document.getElementById('report-sidewalk-legend').hidden).toBe(false);
    expect(deps.log).toHaveBeenCalledWith('Report_SidewalksToggle_Shown=true');
  });

  test('each side reaches the maps with its street, which is how it takes the street\'s color', async () => {
    useUtil({ fetchJson: vi.fn(async () => ({ features: [{
      geometry: { type: 'LineString', coordinates: [] },
      properties: { presence: 'present', street_side: 'left', street_edge_id: 3, label_count: 4 },
    }] })) });
    new ReportPage(data(), deps).start();
    intersect(document.getElementById('report-region-map'), true);
    await vi.waitFor(() => expect(maps[0].setSidewalks).toHaveBeenCalled());
    expect(maps[0].setSidewalks.mock.lastCall[0].features[0].properties)
      .toEqual({ presence: 'present', street_side: 'left', street_edge_id: 3 });
  });

  describe('coloring by slope', () => {
    const graded = () => {
      const d = data();
      d.edges[0].grade = 0.09;
      return d;
    };

    test('stays hidden, and asks for nothing, in a region with no grade', async () => {
      useUtil({ fetchJson: fetchJsonStub({ sources: ['x'], map_class_breaks: [0.05] }) });
      new ReportPage(data(), deps).start();
      await flush();
      expect(document.getElementById('report-color-by').hidden).toBe(true);
    });

    test('stays hidden where the city has no slope classes', async () => {
      useUtil({ fetchJson: fetchJsonStub({ sources: [], map_class_breaks: [] }) });
      new ReportPage(graded(), deps).start();
      await flush();
      expect(document.getElementById('report-color-by').hidden).toBe(true);
    });

    test('reaches the region map and every street map, and a map built later', async () => {
      useUtil({ fetchJson: fetchJsonStub({ sources: ['x'], map_class_breaks: [0.05, 0.083] }) });
      new ReportPage(graded(), deps).start();
      await flush();
      const group = document.getElementById('report-color-by');
      expect(group.hidden).toBe(false);
      intersect(document.getElementById('report-region-map'), true);
      const slope = document.getElementById('report-color-slope');
      slope.checked = true;
      slope.dispatchEvent(new Event('change', { bubbles: true }));
      expect(maps[0].colorBy).toHaveBeenLastCalledWith([0.05, 0.083]);
      expect(document.getElementById('report-slope-legend').hidden).toBe(false);
      expect(deps.log).toHaveBeenCalledWith('Report_ColorBy_Slope');

      intersect(document.querySelector('.report-street'), true);
      expect(maps[1].colorBy).toHaveBeenLastCalledWith([0.05, 0.083]);
    });
  });

  describe('weights', () => {
    const CONFIG = {
      scored_types: ['Obstacle'], presets: { default: { Obstacle: 1 } }, grade: { sources: [] },
      type_weights: { Obstacle: { base_weight: -1 } },
    };
    let fetchJson;
    const weighted = (types, custom = false, flags = {}) => ({
      ...data(), weights: { types, grade: 1, custom, gradeOnly: false, hasGrade: false, ...flags },
      contributions: { Obstacle: -0.4 },
    });

    beforeEach(() => {
      document.body.insertAdjacentHTML('beforeend', `
        <div id="report-weights-control" hidden>
          <button id="acs-weights-toggle" aria-expanded="false"><img alt="" data-down-src="d" data-up-src="u"></button>
          <span id="acs-weights-summary"></span><button id="acs-reset" hidden></button>
          <div id="acs-weights" hidden></div><p id="acs-weights-flash"></p>
        </div>`);
      fetchJson = vi.fn(async (url) => (url.startsWith('/v3/api/accessScoreConfig') ? CONFIG : { features: [] }));
      useUtil({ fetchJson });
      deps.navigate = vi.fn();
      sessionStorage.clear();
    });

    test('appear with the config, folded, on the weights the server scored under', async () => {
      new ReportPage(weighted({ Obstacle: 1 }), deps).start();
      await flush();
      expect(document.getElementById('report-weights-control').hidden).toBe(false);
      expect(document.getElementById('acs-weights').hidden).toBe(true);
      expect(document.getElementById('acs-weight-Obstacle').value).toBe('1');
      expect(document.querySelector('.ps-weight__bar').classList.contains('ps-weight__bar--problem')).toBe(true);
    });

    test('a link\'s custom weights open the panel on them', async () => {
      new ReportPage(weighted({ Obstacle: 2 }, true), deps).start();
      await flush();
      expect(document.getElementById('acs-weights').hidden).toBe(false);
      expect(document.getElementById('acs-weight-Obstacle').value).toBe('2');
      expect(document.getElementById('acs-reset').hidden).toBe(false);
    });

    test('stay away if the config fails, leaving the report as it is', async () => {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      fetchJson.mockRejectedValue(new Error('offline'));
      new ReportPage(weighted({ Obstacle: 1 }), deps).start();
      await flush();
      expect(document.getElementById('report-weights-control').hidden).toBe(true);
      warn.mockRestore();
    });

    test('a drag only moves the slider; letting go reopens the report under the new weights, and logs', async () => {
      window.history.replaceState(null, '', '/report/neighborhood/10#report-streets-title');
      new ReportPage(weighted({ Obstacle: 1 }), deps).start();
      await flush();
      const slider = document.getElementById('acs-weight-Obstacle');
      slider.value = '2';
      slider.dispatchEvent(new Event('input'));
      expect(deps.navigate).not.toHaveBeenCalled();
      slider.dispatchEvent(new Event('change'));
      expect(deps.log).toHaveBeenCalledWith('Report_Weight_Obstacle_value=2');
      const url = new URL(deps.navigate.mock.calls[0][0]);
      expect(url.pathname).toBe('/report/neighborhood/10');
      expect(url.searchParams.get('w')).toBe('Obstacle:2');
      expect(url.hash).toBe('#report-streets-title');
    });

    test('letting go keeps the slope settings in a link that the panel does not set', async () => {
      window.history.replaceState(null, '', '/report/neighborhood/10?gs=w:0.5,s:mean_grade,b:0.125');
      new ReportPage(weighted({ Obstacle: 1 }), deps).start();
      await flush();
      const slider = document.getElementById('acs-weight-Obstacle');
      slider.value = '2';
      slider.dispatchEvent(new Event('change'));
      const gs = new URL(deps.navigate.mock.calls[0][0]).searchParams.get('gs').split(',');
      expect(gs).toEqual(expect.arrayContaining(['s:mean_grade', 'b:0.125']));
      expect(gs).toContain('w:0.5'); // This city has no slope, so the panel sets no grade weight.
    });

    test('Reset reopens the report on the engine\'s own weights, with no weights in the link', async () => {
      window.history.replaceState(null, '', '/report/neighborhood/10?w=Obstacle:2&gs=b:0.125');
      new ReportPage(weighted({ Obstacle: 2 }, true), deps).start();
      await flush();
      document.getElementById('acs-reset').click();
      expect(deps.log).toHaveBeenCalledWith('Report_Reset');
      const url = new URL(deps.navigate.mock.calls[0][0]);
      expect(url.searchParams.has('w')).toBe(false);
      expect(url.searchParams.has('gs')).toBe(false);
      expect(document.getElementById('acs-weight-Obstacle').value).toBe('1');
    });

    describe('"Include grade"', () => {
      const graded = {
        ...CONFIG, grade: { sources: ['usgs'] },
        grade_scoring: { defaults: { weight: 1 }, weight_range: { min: 0, max: 3 } },
      };
      /** @param {boolean} checked - Whether the page was scored with grade. @returns {HTMLInputElement} */
      const addToggle = (checked) => {
        document.body.insertAdjacentHTML('beforeend', `<section id="report-grade-control" hidden>
          <input type="checkbox" id="report-grade-toggle"${checked ? ' checked' : ''}></section>`);
        return /** @type {HTMLInputElement} */ (document.getElementById('report-grade-toggle'));
      };
      const flip = (toggle) => {
        toggle.checked = !toggle.checked;
        toggle.dispatchEvent(new Event('change'));
      };
      const gradeSlider = () => /** @type {HTMLInputElement} */ (document.getElementById('acs-weight-grade'));

      beforeEach(() => {
        fetchJson.mockImplementation(async (url) => (url.startsWith('/v3/api/accessScoreConfig') ? graded : {}));
      });

      test('off reopens the report with grade left out, leaving the panel as this page was scored', async () => {
        const toggle = addToggle(true);
        window.history.replaceState(null, '', '/report/neighborhood/10');
        new ReportPage(weighted({ Obstacle: 1 }, false, { hasGrade: true }), deps).start();
        await flush();
        expect(document.getElementById('report-grade-control').hidden).toBe(false);
        flip(toggle);
        expect(deps.log).toHaveBeenCalledWith('Report_Grade_Off');
        expect(new URL(deps.navigate.mock.calls[0][0]).searchParams.get('gs')).toBe('w:0');
        // Back may bring this page back from the cache: its sliders must still say what it was scored with.
        expect(gradeSlider().value).toBe('1');
      });

      test('on, from a page without grade, reopens it on the engine\'s own weights', async () => {
        const toggle = addToggle(false);
        window.history.replaceState(null, '', '/report/neighborhood/10?gs=w:0');
        const page = { ...weighted({ Obstacle: 1 }, true, { gradeOnly: true, hasGrade: true }) };
        page.weights = { ...page.weights, grade: 0 };
        new ReportPage(page, deps).start();
        await flush();
        // Grade alone left out has its own switch and stamp, so the sliders stay folded.
        expect(document.getElementById('acs-weights').hidden).toBe(true);
        flip(toggle);
        expect(deps.log).toHaveBeenCalledWith('Report_Grade_On');
        const on = new URL(deps.navigate.mock.calls[0][0]);
        expect(on.searchParams.has('gs')).toBe(false);
        expect(on.searchParams.has('w')).toBe(false);
      });

      test('goes back to what the page was scored with on every pageshow', async () => {
        const toggle = addToggle(true);
        new ReportPage(weighted({ Obstacle: 1 }, false, { hasGrade: true }), deps).start();
        await flush();
        toggle.checked = false;
        window.dispatchEvent(new Event('pageshow'));
        expect(toggle.checked).toBe(true);
      });

      test('stays hidden where grade lowers none of the neighborhood\'s scores, though the city has a grade', async () => {
        addToggle(true);
        new ReportPage(weighted({ Obstacle: 1 }), deps).start();
        await flush();
        expect(document.getElementById('report-grade-control').hidden).toBe(true);
      });
    });

    test('"Include grade" stays hidden in a city with no sampled grade', async () => {
      document.body.insertAdjacentHTML('beforeend', `
        <section id="report-grade-control" hidden><input type="checkbox" id="report-grade-toggle" checked></section>`);
      new ReportPage(weighted({ Obstacle: 1 }), deps).start();
      await flush();
      expect(document.getElementById('report-grade-control').hidden).toBe(true);
    });

    test('the reopened report scrolls back to where the reader was', () => {
      const scrollTo = vi.spyOn(window, 'scrollTo').mockImplementation(() => {});
      sessionStorage.setItem('report:scrollY', '640');
      new ReportPage(weighted({ Obstacle: 1 }), deps).start();
      expect(scrollTo).toHaveBeenCalledWith(0, 640);
      expect(sessionStorage.getItem('report:scrollY')).toBeNull();
      scrollTo.mockRestore();
    });
  });

  test('printing fills the fixes\' panes, once, however many ask: photo, then the map as a still picture', async () => {
    const page = new ReportPage(data(), deps);
    page.start();
    deps.fetchCards.mockResolvedValue(new Map([[55, {
      thumbnailUrl: '/thumb/55.jpg', cropMarker: { x: 0.25, y: 0.6 }, label: {},
    }]]));
    const done = Promise.all([page.prepareForPrint(), page.prepareForPrint()]);
    const photo = await vi.waitFor(() => {
      const img = document.querySelector('[data-fix-photo] img');
      if (!img) throw new Error('no photo yet');
      return img;
    });
    expect(photo.getAttribute('src')).toBe('/thumb/55.jpg');
    const marker = /** @type {HTMLElement} */ (document.querySelector('[data-fix-photo] .report-fix__marker'));
    // A 3:2 photo cover-fitted into the square pane loses its sides, so a quarter across the photo is an eighth here.
    expect(marker.style.getPropertyValue('--report-marker-x')).toBe('0.125');
    expect(marker.style.getPropertyValue('--report-marker-y')).toBe('0.6');
    photo.dispatchEvent(new Event('load'));
    await done;
    expect(deps.fetchCards.mock.calls.filter(([ids]) => ids.includes(55))).toHaveLength(1);
    const still = maps.find((m) => m.options.still);
    expect(still.options.center).toEqual([-122.33, 47.6]);
    expect(still.options.focusEdgeIds).toEqual([0]);
    expect(still.destroy).toHaveBeenCalled();
    expect(document.querySelector('.report-fix__still').getAttribute('src')).toBe('data:image/png;base64,AAAA');
  });

  test('a fix with no photo gets Gallery\'s placeholder, and one whose map never settles keeps its sketch', async () => {
    deps.createMap.mockImplementation((host, options) => {
      const map = { host, options, destroy: vi.fn(), colorBy: vi.fn(), snapshot: vi.fn(async () => null) };
      maps.push(map);
      return map;
    });
    deps.fetchCards.mockResolvedValue(new Map());
    const page = new ReportPage(data(), deps);
    page.start();
    await page.loadFixes();
    expect(document.querySelector('[data-fix-photo] .test-placeholder')).not.toBeNull();
    expect(document.querySelector('.report-fix__still')).toBeNull();
    expect(document.querySelector('[data-fix-map] .report-map__sketch')).not.toBeNull();
    expect(document.querySelector('.report-fix__live')).toBeNull();
  });
  describe('the worst-problems map', () => {
    const problems = [
      { clusterId: 1, labelId: 11, labelType: 'Obstacle', lat: 47.6, lng: -122.33 },
      { clusterId: 2, labelId: 22, labelType: 'NoCurbRamp', lat: 47.6, lng: -122.32 },
    ];
    let popup;
    const worstData = () => ({ ...data(), worst: problems });
    const worstMap = () => maps.find((m) => m.options.problems);

    beforeEach(() => {
      document.body.insertAdjacentHTML('beforeend', `
        <div id="report-worst-map"></div>
        <ul>
          <li class="report-worst__type" data-label-type="Obstacle"><a href="#">1</a></li>
          <li class="report-worst__type" data-label-type="NoCurbRamp"><a href="#">1</a></li>
        </ul>
`);
      popup = { isOpen: vi.fn(() => true) };
      const make = deps.createMap.getMockImplementation();
      deps.createMap.mockImplementation((host, options) => {
        const map = make(host, options);
        Object.assign(map, { lightType: vi.fn(), refitProblem: vi.fn(), openProblem: vi.fn((problem, content) => {
          map.popupContent = content;
          return popup;
        }) });
        return map;
      });
    });

    test('is built only once it nears the viewport, with the problems and no street to focus', () => {
      new ReportPage(worstData(), deps).start();
      expect(worstMap()).toBeUndefined();
      intersect(document.getElementById('report-worst-map'), true);
      expect(worstMap().options.problems).toEqual(problems);
      expect(worstMap().options.focusEdgeIds).toBeUndefined();
      expect(worstMap().options.places).toEqual(data().places);
      worstMap().options.onPlacesToggle(false);
      expect(deps.log).toHaveBeenCalledWith('Report_PlacesToggle_Shown=false_Map=Worst');
    });

    test('a type\'s row lights its dots and a dot lights its row; a sweep logs each type once', () => {
      new ReportPage(worstData(), deps).start();
      intersect(document.getElementById('report-worst-map'), true);
      const [obstacle, ramp] = document.querySelectorAll('.report-worst__type');
      obstacle.dispatchEvent(new Event('mouseenter'));
      obstacle.dispatchEvent(new Event('mouseleave'));
      obstacle.dispatchEvent(new Event('mouseenter'));
      expect(worstMap().lightType).toHaveBeenLastCalledWith('Obstacle');
      expect(obstacle.classList.contains('is-highlighted')).toBe(true);
      expect(deps.log.mock.calls.filter(([e]) => e === 'Report_WorstTypeHover_LabelType=Obstacle')).toHaveLength(1);

      worstMap().options.onProblemHover('NoCurbRamp');
      expect(ramp.classList.contains('is-highlighted')).toBe(true);
      expect(obstacle.classList.contains('is-highlighted')).toBe(false);
      worstMap().options.onProblemHover(null);
      expect(worstMap().lightType).toHaveBeenLastCalledWith(null);
    });

    test('a dot opens its label\'s Gallery card over the map, and logs its type', async () => {
      new ReportPage(worstData(), deps).start();
      intersect(document.getElementById('report-worst-map'), true);
      worstMap().options.onProblemClick(problems[1], [-122.32, 47.6]);
      expect(deps.log).toHaveBeenCalledWith('Report_WorstMapClick_LabelType=NoCurbRamp');
      expect(worstMap().openProblem).toHaveBeenCalledWith(problems[1], expect.any(HTMLElement));
      await flush();
      expect(deps.fetchCards).toHaveBeenCalledWith([22]);
      const card = deps.buildCard.mock.results.at(-1).value;
      expect(card.render).toHaveBeenCalledWith(worstMap().popupContent);
      // Once for the card replacing its loading line, once more for its photo: each can push it past the map's edge.
      expect(worstMap().refitProblem).toHaveBeenCalledTimes(2);
    });

    test('a dot whose labels were all rejected says so, and fetches nothing', async () => {
      new ReportPage(worstData(), deps).start();
      intersect(document.getElementById('report-worst-map'), true);
      worstMap().options.onProblemClick({ ...problems[0], labelId: null }, [-122.33, 47.6]);
      await flush();
      expect(worstMap().popupContent.textContent).toBe('report:worst.rejected');
      expect(deps.fetchCards).not.toHaveBeenCalledWith([null]);
    });

    test('a card that fails to build says so rather than loading forever', async () => {
      deps.buildCard.mockImplementationOnce(() => { throw new Error('bad entry'); });
      vi.spyOn(console, 'error').mockImplementation(() => {});
      new ReportPage(worstData(), deps).start();
      intersect(document.getElementById('report-worst-map'), true);
      worstMap().options.onProblemClick(problems[0], [-122.33, 47.6]);
      await flush();
      expect(worstMap().popupContent.textContent).toBe('report:worst.unavailable');
    });

    test('a focused row stays lit when the pointer leaves it', () => {
      new ReportPage(worstData(), deps).start();
      intersect(document.getElementById('report-worst-map'), true);
      const [obstacle, ramp] = document.querySelectorAll('.report-worst__type');
      obstacle.querySelector('a').focus();
      ramp.dispatchEvent(new Event('mouseenter'));
      ramp.dispatchEvent(new Event('mouseleave'));
      expect(worstMap().lightType).toHaveBeenLastCalledWith('Obstacle');
      expect(obstacle.classList.contains('is-highlighted')).toBe(true);
    });

    test('closing a dot\'s card is logged', () => {
      new ReportPage(worstData(), deps).start();
      intersect(document.getElementById('report-worst-map'), true);
      worstMap().options.onProblemClose();
      expect(deps.log).toHaveBeenCalledWith('Report_WorstCardClose');
    });

    test('a card the server can\'t serve says so, and one closed before it arrives is never drawn', async () => {
      deps.fetchCards.mockResolvedValueOnce(new Map());
      new ReportPage(worstData(), deps).start();
      intersect(document.getElementById('report-worst-map'), true);
      worstMap().options.onProblemClick(problems[0], [-122.33, 47.6]);
      await flush();
      expect(worstMap().popupContent.textContent).toBe('report:worst.unavailable');

      popup.isOpen.mockReturnValue(false);
      const built = deps.buildCard.mock.calls.length;
      worstMap().options.onProblemClick(problems[0], [-122.33, 47.6]);
      await flush();
      expect(deps.buildCard.mock.calls.length).toBe(built);
    });

  });

  describe('story read-more', () => {
    /** @param {number} scrollHeight - The story's full height; its clamped box is 132px. */
    const addStory = (scrollHeight) => {
      document.body.insertAdjacentHTML('beforeend', `
        <ol class="report-stories" data-read-more="Read more" data-read-less="Read less">
          <li><blockquote class="report-story__text">A story</blockquote></li>
        </ol>`);
      const text = document.querySelector('.report-story__text');
      Object.defineProperty(text, 'scrollHeight', { value: scrollHeight });
      Object.defineProperty(text, 'clientHeight', { value: 132 });
      return text;
    };

    test('a story that fits its card gets no toggle', () => {
      addStory(100);
      new ReportPage(data(), deps).start();
      expect(document.querySelector('.report-story__read-more')).toBeNull();
    });

    test('a clamped story toggles open and shut, announcing its state and logging each change', () => {
      const text = addStory(400);
      new ReportPage(data(), deps).start();
      const toggle = document.querySelector('.report-story__read-more');
      expect(toggle.textContent).toBe('Read more');
      toggle.click();
      expect(text.classList.contains('is-expanded')).toBe(true);
      expect(toggle.getAttribute('aria-expanded')).toBe('true');
      expect(toggle.textContent).toBe('Read less');
      expect(deps.log).toHaveBeenCalledWith('Report_StoryReadMore_Expanded=true');
      toggle.click();
      expect(toggle.getAttribute('aria-expanded')).toBe('false');
      expect(deps.log).toHaveBeenCalledWith('Report_StoryReadMore_Expanded=false');
    });
  });
});
