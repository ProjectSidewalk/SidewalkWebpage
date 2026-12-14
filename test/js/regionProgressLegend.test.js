/**
 * Tests for the Progress view's legend control (frontend/js/ps-map/RegionProgressLegend.js, #6150): its title and
 * accessible name, the caret that marks a neighborhood's value, and how it follows the map through the zoom handoff.
 */

import { loadModules } from './loader.js';
import { stubI18n } from './support/regionProgressHarness.js';

describe('RegionProgressLegend', () => {
  let RegionProgressLegend;
  let HANDOFF_ZOOM;
  let map;

  beforeEach(async () => {
    stubI18n();
    ({ RegionProgressLegend } = await loadModules('frontend/js/ps-map/RegionProgressLegend.js'));
    ({ HANDOFF_ZOOM } = await loadModules('frontend/js/ps-map/regionProgress.js'));
    const handlers = new Map();
    map = {
      zoom: HANDOFF_ZOOM.from - 1,
      getZoom() { return this.zoom; },
      on: (type, fn) => handlers.set(type, fn),
      off: (type, fn) => { if (handlers.get(type) === fn) handlers.delete(type); },
      /** Zooms the map and tells whoever is listening. */
      zoomTo(zoom) { this.zoom = zoom; handlers.get('zoom')?.(); },
      listening: () => handlers.has('zoom'),
    };
  });

  it('is one named picture: a title and a ramp between 0% and 100%', () => {
    const root = new RegionProgressLegend().onAdd(map);
    expect(root.getAttribute('role')).toBe('img');
    expect(root.getAttribute('aria-label')).toBe('progress-legend-description');
    expect(root.querySelector('.ps-map-legend__title').textContent).toBe('progress-legend');
    expect([...root.querySelectorAll('.ps-map-legend__end')].map((end) => end.textContent)).toEqual(['0%', '100%']);
    expect(root.classList.contains('mapboxgl-ctrl')).toBe(true);
  });

  it('moves the caret to a percent and hides it for none', () => {
    const legend = new RegionProgressLegend();
    const caret = legend.onAdd(map).querySelector('.ps-map-legend__caret');
    expect(caret.hidden).toBe(true);
    legend.mark(64);
    expect(caret.hidden).toBe(false);
    expect(caret.style.left).toBe('64%');
    legend.mark(140);
    expect(caret.style.left).toBe('100%');
    legend.mark(-1);
    expect(caret.style.left).toBe('0%');
    legend.mark(null);
    expect(caret.hidden).toBe(true);
    legend.mark(NaN);
    expect(caret.hidden).toBe(true);
  });

  describe('through the zoom handoff', () => {
    const handoff = (root) => root.style.getPropertyValue('--region-handoff');
    const note = (root) => root.querySelector('.ps-region-legend__note');

    it('is at full strength across the city, with nothing more to say', () => {
      const root = new RegionProgressLegend().onAdd(map);
      expect(handoff(root)).toBe('0.00');
      expect(note(root).hidden).toBe(true);
    });

    it('thins its ramp with the map\'s shading as the reader zooms in', () => {
      const root = new RegionProgressLegend().onAdd(map);
      map.zoomTo((HANDOFF_ZOOM.from + HANDOFF_ZOOM.to) / 2);
      expect(handoff(root)).toBe('0.50');
      // Still a picture of the map: the note waits until the streets have taken over.
      expect(note(root).hidden).toBe(true);
    });

    it('says the streets have taken over once they have, to the eye and in its name', () => {
      const root = new RegionProgressLegend().onAdd(map);
      map.zoomTo(HANDOFF_ZOOM.to + 1);
      expect(handoff(root)).toBe('1.00');
      expect(note(root).hidden).toBe(false);
      expect(note(root).textContent).toBe('progress-legend-zoomed');
      expect(root.getAttribute('aria-label')).toBe('progress-legend-description progress-legend-zoomed');
      map.zoomTo(HANDOFF_ZOOM.from);
      expect(note(root).hidden).toBe(true);
      expect(root.getAttribute('aria-label')).toBe('progress-legend-description');
    });

    it('opens in step with a map that is already zoomed in', () => {
      map.zoom = HANDOFF_ZOOM.to + 2;
      const root = new RegionProgressLegend().onAdd(map);
      expect(note(root).hidden).toBe(false);
    });
  });

  it('can be removed and added again, and ignores a mark while off the map', () => {
    const legend = new RegionProgressLegend();
    expect(() => legend.mark(50)).not.toThrow();
    expect(() => legend.onRemove()).not.toThrow();
    const first = legend.onAdd(map);
    document.body.append(first);
    expect(map.listening()).toBe(true);
    legend.onRemove();
    expect(first.isConnected).toBe(false);
    // Off the map it must not go on listening to it.
    expect(map.listening()).toBe(false);
    expect(() => legend.mark(50)).not.toThrow();
    expect(legend.onAdd(map).querySelector('.ps-map-legend__title').textContent).toBe('progress-legend');
  });
});
