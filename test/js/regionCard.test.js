/**
 * Tests for the Label Map's neighborhood card (frontend/js/ps-map/RegionCard.js, #6150): what it says in each state
 * of a neighborhood, which button it offers, the phone's note in the button's place, and how it closes.
 */

import { loadModules, useUtil } from './loader.js';
import {
  EXPLORED, MEASURES, ProgressMap, UP_TO_DATE, region, stubI18n, stubMapbox,
} from './support/regionProgressHarness.js';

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

  /**
   * @param {object[]} [measures] - The measures whose numbers the card shows.
   * @returns {object} A card on the fake map.
   */
  const build = (measures = MEASURES) => new RegionCard(map, {
    mapName: 'labelmap-choropleth', explored: EXPLORED, measures, onClose: (id, via) => closed.push([id, via]),
  });
  const el = () => document.querySelector('.ps-region-card');
  const text = (selector) => [...el().querySelectorAll(selector)].map((node) => node.textContent.trim());
  const cta = () => el().querySelector('.ps-region-card__cta');

  it('is a labelled, non-modal dialog that reads name, numbers, button, close', () => {
    const card = build();
    card.open(region(1, 'Cedar Lane', 0.64, { outdated: 1400 }), [1, 2], { measure: EXPLORED });
    expect(el().getAttribute('role')).toBe('dialog');
    expect(el().hasAttribute('aria-modal')).toBe(false);
    expect(document.getElementById(el().getAttribute('aria-labelledby')).textContent).toBe('Cedar Lane');
    expect(document.getElementById(el().getAttribute('aria-describedby'))).toBe(el().querySelector('.ps-region-card__stats'));
    expect([...el().children].map((child) => child.className.split(' ').pop()))
      .toEqual(['ps-region-card__name', 'ps-region-card__stats', 'button--primary', 'ps-region-card__close']);
    expect(el().querySelector('.ps-region-card__close').getAttribute('aria-label')).toBe('close');
    expect(mapbox.popups[0].lngLat).toEqual([1, 2]);
    expect(card.regionId()).toBe(1);
  });

  it('shows both measures, leading with the one in force', () => {
    const card = build();
    const cedar = region(1, 'Cedar Lane', 0.64, { outdated: 1400 });
    card.open(cedar, [0, 0], { measure: EXPLORED });
    expect(el().querySelector('.ps-region-card__rates').textContent)
      .toBe('progress-value-explored percent=64% · progress-value-uptodate percent=50%');
    expect(text('.ps-region-card__rates strong')).toEqual(['progress-value-explored percent=64%']);
    expect(el().querySelector('.ps-region-card__fill').style.width).toBe('64%');
    card.update(UP_TO_DATE);
    expect(text('.ps-region-card__rates strong')).toEqual(['progress-value-uptodate percent=50%']);
    expect(el().querySelector('.ps-region-card__fill').style.width).toBe('50%');
  });

  it('shows one number in a city where the measures cannot differ', () => {
    build([EXPLORED]).open(region(2, 'Argonne Park', 0.2), [0, 0], { measure: EXPLORED });
    expect(el().querySelector('.ps-region-card__rates').textContent).toBe('progress-value-explored percent=20%');
  });

  it('invites exploring while streets are unexplored, and says how much is left', () => {
    build().open(region(1, 'Cedar Lane', 0.64, { outdated: 1400 }), [0, 0], { measure: EXPLORED });
    expect(text('.ps-region-card__left')).toEqual(['progress-left distance=3.6 km', 'progress-reaudit distance=1.4 km']);
    expect(el().querySelector('.ps-region-card__left--reaudit .ps-region-card__dash')).not.toBeNull();
    expect(cta().textContent).toBe('progress-cta-explore');
    expect(cta().getAttribute('href')).toBe('/explore?regionId=1');
    expect(cta().classList.contains('button--primary')).toBe(true);
    expect(cta().hidden).toBe(false);
  });

  it('invites a second pass where everything is explored but some of it is outdated', () => {
    build().open(region(3, 'Phelps Park', 1, { outdated: 5000 }), [0, 0], { measure: UP_TO_DATE });
    expect(text('.ps-region-card__left')).toEqual(['progress-reaudit distance=5.0 km']);
    expect(cta().textContent).toBe('progress-cta-reexplore');
    expect(cta().classList.contains('button--primary')).toBe(true);
  });

  it('offers a quieter button where nothing is left to do', () => {
    build().open(region(4, 'Windsor Park', 1), [0, 0], { measure: EXPLORED });
    expect(text('.ps-region-card__left')).toEqual(['progress-done']);
    expect(cta().textContent).toBe('progress-cta-anyway');
    expect(cta().classList.contains('button--secondary')).toBe(true);
  });

  it('offers nothing for a neighborhood without streets', () => {
    build().open(region(5, 'The Reservoir', 1, { total: 0 }), [0, 0], { measure: EXPLORED });
    expect(text('.ps-region-card__left')).toEqual(['progress-no-streets']);
    expect(el().querySelector('.ps-region-card__rates')).toBeNull();
    expect(cta()).toBeNull();
    expect(el().querySelector('.ps-region-card__note')).toBeNull();
  });

  it('says where exploring happens in place of the button on a phone', () => {
    mobile = true;
    build().open(region(2, 'Argonne Park', 0.2), [0, 0], { measure: EXPLORED });
    expect(cta()).toBeNull();
    expect(text('.ps-region-card__note')).toEqual(['progress-mobile-note']);
    expect(el().querySelector('.ps-region-card__note').hidden).toBe(false);
    // With no button to say it, the note is part of what the card is described by.
    const described = el().getAttribute('aria-describedby').split(' ').map((id) => document.getElementById(id));
    expect(described).toContain(el().querySelector('.ps-region-card__note'));
    expect(described).toHaveLength(2);
  });

  it('writes the name as text, whatever it holds', () => {
    build().open(region(9, '<b>Bold</b> & Co', 0.5), [0, 0], { measure: EXPLORED });
    expect(el().querySelector('.ps-region-card__name b')).toBeNull();
    expect(el().querySelector('.ps-region-card__name').textContent).toBe('<b>Bold</b> & Co');
  });

  it('logs the button with the older activity and which button it was', () => {
    build().open(region(1, 'Cedar Lane', 0.64, { outdated: 1400 }), [0, 0], { measure: EXPLORED });
    cta().addEventListener('click', (event) => event.preventDefault());
    cta().click();
    expect(window.logWebpageActivity).toHaveBeenCalledWith(
      'Click_module=labelmap-choropleth_regionId=1_distanceLeft=>1_needsReaudit=true_target=audit_cta=explore');
  });

  describe('focus', () => {
    it('stays where it was for a card opened by a pointer', () => {
      const card = build();
      card.open(region(2, 'Argonne Park', 0.2), [0, 0], { measure: EXPLORED });
      expect(card.hasFocus()).toBe(false);
    });

    it('moves to the button for a card opened from the keyboard', () => {
      const card = build();
      card.open(region(2, 'Argonne Park', 0.2), [0, 0], { measure: EXPLORED, focus: true });
      expect(document.activeElement).toBe(cta());
      expect(card.hasFocus()).toBe(true);
    });

    it('moves focus without letting the browser scroll the map\'s clipped container to show it', () => {
      const focus = vi.spyOn(HTMLElement.prototype, 'focus');
      build().open(region(2, 'Argonne Park', 0.2), [0, 0], { measure: EXPLORED, focus: true });
      expect(focus).toHaveBeenCalledWith({ preventScroll: true });
    });

    it('moves to the card itself in a state with no button', () => {
      build().open(region(5, 'The Reservoir', 1, { total: 0 }), [0, 0], { measure: EXPLORED, focus: true });
      expect(document.activeElement).toBe(el());
    });

    it('stays inside a card rebuilt for another measure', () => {
      const card = build();
      card.open(region(1, 'Cedar Lane', 0.64, { outdated: 1400 }), [0, 0], { measure: EXPLORED, focus: true });
      card.update(UP_TO_DATE);
      expect(document.activeElement).toBe(cta());
    });
  });

  describe('closing', () => {
    it('reports its close button', () => {
      build().open(region(2, 'Argonne Park', 0.2), [0, 0], { measure: EXPLORED });
      el().querySelector('.ps-region-card__close').click();
      expect(closed).toEqual([[2, 'button']]);
    });

    it('reports Escape from inside it, and keeps the press to itself', () => {
      build().open(region(2, 'Argonne Park', 0.2), [0, 0], { measure: EXPLORED });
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
      card.open(region(2, 'Argonne Park', 0.2), [0, 0], { measure: EXPLORED });
      card.close();
      expect(el()).toBeNull();
      expect(card.regionId()).toBeNull();
      expect(card.element()).toBeNull();
      expect(card.hasFocus()).toBe(false);
      expect(closed).toEqual([]);
      expect(() => card.update(UP_TO_DATE)).not.toThrow();
    });
  });
});
