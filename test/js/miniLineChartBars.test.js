/**
 * Tests for frontend/js/admin-dashboard/MiniLineChart.js bar-mode value labels and emphasis (#4686).
 *
 * The rolling-7-day "this week" charts on /admin/across-cities label each bar with its value and emphasize the final,
 * still-accumulating "today" bar. These tests pin that contract: one label per bar (including a "0" over an empty
 * band, which draws no rect), the --emphasis classes landing on exactly the requested index, and the default bar
 * output staying label-free so other MiniLineChart callers are unaffected.
 *
 * MiniLineChart.svg builds a string, so the tests parse its output into a detached container and assert on that DOM.
 */

import { loadModules } from './loader.js';

/** Loads a fresh MiniLineChart class. */
async function loadMiniLineChart() {
  return (await loadModules('frontend/js/admin-dashboard/MiniLineChart.js')).MiniLineChart;
}

describe('MiniLineChart bar mode', () => {
  const CATS = ['Fri', 'Sat', 'Sun', 'Mon', 'Tue', 'Wed', 'Thu'];
  const VALUES = [5, 0, 1234, 8, 15, 3, 2];
  let MiniLineChart;

  /** Render one bar series into a detached div and return the div for querying. */
  function render(opts = {}) {
    const div = document.createElement('div');
    div.innerHTML = MiniLineChart.svg(CATS, [{ name: 'Labels', key: 'aclabels', values: VALUES }],
      { kind: 'bar', maxXLabels: 7, ...opts });
    return div;
  }

  beforeEach(async () => {
    MiniLineChart = await loadMiniLineChart();
  });

  test('barValues draws one formatted label per bar, including "0" over a zero band with no rect', () => {
    const div = render({ barValues: true });
    const labels = [...div.querySelectorAll('text.mini-value')].map((t) => t.textContent);
    expect(labels).toEqual(['5', '0', '1,234', '8', '15', '3', '2']);
    // The zero value draws a label but no bar.
    expect(div.querySelectorAll('rect.mini-bar')).toHaveLength(6);
  });

  test('barValues labels use a caller-supplied valueFormat', () => {
    const div = render({ barValues: true, valueFormat: (v) => `${v}!` });
    const labels = [...div.querySelectorAll('text.mini-value')].map((t) => t.textContent);
    expect(labels[2]).toBe('1234!');
  });

  test('emphasisIndex marks exactly that bar, its value label, and its x label', () => {
    const last = VALUES.length - 1;
    const div = render({ barValues: true, emphasisIndex: last });
    expect(div.querySelectorAll('rect.mini-bar--emphasis')).toHaveLength(1);
    const emphValues = div.querySelectorAll('text.mini-value--emphasis');
    expect(emphValues).toHaveLength(1);
    expect(emphValues[0].textContent).toBe('2');
    const emphAxis = div.querySelectorAll('text.mini-axis--emphasis');
    expect(emphAxis).toHaveLength(1);
    expect(emphAxis[0].textContent).toBe('Thu');
  });

  test('defaults stay label- and emphasis-free', () => {
    const div = render();
    expect(div.querySelectorAll('text.mini-value')).toHaveLength(0);
    expect(div.querySelectorAll('.mini-bar--emphasis, .mini-axis--emphasis')).toHaveLength(0);
  });
});

describe('MiniLineChart stacked bars', () => {
  const SERIES = [
    { name: 'People', key: 'people', values: [4, 0, 3, 0], tooltips: ['a', 'b', 'c', 'd'] },
    { name: 'Sessions', key: 'sessions', values: [6, 5, 0, 0] },
  ];
  const CATS = ['Mon', 'Tue', 'Wed', 'Thu'];
  let MiniLineChart;
  let div;

  /** Renders stacked bars into a detached div. */
  function render(series = SERIES, opts = {}) {
    const host = document.createElement('div');
    host.innerHTML = MiniLineChart.svg(CATS, series, { kind: 'bar', stacked: true, barValues: true, ...opts });
    return host;
  }

  /** Each value label's text, in drawing order. */
  const labels = (host) => [...host.querySelectorAll('text.mini-value')].map((t) => t.textContent);

  /** An SVG element's numeric attribute. */
  const num = (rect, attr) => Number(rect.getAttribute(attr));

  beforeEach(async () => {
    MiniLineChart = await loadMiniLineChart();
    div = render();
  });

  test('sets the second series on top of the first, in the same column', () => {
    const people = div.querySelector('rect.mini-bar--people');
    const sessions = div.querySelector('rect.mini-bar--sessions');
    expect(num(sessions, 'x')).toBe(num(people, 'x'));
    expect(num(sessions, 'width')).toBe(num(people, 'width'));
    expect(num(sessions, 'y') + num(sessions, 'height')).toBeCloseTo(num(people, 'y'), 0);
    // Heights stay proportional to the values: 6 sessions against 4 people.
    expect(num(sessions, 'height') / num(people, 'height')).toBeCloseTo(1.5, 1);
  });

  test('scales the axis to the stack, so the tallest one stays inside the plot', () => {
    const top = Math.min(...[...div.querySelectorAll('line.mini-grid')].map((l) => num(l, 'y1')));
    div.querySelectorAll('rect.mini-bar').forEach((rect) => expect(num(rect, 'y')).toBeGreaterThanOrEqual(top));
  });

  test('labels the segments side by side instead of summing them, leaving out an empty upper one', () => {
    expect(labels(div)).toEqual(['4 + 6', '0 + 5', '3', '0']);
  });

  test('puts each value label above the whole stack', () => {
    const top = num(div.querySelector('rect.mini-bar--sessions'), 'y');
    expect(num(div.querySelector('text.mini-value'), 'y')).toBeCloseTo(top - 4, 0);
  });

  test('splits the labels onto two lines, upper segment on top, where neighbors would run together', () => {
    const big = [{ ...SERIES[0], values: [104, 131, 90, 7] }, { ...SERIES[1], values: [38, 25, 0, 0] }];
    expect(labels(render(big, { width: 240 }))).toEqual(['104', '+ 38', '131', '+ 25', '90', '7']);
    const [count, more] = render(big, { width: 240 }).querySelectorAll('text.mini-value');
    expect(num(more, 'y')).toBeLessThan(num(count, 'y'));
    expect(num(more, 'x')).toBe(num(count, 'x'));
    // The second line still has room above the tallest possible bar.
    const plotTop = num(render(big, { width: 240 }).querySelector('rect.mini-bar-hit'), 'y');
    expect(plotTop).toBeGreaterThan(24);
  });

  test('names both counts in the default tooltip', () => {
    const plain = SERIES.map(({ name, key, values }) => ({ name, key, values }));
    expect(render(plain).querySelector('rect.mini-bar-hit').textContent).toBe('Mon · People: 4, Sessions: 6');
  });

  test('gives each column one hover target, which carries the first series\' tooltip', () => {
    const hits = [...div.querySelectorAll('rect.mini-bar-hit')];
    expect(hits.map((hit) => hit.textContent)).toEqual(['a', 'b', 'c', 'd']);
  });

  test('names both segments in the legend', () => {
    expect([...div.querySelectorAll('.mini-legend-item')].map((item) => item.textContent)).toEqual(['People', 'Sessions']);
    expect(div.querySelectorAll('.mini-legend .mini-swatch--block')).toHaveLength(2);
  });
});
