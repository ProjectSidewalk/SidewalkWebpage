/**
 * common/geoBounds.js, which every map that opens on or flies to a set of features relies on (#4929). Getting the
 * lng/lat order backwards would fly the map to the wrong hemisphere silently, which a mocked map would sail past, so
 * the boxes are checked corner by corner.
 */

import { loadModules } from './loader.js';

const {
  boundsCenter, geometryBounds, featureCollectionBounds, unionBounds,
} = await loadModules('frontend/js/common/geoBounds.js');

/** One street as the v3 streets GeoJSON carries it: [lng, lat] pairs, in that order. */
const line = (coordinates) => ({ type: 'LineString', coordinates });

describe('geometryBounds', () => {
  test('boxes a segment as [[minLng, minLat], [maxLng, maxLat]]', () => {
    expect(geometryBounds(line([[-122.34, 47.61], [-122.31, 47.63]])))
      .toEqual([[-122.34, 47.61], [-122.31, 47.63]]);
  });

  test('covers every vertex, not just the endpoints', () => {
    // A street that bends: the bounding box has to reach the bend, or the zoom clips part of the segment away.
    expect(geometryBounds(line([[-122.34, 47.61], [-122.30, 47.70], [-122.32, 47.63]])))
      .toEqual([[-122.34, 47.61], [-122.30, 47.70]]);
  });

  test('handles a MultiLineString\'s nested coordinates', () => {
    expect(geometryBounds({ type: 'MultiLineString', coordinates: [[[-1, 1], [-2, 2]], [[-3, 3], [-4, 4]]] }))
      .toEqual([[-4, 1], [-1, 4]]);
  });

  test('handles a GeometryCollection', () => {
    expect(geometryBounds({
      type: 'GeometryCollection', geometries: [{ type: 'Point', coordinates: [-1, 1] }, line([[-3, 3], [-4, 4]])],
    })).toEqual([[-4, 1], [-1, 4]]);
  });
});

describe('featureCollectionBounds', () => {
  test('covers every feature, and skips one without a geometry', () => {
    const features = [
      { type: 'Feature', geometry: line([[-122.4, 47.6], [-122.39, 47.61]]) },
      { type: 'Feature', geometry: null },
      { type: 'Feature', geometry: line([[-122.35, 47.55], [-122.34, 47.66]]) },
    ];
    expect(featureCollectionBounds({ type: 'FeatureCollection', features }))
      .toEqual([[-122.4, 47.55], [-122.34, 47.66]]);
  });

  test('is null for no features', () => {
    expect(featureCollectionBounds({ type: 'FeatureCollection', features: [] })).toBeNull();
  });

  // The admin maps hand over whatever the server sent; a collection without its list is still nothing to fit.
  test('is null for a collection that has no feature list at all', () => {
    expect(featureCollectionBounds(/** @type {any} */ ({ type: 'FeatureCollection' }))).toBeNull();
  });
});

describe('unionBounds', () => {
  test('boxes both boxes', () => {
    expect(unionBounds([[-3, 1], [-2, 2]], [[-4, 0], [-1, 1]])).toEqual([[-4, 0], [-1, 2]]);
  });

  test('is the other box when one is missing, and nothing when both are', () => {
    expect(unionBounds(null, [[-4, 0], [-1, 1]])).toEqual([[-4, 0], [-1, 1]]);
    expect(unionBounds([[-4, 0], [-1, 1]], null)).toEqual([[-4, 0], [-1, 1]]);
    expect(unionBounds(null, null)).toBeNull();
  });
});

describe('boundsCenter', () => {
  test('is the middle of the box, as {lng, lat}', () => {
    const center = boundsCenter([[-122.4, 47.5], [-122.2, 47.7]]);
    expect(center).toEqual({ lng: expect.closeTo(-122.3), lat: expect.closeTo(47.6) });
  });
});
