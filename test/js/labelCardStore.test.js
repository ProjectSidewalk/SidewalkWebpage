/**
 * Tests for the per-page label card store (frontend/js/common/label-card/LabelCardStore.js, #6125): one fetch of
 * `/v3/api/labelCards`, lookups by label type, tag and reason, and the English-first gate, under which a page in a
 * language the cards aren't written in keeps today's hovers and never asks for the cards at all.
 */

import { loadModules } from './loader.js';
import { makeCard, makeTypeCard } from './labelCardFixture.js';

const CARDS = [
  makeTypeCard('CurbRamp'),
  makeCard(),
  makeCard({ kind: 'validation_reason', tag: null, validation_reason: 'driveway', title: 'Driveway' }),
];

let LabelCardStore;

beforeEach(async () => {
  ({ LabelCardStore } = await loadModules('frontend/js/common/label-card/LabelCardStore.js'));
});

/**
 * @param {Array<object>} cards - What the endpoint answers.
 * @returns {import('vitest').Mock} A fetch stand-in that answers with those cards.
 */
function fetchAnswering(cards) {
  return vi.fn(async () => ({ ok: true, json: async () => ({ status: 'OK', label_cards: cards }) }));
}

/**
 * @param {object} [options] - LabelCardStore options over an English page that cards can show on.
 * @returns {object} The store.
 */
function makeStore(options = {}) {
  return new LabelCardStore({ pageLanguage: 'en', cardLanguages: ['en'], fetch: fetchAnswering(CARDS), ...options });
}

describe('LabelCardStore', () => {
  test('fetches the cards once, however often it is asked to load', async () => {
    const fetch = fetchAnswering(CARDS);
    const store = makeStore({ fetch });
    await Promise.all([store.load(), store.load()]);
    await store.load();
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(fetch.mock.calls[0][0]).toBe('/v3/api/labelCards');
  });

  test('looks a card up by label type, by label type + tag name, and by label type + reason', async () => {
    const store = makeStore();
    await store.load();
    expect(store.labelTypeCard('CurbRamp').title).toBe('CurbRamp');
    expect(store.tagCard('CurbRamp', 'narrow').title).toBe('Narrow');
    expect(store.reasonCard('CurbRamp', 'driveway').title).toBe('Driveway');
  });

  test('answers null for a card it has not got', async () => {
    const store = makeStore();
    await store.load();
    expect(store.labelTypeCard('Obstacle')).toBeNull();
    expect(store.tagCard('CurbRamp', 'not visible')).toBeNull();
    // A tag name is only a key together with its label type.
    expect(store.tagCard('Obstacle', 'narrow')).toBeNull();
    expect(store.reasonCard('CurbRamp', 'wrong-type')).toBeNull();
  });

  test('answers null before the cards have arrived', () => {
    const store = makeStore();
    store.load();
    expect(store.tagCard('CurbRamp', 'narrow')).toBeNull();
  });

  test('answers null for a card in another language than the page\'s', async () => {
    const store = makeStore({ fetch: fetchAnswering([makeCard({ language: 'es' })]) });
    await store.load();
    expect(store.tagCard('CurbRamp', 'narrow')).toBeNull();
  });

  test.each(['en-US', 'en-NZ', 'EN'])('a %s page shows English cards: the primary subtag is what counts', async (lang) => {
    const store = makeStore({ pageLanguage: lang });
    expect(store.canShowCards()).toBe(true);
    await store.load();
    expect(store.tagCard('CurbRamp', 'narrow')).not.toBeNull();
  });

  test.each(['es', 'zh-TW', 'pt-BR'])('a %s page never fetches the cards, since none could show', async (lang) => {
    const fetch = fetchAnswering(CARDS);
    const store = makeStore({ pageLanguage: lang, fetch });
    expect(store.canShowCards()).toBe(false);
    await store.load();
    expect(fetch).not.toHaveBeenCalled();
    expect(store.tagCard('CurbRamp', 'narrow')).toBeNull();
  });

  test('a failed fetch leaves an empty index and throws nothing', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    for (const fetch of [vi.fn(async () => ({ ok: false, status: 500 })), vi.fn(async () => { throw new Error('x'); })]) {
      const store = makeStore({ fetch });
      await expect(store.load()).resolves.toBeUndefined();
      expect(store.labelTypeCard('CurbRamp')).toBeNull();
    }
    expect(warn).toHaveBeenCalled();
  });

  test('`loaded` settles once the cards are in, so a host can add them to what it built earlier', async () => {
    const store = makeStore();
    let seen = null;
    store.loaded.then(() => { seen = store.labelTypeCard('CurbRamp'); });
    await store.load();
    await Promise.resolve();
    expect(seen.title).toBe('CurbRamp');
  });

  test('loadWhenIdle waits for the browser to be idle before fetching', async () => {
    const fetch = fetchAnswering(CARDS);
    let idle;
    vi.stubGlobal('requestIdleCallback', (cb) => { idle = cb; return 1; });
    const store = makeStore({ fetch });
    const done = store.loadWhenIdle();
    expect(fetch).not.toHaveBeenCalled();
    idle();
    await done;
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  test('loadWhenIdle still loads where requestIdleCallback is missing (Safari)', async () => {
    vi.useFakeTimers();
    vi.stubGlobal('requestIdleCallback', undefined);
    const fetch = fetchAnswering(CARDS);
    const store = makeStore({ fetch });
    const done = store.loadWhenIdle();
    await vi.runAllTimersAsync();
    await done;
    expect(fetch).toHaveBeenCalledTimes(1);
  });
});
