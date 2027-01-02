/**
 * Tests for the attribution split and the hover breakdown cards on /admin/across-cities (#4931).
 *
 * Three contracts worth pinning. First, every volume in the "Today & this week" section is what people did, with AI
 * output reported on its own line — one pipeline account can out-produce the whole community, so a blended count would
 * describe the pipeline. Second, every headcount is registered people, with anonymous cookie identities and AI accounts
 * counted beside them rather than folded in. Third, the cards that explain those counts name the contributors behind
 * them, which means they carry user-supplied text into markup and must escape it twice (see psTooltip's header).
 *
 * AcrossCitiesPage is loaded fresh per test with its real MiniLineChart, so the bars are drawn by the real renderer.
 */

import { useUtil } from './loader.js';
import { metricDistanceUtil } from './fakes.js';
import { renderAcrossCities } from './support/acrossCitiesHarness.js';

useUtil(metricDistanceUtil);

const MARKUP = `
  <span id="now-labels-today">—</span><span id="now-labels-today-ai"></span>
  <span id="now-validations-today">—</span><span id="now-validations-today-ai"></span>
  <span id="now-contributors-today">—</span><span id="now-contributors-today-anon"></span>
  <span id="now-contributors-today-ai"></span>
  <span id="now-labels-7d">—</span><span id="now-labels-7d-delta"></span><span id="now-labels-7d-ai"></span>
  <span id="now-validations-7d">—</span><span id="now-validations-7d-delta"></span>
  <span id="now-validations-7d-ai"></span>
  <span id="now-contributors-7d">—</span><span id="now-contributors-7d-delta"></span>
  <span id="now-contributors-7d-anon"></span><span id="now-contributors-7d-ai"></span>
  <span id="now-cities-active">—</span><span id="now-top-city">—</span><span id="now-top-city-count"></span>
  <div class="mini-chart" id="ac-chart-week-labels"></div>
  <div class="mini-chart" id="ac-chart-week-validations"></div>
  <div class="mini-chart" id="ac-chart-week-users"></div>
  <div class="mini-chart" id="ac-chart-month-labels"></div>
  <span id="ac-baseline-note">The dashed line is the average per day over the trailing year.</span>
  <div class="mini-chart" id="ac-chart-month-validations"></div>
  <div class="mini-chart" id="ac-chart-month-users"></div>
  <table id="ac-top-table">
    <thead>
      <tr>
        <th data-sort="city_name">City</th>
        <th data-sort="activity_7d">Activity</th>
        <th data-sort="activity_window.labels_7d">Labels</th>
        <th data-sort="activity_window.validations_7d">Validations</th>
        <th data-sort="activity_window.contributors_7d">Contributors</th>
        <th data-sort="audits_7d">Streets</th>
        <th>Trend</th>
      </tr>
    </thead>
    <tbody id="ac-top-tbody"></tbody>
  </table>
  <div id="ac-top-status"></div>`;

/** A day of the cross-city daily series, with only the fields the bars and their cards read. */
function makeDay(day, d = {}) {
  return {
    day,
    labels: 0,
    validations: 0,
    contributors: 0,
    anon_sessions: 0,
    ai_labels: 0,
    ai_validations: 0,
    ai_agents: 0,
    contributor_total: 0,
    top_cities: [],
    contributor_list: [],
    ...d,
  };
}

/** A scorecard row plus the `window_by_city` entry the "Most active cities" table reads for it. */
function makeCity(id, w) {
  return {
    city: { city_id: id, city_name: id, lifecycle: 'active', audits_7d: 3, weekly_trend: [] },
    window: {
      labels_7d: 0,
      labels_prior_7d: 0,
      validations_7d: 0,
      validations_prior_7d: 0,
      ai_labels_7d: 0,
      ai_labels_prior_7d: 0,
      ai_validations_7d: 0,
      ai_validations_prior_7d: 0,
      contributors_7d: 0,
      contributors_prior_7d: 0,
      anon_sessions_7d: 0,
      anon_sessions_prior_7d: 0,
      ai_agents_7d: 0,
      contributor_total: (w?.contributors || []).length,
      contributors: [],
      ...w,
    },
  };
}

/** One entry of a city window's contributor list. */
function contributor(username, labels, validations, kind = 'registered') {
  return {
    username,
    kind,
    labels_7d: labels,
    labels_prior_7d: 0,
    validations_7d: validations,
    validations_prior_7d: 0,
  };
}

/** One entry of a day's contributor list, optionally with the per-city split the endpoint sends (#5495). */
function dayContributor(username, labels, validations, kind = 'registered', cities = []) {
  return { username, kind, labels, validations, cities };
}

/** One city of a day contributor's split. */
function dayCity(id, labels, validations, url = `https://sidewalk-${id}.example.org`) {
  return { city_id: id, city_name: id.toUpperCase(), url, labels, validations };
}

describe('Across Cities — attribution split and hover breakdowns', () => {
  /** The page's own `util`, so a card is sanitized by the same code psTooltip uses. */
  let util;

  /**
   * Renders the page against a fixture.
   *
   * @param {{cities?: Array, daily?: Array, summary?: ?object, baseline?: ?object}} fixture - Any subset of the
   *   endpoint's payload; `baseline` is its `daily_baseline` block, left out of the payload when absent.
   */
  async function render({ cities = [], daily = [], summary = null, baseline = undefined } = {}) {
    const windowByCity = Object.fromEntries(cities.map((c) => [c.city.city_id, c.window]));
    ({ modules: { util } } = await renderAcrossCities({
      markup: MARKUP,
      scorecards: {
        cities: cities.map((c) => c.city), over_time_daily: daily, window_summary: summary,
        window_by_city: windowByCity, ...(baseline === undefined ? {} : { daily_baseline: baseline }),
      },
    }));
  }

  /** The card trigger inside the nth cell of the first table row (0 = city name). */
  function cellTrigger(index) {
    return document.querySelectorAll('#ac-top-tbody tr')[0].cells[index].querySelector('[data-ps-tooltip-html]');
  }

  /** The hover-card markup on the nth cell of the first table row (0 = city name). */
  function cellCard(index) {
    return cellTrigger(index).getAttribute('data-ps-tooltip-html');
  }

  /** The hover/focus target for the bar at `index` of a per-day chart. */
  function barTarget(index, chart = 'labels') {
    return document.querySelectorAll(`#ac-chart-week-${chart} rect.mini-bar-hit`)[index];
  }

  /** The hover-card markup on the bar at `index` of the labels-per-day chart. */
  function barCard(index, chart = 'labels') {
    return barTarget(index, chart).getAttribute('data-ps-tooltip-html');
  }

  describe('tiles', () => {
    it('counts what people did and reports AI output on its own line', async () => {
      await render({
        summary: {
          labels_7d: 2626, labels_prior_7d: 2000, ai_labels_7d: 0, ai_labels_prior_7d: 0,
          validations_7d: 1628, validations_prior_7d: 1500, ai_validations_7d: 6420, ai_validations_prior_7d: 5000,
          contributors_7d: 64, contributors_prior_7d: 60, ai_agents_7d: 1,
        },
      });

      expect(document.getElementById('now-validations-7d').textContent).toBe('1,628');
      expect(document.getElementById('now-validations-7d-ai').textContent).toBe('+ 6,420 by AI');
      expect(document.getElementById('now-contributors-7d').textContent).toBe('64');
      expect(document.getElementById('now-contributors-7d-ai').textContent).toBe('+ 1 AI account');
    });

    it('reports anonymous sessions beside the contributor count, not inside it', async () => {
      await render({
        summary: {
          labels_7d: 100, validations_7d: 50, contributors_7d: 41, contributors_prior_7d: 40,
          anon_sessions_7d: 23, ai_agents_7d: 1,
        },
      });

      expect(document.getElementById('now-contributors-7d').textContent).toBe('41');
      expect(document.getElementById('now-contributors-7d-anon').textContent).toBe('+ 23 anonymous sessions');
      expect(document.getElementById('now-contributors-7d-anon').getAttribute('data-ps-tooltip'))
        .toContain('browser cookie');
    });

    it('leaves the anonymous line empty when no anonymous visitor contributed', async () => {
      await render({ summary: { labels_7d: 10, contributors_7d: 3, anon_sessions_7d: 0 } });

      expect(document.getElementById('now-contributors-7d-anon').textContent).toBe('');
      expect(document.getElementById('now-contributors-7d-anon').hasAttribute('data-ps-tooltip')).toBe(false);
    });

    it('measures the week-over-week delta on the human count, not the blended one', async () => {
      // AI output tripled while people did less; the tile must report the drop people saw.
      await render({
        summary: {
          labels_7d: 100, labels_prior_7d: 200, ai_labels_7d: 9000, ai_labels_prior_7d: 3000,
          validations_7d: 0, validations_prior_7d: 0, ai_validations_7d: 0, ai_validations_prior_7d: 0,
          contributors_7d: 2, contributors_prior_7d: 2, ai_agents_7d: 1,
        },
      });

      const delta = document.getElementById('now-labels-7d-delta');
      expect(delta.className).toContain('ac-hero-delta--down');
      expect(delta.textContent).toContain('50%');
    });

    it('leaves the AI line empty when no AI account contributed', async () => {
      await render({
        summary: {
          labels_7d: 10, labels_prior_7d: 5, ai_labels_7d: 0, ai_labels_prior_7d: 0,
          validations_7d: 4, validations_prior_7d: 4, ai_validations_7d: 0, ai_validations_prior_7d: 0,
          contributors_7d: 3, contributors_prior_7d: 3, ai_agents_7d: 0,
        },
      });

      expect(document.getElementById('now-labels-7d-ai').textContent).toBe('');
      expect(document.getElementById('now-labels-7d-ai').hasAttribute('data-ps-tooltip')).toBe(false);
    });

    it('reports today from the daily series on the same split', async () => {
      await render({
        daily: [makeDay('2026-08-12', { labels: 12, validations: 3, contributors: 2, anon_sessions: 5,
          ai_validations: 400, ai_agents: 1 })],
      });

      expect(document.getElementById('now-labels-today').textContent).toBe('12');
      expect(document.getElementById('now-contributors-today').textContent).toBe('2');
      expect(document.getElementById('now-validations-today-ai').textContent).toBe('+ 400 by AI');
      expect(document.getElementById('now-contributors-today-anon').textContent).toBe('+ 5 anonymous sessions');
      expect(document.getElementById('now-contributors-today-ai').textContent).toBe('+ 1 AI account');
    });
  });

  describe('day bars', () => {
    const DAILY = [
      makeDay('2026-08-11', { labels: 40, validations: 10, contributors: 3, contributor_total: 3 }),
      makeDay('2026-08-12', {
        labels: 120,
        validations: 30,
        contributors: 4,
        anon_sessions: 6,
        ai_validations: 6420,
        ai_agents: 1,
        contributor_total: 5,
        top_cities: [
          { city_id: 'chicago-il', city_name: 'Chicago', labels: 100, validations: 20, contributors: 3 },
          { city_id: 'seattle-wa', city_name: 'Seattle', labels: 20, validations: 10, contributors: 1 },
        ],
        contributor_list: [
          dayContributor('alice', 100, 20),
          dayContributor('sidewalk-ai', 0, 6420, 'ai'),
        ],
      }),
    ];

    it('answers a hover with the whole day, not just the bar being hovered', async () => {
      await render({ daily: DAILY });
      const card = barCard(1);

      expect(card).toContain('Labels');
      expect(card).toContain('120');
      expect(card).toContain('Validations');
      expect(card).toContain('30');
      expect(card).toContain('Contributors');
      expect(card).toContain('AI validations');
      expect(card).toContain('6,420');
    });

    it('reports the day\'s anonymous sessions as their own line', async () => {
      await render({ daily: DAILY });

      expect(barCard(1)).toContain('Anonymous sessions');
      expect(barCard(1)).toContain('<span>Anonymous sessions</span><span class="ac-tip-num">6</span>');
    });

    it('gives every chart the identical card, so one hover explains all three', async () => {
      await render({ daily: DAILY });
      const strip = (card) => card.replace(/ data-emph="[a-z]*"/, '');

      expect(strip(barCard(1, 'validations'))).toBe(strip(barCard(1)));
      expect(strip(barCard(1, 'users'))).toBe(strip(barCard(1)));
    });

    it('stacks anonymous sessions on the contributors bars only, so anonymous work never reads as nobody', async () => {
      await render({ daily: [
        makeDay('2026-08-10', { labels: 5, contributors: 2, anon_sessions: 1 }),
        makeDay('2026-08-11', { labels: 9, contributors: 3 }),
        makeDay('2026-08-12', { labels: 14, validations: 14, anon_sessions: 2 }),
      ] });

      const values = [...document.querySelectorAll('#ac-chart-week-users .mini-value')].map((t) => t.textContent);
      expect(values).toEqual(['2 + 1', '3', '0 + 2']);
      ['week', 'month'].forEach((group) => {
        expect(document.querySelectorAll(`#ac-chart-${group}-users rect.mini-bar--acanon`).length).toBe(2);
        expect(document.querySelector(`#ac-chart-${group}-users .mini-legend`).textContent)
          .toBe('Registered peopleAnonymous sessions');
        expect(document.querySelector(`#ac-chart-${group}-labels .mini-legend`)).toBeNull();
      });
      expect(document.querySelectorAll('.mini-bar--acanon').length).toBe(4);
      expect([0, 1, 2].map((i) => barTarget(i, 'users').getAttribute('aria-label'))).toEqual([
        'Aug 10 · Registered people: 2, plus 1 anonymous session',
        'Aug 11 · Registered people: 3',
        'Aug 12 · Registered people: 0, plus 2 anonymous sessions',
      ]);
      expect(document.querySelector('#ac-chart-week-users svg').getAttribute('aria-label'))
        .toBe('Contributors per day (registered people plus anonymous sessions), last 7 days');
    });

    it('leans on the line the hovered chart draws, so a shared card still answers this bar', async () => {
      await render({ daily: DAILY });
      const emph = (card) => card.match(/data-emph="([a-z]*)"/)[1];

      expect(emph(barCard(1))).toBe('labels');
      expect(emph(barCard(1, 'validations'))).toBe('validations');
      expect(emph(barCard(1, 'users'))).toBe('contributors');
    });

    it('names the day\'s busiest cities and its contributors', async () => {
      await render({ daily: DAILY });
      const card = barCard(1);

      expect(card).toContain('Chicago');
      expect(card).toContain('Seattle');
      expect(card).toContain('alice');
      expect(card).toContain('sidewalk-ai');
    });

    it('splits a busiest city into labels and validations rather than one unlabeled total', async () => {
      await render({ daily: DAILY });
      const card = barCard(1);

      expect(card).toContain('Busiest cities (labels · validations)');
      expect(card).toContain('<span>Chicago</span><span class="ac-tip-num">100 · 20</span>');
      expect(card).toContain('<span>Seattle</span><span class="ac-tip-num">20 · 10</span>');
    });

    it('marks an AI account in the contributor list rather than passing it off as a person', async () => {
      await render({ daily: DAILY });

      expect(barCard(1)).toContain('ac-tip-tag');
    });

    it('counts "+N more" from the untruncated total the server sent, not from the capped list', async () => {
      // The server caps the list it ships, so a count derived from the list can never exceed (cap - shown) and would
      // silently understate a busy day. 40 contributors, 8 shipped, 5 shown → "+ 35 more", not "+ 3 more".
      const people = Array.from({ length: 8 }, (_, i) => dayContributor(`user${i}`, 10 - i, 0));
      await render({
        daily: [makeDay('2026-08-12', {
          labels: 100, contributors: 40, contributor_total: 40, contributor_list: people,
        })],
      });

      expect(barCard(0)).toContain('+ 35 more');
    });

    it('omits "+N more" when the list is complete', async () => {
      await render({
        daily: [makeDay('2026-08-12', {
          labels: 10, contributors: 2, contributor_total: 2,
          contributor_list: [dayContributor('a', 8, 0), dayContributor('b', 2, 0)],
        })],
      });

      expect(barCard(0)).not.toContain('more');
    });

    it('makes each bar focusable and named, so the card is reachable without a pointer', async () => {
      await render({ daily: DAILY });
      const bar = barTarget(1);

      expect(bar.getAttribute('tabindex')).toBe('0');
      expect(bar.getAttribute('aria-label')).toContain('Labels');
      // A native <title> would open its own tooltip on top of the card.
      expect(bar.querySelector('title')).toBeNull();
    });

    it('gives a zero-value day a hover target too, so no day is unreachable', async () => {
      // A bar of height zero draws no rect, so the interaction has to live on a full-height hit area instead.
      await render({ daily: [makeDay('2026-08-11'), makeDay('2026-08-12', { labels: 5, contributors: 1 })] });

      expect(document.querySelectorAll('#ac-chart-week-labels rect.mini-bar').length).toBe(1);
      expect(document.querySelectorAll('#ac-chart-week-labels rect.mini-bar-hit').length).toBe(2);
      expect(barTarget(0).getAttribute('tabindex')).toBe('0');
    });

    it('still reports an AI-only day, whose every bar reads zero', async () => {
      // The pipeline runs on its own schedule, so this is a real day in prod — and the card is the only place its work
      // can show up. Treating it as quiet would hide 6,420 validations behind an empty slot.
      await render({
        daily: [makeDay('2026-08-12', { ai_validations: 6420, ai_agents: 1, contributor_total: 1,
          contributor_list: [dayContributor('sidewalk-ai', 0, 6420, 'ai')] })],
      });
      const card = barCard(0);

      expect(card).not.toContain('No activity.');
      expect(card).toContain('AI validations');
      expect(card).toContain('6,420');
      expect(card).toContain('sidewalk-ai');
    });

    it('says so plainly when nothing happened that day', async () => {
      await render({ daily: [makeDay('2026-08-11'), makeDay('2026-08-12', { labels: 5, contributors: 1 })] });

      expect(barCard(0)).toContain('No activity.');
    });

    it('escapes usernames in a day card, which is markup carrying user-supplied text', async () => {
      await render({
        daily: [makeDay('2026-08-12', {
          labels: 2, contributors: 1, contributor_total: 1,
          contributor_list: [dayContributor('<img src=x onerror=alert(1)>', 2, 0)],
        })],
      });
      // Reading the attribute back already consumed one escaping level. Raw innerHTML, not the sanitizer, so this
      // proves the escaping itself rather than leaning on the safety net.
      document.body.insertAdjacentHTML('beforeend', `<div id="probe">${barCard(0)}</div>`);

      expect(document.querySelectorAll('#probe img').length).toBe(0);
    });

    describe('where each person worked, and links to their work (#5495)', () => {
      /** Renders a card's markup into a detached element, the way psTooltip does. */
      function parse(card) {
        const host = document.createElement('div');
        host.append(util.sanitizeHtml(card));
        return host;
      }

      it('names a one-city person\'s city right after their name, on the same line', async () => {
        await render({
          daily: [makeDay('2026-09-24', { labels: 57, contributors: 1, contributor_total: 1,
            contributor_list: [dayContributor('DW', 57, 0, 'registered', [dayCity('stl', 57, 0)])] })],
        });
        const row = parse(barCard(0)).querySelector('.ac-tip-where').closest('.ac-tip-row');

        expect(row.firstElementChild.textContent).toBe('DW · STL');
        expect(row.querySelector('.ac-tip-num').textContent).toBe('57 · 0');
        // The lone city would link exactly where the name does, so only the name is a link.
        expect([...row.querySelectorAll('a')].map((a) => a.textContent)).toEqual(['DW']);
      });

      it('names each of a multi-city person\'s cities, busiest first, with each share in its title', async () => {
        await render({
          daily: [makeDay('2026-09-24', { labels: 52, validations: 9, contributors: 1, contributor_total: 1,
            contributor_list: [dayContributor('alice', 52, 9, 'registered',
              [dayCity('sea', 40, 9), dayCity('chi', 12, 0)])] })],
        });
        const where = parse(barCard(0)).querySelector('.ac-tip-where');

        expect(where.textContent).toBe(' · SEA, CHI');
        expect(where.querySelector('a').getAttribute('title')).toBe('40 labels · 9 validations');
      });

      it('caps a long city list, which an AI account working everywhere would fill', async () => {
        const cities = ['a', 'b', 'c', 'd', 'e'].map((id, i) => dayCity(id, 0, 10 - i));
        await render({
          daily: [makeDay('2026-09-24', { ai_validations: 40, ai_agents: 1, contributor_total: 1,
            contributor_list: [dayContributor('bot', 0, 40, 'ai', cities)] })],
        });

        expect(parse(barCard(0)).querySelector('.ac-tip-where').textContent).toBe(' · A, B +3');
      });

      it('links a name to their admin page on the city where they did the most', async () => {
        await render({
          daily: [makeDay('2026-09-24', { labels: 52, contributors: 1, contributor_total: 1,
            contributor_list: [dayContributor('alice', 52, 0, 'registered',
              [dayCity('sea', 40, 0), dayCity('chi', 12, 0)])] })],
        });
        const links = [...parse(barCard(0)).querySelectorAll('a.ac-tip-link')].map((a) => a.getAttribute('href'));

        expect(links).toEqual([
          'https://sidewalk-sea.example.org/admin/user/alice',
          'https://sidewalk-sea.example.org/admin/user/alice',
          'https://sidewalk-chi.example.org/admin/user/alice',
        ]);
      });

      it('links a busiest city to that city\'s admin dashboard', async () => {
        await render({
          daily: [makeDay('2026-09-24', { labels: 5, contributors: 1,
            top_cities: [{ city_id: 'stl', city_name: 'St. Louis', url: 'https://stl.example.org/', labels: 5,
              validations: 0, contributors: 1 }] })],
        });
        const link = parse(barCard(0)).querySelector('a.ac-tip-link');

        expect(link.textContent).toBe('St. Louis');
        expect(link.getAttribute('href')).toBe('https://stl.example.org/admin');
      });

      it('encodes a username into the path, so a slash or space still reaches its page', async () => {
        await render({
          daily: [makeDay('2026-09-24', { labels: 1, contributors: 1, contributor_total: 1,
            contributor_list: [dayContributor('a b/c', 1, 0, 'registered', [dayCity('sea', 1, 0)])] })],
        });

        expect(parse(barCard(0)).querySelector('a.ac-tip-link').getAttribute('href'))
          .toBe('https://sidewalk-sea.example.org/admin/user/a%20b%2Fc');
      });

      it('opens links in a new tab, so following one keeps the page and its pinned card', async () => {
        await render({ daily: [makeDay('2026-09-24', { labels: 1, contributors: 1, contributor_total: 1,
          contributor_list: [dayContributor('a', 1, 0, 'registered', [dayCity('sea', 1, 0)])] })] });
        const link = parse(barCard(0)).querySelector('a.ac-tip-link');

        expect(link.getAttribute('target')).toBe('_blank');
        expect(link.getAttribute('rel')).toBe('noopener');
      });

      it('leaves a name as plain text when its city has no URL', async () => {
        await render({ daily: [makeDay('2026-09-24', { labels: 1, contributors: 1, contributor_total: 1,
          contributor_list: [dayContributor('a', 1, 0, 'registered', [dayCity('sea', 1, 0, null)])] })] });
        const card = parse(barCard(0));

        expect(card.querySelector('a')).toBeNull();
        expect(card.querySelector('.ac-tip-hint')).toBeNull();
      });

      it('leaves a name as plain text when its city\'s URL is malformed, rather than breaking the card', async () => {
        await render({ daily: [makeDay('2026-09-24', { labels: 1, contributors: 1, contributor_total: 1,
          contributor_list: [dayContributor('a', 1, 0, 'registered', [dayCity('sea', 1, 0, 'not a url')])] })] });
        const card = parse(barCard(0));

        expect(card.querySelector('a')).toBeNull();
        const row = card.querySelector('.ac-tip-where').closest('.ac-tip-row');
        expect(row.firstElementChild.textContent).toBe('a · SEA');
      });

      it('says how to reach the links on a card that has them', async () => {
        await render({ daily: [makeDay('2026-09-24', { labels: 1, contributors: 1, contributor_total: 1,
          contributor_list: [dayContributor('a', 1, 0, 'registered', [dayCity('sea', 1, 0)])] })] });

        expect(parse(barCard(0)).querySelector('.ac-tip-hint').textContent).toContain('pin');
      });

      it('makes each bar a pinnable button that announces its dialog', async () => {
        await render({ daily: DAILY });
        const bar = barTarget(1);

        expect(bar.hasAttribute('data-ps-tooltip-pinnable')).toBe(true);
        expect(bar.getAttribute('role')).toBe('button');
        expect(bar.getAttribute('aria-haspopup')).toBe('dialog');
        expect(bar.getAttribute('aria-expanded')).toBe('false');
      });

      it('escapes a city name, which is config rather than user text but still goes into markup', async () => {
        await render({ daily: [makeDay('2026-09-24', { labels: 1, contributors: 1, contributor_total: 1,
          contributor_list: [dayContributor('a', 1, 0, 'registered',
            [{ ...dayCity('sea', 1, 0), city_name: '<img src=x onerror=alert(1)>' }])] })] });
        document.body.insertAdjacentHTML('beforeend', `<div id="probe">${barCard(0)}</div>`);

        expect(document.querySelectorAll('#probe img').length).toBe(0);
      });
    });

    it('groups a chart whose bars are individually focusable, so their names survive in the a11y tree', async () => {
      // role="img" on the <svg> would make its subtree presentational and prune the per-bar roles and labels.
      await render({ daily: DAILY });

      expect(document.querySelector('#ac-chart-week-labels svg').getAttribute('role')).toBe('group');
    });
  });

  describe('most active cities', () => {
    const CITIES = [makeCity('chicago', {
      labels_7d: 120,
      labels_prior_7d: 80,
      validations_7d: 30,
      validations_prior_7d: 10,
      ai_validations_7d: 6420,
      contributors_7d: 3,
      contributors_prior_7d: 2,
      anon_sessions_7d: 4,
      ai_agents_7d: 1,
      contributor_total: 4,
      contributors: [
        contributor('carol', 5, 25),
        contributor('alice', 100, 2),
        contributor('bob', 15, 3),
        contributor('sidewalk-ai', 0, 6420, 'ai'),
      ],
    })];

    it('shows the human count with the AI output beside it', async () => {
      await render({ cities: CITIES });
      const validations = document.querySelectorAll('#ac-top-tbody tr')[0].cells[3];

      expect(validations.textContent).toContain('30');
      expect(validations.querySelector('.ac-cell-ai').textContent).toBe('+6,420 AI');
    });

    it('ranks the busiest cities on what people did there', async () => {
      // A city where only the AI pipeline ran is not the week's busiest community.
      const cities = [
        makeCity('ai-only', { validations_7d: 0, ai_validations_7d: 90000, ai_agents_7d: 1 }),
        makeCity('people', { labels_7d: 3, contributors_7d: 2 }),
      ];
      await render({ cities });

      expect([...document.querySelectorAll('#ac-top-tbody tr')].map((tr) => tr.cells[0].textContent.trim()))
        .toEqual(['people']);
    });

    it('puts both windows\' raw counts in the card behind the delta chip', async () => {
      await render({ cities: CITIES });
      const card = cellCard(2);

      expect(card).toContain('Last 7 days');
      expect(card).toContain('120');
      expect(card).toContain('7 days before');
      expect(card).toContain('80');
    });

    it('ranks the Labels card by labels and the Validations card by validations', async () => {
      await render({ cities: CITIES });

      // alice labels most; carol validates most among people — one "busiest overall" list would bury one of them.
      expect(cellCard(2).indexOf('alice')).toBeLessThan(cellCard(2).indexOf('carol'));
      expect(cellCard(3).indexOf('carol')).toBeLessThan(cellCard(3).indexOf('bob'));
    });

    it('lists AI after the people, since the count above it excludes AI', async () => {
      // Ranked together, the pipeline sorts first and reads as the top contributor to a number it is not part of: the
      // card's headline says 30 validations while the AI line says 6,420.
      await render({ cities: CITIES });

      expect(cellCard(3).indexOf('carol')).toBeLessThan(cellCard(3).indexOf('sidewalk-ai'));
    });

    it('keeps "+N more" about the people it ranks, discounting the AI lines it also shows', async () => {
      const people = Array.from({ length: 10 }, (_, i) => contributor(`user${i}`, 20 - i, 0));
      const cities = [makeCity('busy', {
        labels_7d: 500,
        contributors_7d: 30,
        ai_agents_7d: 1,
        contributor_total: 31,
        contributors: [...people, contributor('sidewalk-ai', 999, 0, 'ai')],
      })];
      await render({ cities });

      // 31 nameable contributors, one of which is the AI listed separately → 30 people, 5 shown.
      expect(cellCard(2)).toContain('+ 25 more');
    });

    it('reports a city\'s anonymous sessions in its contributors card', async () => {
      await render({ cities: CITIES });

      expect(cellCard(4)).toContain('Anonymous sessions');
      expect(cellCard(4)).toContain('<span>Anonymous sessions</span><span class="ac-tip-num">4</span>');
    });

    it('leaves out anyone with no activity in the window the column is about', async () => {
      const cities = [makeCity('quiet', {
        labels_7d: 4,
        contributors_7d: 2,
        contributor_total: 2,
        contributors: [contributor('labeler', 4, 0), contributor('validator-only', 0, 0)],
      })];
      await render({ cities });

      expect(cellCard(2)).toContain('labeler');
      expect(cellCard(2)).not.toContain('validator-only');
    });

    it('escapes usernames, which are user-supplied text going into card markup', async () => {
      const cities = [makeCity('city', {
        labels_7d: 2,
        contributors_7d: 1,
        contributor_total: 1,
        contributors: [contributor('<img src=x onerror=alert(1)>', 2, 0)],
      })];
      await render({ cities });
      document.body.insertAdjacentHTML('beforeend', `<div id="probe">${cellCard(2)}</div>`);

      expect(document.querySelectorAll('#probe img').length).toBe(0);
    });

    it('links each name to their admin page on this city, and pins to reach it (#5495)', async () => {
      const cities = [makeCity('chicago', {
        labels_7d: 2, contributors_7d: 1, contributor_total: 1, contributors: [contributor('alice', 2, 0)],
      })];
      cities[0].city.url = 'https://sidewalk-chicago.example.org';
      await render({ cities });
      const host = document.createElement('div');
      host.innerHTML = cellCard(2);

      expect(host.querySelector('a.ac-tip-link').getAttribute('href'))
        .toBe('https://sidewalk-chicago.example.org/admin/user/alice');
      // The city is the card's title, so a per-person "where" line would only repeat it.
      expect(host.querySelector('.ac-tip-where')).toBeNull();
      const trigger = cellTrigger(2);
      expect(trigger.hasAttribute('data-ps-tooltip-pinnable')).toBe(true);
      // A <td> can't say it opens anything; the button inside it can.
      expect(trigger.getAttribute('role')).toBe('button');
      expect(trigger.getAttribute('aria-haspopup')).toBe('dialog');
      expect(trigger.getAttribute('aria-label')).toBe('chicago · Labels, last 7 days: 2');
    });

    it('makes the cells focusable so their cards are reachable by keyboard', async () => {
      await render({ cities: CITIES });
      const cells = [...document.querySelectorAll('#ac-top-tbody tr')[0].cells];

      expect(cells.filter((td) => td.querySelector('[tabindex="0"][data-ps-tooltip-html]')).length).toBe(4);
    });
  });

  describe('rolling 7- and 30-day charts with the trailing-year average (#5653)', () => {
    const GROUPS = ['week', 'month'];
    const CHARTS = ['labels', 'validations', 'users'];

    /** Ten consecutive days, each with distinct volumes so a bar can be traced back to its day. */
    const TEN_DAYS = Array.from({ length: 10 }, (_, i) => makeDay(`2026-09-${String(i + 1).padStart(2, '0')}`, {
      labels: (i + 1) * 10, validations: i + 1, contributors: 1, contributor_total: 1,
      contributor_list: [dayContributor(`person${i}`, (i + 1) * 10, i + 1)],
    }));

    const BASELINE = {
      days: 365, window_start: '2025-09-05', window_end: '2026-09-04',
      labels_per_day: 1239.6, validations_per_day: 512.2, contributors_per_day: 2.43,
    };

    /** The bar hover targets of one chart, in day order. */
    function bars(group, chart) {
      return [...document.querySelectorAll(`#ac-chart-${group}-${chart} rect.mini-bar-hit`)];
    }

    it('draws the week from the last seven days of the month', async () => {
      await render({ daily: TEN_DAYS });

      expect(bars('week', 'labels').length).toBe(7);
      expect(bars('month', 'labels').length).toBe(10);
      // Cards are keyed by day, so the week's bar i and the month's bar i + 3 explain the same day identically.
      bars('week', 'labels').forEach((bar, i) => {
        const monthBar = bars('month', 'labels')[i + 3];
        expect(bar.getAttribute('data-ps-tooltip-html')).toBe(monthBar.getAttribute('data-ps-tooltip-html'));
      });
    });

    it('labels each week bar with its value but leaves thirty to the cards', async () => {
      await render({ daily: TEN_DAYS });

      expect(document.querySelectorAll('#ac-chart-week-labels .mini-value').length).toBe(7);
      expect(document.querySelectorAll('#ac-chart-month-labels .mini-value').length).toBe(0);
    });

    it('emphasizes today, the last bar, in both groups', async () => {
      await render({ daily: TEN_DAYS });

      GROUPS.forEach((group) => {
        const drawn = [...document.querySelectorAll(`#ac-chart-${group}-labels rect.mini-bar`)];
        expect(drawn[drawn.length - 1].classList.contains('mini-bar--emphasis')).toBe(true);
        expect(drawn.filter((r) => r.classList.contains('mini-bar--emphasis')).length).toBe(1);
      });
    });

    it('draws the average as a labeled reference line on all six charts', async () => {
      await render({ daily: TEN_DAYS, baseline: BASELINE });

      GROUPS.forEach((group) => CHARTS.forEach((chart) => {
        expect(document.querySelectorAll(`#ac-chart-${group}-${chart} line.mini-ref--baseline`).length).toBe(1);
      }));
      expect(document.querySelector('#ac-chart-week-labels .mini-ref-label--baseline').textContent)
        .toBe('365-day avg: 1,240/day');
      // One decimal below 10, where rounding would hide most of the signal.
      expect(document.querySelector('#ac-chart-month-users .mini-ref-label--baseline').textContent)
        .toBe('365-day registered avg: 2.4/day');
    });

    it('puts the average in each chart\'s text alternative', async () => {
      await render({ daily: TEN_DAYS, baseline: BASELINE });

      expect(document.querySelector('#ac-chart-month-validations svg').getAttribute('aria-label'))
        .toBe('Validations per day, last 10 days; 365-day avg: 512/day');
      expect(document.querySelector('#ac-chart-week-labels svg').getAttribute('aria-label'))
        .toBe('Labels per day, last 7 days; 365-day avg: 1,240/day');
    });

    it('hides the on-chart label from screen readers, since the text alternative already says it', async () => {
      await render({ daily: TEN_DAYS, baseline: BASELINE });

      const labels = [...document.querySelectorAll('.mini-ref-label--baseline')];
      expect(labels.length).toBe(6);
      labels.forEach((label) => expect(label.getAttribute('aria-hidden')).toBe('true'));
    });

    it('names the window the server averaged over, not an assumed "ending yesterday"', async () => {
      await render({ daily: TEN_DAYS, baseline: BASELINE });

      expect(document.getElementById('ac-baseline-note').hidden).toBe(false);
      const note = document.getElementById('ac-baseline-note').textContent;
      expect(note).toContain('365 days');
      expect(note).toContain('2025');
      expect(note).toContain('2026');
      expect(note).toContain('for contributors it covers registered people only');
    });

    it('labels today on the month axis even when thirty days skip most labels', async () => {
      const month = Array.from({ length: 30 }, (_, i) => makeDay(`2026-09-${String(i + 1).padStart(2, '0')}`, {
        labels: i + 1, validations: 0, contributors: 0, contributor_total: 0, contributor_list: [],
      }));
      await render({ daily: month });

      expect(document.querySelector('#ac-chart-month-labels .mini-axis--emphasis')).not.toBeNull();
    });

    it('draws no reference line when the payload has no baseline', async () => {
      await render({ daily: TEN_DAYS });

      expect(document.getElementById('ac-baseline-note').hidden).toBe(true);
      expect(document.querySelectorAll('.mini-ref').length).toBe(0);
      expect(document.querySelector('#ac-chart-week-labels svg').getAttribute('aria-label'))
        .toBe('Labels per day, last 7 days');
    });
  });

  describe('sparse days and windows', () => {
    /** Renders a card's markup into a detached element, the way psTooltip does. */
    function parse(card) {
      const host = document.createElement('div');
      host.append(util.sanitizeHtml(card));
      return host;
    }

    /** @returns {Array<string>} Each line of a card as "label|value". */
    function tipRows(card) {
      return [...card.querySelectorAll('.ac-tip-row')]
        .map((row) => `${row.firstElementChild.textContent}|${row.querySelector('.ac-tip-num').textContent}`);
    }

    it('words one anonymous session and several AI accounts today', async () => {
      await render({ daily: [makeDay('2026-09-24', { labels: 1, contributors: 1, anon_sessions: 1, ai_agents: 2 })] });
      const anon = document.getElementById('now-contributors-today-anon');
      expect(anon.textContent).toBe('+ 1 anonymous session');
      expect(anon.getAttribute('data-ps-tooltip')).toContain('1 anonymous session also contributed today');
      const agents = document.getElementById('now-contributors-today-ai');
      expect(agents.textContent).toBe('+ 2 AI accounts');
      expect(agents.getAttribute('data-ps-tooltip'))
        .toBe('Contributors are people. 2 AI accounts were also active today.');
    });

    it('fills the tiles on a page without their AI, anonymous and change lines', async () => {
      await renderAcrossCities({
        markup: '<span id="now-labels-7d"></span><span id="now-labels-today"></span>',
        scorecards: {
          over_time_daily: [makeDay('2026-09-24', { labels: 2, ai_labels: 1, anon_sessions: 1, ai_agents: 1 })],
          window_summary: { labels_7d: 5, labels_prior_7d: 1, ai_labels_7d: 1, anon_sessions_7d: 1, ai_agents_7d: 1 },
        },
      });
      expect(document.getElementById('now-labels-7d').textContent).toBe('5');
      expect(document.getElementById('now-labels-today').textContent).toBe('2');
    });

    it('reads a day whose people and cities come with names, counts and totals missing', async () => {
      await render({ daily: [
        makeDay('2026-09-24', {
          labels: 3, contributors: 2, ai_labels: 2, contributor_total: undefined,
          top_cities: [{ city_id: 'tau' }],
          contributor_list: [
            { kind: 'registered', cities: [{ city_id: 'x', url: 'https://x.example.org' }, { city_id: 'y' }] },
            { username: 'solo', kind: 'registered' },
          ],
        }),
        makeDay('2026-09-25', { labels: 1, top_cities: undefined, contributor_list: undefined }),
      ] });
      const card = parse(barCard(0));
      expect(tipRows(card)).toEqual(expect.arrayContaining([
        'AI labels|2', 'tau|0 · 0', 'unknown user · x, y|0 · 0', 'solo|0 · 0',
      ]));
      // Nobody here has a name and a city URL together, so there is nothing to link to.
      expect(card.querySelector('a')).toBeNull();
      expect(card.textContent).not.toContain('more');
      const nextDay = parse(barCard(1)).textContent;
      expect(nextDay).not.toContain('Busiest cities');
      expect(nextDay).not.toContain('Who was active');
    });

    it('counts a city card’s people from its list when the window leaves out the total', async () => {
      await render({ cities: [makeCity('alpha', {
        labels_7d: 5, contributor_total: undefined, contributors: [contributor('ann', 5, 0)],
      })] });
      expect(cellCard(2)).toContain('ann');
      expect(cellCard(2)).not.toContain('more');
    });

    it('shows a date it can’t read as sent, rather than Invalid Date', async () => {
      await render({
        daily: [makeDay('someday', { labels: 1 })],
        baseline: { days: 365, window_start: 'soon', window_end: '2026-09-04', labels_per_day: 1 },
      });
      expect(parse(barCard(0)).querySelector('.ac-tip-title').textContent).toBe('someday');
      expect(document.getElementById('ac-baseline-note').textContent).toContain('from soon to');
      expect(document.getElementById('ac-chart-week-labels').textContent).toContain('someday');
    });
  });
});
