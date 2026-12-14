/**
 * frontend/js/ps-map/BasemapArchives.js: one MapLibre source reading several tile archives as a single map (#6164).
 *
 * The archives and MapLibre are faked; what is pinned is the answer MapLibre gets for each request: the source's
 * description, a tile from the most detailed archive that has it, and a 404 (never an empty tile) when none does,
 * since the 404 is what makes MapLibre draw the nearest zoomed-out tile instead of a blank square.
 */

import { loadModules, mockModule } from './loader.js';

/** Every archive opened, by URL, so a test can say which tiles each one holds. */
const archives = new Map();

/** A tile archive that holds only the tiles a test gives it, keyed `z/x/y`. */
class FakeArchive {
  constructor(url) {
    this.url = url;
    this.tiles = {};
    this.header = { minZoom: 0, maxZoom: 15 };
    this.asked = [];
    archives.set(url, this);
  }

  async getHeader() { return this.header; }

  async getMetadata() { return { attribution: '© OpenStreetMap', vector_layers: [{ id: 'roads' }] }; }

  async getZxy(z, x, y) {
    this.asked.push(`${z}/${x}/${y}`);
    return this.tiles[`${z}/${x}/${y}`];
  }
}

/** What MapLibre throws for a failed request; the module answers a missing tile with one. */
class FakeAJAXError extends Error {
  constructor(status, statusText, url) {
    super(statusText);
    Object.assign(this, { status, url });
  }
}

const protocols = {};
const maplibregl = {
  addProtocol: vi.fn((name, handler) => { protocols[name] = handler; }),
  AJAXError: FakeAJAXError,
};
mockModule('pmtiles', () => ({ PMTiles: FakeArchive }));
mockModule('frontend/js/common/maplibregl.js', () => ({ default: maplibregl }));

const CITY = 'http://localhost/basemap/basemap-1.pmtiles';
const WORLD = 'http://localhost/basemap/world-1.pmtiles';

describe('BasemapArchives', () => {
  let BasemapArchives;

  beforeEach(async () => {
    archives.clear();
    ({ BasemapArchives } = await loadModules('frontend/js/ps-map/BasemapArchives.js'));
  });

  /**
   * Asks the protocol for a URL the way MapLibre does.
   * @param {string} url - A `basemap://` URL.
   * @param {string} [type] - 'json' for the source's description; a tile otherwise.
   * @param {AbortController} [abortController] - The request's controller.
   * @returns {Promise<object>} The handler's answer.
   */
  const ask = (url, type = 'arrayBuffer', abortController = new AbortController()) => (
    protocols.basemap({ url, type }, abortController));

  test('names a source for a set of archives, opening each by its absolute URL', () => {
    const url = BasemapArchives.sourceUrl(['/basemap/basemap-1.pmtiles', '/basemap/world-1.pmtiles']);
    expect(url).toBe('basemap://0');
    expect([...archives.keys()]).toEqual([CITY, WORLD]);
  });

  test('registers its protocol once, and gives the same archives the same source', () => {
    const first = BasemapArchives.sourceUrl(['/basemap/basemap-1.pmtiles']);
    const again = BasemapArchives.sourceUrl(['/basemap/basemap-1.pmtiles']);
    const other = BasemapArchives.sourceUrl(['/basemap/world-1.pmtiles']);
    expect(again).toBe(first);
    expect(other).toBe('basemap://1');
    expect(maplibregl.addProtocol).toHaveBeenCalledTimes(1);
    expect(archives.size).toBe(2);
  });

  test('describes the source as one sparse tileset spanning every archive\'s zooms', async () => {
    const url = BasemapArchives.sourceUrl(['/basemap/basemap-1.pmtiles', '/basemap/world-1.pmtiles']);
    archives.get(CITY).header = { minZoom: 7, maxZoom: 15 };
    archives.get(WORLD).header = { minZoom: 0, maxZoom: 6 };
    const { data } = await ask(url, 'json');
    expect(data).toEqual({
      tilejson: '3.0.0',
      tiles: ['basemap://0/{z}/{x}/{y}'],
      minzoom: 0,
      maxzoom: 15,
      attribution: '© OpenStreetMap',
      vector_layers: [{ id: 'roads' }],
      sparse: true,
    });
  });

  test('takes a tile from the most detailed archive that has it', async () => {
    const url = BasemapArchives.sourceUrl(['/basemap/basemap-1.pmtiles', '/basemap/world-1.pmtiles']);
    const cityTile = { data: new Uint8Array([1]).buffer, cacheControl: 'immutable', expires: 'later' };
    archives.get(CITY).tiles['5/5/11'] = cityTile;
    archives.get(WORLD).tiles['5/5/11'] = { data: new Uint8Array([2]).buffer };
    const answer = await ask(`${url}/5/5/11`);
    expect([...answer.data]).toEqual([1]);
    expect(answer).toMatchObject({ cacheControl: 'immutable', expires: 'later' });
    expect(archives.get(WORLD).asked).toEqual([]);
  });

  test('falls through to a coarser archive for a tile the detailed one lacks', async () => {
    const url = BasemapArchives.sourceUrl(['/basemap/basemap-1.pmtiles', '/basemap/world-1.pmtiles']);
    archives.get(WORLD).tiles['3/1/2'] = { data: new Uint8Array([2]).buffer };
    const answer = await ask(`${url}/3/1/2`);
    expect([...answer.data]).toEqual([2]);
    expect(archives.get(CITY).asked).toEqual(['3/1/2']);
  });

  test('answers a tile no archive has with a 404, which MapLibre fills from a zoomed-out tile', async () => {
    const url = BasemapArchives.sourceUrl(['/basemap/basemap-1.pmtiles', '/basemap/world-1.pmtiles']);
    await expect(ask(`${url}/14/2625/5720`)).rejects.toMatchObject({ status: 404, url: `${url}/14/2625/5720` });
  });

  test('drops a request the map gave up on while the archive was being read', async () => {
    const url = BasemapArchives.sourceUrl(['/basemap/basemap-1.pmtiles']);
    archives.get(CITY).tiles['3/1/2'] = { data: new Uint8Array([2]).buffer };
    const abortController = new AbortController();
    const pending = ask(`${url}/3/1/2`, 'arrayBuffer', abortController);
    abortController.abort();
    await expect(pending).rejects.toMatchObject({ name: 'AbortError' });
    const description = ask(url, 'json', abortController);
    await expect(description).rejects.toMatchObject({ name: 'AbortError' });
  });

  test('refuses a URL that names no source it handed out', async () => {
    BasemapArchives.sourceUrl(['/basemap/basemap-1.pmtiles']);
    await expect(ask('basemap://7/3/1/2')).rejects.toThrow('Unknown basemap source: basemap://7/3/1/2');
    await expect(ask('basemap://elsewhere')).rejects.toThrow('Unknown basemap source');
  });
});
