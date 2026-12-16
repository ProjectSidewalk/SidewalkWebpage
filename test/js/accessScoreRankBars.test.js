/**
 * Tests for AccessScoreRankBars (frontend/js/access-score/AccessScoreRankBars.js, #5217): the rank list keeps its
 * row buttons across updates, so a redraw under new scores reorders the existing rows into the order it is given,
 * and a redraw in the same order moves none of them (a browser drops focus from a node it moves, #6152).
 */

import {stubI18next, loadSources} from './support/accessScoreDockHarness.js';

describe('AccessScoreRankBars', () => {
  let AccessScoreRankBars;
  let chart;
  let list;

  /** The data for rows in the order given, each scored by its place so the bars differ. */
  const data = (ids) => ({
    shapeKey: 'regions:1,2,3,4',
    rows: ids.map((id, k) => ({id, name: `Region ${id}`, score: 1 - k / 10, label: `Region ${id}`})),
    outIds: null, selectedId: null, note: '', empty: '',
  });
  const order = () => Array.from(list.querySelectorAll('.acs-rank__row')).map((b) => Number(b.dataset.rowId));
  const positions = () => Array.from(list.querySelectorAll('.acs-rank__pos')).map((el) => el.textContent);

  beforeAll(async () => {
    stubI18next();
    ({AccessScoreRankBars} = await loadSources());
  });

  beforeEach(() => {
    document.body.innerHTML = '<div id="acs-rank-bars"></div>';
    chart = new AccessScoreRankBars(document.getElementById('acs-rank-bars'));
    chart.draw(data([1, 2, 3, 4]));
    list = document.querySelector('.acs-rank__rows');
  });

  test('an update reorders the same row buttons into the order given, whatever the permutation', () => {
    const buttons = new Map(Array.from(list.querySelectorAll('.acs-rank__row')).map((b) => [b.dataset.rowId, b]));
    for (const ids of [[4, 1, 2, 3], [2, 4, 3, 1], [1, 3, 2, 4], [4, 3, 2, 1], [1, 2, 3, 4]]) {
      chart.draw(data(ids));
      expect(order()).toEqual(ids);
      expect(positions()).toEqual(['1', '2', '3', '4']);
    }
    // Reordered, never rebuilt.
    for (const b of list.querySelectorAll('.acs-rank__row')) expect(buttons.get(b.dataset.rowId)).toBe(b);
  });

  test('a redraw in the same order moves no row, so a focused row keeps its focus', async () => {
    const moves = [];
    const observer = new MutationObserver((records) => moves.push(...records));
    observer.observe(list, {childList: true});
    chart.draw(data([1, 2, 3, 4]));
    await Promise.resolve();
    expect(moves).toEqual([]);
    // One swap moves only what it must.
    chart.draw(data([1, 3, 2, 4]));
    await Promise.resolve();
    observer.disconnect();
    expect(order()).toEqual([1, 3, 2, 4]);
    expect(moves.filter((r) => r.addedNodes.length > 0)).toHaveLength(1);
  });
});
