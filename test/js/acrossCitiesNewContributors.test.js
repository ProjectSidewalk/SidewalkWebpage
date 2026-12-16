/**
 * Tests for the "New contributors" tables on /admin/across-cities (#6194): the per-city admin links, escaping, the
 * Signed up fallback, sorting and `aria-sort`, and the still-gathering, empty and truncated states. The markup copies
 * the view's table ids and `data-sort` keys exactly, so a renamed key in one place fails here.
 *
 * Also pins the shared sort wiring the tables changed: the Scorecard's Coverage header carries the same `ac-th-text`
 * alignment class as the name columns, yet must still sort biggest first on its first click.
 */

import { useUtil } from './loader.js';
import { metricDistanceUtil } from './fakes.js';
import { makeCity, renderAcrossCities } from './support/acrossCitiesHarness.js';

useUtil(metricDistanceUtil);

/** One window's table, as acrossCities.scala.html renders it. */
function tableMarkup(windowKey) {
  return `
    <table id="ac-new-${windowKey}-table">
      <thead>
        <tr>
          <th scope="col" data-sort="username" data-sort-default="asc" class="ac-th-text">Contributor</th>
          <th scope="col" data-sort="role" data-sort-default="asc" class="ac-th-text">Role</th>
          <th scope="col" class="ac-th-text">Cities</th>
          <th scope="col" data-sort="signed_up_at">Signed up</th>
          <th scope="col" data-sort="first_contribution_at" class="ac-th-wrap">First contribution</th>
          <th scope="col" data-sort="labels">Labels</th>
          <th scope="col" data-sort="validations">Validations</th>
        </tr>
      </thead>
      <tbody id="ac-new-${windowKey}-tbody"></tbody>
    </table>
    <span id="ac-new-${windowKey}-status"></span>`;
}

const MARKUP = `
  ${tableMarkup('7d')}
  ${tableMarkup('30d')}
  <table id="ac-table">
    <thead>
      <tr>
        <th data-sort="city_name" class="ac-th-text">City</th>
        <th data-sort="lifecycle" class="ac-th-text">Status</th>
        <th data-sort="coverage" class="ac-th-text">Coverage</th>
        <th data-sort="total_labels">Labels</th>
      </tr>
    </thead>
    <tbody id="ac-tbody"></tbody>
  </table>
  <div id="ac-status"></div>`;

/** A contributor as the endpoint sends one. */
function person(username, overrides = {}) {
  return {
    user_id: `id-${username}`, username, role: 'Registered', signed_up_at: null,
    first_visit_at: '2026-12-01T10:00:00Z', first_contribution_at: '2026-12-10T10:00:00Z', labels: 1, validations: 0,
    cities: [{ city_id: 'seattle-wa', city_name: 'Seattle', url: 'https://sidewalk-sea.cs.washington.edu',
      labels: 1, validations: 0, first_contribution_at: '2026-12-10T10:00:00Z' }],
    ...overrides,
  };
}

const ANN = person('ann <b>', {
  role: 'Owner', labels: 40, validations: 12, first_contribution_at: '2026-12-09T10:00:00Z',
  signed_up_at: '2026-12-12T10:00:00Z',
  cities: [
    { city_id: 'chicago-il', city_name: 'Chicago', url: 'https://sidewalk-chicago.cs.washington.edu', labels: 30,
      validations: 10, first_contribution_at: '2026-12-09T10:00:00Z' },
    { city_id: 'gone', city_name: 'gone', url: null, labels: 10, validations: 2,
      first_contribution_at: '2026-12-11T10:00:00Z' },
  ],
});
const BOB = person('bob', { labels: 3, validations: 4, first_contribution_at: '2026-12-14T10:00:00Z' });
const CAT = person('Cat', { role: 'Turker', labels: 2, validations: 0, first_contribution_at: '2026-12-15T10:00:00Z' });

function block(past7, past30, total30 = past30.length) {
  return {
    // 5.5 minutes, not 5, so the floored "5m ago" isn't sitting on a minute boundary.
    as_of: new Date(Date.now() - 5.5 * 60 * 1000).toISOString(),
    past_7_days: { total: past7.length, contributors: past7 },
    past_30_days: { total: total30, contributors: past30 },
  };
}

async function render(newContributors, cities = []) {
  await renderAcrossCities({ markup: MARKUP, scorecards: { cities, new_contributors: newContributors } });
}

/** Usernames in one table, in display order. */
function order(windowKey) {
  return [...document.querySelectorAll(`#ac-new-${windowKey}-tbody tr`)].map((tr) => tr.cells[0].textContent);
}

function header(windowKey, key) {
  return document.querySelector(`#ac-new-${windowKey}-table thead th[data-sort="${key}"]`);
}

const status = (windowKey) => document.getElementById(`ac-new-${windowKey}-status`).textContent;

describe('Across Cities — new contributors', () => {
  it("links each city to that person's admin page there, and leaves a city without a URL as text", async () => {
    await render(block([ANN], [ANN]));
    const cell = document.querySelector('#ac-new-30d-tbody tr').cells[2];
    const links = [...cell.querySelectorAll('a')];
    expect(links.map((a) => a.textContent)).toEqual(['Chicago']);
    expect(links[0].getAttribute('href'))
      .toBe('https://sidewalk-chicago.cs.washington.edu/admin/user/ann%20%3Cb%3E');
    expect(links[0].getAttribute('target')).toBe('_blank');
    expect(links[0].getAttribute('rel')).toBe('noopener');
    // The accessible name starts with what is visible, so a voice user can say "click Chicago".
    expect(links[0].getAttribute('aria-label')).toMatch(/^Chicago: /);
    expect(cell.textContent).toBe('Chicago, gone');
  });

  it('escapes names rather than rendering them as markup', async () => {
    await render(block([ANN], [ANN]));
    const row = document.querySelector('#ac-new-7d-tbody tr');
    expect(row.cells[0].textContent).toBe('ann <b>');
    expect(row.cells[0].querySelector('b')).toBeNull();
    expect(row.cells[1].textContent).toBe('Owner');
  });

  it('escapes the role too', async () => {
    const odd = person('dan', { role: '<i>Owner</i>' });
    await render(block([odd], [odd]));
    const cell = document.querySelector('#ac-new-7d-tbody tr').cells[1];
    expect(cell.textContent).toBe('<i>Owner</i>');
    expect(cell.querySelector('i')).toBeNull();
  });

  it('shows the sign-up time when known, and otherwise the first visit, labeled as such', async () => {
    await render(block([ANN, BOB], [ANN, BOB]));
    const [annRow, bobRow] = document.querySelectorAll('#ac-new-7d-tbody tr');
    const annTime = annRow.cells[3].querySelector('time');
    expect(annTime.getAttribute('datetime')).toBe('2026-12-12T10:00:00Z');
    expect(annTime.hasAttribute('data-ps-tooltip')).toBe(true);
    // The tooltip opens on focus too, so the exact time is reachable from the keyboard.
    expect(annTime.getAttribute('tabindex')).toBe('0');
    expect(annRow.cells[3].textContent).not.toContain('first visit');
    expect(bobRow.cells[3].querySelector('time').getAttribute('datetime')).toBe('2026-12-01T10:00:00Z');
    expect(bobRow.cells[3].textContent).toContain('(first visit)');
    expect(bobRow.cells[4].querySelector('time').getAttribute('datetime')).toBe('2026-12-14T10:00:00Z');
    expect(annRow.cells[5].textContent).toBe('40');
    expect(annRow.cells[6].textContent).toBe('12');
  });

  it("keeps the server's busiest-first order until a header is clicked, marking no column as sorted", async () => {
    await render(block([], [ANN, BOB, CAT]));
    expect(order('30d')).toEqual(['ann <b>', 'bob', 'Cat']);
    expect(document.querySelectorAll('#ac-new-30d-table th[aria-sort]')).toHaveLength(0);
  });

  it('sorts names A→Z on the first click, ignoring case, and flips on the second', async () => {
    await render(block([], [BOB, CAT, ANN]));
    header('30d', 'username').click();
    expect(order('30d')).toEqual(['ann <b>', 'bob', 'Cat']);
    expect(header('30d', 'username').getAttribute('aria-sort')).toBe('ascending');
    header('30d', 'username').click();
    expect(order('30d')).toEqual(['Cat', 'bob', 'ann <b>']);
    expect(header('30d', 'username').getAttribute('aria-sort')).toBe('descending');
  });

  it('sorts counts and dates biggest or newest first on the first click', async () => {
    await render(block([], [ANN, BOB, CAT]));
    header('30d', 'validations').click();
    expect(order('30d')).toEqual(['ann <b>', 'bob', 'Cat']);
    header('30d', 'first_contribution_at').click();
    expect(order('30d')).toEqual(['Cat', 'bob', 'ann <b>']);
    expect(header('30d', 'first_contribution_at').getAttribute('aria-sort')).toBe('descending');
    expect(header('30d', 'validations').hasAttribute('aria-sort')).toBe(false);
    // Signed up sorts on what the cell shows: Ann's sign-up, else the first visit.
    header('30d', 'signed_up_at').click();
    expect(order('30d')[0]).toBe('ann <b>');
  });

  it('sorts Signed up by the first visit where no sign-up is recorded, as the cell shows', async () => {
    const early = person('early', { first_visit_at: '2026-11-01T10:00:00Z' });
    const late = person('late', { first_visit_at: '2026-12-05T10:00:00Z' });
    await render(block([], [early, late]));
    header('30d', 'signed_up_at').click();
    expect(order('30d')).toEqual(['late', 'early']);
  });

  it('sorts each table on its own', async () => {
    await render(block([BOB, CAT], [BOB, CAT]));
    header('7d', 'username').click();
    header('7d', 'username').click();
    expect(order('7d')).toEqual(['Cat', 'bob']);
    expect(order('30d')).toEqual(['bob', 'Cat']);
  });

  it('says the tables aren\'t available yet when the block is null (cold or failed)', async () => {
    await render(null);
    for (const windowKey of ['7d', '30d']) {
      const rows = document.querySelectorAll(`#ac-new-${windowKey}-tbody tr`);
      expect(rows).toHaveLength(1);
      expect(rows[0].textContent).toContain('aren\'t available yet');
    }
  });

  it('shows an empty row for a window with nobody new', async () => {
    await render(block([], [BOB]));
    expect(document.querySelector('#ac-new-7d-tbody .dq-empty').textContent)
      .toBe('No new contributors in the past 7 days.');
    expect(order('30d')).toEqual(['bob']);
    expect(status('30d')).toBe('1 new contributor in the past 30 days. Counted 5m ago.');
    // An empty list can be just as stale as a full one, so it says when it was counted too.
    expect(status('7d')).toBe('Counted 5m ago.');
  });

  it('leaves the age off when the payload carries no as_of', async () => {
    const noAsOf = block([], [BOB]);
    delete noAsOf.as_of;
    await render(noAsOf);
    expect(status('30d')).toBe('1 new contributor in the past 30 days.');
    expect(status('7d')).toBe('');
  });

  it('says how many people the capped list was drawn from', async () => {
    await render(block([BOB], [ANN, BOB], 31));
    expect(status('30d')).toBe('Top 2 of 31 new contributors in the past 30 days. Counted 5m ago.');
    expect(status('7d')).toBe('1 new contributor in the past 7 days. Counted 5m ago.');
  });
});

describe('Across Cities — shared sort wiring', () => {
  it('still sorts the Scorecard by Coverage biggest first on its first click', async () => {
    await render(null, [
      makeCity('low', { coverage: 0.1 }), makeCity('high', { coverage: 0.9 }), makeCity('mid', { coverage: 0.5 }),
    ]);
    const cityOrder = () => [...document.querySelectorAll('#ac-tbody tr')]
      .map((tr) => tr.cells[0].querySelector('a').textContent);
    // Move off Coverage (the default), then back to it, so this is a first click on that column.
    document.querySelector('#ac-table th[data-sort="total_labels"]').click();
    document.querySelector('#ac-table th[data-sort="coverage"]').click();
    expect(cityOrder()).toEqual(['high', 'mid', 'low']);
    expect(document.querySelector('#ac-table th[data-sort="coverage"]').getAttribute('aria-sort')).toBe('descending');
  });
});
