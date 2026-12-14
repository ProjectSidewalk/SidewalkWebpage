/**
 * Tests for the Label Map's neighborhood card (frontend/js/ps-map/RegionCard.js, #6150): what it says in each state
 * of a neighborhood, its bar and the bar's key, its two buttons (Explore, the neighborhood's report) and which is
 * filled, the phone's note where Explore would be, and how it closes.
 */

import { loadModules, useUtil } from './loader.js';
import { ProgressMap, region, stubI18n, stubMapbox } from './support/regionProgressHarness.js';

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
    stubI18n();
    mapbox = stubMapbox();
    useUtil({
      isMobile: () => mobile, isMetric: () => true,
      longDistanceToString: (km) => `${km.toFixed(1)} km`, distanceToString: (m) => `${m} m`,
    });
    ({ RegionCard } = await loadModules('frontend/js/ps-map/RegionCard.js'));
    map = new ProgressMap();
  });

  afterEach(() => {
    delete window.logWebpageActivity;
  });

  /** @returns {object} A card on the fake map. */
  const build = () => new RegionCard(map, {
    mapName: 'labelmap-choropleth', onClose: (id, via) => closed.push([id, via]),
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
  /** @returns {string[]} The bar's parts, left to right: `part:meters`. */
  const parts = (bar = el().querySelector('.ps-region-card__bar')) => [...bar.children]
    .map((part) => `${part.className.match(/part--(\w+)/)[1]}:${part.style.flexGrow}`);

  afterEach(() => window.history.replaceState(null, '', '/'));

  it('is a labelled, non-modal dialog that reads name, numbers, buttons, close', () => {
    const card = build();
    card.open(region(1, 'Cedar Lane', 0.64, { outdated: 1400 }), [1, 2]);
    expect(el().getAttribute('role')).toBe('dialog');
    expect(el().hasAttribute('aria-modal')).toBe(false);
    expect(document.getElementById(el().getAttribute('aria-labelledby')).textContent).toBe('Cedar Lane');
    expect(document.getElementById(el().getAttribute('aria-describedby'))).toBe(el().querySelector('.ps-region-card__stats'));
    expect([...el().children].map((child) => child.className.split(' ').pop()))
      .toEqual(['ps-region-card__name', 'ps-region-card__stats', 'ps-region-card__actions', 'ps-region-card__close']);
    // Tab order is reading order: Explore, the report, then the close button.
    expect([...el().querySelectorAll('a, button')].map((node) => node.className.split(' ').pop()))
      .toEqual(['button--primary', 'button--secondary', 'ps-region-card__close']);
    expect(el().querySelector('.ps-region-card__close').getAttribute('aria-label')).toBe('close');
    expect(mapbox.popups[0].lngLat).toEqual([1, 2]);
    expect(card.regionId()).toBe(1);
  });

  describe('the bar and its key', () => {
    it('leads with the percent explored, over a bar of the streets\' three parts on one scale', () => {
      build().open(region(1, 'Cedar Lane', 0.64, { outdated: 1400 }), [0, 0]);
      expect(text('.ps-region-card__rate')).toEqual(['progress-explored percent=64%']);
      expect(parts()).toEqual(['current:5000', 'newer:1400', 'left:3600']);
    });

    it('says each part in words under the bar, behind the swatch of its part', () => {
      build().open(region(1, 'Cedar Lane', 0.64, { outdated: 1400 }), [0, 0]);
      expect(text('.ps-region-card__key-row')).toEqual([
        'progress-key-current distance=5.0 km', 'progress-key-newer distance=1.4 km', 'progress-left distance=3.6 km',
      ]);
      const swatches = [...el().querySelectorAll('.ps-region-card__key-row .ps-swatch')];
      expect(swatches.map((swatch) => swatch.className)).toEqual([
        'ps-swatch ps-region-card__part--current', 'ps-swatch ps-swatch--newer-imagery',
        'ps-swatch ps-region-card__part--left',
      ]);
      expect(swatches.every((swatch) => swatch.getAttribute('aria-hidden') === 'true')).toBe(true);
    });

    it('names the bar by its key, so it is not a picture without words', () => {
      build().open(region(1, 'Cedar Lane', 0.64, { outdated: 1400 }), [0, 0]);
      const bar = el().querySelector('.ps-region-card__bar');
      expect(bar.getAttribute('role')).toBe('img');
      expect(document.getElementById(bar.getAttribute('aria-labelledby'))).toBe(el().querySelector('.ps-region-card__key'));
    });

    it('leaves out a part that is empty, from the bar and from the key alike', () => {
      const card = build();
      card.open(region(2, 'Argonne Park', 0), [0, 0]);
      expect(parts()).toEqual(['left:10000']);
      expect(text('.ps-region-card__key-row')).toEqual(['progress-left distance=10.0 km']);
      card.open(region(3, 'Phelps Park', 1, { outdated: 5000 }), [0, 0]);
      expect(parts()).toEqual(['current:5000', 'newer:5000']);
      expect(text('.ps-region-card__rate')).toEqual(['progress-explored percent=100%']);
      expect(text('.ps-region-card__left')).toEqual([]);
    });

    it('calls a neighborhood a few meters short done, as the backend does: 100%, one full part, nothing left', () => {
      build().open(region(13, 'Sagamore Park', 0.9998), [0, 0]);
      expect(text('.ps-region-card__rate')).toEqual(['progress-explored percent=100%']);
      expect(parts()).toEqual(['current:10000']);
      expect(text('.ps-region-card__left')).toEqual(['progress-done']);
    });

    // TODO(#6150): remove before the PR, with the two-bar trial.
    describe('with ?cardBar=two', () => {
      const bars = () => [...el().querySelectorAll('.ps-region-card__bar')];

      it('reads the trial from the address, and is the stacked bar without it', () => {
        expect(RegionCard.barStyle('?view=progress&cardBar=two')).toBe('two');
        expect(RegionCard.barStyle('?cardBar=stacked')).toBe('stacked');
        expect(RegionCard.barStyle('?cardBar=x')).toBe('stacked');
        expect(RegionCard.barStyle('')).toBe('stacked');
      });

      it('draws two bars on one scale, the second the part of the first on current imagery', () => {
        window.history.replaceState(null, '', '/labelMap?cardBar=two');
        build().open(region(1, 'Cedar Lane', 0.64, { outdated: 1400 }), [0, 0]);
        expect(bars().map((bar) => parts(bar))).toEqual([['current:64', 'left:36'], ['current:50', 'left:50']]);
        expect(text('.ps-region-card__caption')).toEqual(['Explored 64%6.4 km', 'On current imagery 50%5.0 km']);
        expect(bars().map((bar) => document.getElementById(bar.getAttribute('aria-labelledby')).className))
          .toEqual(['ps-region-card__caption ps-region-card__caption--all',
            'ps-region-card__caption ps-region-card__caption--current']);
        expect(text('.ps-region-card__left')).toEqual(['progress-left distance=3.6 km']);
        expect(el().querySelector('.ps-region-card__key')).toBeNull();
      });

      it('draws a full bar, an empty bar, and no distance where there is none', () => {
        window.history.replaceState(null, '', '/labelMap?cardBar=two');
        const card = build();
        card.open(region(3, 'Phelps Park', 1, { outdated: 10000 }), [0, 0]);
        expect(bars().map((bar) => parts(bar))).toEqual([['current:100'], ['left:100']]);
        expect(text('.ps-region-card__caption')).toEqual(['Explored 100%10.0 km', 'On current imagery 0%']);
        expect(text('.ps-region-card__left')).toEqual([]);
      });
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
    expect(el().querySelector('.ps-region-card__rate')).toBeNull();
    expect(el().querySelector('.ps-region-card__bar')).toBeNull();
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
    const described = el().getAttribute('aria-describedby').split(' ').map((id) => document.getElementById(id));
    expect(described).toContain(el().querySelector('.ps-region-card__note'));
    expect(described).toHaveLength(2);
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
