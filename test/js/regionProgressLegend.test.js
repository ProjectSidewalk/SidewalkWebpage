/**
 * Tests for the Progress view's legend control (frontend/js/ps-map/RegionProgressLegend.js, #6150): its title and
 * accessible name, the caret that marks a neighborhood's value, how it follows the map through the zoom handoff,
 * and its "Only count current imagery" checkbox with the explanation beside it.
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

  const key = (root) => root.querySelector('.ps-region-legend__key');
  const check = (root) => root.querySelector('input[type="checkbox"]');
  const title = (root) => root.querySelector('.ps-map-legend__title').textContent;

  it('draws its ramp as one named picture: a title and a ramp between 0% and 100%', () => {
    const root = new RegionProgressLegend().onAdd(map);
    expect(key(root).getAttribute('role')).toBe('img');
    expect(key(root).getAttribute('aria-label')).toBe('progress-legend-description');
    expect(title(root)).toBe('progress-legend');
    expect([...root.querySelectorAll('.ps-map-legend__end')].map((end) => end.textContent)).toEqual(['0%', '100%']);
    expect(root.classList.contains('mapboxgl-ctrl')).toBe(true);
    // The control itself is no picture: one would hide the checkbox inside it from a screen reader.
    expect(root.hasAttribute('role')).toBe(false);
    expect(key(root).contains(check(root))).toBe(false);
  });

  describe('the "Only count current imagery" checkbox', () => {
    /** Puts a legend on the page as Mapbox would: a checkbox off the page reports no change when pressed. */
    const add = (legend) => {
      const root = legend.onAdd(map);
      document.body.append(root);
      return root;
    };

    afterEach(() => {
      document.body.innerHTML = '';
    });

    it('is a labelled checkbox under the ramp, clear until the reader ticks it', () => {
      const root = add(new RegionProgressLegend());
      expect(check(root).checked).toBe(false);
      expect(root.querySelector(`label[for="${check(root).id}"]`).textContent).toBe('progress-current-only');
      expect(key(root).compareDocumentPosition(check(root)) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    });

    it('tells its host and rewords the key when ticked, and again when cleared', () => {
      const said = [];
      const root = add(new RegionProgressLegend({ onMeasure: (measure) => said.push(measure) }));
      check(root).click();
      expect(said).toEqual(['current']);
      expect(title(root)).toBe('progress-legend-current');
      expect(key(root).getAttribute('aria-label')).toBe('progress-legend-description-current');
      check(root).click();
      expect(said).toEqual(['current', 'explored']);
      expect(title(root)).toBe('progress-legend');
      expect(key(root).getAttribute('aria-label')).toBe('progress-legend-description');
    });

    it('opens ticked when the page arrived counting only current imagery, and tells nobody', () => {
      const said = [];
      const root = new RegionProgressLegend({ measure: 'current', onMeasure: (m) => said.push(m) }).onAdd(map);
      expect(check(root).checked).toBe(true);
      expect(title(root)).toBe('progress-legend-current');
      expect(said).toEqual([]);
    });

    it('keeps the reader\'s choice while it is off the map', () => {
      const legend = new RegionProgressLegend();
      check(add(legend)).click();
      legend.onRemove();
      const again = add(legend);
      expect(check(again).checked).toBe(true);
      expect(title(again)).toBe('progress-legend-current');
    });

    it('keeps its wording through the zoom handoff', () => {
      const root = new RegionProgressLegend({ measure: 'current' }).onAdd(map);
      map.zoomTo(HANDOFF_ZOOM.to + 1);
      expect(key(root).getAttribute('aria-label'))
        .toBe('progress-legend-description-current progress-legend-zoomed');
    });

    it('has the explanation beside it as a button of its own, outside the label it would otherwise tick', () => {
      const root = new RegionProgressLegend().onAdd(map);
      const info = root.querySelector('.info-button');
      expect(info.getAttribute('role')).toBe('button');
      expect(info.tabIndex).toBe(0);
      expect(info.getAttribute('aria-label')).toBe('progress-current-info-name');
      expect(info.getAttribute('data-ps-tooltip')).toBe('progress-current-info');
      // Downward: above it are the title, the ramp and the checkbox being explained.
      expect(info.getAttribute('data-ps-tooltip-placement')).toBe('bottom');
      expect(info.hasAttribute('data-ps-tooltip-pinnable')).toBe(true);
      expect(info.getAttribute('aria-haspopup')).toBe('dialog');
      expect(info.getAttribute('aria-expanded')).toBe('false');
      expect(info.closest('label')).toBeNull();
      const said = [];
      add(new RegionProgressLegend({ onMeasure: (m) => said.push(m) })).querySelector('.info-button').click();
      expect(said).toEqual([]);
    });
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
      // The key's name says it, so the line itself is for the eye only.
      expect(note(root).getAttribute('aria-hidden')).toBe('true');
      expect(key(root).getAttribute('aria-label')).toBe('progress-legend-description progress-legend-zoomed');
      map.zoomTo(HANDOFF_ZOOM.from);
      expect(note(root).hidden).toBe(true);
      expect(key(root).getAttribute('aria-label')).toBe('progress-legend-description');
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
