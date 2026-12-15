/**
 * Tests for the Label Map's neighborhood card (frontend/js/ps-map/RegionCard.js, #6150): what it says in each state
 * of a neighborhood, its two bars in their fixed order, the explanation beside "current imagery", its two buttons
 * (Explore, the neighborhood's report) and which is filled, the line on which imagery Explore opens, the place it
 * holds for the imagery-age sentence, the phone's note where Explore would be, and how it closes.
 */

import { loadModules, useUtil } from './loader.js';
import { ProgressMap, region, stubI18n, stubImageryAge, stubMapLibre } from './support/regionProgressHarness.js';

describe('RegionCard', () => {
  let RegionCard;
  let mobile;
  let closed;
  let map;
  let mapbox;

  beforeEach(async () => {
    mobile = false;
    closed = [];
    document.body.innerHTML = '';
    window.logWebpageActivity = vi.fn();
    stubI18n({ services: { formatter: { format: (meters) => `${meters} m` } } });
    mapbox = stubMapLibre();
    stubImageryAge();
    useUtil({
      isMobile: () => mobile, isMetric: () => true,
      longDistanceToString: (km, _precision, withUnit = true) => `${km.toFixed(1)}${withUnit ? ' km' : ''}`,
      distanceToString: (m) => `${m} m`,
    });
    ({ RegionCard } = await loadModules('frontend/js/ps-map/RegionCard.js'));
    map = new ProgressMap();
  });

  afterEach(() => {
    delete window.logWebpageActivity;
  });

  /** @returns {object} A card on the fake map. */
  const build = (more = {}) => new RegionCard(map, {
    mapName: 'labelmap-choropleth', onClose: (id, via) => closed.push([id, via]), ...more,
  });
  const el = () => document.querySelector('.ps-region-card');
  const text = (selector) => [...el().querySelectorAll(selector)].map((node) => node.textContent.trim());
  const button = (kind) => el().querySelector(`[data-card-action="${kind}"]`);
  const lead = () => el().querySelector('.ps-region-card__cta.button--primary');
  /** @returns {string[]} The card's buttons, in tab order: `kind:primary|secondary:words:href`. */
  const offers = () => [...el().querySelectorAll('[data-card-action]')].map((a) => [
    a.dataset.cardAction, a.classList.contains('button--primary') ? 'primary' : 'secondary',
    a.textContent, a.getAttribute('href'),
  ].join(':'));
  const bars = () => [...el().querySelectorAll('.ps-region-card__bar')];
  /** @returns {string[][]} Each bar's parts, left to right, as `part:share`. */
  const parts = () => bars().map((bar) => [...bar.children]
    .map((part) => `${part.className.match(/part--(\w+)/)[1]}:${part.style.flexGrow}`));
  /** @returns {string[]} Each caption as `what it measures | its numbers`. */
  const captions = () => [...el().querySelectorAll('.ps-region-card__caption')].map((caption) => [
    caption.querySelector('.ps-region-card__measure > span').textContent,
    caption.querySelector('.ps-region-card__value').textContent,
  ].join(' | '));
  /** @returns {string[]} What the dialog is described by, in order. */
  const described = () => el().getAttribute('aria-describedby').split(' ')
    .map((id) => document.getElementById(id).textContent);
  const infos = () => [...el().querySelectorAll('.info-button')];
  /** @returns {HTMLElement} The first "i": the one beside "Explored". */
  const info = () => infos()[0];

  it('is a labelled, non-modal dialog that reads name, numbers, buttons, close', () => {
    const card = build();
    card.open(region(1, 'Cedar Lane', 0.64, { outdated: 1400 }), [1, 2]);
    expect(el().getAttribute('role')).toBe('dialog');
    expect(el().hasAttribute('aria-modal')).toBe(false);
    expect(document.getElementById(el().getAttribute('aria-labelledby')).textContent).toBe('Cedar Lane');
    // Described by its numbers and sentences, and not by the name of the "i" button among them.
    expect(described()).toEqual([
      'progress-bar-explored', 'progress-bar-value percent=64% covered=6.4 total=10.0 km',
      'progress-left distance=3.6 km',
      'progress-bar-current', 'progress-bar-value percent=50% covered=5.0 total=10.0 km',
    ]);
    expect([...el().children].map((child) => child.className.split(' ').pop()))
      .toEqual(['ps-region-card__name', 'ps-region-card__stats', 'ps-region-card__actions', 'ps-region-card__close']);
    // Tab order is reading order: Explore, the report, then the close button.
    expect([...el().querySelectorAll('a, button')].map((node) => node.className.split(' ').pop()))
      .toEqual(['button--primary', 'button--secondary', 'ps-region-card__close']);
    // The explanation is a stop on the way: after the numbers it explains, before the buttons.
    expect([...el().querySelectorAll('[tabindex="0"], a, button')][0]).toBe(info());
    expect(el().querySelector('.ps-region-card__close').getAttribute('aria-label')).toBe('close');
    expect(mapbox.popups[0].lngLat).toEqual([1, 2]);
    expect(card.regionId()).toBe(1);
  });

  describe('the two bars', () => {
    it('are Explored, then the part of it on current imagery, each with its percent and length of the whole', () => {
      build().open(region(1, 'Cedar Lane', 0.64, { outdated: 1400 }), [0, 0]);
      expect(captions()).toEqual([
        'progress-bar-explored | progress-bar-value percent=64% covered=6.4 total=10.0 km',
        'progress-bar-current | progress-bar-value percent=50% covered=5.0 total=10.0 km',
      ]);
      expect(bars().map((bar) => bar.dataset.measure)).toEqual(['explored', 'current']);
      expect(parts()).toEqual([['covered:64', 'left:36'], ['covered:50', 'left:50']]);
      expect(text('.ps-region-card__left')).toEqual(['progress-left distance=3.6 km']);
    });

    it('draw the first as the headline', () => {
      build().open(region(1, 'Cedar Lane', 0.64, { outdated: 1400 }), [0, 0]);
      const lead = (selector) => [...el().querySelectorAll(selector)].map((node) => /--lead$/.test(node.className));
      expect(lead('.ps-region-card__caption')).toEqual([true, false]);
      expect(lead('.ps-region-card__bar')).toEqual([true, false]);
    });

    it('take the backend\'s percents as sent, and work none out', () => {
      const props = { ...region(1, 'Cedar Lane', 0.64, { outdated: 1400 }), explored_percent: 71, current_imagery_percent: 9 };
      build().open(props, [0, 0]);
      expect(parts()).toEqual([['covered:71', 'left:29'], ['covered:9', 'left:91']]);
      expect(captions().map((caption) => caption.match(/percent=(\d+%)/)[1])).toEqual(['71%', '9%']);
    });

    it('are pictures of the captions over them, which a screen reader reads in their place', () => {
      build().open(region(1, 'Cedar Lane', 0.64, { outdated: 1400 }), [0, 0]);
      expect(bars().map((bar) => bar.getAttribute('aria-hidden'))).toEqual(['true', 'true']);
      // Nothing of a caption is hidden but the "i" glyphs, whose buttons have names of their own.
      expect([...el().querySelectorAll('.ps-region-card__caption[aria-hidden], .ps-region-card__caption [aria-hidden]')])
        .toEqual(infos().map((button) => button.firstElementChild));
    });

    it('draw a full bar and an empty bar with one part each, and say nothing is left to explore', () => {
      const card = build();
      card.open(region(3, 'Phelps Park', 1, { outdated: 10000 }), [0, 0]);
      expect(parts()).toEqual([['covered:100'], ['left:100']]);
      expect(captions()).toEqual([
        'progress-bar-explored | progress-bar-value percent=100% covered=10.0 total=10.0 km',
        'progress-bar-current | progress-bar-value percent=0% covered=0.0 total=10.0 km',
      ]);
      // Explored, with streets on older imagery: neither "left to explore" nor "every street is explored" is true.
      expect(text('.ps-region-card__left')).toEqual([]);
      card.open(region(2, 'Argonne Park', 0), [0, 0]);
      expect(parts()).toEqual([['left:100'], ['left:100']]);
      expect(text('.ps-region-card__left')).toEqual(['progress-left distance=10.0 km']);
    });

    it('say what is left to explore, and nothing of what is left on current imagery, which its bar already shows', () => {
      build().open(region(3, 'Phelps Park', 1, { outdated: 5000 }), [0, 0]);
      expect(text('.ps-region-card__left')).toEqual([]);
      expect(lead()).toBe(button('report'));
    });

    it('call a neighborhood a few meters short done, as the backend does: two full bars, nothing left', () => {
      build().open(region(13, 'Sagamore Park', 0.9998), [0, 0]);
      expect(parts()).toEqual([['covered:100'], ['covered:100']]);
      expect(text('.ps-region-card__left')).toEqual(['progress-done']);
    });
  });

  describe('the imagery-age sentence', () => {
    const behind = {
      region_id: 1,
      state: 'behind',
      behind_distance_m: 3100,
      newest_year: 2026,
    };
    const age = () => el().querySelector('.ps-region-card__age');
    const newest = () => el().querySelector('.ps-region-card__newest');
    /** Lets the request and what follows it finish. */
    const settle = () => new Promise((resolve) => { setTimeout(resolve, 0); });

    it('holds a place under the bars while the card asks, then says it there, as part of what the card says', async () => {
      const fetched = stubImageryAge({ 1: behind });
      build().open(region(1, 'Cedar Lane', 0.64, { outdated: 1400 }), [1, 2]);
      expect(age().classList.contains('ps-region-card__age--pending')).toBe(true);
      expect(age().textContent).toBe('');
      await settle();
      expect(fetched.mock.calls.map(([url]) => url)).toEqual(['/regions/1/imageryAge']);
      expect(age().classList.contains('ps-region-card__age--pending')).toBe(false);
      expect(age().textContent).toBe('progress-age-behind distance=3.1 km newest=2026');
      // Under the second bar, whose shortfall it explains; what nobody has explored yet sits under the first.
      expect(age().previousElementSibling).toBe(bars()[1]);
      expect(el().querySelector('.ps-region-card__left').previousElementSibling).toBe(bars()[0]);
      expect(el().getAttribute('aria-describedby').split(' ')).toContain(age().id);
    });

    it('invites the reader to explore again in place of the line under the buttons, where Explore opens the newest', async () => {
      stubImageryAge({ 1: behind });
      build({ exploreOpensNewest: true }).open(region(1, 'Cedar Lane', 0.64, { outdated: 1400 }), [1, 2]);
      expect(newest()).not.toBeNull();
      await settle();
      expect(age().textContent).toMatch(/^progress-age-behind-explore /);
      expect(newest()).toBeNull();
      expect(el().getAttribute('aria-describedby').split(' ')).not.toContain('ps-region-card-newest');
    });

    it('does not invite exploring again on a phone, where the card has no way into Explore', async () => {
      mobile = true;
      stubImageryAge({ 1: behind });
      build({ exploreOpensNewest: true }).open(region(1, 'Cedar Lane', 0.64, { outdated: 1400 }), [1, 2]);
      await settle();
      expect(age().textContent).toMatch(/^progress-age-behind /);
    });

    it('says the streets are current, and keeps the line under the buttons', async () => {
      stubImageryAge({ 1: { region_id: 1, state: 'current' } });
      build({ exploreOpensNewest: true }).open(region(1, 'Cedar Lane', 0.64), [1, 2]);
      await settle();
      expect(age().textContent).toBe('progress-age-current');
      expect(newest()).not.toBeNull();
    });

    it('gives the place up for a neighborhood nobody has explored, or when there is no answer', async () => {
      stubImageryAge({ 1: { region_id: 1, state: 'unexplored' } });
      build().open(region(1, 'Cedar Lane', 0), [1, 2]);
      await settle();
      expect(age()).toBeNull();
      build().open(region(2, 'Argonne Park', 0.2), [1, 2]);
      await settle();
      expect(age()).toBeNull();
      expect(el().getAttribute('aria-describedby').split(' ')).not.toContain('ps-region-card-age');
    });

    it('leaves a card alone that has moved on to another neighborhood meanwhile', async () => {
      stubImageryAge({ 1: behind });
      const card = build();
      card.open(region(1, 'Cedar Lane', 0.64), [1, 2]);
      card.open(region(2, 'Argonne Park', 0.2), [1, 2]);
      await settle();
      // Argonne Park has no answer, so its card says nothing of imagery age; Cedar Lane's never lands on it.
      expect(age()).toBeNull();
      expect(text('.ps-region-card__name')).toEqual(['Argonne Park']);
    });

    it('asks for nothing in a neighborhood with no streets', async () => {
      const fetched = stubImageryAge();
      build().open(region(5, 'The Reservoir', 1, { total: 0 }), [1, 2]);
      await settle();
      expect(fetched).not.toHaveBeenCalled();
      expect(age()).toBeNull();
    });
  });

  describe('the line on which imagery Explore opens', () => {
    const newest = () => el().querySelector('.ps-region-card__newest');

    it('sits under the buttons where the backend says Explore opens the newest imagery, as part of what the card says', () => {
      build({ exploreOpensNewest: true }).open(region(1, 'Cedar Lane', 0.64), [1, 2]);
      expect(newest().textContent).toBe('progress-explore-newest');
      expect(newest().previousElementSibling).toBe(el().querySelector('.ps-region-card__actions'));
      expect(el().getAttribute('aria-describedby').split(' ')).toContain(newest().id);
    });

    it('is left out where that cannot be said of the city\u2019s imagery', () => {
      build().open(region(1, 'Cedar Lane', 0.64), [1, 2]);
      expect(newest()).toBeNull();
    });

    it('is left out on a phone, where the card has no way into Explore', () => {
      mobile = true;
      build({ exploreOpensNewest: true }).open(region(1, 'Cedar Lane', 0.64), [1, 2]);
      expect(newest()).toBeNull();
    });
  });

  describe('the explanations of the two measures', () => {
    it('are buttons beside each bar\'s words that psTooltip opens on hover, focus, press and tap', () => {
      build().open(region(1, 'Cedar Lane', 0.64), [0, 0]);
      expect(infos().map((button) => button.closest('.ps-region-card__caption')
        .querySelector('.ps-region-card__measure > span').textContent))
        .toEqual(['progress-bar-explored', 'progress-bar-current']);
      expect(infos().map((button) => [button.getAttribute('aria-label'), button.getAttribute('data-ps-tooltip')]))
        .toEqual([
          ['progress-explored-info-name', 'progress-explored-info'],
          ['progress-current-info-name', 'progress-current-info'],
        ]);
      for (const button of infos()) {
        expect(button.getAttribute('role')).toBe('button');
        expect(button.tabIndex).toBe(0);
        // Downward, over the bars: above it is the neighborhood's name, which must stay readable.
        expect(button.getAttribute('data-ps-tooltip-placement')).toBe('bottom');
        expect(button.hasAttribute('data-ps-tooltip-pinnable')).toBe(true);
        expect(button.getAttribute('aria-haspopup')).toBe('dialog');
        expect(button.getAttribute('aria-expanded')).toBe('false');
      }
    });

    it('takes Escape for itself while it is open, and the card stays', () => {
      build().open(region(1, 'Cedar Lane', 0.64), [0, 0]);
      const tip = document.createElement('div');
      tip.className = 'ps-tooltip ps-tooltip--visible';
      document.body.append(tip);
      const outer = vi.fn();
      document.addEventListener('keydown', outer);
      info().dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
      expect(closed).toEqual([]);
      // psTooltip listens on the document, so the press has to get there.
      expect(outer).toHaveBeenCalledTimes(1);
      tip.classList.remove('ps-tooltip--visible');
      info().dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
      document.removeEventListener('keydown', outer);
      expect(closed).toEqual([[1, 'keyboard']]);
      expect(outer).toHaveBeenCalledTimes(1);
    });
  });

  describe('the buttons', () => {
    it('are Explore then the report, side by side, with Explore filled while streets are left', () => {
      build().open(region(1, 'Cedar Lane', 0.64), [0, 0]);
      expect(offers()).toEqual([
        'explore:primary:progress-cta-explore:/explore?regionId=1',
        'report:secondary:progress-cta-report:/report/neighborhood/1',
      ]);
    });

    it('keep their places once every street is explored, and the report is the filled one', () => {
      const card = build();
      for (const props of [region(3, 'Phelps Park', 1, { outdated: 5000 }), region(4, 'Windsor Park', 1)]) {
        card.open(props, [0, 0]);
        expect(offers()).toEqual([
          `explore:secondary:progress-cta-explore:/explore?regionId=${props.region_id}`,
          `report:primary:progress-cta-report:/report/neighborhood/${props.region_id}`,
        ]);
      }
    });

    it('carry short words, and a name that adds the neighborhood after them', () => {
      build().open(region(1, 'Cedar <Lane>', 0.64), [0, 0]);
      expect(button('explore').getAttribute('aria-label'))
        .toBe('progress-cta-name action=progress-cta-explore name=Cedar <Lane>');
      expect(button('report').getAttribute('aria-label'))
        .toBe('progress-cta-name action=progress-cta-report name=Cedar <Lane>');
    });

    it('are one on a phone, the report, in every state, with the note about exploring under it', () => {
      mobile = true;
      const card = build();
      for (const props of [region(2, 'Argonne Park', 0.2), region(3, 'Phelps Park', 1, { outdated: 5000 })]) {
        card.open(props, [0, 0]);
        expect(offers()).toEqual([`report:primary:progress-cta-report:/report/neighborhood/${props.region_id}`]);
        expect(text('.ps-region-card__note')).toEqual(['progress-mobile-note']);
      }
    });

    it('are Explore alone where the backend sent no report link, or one that is not a path on this site', () => {
      const card = build();
      card.open(region(1, 'Cedar Lane', 0.64, { report: false }), [0, 0]);
      expect(offers()).toEqual(['explore:primary:progress-cta-explore:/explore?regionId=1']);
      card.open({ ...region(3, 'Phelps Park', 1, { outdated: 5000 }), report_url: '//elsewhere.example/x' }, [0, 0]);
      expect(offers()).toEqual(['explore:secondary:progress-cta-explore:/explore?regionId=3']);
      card.open({ ...region(4, 'Windsor Park', 1), report_url: 'javascript:alert(1)' }, [0, 0]);
      expect(offers()).toEqual(['explore:secondary:progress-cta-explore:/explore?regionId=4']);
    });

    it('log a press on the report with the neighborhood and whether it was the filled button', () => {
      const card = build();
      for (const props of [region(1, 'Cedar Lane', 0.64), region(4, 'Windsor Park', 1)]) {
        card.open(props, [0, 0]);
        button('report').addEventListener('click', (event) => event.preventDefault());
        button('report').click();
      }
      expect(window.logWebpageActivity.mock.calls.map(([activity]) => activity)).toEqual([
        'Click_module=LabelMapProgress_Report_regionId=1_as=secondary',
        'Click_module=LabelMapProgress_Report_regionId=4_as=primary',
      ]);
    });

    it('log a way into Explore with the older activity and what the neighborhood needed', () => {
      const card = build();
      const states = [
        region(1, 'Cedar Lane', 0.64, { outdated: 1400 }), region(3, 'Phelps Park', 1, { outdated: 5000 }),
        region(4, 'Windsor Park', 1),
      ];
      for (const props of states) {
        card.open(props, [0, 0]);
        button('explore').addEventListener('click', (event) => event.preventDefault());
        button('explore').click();
      }
      expect(window.logWebpageActivity.mock.calls.map(([activity]) => activity)).toEqual([
        'Click_module=labelmap-choropleth_regionId=1_distanceLeft=>1_needsReaudit=true_target=audit_cta=explore',
        'Click_module=labelmap-choropleth_regionId=3_distanceLeft=0_needsReaudit=true_target=audit_cta=reexplore',
        'Click_module=labelmap-choropleth_regionId=4_distanceLeft=0_needsReaudit=false_target=audit_cta=anyway',
      ]);
    });

    it('do not mind a page with no activity log', () => {
      delete window.logWebpageActivity;
      build().open(region(1, 'Cedar Lane', 0.64), [0, 0]);
      for (const a of [button('explore'), button('report')]) {
        a.addEventListener('click', (event) => event.preventDefault());
        expect(() => a.click()).not.toThrow();
      }
    });
  });

  it('offers nothing for a neighborhood without streets', () => {
    build().open(region(5, 'The Reservoir', 1, { total: 0 }), [0, 0]);
    expect(text('.ps-region-card__left')).toEqual(['progress-no-streets']);
    expect(el().querySelector('.ps-region-card__caption')).toBeNull();
    expect(el().querySelector('.ps-region-card__bar')).toBeNull();
    expect(el().querySelector('.info-button')).toBeNull();
    expect(described()).toEqual(['progress-no-streets']);
    expect(el().querySelector('.ps-region-card__actions')).toBeNull();
    expect(el().querySelector('.ps-region-card__note')).toBeNull();
  });

  it('says where exploring happens in place of the buttons on a phone with no report to offer', () => {
    mobile = true;
    build().open(region(2, 'Argonne Park', 0.2, { report: false }), [0, 0]);
    expect(el().querySelector('.ps-region-card__actions')).toBeNull();
    expect(text('.ps-region-card__note')).toEqual(['progress-mobile-note']);
    expect(el().querySelector('.ps-region-card__note').hidden).toBe(false);
    // With no button to say it, the note is part of what the card is described by.
    expect(described().at(-1)).toBe('progress-mobile-note');
    expect(described()).toHaveLength(6);
  });

  it('writes the name as text, whatever it holds', () => {
    build().open(region(9, '<b>Bold</b> & Co', 0.5), [0, 0]);
    expect(el().querySelector('.ps-region-card__name b')).toBeNull();
    expect(el().querySelector('.ps-region-card__name').textContent).toBe('<b>Bold</b> & Co');
  });

  describe('focus', () => {
    it('stays where it was for a card opened by a pointer', () => {
      const card = build();
      card.open(region(2, 'Argonne Park', 0.2), [0, 0]);
      expect(card.hasFocus()).toBe(false);
    });

    it('moves to the filled button for a card opened from the keyboard', () => {
      const card = build();
      card.open(region(2, 'Argonne Park', 0.2), [0, 0], { focus: true });
      expect(document.activeElement).toBe(button('explore'));
      expect(card.hasFocus()).toBe(true);
    });

    it('moves focus without letting the browser scroll the map\'s clipped container to show it', () => {
      const focus = vi.spyOn(HTMLElement.prototype, 'focus');
      build().open(region(2, 'Argonne Park', 0.2), [0, 0], { focus: true });
      expect(focus).toHaveBeenCalledWith({ preventScroll: true });
    });

    it('moves to the report button on a card that leads with it, though Explore comes first', () => {
      build().open(region(4, 'Windsor Park', 1), [0, 0], { focus: true });
      expect(document.activeElement).toBe(button('report'));
    });

    it('moves to the one button of a card with no filled one', () => {
      build().open(region(4, 'Windsor Park', 1, { report: false }), [0, 0], { focus: true });
      expect(document.activeElement).toBe(button('explore'));
      expect(lead()).toBeNull();
    });

    it('moves to the card itself in a state with no button', () => {
      build().open(region(5, 'The Reservoir', 1, { total: 0 }), [0, 0], { focus: true });
      expect(document.activeElement).toBe(el());
    });

    it('moves to the newer card when one neighborhood\'s replaces another\'s', () => {
      const card = build();
      card.open(region(1, 'Cedar Lane', 0.64), [0, 0], { focus: true });
      card.open(region(2, 'Argonne Park', 0.2), [0, 0], { focus: true });
      expect(document.querySelectorAll('.ps-region-card')).toHaveLength(1);
      expect(document.activeElement).toBe(lead());
      expect(card.regionId()).toBe(2);
    });
  });

  describe('closing', () => {
    it('reports its close button', () => {
      build().open(region(2, 'Argonne Park', 0.2), [0, 0]);
      el().querySelector('.ps-region-card__close').click();
      expect(closed).toEqual([[2, 'button']]);
    });

    it('reports Escape from inside it, and keeps the press to itself', () => {
      build().open(region(2, 'Argonne Park', 0.2), [0, 0]);
      const outer = vi.fn();
      document.addEventListener('keydown', outer);
      lead().dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
      lead().dispatchEvent(new KeyboardEvent('keydown', { key: 'Tab', bubbles: true }));
      document.removeEventListener('keydown', outer);
      expect(closed).toEqual([[2, 'keyboard']]);
      expect(outer).toHaveBeenCalledTimes(1);
    });

    it('closes quietly when the host says so', () => {
      const card = build();
      card.open(region(2, 'Argonne Park', 0.2), [0, 0]);
      card.close();
      expect(el()).toBeNull();
      expect(card.regionId()).toBeNull();
      expect(card.element()).toBeNull();
      expect(card.hasFocus()).toBe(false);
      expect(closed).toEqual([]);
    });
  });
});
