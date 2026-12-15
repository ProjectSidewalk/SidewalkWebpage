/**
 * Lets one MapLibre source read several tile archives as a single map (#6164).
 *
 * A full-page map draws from three archives BasemapService cuts: the city at every zoom, the area around it at middle
 * zooms, and the whole world at low zooms. Each tile is taken from the first archive that has it. A tile none of them
 * has is answered like a server's 404, which a `sparse` source fills from the nearest zoomed-out tile, so the map
 * loses detail away from the city instead of going blank.
 */

import { PMTiles } from 'pmtiles';
import maplibregl from '../common/maplibregl.js';

export class BasemapArchives {
  static #PROTOCOL = 'basemap';

  /** @type {string[]} Each set of archives asked for, as its URLs joined; a set's index is its address. */
  static #keys = [];

  /** @type {PMTiles[][]} The archives of each set, most detailed first. */
  static #sets = [];

  /**
   * @param {string[]} urls - The archives' URLs, most detailed first; see /cityMapParams' `basemap.archives`.
   * @returns {string} The `url` of a vector source that reads them.
   */
  static sourceUrl(urls) {
    const S = BasemapArchives;
    if (S.#keys.length === 0) maplibregl.addProtocol(S.#PROTOCOL, S.#load);
    const key = urls.join('|');
    let index = S.#keys.indexOf(key);
    if (index === -1) {
      index = S.#keys.push(key) - 1;
      // An archive is read by range requests, which need an absolute URL.
      S.#sets.push(urls.map((url) => new PMTiles(new URL(url, window.location.href).href)));
    }
    return `${S.#PROTOCOL}://${index}`;
  }

  /**
   * MapLibre's handler for the protocol: the source's description (a TileJSON) or one tile.
   * @param {import('maplibre-gl').RequestParameters} request - `basemap://<set>` or `basemap://<set>/<z>/<x>/<y>`.
   * @param {AbortController} abortController - Aborted when the map drops the request.
   * @returns {Promise<{data: object, cacheControl?: string, expires?: string}>} What MapLibre asked for.
   */
  static async #load(request, abortController) {
    const [, set, z, x, y] = request.url.match(/^[a-z]+:\/\/(\d+)(?:\/(\d+)\/(\d+)\/(\d+))?$/) ?? [];
    const archives = BasemapArchives.#sets[Number(set)];
    if (!archives) throw new Error(`Unknown basemap source: ${request.url}`);
    const signal = abortController.signal;

    if (request.type === 'json') {
      const headers = await Promise.all(archives.map((archive) => archive.getHeader()));
      // The archives are cuts of one tileset, so any one's description of its layers and credit fits them all.
      const metadata = /** @type {Record<string, any>} */ (await archives[0].getMetadata());
      signal.throwIfAborted();
      return {
        data: {
          tilejson: '3.0.0',
          tiles: [`${request.url}/{z}/{x}/{y}`],
          minzoom: Math.min(...headers.map((header) => header.minZoom)),
          maxzoom: Math.max(...headers.map((header) => header.maxZoom)),
          attribution: metadata.attribution,
          vector_layers: metadata.vector_layers,
          sparse: true,
        },
      };
    }

    for (const archive of archives) {
      const tile = await archive.getZxy(Number(z), Number(x), Number(y), signal);
      signal.throwIfAborted();
      if (tile) return { data: new Uint8Array(tile.data), cacheControl: tile.cacheControl, expires: tile.expires };
    }
    // Only this error class keeps its status on the way to MapLibre's worker and back.
    throw new maplibregl.AJAXError(404, 'Not Found', request.url, new Blob());
  }
}
