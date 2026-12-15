/**
 * Tests for the neighborhood card's imagery years (frontend/js/ps-map/regionImageryYears.js, #6150): which years a
 * row shows and what folds into "+ older", where chips land on a rail, the two forms on trial (two rows on one axis
 * of years, or one sentence with the years as chips), and the one request per neighborhood.
 */

import { loadModules, useUtil } from './loader.js';
import { stubI18n } from './support/regionProgressHarness.js';

describe('regionImageryYears', () => {
  let lib;

  beforeEach(async () => {
    document.body.innerHTML = '';
    stubI18n();
    useUtil({ longDistanceToString: (km, precision) => `${km.toFixed(precision)} km` });
    lib = await loadModules('frontend/js/ps-map/regionImageryYears.js');
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    window.history.replaceState(null, '', '/');
  });

  /** A neighborhood mostly explored on 2022 imagery, whose newest imagery is mostly from 2026. */
  const years = (more = {}) => ({
    region_id: 7,
    explored: [
      { year: 2011, distance_m: 900 }, { year: 2019, distance_m: 600 }, { year: 2022, distance_m: 24000 },
      { year: 2025, distance_m: 22000 },
    ],
    newest: [{ year: 2022, distance_m: 400 }, { year: 2025, distance_m: 8700 }, { year: 2026, distance_m: 88000 }],
    explored_year: 2022,
    newest_year: 2026,
    explored_on_newest: false,
    ...more,
  });
  /** @returns {string[]} A rail's chips, in order, as the eye reads them: text hidden from it is left out. */
  const seen = (root, name) => [...root.querySelectorAll(`.ps-region-years__rail--${name} .ps-region-years__chip`)]
    .map((chip) => [...chip.children].filter((part) => !part.classList.contains('sr-only'))
      .map((part) => part.textContent).join(''));
  const chipText = (year, distance) => `progress-years-chip year=${year} distance=${distance}`;

  describe('the years a row shows', () => {
    it('are its largest, oldest first, with the older rest folded into one length', () => {
      expect(lib.yearChips(years().explored)).toEqual({
        shown: [{ year: 2022, distance_m: 24000 }, { year: 2025, distance_m: 22000 }], olderMeters: 1500,
      });
    });

    it('are three at most, and a year under a twentieth of the row is left out unless it is the largest', () => {
      const many = [2018, 2019, 2020, 2021].map((year, i) => ({ year, distance_m: 1000 * (i + 1) }));
      expect(lib.yearChips(many).shown.map(({ year }) => year)).toEqual([2019, 2020, 2021]);
      expect(lib.yearChips([{ year: 2026, distance_m: 990 }, { year: 2025, distance_m: 10 }]).shown)
        .toEqual([{ year: 2026, distance_m: 990 }]);
    });

    it('say nothing of older years that hold too little, or of small years among the ones shown', () => {
      expect(lib.yearChips(years().newest).olderMeters).toBe(0);
      const between = [{ year: 2020, distance_m: 5000 }, { year: 2023, distance_m: 100 }, { year: 2026, distance_m: 5000 }];
      expect(lib.yearChips(between)).toEqual({
        shown: [{ year: 2020, distance_m: 5000 }, { year: 2026, distance_m: 5000 }], olderMeters: 0,
      });
    });

    it('are none for a series with no street', () => {
      expect(lib.yearChips([])).toEqual({ shown: [], olderMeters: 0 });
      expect(lib.yearChips([{ year: 2022, distance_m: 0 }])).toEqual({ shown: [], olderMeters: 0 });
    });
  });

  describe('placing chips on a rail', () => {
    it('puts the axis\u2019 first year flush left and its last flush right, each where its year is', () => {
      expect(lib.placeChips([{ at: 0, width: 60 }, { at: 1, width: 60 }], 200, 4)).toEqual({ lefts: [0, 140], slip: 0 });
    });

    it('moves a chip right of the one before it when their years are too close, and says how far', () => {
      expect(lib.placeChips([{ at: 0, width: 60 }, { at: 0.1, width: 60 }], 200, 4))
        .toEqual({ lefts: [0, 64], slip: 50 });
    });

    it('pushes back whatever would leave the rail, and its neighbors with it', () => {
      expect(lib.placeChips([{ at: 0.75, width: 40 }, { at: 1, width: 70 }], 200, 4).lefts).toEqual([86, 130]);
      expect(lib.placeChips([{ at: 0, width: 50 }, { at: 0.9, width: 60 }, { at: 1, width: 60 }], 200, 4).lefts)
        .toEqual([0, 76, 140]);
    });

    it('starts the axis after the room kept for older years', () => {
      expect(lib.placeChips([{ at: 0, width: 40 }, { at: 1, width: 40 }], 200, 4, 50))
        .toEqual({ lefts: [50, 160], slip: 0 });
    });

    it('starts at the axis\u2019 start when the chips cannot fit side by side, and says they do not', () => {
      const placed = lib.placeChips([{ at: 0, width: 150 }, { at: 1, width: 150 }], 200, 4);
      expect(placed.lefts[0]).toBe(0);
      expect(placed.slip).toBe(Infinity);
    });
  });

  describe('the rails', () => {
    it('are two labeled rows of chips, each chip its year and its whole length', () => {
      const root = lib.imageryYearsElement(years());
      expect(root.classList.contains('ps-region-years--rails')).toBe(true);
      expect([...root.querySelectorAll('.ps-region-years__label')].map((label) => label.textContent))
        .toEqual(['progress-years-key-explored', 'progress-years-key-newest']);
      expect(seen(root, 'explored')).toEqual(['progress-years-older', chipText(2022, '24 km'), chipText(2025, '22 km')]);
      expect(seen(root, 'newest')).toEqual([chipText(2025, '9 km'), chipText(2026, '88 km')]);
    });

    it('keep the older chip\u2019s length for a screen reader and its tooltip', () => {
      const older = lib.imageryYearsElement(years()).querySelector('.ps-region-years__chip--older');
      expect(older.textContent).toBe('progress-years-chip year=progress-years-older distance=2 km');
      expect(older.getAttribute('data-ps-tooltip')).toBe(older.textContent);
    });

    it('place every chip on one axis, from the earliest year shown in either row to the latest', () => {
      const root = lib.imageryYearsElement(years());
      const at = (name) => [...root.querySelectorAll(`.ps-region-years__rail--${name} [data-year]`)]
        .map((chip) => `${chip.dataset.year}:${chip.dataset.at}`);
      expect(at('explored')).toEqual(['2022:0', '2025:0.75']);
      expect(at('newest')).toEqual(['2025:0.75', '2026:1']);
      const axis = root.querySelector('.ps-region-years__axis');
      expect(axis.getAttribute('aria-hidden')).toBe('true');
      expect([...axis.children].map((end) => end.textContent)).toEqual(['2022', '2026']);
    });

    it('line the chips up at one year, with a note, where the streets were explored on the newest imagery', () => {
      const root = lib.imageryYearsElement(years({
        explored: [{ year: 2026, distance_m: 9800 }], newest: [{ year: 2026, distance_m: 9800 }],
        explored_on_newest: true,
      }));
      expect([...root.querySelectorAll('[data-year]')].map((chip) => chip.dataset.at)).toEqual(['1', '1']);
      expect([...root.querySelector('.ps-region-years__axis').children].map((end) => end.textContent))
        .toEqual(['', '2026']);
      expect(root.querySelector('.ps-region-years__note').textContent).toBe('progress-years-same');
    });

    it('say so in the first row where nothing is explored', () => {
      const root = lib.imageryYearsElement(years({ explored: [], explored_year: undefined }));
      expect(root.querySelector('.ps-region-years__rail--explored').textContent).toBe('progress-years-none');
      expect(seen(root, 'newest')).toEqual([chipText(2025, '9 km'), chipText(2026, '88 km')]);
      expect(root.querySelector('.ps-region-years__note')).toBeNull();
    });

    it('are nothing when no street has dated imagery', () => {
      expect(lib.imageryYearsElement(years({ explored: [], newest: [] }))).toBeNull();
    });

    it('are left as a plain row where nothing has a size to measure', () => {
      const root = lib.imageryYearsElement(years());
      document.body.append(root);
      lib.fitImageryYears(root);
      expect(root.querySelector('.ps-region-years__rail--placed')).toBeNull();
    });

    it('put each chip at its year, hiding lengths from the eye, smallest first, where a chip would land far from it', () => {
      const root = lib.imageryYearsElement(years());
      document.body.append(root);
      // A rail 184 wide; a year's chip is 80 wide with its length showing and 40 without, "+ older" is 46.
      const width = (element) => {
        if (element.classList.contains('ps-region-years__rail')) return 184;
        if (element.classList.contains('ps-region-years__chip--older')) return 46;
        return element.querySelector('.ps-region-years__km:not(.sr-only)') ? 80 : 40;
      };
      vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function measure() {
        return { width: width(this) };
      });
      lib.fitImageryYears(root);
      vi.restoreAllMocks();
      // The axis starts past "+ older" in both rows: at 50. In the first, 2025 gives up its length and lands just
      // right of its year, behind 2022. In the second, both years give theirs up: 2025 would stand far left of its
      // year with either showing, and still stands a little off behind the last year, which is as near as it gets.
      expect(root.style.getPropertyValue('--ps-region-years-lead')).toBe('50px');
      expect(seen(root, 'explored')).toEqual(['progress-years-older', chipText(2022, '24 km'), '2025']);
      expect(seen(root, 'newest')).toEqual(['2025', '2026']);
      const lefts = (name) => [...root.querySelectorAll(`.ps-region-years__rail--${name} [data-year]`)]
        .map((chip) => chip.style.left);
      expect(lefts('explored')).toEqual(['50px', '134px']);
      expect(lefts('newest')).toEqual(['100px', '144px']);
      expect(root.querySelectorAll('.ps-region-years__rail--placed')).toHaveLength(2);
      // Hidden from the eye, still in the chip for a screen reader and in its tooltip.
      const hidden = root.querySelector('.ps-region-years__rail--newest [data-year="2026"]');
      expect(hidden.textContent).toBe(chipText(2026, '88 km'));
      expect(hidden.getAttribute('data-ps-tooltip')).toBe(chipText(2026, '88 km'));
    });
  });

  describe('the line', () => {
    /** @returns {string} The sentence with each chip as `[year]`. */
    const sentence = (root) => [...root.childNodes].map((node) => (node.nodeType === Node.TEXT_NODE ? node.textContent
      : [...node.querySelectorAll('.ps-region-years__year')].map((year) => `[${year.textContent}]`).join(' '))).join('');

    it('is one sentence with the years as chips where the translation puts them', () => {
      const root = lib.imageryYearsElement(years(), 'line');
      expect(root.tagName).toBe('P');
      expect(sentence(root)).toBe('progress-years-line explored=[2022] [2025] newest=[2025] [2026]');
    });

    it('keeps each chip\u2019s length as text for a screen reader, shown on hover or focus as a tooltip', () => {
      const chip = lib.imageryYearsElement(years(), 'line').querySelector('[data-year="2022"]');
      expect(chip.tabIndex).toBe(0);
      expect(chip.textContent).toBe(chipText(2022, '24 km'));
      expect(chip.getAttribute('data-ps-tooltip')).toBe(chipText(2022, '24 km'));
      expect([...chip.querySelectorAll('.ps-region-years__km')].every((part) => part.classList.contains('sr-only')))
        .toBe(true);
    });

    it('has its own wording where the streets were explored on the newest imagery, and where none are explored', () => {
      const same = years({
        explored: [{ year: 2026, distance_m: 9800 }], newest: [{ year: 2026, distance_m: 9800 }],
        explored_on_newest: true,
      });
      // The stand-in translation prints every argument; the real wording for this case names only the newest.
      expect(sentence(lib.imageryYearsElement(same, 'line')))
        .toBe('progress-years-line-same explored=[2026] newest=[2026]');
      expect(sentence(lib.imageryYearsElement(years({ explored: [] }), 'line')))
        .toBe('progress-years-line-none explored= newest=[2025] [2026]');
    });
  });

  describe('the form on trial', () => {
    it('is the rails unless the address asks for the line', () => {
      expect(lib.imageryYearsVariant()).toBe('rails');
      window.history.replaceState(null, '', '/labelMap?imagery=line');
      expect(lib.imageryYearsVariant()).toBe('line');
      window.history.replaceState(null, '', '/labelMap?imagery=bars');
      expect(lib.imageryYearsVariant()).toBe('rails');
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
