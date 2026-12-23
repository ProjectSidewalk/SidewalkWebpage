/**
 * Tests for AccessScoreClusterLayer (frontend/js/access-score/AccessScoreClusterLayer.js, #5217): the hover that
 * the street panel shares with the map (#5748). A dot under the pointer reports its parsed properties outward and
 * takes the hover feature-state; the panel can light a dot the same way from a tile, and put it out, without the
 * tooltip coming up.
 */

import { loadModules, mockModule } from './loader.js';

/** A MapLibre map stand-in that records sources, layers, handlers and feature state. */
function fakeMap() {
  const sources = new Map();
  const layers = new Map();
  const handlers = [];
  return {
    sources, layers, handlers,
    addSource: vi.fn((id, spec) => sources.set(id, { ...spec, setData: vi.fn() })),
    getSource: (id) => sources.get(id),
    removeSource: vi.fn((id) => sources.delete(id)),
    addLayer: vi.fn((spec) => layers.set(spec.id, spec)),
    getLayer: (id) => layers.get(id),
    removeLayer: vi.fn((id) => layers.delete(id)),
    setLayoutProperty: vi.fn(),
    on: vi.fn((event, layerIds, handler) => handlers.push({ event, layerIds, handler })),
    queryRenderedFeatures: vi.fn(() => []),
    setFeatureState: vi.fn(),
    getCanvas: () => ({ style: {} }),
  };
}

describe('AccessScoreClusterLayer', () => {
  let AccessScoreClusterLayer;
  const popup = { setLngLat: vi.fn(), setHTML: vi.fn(), addTo: vi.fn(), remove: vi.fn() };

  beforeAll(async () => {
    popup.setLngLat.mockReturnValue(popup);
    popup.setHTML.mockReturnValue(popup);
    mockModule('frontend/js/common/maplibregl.js', () => ({
      default: { Popup: class { constructor() { return popup; } } },
    }));
    ({ AccessScoreClusterLayer } = await loadModules('frontend/js/access-score/AccessScoreClusterLayer.js'));
  });

  const feature = (id, type, size = 2) => ({
    id,
    layer: { id: `acs-clusters-${type}` },
    properties: {
      label_cluster_id: id, label_type: type, cluster_size: size, street_edge_id: 1,
      label_ids: JSON.stringify([10, 11]), users: JSON.stringify(['u']), tag_counts: JSON.stringify({ narrow: 1 }),
    },
  });

  test('a dot under the pointer reports its parsed properties and takes the hover state; leaving clears both', () => {
    const map = fakeMap();
    const onHover = vi.fn();
    const layer = new AccessScoreClusterLayer(map, {
      types: ['CurbRamp', 'Obstacle'], tooltipHtml: () => '<b>tip</b>', onSelect: vi.fn(), onHover,
    });
    expect(layer).toBeTruthy();
    const move = map.handlers.find((h) => h.event === 'mousemove').handler;
    move({ features: [feature(5, 'Obstacle')], lngLat: { lng: 0, lat: 0 } });
    expect(map.setFeatureState).toHaveBeenCalledWith({ source: 'acs-clusters-Obstacle', id: 5 }, { hover: true });
    expect(onHover).toHaveBeenCalledTimes(1);
    expect(onHover.mock.calls[0][0]).toMatchObject({ label_cluster_id: 5, label_ids: [10, 11], tag_counts: { narrow: 1 } });
    // The same dot again is the same hover: no second report.
    move({ features: [feature(5, 'Obstacle')], lngLat: { lng: 0, lat: 0 } });
    expect(onHover).toHaveBeenCalledTimes(1);
    map.handlers.find((h) => h.event === 'mouseleave').handler();
    expect(map.setFeatureState).toHaveBeenCalledWith({ source: 'acs-clusters-Obstacle', id: 5 }, { hover: false });
    expect(onHover).toHaveBeenLastCalledWith(null);
  });

  test('a click hands the host the parsed properties with the dot\'s own coordinates, and claims the click', () => {
    const map = fakeMap();
    const onSelect = vi.fn();
    const layer = new AccessScoreClusterLayer(map, {
      types: ['CurbRamp'], tooltipHtml: () => null, onSelect,
    });
    expect(layer).toBeTruthy();
    const click = map.handlers.find((h) => h.event === 'click').handler;
    const e = {
      features: [{ ...feature(7, 'CurbRamp'), geometry: { type: 'Point', coordinates: [-74.01, 40.88] } }],
      preventDefault: vi.fn(),
    };
    click(e);
    expect(e.preventDefault).toHaveBeenCalled();
    expect(onSelect).toHaveBeenCalledWith(expect.objectContaining({
      label_cluster_id: 7, label_ids: [10, 11], coordinates: [-74.01, 40.88],
    }));
  });

  test('the drawn clusters are readable by type and by id, with their coordinates, for the sheet\'s arrows', () => {
    const map = fakeMap();
    const layer = new AccessScoreClusterLayer(map, { types: ['CurbRamp', 'Obstacle'], tooltipHtml: () => null, onSelect: vi.fn() });
    const f = (id, type, lng) => ({
      type: 'Feature', geometry: { type: 'Point', coordinates: [lng, 40.8] },
      properties: { label_cluster_id: id, label_type: type, label_ids: JSON.stringify([id * 10]) },
    });
    layer.setData({ type: 'FeatureCollection', features: [f(1, 'CurbRamp', -74), f(2, 'Obstacle', -74.001), f(3, 'CurbRamp', -74.002)] });
    expect(Object.keys(layer.sortedClusters)).toEqual(['CurbRamp', 'Obstacle']);
    expect(layer.sortedClusters.CurbRamp.map((x) => x.properties.label_cluster_id)).toEqual([1, 3]);
    expect(layer.cluster(2)).toMatchObject({ label_cluster_id: 2, label_type: 'Obstacle', label_ids: [20], coordinates: [-74.001, 40.8] });
    expect(layer.cluster(9)).toBeNull();
  });

  test('setHovered lights a dot from outside without a tooltip, and puts it out; hidden layers take no hover', () => {
    const map = fakeMap();
    const onHover = vi.fn();
    const layer = new AccessScoreClusterLayer(map, {
      types: ['CurbRamp'], tooltipHtml: () => null, onSelect: vi.fn(), onHover,
    });
    popup.addTo.mockClear();
    layer.setHovered({ label_cluster_id: 9, label_type: 'CurbRamp' });
    expect(map.setFeatureState).toHaveBeenCalledWith({ source: 'acs-clusters-CurbRamp', id: 9 }, { hover: true });
    expect(popup.addTo).not.toHaveBeenCalled();
    // A hover that starts in the panel is not reported back to it.
    expect(onHover).not.toHaveBeenCalled();
    layer.setHovered(null);
    expect(map.setFeatureState).toHaveBeenLastCalledWith({ source: 'acs-clusters-CurbRamp', id: 9 }, { hover: false });
    map.setFeatureState.mockClear();
    layer.setVisible(false);
    layer.setHovered({ label_cluster_id: 9, label_type: 'CurbRamp' });
    expect(map.setFeatureState).not.toHaveBeenCalledWith(expect.anything(), { hover: true });
  });

  test('setHighlighted lights a crossing\'s dots together, swaps them for the next set, and clears with the layers', () => {
    const map = fakeMap();
    const layer = new AccessScoreClusterLayer(map, {
      types: ['CurbRamp', 'Obstacle'], tooltipHtml: () => null, onSelect: vi.fn(),
    });
    layer.setHighlighted([
      { label_cluster_id: 1, label_type: 'CurbRamp' }, { label_cluster_id: 2, label_type: 'Obstacle' },
    ]);
    expect(map.setFeatureState).toHaveBeenCalledWith({ source: 'acs-clusters-CurbRamp', id: 1 }, { hover: true });
    expect(map.setFeatureState).toHaveBeenCalledWith({ source: 'acs-clusters-Obstacle', id: 2 }, { hover: true });
    map.setFeatureState.mockClear();
    layer.setHighlighted([{ label_cluster_id: 3, label_type: 'CurbRamp' }]);
    expect(map.setFeatureState).toHaveBeenCalledWith({ source: 'acs-clusters-CurbRamp', id: 1 }, { hover: false });
    expect(map.setFeatureState).toHaveBeenCalledWith({ source: 'acs-clusters-Obstacle', id: 2 }, { hover: false });
    expect(map.setFeatureState).toHaveBeenCalledWith({ source: 'acs-clusters-CurbRamp', id: 3 }, { hover: true });
    // The pointer's own hover is a separate thing: clearing it leaves the set lit.
    map.setFeatureState.mockClear();
    layer.setHovered(null);
    expect(map.setFeatureState).not.toHaveBeenCalledWith({ source: 'acs-clusters-CurbRamp', id: 3 }, { hover: false });
    layer.setHighlighted(null);
    expect(map.setFeatureState).toHaveBeenLastCalledWith({ source: 'acs-clusters-CurbRamp', id: 3 }, { hover: false });
    // Hidden layers take no highlight, and hiding puts a lit set out.
    layer.setHighlighted([{ label_cluster_id: 4, label_type: 'CurbRamp' }]);
    map.setFeatureState.mockClear();
    layer.setVisible(false);
    expect(map.setFeatureState).toHaveBeenCalledWith({ source: 'acs-clusters-CurbRamp', id: 4 }, { hover: false });
    map.setFeatureState.mockClear();
    layer.setHighlighted([{ label_cluster_id: 4, label_type: 'CurbRamp' }]);
    expect(map.setFeatureState).not.toHaveBeenCalled();
  });

  test('setOnlyType draws one type, survives a remount, defers to setVisible, and null restores every type (#6152)', () => {
    const map = fakeMap();
    const layer = new AccessScoreClusterLayer(map, {
      types: ['CurbRamp', 'Obstacle', 'SurfaceProblem'], tooltipHtml: () => null, onSelect: vi.fn(),
    });
    /** Each layer's last visibility, as the map was last told. */
    const visibility = () => {
      const out = {};
      for (const [id, , value] of map.setLayoutProperty.mock.calls) out[id.replace('acs-clusters-', '')] = value;
      return out;
    };
    layer.setOnlyType('Obstacle');
    expect(layer.onlyType).toBe('Obstacle');
    expect(visibility()).toEqual({ CurbRamp: 'none', Obstacle: 'visible', SurfaceProblem: 'none' });
    layer.remount();
    expect(visibility()).toEqual({ CurbRamp: 'none', Obstacle: 'visible', SurfaceProblem: 'none' });
    // The reader's "Show label clusters" off hides the pinned type too, and on brings back only it.
    layer.setVisible(false);
    expect(visibility()).toEqual({ CurbRamp: 'none', Obstacle: 'none', SurfaceProblem: 'none' });
    layer.setVisible(true);
    expect(visibility()).toEqual({ CurbRamp: 'none', Obstacle: 'visible', SurfaceProblem: 'none' });
    layer.setOnlyType(null);
    expect(visibility()).toEqual({ CurbRamp: 'visible', Obstacle: 'visible', SurfaceProblem: 'visible' });
  });
});
