/**
 * Tests for the Progress view's sidebar panel (frontend/js/ps-map/RegionProgressPanel.js, #6150): the list of
 * neighborhoods that need work, its "Show all" disclosure, the measure switch, and what it reports to its host.
 */

import { loadModules, useUtil } from './loader.js';
import {
  EXPLORED, MEASURES, UP_TO_DATE, region, regionProps, sidebarHtml, stubI18n,
} from './support/regionProgressHarness.js';

describe('RegionProgressPanel', () => {
  let RegionProgressPanel;
  let calls;

  beforeEach(async () => {
    stubI18n();
    useUtil({ isMetric: () => true, longDistanceToString: (km) => `${km.toFixed(1)} km`, distanceToString: (m) => `${m} m` });
    ({ RegionProgressPanel } = await loadModules('frontend/js/ps-map/RegionProgressPanel.js'));
    document.body.innerHTML = sidebarHtml({ view: 'progress' });
    calls = { select: [], hover: [], measure: [], showAll: [], announce: [] };
  });

  /**
   * Builds the panel over the fixture markup.
   * @param {object} [options] - Overrides for the constructor's options.
   * @returns {object} The panel.
   */
  function build(options = {}) {
    return new RegionProgressPanel(document.querySelector('.ps-region-progress'), {
      regions: regionProps(),
      measures: MEASURES,
      measure: EXPLORED,
      showMeasures: true,
      onSelect: (id, how) => calls.select.push([id, how]),
      onHover: (id) => calls.hover.push(id),
      onMeasure: (m) => calls.measure.push(m.name),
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

  it('lists the neighborhoods that need work, furthest from done first', () => {
    const panel = build();
    expect(names()).toEqual(['Argonne Park', 'Cedar Lane']);
    expect(panel.count()).toBe(2);
    expect(note()).toBe('progress-pick');
  });

  it('gives each row a bar, a percent and a full accessible name', () => {
    build();
    const cedar = rows()[1];
    expect(cedar.querySelector('.ps-region-progress__fill').style.width).toBe('64%');
    expect(cedar.querySelector('.ps-region-progress__percent').textContent).toBe('64%');
    expect(cedar.querySelector('.ps-region-progress__track').getAttribute('aria-hidden')).toBe('true');
    expect(cedar.getAttribute('aria-label'))
      .toBe('progress-row name=Cedar Lane value=progress-value-explored percent=64% distance=3.6 km');
  });

  it('writes a name as text, whatever it holds', () => {
    build({ regions: [region(9, '<img src=x onerror=alert(1)>', 0.1)] });
    expect(document.querySelector('.ps-region-progress__list img')).toBeNull();
    expect(names()).toEqual(['<img src=x onerror=alert(1)>']);
  });

  it('offers the measure switch only where the measures can differ', () => {
    build({ showMeasures: false });
    expect(document.querySelector('.ps-region-progress__measure').hidden).toBe(true);
    build({ showMeasures: true });
    expect(document.querySelector('.ps-region-progress__measure').hidden).toBe(false);
  });

  it('reports a measure chosen on the switch', () => {
    build();
    const radio = document.getElementById('labelmap-measure-uptodate');
    radio.checked = true;
    radio.dispatchEvent(new Event('change', { bubbles: true }));
    expect(calls.measure).toEqual(['uptodate']);
  });

  it('re-sorts and re-counts under another measure, and sets the switch to match', () => {
    const panel = build();
    panel.setMeasure(UP_TO_DATE);
    expect(names()).toEqual(['Argonne Park', 'Cedar Lane', 'Phelps Park']);
    expect(panel.count()).toBe(3);
    expect(document.getElementById('labelmap-measure-uptodate').checked).toBe(true);
    expect(rows()[1].getAttribute('aria-label')).toContain('progress-value-uptodate percent=50%');
  });

  it('says so when nothing is left under the measure', () => {
    const panel = build({ regions: [region(1, 'A', 1, { outdated: 100 }), region(2, 'B', 1)] });
    expect(rows()).toHaveLength(0);
    expect(document.querySelector('.ps-region-progress__list').hidden).toBe(true);
    expect(note()).toBe('progress-none-explored');
    expect(more().hidden).toBe(true);
    panel.setMeasure(UP_TO_DATE);
    expect(names()).toEqual(['A']);
    expect(note()).toBe('progress-pick');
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

    it('stays expanded through a change of measure', () => {
      const panel = build({ regions: many() });
      more().click();
      panel.setMeasure(UP_TO_DATE);
      expect(rows()).toHaveLength(12);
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

    it('marks the selected row, and keeps the mark through a re-render', () => {
      const panel = build();
      panel.setSelected(1);
      expect(rows().map((row) => row.getAttribute('aria-current'))).toEqual([null, 'true']);
      panel.setMeasure(UP_TO_DATE);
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
      expect(rows().map((row) => row.classList.contains('ps-region-progress__row--hover'))).toEqual([false, true]);
      panel.setHovered(null);
      expect(document.querySelector('.ps-region-progress__row--hover')).toBeNull();
    });
  });

  it('works without the optional callbacks', () => {
    document.body.innerHTML = sidebarHtml({ view: 'progress' });
    new RegionProgressPanel(document.querySelector('.ps-region-progress'), {
      regions: many(), measures: MEASURES, measure: EXPLORED, showMeasures: true,
      onSelect: () => {}, onHover: () => {}, onMeasure: () => {},
    });
    expect(() => more().click()).not.toThrow();
  });
});
