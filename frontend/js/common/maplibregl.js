/**
 * maplibre-gl as the full-page maps import it (#6164), set up once: the stylesheet every map needs, and the Web
 * Worker, which Vite bundles from the package as a file of its own.
 */

import * as maplibregl from 'maplibre-gl';
import workerUrl from 'maplibre-gl/dist/maplibre-gl-worker.mjs?worker&url';
import 'maplibre-gl/dist/maplibre-gl.css';

maplibregl.setWorkerUrl(workerUrl);

export default maplibregl;

// Map credit links open in a new tab (#5856). MapLibre strips a link's `target`, so it's set on click.
document.addEventListener('click', (e) => {
  const link = e.target instanceof Element ? e.target.closest('.maplibregl-ctrl-attrib a[href]') : null;
  if (link instanceof HTMLAnchorElement) link.target = '_blank';
}, true);
