/**
 * Tests for the Progress view's map labels (frontend/js/ps-map/regionLabels.js, #6150): where a label sits, what
 * its point carries, which names are short enough for the map, and the layers a label is made of.
 */

import { loadModules } from './loader.js';
import { region } from './support/regionProgressHarness.js';

describe('regionLabels', () => {
  let lib;
  const options = {
    source: 'points', colors: { strong: '#111111', quiet: '#555555', halo: '#FFFFFF' }, opacity: ['opacity'], maxzoom: 14.5,
    fonts: { regular: ['Noto Sans Regular'], medium: ['Noto Sans Medium'] },
  };

  beforeAll(async () => {
    lib = await loadModules('frontend/js/ps-map/regionLabels.js');
  });

  describe('labelAnchor', () => {
    it('is the backend\'s point', () => {
      expect(lib.labelAnchor({ label_point: [-90.2, 38.6] })).toEqual([-90.2, 38.6]);
      expect(lib.labelAnchor({ label_point: [0, 0] })).toEqual([0, 0]);
    });

    it('is nothing without one, or for one that is not a place on Earth', () => {
      const bad = [undefined, null, 'x', [], [1], [1, 2, 3], [NaN, 1], ['a', 'b'], [181, 0], [0, 91], [null, null],
        ['', ''], ['-90.2', '38.6']];
      for (const point of bad) {
        expect(lib.labelAnchor({ label_point: point })).toBeNull();
      }
    });
  });

  describe('nameLines', () => {
    it('is one line up to the wrap width, counting a CJK character as twice a Latin letter', () => {
      expect(lib.nameLines('Shaw')).toBe(1);
      expect(lib.nameLines('Botanical Heights')).toBe(1);
      expect(lib.nameLines('  Shaw  ')).toBe(1);
      expect(lib.nameLines('')).toBe(1);
      expect(lib.nameLines('中山松山區大安區信義區')).toBe(2);
    });

    it('sets the longest names a city has on two lines, and only a longer one on three', () => {
      expect(lib.nameLines('Teaneck Community Charter School')).toBe(2);
      expect(lib.nameLines('Panmure Glen Innes Industrial')).toBe(2);
      expect(lib.nameLines('The Greater Northwest Riverfront Industrial District')).toBe(3);
    });
  });

  describe('labelPoint', () => {
    it('carries the percent it was given, as a number and as written, and whether its name goes on the map', () => {
      const point = lib.labelPoint(region(1, 'Cedar Lane', 0.64), [-90.2, 38.6], 50, '50 %');
      expect(point.geometry).toEqual({ type: 'Point', coordinates: [-90.2, 38.6] });
      expect(point.properties).toEqual({
        region_id: 1, name: 'Cedar Lane', percent: 50, total_distance_m: 10000,
        label_percent: '50 %', name_fits: true,
      });
    });

    it('keeps a name off the map that would take more lines than a label has, or that is missing', () => {
      const long = region(1, 'The Greater Northwest Riverfront Industrial District', 0.64);
      expect(lib.labelPoint(long, [0, 0], 64, '64%').properties.name_fits).toBe(false);
      const unnamed = { ...region(1, 'Cedar Lane', 0.64), name: undefined };
      // No name to stack over the percent: the bare percent stands for it, not a blank line and a percent.
      expect(lib.labelPoint(unnamed, [0, 0], 64, '64%').properties.name_fits).toBe(false);
    });
  });

  it('picks out the basemap\'s neighborhood and place-of-interest names, and no other layer', () => {
    expect(lib.basemapNameLayers([
      { id: 'roads_minor', type: 'line', 'source-layer': 'roads' },
      { id: 'places_subplace', type: 'symbol', 'source-layer': 'places' },
      { id: 'places_locality', type: 'symbol', 'source-layer': 'places' },
      { id: 'pois', type: 'symbol', 'source-layer': 'pois' },
      { id: 'landuse_park', type: 'fill', 'source-layer': 'landuse' },
      { id: 'roads_labels_minor', type: 'symbol', 'source-layer': 'roads' },
    ])).toEqual(['places_subplace', 'pois']);
  });

  it('builds the filter that marks the neighborhoods pointed at', () => {
    expect(lib.markedFilter([3, 7]).at(-1)).toEqual(['in', ['get', 'region_id'], ['literal', [3, 7]]]);
    expect(lib.markedFilter([])[1]).toEqual(['>', ['get', 'total_distance_m'], 0]);
  });

  describe('labelLayers', () => {
    const hasStreets = ['>', ['get', 'total_distance_m'], 0];
    const [percent, name, marked] = (() => {
      let layers;
      return [0, 1, 2].map((index) => () => (layers ??= lib.labelLayers(options))[index]);
    })();

    it('is the bare percents, then the names, then the marked label, none of them showing yet', () => {
      const layers = lib.labelLayers(options);
      expect(layers.map((layer) => layer.id)).toEqual([lib.PERCENT_LAYER, lib.NAME_LAYER, lib.MARKED_LAYER]);
      for (const layer of layers) {
        expect(layer).toMatchObject({ type: 'symbol', source: 'points', maxzoom: 14.5 });
        expect(layer.layout.visibility).toBe('none');
        expect(layer.layout['symbol-sort-key']).toEqual(['get', 'percent']);
        expect(layer.layout['text-size']).toEqual(percent().layout['text-size']);
        expect(layer.paint).toMatchObject({ 'text-opacity': ['opacity'], 'text-color': '#111111', 'text-halo-color': '#FFFFFF' });
        expect(layer.paint['text-halo-width']).toBeGreaterThanOrEqual(2);
      }
    });

    it('draws a bare percent for every neighborhood with streets', () => {
      expect(percent().layout['text-field']).toEqual(['get', 'label_percent']);
      expect(percent().filter).toEqual(hasStreets);
      expect(percent().layout['text-font']).toEqual(['Noto Sans Medium']);
    });

    it('sets the name, quieter and smaller, over the percent, hung so the percent stays where the bare one is', () => {
      const [, nameText, nameStyle, , , percentText] = name().layout['text-field'];
      expect(nameText).toEqual(['get', 'name']);
      expect(nameStyle).toMatchObject({
        'text-color': '#555555', 'font-scale': 0.8, 'text-font': ['literal', ['Noto Sans Regular']],
      });
      // The percent under it keeps the layer's heavier weight.
      expect(name().layout['text-font']).toEqual(['Noto Sans Medium']);
      expect(percentText).toEqual(['get', 'label_percent']);
      expect(name().layout['text-anchor']).toBe('bottom');
      // The wrap width is in ems of the layer's size, the name's in ems of its own.
      expect(name().layout['text-max-width']).toBeCloseTo(lib.NAME_MAX_EMS * 0.8);
      expect(name().layout['text-allow-overlap']).toBeUndefined();
    });

    it('names only the neighborhoods whose name is short enough', () => {
      expect(name().filter).toEqual(['all', hasStreets, ['==', ['get', 'name_fits'], true]]);
    });

    it('draws the marked label at full strength over everything, at any length, and for no one yet', () => {
      expect(marked().filter).toEqual(lib.markedFilter([]));
      expect(marked().layout['text-allow-overlap']).toBe(true);
      expect(marked().layout['text-field'][2]['text-color']).toBeUndefined();
      expect(marked().layout['text-field'][2]['text-font']).toEqual(['literal', ['Noto Sans Medium']]);
      expect(marked().paint['text-halo-width']).toBeGreaterThan(name().paint['text-halo-width']);
    });
  });
});
