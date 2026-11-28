/**
 * Tests for frontend/js/report/cityReportPanel.js (#6041): the selected neighborhood's profile on the city reports page,
 * redrawn from the page's data on each selection. Names and sentences come from the server and from people (a
 * neighborhood's name), so every one of them must reach the page as text, never as markup.
 */

import { describe, expect, test } from 'vitest';
import { loadModules, mockModule } from './loader.js';

const i18next = { isInitialized: true, t: (key) => `[${key}]` };
mockModule('i18next', () => ({ default: i18next }));

const { renderPanel } = await loadModules('frontend/js/report/cityReportPanel.js');

const PAGE = {
  scoresReady: true,
  qualityReady: true,
  typeNames: { NoSidewalk: 'No Sidewalk', Obstacle: 'Obstacle in Path' },
  medianScore: 'City median: 51.0',
  tips: { reviewed: 'Share of observations at least one person has voted on.' },
};

/** A scored neighborhood, every value present, its name and sentence carrying markup. */
const ROW = {
  id: 7,
  name: '<img src=x onerror=alert(1)> & "Beacon"',
  report: '/report/neighborhood/beacon?x="1"',
  explore: null,
  scored: true,
  provisional: false,
  hasStreets: true,
  score: 0.42,
  bars: [
    {
      type: 'NoSidewalk',
      share: 1,
      median: 0.4,
      compare: 'Worse than the city median.',
      tickTip: 'City median. This neighborhood is worse.',
    },
    { type: 'Obstacle', share: 0.25, median: null, compare: null, tickTip: null },
  ],
  text: {
    score: '42.0',
    why: 'Lowered most by <b>No Sidewalk</b>.',
    explored: '92%',
    toGo: null,
    reviewed: '19% of observations',
    latest: 'Oct 2026',
    imagery: '2025',
    labelers: '7',
    density: '68.0 per km explored',
    streets: '5.3 km',
  },
};

/** @returns {HTMLElement} A fresh, empty panel. */
function panel() {
  document.body.innerHTML = '<section id="reports-panel"></section>';
  return document.getElementById('reports-panel');
}

describe('renderPanel', () => {
  test('puts the name and sentence on the page as text, never as markup', () => {
    const root = panel();
    renderPanel(root, ROW, PAGE);
    expect(root.querySelector('img')).toBeNull();
    expect(root.querySelector('b')).toBeNull();
    expect(root.querySelector('#reports-panel-name').textContent).toBe(ROW.name);
    expect(root.querySelector('.reports-panel__why').textContent).toBe(ROW.text.why);
    expect(root.querySelector('a[data-city-event="OpenReport"]').getAttribute('href')).toBe(ROW.report);
    expect(root.dataset.regionId).toBe('7');
  });

  test('offers the report as a button under the name, before anything else is said about the neighborhood', () => {
    const root = panel();
    renderPanel(root, ROW, PAGE);
    const open = root.querySelector('a.button[data-city-event="OpenReport"]');
    expect(open.closest('.reports-panel__head')).not.toBeNull();
    const name = root.querySelector('#reports-panel-name');
    const why = root.querySelector('.reports-panel__why');
    expect(name.compareDocumentPosition(open) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(open.compareDocumentPosition(why) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(root.querySelector('.reports-panel__links')).toBeNull();
  });

  test('puts every fact and cause name on the page as text, never as markup', () => {
    const root = panel();
    const row = { ...ROW, text: { ...ROW.text, labelers: '<i>7</i>', latest: '<u>Oct</u> 2026' } };
    renderPanel(root, row, { ...PAGE, typeNames: { ...PAGE.typeNames, NoSidewalk: '<em>No Sidewalk</em>' } });
    expect(root.querySelector('i, u, em')).toBeNull();
    const values = [...root.querySelectorAll('dd')].map((dd) => dd.textContent);
    expect(values).toEqual(expect.arrayContaining(['<i>7</i>', '<u>Oct</u> 2026']));
    expect(root.querySelector('.reports-panel__cause-name').textContent).toBe('<em>No Sidewalk</em>');
  });

  test('ticks each bar at the city median and says how it compares, in the tick\'s hover and to a screen reader', () => {
    const root = panel();
    renderPanel(root, ROW, PAGE);
    const [first, second] = root.querySelectorAll('.reports-panel__causes li');
    const tick = first.querySelector('.reports-bar__median');
    expect(Number(tick.dataset.share)).toBe(0.4);
    expect(tick.dataset.psTooltip).toBe('City median. This neighborhood is worse.');
    expect(first.querySelector('.reports-bar').hasAttribute('data-ps-tooltip')).toBe(false);
    expect(first.querySelector('.sr-only').textContent).toBe('Worse than the city median.');
    // The typical neighborhood has none of this one, so there is nothing to compare with.
    expect(second.querySelector('.reports-bar__median, .sr-only, [data-ps-tooltip]')).toBeNull();
    // The median score leads with the tick's mark, so it is the ticks' key too.
    const median = root.querySelector('.reports-panel__median');
    expect(median.textContent).toBe('City median: 51.0');
    expect(median.querySelector('.reports-panel__key-mark')).not.toBeNull();
  });

  test('puts each fact\'s meaning in a card a keyboard and a tap can open', () => {
    const root = panel();
    renderPanel(root, ROW, PAGE);
    const term = root.querySelector('dt .ps-term[data-i18n="report:city.reviewed"]');
    expect(term.getAttribute('tabindex')).toBe('0');
    expect(term.getAttribute('role')).toBe('button');
    expect(term.hasAttribute('data-ps-tooltip-pinnable')).toBe(true);
    expect(term.dataset.i18nAriaLabel).toBe('report:city.reviewed');
    expect(term.dataset.psTooltip).toBe(PAGE.tips.reviewed);
  });

  test('draws a bar per cause at its share, and offers Explore only when the row asks for help', () => {
    const root = panel();
    renderPanel(root, ROW, PAGE);
    const segments = [...root.querySelectorAll('.reports-bar__seg')];
    expect(segments.map((s) => [s.dataset.labelType, Number(s.dataset.share)]))
      .toEqual([['NoSidewalk', 1], ['Obstacle', 0.25]]);
    expect(root.querySelector('.reports-panel__cause-name').textContent).toBe('No Sidewalk');
    expect(root.querySelector('a[data-city-event="HelpExplore"]')).toBeNull();

    renderPanel(root, { ...ROW, explore: '/explore?regionId=7' }, PAGE);
    expect(root.querySelector('a[data-city-event="HelpExplore"]').getAttribute('href')).toBe('/explore?regionId=7');
  });

  test('says a missing figure is still being counted, or that there is none once counting is done', () => {
    const root = panel();
    const row = { ...ROW, scored: false, score: null, text: { ...ROW.text, score: null, reviewed: null } };
    renderPanel(root, row, { ...PAGE, qualityReady: false });
    expect(root.querySelector('.reports-panel__score--none').textContent).toBe('[report:city.not-scored]');
    expect([...root.querySelectorAll('dd')].map((dd) => dd.textContent)).toContain('[report:city.counting]');
    renderPanel(root, row, PAGE);
    expect([...root.querySelectorAll('dd')].map((dd) => dd.textContent)).toContain('[report:city.no-data]');
    expect([...root.querySelectorAll('dd')].map((dd) => dd.textContent)).not.toContain('[report:city.counting]');
  });

  test('says nothing about a score while the city\'s are being computed, as the table doesn\'t', () => {
    const root = panel();
    const row = { ...ROW, scored: false, score: null, text: { ...ROW.text, score: null } };
    renderPanel(root, row, { ...PAGE, scoresReady: false });
    expect(root.querySelector('.reports-panel__score--none')).toBeNull();
    renderPanel(root, { ...row, hasStreets: false }, PAGE);
    expect(root.querySelector('.reports-panel__score--none')).toBeNull();
  });
});
