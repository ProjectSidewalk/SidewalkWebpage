/**
 * Tests for the Progress view's legend control (frontend/js/ps-map/RegionProgressLegend.js, #6150): its title and
 * accessible name per measure, and the caret that marks a neighborhood's value.
 */

import { loadModules } from './loader.js';
import { EXPLORED, UP_TO_DATE, stubI18n } from './support/regionProgressHarness.js';

describe('RegionProgressLegend', () => {
  let RegionProgressLegend;

  beforeEach(async () => {
    stubI18n();
    ({ RegionProgressLegend } = await loadModules('frontend/js/ps-map/RegionProgressLegend.js'));
  });

  it('is one named picture: a title and a ramp between 0% and 100%', () => {
    const root = new RegionProgressLegend(EXPLORED).onAdd();
    expect(root.getAttribute('role')).toBe('img');
    expect(root.getAttribute('aria-label')).toBe('progress-legend-explored-description');
    expect(root.querySelector('.ps-map-legend__title').textContent).toBe('progress-legend-explored');
    expect([...root.querySelectorAll('.ps-map-legend__end')].map((end) => end.textContent)).toEqual(['0%', '100%']);
    expect(root.classList.contains('mapboxgl-ctrl')).toBe(true);
  });

  it('retitles for another measure, before or after it is on the map', () => {
    const legend = new RegionProgressLegend(EXPLORED);
    legend.setMeasure(UP_TO_DATE);
    const root = legend.onAdd();
    expect(root.querySelector('.ps-map-legend__title').textContent).toBe('progress-legend-uptodate');
    legend.setMeasure(EXPLORED);
    expect(root.getAttribute('aria-label')).toBe('progress-legend-explored-description');
  });

  it('moves the caret to a value and hides it for none', () => {
    const legend = new RegionProgressLegend(EXPLORED);
    const caret = legend.onAdd().querySelector('.ps-map-legend__caret');
    expect(caret.hidden).toBe(true);
    legend.mark(0.64);
    expect(caret.hidden).toBe(false);
    expect(caret.style.left).toBe('64%');
    legend.mark(1.4);
    expect(caret.style.left).toBe('100%');
    legend.mark(-1);
    expect(caret.style.left).toBe('0%');
    legend.mark(null);
    expect(caret.hidden).toBe(true);
    legend.mark(NaN);
    expect(caret.hidden).toBe(true);
  });

  it('can be removed and added again, and ignores a mark while off the map', () => {
    const legend = new RegionProgressLegend(EXPLORED);
    expect(() => legend.mark(0.5)).not.toThrow();
    expect(() => legend.onRemove()).not.toThrow();
    const first = legend.onAdd();
    document.body.append(first);
    legend.onRemove();
    expect(first.isConnected).toBe(false);
    expect(() => legend.mark(0.5)).not.toThrow();
    expect(legend.onAdd().querySelector('.ps-map-legend__title').textContent).toBe('progress-legend-explored');
  });
});
