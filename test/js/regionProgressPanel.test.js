/**
 * Tests for the Progress view's sidebar panel (frontend/js/ps-map/RegionProgressPanel.js, #6150): the list of
 * neighborhoods that need help in its two kinds of row, its "Show all" disclosure, and what it reports to its host.
 */

import { loadModules, useUtil } from './loader.js';
import { region, regionProps, sidebarHtml, stubI18n } from './support/regionProgressHarness.js';

describe('RegionProgressPanel', () => {
  let RegionProgressPanel;
  let calls;

  beforeEach(async () => {
    stubI18n();
    useUtil({ isMetric: () => true, longDistanceToString: (km) => `${km.toFixed(1)} km`, distanceToString: (m) => `${m} m` });
    ({ RegionProgressPanel } = await loadModules('frontend/js/ps-map/RegionProgressPanel.js'));
    document.body.innerHTML = sidebarHtml({ view: 'progress' });
    calls = { select: [], hover: [], showAll: [], announce: [] };
  });

  /**
   * Builds the panel over the fixture markup.
   * @param {object} [options] - Overrides for the constructor's options.
   * @returns {object} The panel.
   */
  function build(options = {}) {
    return new RegionProgressPanel(document.querySelector('.ps-region-progress'), {
      regions: regionProps(),
      onSelect: (id, how) => calls.select.push([id, how]),
      onHover: (id) => calls.hover.push(id),
      onShowAll: (expanded) => calls.showAll.push(expanded),
      announce: (message) => calls.announce.push(message),
      ...options,
    });
  }

  const rows = () => [...document.querySelectorAll('.ps-region-progress__row')];
  const names = () => rows().map((row) => row.querySelector('.ps-region-progress__name').textContent);
  const more = () => document.querySelector('.ps-region-progress__more');
  const note = () => document.querySelector('.ps-region-progress__note').textContent;
  /** Twelve neighborhoods, each a little further along than the last. */
  const many = () => Array.from({ length: 12 }, (_, i) => region(i + 1, `Area ${String(i).padStart(2, '0')}`, i / 20));

  it('lists what is left to explore first, then the explored neighborhoods worth a re-check', () => {
    build();
    expect(names()).toEqual(['Argonne Park', 'Cedar Lane', 'Phelps Park']);
    expect(rows().map((row) => row.className.match(/row--(\w+)/)[1])).toEqual(['explore', 'explore', 'recheck']);
    expect(note()).toBe('progress-pick');
  });

  it('gives a neighborhood to explore a bar, a percent and a full accessible name', () => {
    build();
    const cedar = rows()[1];
    expect(cedar.querySelector('.ps-region-progress__fill').style.width).toBe('64%');
    expect(cedar.querySelector('.ps-region-progress__percent').textContent).toBe('64%');
    expect(cedar.querySelector('.ps-region-progress__track').getAttribute('aria-hidden')).toBe('true');
    expect(cedar.querySelector('.ps-region-progress__recheck')).toBeNull();
    expect(cedar.getAttribute('aria-label'))
      .toBe('progress-row name=Cedar Lane value=progress-explored percent=64% distance=3.6 km');
  });

  it('gives a neighborhood to re-check the distance in words, and no bar to read as unfinished', () => {
    build();
    const phelps = rows()[2];
    expect(phelps.querySelector('.ps-region-progress__recheck-text').textContent)
      .toBe('progress-recheck distance=5.0 km');
    expect(phelps.querySelector('.ps-region-progress__dash').getAttribute('aria-hidden')).toBe('true');
    expect(phelps.querySelector('.ps-region-progress__track')).toBeNull();
    expect(phelps.querySelector('.ps-region-progress__percent')).toBeNull();
    expect(phelps.getAttribute('aria-label'))
      .toBe('progress-row-recheck name=Phelps Park value=progress-recheck distance=5.0 km');
  });

  it('writes a name as text, whatever it holds', () => {
    build({ regions: [region(9, '<img src=x onerror=alert(1)>', 0.1)] });
    expect(document.querySelector('.ps-region-progress__list img')).toBeNull();
    expect(names()).toEqual(['<img src=x onerror=alert(1)>']);
  });

  it('invites a re-check where every neighborhood is already explored', () => {
    build({ regions: [region(1, 'A', 1, { outdated: 100 }), region(2, 'B', 1)] });
    expect(names()).toEqual(['A']);
    expect(note()).toBe('progress-pick-recheck');
  });

  it('says so when nothing is left to do', () => {
    build({ regions: [region(1, 'A', 1), region(2, 'B', 1), region(3, 'C', 0, { total: 0 })] });
    expect(rows()).toHaveLength(0);
    expect(document.querySelector('.ps-region-progress__list').hidden).toBe(true);
    expect(note()).toBe('progress-none');
    expect(more().hidden).toBe(true);
  });

  describe('with more neighborhoods than fit', () => {
    it('shows five and a way to the rest', () => {
      build({ regions: many() });
      expect(rows()).toHaveLength(5);
      expect(more().hidden).toBe(false);
      expect(more().getAttribute('aria-expanded')).toBe('false');
      expect(more().textContent).toBe('progress-show-all total=12');
    });

    it('expands to all of them, says so, and collapses again', () => {
      build({ regions: many() });
      more().click();
      expect(rows()).toHaveLength(12);
      expect(more().getAttribute('aria-expanded')).toBe('true');
      expect(more().textContent).toBe('progress-show-fewer');
      expect(calls.showAll).toEqual([true]);
      expect(calls.announce).toEqual(['progress-showing-all count=12']);
      // Focus lands on the first row that was not there before, not below all of them.
      expect(document.activeElement).toBe(rows()[5]);
      more().click();
      expect(rows()).toHaveLength(5);
      expect(calls.showAll).toEqual([true, false]);
      // Cleared, so that expanding again changes the status region and is said again.
      expect(calls.announce).toEqual(['progress-showing-all count=12', '']);
      more().click();
      expect(calls.announce.at(-1)).toBe('progress-showing-all count=12');
    });

    it('keeps the selected row marked through expanding and collapsing', () => {
      const panel = build({ regions: many() });
      panel.setSelected(1);
      more().click();
      expect(rows()[0].getAttribute('aria-current')).toBe('true');
      more().click();
      expect(rows()[0].getAttribute('aria-current')).toBe('true');
    });
  });

  describe('selecting', () => {
    it('reports a pointer click on a row', () => {
      build();
      rows()[0].querySelector('.ps-region-progress__name').dispatchEvent(new MouseEvent('click', { bubbles: true, detail: 1 }));
      expect(calls.select).toEqual([[2, { keyboard: false }]]);
    });

    it('tells a keyboard activation apart, so the map can skip the flight', () => {
      build();
      rows()[1].dispatchEvent(new MouseEvent('click', { bubbles: true, detail: 0 }));
      expect(calls.select).toEqual([[1, { keyboard: true }]]);
    });

    it('ignores a click between rows', () => {
      build();
      document.querySelector('.ps-region-progress__list').click();
      expect(calls.select).toEqual([]);
    });

    it('marks the selected row', () => {
      const panel = build();
      panel.setSelected(1);
      expect(rows().map((row) => row.getAttribute('aria-current'))).toEqual([null, 'true', null]);
      panel.setSelected(null);
      expect(rows().every((row) => !row.hasAttribute('aria-current'))).toBe(true);
    });

    it('sends focus back to a row, and says when there is none', () => {
      const panel = build();
      expect(panel.focusRow(1)).toBe(true);
      expect(document.activeElement).toBe(rows()[1]);
      expect(panel.focusRow(4)).toBe(false);
    });

    it('says focus did not land on a row that is listed but not on screen', () => {
      const panel = build();
      // What a row in a `display: none` section does with focus(): nothing.
      rows()[1].focus = () => {};
      expect(panel.focusRow(1)).toBe(false);
    });
  });

  describe('hovering', () => {
    it('reports the row under the pointer or focus, and when either leaves the list', () => {
      build();
      const list = document.querySelector('.ps-region-progress__list');
      rows()[0].dispatchEvent(new MouseEvent('mouseover', { bubbles: true }));
      list.dispatchEvent(new MouseEvent('mouseover', { bubbles: true }));
      list.dispatchEvent(new MouseEvent('mouseleave'));
      rows()[1].dispatchEvent(new FocusEvent('focusin', { bubbles: true }));
      rows()[1].dispatchEvent(new FocusEvent('focusout', { bubbles: true }));
      expect(calls.hover).toEqual([2, null, null, 1, null]);
    });

    it('marks the row of the neighborhood the pointer is on in the map', () => {
      const panel = build();
      panel.setHovered(1);
      expect(rows().map((row) => row.classList.contains('ps-region-progress__row--hover'))).toEqual([false, true, false]);
      panel.setHovered(null);
      expect(document.querySelector('.ps-region-progress__row--hover')).toBeNull();
    });
  });

  it('works without the optional callbacks', () => {
    document.body.innerHTML = sidebarHtml({ view: 'progress' });
    new RegionProgressPanel(document.querySelector('.ps-region-progress'), {
      regions: many(), onSelect: () => {}, onHover: () => {},
    });
    expect(() => more().click()).not.toThrow();
  });
});
