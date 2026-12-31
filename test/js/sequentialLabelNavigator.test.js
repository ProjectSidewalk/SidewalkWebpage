/**
 * Tests for frontend/js/ps-map/sequentialLabelNavigator.js (`createSequentialLabelNavigator`).
 *
 * The navigator backs the label popup's prev/next arrows on the admin's view of a user's dashboard (#6191): it
 * steps through that user's labels in the order the server inserted them (`label_id`), skipping any the map's
 * sidebar filters hide. These tests pin that contract: id order across label types whatever the feed's order,
 * both ends, the filter predicate in both directions and re-read on each call, paging from a filtered-out label or
 * one the feed doesn't have, and the "k of N" position.
 */

import { loadModules } from './loader.js';

const loadFactory = async () =>
  (await loadModules('frontend/js/ps-map/sequentialLabelNavigator.js')).createSequentialLabelNavigator;

/**
 * Builds a map-data stub in the shape addLabelsToMap produces: features bucketed by label type. A label is
 * `[id, props]`; its coordinates don't matter to this navigator.
 * @param {Record<string, Array<[number, object?]>>} featuresByType - Label ids (and extra properties) by type.
 * @returns {{sortedLabels: Record<string, Array<object>>}}
 */
function mapDataWith(featuresByType) {
  const sortedLabels = {};
  for (const [type, labels] of Object.entries(featuresByType)) {
    sortedLabels[type] = labels.map(([id, props = {}]) => ({
      properties: { label_id: id, label_type: type, ...props },
      geometry: { coordinates: [0, 0] },
    }));
  }
  return { sortedLabels };
}

// Six labels across three types, bucketed and listed out of id order, the way the feed can arrive.
const FEED = {
  Obstacle: [[40], [10]],
  CurbRamp: [[30], [5]],
  NoSidewalk: [[60], [20]],
};

describe('createSequentialLabelNavigator', () => {
  test('steps through every label in label_id order, across types and whatever the feed order', async () => {
    const nav = (await loadFactory())(mapDataWith(FEED));
    const forward = [5];
    while (nav.next(forward.at(-1)) !== null) forward.push(nav.next(forward.at(-1)));
    expect(forward).toEqual([5, 10, 20, 30, 40, 60]);

    const back = [60];
    while (nav.prev(back.at(-1)) !== null) back.push(nav.prev(back.at(-1)));
    expect(back).toEqual([60, 40, 30, 20, 10, 5]);
  });

  test('has nowhere to go past either end', async () => {
    const nav = (await loadFactory())(mapDataWith(FEED));
    expect(nav.prev(5)).toBeNull();
    expect(nav.hasPrev(5)).toBe(false);
    expect(nav.hasNext(5)).toBe(true);
    expect(nav.next(60)).toBeNull();
    expect(nav.hasNext(60)).toBe(false);
    expect(nav.hasPrev(60)).toBe(true);
  });

  test('is stateless: paging the same label twice lands in the same place', async () => {
    const nav = (await loadFactory())(mapDataWith(FEED));
    expect(nav.next(10)).toBe(20);
    expect(nav.next(10)).toBe(20);
    expect(nav.prev(20)).toBe(10);
    expect(nav.next(10)).toBe(20);
  });

  test('skips labels the predicate rejects in both directions, re-reading it on every call', async () => {
    let hidden = new Set(['Obstacle']);
    const isCandidate = vi.fn((type) => !hidden.has(type));
    const nav = (await loadFactory())(mapDataWith(FEED), { isCandidate });

    expect(nav.next(5)).toBe(20);
    expect(nav.prev(30)).toBe(20);
    expect(nav.next(30)).toBe(60);
    expect(nav.prev(60)).toBe(30);

    // A filter change takes effect on the very next call, with no refresh in between.
    hidden = new Set(['NoSidewalk']);
    expect(nav.next(5)).toBe(10);
    expect(nav.next(40)).toBeNull();
    expect(nav.hasNext(40)).toBe(false);
    expect(isCandidate).toHaveBeenCalledWith('CurbRamp', expect.objectContaining({ properties: expect.anything() }));
  });

  test('pages from a filtered-out label to its nearest passing neighbours', async () => {
    const nav = (await loadFactory())(mapDataWith(FEED), { isCandidate: (type) => type !== 'NoSidewalk' });
    expect(nav.prev(20)).toBe(10);
    expect(nav.next(20)).toBe(30);
    expect(nav.hasPrev(20)).toBe(true);
    expect(nav.hasNext(20)).toBe(true);
  });

  test('a label the feed doesn\'t have has nowhere to go', async () => {
    const nav = (await loadFactory())(mapDataWith(FEED));
    expect(nav.next(25)).toBeNull();
    expect(nav.prev(25)).toBeNull();
    expect(nav.hasNext(25)).toBe(false);
    expect(nav.hasPrev(25)).toBe(false);
  });

  test('every predicate rejecting everything leaves both arrows nowhere to go', async () => {
    const nav = (await loadFactory())(mapDataWith(FEED), { isCandidate: () => false });
    expect(nav.hasNext(5)).toBe(false);
    expect(nav.hasPrev(60)).toBe(false);
  });

  describe('position', () => {
    test('is "k of N" among the labels that pass the predicate', async () => {
      const nav = (await loadFactory())(mapDataWith(FEED), { isCandidate: (type) => type !== 'Obstacle' });
      expect(nav.position(5)).toEqual({ k: 1, n: 4 });
      expect(nav.position(30)).toEqual({ k: 3, n: 4 });
      expect(nav.position(60)).toEqual({ k: 4, n: 4 });
    });

    test('counts every label with no predicate', async () => {
      const nav = (await loadFactory())(mapDataWith(FEED));
      expect(nav.position(20)).toEqual({ k: 3, n: 6 });
    });

    test('is null for a label the predicate rejects, or one the feed doesn\'t have', async () => {
      const nav = (await loadFactory())(mapDataWith(FEED), { isCandidate: (type) => type !== 'Obstacle' });
      expect(nav.position(10)).toBeNull();
      expect(nav.position(25)).toBeNull();
    });
  });
});
