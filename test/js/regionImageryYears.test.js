/**
 * Tests for the neighborhood card's imagery-year chart (frontend/js/ps-map/regionImageryYears.js, #6150): the
 * sentence it stands for, its bars on one axis of years and one scale, its year labels, the sentence that replaces
 * it where the streets were explored on the newest imagery, and its one request per neighborhood.
 */

import { loadModules } from './loader.js';
import { stubI18n } from './support/regionProgressHarness.js';

describe('regionImageryYears', () => {
  let lib;

  beforeEach(async () => {
    document.body.innerHTML = '';
    stubI18n();
    lib = await loadModules('frontend/js/ps-map/regionImageryYears.js');
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  /** A neighborhood mostly explored on 2022 imagery, whose newest imagery is mostly from 2026. */
  const years = (more = {}) => ({
    region_id: 7,
    explored: [{ year: 2019, distance_m: 1000 }, { year: 2022, distance_m: 20000 }],
    newest: [{ year: 2022, distance_m: 400 }, { year: 2026, distance_m: 80000 }],
    explored_year: 2022,
    newest_year: 2026,
    explored_on_newest: false,
    ...more,
  });
  const barsOf = (chart, name) => [...chart.querySelectorAll(`.ps-region-years__chart .ps-region-years__bar--${name}`)]
    .map((bar) => `${bar.dataset.year}:${bar.style.gridColumn}:${bar.style.height}`);

  describe('the sentence', () => {
    it('names the year most streets were explored on and the year most of the newest imagery is from', () => {
      expect(lib.imageryYearsSummary(years())).toBe('progress-years-summary explored=2022 newest=2026');
    });

    it('says only what is known when one of the two is missing', () => {
      expect(lib.imageryYearsSummary(years({ explored: [], explored_year: undefined })))
        .toBe('progress-years-newest-only newest=2026');
      expect(lib.imageryYearsSummary(years({ newest: [], newest_year: undefined })))
        .toBe('progress-years-explored-only explored=2022');
    });

    it('says so when the backend finds the streets explored on the newest imagery', () => {
      expect(lib.imageryYearsSummary(years({ explored_on_newest: true }))).toBe('progress-years-same');
    });

    it('is nothing when no street has a dated image either way', () => {
      const empty = years({ explored: [], newest: [], explored_year: undefined, newest_year: undefined });
      expect(lib.imageryYearsSummary(empty)).toBeNull();
      expect(lib.imageryYearsChart(empty)).toBeNull();
    });
  });

  describe('the chart', () => {
    it('is an image named by the sentence, with its key and labels left to that name', () => {
      const chart = lib.imageryYearsChart(years());
      const image = chart.querySelector('[role="img"]');
      expect(image.getAttribute('aria-label')).toBe('progress-years-summary explored=2022 newest=2026');
      expect(chart.querySelector('.ps-region-years__key').getAttribute('aria-hidden')).toBe('true');
      expect(chart.querySelector('.ps-region-years__ticks').getAttribute('aria-hidden')).toBe('true');
      expect([...chart.querySelectorAll('.ps-region-years__key-item')].map((item) => item.textContent))
        .toEqual(['progress-years-key-explored', 'progress-years-key-newest']);
    });

    it('puts both series on one axis of years, from the earliest year of either to the latest', () => {
      const chart = lib.imageryYearsChart(years());
      // 2019 to 2026: eight columns, a year's bar in its own column above and below.
      expect(chart.querySelector('.ps-region-years__chart').style.gridTemplateColumns).toBe('repeat(8, 1fr)');
      expect(barsOf(chart, 'explored').map((bar) => bar.split(':').slice(0, 2).join(':')))
        .toEqual(['2019:1', '2022:4']);
      expect(barsOf(chart, 'newest').map((bar) => bar.split(':').slice(0, 2).join(':')))
        .toEqual(['2022:4', '2026:8']);
    });

    it('draws both halves to one scale, the longest bar of either at full height', () => {
      const chart = lib.imageryYearsChart(years());
      expect(barsOf(chart, 'explored')).toEqual(['2019:1:1.25%', '2022:4:25%']);
      expect(barsOf(chart, 'newest')).toEqual(['2022:4:0.5%', '2026:8:100%']);
    });

    it('draws no bar for a year with no street', () => {
      const chart = lib.imageryYearsChart(years({
        explored: [{ year: 2019, distance_m: 0 }, { year: 2022, distance_m: 20000 }],
      }));
      expect(barsOf(chart, 'explored')).toEqual(['2022:4:25%']);
    });

    it('labels the first year, the last, and one between them', () => {
      const ticks = [...lib.imageryYearsChart(years()).querySelectorAll('.ps-region-years__tick')];
      expect(ticks.map((tick) => tick.textContent)).toEqual(['2019', '2022', '2026']);
      expect(ticks[0].style.left).toBe('0px');
      expect(ticks[2].style.right).toBe('0px');
      // Centered under its own column: the fourth of eight.
      expect(ticks[1].style.left).toBe('43.75%');
      expect(ticks[1].classList.contains('ps-region-years__tick--middle')).toBe(true);
    });

    it('labels only the ends of a short axis, and a single year once', () => {
      expect(lib.tickPositions(1)).toEqual([0]);
      expect(lib.tickPositions(2)).toEqual([0, 1]);
      expect(lib.tickPositions(4)).toEqual([0, 3]);
      expect(lib.tickPositions(5)).toEqual([0, 2, 4]);
    });

    it('is one sentence and no chart where the streets were explored on the newest imagery', () => {
      const same = lib.imageryYearsChart(years({ explored_on_newest: true }));
      expect(same.tagName).toBe('P');
      expect(same.textContent).toBe('progress-years-same');
      expect(same.querySelector('[role="img"]')).toBeNull();
    });
  });

  describe('the request', () => {
    const respond = (body, ok = true) => vi.fn(() => Promise.resolve({ ok, json: () => Promise.resolve(body) }));

    it('asks once per neighborhood, and again for another', async () => {
      const fetched = respond(years());
      vi.stubGlobal('fetch', fetched);
      expect(await lib.fetchImageryYears(7)).toEqual(years());
      await lib.fetchImageryYears(7);
      await lib.fetchImageryYears(3);
      expect(fetched.mock.calls.map(([url]) => url)).toEqual(['/regions/7/imageryYears', '/regions/3/imageryYears']);
    });

    it('answers null for a failure, and asks again the next time', async () => {
      const failing = vi.fn(() => Promise.reject(new Error('offline')));
      vi.stubGlobal('fetch', failing);
      expect(await lib.fetchImageryYears(7)).toBeNull();
      vi.stubGlobal('fetch', respond(null, false));
      expect(await lib.fetchImageryYears(7)).toBeNull();
      const fetched = respond(years());
      vi.stubGlobal('fetch', fetched);
      expect(await lib.fetchImageryYears(7)).toEqual(years());
      expect(fetched).toHaveBeenCalledTimes(1);
    });
  });
});
