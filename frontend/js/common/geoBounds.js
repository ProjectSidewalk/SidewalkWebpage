// Map bounds for GeoJSON, shared by every map page. Plain arrays, which Mapbox and MapLibre both take wherever they
// take bounds, so the helper belongs to neither library (#6164).

/** @typedef {[[number, number], [number, number]]} Bounds - `[[west, south], [east, north]]`. */

/**
 * @param {?Bounds} a - One box, or null for none.
 * @param {?Bounds} b - The other, or null for none.
 * @returns {?Bounds} The box around both, or null when there is neither.
 */
export function unionBounds(a, b) {
  if (!a || !b) return a ?? b;
  return [
    [Math.min(a[0][0], b[0][0]), Math.min(a[0][1], b[0][1])],
    [Math.max(a[1][0], b[1][0]), Math.max(a[1][1], b[1][1])],
  ];
}

/**
 * @param {Bounds} bounds - A box.
 * @returns {{lng: number, lat: number}} Its center.
 */
export function boundsCenter(bounds) {
  return { lng: (bounds[0][0] + bounds[1][0]) / 2, lat: (bounds[0][1] + bounds[1][1]) / 2 };
}

/**
 * Returns the bounds enclosing a GeoJSON geometry, whatever its nesting depth (point through multi-polygon).
 * @param {GeoJSON.Geometry} geometry - The GeoJSON geometry.
 * @returns {?Bounds} Bounds covering every coordinate in it, or null when it has none.
 */
export function geometryBounds(geometry) {
  /** @type {?Bounds} */
  let bounds = null;
  const extend = (coords) => {
    if (typeof coords[0] === 'number') bounds = unionBounds(bounds, [[coords[0], coords[1]], [coords[0], coords[1]]]);
    else coords.forEach(extend);
  };
  if (geometry.type === 'GeometryCollection') {
    for (const part of geometry.geometries) bounds = unionBounds(bounds, geometryBounds(part));
  } else {
    extend(geometry.coordinates);
  }
  return bounds;
}

/**
 * Returns the bounds enclosing every feature in a GeoJSON FeatureCollection.
 * @param {GeoJSON.FeatureCollection} featureCollection - The collection.
 * @returns {?Bounds} Bounds covering all of its features, or null when it has none.
 */
export function featureCollectionBounds(featureCollection) {
  /** @type {?Bounds} */
  let bounds = null;
  for (const feature of featureCollection.features ?? []) {
    if (feature.geometry) bounds = unionBounds(bounds, geometryBounds(feature.geometry));
  }
  return bounds;
}
