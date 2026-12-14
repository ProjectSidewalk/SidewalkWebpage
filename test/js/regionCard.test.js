/**
 * Tests for the Label Map's neighborhood card (frontend/js/ps-map/RegionCard.js, #6150): what it says in each state
 * of a neighborhood, which button and which quieter link it offers (Explore, the neighborhood's report), the
 * phone's note where Explore would be, and how it closes.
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
  const cta = () => el().querySelector('.ps-region-card__cta');
  const link = () => el().querySelector('.ps-region-card__link');
  /** @returns {string[]} What the card offers, in tab order: `kind:button|link:words:href`. */
  const offers = () => [...el().querySelectorAll('[data-card-action]')].map((a) => [
    a.dataset.cardAction, a.classList.contains('button') ? 'button' : 'link',
    a.firstChild.textContent, a.getAttribute('href'),
  ].join(':'));

  it('is a labelled, non-modal dialog that reads name, numbers, button, close', () => {
    const card = build();
    card.open(region(1, 'Cedar Lane', 0.64, { outdated: 1400 }), [1, 2]);
    expect(el().getAttribute('role')).toBe('dialog');
    expect(el().hasAttribute('aria-modal')).toBe(false);
    expect(document.getElementById(el().getAttribute('aria-labelledby')).textContent).toBe('Cedar Lane');
    expect(document.getElementById(el().getAttribute('aria-describedby'))).toBe(el().querySelector('.ps-region-card__stats'));
    expect([...el().children].map((child) => child.className.split(' ').pop()))
      .toEqual(['ps-region-card__name', 'ps-region-card__stats', 'ps-region-card__actions', 'ps-region-card__close']);
    // Tab order is reading order: the button, the quieter link under it, then the close button.
    expect([...el().querySelectorAll('a, button')].map((node) => node.className.split(' ').pop()))
      .toEqual(['button--primary', 'ps-region-card__link', 'ps-region-card__close']);
    expect(el().querySelector('.ps-region-card__close').getAttribute('aria-label')).toBe('close');
    expect(mapbox.popups[0].lngLat).toEqual([1, 2]);
    expect(card.regionId()).toBe(1);
  });

  it('leads with the percent explored, over its bar', () => {
    build().open(region(1, 'Cedar Lane', 0.64, { outdated: 1400 }), [0, 0]);
    expect(text('.ps-region-card__rate')).toEqual(['progress-explored percent=64%']);
    expect(el().querySelector('.ps-region-card__fill').style.width).toBe('64%');
  });

  it('invites exploring while streets are unexplored, and says both kinds of work that are left', () => {
    build().open(region(1, 'Cedar Lane', 0.64, { outdated: 1400 }), [0, 0]);
    expect(text('.ps-region-card__left'))
      .toEqual(['progress-left distance=3.6 km', 'progress-older-imagery distance=1.4 km']);
    expect(el().querySelector('.ps-region-card__left--recheck .ps-region-progress__dash')).not.toBeNull();
    expect(cta().textContent).toBe('progress-cta-explore');
    expect(cta().getAttribute('href')).toBe('/explore?regionId=1');
    expect(cta().classList.contains('button--primary')).toBe(true);
  });

  describe('the neighborhood report', () => {
    it('is the quieter link under "Explore" while streets are left to explore', () => {
      build().open(region(1, 'Cedar Lane', 0.64), [0, 0]);
      expect(offers()).toEqual([
        'explore:button:progress-cta-explore:/explore?regionId=1',
        'report:link:progress-cta-report:/report/neighborhood/1',
      ]);
    });

    it('is the button once every street is explored, with the second pass as the link', () => {
      build().open(region(3, 'Phelps Park', 1, { outdated: 5000 }), [0, 0]);
      expect(offers()).toEqual([
        'report:button:progress-cta-report:/report/neighborhood/3',
        'explore:link:progress-cta-reexplore:/explore?regionId=3',
      ]);
      expect(cta().classList.contains('button--primary')).toBe(true);
      // The line that says why a second pass is worth it stays.
      expect(text('.ps-region-card__left')).toEqual(['progress-older-imagery distance=5.0 km']);
    });

    it('is the button where nothing is left, over "Explore it anyway"', () => {
      build().open(region(4, 'Windsor Park', 1), [0, 0]);
      expect(offers()).toEqual([
        'report:button:progress-cta-report:/report/neighborhood/4',
        'explore:link:progress-cta-anyway:/explore?regionId=4',
      ]);
      expect(cta().classList.contains('button--primary')).toBe(true);
    });

    it('is the one thing offered on a phone, in every state, with the note about exploring under it', () => {
      mobile = true;
      const card = build();
      for (const props of [region(2, 'Argonne Park', 0.2), region(3, 'Phelps Park', 1, { outdated: 5000 })]) {
        card.open(props, [0, 0]);
        expect(offers()).toEqual([`report:button:progress-cta-report:/report/neighborhood/${props.region_id}`]);
        expect(text('.ps-region-card__note')).toEqual(['progress-mobile-note']);
      }
    });

    it('marks the link as leading elsewhere with an arrow that is not part of its name', () => {
      build().open(region(1, 'Cedar Lane', 0.64), [0, 0]);
      const arrow = link().querySelector('.ps-region-card__arrow');
      expect(arrow.getAttribute('aria-hidden')).toBe('true');
      expect(cta().querySelector('.ps-region-card__arrow')).toBeNull();
    });

    it('is left out where the backend sent no link, or one that is not a path on this site', () => {
      const card = build();
      card.open(region(1, 'Cedar Lane', 0.64, { report: false }), [0, 0]);
      expect(offers()).toEqual(['explore:button:progress-cta-explore:/explore?regionId=1']);
      card.open({ ...region(3, 'Phelps Park', 1, { outdated: 5000 }), report_url: '//elsewhere.example/x' }, [0, 0]);
      expect(offers()).toEqual(['explore:button:progress-cta-reexplore:/explore?regionId=3']);
      card.open({ ...region(4, 'Windsor Park', 1), report_url: 'javascript:alert(1)' }, [0, 0]);
      expect(offers()).toEqual(['explore:button:progress-cta-anyway:/explore?regionId=4']);
      expect(cta().classList.contains('button--secondary')).toBe(true);
    });

    it('logs a press with the neighborhood and whether it was the button or the link', () => {
      const card = build();
      card.open(region(1, 'Cedar Lane', 0.64), [0, 0]);
      link().addEventListener('click', (event) => event.preventDefault());
      link().click();
      card.open(region(4, 'Windsor Park', 1), [0, 0]);
      cta().addEventListener('click', (event) => event.preventDefault());
      cta().click();
      expect(window.logWebpageActivity.mock.calls.map(([activity]) => activity)).toEqual([
        'Click_module=LabelMapProgress_Report_regionId=1_as=link',
        'Click_module=LabelMapProgress_Report_regionId=4_as=button',
      ]);
    });
  });

  it('invites a second pass where everything is explored but some of it is on older imagery', () => {
    build().open(region(3, 'Phelps Park', 1, { outdated: 5000 }), [0, 0]);
    expect(text('.ps-region-card__rate')).toEqual(['progress-explored percent=100%']);
    expect(text('.ps-region-card__left')).toEqual(['progress-older-imagery distance=5.0 km']);
    expect(offers()[1]).toBe('explore:link:progress-cta-reexplore:/explore?regionId=3');
  });

  it('calls a neighborhood a few meters short done, as the backend does: 100%, nothing left, no "explore"', () => {
    build().open(region(13, 'Sagamore Park', 0.9998), [0, 0]);
    expect(text('.ps-region-card__rate')).toEqual(['progress-explored percent=100%']);
    expect(text('.ps-region-card__left')).toEqual(['progress-done']);
    expect(offers()[1]).toBe('explore:link:progress-cta-anyway:/explore?regionId=13');
  });

  it('offers a quieter button where nothing is left to do and there is no report to lead with', () => {
    build().open(region(4, 'Windsor Park', 1, { report: false }), [0, 0]);
    expect(text('.ps-region-card__left')).toEqual(['progress-done']);
    expect(cta().textContent).toBe('progress-cta-anyway');
    expect(cta().classList.contains('button--secondary')).toBe(true);
  });

  it('offers nothing for a neighborhood without streets', () => {
    build().open(region(5, 'The Reservoir', 1, { total: 0 }), [0, 0]);
    expect(text('.ps-region-card__left')).toEqual(['progress-no-streets']);
    expect(el().querySelector('.ps-region-card__rate')).toBeNull();
    expect(cta()).toBeNull();
    expect(el().querySelector('.ps-region-card__actions')).toBeNull();
    expect(el().querySelector('.ps-region-card__note')).toBeNull();
  });

  it('says where exploring happens in place of the button on a phone', () => {
    mobile = true;
    build().open(region(2, 'Argonne Park', 0.2, { report: false }), [0, 0]);
    expect(cta()).toBeNull();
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

  it('logs a way into Explore with the older activity and which wording it had, button or link', () => {
    const card = build();
    card.open(region(1, 'Cedar Lane', 0.64, { outdated: 1400 }), [0, 0]);
    cta().addEventListener('click', (event) => event.preventDefault());
    cta().click();
    card.open(region(3, 'Phelps Park', 1, { outdated: 5000 }), [0, 0]);
    link().addEventListener('click', (event) => event.preventDefault());
    link().click();
    expect(window.logWebpageActivity.mock.calls.map(([activity]) => activity)).toEqual([
      'Click_module=labelmap-choropleth_regionId=1_distanceLeft=>1_needsReaudit=true_target=audit_cta=explore',
      'Click_module=labelmap-choropleth_regionId=3_distanceLeft=0_needsReaudit=true_target=audit_cta=reexplore',
    ]);
  });

  it('does not mind a page with no activity log', () => {
    delete window.logWebpageActivity;
    build().open(region(1, 'Cedar Lane', 0.64), [0, 0]);
    for (const a of [cta(), link()]) {
      a.addEventListener('click', (event) => event.preventDefault());
      expect(() => a.click()).not.toThrow();
    }
  });

  describe('focus', () => {
    it('stays where it was for a card opened by a pointer', () => {
      const card = build();
      card.open(region(2, 'Argonne Park', 0.2), [0, 0]);
      expect(card.hasFocus()).toBe(false);
    });

    it('moves to the button for a card opened from the keyboard', () => {
      const card = build();
      card.open(region(2, 'Argonne Park', 0.2), [0, 0], { focus: true });
      expect(document.activeElement).toBe(cta());
      expect(card.hasFocus()).toBe(true);
    });

    it('moves focus without letting the browser scroll the map\'s clipped container to show it', () => {
      const focus = vi.spyOn(HTMLElement.prototype, 'focus');
      build().open(region(2, 'Argonne Park', 0.2), [0, 0], { focus: true });
      expect(focus).toHaveBeenCalledWith({ preventScroll: true });
    });

    it('moves to the report button on a card that leads with it', () => {
      build().open(region(4, 'Windsor Park', 1), [0, 0], { focus: true });
      expect(document.activeElement).toBe(cta());
      expect(cta().dataset.cardAction).toBe('report');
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
      expect(document.activeElement).toBe(cta());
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
      cta().dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
      cta().dispatchEvent(new KeyboardEvent('keydown', { key: 'Tab', bubbles: true }));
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
