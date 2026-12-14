/**
 * Tests for the Label Map's neighborhood layer (frontend/js/ps-map/RegionProgressLayer.js, #6150): how the
 * neighborhoods are drawn in each view, the percent labels, and the pointer — hover, tooltip and click — standing down
 * wherever a label or street claims it.
 */

import { loadModules } from './loader.js';
import { mapWithRegions, regionCollection, regionProps, stubMapbox } from './support/regionProgressHarness.js';

describe('RegionProgressLayer', () => {
  let RegionProgressLayer;
  let HANDOFF_ZOOM;
  let map;
  let mapbox;
  let claimed;
  let hovers;
  let selects;

  beforeEach(async () => {
    vi.useFakeTimers();
    vi.stubGlobal('requestAnimationFrame', (fn) => { fn(); return 1; });
    vi.stubGlobal('matchMedia', () => ({ matches: false }));
    document.body.innerHTML = '';
    const root = document.documentElement.style;
    root.setProperty('--color-progress-ramp-low', 'low');
    root.setProperty('--color-progress-ramp-high', 'high');
    root.setProperty('--color-neutral-200', 'none');
    mapbox = stubMapbox();
    ({ RegionProgressLayer } = await loadModules('frontend/js/ps-map/RegionProgressLayer.js'));
    ({ HANDOFF_ZOOM } = await loadModules('frontend/js/ps-map/regionProgress.js'));
    map = mapWithRegions();
    claimed = false;
    hovers = [];
    selects = [];
  });

  /**
   * @param {object} [options] - Overrides for the constructor's options.
   * @returns {object} The layer over the fixture neighborhoods.
   */
  const build = (options = {}) => new RegionProgressLayer(map, {
    regions: regionCollection(),
    percentText: (percent) => `${percent}%`,
    claims: () => claimed,
    onHover: (id) => hovers.push(id),
    onSelect: (id, at, cause) => selects.push([id, at, cause]),
    tooltipText: (id) => `tip ${id}`,
    ...options,
  });
  /** Points the fake map's hit test at a neighborhood, or at none. */
  const over = (regionId) => {
    map.rendered['region-polygons'] = regionId === null ? [] : [{ properties: { region_id: regionId } }];
  };
  const move = (regionId, lngLat = [0, 0], point = { x: 5, y: 5 }) => {
    over(regionId);
    return map.fire('mousemove', { point, lngLat });
  };
  const tooltip = () => document.querySelector('.ps-region-tooltip');
  const paint = (layer, name) => map.paint[`${layer}.${name}`];
  const layout = (layer, name) => map.layout[`${layer}.${name}`];

  describe('what it adds', () => {
    it('puts a casing under the outline and percent labels on their own points', () => {
      build();
      expect(map.layers['region-polygons-casing'].before).toBe('region-polygons-outline');
      expect(map.layers['region-polygons-casing'].source).toBe('region-polygons');
      const points = map.sources['region-progress-labels'].data.features;
      expect(points.map((f) => f.geometry.type)).toEqual(Array(5).fill('Point'));
      expect(points[0].geometry.coordinates[0]).toBeCloseTo(1.5);
      expect(points[0].properties).toMatchObject({ name: 'Cedar Lane', percent: 64, label_percent: '64%' });
    });

    it('hangs a label on the backend\'s point where the feed sent one, and on a point of its own otherwise', () => {
      const regions = regionCollection();
      regions.features[0].properties.label_point = [1.2, 0.3];
      const layer = build({ regions });
      expect(layer.anchorOf(1)).toEqual([1.2, 0.3]);
      expect(layer.anchorOf(2)[0]).toBeCloseTo(2.5);
      const points = map.sources['region-progress-labels'].data.features;
      expect(points[0].geometry.coordinates).toEqual([1.2, 0.3]);
    });

    it('draws the label of the neighborhood pointed at, and of the selected one, in full', () => {
      const layer = build();
      const marked = () => map.filters['region-progress-marked'].at(-1).at(-1).at(-1);
      layer.setHovered(2);
      expect(marked()).toEqual([2]);
      layer.setSelected(1);
      expect(marked()).toEqual([2, 1]);
      layer.setHovered(1);
      expect(marked()).toEqual([1]);
      layer.setHovered(null);
      layer.setSelected(null);
      expect(marked()).toEqual([]);
    });

    it('leaves a neighborhood without streets unlabeled', () => {
      build();
      expect(map.layers['region-progress-percent'].filter).toEqual(['>', ['get', 'total_distance_m'], 0]);
    });

    it('anchors inside a neighborhood whose center of mass falls outside it', () => {
      const crescent = regionCollection([regionProps()[0]]);
      crescent.features[0].geometry.coordinates = [[[0, 0], [10, 0], [10, 10], [9, 10], [9, 1], [0, 1], [0, 0]]];
      const layer = build({ regions: crescent });
      const [lng, lat] = layer.anchorOf(1);
      expect(lat <= 1 || lng >= 9).toBe(true);
    });

    it('skips a neighborhood with no geometry and knows no anchor for it', () => {
      const regions = regionCollection();
      regions.features[1].geometry = null;
      const layer = build({ regions });
      expect(map.sources['region-progress-labels'].data.features).toHaveLength(4);
      expect(layer.anchorOf(2)).toBeNull();
      expect(layer.anchorOf(1)).toHaveLength(2);
    });
  });

  describe('the Labels view', () => {
    it('keeps the fill it found and hides the casing and percents', () => {
      build();
      expect(paint('region-polygons', 'fill-color')).toBe('grey');
      expect(paint('region-polygons', 'fill-opacity')).toBe(0.1);
      expect(layout('region-polygons-casing', 'visibility')).toBe('none');
      expect(layout('region-progress-percent', 'visibility')).toBe('none');
    });

    it('draws the outline faint until a neighborhood is pointed at or selected', () => {
      build();
      expect(paint('region-polygons-outline', 'line-opacity')[0]).toBe('case');
      expect(paint('region-polygons-outline', 'line-opacity').slice(-2)).toEqual([1, 0.25]);
    });
  });

  describe('the Progress view', () => {
    it('shades each neighborhood along the ramp by the percent the backend reports', () => {
      const layer = build();
      layer.setView('progress');
      const color = paint('region-polygons', 'fill-color');
      expect(color[1]).toEqual(['<=', ['get', 'total_distance_m'], 0]);
      expect(color[2]).toBe('none');
      expect(color[3]).toEqual(['interpolate', ['linear'], ['get', 'explored_percent'], 0, 'low', 100, 'high']);
      expect(layout('region-polygons-casing', 'visibility')).toBe('visible');
      expect(layout('region-progress-percent', 'visibility')).toBe('visible');
      expect(map.layers['region-progress-percent'].layout['text-field']).toEqual(['get', 'label_percent']);
      expect(map.layers['region-progress-percent'].layout['symbol-sort-key']).toEqual(['get', 'percent']);
      expect(paint('region-polygons-outline', 'line-opacity')).toBe(1);
    });

    describe('when only current imagery counts', () => {
      const labels = () => Object.fromEntries(map.sources['region-progress-labels'].data.features
        .map((f) => [f.properties.name, [f.properties.percent, f.properties.label_percent]]));

      it('shades by the backend\'s current-imagery percent, and writes that percent on the map', () => {
        const layer = build();
        layer.setView('progress');
        layer.setMeasure('current');
        expect(paint('region-polygons', 'fill-color')[3])
          .toEqual(['interpolate', ['linear'], ['get', 'current_imagery_percent'], 0, 'low', 100, 'high']);
        expect(labels()).toMatchObject({
          'Cedar Lane': [50, '50%'], 'Argonne Park': [20, '20%'], 'Phelps Park': [50, '50%'], 'Windsor Park': [100, '100%'],
        });
      });

      it('goes back to every explored street when the measure does, labels where they were', () => {
        const layer = build();
        layer.setView('progress');
        const before = map.sources['region-progress-labels'].data.features.map((f) => f.geometry.coordinates);
        layer.setMeasure('current');
        layer.setMeasure('explored');
        expect(paint('region-polygons', 'fill-color')[3][2]).toEqual(['get', 'explored_percent']);
        expect(labels()).toMatchObject({ 'Cedar Lane': [64, '64%'], 'Phelps Park': [100, '100%'] });
        expect(map.sources['region-progress-labels'].data.features.map((f) => f.geometry.coordinates)).toEqual(before);
      });

      it('can start that way, and repaints nothing for a measure it already has', () => {
        const layer = build({ measure: 'current' });
        layer.setView('progress');
        expect(labels()['Cedar Lane']).toEqual([50, '50%']);
        const data = map.sources['region-progress-labels'].data;
        layer.setMeasure('current');
        expect(map.sources['region-progress-labels'].data).toBe(data);
      });

      it('leaves the Labels view as it was: the measure waits for the Progress view', () => {
        const layer = build();
        const fill = paint('region-polygons', 'fill-color');
        layer.setMeasure('current');
        expect(paint('region-polygons', 'fill-color')).toEqual(fill);
        expect(layout('region-progress-percent', 'visibility')).toBe('none');
      });
    });

    it('hands the map over to the streets across the zoom handoff: a solid fill out, a faint tint in', () => {
      const layer = build();
      layer.setView('progress');
      expect(paint('region-polygons', 'fill-opacity')).toEqual(['interpolate', ['linear'], ['zoom'],
        HANDOFF_ZOOM.from, RegionProgressLayer.FILL_OPACITY_FAR, HANDOFF_ZOOM.to, RegionProgressLayer.FILL_OPACITY_NEAR]);
      // Solid enough to compare neighborhoods by, then faint enough for street colors to read on.
      expect(RegionProgressLayer.FILL_OPACITY_FAR).toBeGreaterThanOrEqual(0.7);
      expect(RegionProgressLayer.FILL_OPACITY_NEAR).toBeLessThanOrEqual(0.2);
      expect(RegionProgressLayer.FILL_OPACITY_NEAR).toBeGreaterThan(0);
    });

    it('fades the percents out with the shading they summarize, and keeps the outlines', () => {
      const layer = build();
      layer.setView('progress');
      const opacity = map.layers['region-progress-percent'].paint['text-opacity'];
      expect(opacity.slice(0, 3)).toEqual(['interpolate', ['linear'], ['zoom']]);
      const [fromZoom, fromOpacity, toZoom, toOpacity] = opacity.slice(3);
      expect([fromOpacity, toOpacity]).toEqual([1, 0]);
      expect(fromZoom).toBeGreaterThan(HANDOFF_ZOOM.from);
      expect(toZoom).toBe(HANDOFF_ZOOM.to);
      // Removed at the zoom it reaches nothing, so no invisible percent keeps a street name from being placed.
      expect(map.layers['region-progress-percent'].maxzoom).toBe(HANDOFF_ZOOM.to);
      expect(paint('region-polygons-outline', 'line-opacity')).toBe(1);
    });

    it('slides the fill beneath the first road layer, and raises the labels in their order', () => {
      map.style.layers = [
        { id: 'land', type: 'fill' },
        { id: 'road-simple', type: 'line', 'source-layer': 'road' },
        { id: 'place-label', type: 'symbol' },
      ];
      const layer = build();
      layer.setView('progress');
      expect(map.moves).toContainEqual({ id: 'region-polygons', before: 'road-simple' });
      expect(map.moves.slice(-3).map((move) => move.id))
        .toEqual(['region-progress-percent', 'region-progress-name', 'region-progress-marked']);
    });

    it('hides the basemap\'s neighborhood and place names, and puts them back as they were for the Labels view', () => {
      map.style.layers = [
        { id: 'settlement-subdivision-label', type: 'symbol', 'source-layer': 'place_label' },
        { id: 'poi-label', type: 'symbol', 'source-layer': 'poi_label' },
        { id: 'settlement-major-label', type: 'symbol', 'source-layer': 'place_label' },
      ];
      map.layout['poi-label.visibility'] = 'none';
      const layer = build();
      layer.setView('progress');
      expect(layout('settlement-subdivision-label', 'visibility')).toBe('none');
      expect(layout('settlement-major-label', 'visibility')).toBeUndefined();
      layer.setView('labels');
      expect(layout('settlement-subdivision-label', 'visibility')).toBe('visible');
      // Hidden before the view was: it stays hidden.
      expect(layout('poi-label', 'visibility')).toBe('none');
      layer.setView('progress');
      layer.setView('labels');
      expect(layout('settlement-subdivision-label', 'visibility')).toBe('visible');
      // Repainted while the view shows, by a change of measure or a second switch to it: still what it was before.
      layer.setView('progress');
      layer.setMeasure('current');
      layer.setView('progress');
      layer.setView('labels');
      expect(layout('settlement-subdivision-label', 'visibility')).toBe('visible');
      expect(layout('poi-label', 'visibility')).toBe('none');
    });

    it('shows every label layer with the view, and none without it', () => {
      const layer = build();
      const shown = () => RegionProgressLayer.LABEL_LAYERS.map((id) => layout(id, 'visibility'));
      expect(shown()).toEqual(['none', 'none', 'none']);
      layer.setView('progress');
      expect(shown()).toEqual(['visible', 'visible', 'visible']);
      layer.setView('labels');
      expect(shown()).toEqual(['none', 'none', 'none']);
    });

    it('falls back to the first symbol layer in a style without roads, and stays put in an empty one', () => {
      map.style.layers = [{ id: 'region-progress-percent', type: 'symbol' }, { id: 'place-label', type: 'symbol' }];
      build().setView('progress');
      expect(map.moves).toContainEqual({ id: 'region-polygons', before: 'place-label' });

      map = mapWithRegions();
      build().setView('progress');
      expect(map.moves.filter((m) => m.id === 'region-polygons' && m.before !== 'region-polygons-casing')).toEqual([]);
      map.getStyle = () => undefined;
      expect(() => build().setView('progress')).not.toThrow();
    });

    it('puts the fill back as it was on return to the Labels view', () => {
      const layer = build();
      layer.setView('progress');
      layer.setView('progress');
      layer.setView('labels');
      expect(paint('region-polygons', 'fill-color')).toBe('grey');
      expect(paint('region-polygons', 'fill-opacity')).toBe(0.1);
      expect(map.moves.at(-1)).toEqual({ id: 'region-polygons', before: 'region-polygons-casing' });
      expect(layout('region-progress-percent', 'visibility')).toBe('none');
    });
  });

  describe('hover', () => {
    it('outlines the neighborhood under the pointer and reports it once', async () => {
      build();
      await move(1);
      await move(1);
      expect(hovers).toEqual([1]);
      expect(map.stateOf(1)).toEqual({ hover: true });
      expect(map.canvas.style.cursor).toBe('pointer');
    });

    it('shows the tooltip only after the pointer rests, then follows it', async () => {
      build();
      await move(1, [1.2, 0.5]);
      expect(tooltip()).toBeNull();
      vi.advanceTimersByTime(RegionProgressLayer.TOOLTIP_DELAY_MS);
      expect(tooltip().textContent).toBe('tip 1');
      await move(1, [1.4, 0.6]);
      expect(mapbox.popups[0].lngLat).toEqual([1.4, 0.6]);
    });

    it('writes the tooltip\'s words once per neighborhood, not once per frame inside it', async () => {
      build();
      await move(1);
      vi.advanceTimersByTime(RegionProgressLayer.TOOLTIP_DELAY_MS);
      const setText = vi.spyOn(mapbox.popups[0], 'setText');
      await move(1, [1.1, 0.1]);
      await move(1, [1.2, 0.2]);
      expect(setText).not.toHaveBeenCalled();
      await move(2, [2.1, 0.1]);
      expect(setText).toHaveBeenCalledTimes(1);
    });

    it('turns the tooltip around near the map\'s right and bottom edges, where it would be cut off', async () => {
      build();
      // The map is 1000 by 600. Still waiting to appear when the pointer reaches the edge: it appears turned.
      await move(1, [1.1, 0.1], { x: 900, y: 5 });
      vi.advanceTimersByTime(RegionProgressLayer.TOOLTIP_DELAY_MS);
      expect(tooltip().textContent).toBe('tip 1');
      const shown = () => mapbox.popups.filter((popup) => popup.open).map((popup) => popup.options.anchor);
      expect(shown()).toEqual(['top-right']);
      expect(mapbox.popups.find((popup) => popup.open).options.offset).toEqual([-12, 16]);
      // Already showing when it crosses into the bottom corner: carried over, words and place with it.
      await move(1, [1.3, 0.3], { x: 900, y: 590 });
      expect(shown()).toEqual(['bottom-right']);
      expect(mapbox.popups.find((popup) => popup.open).lngLat).toEqual([1.3, 0.3]);
      expect(tooltip().textContent).toBe('tip 1');
      await move(1, [1.4, 0.4], { x: 5, y: 590 });
      expect(shown()).toEqual(['bottom-left']);
      await move(1, [1.5, 0.5], { x: 5, y: 5 });
      expect(shown()).toEqual(['top-left']);
    });

    it('ignores the pointer while the map is being dragged or is flying', async () => {
      build();
      map.moving = true;
      await move(1);
      expect(hovers).toEqual([]);
      map.moving = false;
      await move(1);
      expect(hovers).toEqual([1]);
    });

    it('has no hover on a touch screen, whose tap arrives as a mousemove that nothing ever ends', async () => {
      vi.stubGlobal('matchMedia', (query) => ({ matches: query === '(hover: none)' }));
      build();
      await move(1);
      vi.advanceTimersByTime(RegionProgressLayer.TOOLTIP_DELAY_MS);
      expect(hovers).toEqual([]);
      expect(tooltip()).toBeNull();
      expect(map.stateOf(1).hover).toBeUndefined();
      // The tap itself still selects.
      over(1);
      await map.fire('click', { point: { x: 1, y: 1 }, lngLat: [1.5, 0.5] });
      expect(selects).toEqual([[1, [1.5, 0.5], 'region']]);
    });

    it('carries the tooltip to the next neighborhood without the wait', async () => {
      build();
      await move(1);
      vi.advanceTimersByTime(RegionProgressLayer.TOOLTIP_DELAY_MS);
      await move(2);
      expect(tooltip().textContent).toBe('tip 2');
      expect(map.stateOf(1)).toEqual({ hover: false });
      expect(hovers).toEqual([1, 2]);
    });

    it('never catches a click: the tooltip is offset and has no close button', () => {
      build();
      expect(mapbox.popups[0].options).toMatchObject({ closeButton: false, closeOnClick: false, focusAfterOpen: false });
      expect(mapbox.popups[0].options.offset).toEqual([12, 16]);
    });

    it('stands down where a label or street is under the pointer, leaving its cursor alone', async () => {
      build();
      await move(1);
      vi.advanceTimersByTime(RegionProgressLayer.TOOLTIP_DELAY_MS);
      claimed = true;
      map.canvas.style.cursor = 'pointer';
      await move(1);
      expect(tooltip()).toBeNull();
      expect(map.stateOf(1)).toEqual({ hover: false });
      expect(hovers).toEqual([1, null]);
      expect(map.canvas.style.cursor).toBe('pointer');
    });

    it('shows no tooltip for a pass across a neighborhood', async () => {
      build();
      await move(1);
      await move(null);
      vi.advanceTimersByTime(RegionProgressLayer.TOOLTIP_DELAY_MS * 2);
      expect(tooltip()).toBeNull();
      expect(hovers).toEqual([1, null]);
    });

    it('gives the cursor back over bare map, where nothing else will', async () => {
      build();
      await move(1);
      expect(map.canvas.style.cursor).toBe('pointer');
      await move(null);
      expect(map.canvas.style.cursor).toBe('');
    });

    it('lets a move still waiting for its frame go once the pointer has left the map', async () => {
      const frames = [];
      vi.stubGlobal('requestAnimationFrame', (fn) => { frames.push(fn); return frames.length; });
      build();
      await move(1);
      await map.fire('mouseout');
      frames[0]();
      vi.advanceTimersByTime(RegionProgressLayer.TOOLTIP_DELAY_MS);
      expect(hovers).toEqual([]);
      expect(tooltip()).toBeNull();
      expect(map.canvas.style.cursor).toBe('');
    });

    it('clears everything when the pointer leaves the map', async () => {
      build();
      await move(1);
      vi.advanceTimersByTime(RegionProgressLayer.TOOLTIP_DELAY_MS);
      await map.fire('mouseout');
      expect(tooltip()).toBeNull();
      expect(map.canvas.style.cursor).toBe('');
      expect(hovers).toEqual([1, null]);
      await map.fire('mouseout');
      expect(hovers).toEqual([1, null]);
    });

    it('drops the tooltip when the map starts to move', async () => {
      build();
      await move(1);
      vi.advanceTimersByTime(RegionProgressLayer.TOOLTIP_DELAY_MS);
      await map.fire('movestart');
      expect(tooltip()).toBeNull();
    });

    it('handles a burst of moves once per frame, with the latest position', async () => {
      const frames = [];
      vi.stubGlobal('requestAnimationFrame', (fn) => { frames.push(fn); return frames.length; });
      build();
      await move(1, [1.1, 0]);
      await move(2, [2.2, 0]);
      expect(frames).toHaveLength(1);
      frames[0]();
      expect(hovers).toEqual([2]);
      await move(2, [2.3, 0]);
      expect(frames).toHaveLength(2);
    });

    it('lets the list point at a neighborhood with no tooltip', () => {
      const layer = build();
      layer.setHovered(2);
      layer.setHovered(2);
      vi.advanceTimersByTime(RegionProgressLayer.TOOLTIP_DELAY_MS * 2);
      expect(map.stateOf(2)).toEqual({ hover: true });
      expect(tooltip()).toBeNull();
      expect(hovers).toEqual([]);
      layer.setHovered(null);
      expect(map.stateOf(2)).toEqual({ hover: false });
    });
  });

  describe('selection', () => {
    it('marks the selected neighborhood and unmarks the last', () => {
      const layer = build();
      layer.setSelected(1);
      layer.setSelected(1);
      layer.setSelected(2);
      layer.setSelected(null);
      expect(map.featureStates.map((f) => [f.target.id, f.value.selected]))
        .toEqual([[1, true], [1, false], [2, true], [2, false]]);
      expect(map.featureStates[0].target.source).toBe('region-polygons');
    });

    it('shows no tooltip over the neighborhood whose card is open', async () => {
      const layer = build();
      await move(1);
      vi.advanceTimersByTime(RegionProgressLayer.TOOLTIP_DELAY_MS);
      layer.setSelected(1);
      expect(tooltip()).toBeNull();
      await move(1, [1.3, 0.2]);
      vi.advanceTimersByTime(RegionProgressLayer.TOOLTIP_DELAY_MS);
      expect(tooltip()).toBeNull();
      await move(2);
      vi.advanceTimersByTime(RegionProgressLayer.TOOLTIP_DELAY_MS);
      expect(tooltip().textContent).toBe('tip 2');
      // Back onto it from a neighbor whose tooltip was showing: it goes, and none replaces it.
      await move(1);
      expect(tooltip()).toBeNull();
      vi.advanceTimersByTime(RegionProgressLayer.TOOLTIP_DELAY_MS);
      expect(tooltip()).toBeNull();
    });
  });

  describe('click', () => {
    it('reports the neighborhood and where it was clicked', async () => {
      build();
      over(3);
      await map.fire('click', { point: { x: 1, y: 1 }, lngLat: [3.5, 0.5] });
      expect(selects).toEqual([[3, [3.5, 0.5], 'region']]);
    });

    it('reports a click that belonged to a label or street as claimed', async () => {
      build();
      over(3);
      claimed = true;
      await map.fire('click', { point: { x: 1, y: 1 }, lngLat: [3.5, 0.5] });
      expect(selects).toEqual([[null, null, 'claimed']]);
    });

    it('reports a click outside every neighborhood', async () => {
      build();
      over(null);
      await map.fire('click', { point: { x: 1, y: 1 }, lngLat: [9, 9] });
      expect(selects).toEqual([[null, null, 'map']]);
    });
  });

  describe('framing', () => {
    it('fits the neighborhood, flying unless told to jump', () => {
      const layer = build();
      layer.frame(2);
      layer.frame(2, { animate: false });
      expect(map.fits[0].bounds).toEqual([[2, 0], [3, 1]]);
      expect(map.fits[0].options).toMatchObject({ animate: true, maxZoom: RegionProgressLayer.FRAME_MAX_ZOOM });
      expect(map.fits[1].options.animate).toBe(false);
    });

    it('says whether it sent the map anywhere', () => {
      expect(build().frame(2)).toBe(true);
    });

    it('ignores a neighborhood it does not know, or one with no shape', () => {
      expect(build().frame(99)).toBe(false);
      const shapeless = regionCollection();
      shapeless.features[0].geometry = null;
      const layer = build({ regions: shapeless });
      const id = shapeless.features[0].properties.region_id;
      expect(layer.frame(id)).toBe(false);
      expect(layer.anchorOf(id)).toBeNull();
      expect(map.fits).toEqual([]);
    });
  });

  it('works with only the required callbacks', async () => {
    new RegionProgressLayer(map, {
      regions: regionCollection(), percentText: String, onSelect: () => {}, tooltipText: () => '',
    });
    await expect(move(1)).resolves.toBeUndefined();
  });
});
