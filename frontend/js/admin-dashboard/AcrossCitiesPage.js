/**
 * Renders the admin "Across Cities" page (#4329): a cross-deployment overview of every Project Sidewalk city across
 * four lenses — coverage (how much is left), activity (what's happening and when), data patterns (the label-type mix,
 * city vs city), and data quality (how trustworthy the data is). Adds a "Today & this week" band (#4758) of
 * current-activity tiles (with week-over-week deltas) and rolling 7- and 30-day bar charts read against a trailing-year
 * average line (#5653), a "needs attention" panel from server-computed anomaly flags, and an over-time section
 * (#4686): weekly line charts (labels / validations / active users, summed across cities) and cumulative all-time
 * totals. A Traffic section (Planning#8) joins per-city web
 * analytics from /adminapi/cityTraffic — sessions/visitors with week-over-week deltas, device mix, and
 * baseline-relative anomaly flags — degrading to "unavailable" when GA isn't configured or reachable.
 *
 * Plain HTML/CSS plus the shared MiniLineChart for the over-time charts and small inline-SVG sparklines for the
 * per-city activity trend. Owner-only; driven entirely from /adminapi/cityScorecards.
 */

import { FetchWithRetry } from '../common/FetchWithRetry.js';
import mapboxgl from '../common/mapboxgl.js';
import { peopleCount } from '../common/statCaption.js';
import { util } from '../common/utilities.js';
import { AdminShell } from './AdminShell.js';
import { funnelVisitorsRowHtml, funnelVisitorsText, settledFunnels } from './funnelVisitors.js';
import { MiniLineChart } from './MiniLineChart.js';
import '../common/utilitiesSidewalk.js';

export class AcrossCitiesPage {
  /** Human-friendly label + severity for each anomaly flag key the endpoints can emit (scorecard or traffic). */
  static #ANOMALY = {
    high_disagreement: { label: 'High disagreement', sev: 'warn' },
    reaudit_backlog: { label: 'Re-audit backlog', sev: 'info' },
    traffic_spike: { label: 'Traffic spike', sev: 'info' },
    traffic_drop: { label: 'Traffic drop', sev: 'warn' },
  };

  /**
   * Lifecycle/health states (#4329): label, badge tone, and whether the state warrants attention. `tone` maps to a
   * `.ac-badge--<tone>` CSS class. Ordered active → wrapped_up → stalled → low_traction for the Status sort.
   */
  static #LIFECYCLE = {
    active:       { label: 'Active',       tone: 'ok',    rank: 0, attention: false },
    wrapped_up:   { label: 'Wrapped up',   tone: 'good',  rank: 1, attention: false },
    stalled:      { label: 'Stalled',      tone: 'warn',  rank: 2, attention: true },
    low_traction: { label: 'Low traction', tone: 'bad',   rank: 3, attention: true },
  };

  /** How many cities the "Most active cities" table shows; the full list lives in the Activity section below it. */
  static #TOP_CITIES_LIMIT = 5;

  /** Short display names for the data-patterns bars. The order comes from util.misc, which is backend-sourced. */
  static #LABEL_TYPE_NAMES = {
    CurbRamp: 'Curb ramp', NoCurbRamp: 'Missing curb ramp', Obstacle: 'Obstacle',
    SurfaceProblem: 'Surface problem', NoSidewalk: 'No sidewalk', Crosswalk: 'Crosswalk',
    Signal: 'Signal', Occlusion: 'Occlusion', Other: 'Other',
  };

  /** Lifecycle → map circle color (matches the badge tones). */
  static #LIFECYCLE_COLOR = {
    active: '#4a90d9', wrapped_up: '#1f7a4d', stalled: '#e0a800', low_traction: '#c0392b',
  };

  /**
   * Display names for the funnel steps, keyed by the backend step keys (each funnel's `steps` array is the source of
   * truth for the set and order; this map only supplies presentational labels). `full` is for the bar rows; `short`
   * for the comparison-table column headers. Covers both the mapping and contribution funnels.
   */
  static #FUNNEL_STEP_LABELS = {
    visited:                { full: 'New account, visited this city',   short: 'New' },
    tutorial_started:       { full: 'Started tutorial',                short: 'Tutorial start' },
    tutorial_finished:      { full: 'Finished or skipped tutorial, in any city', short: 'Tutorial done' },
    took_step:              { full: 'Took a step',                     short: 'Took a step' },
    labeled:                { full: 'Placed a label',                  short: 'Labeled' },
    mission_completed:      { full: 'Completed a mapping mission',     short: 'Mission done' },
    contributed:            { full: 'Labeled or validated',           short: 'Contributed' },
    contribution_completed: { full: 'Completed a labeling/validation mission', short: 'Mission done' },
  };

  /** Title + one-line description for each funnel, shown above its table/bars. Keyed by funnel type. */
  static #FUNNEL_META = {
    mapping:      { title: 'Mapping funnel',
      desc: 'Explore onboarding: tutorial, walking, labeling, then a finished mission.' },
    contribution: { title: 'Contribution funnel',
      desc: 'Any labeling or validation, then a finished mission.' },
  };

  /** Funnel display order on the page. The endpoint may include any subset of these. */
  static #FUNNEL_ORDER = ['mapping', 'contribution'];

  /** Which segment keys (matching the endpoint's per-city objects) each breakdown dimension shows, with labels. */
  static #FUNNEL_DIMS = {
    all:    [{ key: 'all',        label: 'All users' }],
    role:   [{ key: 'registered', label: 'Registered' }, { key: 'anonymous', label: 'Anonymous' }],
    device: [{ key: 'desktop',    label: 'Desktop' }, { key: 'mobile', label: 'Mobile' },
      { key: 'device_unknown', label: 'Unknown' }],
  };

  /** Bar colors per segment, by position within the active dimension. */
  static #FUNNEL_SEG_COLORS = ['#4a90d9', '#e0a800', '#b3b3b3'];

  #scorecardsUrl;
  #citiesUrl;
  #mapboxToken;
  #map = null;           // Mapbox map instance for the deployment-cities map.
  #cities = [];          // The latest scorecard rows, as returned by the endpoint.
  #summary = {};         // The summary block (thresholds + cross-city median + hero totals).
  #allTimeTrend = [];    // Cross-city weekly series for the full project history (the "All time" toggle).
  #dailyTrend = [];      // Cross-city daily series for the trailing 30 days (the per-day bar charts, #4686, #5653).
  #dailyBaseline = null; // Trailing-year per-day averages drawn on those charts, or null when absent (#5653).
  #dayTipCards = new Map(); // day → its built hover card, shared by all three per-day charts (#4931).
  #tipLinkCount = 0;     // Links written into the card being built; decides whether it gets the pin hint (#5495).
  #windowSummary = null; // Rolling 7d-vs-prior-7d totals for the "Today & this week" tiles (#4758).
  #windowByCity = {};    // The same rolling windows per city id, for the "Most active cities" table (#4758).
  #trendSeries = {};     // { recent: [...], all: [...] } weekly aggregates for the over-time charts.
  #newContributors = null; // The "New contributors" block (#6194), or null while the server is still gathering it.
  #trendRange = 'recent';// Which over-time range is shown: 'recent' (12 wks) | 'all'.

  /** Sort state per sortable table, keyed by table element id; each entry is `{ key, dir }` with dir 'asc' | 'desc'. */
  #sortState = {
    'ac-table': { key: 'coverage', dir: 'desc' },
    'ac-top-table': { key: 'activity_7d', dir: 'desc' },
    'ac-activity-table': { key: 'days_since_activity', dir: 'asc' },
    'ac-traffic-table': { key: 'traffic.sessions_7d', dir: 'desc' },
    // 'activity' names no header: it is the server's busiest-first order, which no column shows on its own.
    'ac-new-7d-table': { key: 'activity', dir: 'desc' },
    'ac-new-30d-table': { key: 'activity', dir: 'desc' },
  };

  #trafficUrl;
  #trafficLoaded = false;    // Sorting is wired before the fetch lands, so renders can arrive before the data does.
  #trafficFailedCityIds = []; // Cities the server tried and couldn't reach, as opposed to ones with no GA property.

  #storiesPath; // Path of the per-city Stories admin page, appended to each city's URL.
  #stories = []; // One entry per city: {city_id, city_name, url, counts}; counts is null where the count failed.

  #funnelsUrl;
  #funnels = {};         // { mapping: {steps, cities}, contribution: {steps, cities} } for the current window.
  #funnelWindow = '30d'; // '30d' | '90d' | 'all': the window last asked for.
  #shownFunnelWindow = '30d'; // The window whose numbers are on screen.
  #funnelDim = 'all';    // 'all' | 'role' | 'device'.

  /**
   * @param {{scorecardsUrl: string, citiesUrl?: string, mapboxToken?: string, funnelsUrl?: string,
   *   trafficUrl?: string, storiesPath?: string}} opts
   */
  constructor(opts) {
    this.#scorecardsUrl = opts.scorecardsUrl;
    this.#citiesUrl = opts.citiesUrl;
    this.#mapboxToken = opts.mapboxToken;
    this.#funnelsUrl = opts.funnelsUrl;
    this.#trafficUrl = opts.trafficUrl;
    this.#storiesPath = opts.storiesPath || null;
  }

  async init() {
    try {
      // Scorecards are required; the cities geo (for the map) is an enhancement, so it degrades gracefully.
      const [data, citiesGeo] = await Promise.all([
        this.#fetchScorecards(),
        this.#citiesUrl ? util.fetchJson(this.#citiesUrl).catch(() => null) : Promise.resolve(null),
      ]);
      this.#cities = (data && data.cities) || [];
      this.#stories = (data && data.stories) || [];
      this.#summary = (data && data.summary) || {};
      this.#allTimeTrend = (data && data.over_time_all_time) || [];
      this.#dailyTrend = (data && data.over_time_daily) || [];
      this.#dailyBaseline = (data && data.daily_baseline) || null;
      this.#dayTipCards.clear(); // Cards are keyed by day, and a reload can bring new numbers for the same day.
      this.#windowSummary = (data && data.window_summary) || null;
      this.#windowByCity = (data && data.window_by_city) || {};
      this.#newContributors = (data && data.new_contributors) || null;
      this.#joinActivityWindows();
      this.#renderHero();
      this.#renderNow();
      this.#renderMap(citiesGeo);
      this.#renderPulse();
      this.#renderAttention();
      this.#renderTrends();
      this.#wireSorting('ac-table', () => this.#renderTable());
      this.#wireSorting('ac-top-table', () => this.#renderTopCities());
      this.#wireSorting('ac-activity-table', () => this.#renderActivity());
      for (const windowKey of /** @type {const} */ (['7d', '30d'])) {
        this.#wireSorting(`ac-new-${windowKey}-table`, () => this.#renderNewContributors(windowKey));
        this.#renderNewContributors(windowKey);
      }
      this.#renderTable();
      this.#renderCoverage();
      this.#renderTopCities();
      this.#renderActivity();
      this.#renderEffort();
      this.#renderPatterns();
      this.#renderQuality();
      this.#renderStories();
      // Funnel data comes from its own endpoint and is refetched on window change, so load it separately; its
      // internal error handling keeps a funnel failure from blanking the rest of the page.
      if (this.#funnelsUrl) {
        this.#wireFunnelControls();
        await this.#loadFunnels();
      }
      // Traffic likewise: GA being unconfigured or down renders one section unavailable, never a broken page.
      if (this.#trafficUrl) {
        this.#wireSorting('ac-traffic-table', () => this.#renderTraffic());
        await this.#loadTraffic();
      }
    } catch (err) {
      console.error('Across Cities page failed to load:', err);
      AdminShell.setText('ac-pulse', 'Could not load city data. Please try again.');
      AdminShell.setText('ac-status', 'Could not load city data. Please try again.');
      AdminShell.setText('ac-stories-summary', 'Could not load story counts.');
    }
  }

  /**
   * Fetches the scorecards, retrying while the server's cross-city caches are cold (#5432).
   *
   * The pulse line shows the wait, since a retry can take up to 45 s with nothing else moving. Its wording doesn't
   * claim the server is computing, because a proxy `502`/`503` mid-deploy takes the same path.
   *
   * @returns {Promise<any>} The scorecards payload, as the endpoint returns it.
   */
  #fetchScorecards() {
    return FetchWithRetry.fetchJsonWithRetry(this.#scorecardsUrl, {
      onWait: (_attempt, seconds) => {
        AdminShell.setText('ac-pulse', `Still gathering figures from every city; trying again in ${seconds} s…`);
      },
    });
  }

  // --- Pulse ------------------------------------------------------------------------------------------------------

  /** One-line summary: how many cities, broken down by lifecycle state. */
  #renderPulse() {
    const n = this.#cities.length;
    const counts = {};
    for (const c of this.#cities) counts[c.lifecycle] = (counts[c.lifecycle] || 0) + 1;
    const order = ['active', 'wrapped_up', 'stalled', 'low_traction'];
    const parts = order.filter((k) => counts[k]).map((k) =>
      `<strong>${util.escapeHTML(counts[k])}</strong> ${AcrossCitiesPage.#LIFECYCLE[k].label.toLowerCase()}`);
    const breakdown = parts.length ? ` · ${parts.join(' · ')}` : '';
    this.#setHtml('ac-pulse', `Comparing <strong>${n}</strong> ${n === 1 ? 'city' : 'cities'}${breakdown}.`);
  }

  // --- Hero stats -------------------------------------------------------------------------------------------------

  /** Fills the project-wide "hero" stat band from the summary block. */
  #renderHero() {
    const s = this.#summary;
    AdminShell.setText('hero-cities', this.#num(s.num_cities));
    AdminShell.setText('hero-countries', this.#num(s.num_countries));
    AdminShell.setText('hero-languages', this.#num(s.num_languages));
    AdminShell.setText('hero-users', typeof s.total_users === 'number' ? this.#num(s.total_users) : '—');
    AdminShell.setText('hero-multi-city', typeof s.multi_city_users === 'number' ? this.#num(s.multi_city_users) : '—');
    AdminShell.setText('hero-walked', util.longDistanceToString(s.total_walked_km));
    AdminShell.setText('hero-mapped', util.longDistanceToString(s.total_mapped_km));
    AdminShell.setText('hero-current', util.longDistanceToString(s.total_current_km));
    AdminShell.setText('hero-reaudit', util.longDistanceToString(s.total_reaudit_km));
    // People's work is the number and AI's sits under it, as on the public pages (#6092).
    const labels = peopleCount(s.total_labels, s.ai_labels);
    const validations = peopleCount(s.total_validations, s.ai_validations);
    const aiDatapoints = (s.ai_labels || 0) + (s.ai_validations || 0);
    AdminShell.setText('hero-labels', this.#num(labels));
    AdminShell.setText('hero-validations', this.#num(validations));
    AdminShell.setText('hero-datapoints', this.#num(labels + validations));
    this.#renderAiNote('hero-labels-ai', s.ai_labels, labels);
    this.#renderAiNote('hero-validations-ai', s.ai_validations, validations);
    this.#renderAiNote('hero-datapoints-ai', aiDatapoints, labels + validations);
    AdminShell.setText('hero-agreement', s.global_agreement ? this.#pct(s.global_agreement) : '—');
  }

  /**
   * Attaches each city's rolling 7d-vs-prior-7d window to its scorecard row, plus the `activity_7d` total that ranks
   * the "Most active cities" table.
   *
   * The window is nested under `activity_window` rather than merged flat because the scorecard row already carries
   * labels_7d / validations_7d counted on a slightly different basis (the scorecard joins through audit_task and drops
   * the tutorial street). Keeping them apart is what stops a table from pairing one basis's level with the other's
   * delta. Cities the endpoint has no window for (a failed schema read) get zeros, so they simply rank last.
   *
   * `activity_7d` counts what people did, since it decides which cities the table calls the busiest — ranking by a
   * total that included AI output would put the pipeline's target city on top of a list about communities (#4931).
   */
  #joinActivityWindows() {
    for (const c of this.#cities) {
      const w = this.#windowByCity[c.city_id] || {};
      c.activity_window = w;
      c.activity_7d = (w.labels_7d || 0) + (w.validations_7d || 0);
    }
  }

  // --- Today & this week ------------------------------------------------------------------------------------------

  /**
   * Fills the "Today & this week" tiles (#4758): today from the daily series' last (partial) point, the 7-day window
   * values and week-over-week deltas from the endpoint's window_summary, the cities-active / top-city tiles from the
   * per-city rolling windows, and the new-contributor tile from the all-time weekly series.
   *
   * Every count here is what people did. AI-role output is real work the project depends on, but pooling it with the
   * community's would let one pipeline account decide what the whole band says, so it is reported on its own line
   * under the count it accompanies (#4931).
   */
  #renderNow() {
    // Today (so far): the last point of the zero-filled daily series is today, partial. No delta on these tiles —
    // comparing a partial today against a full yesterday would nearly always read as a drop.
    const today = this.#dailyTrend.length ? this.#dailyTrend[this.#dailyTrend.length - 1] : null;
    if (today) {
      AdminShell.setText('now-labels-today', this.#num(today.labels));
      AdminShell.setText('now-validations-today', this.#num(today.validations));
      AdminShell.setText('now-contributors-today', this.#num(today.contributors));
      this.#renderAiNote('now-labels-today-ai', today.ai_labels, today.labels);
      this.#renderAiNote('now-validations-today-ai', today.ai_validations, today.validations);
      this.#renderAnonNote('now-contributors-today-anon', today.anon_sessions, 'today');
      this.#renderAgentNote('now-contributors-today-ai', today.ai_agents, 'today');
    }

    // Past 7 days: values AND deltas from window_summary so both share the same exact rolling-window basis (summing
    // the calendar-day series would disagree with the delta, and per-day distinct users can't be summed).
    const ws = this.#windowSummary;
    if (ws) {
      AdminShell.setText('now-labels-7d', this.#num(ws.labels_7d));
      AdminShell.setText('now-validations-7d', this.#num(ws.validations_7d));
      AdminShell.setText('now-contributors-7d', this.#num(ws.contributors_7d));
      this.#renderDelta('now-labels-7d-delta', ws.labels_7d, ws.labels_prior_7d);
      this.#renderDelta('now-validations-7d-delta', ws.validations_7d, ws.validations_prior_7d);
      this.#renderDelta('now-contributors-7d-delta', ws.contributors_7d, ws.contributors_prior_7d);
      const period = 'in the last 7 days';
      this.#renderAiNote('now-labels-7d-ai', ws.ai_labels_7d, ws.labels_7d);
      this.#renderAiNote('now-validations-7d-ai', ws.ai_validations_7d, ws.validations_7d);
      this.#renderAnonNote('now-contributors-7d-anon', ws.anon_sessions_7d, period);
      this.#renderAgentNote('now-contributors-7d-ai', ws.ai_agents_7d, period);
    }

    // Cities active / top city, from the same per-city rolling windows as the "Most active cities" table below, so
    // these tiles can never disagree with the table's rows or its row-count status line (the scorecard's own 7d
    // fields sit on a slightly different basis — see #joinActivityWindows).
    const activeCount = this.#cities.filter((c) => c.activity_7d > 0).length;
    AdminShell.setText('now-cities-active', `${this.#num(activeCount)} of ${this.#num(this.#cities.length)}`);
    const top = this.#cities.reduce((best, c) =>
      ((c.activity_window?.labels_7d ?? 0) > (best?.activity_window?.labels_7d ?? 0) ? c : best), null);
    if ((top?.activity_window?.labels_7d ?? 0) > 0) {
      AdminShell.setText('now-top-city', top.city_name || top.city_id);
      AdminShell.setText('now-top-city-count', `${this.#num(top.activity_window.labels_7d)} labels`);
    }

    // New accounts: the all-time weekly series' last point is the current (partial) Pacific calendar week — the
    // only series that knows each person's true first-activity week, hence the calendar-week (not rolling) basis.
    const week = this.#allTimeTrend.length ? this.#allTimeTrend[this.#allTimeTrend.length - 1] : null;
    if (week) AdminShell.setText('now-new-contributors', this.#num(week.new_users));
  }

  /**
   * Reports the AI output beside a tile's human count, or clears the line when no AI account contributed.
   *
   * @param {string} id - Element id of the tile's AI line.
   * @param {number} aiCount - What AI-role accounts produced in the period.
   * @param {number} humanCount - What people produced in the same period, for the tooltip's total.
   */
  #renderAiNote(id, aiCount, humanCount) {
    const el = document.getElementById(id);
    if (!el) return;
    const ai = aiCount || 0;
    const people = humanCount || 0;
    el.textContent = ai ? `+ ${this.#num(ai)} by AI` : '';
    if (ai) {
      // The tile already shows both parts, so the tooltip only adds the one number it doesn't.
      el.setAttribute('data-ps-tooltip', `${this.#num(people + ai)} total`);
    } else {
      el.removeAttribute('data-ps-tooltip');
    }
  }

  /**
   * Reports the anonymous sessions beside a tile's contributor count, or clears the line when there were none.
   *
   * Kept out of the contributor count rather than folded in: an anonymous account is minted per browser cookie, so one
   * person who visits from two browsers — or clears their cookies — is several of these. Counting them as contributors
   * would inflate a headline that reads as a headcount, and the work itself is already in the label and validation
   * totals either way.
   *
   * @param {string} id - Element id of the tile's anonymous line.
   * @param {number} anonCount - Distinct anonymous identities active in the period.
   * @param {string} period - Phrase naming the period, e.g. 'today' or 'in the last 7 days'.
   */
  #renderAnonNote(id, anonCount, period) {
    const el = document.getElementById(id);
    if (!el) return;
    const anon = anonCount || 0;
    el.textContent = anon ? `+ ${this.#num(anon)} anonymous ${anon === 1 ? 'session' : 'sessions'}` : '';
    if (anon) {
      const tip = 'Contributors are registered accounts. '
        + `${this.#num(anon)} anonymous ${anon === 1 ? 'session' : 'sessions'} also contributed ${period}; each is a `
        + 'browser cookie, not a known person.';
      el.setAttribute('data-ps-tooltip', tip);
    } else {
      el.removeAttribute('data-ps-tooltip');
    }
  }

  /**
   * Reports the AI accounts active alongside a tile's contributor count, or clears the line when there were none.
   *
   * @param {string} id - Element id of the tile's AI line.
   * @param {number} agentCount - Distinct AI-role accounts active in the period, across all cities.
   * @param {string} period - Phrase naming the period, e.g. 'today' or 'in the last 7 days'.
   */
  #renderAgentNote(id, agentCount, period) {
    const el = document.getElementById(id);
    if (!el) return;
    const agents = agentCount || 0;
    el.textContent = agents ? `+ ${this.#num(agents)} AI ${agents === 1 ? 'account' : 'accounts'}` : '';
    if (agents) {
      const tip = `Contributors are people. `
        + `${this.#num(agents)} AI ${agents === 1 ? 'account was' : 'accounts were'} also active ${period}.`;
      el.setAttribute('data-ps-tooltip', tip);
    } else {
      el.removeAttribute('data-ps-tooltip');
    }
  }

  /**
   * Computes the week-over-week change between a rolling 7-day count and the 7 days before it. Changes under ±1% read
   * as flat, so ordinary noise doesn't render as a trend.
   *
   * @param {number} current - Trailing-7-day count.
   * @param {number} prior - Count for the 7 days before that; 0 degrades the wording (a percentage is undefined).
   * @returns {{dir: string, short: string, long: string, title: string}} Direction ('up' | 'down' | 'flat'), a compact
   *   arrow+percent for table cells, a full phrase for the tiles, and the raw-count tooltip.
   */
  #deltaParts(current, prior) {
    const title = `${this.#num(current)} in the last 7 days vs ${this.#num(prior)} in the 7 days before`;
    if (!prior) {
      const dir = current > 0 ? 'up' : 'flat';
      return {
        dir,
        short: current > 0 ? '▲ new' : '→',
        long: current > 0 ? '▲ up from 0' : '→ no recent activity',
        title,
      };
    }
    const frac = (current - prior) / prior;
    const dir = Math.abs(frac) < 0.01 ? 'flat' : (frac > 0 ? 'up' : 'down');
    const arrow = dir === 'up' ? '▲' : (dir === 'down' ? '▼' : '→');
    const pct = this.#pct(Math.abs(frac));
    // A flat cell shows the arrow alone: "→ 0%" next to a count reads like a second statistic rather than "unchanged".
    return { dir, short: dir === 'flat' ? arrow : `${arrow} ${pct}`, long: `${arrow} ${pct} vs prior 7 days`, title };
  }

  /**
   * Sets a tile's week-over-week delta line, direction-colored, with the raw counts in the tooltip.
   *
   * @param {string} id - Element id of the tile's `.ac-hero-delta` span.
   * @param {number} current - Trailing-7-day count.
   * @param {number} prior - Count for the 7 days before that.
   */
  #renderDelta(id, current, prior) {
    const el = document.getElementById(id);
    if (!el) return;
    const d = this.#deltaParts(current, prior);
    el.className = `ac-hero-delta ac-hero-delta--${d.dir}`;
    el.textContent = d.long;
    el.title = d.title;
  }

  /**
   * Pulls one metric's current, prior, and AI counts out of a city's rolling window.
   *
   * @param {Record<string, any>} w - The city's `activity_window`.
   * @param {string} metric - 'activity' | 'labels' | 'validations' | 'contributors'.
   * @returns {{current: number, prior: number, ai: number}} What people did in each window, and what AI produced in
   *   the current one (for contributors, the AI figure is accounts rather than output).
   */
  #metricCounts(w, metric) {
    switch (metric) {
      case 'labels':
        return { current: w.labels_7d || 0, prior: w.labels_prior_7d || 0, ai: w.ai_labels_7d || 0 };
      case 'validations':
        return { current: w.validations_7d || 0, prior: w.validations_prior_7d || 0, ai: w.ai_validations_7d || 0 };
      case 'contributors':
        return { current: w.contributors_7d || 0, prior: w.contributors_prior_7d || 0, ai: w.ai_agents_7d || 0 };
      default: // 'activity' — labels and validations together, the column the table ranks on.
        return {
          current: (w.labels_7d || 0) + (w.validations_7d || 0),
          prior: (w.labels_prior_7d || 0) + (w.validations_prior_7d || 0),
          ai: (w.ai_labels_7d || 0) + (w.ai_validations_7d || 0),
        };
    }
  }

  /**
   * A "Most active cities" cell: what people did, the week-over-week chip qualifying it, the AI output alongside, and
   * a hover card naming the contributors behind the number.
   *
   * The chip carries no `title` of its own — the raw counts it would have shown are in the card, and a native tooltip
   * would open on top of it. The card hangs off a `role="button"` wrapper inside the cell rather than off the cell:
   * it is focusable so the card is reachable by keyboard, since psTooltip opens on focus too, and pinnable so the names
   * in its card can be followed to their admin pages (#5495) — and a table cell can't carry the button semantics that
   * tell a screen reader it opens something.
   *
   * @param {Record<string, any>} city - The scorecard row, carrying `activity_window`.
   * @param {string} metric - 'activity' | 'labels' | 'validations' | 'contributors'.
   * @param {boolean} [showDelta=true] - False on the Activity column, where three chipped neighbors are enough.
   * @returns {string} The cell's markup.
   */
  #weekCell(city, metric, showDelta = true) {
    const { current, prior, ai } = this.#metricCounts(city.activity_window, metric);
    // A city with no activity in either window gets the bare count, since "→ 0%" is noise.
    const d = showDelta && (current || prior) ? this.#deltaParts(current, prior) : null;
    const delta = d
      ? `<span class="ac-cell-delta ac-cell-delta--${util.escapeHTML(d.dir)}">${util.escapeHTML(d.short)}</span>`
      : '';
    const aiChip = this.#aiChip(ai);
    const heading = { labels: 'Labels', validations: 'Validations', contributors: 'Contributors' }[metric]
      ?? 'Activity';
    const label = `${city.city_name || city.city_id} · ${heading}, last 7 days: ${this.#num(current)}`;
    return `<td class="ac-num"><span class="ac-cell-trigger" role="button" tabindex="0" aria-haspopup="dialog" `
      + `aria-expanded="false" aria-label="${util.escapeHTML(label)}" data-ps-tooltip-pinnable `
      + `data-ps-tooltip-html="${util.escapeHTML(this.#cityTipHtml(city, metric))}">`
      + `${this.#num(current)}${delta}${aiChip}</span></td>`;
  }

  // --- Deployment cities map --------------------------------------------------------------------------------------

  /**
   * Renders the deployment-cities Mapbox map: one circle per city, area ∝ label count, colored by lifecycle, with a
   * stats popup. Joins the cities geo (lat/lng from /v3/api/cities) to the scorecards by city_id. Degrades to a note
   * if Mapbox, the token, or the geo are unavailable.
   *
   * @param {?Record<string, any>} citiesGeo - The /v3/api/cities response, or null.
   */
  #renderMap(citiesGeo) {
    const host = document.getElementById('ac-cities-map');
    if (!host) return;
    if (!this.#mapboxToken || !citiesGeo || !Array.isArray(citiesGeo.cities)) {
      AdminShell.setText('ac-map-status', 'Map unavailable.');
      host.style.display = 'none';
      return;
    }

    const byId = new Map(this.#cities.map((c) => [c.city_id, c]));
    const features = [];
    let maxLabels = 1;
    for (const geo of citiesGeo.cities) {
      if (geo.center_lat === null || geo.center_lat === undefined) continue;
      if (geo.center_lng === null || geo.center_lng === undefined) continue;
      const sc = byId.get(geo.city_id);
      const labelCount = sc ? (sc.total_labels || 0) : 0;
      maxLabels = Math.max(maxLabels, labelCount);
      features.push({
        type: 'Feature',
        geometry: { type: 'Point', coordinates: [geo.center_lng, geo.center_lat] },
        properties: {
          name: geo.city_name_formatted || geo.city_name_short || geo.city_id,
          url: geo.url || (sc && sc.url) || '',
          lifecycle: sc ? sc.lifecycle : null,
          color: AcrossCitiesPage.#LIFECYCLE_COLOR[sc && sc.lifecycle] || '#9aa7b0',
          visibility: geo.visibility || (sc && sc.visibility) || 'public',
          labelCount,
          popup: this.#mapPopupHtml(geo, sc),
        },
      });
    }
    if (!features.length) {
      AdminShell.setText('ac-map-status', 'No city locations available.');
      host.style.display = 'none';
      return;
    }
    // sqrt scaling so circle AREA (not radius) tracks label count — perceptually honest.
    for (const f of features) {
      const n = f.properties.labelCount;
      f.properties.radius = n > 0 ? 5 + (Math.sqrt(n) / Math.sqrt(maxLabels)) * 19 : 5;
    }

    mapboxgl.accessToken = this.#mapboxToken;
    try {
      this.#map = new mapboxgl.Map({
        container: 'ac-cities-map',
        style: 'mapbox://styles/mapbox/light-v11',
        center: [-30, 28],
        zoom: 1.2,
        minZoom: 1,
        projection: 'mercator',
        locale: { 'Map.Title': 'Map of Project Sidewalk cities' },
      });
    } catch (err) {
      // Mapbox throws when the browser has no WebGL; left to init's catch, that would blank every section after this.
      console.warn('Across Cities map failed to start:', err);
      AdminShell.setText('ac-map-status', 'Map unavailable.');
      host.style.display = 'none';
      return;
    }
    this.#map.addControl(new mapboxgl.NavigationControl({ showCompass: false }), 'top-right');
    const popup = new mapboxgl.Popup({ closeButton: false, closeOnClick: false, className: 'coverage-popup' });

    this.#map.on('load', () => {
      this.#map.addSource('ac-cities', { type: 'geojson', data: { type: 'FeatureCollection', features } });
      this.#map.addLayer({
        id: 'ac-cities-circles',
        type: 'circle',
        source: 'ac-cities',
        paint: {
          'circle-radius': ['get', 'radius'],
          'circle-color': ['get', 'color'],
          'circle-opacity': 0.75,
          // Private deployments get a thicker dark ring; public get a thin white stroke.
          'circle-stroke-width': ['case', ['==', ['get', 'visibility'], 'public'], 1, 3],
          'circle-stroke-color': ['case', ['==', ['get', 'visibility'], 'public'], '#ffffff', '#33373a'],
        },
      });
      const showPopup = (e) => {
        const f = e.features[0];
        this.#map.getCanvas().style.cursor = 'pointer';
        popup.setLngLat(f.geometry.coordinates).setHTML(f.properties.popup).addTo(this.#map);
      };
      this.#map.on('mouseenter', 'ac-cities-circles', showPopup);
      this.#map.on('mousemove', 'ac-cities-circles', showPopup);
      this.#map.on('mouseleave', 'ac-cities-circles', () => {
        this.#map.getCanvas().style.cursor = '';
        popup.remove();
      });
      this.#map.on('click', 'ac-cities-circles', (e) => {
        const url = e.features[0].properties.url;
        if (url) window.open(url, '_blank', 'noopener');
      });
    });
  }

  /**
   * @param {number} ai - AI's count.
   * @returns {string} The chip that puts AI's count beside a cell's own, or nothing when AI did none.
   */
  #aiChip(ai) {
    return ai ? `<span class="ac-cell-ai">+${this.#compact(ai)} AI</span>` : '';
  }

  /**
   * @param {number} total - Everyone's count.
   * @param {number} ai - The part of it by AI accounts.
   * @returns {string} People's count in full, with AI's after it when there is any.
   */
  #withAi(total, ai) {
    const people = this.#num(peopleCount(total, ai));
    return ai ? `${people} + ${this.#num(ai)} by AI` : people;
  }

  /**
   * @param {number} total - Everyone's count.
   * @param {number} ai - The part of it by AI accounts.
   * @returns {string} A table cell with people's count, AI's in a chip beside it, and both in full on hover.
   */
  #peopleCell(total, ai) {
    return `<td class="ac-num" title="${this.#withAi(total, ai)}">`
      + `${this.#compact(peopleCount(total, ai))}${this.#aiChip(ai)}</td>`;
  }

  /** Popup HTML for one city on the map. */
  #mapPopupHtml(geo, sc) {
    const name = util.escapeHTML(geo.city_name_formatted || geo.city_name_short || geo.city_id);
    if (!sc) {
      return `<div class="coverage-popup-name">${name}</div><div>No stats available.</div>`;
    }
    const lc = AcrossCitiesPage.#LIFECYCLE[sc.lifecycle];
    const rows = [
      ['Status', lc ? lc.label : '—'],
      ['Coverage', this.#pct(sc.coverage)],
      ['Labels', this.#withAi(sc.total_labels, sc.ai_labels)],
      ['Validations', this.#withAi(sc.total_validations, sc.ai_validations)],
      ['Contributors', this.#num(sc.active_contributors)],
      ['Last activity', sc.last_activity ? AdminShell.relativeTime(sc.last_activity) : 'never'],
    ].map(([k, v]) => `<tr><td>${k}</td><td>${util.escapeHTML(v)}</td></tr>`).join('');
    return `<div class="coverage-popup-name">${name}</div>`
      + `<table class="coverage-popup-dl">${rows}</table>`;
  }

  // --- Needs attention --------------------------------------------------------------------------------------------

  /**
   * Builds the attention panel: cities whose lifecycle warrants attention (stalled / low traction), any data-quality
   * or traffic anomaly, and cities with visible stories from the last 7 days. "Wrapped up" cities are deliberately NOT
   * flagged — they succeeded. An item links to the city's site unless it carries its own `href` (stories link to that
   * city's Stories page). Shows an "all clear" note when nothing needs attention.
   */
  #renderAttention() {
    const el = document.getElementById('ac-attention');
    if (!el) return;

    const items = [];
    for (const c of this.#cities) {
      const lc = AcrossCitiesPage.#LIFECYCLE[c.lifecycle];
      if (lc && lc.attention) {
        items.push({ sev: c.lifecycle === 'low_traction' ? 'bad' : 'warn', city: c,
          label: lc.label, reason: this.#lifecycleReason(c) });
      }
      for (const flag of (c.anomalies || [])) {
        const meta = AcrossCitiesPage.#ANOMALY[flag] || { label: flag, sev: 'info' };
        items.push({ sev: meta.sev, city: c, label: meta.label, reason: this.#anomalyReason(flag, c) });
      }
      // Traffic anomalies ride the traffic payload, so they join the panel on its (later) load, not the first render.
      const trafficFlag = c.traffic && c.traffic.anomaly;
      if (trafficFlag) {
        const meta = AcrossCitiesPage.#ANOMALY[trafficFlag] || { label: trafficFlag, sev: 'info' };
        items.push({ sev: meta.sev, city: c, label: meta.label, reason: this.#trafficAnomalyReason(c) });
      }
    }
    // Stories are public on submit, so a new visible one is worth a look on that city's own Stories page; hiding a
    // story there clears the item. Read from the stories list, which still has cities whose scorecard failed.
    for (const entry of this.#stories) {
      const fresh = entry.counts ? entry.counts.visible_7d : 0;
      if (fresh > 0) {
        items.push({ sev: 'info', city: entry, label: 'Review stories', href: this.#storiesHref(entry),
          reason: `${this.#num(fresh)} new ${fresh === 1 ? 'story' : 'stories'} in the last 7 days` });
      }
    }
    const order = { bad: 0, warn: 1, info: 2 };
    items.sort((a, b) => (order[a.sev] - order[b.sev]));

    if (!items.length) {
      el.innerHTML = '<p class="ov-attention-clear">All clear: no city needs attention. ✅</p>';
      return;
    }
    el.innerHTML = items.map((it) => {
      const name = util.escapeHTML(it.city.city_name || it.city.city_id);
      const href = it.href || it.city.url;
      // Without a URL there is nowhere to go, so the item is plain text rather than a link to the top of this page.
      const tag = href ? 'a' : 'div';
      return [
        `<${tag} class="ov-attention-item ov-attention--${util.escapeHTML(it.sev === 'bad' ? 'warn' : it.sev)}"`,
        href ? ` href="${util.escapeHTML(href)}" target="_blank" rel="noopener">` : '>',
        '<span class="ov-attention-dot" aria-hidden="true"></span>',
        `<span class="ov-attention-text"><strong>${name}</strong> — ${util.escapeHTML(it.reason)}</span>`,
        `<span class="ov-attention-go">${util.escapeHTML(it.label)} →</span>`,
        `</${tag}>`,
      ].join('');
    }).join('');
  }

  /** Explanation for a lifecycle state that needs attention, using the city's own numbers. */
  #lifecycleReason(c) {
    const quiet = c.days_since_activity === null || c.days_since_activity === undefined
      ? 'no recorded activity'
      : `quiet for ${c.days_since_activity} days`;
    if (c.lifecycle === 'low_traction') {
      return `never took off: ${quiet}, ${this.#pct(c.coverage)} coverage, `
        + `${this.#num(c.active_contributors)} contributors`;
    }
    // Stalled: had a community, lost momentum before finishing.
    return `stalled at ${this.#pct(c.coverage)} coverage, ${quiet}, `
      + `${this.#num(c.active_contributors)} contributors`;
  }

  /** Human-readable explanation for one data-quality anomaly flag on one city, using the city's own numbers. */
  #anomalyReason(flag, c) {
    switch (flag) {
      case 'high_disagreement':
        return `${this.#pct(c.validation_disagreement_rate)} of human validations disagree `
          + `(median ${this.#pct(this.#summary.median_disagreement_rate)})`;
      case 'reaudit_backlog':
        return `${util.longDistanceToString(c.reaudit_km)} of ${util.longDistanceToString(c.mapped_km)} mapped `
          + `(${this.#pct(c.mapped_km ? c.reaudit_km / c.mapped_km : 0)}) has newer imagery than its audits; `
          + `flagged at ≥${this.#pct(this.#summary.reaudit_backlog_share)} of mapped, `
          + `once ≥${util.longDistanceToString(this.#summary.min_mapped_km_for_reaudit_flag)} is mapped`;
      default:
        return flag;
    }
  }

  /** A colored lifecycle badge. */
  #lifecycleBadge(state) {
    const lc = AcrossCitiesPage.#LIFECYCLE[state] || { label: state, tone: 'ok' };
    return `<span class="ac-badge ac-badge--${util.escapeHTML(lc.tone)}">${util.escapeHTML(lc.label)}</span>`;
  }

  // --- Over-time charts -------------------------------------------------------------------------------------------

  /**
   * Prepares the two over-time datasets (last 12 weeks, summed from each city's trend; and all-time, from the
   * server-aggregated series), wires the range toggle, and draws the current range. Also draws the toggle-independent
   * cumulative charts (#4686) and the "Today & this week" section's daily bar charts, all static once loaded.
   */
  #renderTrends() {
    this.#trendSeries = {
      recent: this.#aggregateWeekly(this.#cities.flatMap((c) => c.weekly_trend || [])),
      all: this.#allTimeTrend.slice(),
    };

    const toggle = document.getElementById('ac-trend-toggle');
    if (toggle) {
      toggle.querySelectorAll('.ac-toggle-btn').forEach((btn) => {
        btn.addEventListener('click', () => {
          this.#trendRange = btn.dataset.range;
          toggle.querySelectorAll('.ac-toggle-btn').forEach((b) => b.classList.toggle('is-active', b === btn));
          this.#drawTrends();
        });
      });
    }
    this.#drawTrends();
    this.#drawCumulative();
    this.#drawDayBars();
    this.#describeBaseline();
  }

  /**
   * Names the baseline's exact window in the charts' note (#5653). The average is cached for hours, so its window can
   * end a day or two before yesterday; stating the dates the server averaged over keeps the note true either way.
   */
  #describeBaseline() {
    const note = document.getElementById('ac-baseline-note');
    if (!note) return;
    const baseline = this.#dailyBaseline;
    // No baseline means no line on the charts, so a sentence explaining one would describe nothing.
    note.hidden = !baseline;
    if (!baseline) return;
    const start = AcrossCitiesPage.#shortDateYearFull(baseline.window_start);
    const end = AcrossCitiesPage.#shortDateYearFull(baseline.window_end);
    note.textContent = `The dashed line is the average per day over the ${this.#num(baseline.days)} days from `
      + `${start} to ${end}, counted the same way.`;
  }

  /** Sums a flat list of weekly points into one cross-city series, ascending by week. */
  #aggregateWeekly(points) {
    const m = new Map();
    for (const w of points) {
      const e = m.get(w.week_start) || { week_start: w.week_start, labels: 0, validations: 0, active_users: 0 };
      e.labels += w.labels || 0;
      e.validations += w.validations || 0;
      e.active_users += w.active_users || 0;
      m.set(w.week_start, e);
    }
    return [...m.values()].sort((a, b) => a.week_start.localeCompare(b.week_start));
  }

  /** Draws the three over-time line charts for the currently selected range. */
  #drawTrends() {
    const series = this.#trendSeries[this.#trendRange];
    // Multi-year x-axes carry the year; within 12 weeks "Jun 9" is unambiguous.
    const fmt = this.#trendRange === 'all' ? AcrossCitiesPage.#shortDateYear : AcrossCitiesPage.#shortDate;
    const cats = series.map((w) => fmt(w.week_start));
    // Small dots on the short (12-week) view where they aid hover tooltips; none on the dense all-time view, where
    // hundreds of points would just be noise.
    const dotRadius = series.length > 30 ? 0 : 2;
    const draw = (id, key, name, values) => {
      const host = document.getElementById(id);
      if (host) MiniLineChart.renderInto(host, cats, [{ name, key, values }], { ariaLabel: name, dotRadius });
    };
    draw('ac-chart-labels', 'aclabels', 'Labels', series.map((w) => w.labels));
    draw('ac-chart-validations', 'acvals', 'Validations', series.map((w) => w.validations));
    draw('ac-chart-users', 'acusers', 'Active users', series.map((w) => w.active_users));
  }

  /**
   * Draws the cumulative all-time line charts (#4686) by prefix-summing the server's all-time weekly series. Labels
   * and validations accumulate their weekly counts; users accumulate new_users (each person's first-activity week),
   * since summing weekly active_users would re-count returning contributors.
   */
  #drawCumulative() {
    const series = this.#allTimeTrend;
    const cats = series.map((w) => AcrossCitiesPage.#shortDateYear(w.week_start));
    const cumulative = (key) => {
      let total = 0;
      return series.map((w) => (total += w[key] || 0));
    };
    const draw = (id, key, name, values) => {
      const host = document.getElementById(id);
      if (host) MiniLineChart.renderInto(host, cats, [{ name, key, values }], { ariaLabel: name, dotRadius: 0 });
    };
    draw('ac-chart-cum-labels', 'aclabels', 'Total labels', cumulative('labels'));
    draw('ac-chart-cum-validations', 'acvals', 'Total validations', cumulative('validations'));
    draw('ac-chart-cum-users', 'acusers', 'Total users', cumulative('new_users'));
  }

  /**
   * Draws the "Today & this week" section's rolling 7-day (#4686) and 30-day (#5653) bar charts from the server's
   * zero-filled 30-day daily series. The week is the series' last seven days rather than a separate fetch, so the two
   * groups can never disagree about a day they share.
   *
   * A rolling 7-day window holds exactly one of each weekday, so short weekday names are unambiguous x labels there;
   * thirty days repeat every weekday, so the month uses short dates. The week keeps its per-bar value labels, while
   * thirty of them would crowd into an unreadable row, so the month leaves exact counts to the hover cards.
   */
  #drawDayBars() {
    const all = this.#dailyTrend;
    this.#drawDayGroup('week', all.slice(-7), 'last 7 days',
      { categoryOf: AcrossCitiesPage.#weekday, maxXLabels: 7, barValues: true });
    this.#drawDayGroup('month', all, `last ${all.length} days`,
      { categoryOf: AcrossCitiesPage.#shortDate, maxXLabels: 6, barValues: false });
  }

  /**
   * Draws one group of per-day bar charts (labels, validations, contributors), each with the trailing-year average
   * as a dashed reference line when the server sent one (#5653).
   *
   * All three charts share one card per day (#4931), and so do the week and month groups, since cards are keyed by
   * day: the three volumes move together, so someone asking why Tuesday's labels spiked wants that day's validations,
   * cities, and people in the same breath — not three separate hovers. Each chart leans on its own line so the shared
   * card still answers the bar under the cursor first.
   *
   * @param {string} group - Element id infix: 'week' or 'month' (`ac-chart-<group>-labels`, …).
   * @param {Array<Record<string, any>>} series - `over_time_daily` entries, ascending; the last is today, still
   *   filling in.
   * @param {string} period - How the screen-reader label names the span, e.g. "last 7 days".
   * @param {{categoryOf: (iso: string) => string, maxXLabels: number, barValues: boolean}} opts - How each day is
   *   named on the x axis, how many of those names fit, and whether each bar gets its value drawn above it.
   */
  #drawDayGroup(group, series, period, opts) {
    const cats = series.map((d) => opts.categoryOf(d.day));
    const draw = (field, key, jsonKey, name) => {
      const host = document.getElementById(`ac-chart-${group}-${field}`);
      if (!host) return;
      const values = series.map((d) => d[jsonKey] || 0);
      const tooltipsHtml = series.map((d) => this.#dayTipHtml(d, jsonKey));
      const tooltips = series.map((d, i) => `${AcrossCitiesPage.#shortDate(d.day)} · ${name}: ${this.#num(values[i])}`);
      const refLine = this.#baselineRefLine(jsonKey);
      // The SVG's label is the chart's text alternative, so it carries the average the dashed line shows.
      const average = refLine ? `; ${refLine.label}` : '';
      // The last bar is today, still filling in, so it gets the emphasis treatment.
      MiniLineChart.renderInto(host, cats, [{ name, key, values, tooltips, tooltipsHtml }],
        { ariaLabel: `${name} per day, ${period}${average}`, kind: 'bar', maxXLabels: opts.maxXLabels,
          barValues: opts.barValues, valueFormat: (v) => this.#compact(v), emphasisIndex: series.length - 1,
          pinnableTips: true, refLine });
    };
    draw('labels', 'aclabels', 'labels', 'Labels');
    draw('validations', 'acvals', 'validations', 'Validations');
    draw('users', 'acusers', 'contributors', 'Contributors');
  }

  /**
   * The trailing-year average for one per-day metric, as a MiniLineChart reference line (#5653).
   *
   * @param {string} jsonKey - The daily point's field: 'labels', 'validations' or 'contributors'.
   * @returns {{value: number, key: string, label: string, labelInAriaLabel: boolean}|undefined} The line, or
   *   undefined when the server sent no baseline (an older payload, or a failed read) so the chart draws without one.
   */
  #baselineRefLine(jsonKey) {
    const baseline = this.#dailyBaseline;
    const value = baseline ? baseline[`${jsonKey}_per_day`] : undefined;
    if (!Number.isFinite(value)) return undefined;
    return {
      value, key: 'baseline', label: `${baseline.days}-day avg: ${AcrossCitiesPage.#perDay(value)}/day`,
      labelInAriaLabel: true,
    };
  }

  // --- Scorecard table --------------------------------------------------------------------------------------------

  /**
   * Wires click-to-sort onto one table's `th[data-sort]` headers. Clicking the active column flips direction;
   * switching columns starts descending (biggest first) except for the city name and any header marked
   * `data-sort-default="asc"` (names, roles), which read naturally A→Z. The `ac-th-text` alignment class plays no
   * part: the Scorecard's Status and Coverage headers carry it and still start biggest first.
   *
   * @param {string} tableId - Element id of the table; must have an entry in `#sortState`.
   * @param {Function} render - Re-renders that table's body from the updated sort state.
   */
  #wireSorting(tableId, render) {
    const state = this.#sortState[tableId];
    document.querySelectorAll(`#${tableId} thead th[data-sort]`).forEach((th) => {
      th.addEventListener('click', () => {
        const key = th.getAttribute('data-sort');
        if (state.key === key) {
          state.dir = state.dir === 'asc' ? 'desc' : 'asc';
        } else {
          state.key = key;
          state.dir = key === 'city_name' || th.dataset.sortDefault === 'asc' ? 'asc' : 'desc';
        }
        render();
      });
      // Headers are interactive, so they need to be reachable and operable from the keyboard (WCAG 2.1.1).
      th.setAttribute('tabindex', '0');
      th.addEventListener('keydown', (e) => {
        if (e.key === 'Enter' || e.key === ' ') {
          e.preventDefault();
          th.click();
        }
      });
    });
  }

  #renderTable() {
    const tbody = document.getElementById('ac-tbody');
    if (!tbody) return;
    if (!this.#cities.length) {
      tbody.innerHTML = '<tr><td colspan="8" class="dq-empty">No cities to show.</td></tr>';
      AdminShell.setText('ac-status', '');
      return;
    }
    const state = this.#sortState['ac-table'];
    const rows = this.#sortedCities(state.key, state.dir);
    tbody.innerHTML = rows.map((c) => {
      const lc = AcrossCitiesPage.#LIFECYCLE[c.lifecycle];
      const needsAttention = (lc && lc.attention) || (c.anomalies || []).length > 0;
      const chips = (c.anomalies || []).map((f) => {
        const meta = AcrossCitiesPage.#ANOMALY[f] || { label: f, sev: 'info' };
        return `<span class="ac-chip ac-chip--${util.escapeHTML(meta.sev)}">${util.escapeHTML(meta.label)}</span>`;
      }).join('');
      const chipsHtml = chips ? ` <span class="ac-chips">${chips}</span>` : '';
      const lastActivity = c.last_activity
        ? util.escapeHTML(AdminShell.relativeTime(c.last_activity))
        : '<span class="ac-muted">never</span>';
      return `
        <tr class="${needsAttention ? 'ac-row--flagged' : ''}">
          <td class="ac-td-city">${this.#cityLink(c)}${chipsHtml}</td>
          <td>${this.#lifecycleBadge(c.lifecycle)}</td>
          <td>${this.#coverageBar(c.coverage)}</td>
          ${this.#peopleCell(c.total_labels, c.ai_labels)}
          ${this.#peopleCell(c.total_validations, c.ai_validations)}
          <td class="ac-num" title="${this.#num(c.active_contributors)}"> ${this.#compact(c.active_contributors)}</td>
          <td class="ac-num">${this.#pct(c.ai_label_share)}</td>
          <td class="ac-num">${lastActivity}</td>
        </tr>`;
    }).join('');
    this.#markSortedHeader('ac-table');
    AdminShell.setText('ac-status', `${rows.length} ${rows.length === 1 ? 'city' : 'cities'}.`);
  }

  /**
   * Sorts cities by one column.
   *
   * @param {string} key - Sort key. A dotted key reads into the nested rolling window, e.g.
   *   `activity_window.labels_7d`.
   * @param {string} dirStr - 'asc' or 'desc'.
   * @param {Array} [list] - Rows to sort; defaults to every city.
   * @returns {Array} A new sorted array; the input is not mutated.
   */
  #sortedCities(key, dirStr, list) {
    const dir = dirStr === 'asc' ? 1 : -1;
    const val = (c) => {
      if (key === 'city_name') return (c.city_name || c.city_id).toLowerCase();
      if (key === 'lifecycle') {
        const lc = AcrossCitiesPage.#LIFECYCLE[c.lifecycle];
        return lc ? lc.rank : 99;
      }
      // Never-active cities sort last under "most recent first" rather than reading as maximally fresh.
      if (key === 'days_since_activity') return c.days_since_activity ?? Number.MAX_SAFE_INTEGER;
      // These two columns show people's counts, so they sort by them.
      if (key === 'total_labels') return peopleCount(c.total_labels, c.ai_labels);
      if (key === 'total_validations') return peopleCount(c.total_validations, c.ai_validations);
      if (key.includes('.')) {
        const [outer, inner] = key.split('.');
        return c[outer][inner] ?? 0;
      }
      return c[key] ?? 0;
    };
    return (list || this.#cities).slice().sort((a, b) => {
      const va = val(a);
      const vb = val(b);
      // Code-point order would put "Évora" after "zurich".
      if (typeof va === 'string' && typeof vb === 'string') return va.localeCompare(vb) * dir;
      if (va < vb) return -1 * dir;
      if (va > vb) return 1 * dir;
      return 0;
    });
  }

  /**
   * Marks the active sort column on one table for both sighted users (the `ac-sorted` arrow) and assistive tech
   * (`aria-sort`).
   *
   * @param {string} tableId - Element id of the table.
   */
  #markSortedHeader(tableId) {
    const state = this.#sortState[tableId];
    document.querySelectorAll(`#${tableId} thead th[data-sort]`).forEach((th) => {
      const key = th.getAttribute('data-sort');
      th.classList.toggle('ac-sorted', key === state.key);
      if (key === state.key) {
        th.setAttribute('aria-sort', state.dir === 'asc' ? 'ascending' : 'descending');
        th.dataset.dir = state.dir;
      } else {
        th.removeAttribute('aria-sort');
        delete th.dataset.dir;
      }
    });
  }

  // --- Coverage section -------------------------------------------------------------------------------------------

  #renderCoverage() {
    const tbody = document.getElementById('ac-coverage-tbody');
    if (!tbody) return;
    const rows = this.#sortedCities('coverage', 'desc');
    tbody.innerHTML = rows.map((c) => `
      <tr class="${(c.lifecycle === 'stalled' || c.lifecycle === 'low_traction') ? 'ac-row--flagged' : ''}">
        <td class="ac-td-city">${this.#cityLink(c)}</td>
        <td>${this.#coverageBar(c.coverage)}</td>
        <td class="ac-num" title="${this.#num(c.audited_streets)} of ${this.#num(c.total_streets)}">
          ${this.#compact(c.audited_streets)} / ${this.#compact(c.total_streets)}</td>
        <td class="ac-num" title="${this.#num(c.streets_remaining)}"> ${this.#compact(c.streets_remaining)}</td>
        <td class="ac-num">${util.escapeHTML(this.#km(c.audited_km))} / ${util.escapeHTML(this.#km(c.total_km))}</td>
        <td class="ac-num">${util.escapeHTML(this.#km(c.km_remaining))}</td>
        <td class="ac-num">${util.escapeHTML(this.#km(c.mapped_km))}</td>
        <td class="ac-num">${util.escapeHTML(this.#km(c.reaudit_km))}</td>
      </tr>`,
    ).join('');
  }

  // --- Most active cities -----------------------------------------------------------------------------------------

  /**
   * Fills the "Most active cities" table (#4758): the busiest handful of the past 7 days, with each count's
   * week-over-week change.
   *
   * The table re-ranks on whatever numeric column is sorted rather than reordering a fixed five, so sorting by
   * contributors answers "who had the most contributors this week" instead of "which of the five busiest had the
   * most". Sorting by City instead keeps the five busiest and orders them by name — an alphabetical five isn't a
   * ranking. Counts come from the rolling windows (`activity_window`), never the scorecard's own 7d fields, so a
   * level and its delta always share one basis. Cities with no activity at all are excluded, so a quiet week yields
   * a short table, not five rows of zeros.
   */
  #renderTopCities() {
    const tbody = document.getElementById('ac-top-tbody');
    if (!tbody) return;
    const active = this.#cities.filter((c) => c.activity_7d > 0);
    if (!active.length) {
      tbody.innerHTML = '<tr><td colspan="7" class="dq-empty">No city recorded activity in the past 7 days.</td></tr>';
      AdminShell.setText('ac-top-status', '');
      return;
    }
    const state = this.#sortState['ac-top-table'];
    // A name sort keeps the five busiest and merely orders them; only numeric columns re-rank which five appear.
    const ranked = state.key === 'city_name'
      ? this.#sortedCities('activity_7d', 'desc', active)
      : this.#sortedCities(state.key, state.dir, active);
    let rows = ranked.slice(0, AcrossCitiesPage.#TOP_CITIES_LIMIT);
    if (state.key === 'city_name') rows = this.#sortedCities(state.key, state.dir, rows);
    tbody.innerHTML = rows.map((c) => `
        <tr>
          <td class="ac-td-city">${this.#cityLink(c)}</td>
          ${this.#weekCell(c, 'activity', false)}
          ${this.#weekCell(c, 'labels')}
          ${this.#weekCell(c, 'validations')}
          ${this.#weekCell(c, 'contributors')}
          <td class="ac-num">${this.#num(c.audits_7d)}</td>
          <td class="ac-spark-cell">${this.#sparkline((c.weekly_trend || []).map((wk) => wk.labels || 0))}</td>
        </tr>`).join('');
    this.#markSortedHeader('ac-top-table');
    AdminShell.setText('ac-top-status', active.length > rows.length
      ? `Top ${rows.length} of ${this.#num(active.length)} cities active in the past 7 days.`
      : `${this.#num(active.length)} ${active.length === 1 ? 'city' : 'cities'} active in the past 7 days.`);
  }

  // --- New contributors ------------------------------------------------------------------------------------------

  /**
   * Fills one "New contributors" table (#6194): people whose first label or validation in any city falls in the
   * window, as the server ranked them (busiest first, capped) until a header is clicked.
   *
   * Each city in a row links to that person's admin page on that city's own deployment, since that is where their work
   * there can be reviewed. The Signed up cell falls back to the account's first visit, labeled as such, when no
   * registration time is recorded. Sorting reorders only the rows the server sent; it can't bring back people past
   * the cap, which the status line says.
   *
   * @param {'7d'|'30d'} windowKey - Which window's table to fill.
   */
  #renderNewContributors(windowKey) {
    const tbody = document.getElementById(`ac-new-${windowKey}-tbody`);
    if (!tbody) return;
    const statusId = `ac-new-${windowKey}-status`;
    const period = windowKey === '7d' ? 'past 7 days' : 'past 30 days';
    const block = this.#newContributors;
    if (!block) {
      // Null means cold or failed, and a failure can last past one retry, so the copy promises neither.
      tbody.innerHTML = '<tr><td colspan="7" class="dq-empty">New contributors aren\'t available yet. After a deploy '
        + 'they take a few minutes; reload to check again.</td></tr>';
      AdminShell.setText(statusId, '');
      return;
    }
    const win = block[windowKey === '7d' ? 'past_7_days' : 'past_30_days'] || { total: 0, contributors: [] };
    const people = win.contributors || [];
    // The list can be served from a cache up to two hours old, so say when it was measured, empty or not.
    const asOf = block.as_of ? `Counted ${AdminShell.relativeTime(block.as_of)}.` : '';
    if (!people.length) {
      tbody.innerHTML = `<tr><td colspan="7" class="dq-empty">No new contributors in the ${period}.</td></tr>`;
      AdminShell.setText(statusId, asOf);
      return;
    }
    const tableId = `ac-new-${windowKey}-table`;
    const state = this.#sortState[tableId];
    const rows = AcrossCitiesPage.#sortedPeople(people, state.key, state.dir);
    tbody.innerHTML = rows.map((p) => `
        <tr>
          <td>${util.escapeHTML(p.username)}</td>
          <td>${util.escapeHTML(p.role)}</td>
          <td>${this.#personCityLinks(p)}</td>
          <td class="ac-num ac-wrap">${AcrossCitiesPage.#signedUpCell(p)}</td>
          <td class="ac-num">${AcrossCitiesPage.#timeCell(p.first_contribution_at)}</td>
          <td class="ac-num">${this.#num(p.labels)}</td>
          <td class="ac-num">${this.#num(p.validations)}</td>
        </tr>`).join('');
    this.#markSortedHeader(tableId);
    const total = win.total ?? people.length;
    const count = total > people.length
      ? `Top ${this.#num(people.length)} of ${this.#num(total)} new contributors in the ${period}.`
      : `${this.#num(total)} new ${total === 1 ? 'contributor' : 'contributors'} in the ${period}.`;
    AdminShell.setText(statusId, asOf ? `${count} ${asOf}` : count);
  }

  /**
   * Sorts new contributors by one column. Dates compare as instants, names and roles by locale; the input order (the
   * server's busiest-first ranking) breaks ties, since `Array.prototype.sort` is stable.
   *
   * @param {Array<Record<string, any>>} people - One window's contributors.
   * @param {string} key - A `data-sort` key, or 'activity' for labels plus validations.
   * @param {string} dirStr - 'asc' or 'desc'.
   * @returns {Array<Record<string, any>>} A new sorted array; the input is not mutated.
   */
  static #sortedPeople(people, key, dirStr) {
    const dir = dirStr === 'asc' ? 1 : -1;
    const val = (p) => {
      if (key === 'activity') return (p.labels ?? 0) + (p.validations ?? 0);
      if (key === 'username' || key === 'role') return String(p[key] ?? '').toLowerCase();
      // The cell shows the first visit where no sign-up is recorded, so the sort reads what is shown.
      if (key === 'signed_up_at') return Date.parse(p.signed_up_at ?? p.first_visit_at) || 0;
      if (key === 'first_contribution_at') return Date.parse(p.first_contribution_at) || 0;
      return p[key] ?? 0;
    };
    return people.slice().sort((a, b) => {
      const va = val(a);
      const vb = val(b);
      if (typeof va === 'string' && typeof vb === 'string') return va.localeCompare(vb) * dir;
      if (va < vb) return -1 * dir;
      if (va > vb) return 1 * dir;
      return 0;
    });
  }

  /**
   * One person's cities, each a link to their admin page on that city's deployment. The accessible name starts with
   * the visible city name (WCAG 2.5.3) and says the link opens a new tab.
   *
   * @param {Record<string, any>} p - A new contributor, with its `cities`.
   * @returns {string} The links' markup, comma-separated; a city without a usable URL is plain text.
   */
  #personCityLinks(p) {
    return (p.cities || []).map((city) => {
      const name = city.city_name || city.city_id;
      const counts = `${this.#num(city.labels)} labels, ${this.#num(city.validations)} validations`;
      const href = AcrossCitiesPage.#adminUrl(city.url, p.username);
      if (!href) return `<span data-ps-tooltip="${util.escapeHTML(counts)}">${util.escapeHTML(name)}</span>`;
      const label = `${name}: ${p.username}'s admin page, ${counts} (opens in a new tab)`;
      return `<a href="${util.escapeHTML(href)}" target="_blank" rel="noopener" `
        + `aria-label="${util.escapeHTML(label)}" data-ps-tooltip="${util.escapeHTML(counts)}">`
        + `${util.escapeHTML(name)}</a>`;
    }).join(', ');
  }

  /**
   * A relative time with the exact one in the page's tooltip. Focusable, since the tooltip opens on focus as well as
   * hover, so keyboard users can read the exact time too.
   *
   * @param {?string} ts - An ISO timestamp.
   * @returns {string} A `<time>` element, or a muted dash when there is no timestamp.
   */
  static #timeCell(ts) {
    if (!ts) return '<span class="ac-muted">—</span>';
    const exact = new Date(ts).toLocaleString();
    return `<time datetime="${util.escapeHTML(ts)}" tabindex="0" data-ps-tooltip="${util.escapeHTML(exact)}">`
      + `${util.escapeHTML(AdminShell.relativeTime(ts))}</time>`;
  }

  /**
   * The Signed up cell: the registration time, or the account's first visit, labeled as such, where no registration
   * is recorded.
   *
   * @param {Record<string, any>} p - A new contributor.
   * @returns {string} The cell's contents.
   */
  static #signedUpCell(p) {
    if (p.signed_up_at) return AcrossCitiesPage.#timeCell(p.signed_up_at);
    if (!p.first_visit_at) return AcrossCitiesPage.#timeCell(null);
    // Each piece stays whole, so a narrow table drops "(first visit)" under the date rather than splitting either.
    return `<span class="ac-nowrap">${AcrossCitiesPage.#timeCell(p.first_visit_at)}</span> `
      + '<span class="ac-muted ac-nowrap">(first visit)</span>';
  }

  // --- Activity section -------------------------------------------------------------------------------------------

  #renderActivity() {
    const tbody = document.getElementById('ac-activity-tbody');
    if (!tbody) return;
    const state = this.#sortState['ac-activity-table'];
    const rows = this.#sortedCities(state.key, state.dir);
    tbody.innerHTML = rows.map((c) => {
      const last = c.last_activity
        ? util.escapeHTML(AdminShell.relativeTime(c.last_activity))
        : '<span class="ac-muted">never</span>';
      const spark = this.#sparkline((c.weekly_trend || []).map((w) => w.labels || 0));
      const flagged = c.lifecycle === 'stalled' || c.lifecycle === 'low_traction';
      return `
        <tr class="${flagged ? 'ac-row--flagged' : ''}">
          <td class="ac-td-city">${this.#cityLink(c)}</td>
          <td class="ac-num">${this.#num(c.labels_7d)} / ${this.#num(c.labels_30d)}</td>
          <td class="ac-num">${this.#num(c.validations_7d)} / ${this.#num(c.validations_30d)}</td>
          <td class="ac-num">${this.#num(c.audits_7d)} / ${this.#num(c.audits_30d)}</td>
          <td class="ac-num">${last}</td>
          <td class="ac-spark-cell">${spark}</td>
        </tr>`;
    }).join('');
    this.#markSortedHeader('ac-activity-table');
  }

  // --- Traffic section (Planning#8) -------------------------------------------------------------------------------

  /**
   * Fetches the GA traffic payload, joins it onto the scorecard rows as `c.traffic`, and renders the section. Any
   * failure — endpoint error, or a deployment where GA isn't configured (`available: false`) — collapses the section
   * to an "unavailable" note; the rest of the page is already rendered and untouched.
   */
  async #loadTraffic() {
    AdminShell.setText('ac-traffic-status', 'Loading traffic…');
    try {
      const data = await FetchWithRetry.fetchJsonWithRetry(this.#trafficUrl, {
        onWait: (_attempt, seconds) => {
          AdminShell.setText('ac-traffic-status', `Still waiting on Google Analytics; trying again in ${seconds} s…`);
        },
      });
      if (!data || data.available === false) {
        this.#setTrafficUnavailable();
        return;
      }
      const byCity = data.traffic_by_city || {};
      for (const c of this.#cities) c.traffic = byCity[c.city_id] || null;
      this.#trafficFailedCityIds = data.failed_city_ids || [];
      this.#trafficLoaded = true;
      this.#renderTraffic();
      this.#renderAttention(); // Traffic anomalies join the "needs attention" panel now that they're known.
    } catch (err) {
      console.error('Traffic load failed:', err);
      this.#setTrafficUnavailable();
    }
  }

  /** Collapses the Traffic section to a one-line note (GA unconfigured, unreachable, or mid-outage). */
  #setTrafficUnavailable() {
    const wrap = document.getElementById('ac-traffic-wrap');
    if (wrap) wrap.style.display = 'none';
    AdminShell.setText('ac-traffic-status', 'Traffic data unavailable.');
  }

  /** Fills the traffic table: one row per city with GA data, sessions-first, anomaly-flagged rows highlighted. */
  #renderTraffic() {
    const tbody = document.getElementById('ac-traffic-tbody');
    if (!tbody) return;
    // A header click can land while the fetch is still out; leave the loading note rather than painting "no data".
    if (!this.#trafficLoaded) return;
    const withTraffic = this.#cities.filter((c) => c.traffic);
    if (!withTraffic.length) {
      tbody.innerHTML = '<tr><td colspan="9" class="dq-empty">No traffic data to show.</td></tr>';
      AdminShell.setText('ac-traffic-status', '');
      return;
    }
    const state = this.#sortState['ac-traffic-table'];
    const rows = this.#sortedCities(state.key, state.dir, withTraffic);
    tbody.innerHTML = rows.map((c) => {
      const t = c.traffic;
      let chips = '';
      if (t.anomaly) {
        const meta = AcrossCitiesPage.#ANOMALY[t.anomaly] || { label: t.anomaly, sev: 'info' };
        chips = ` <span class="ac-chips"><span class="ac-chip ac-chip--${util.escapeHTML(meta.sev)}">`
          + `${util.escapeHTML(meta.label)}</span></span>`;
      }
      const engagementTitle = `${this.#num(t.engaged_sessions_7d)} of ${this.#num(t.sessions_7d)} sessions engaged`;
      const sinceTip = util.escapeHTML(AcrossCitiesPage.#gaSinceTip(t.ga_since));
      const weeks = t.weekly_sessions || [];
      // The sparkline is aria-hidden and carries no numbers, so the cell has to state them.
      const trendTip = weeks.length
        ? `Weekly sessions: latest ${this.#num(weeks[weeks.length - 1])}, `
        + `peak ${this.#num(Math.max(...weeks))}`
        : 'No weekly sessions to plot.';
      const mobileTitle = `${this.#pct(t.mobile_share_30d)} in the last 30 days, `
        + `vs ${this.#pct(t.mobile_share_all_time)} over all time`;
      return `
        <tr class="${t.anomaly ? 'ac-row--flagged' : ''}">
          <td class="ac-td-city">${this.#cityLink(c)}${chips}</td>
          ${this.#trafficCell(t.sessions_7d, t.sessions_prior_7d, 'sessions')}
          ${this.#trafficCell(t.active_users_7d, t.active_users_prior_7d, 'visitors')}
          <td class="ac-num" title="${engagementTitle}">${this.#pct(t.engagement_rate_7d)}</td>
          <td class="ac-num" title="${mobileTitle}">${this.#pct(t.mobile_share_30d)}</td>
          <td class="ac-num" tabindex="0" data-ps-tooltip="${sinceTip}">${this.#num(t.sessions_all_time)}</td>
          <td class="ac-num" data-ps-tooltip="${sinceTip}">${this.#num(t.visitors_all_time)}</td>
          <td class="ac-num" data-ps-tooltip="${sinceTip}">${this.#pct(t.mobile_share_all_time)}</td>
          <td class="ac-spark-cell" tabindex="0" data-ps-tooltip="${trendTip}">${this.#sparkline(weeks)}</td>
        </tr>`;
    }).join('');
    this.#markSortedHeader('ac-traffic-table');
    const total = this.#cities.length;
    const failed = this.#trafficFailedCityIds.length;
    const parts = [withTraffic.length < total
      ? `${this.#num(withTraffic.length)} of ${this.#num(total)} cities with traffic data.`
      : `${this.#num(withTraffic.length)} ${withTraffic.length === 1 ? 'city' : 'cities'}.`];
    // A city with no GA property is steady state; one the fetch couldn't reach is worth saying out loud.
    if (failed) parts.push(`${this.#num(failed)} could not be fetched this round.`);
    AdminShell.setText('ac-traffic-status', parts.join(' '));
  }

  /**
   * A traffic count cell: the trailing-7-day count with its week-over-week chip and both windows' raw counts as the
   * tooltip.
   *
   * @param {number} current - Trailing-7-day count.
   * @param {number} prior - Count for the 7 days before that.
   * @param {string} noun - What is being counted, for the tooltip: 'sessions' or 'visitors'.
   * @returns {string} The cell's markup.
   */
  #trafficCell(current, prior, noun) {
    const cur = current || 0;
    const pri = prior || 0;
    // A city with nothing in either window gets the bare zero, since "→ 0%" is noise.
    const d = (cur || pri) ? this.#deltaParts(cur, pri) : null;
    const delta = d
      ? `<span class="ac-cell-delta ac-cell-delta--${util.escapeHTML(d.dir)}">${util.escapeHTML(d.short)}</span>`
      : '';
    const title = `${this.#num(cur)} ${noun} in the last 7 days vs ${this.#num(pri)} in the 7 days before`;
    return `<td class="ac-num" title="${title}">${this.#num(cur)}${delta}</td>`;
  }

  /**
   * Explanation for a traffic anomaly, using the row's own sessions figure and the server's baseline. The baseline
   * window and median rule live in TrafficService; a second copy here would drift.
   *
   * @param {Record<string, any>} c - The city row, with its `traffic` payload attached.
   * @returns {string} A sentence naming both figures.
   */
  #trafficAnomalyReason(c) {
    const t = c.traffic;
    const dirText = t.anomaly === 'traffic_spike' ? 'up from' : 'down from';
    return `${this.#num(t.sessions_7d)} sessions in the last 7 days, `
      + `${dirText} a typical ${this.#num(Math.round(t.baseline_median ?? 0))}`;
  }

  // --- Contributors & effort section ------------------------------------------------------------------------------

  #renderEffort() {
    const tbody = document.getElementById('ac-effort-tbody');
    if (!tbody) return;
    const rows = this.#cities.slice().sort((a, b) => (b.num_labelers || 0) - (a.num_labelers || 0));
    tbody.innerHTML = rows.map((c) => {
      const out = (med, p90) => `${this.#num(Math.round(med || 0))} `
        + `<span class="ac-muted">· ${this.#num(Math.round(p90 || 0))}</span>`;
      const v10 = c.seconds_to_validate_10 > 0
        ? this.#duration(c.seconds_to_validate_10)
        : '<span class="ac-muted">—</span>';
      const l100 = c.seconds_per_100m !== null && c.seconds_per_100m !== undefined
        ? this.#duration(c.seconds_per_100m)
        : '<span class="ac-muted">—</span>';
      return `
        <tr>
          <td class="ac-td-city">${this.#cityLink(c)}</td>
          <td class="ac-num">${this.#num(c.num_labelers)}</td>
          <td class="ac-num">${out(c.labels_per_user_median, c.labels_per_user_p90)}</td>
          <td class="ac-num">${this.#num(c.num_validators)}</td>
          <td class="ac-num">${out(c.validations_per_user_median, c.validations_per_user_p90)}</td>
          <td class="ac-num">${v10}</td>
          <td class="ac-num">${l100}</td>
        </tr>`;
    }).join('');
  }

  // --- Data patterns section --------------------------------------------------------------------------------------

  /** Renders the label-type legend + one normalized stacked bar per city, so problem mixes compare directly. */
  #renderPatterns() {
    const host = document.getElementById('ac-patterns');
    const legendEl = document.getElementById('ac-patterns-legend');
    if (!host) return;

    // Only show label types that actually appear in at least one city, in canonical order.
    const present = util.misc.VALID_LABEL_TYPES
      .map((key) => [key, AcrossCitiesPage.#LABEL_TYPE_NAMES[key] || key])
      .filter(([key]) =>
        this.#cities.some((c) => c.by_label_type && c.by_label_type[key] && c.by_label_type[key].labels > 0));

    if (legendEl) {
      legendEl.innerHTML = present.map(([key, name]) => `
        <span class="ac-legend-item">
          <span class="ac-legend-swatch" style="background:${util.misc.getLabelColors(key)}"></span>
          ${util.escapeHTML(name)}
        </span>`).join('');
    }

    const rows = this.#cities.slice().sort((a, b) => (b.total_labels || 0) - (a.total_labels || 0));
    host.innerHTML = rows.map((c) => {
      const tips = [];
      const total = present.reduce((sum, [key]) =>
        sum + ((c.by_label_type && c.by_label_type[key] && c.by_label_type[key].labels) || 0), 0);
      let segments;
      if (total === 0) {
        segments = '<span class="ac-stack-empty">no labels</span>';
      } else {
        segments = present.map(([key, name]) => {
          const n = (c.by_label_type && c.by_label_type[key] && c.by_label_type[key].labels) || 0;
          if (n === 0) return '';
          const share = n / total;
          const tip = `${name}: ${this.#num(n)} (${this.#pct(share)})`;
          tips.push(tip);
          return `<span class="ac-stack-seg" data-ps-tooltip="${util.escapeHTML(tip)}"
            style="width:${(share * 100).toFixed(2)}%;background:${util.misc.getLabelColors(key)}"></span>`;
        }).join('');
      }
      return `
        <div class="ac-pattern-row">
          <div class="ac-pattern-city">
            ${this.#cityLink(c)} <span class="ac-muted">${this.#compact(c.total_labels)}</span>
          </div>
          <div class="ac-stack" role="img" aria-label="${util.escapeHTML(tips.join(', ') || 'No labels')}">
            ${segments}</div>
        </div>`;
    }).join('');
  }

  // --- Data quality section ---------------------------------------------------------------------------------------

  #renderQuality() {
    const tbody = document.getElementById('ac-quality-tbody');
    if (!tbody) return;
    const rows = this.#sortedCities('labels_validated_share', 'desc');
    tbody.innerHTML = rows.map((c) => {
      const agreeDenom = (c.validations_agree || 0) + (c.validations_disagree || 0);
      const agreeRate = agreeDenom > 0 ? c.validations_agree / agreeDenom : null;
      const contribDenom = (c.active_contributors || 0) + (c.low_quality_contributors || 0);
      const lowQShare = contribDenom > 0 ? c.low_quality_contributors / contribDenom : 0;
      const flagged = (c.anomalies || []).includes('high_disagreement');
      const vpl = c.validations_per_label || 0;
      const agreeCell = agreeRate === null ? '<span class="ac-muted">—</span>' : this.#pct(agreeRate);
      const valTitle = `${this.#num(c.total_validations)} validations / ${this.#num(c.total_labels)} labels`;
      const sevWith = this.#num(c.labels_with_severity);
      const sevElig = this.#num(c.labels_severity_eligible);
      const sevTitle = `${sevWith} of ${sevElig} severity-eligible labels`;
      const tagTitle = `${this.#num(c.labels_with_tags)} of ${this.#num(c.labels_tag_eligible)} tag-eligible labels`;
      const aiValTitle = `${this.#num(c.ai_validations)} of ${this.#num(c.total_validations)} validations`;
      const lowQTitle = `${this.#num(c.low_quality_contributors)} of ${this.#num(contribDenom)} contributors`;
      return `
        <tr class="${flagged ? 'ac-row--flagged' : ''}">
          <td class="ac-td-city">${this.#cityLink(c)}</td>
          <td class="ac-num" title="${this.#num(c.labels_validated)} of ${this.#num(c.total_labels)}">
            ${this.#pct(c.labels_validated_share)}</td>
          <td class="ac-num" title="${valTitle}"> ${vpl.toFixed(1)}</td>
          <td class="ac-num">${agreeCell}</td>
          <td class="ac-num" title="${sevTitle}"> ${this.#pct(c.severity_share)}</td>
          <td class="ac-num" title="${tagTitle}"> ${this.#pct(c.tags_share)}</td>
          <td class="ac-num" title="${this.#num(c.ai_labels)} of ${this.#num(c.total_labels)} labels">
            ${this.#pct(c.ai_label_share)}</td>
          <td class="ac-num" title="${aiValTitle}"> ${this.#pct(c.ai_validation_share)}</td>
          <td class="ac-num" title="${lowQTitle}"> ${this.#pct(lowQShare)}</td>
        </tr>`;
    }).join('');
  }

  // --- Stories section (#5543) -----------------------------------------------------------------------------------

  /**
   * Fills the Stories section: a one-line cross-city summary, then one row per city that has any stories, newest
   * first. Cities with none are summarized rather than listed, since most deployments have none. A city whose count
   * failed is reported as unavailable, and if every count failed the summary says so, so a failure never reads as zero.
   */
  #renderStories() {
    const summary = document.getElementById('ac-stories-summary');
    const tbody = document.getElementById('ac-stories-tbody');
    const wrap = document.getElementById('ac-stories-wrap');
    if (!summary || !tbody || !wrap) return;

    const known = this.#stories.filter((e) => e.counts);
    const unknown = this.#stories.length - known.length;
    const withStories = known.filter((e) => e.counts.total > 0)
      .sort((a, b) => Date.parse(b.counts.newest) - Date.parse(a.counts.newest));
    const total = withStories.reduce((sum, e) => sum + e.counts.total, 0);
    const cities = (n) => `${this.#num(n)} ${n === 1 ? 'city' : 'cities'}`;
    const unknownNote = unknown > 0 ? ` Counts unavailable for ${cities(unknown)}.` : '';
    wrap.hidden = withStories.length === 0;

    if (!known.length) {
      summary.textContent = unknown > 0 ? `Story counts unavailable for ${cities(unknown)}.` : 'No cities to count.';
      return;
    }
    if (!withStories.length) {
      const noneYet = known.length === 1
        ? 'The one city counted has no stories yet.'
        : `None of the ${cities(known.length)} counted has stories yet.`;
      summary.textContent = `${noneYet}${unknownNote}`;
      return;
    }
    const none = known.length - withStories.length;
    const noneNote = none > 0 ? `; ${cities(none)} ${none === 1 ? 'has' : 'have'} none` : '';
    summary.innerHTML = `<strong>${this.#num(total)}</strong> ${total === 1 ? 'story' : 'stories'} in `
      + `<strong>${cities(withStories.length)}</strong>${noneNote}.${unknownNote}`;
    tbody.innerHTML = withStories.map((e) => {
      const st = e.counts;
      const name = util.escapeHTML(e.city_name || e.city_id);
      const href = this.#storiesHref(e);
      const link = href && `<a href="${util.escapeHTML(href)}" target="_blank" rel="noopener">${name}</a>`;
      const cityCell = link || name;
      // total > 0 guarantees a newest date.
      const newest = new Date(st.newest).toLocaleDateString(undefined, util.SHORT_DATE);
      return `
        <tr>
          <td class="ac-td-city">${cityCell}</td>
          <td class="ac-num">${this.#num(st.total)}</td>
          <td class="ac-num">${this.#num(st.hidden)}</td>
          <td class="ac-num">${this.#num(st.with_photo)}</td>
          <td class="ac-num">${this.#num(st.last_7d)}</td>
          <td class="ac-num">${this.#num(st.last_30d)}</td>
          <td>${util.escapeHTML(newest)}</td>
        </tr>`;
    }).join('');
  }

  /**
   * The city's own Stories admin page, where Hide and Delete work; null when the city has no URL.
   *
   * @param {{url?: string}} c - One city's entry in the stories list.
   * @returns {string|null} Absolute URL of that city's Stories page, or null without a city URL.
   */
  #storiesHref(c) {
    if (!c.url || !this.#storiesPath) return null;
    return `${c.url.replace(/\/$/, '')}${this.#storiesPath}`;
  }

  // --- Engagement funnel (#288) -----------------------------------------------------------------------------------

  /** Wires the window selector (refetches) and the breakdown toggle (re-renders from cached data). */
  #wireFunnelControls() {
    const win = document.getElementById('ac-funnel-window');
    if (win) {
      win.querySelectorAll('.ac-toggle-btn').forEach((btn) => btn.addEventListener('click', () => {
        if (this.#funnelWindow === btn.dataset.window) return;
        this.#funnelWindow = btn.dataset.window;
        this.#markFunnelWindow(this.#funnelWindow);
        this.#loadFunnels();
      }));
    }
    const dim = document.getElementById('ac-funnel-dim');
    if (dim) {
      dim.querySelectorAll('.ac-toggle-btn').forEach((btn) => btn.addEventListener('click', () => {
        if (this.#funnelDim === btn.dataset.dim) return;
        this.#funnelDim = btn.dataset.dim;
        dim.querySelectorAll('.ac-toggle-btn').forEach((b) => b.classList.toggle('is-active', b === btn));
        this.#renderFunnels();
      }));
    }
  }

  /** @param {string} timeWindow - The `data-window` of the button to mark active. */
  #markFunnelWindow(timeWindow) {
    document.querySelectorAll('#ac-funnel-window .ac-toggle-btn')
      .forEach((b) => b.classList.toggle('is-active', b.dataset.window === timeWindow));
  }

  /**
   * Fetches and renders the funnels for the current window. A stale response is dropped and a failure puts the
   * highlight back on the shown window, so a button never labels another window's numbers. An answer that beat Google
   * Analytics is shown as is, and redrawn once the visitors are ready.
   */
  async #loadFunnels() {
    const timeWindow = this.#funnelWindow;
    const fetchFunnels = () => util.fetchJson(`${this.#funnelsUrl}?window=${encodeURIComponent(timeWindow)}`);
    const show = (data) => {
      this.#funnels = (data && data.funnels) || {};
      this.#shownFunnelWindow = timeWindow;
      this.#renderFunnels();
    };
    AdminShell.setText('ac-funnel-status', 'Loading funnels…');
    try {
      const data = await fetchFunnels();
      if (timeWindow !== this.#funnelWindow) return;
      show(data);
      if (data && data.ga_pending) {
        settledFunnels(fetchFunnels, () => timeWindow === this.#funnelWindow)
          .then((settled) => settled && show(settled));
      }
    } catch (err) {
      if (timeWindow !== this.#funnelWindow) return;
      console.error('Funnel load failed:', err);
      this.#funnelWindow = this.#shownFunnelWindow;
      this.#markFunnelWindow(this.#shownFunnelWindow);
      AdminShell.setText('ac-funnel-status', 'Could not load funnel data.');
    }
  }

  /** Renders each funnel (mapping, contribution) as its own block for the active breakdown dimension. */
  #renderFunnels() {
    const host = document.getElementById('ac-funnels');
    if (!host) return;
    const segs = AcrossCitiesPage.#FUNNEL_DIMS[this.#funnelDim];
    const types = AcrossCitiesPage.#FUNNEL_ORDER.filter((t) => this.#funnels[t]);
    host.innerHTML = types.map((t) => this.#funnelBlock(t, this.#funnels[t], segs)).join('');
    const n = types.reduce((max, t) => Math.max(max, (this.#funnels[t].cities || []).length), 0);
    AdminShell.setText(
      'ac-funnel-status', n ? `${n} ${n === 1 ? 'city' : 'cities'} with funnel data.` : 'No funnel data yet.',
    );
  }

  /**
   * One funnel block: heading + description, the comparison table, and the per-city small-multiples.
   * @param {string} funnelType  - 'mapping' | 'contribution'.
   * @param {{steps: string[], cities: Array<Record<string, any>>}} funnel  - The funnel's step keys and per-city rows.
   * @param {{key: string, label: string}[]} segs  - Segments to show for the active dimension.
   * @returns {string} The block's HTML.
   */
  #funnelBlock(funnelType, funnel, segs) {
    const meta = AcrossCitiesPage.#FUNNEL_META[funnelType];
    const steps = funnel.steps || [];
    const cities = funnel.cities || [];
    return `
      <div class="ac-funnel-block">
        <h3 class="ac-funnel-block-title">${util.escapeHTML(meta.title)}</h3>
        <p class="ac-note">${util.escapeHTML(meta.desc)}</p>
        <div class="ac-table-wrap">${this.#funnelTableHtml(steps, cities, segs)}</div>
        <div class="ac-funnel-grid">${this.#funnelBarsHtml(steps, cities, segs)}</div>
      </div>`;
  }

  /**
   * The comparison table for one funnel: one row per (city, segment), sorted by overall conversion. Step columns are
   * driven by the funnel's `steps` order; each cell carries the count and (past the first step) its drop-off.
   * @returns {string} The `<table>` HTML.
   */
  #funnelTableHtml(steps, cities, segs) {
    const labels = AcrossCitiesPage.#FUNNEL_STEP_LABELS;
    const multi = segs.length > 1;
    // GA can't be split the way the breakdowns are; and with GA off everywhere the column would be all dashes.
    const showGa = this.#funnelDim === 'all' && cities.some((c) => c.ga_visitors);
    const stepLabel = (k) => (labels[k] || { full: k }).full;
    const gaTip = 'First-time visitors per Google Analytics in this window. A separate count from the accounts: GA '
      + 'counts browsers and skips most bots.';
    const head = [
      '<tr>',
      '<th class="ac-th-text">City</th>',
      multi ? '<th class="ac-th-text">Group</th>' : '',
      showGa ? `<th tabindex="0" data-ps-tooltip="${gaTip}">GA visitors</th>` : '',
      ...steps.map((k) => {
        const l = labels[k] || { full: k, short: k };
        const short = util.escapeHTML(l.short);
        // A card that only repeats the header would be a tab stop with nothing to say.
        if (l.full === l.short) return `<th>${short}</th>`;
        return `<th tabindex="0" data-ps-tooltip="${util.escapeHTML(l.full)}">${short}</th>`;
      }),
      '<th tabindex="0" data-ps-tooltip="Final step as a share of step 1">Overall</th></tr>',
    ].join('');

    const rows = [];
    for (const c of cities) {
      for (const seg of segs) {
        const d = c[seg.key];
        if (d) rows.push({ c, seg, d });
      }
    }
    rows.sort((a, b) => (b.d.overall_conversion || 0) - (a.d.overall_conversion || 0));

    let body;
    if (!rows.length) {
      const span = steps.length + 2 + (multi ? 1 : 0) + (showGa ? 1 : 0);
      body = `<tr><td colspan="${span}" class="dq-empty">No funnel data to show.</td></tr>`;
    } else {
      body = rows.map(({ c, seg, d }) => {
        const stepCells = d.steps.map((v, i) => {
          const title = i === 0
            ? `${this.#num(v)} accounts`
            : `${this.#num(v)} — ${this.#pct(d.step_conversion[i])} of previous step`;
          return `<td class="ac-num" title="${title}">${this.#compact(v)}</td>`;
        }).join('');
        const ga = c.ga_visitors;
        const gaTitle = ga ? util.escapeHTML(funnelVisitorsText(ga, stepLabel)) : '';
        const gaCell = ga
          ? `<td class="ac-num" title="${gaTitle}">${this.#compact(ga.count)}</td>`
          : '<td class="ac-num">—</td>';
        return [
          '<tr>',
          `<td class="ac-td-city">${this.#cityLink(c)}</td>`,
          multi ? `<td>${util.escapeHTML(seg.label)}</td>` : '',
          showGa ? gaCell : '',
          stepCells,
          `<td class="ac-num">${this.#pct(d.overall_conversion)}</td>`,
          '</tr>',
        ].join('');
      }).join('');
    }
    return `<table class="ps-table ps-table--compact ac-table"><thead>${head}</thead><tbody>${body}</tbody></table>`;
  }

  /**
   * Per-city small-multiples for one funnel: a horizontal funnel of bars, each normalized to that segment's step 1
   * (= 100%) and labeled with the count and (past the first step) the drop-off. Cities are ordered by overall traffic.
   * @returns {string} The concatenated panel HTML.
   */
  #funnelBarsHtml(steps, cities, segs) {
    if (!cities.length || !steps.length) return '';
    const ordered = cities.slice().sort((a, b) => ((b.all && b.all.steps[0]) || 0) - ((a.all && a.all.steps[0]) || 0));
    return ordered.map((c) => this.#funnelPanel(steps, c, segs)).join('');
  }

  /** Builds one city's funnel panel for the given steps (title, optional legend, and the step bars). */
  #funnelPanel(steps, c, segs) {
    const labels = AcrossCitiesPage.#FUNNEL_STEP_LABELS;
    const palette = AcrossCitiesPage.#FUNNEL_SEG_COLORS;
    const legendItems = segs.map((s, i) =>
      `<span class="ac-funnel-legend-item">`
      + `<span class="ac-funnel-swatch" style="background:${palette[i]}"></span>`
      + `${util.escapeHTML(s.label)}</span>`).join('');
    const legend = segs.length > 1 ? `<div class="ac-funnel-legend">${legendItems}</div>` : '';
    const stepRows = steps.map((k, i) => {
      const full = (labels[k] || { full: k }).full;
      const bars = segs.map((s, si) => {
        const d = c[s.key];
        const v = d ? d.steps[i] : 0;
        const base = d && d.steps[0] > 0 ? d.steps[0] : 0;
        const width = base > 0 ? (v / base) * 100 : 0;
        const conv = d ? d.step_conversion[i] : 0;
        const valText = i === 0 ? this.#compact(v) : `${this.#compact(v)} · ${this.#pct(conv)}`;
        const tip = i === 0
          ? `${full}: ${this.#num(v)} accounts`
          : `${full}: ${this.#num(v)} — ${this.#pct(conv)} of previous step`;
        return `<div class="ac-funnel-bar" data-ps-tooltip="${util.escapeHTML(tip)}">`
          + `<span class="ac-funnel-bar-fill" `
          + `style="width:${width.toFixed(1)}%;background:${palette[si]}"></span>`
          + `<span class="ac-funnel-bar-val">${valText}</span></div>`;
      }).join('');
      return `<div class="ac-funnel-step"><div class="ac-funnel-step-label">${util.escapeHTML(full)}</div>`
        + `<div class="ac-funnel-bars">${bars}</div></div>`;
    }).join('');
    const stepLabel = (k) => (labels[k] || { full: k }).full;
    const visitors = this.#funnelDim === 'all' ? funnelVisitorsRowHtml(c.ga_visitors, stepLabel) : '';
    return `<div class="ac-funnel-panel"><div class="ac-funnel-panel-title">${this.#cityLink(c)}</div>`
      + `${legend}${visitors}${stepRows}</div>`;
  }

  // --- Hover breakdown cards --------------------------------------------------------------------------------------

  /**
   * One "name — value" line of a hover card.
   *
   * @param {string} label - Already-escaped line label.
   * @param {string} value - Already-escaped value, set at the right edge.
   * @param {boolean} [muted=false] - True for the AI and anonymous lines, which qualify the human counts above them.
   * @param {string} [rowKey] - Names this row so a card can emphasize it via its own `data-emph`, which is what lets
   *   the three per-day charts share one built card and each still lean on the line it draws.
   * @returns {string} The line's markup.
   */
  static #tipRow(label, value, muted = false, rowKey = null) {
    const mod = muted ? ' ac-tip-row--ai' : '';
    const key = rowKey ? ` data-tip-row="${rowKey}"` : '';
    return `<div class="ac-tip-row${mod}"${key}><span>${label}</span>`
      + `<span class="ac-tip-num">${value}</span></div>`;
  }

  /**
   * A section heading inside a hover card.
   *
   * @param {string} text - Already-escaped heading text.
   * @returns {string} The heading's markup.
   */
  static #tipHead(text) {
    return `<div class="ac-tip-head">${text}</div>`;
  }

  /**
   * One city of a person's day, as the endpoint sends it under `contributor_list[].cities` (#5495).
   *
   * @typedef {{city_id: string, city_name: string, url: ?string, labels: number, validations: number}} TipCity
   */

  /**
   * The named-contributor lines of a hover card: one person per line, their labels and validations at the right, and
   * — on a cross-city card — where they did that work, muted, right after their name ("DW · St. Louis", #5495).
   *
   * Usernames are user-supplied and these cards render as HTML, so every name is escaped here rather than at the call
   * sites — one place to get right. AI accounts keep their line but are marked, so a card that looks like a busy week
   * can't hide that a pipeline produced it.
   *
   * Each name links to that person's admin page, and each city beside it to their admin page on that city. A person's
   * work lives on one deployment per city, so the link has to name a city; a cross-city name links to the city where
   * they did the most. The links only become usable once the card is pinned (psTooltip), since a hover card lets the
   * pointer pass straight through it.
   *
   * @param {Array<{username: string, kind: string, labels: number, validations: number, cities?: TipCity[]}>} people
   *   - Sorted, busiest first. Already filtered to nameable accounts by the endpoint. `cities` is busiest first too.
   * @param {number} limit - How many lines to draw before collapsing the rest into a "+N more" line.
   * @param {number} total - How many contributors the endpoint's list was drawn from before it capped it. The "+N more"
   *   count must come from this and not from `people.length`, which is bounded by that cap and would silently
   *   understate a busy day by an unlimited amount.
   * @param {?string} [cityUrl] - The deployment every one of these people worked on, for a single-city card whose
   *   entries carry no `cities` of their own.
   * @returns {string} The lines' markup, empty when nobody qualifies.
   */
  #tipPeople(people, limit, total, cityUrl = null) {
    if (!people.length) return '';
    const shown = people.slice(0, limit).map((p) => {
      const cities = p.cities || [];
      const name = p.username ? util.escapeHTML(p.username) : 'unknown user';
      const href = p.username ? AcrossCitiesPage.#adminUrl(cityUrl ?? cities[0]?.url, p.username) : null;
      const linked = href ? this.#tipLink(href, name) : name;
      const tag = p.kind === 'ai' ? '<span class="ac-tip-tag">AI</span>' : '';
      const where = this.#tipCitiesInline(p.username, cities);
      const counts = `${this.#num(p.labels)} · ${this.#num(p.validations)}`;
      return AcrossCitiesPage.#tipRow(`${linked}${tag}${where}`, counts);
    }).join('');
    const rest = Math.max(0, (total ?? people.length) - Math.min(limit, people.length));
    return rest > 0 ? `${shown}<div class="ac-tip-more">+ ${this.#num(rest)} more</div>` : shown;
  }

  /**
   * The muted "· St. Louis" after a person's name in a cross-city card (#5495): where they did the work their line
   * counts. Inline rather than on a line of its own so the list stays one row per person. Someone split across cities
   * gets each city named, busiest first; each city's share of their numbers is in its link's hover title, since
   * inlining the per-city figures would crowd the row's own. A lone city stays plain text: its link would lead exactly
   * where the name already does, one more Tab stop for nothing.
   *
   * @param {string} username - Whose cities these are, for the per-city admin links.
   * @param {TipCity[]} cities - Busiest first.
   * @returns {string} The markup, empty when there are no cities to name.
   */
  #tipCitiesInline(username, cities) {
    if (!cities.length) return '';
    const MAX_CITIES = 2; // An AI account can touch dozens of cities in a day; inline, more than two crowds the row.
    const parts = cities.slice(0, MAX_CITIES).map((c) => {
      const name = util.escapeHTML(c.city_name || c.city_id);
      if (cities.length === 1) return name;
      const href = username ? AcrossCitiesPage.#adminUrl(c.url, username) : null;
      const share = `${this.#num(c.labels)} labels · ${this.#num(c.validations)} validations`;
      return href ? this.#tipLink(href, name, share) : name;
    });
    const more = cities.length > MAX_CITIES ? ` +${this.#num(cities.length - MAX_CITIES)}` : '';
    return `<span class="ac-tip-where"> · ${parts.join(', ')}${more}</span>`;
  }

  /**
   * A link inside a hover card. Opens in a new tab: it usually leads to another city's deployment, and replacing this
   * page would throw away the pinned card and the week being read.
   *
   * @param {string} href - The target URL; escaped here.
   * @param {string} text - Already-escaped link text.
   * @param {?string} [title] - Plain-text hover title; escaped here.
   * @returns {string} The link's markup.
   */
  #tipLink(href, text, title = null) {
    this.#tipLinkCount += 1;
    const t = title ? ` title="${util.escapeHTML(title)}"` : '';
    return `<a class="ac-tip-link" href="${util.escapeHTML(href)}"${t} target="_blank" rel="noopener">`
      + `${text}</a>`;
  }

  /**
   * An admin page on a city's own deployment: its dashboard, or one user's page when a username is given. Every city
   * runs as its own app, so an admin page for work done in Chicago only exists on Chicago's server.
   *
   * @param {?string} cityUrl - The city's landing-page URL, as the endpoint sends it.
   * @param {string} [username] - The user whose admin page to open; omitted for the city's admin dashboard.
   * @returns {?string} The absolute URL, or null when the city has no usable URL.
   * @example
   * AcrossCitiesPage.#adminUrl('https://sidewalk-sea.cs.washington.edu', 'a b'); // → '…/admin/user/a%20b'
   */
  static #adminUrl(cityUrl, username) {
    if (!cityUrl) return null;
    const path = username ? `/admin/user/${encodeURIComponent(username)}` : '/admin';
    try {
      return new URL(path, cityUrl).href;
    } catch {
      return null; // A malformed configured URL leaves the name as plain text rather than breaking the card.
    }
  }

  /**
   * The footer on a card that has links, saying how to reach them. Hidden by CSS once the card is pinned.
   *
   * @returns {string} The hint's markup.
   */
  static #tipPinHint() {
    return '<div class="ac-tip-hint">Click or press Enter to pin, then follow a link.</div>';
  }

  /**
   * The hover card for one day's bar: the day's whole picture rather than the one number the bar draws — all three
   * volumes, what AI contributed, which cities were busiest, and who was active (#4931).
   *
   * The card body is built once per day and cached: all three charts show the same day the same way, differing only in
   * which line they lean on, and that is a `data-emph` on the card root the CSS keys off — so hovering three charts
   * costs one card, and the three can't drift apart in content.
   *
   * @param {Record<string, any>} d - A `over_time_daily` entry.
   * @param {string} emphasisKey - The `over_time_daily` key the hovered chart draws ('labels', 'validations',
   *   'contributors'), whose line the card leans on.
   * @returns {string} The card's markup.
   */
  #dayTipHtml(d, emphasisKey) {
    let card = this.#dayTipCards.get(d.day);
    if (card === undefined) {
      card = this.#buildDayTip(d);
      this.#dayTipCards.set(d.day, card);
    }
    return card.replace('data-emph=""', `data-emph="${util.escapeHTML(emphasisKey)}"`);
  }

  /**
   * Builds one day's hover card, with an empty `data-emph` for [[#dayTipHtml]] to fill in per chart.
   *
   * @param {Record<string, any>} d - A `over_time_daily` entry.
   * @returns {string} The card's markup.
   */
  #buildDayTip(d) {
    this.#tipLinkCount = 0; // Counted per card, so the pin hint only goes on a card that has links to pin for.
    const title = `<div class="ac-tip-title">${util.escapeHTML(AcrossCitiesPage.#longDate(d.day))}</div>`;
    // A day with no human work can still have plenty to report — the AI pipeline runs on its own schedule — so the
    // quiet case is "nothing at all happened", not "the bar this chart draws is zero".
    const quiet = !d.labels && !d.validations && !d.contributors && !d.anon_sessions
      && !d.ai_labels && !d.ai_validations;
    if (quiet) return `<div class="ac-tip" data-emph="">${title}<div class="ac-tip-more">No activity.</div></div>`;

    let out = title
      + AcrossCitiesPage.#tipRow('Labels', this.#num(d.labels), false, 'labels')
      + AcrossCitiesPage.#tipRow('Validations', this.#num(d.validations), false, 'validations')
      + AcrossCitiesPage.#tipRow('Contributors', this.#num(d.contributors), false, 'contributors');
    if (d.anon_sessions) {
      out += AcrossCitiesPage.#tipRow('Anonymous sessions', this.#num(d.anon_sessions), true);
    }
    if (d.ai_labels) out += AcrossCitiesPage.#tipRow('AI labels', this.#num(d.ai_labels), true);
    if (d.ai_validations) out += AcrossCitiesPage.#tipRow('AI validations', this.#num(d.ai_validations), true);

    const cities = d.top_cities || [];
    if (cities.length) {
      // Cities carry the same "labels · validations" pair as the contributor lines below rather than one combined
      // total: a lone number under a "busiest" heading reads as whichever row above it happens to match that day.
      out += AcrossCitiesPage.#tipHead('Busiest cities (labels · validations)');
      out += cities.map((city) => {
        const name = util.escapeHTML(city.city_name || city.city_id);
        const href = AcrossCitiesPage.#adminUrl(city.url);
        return AcrossCitiesPage.#tipRow(
          href ? this.#tipLink(href, name) : name,
          `${this.#num(city.labels || 0)} · ${this.#num(city.validations || 0)}`,
        );
      }).join('');
    }

    const people = (d.contributor_list || []).map((c) => ({
      username: c.username, kind: c.kind, labels: c.labels || 0, validations: c.validations || 0,
      cities: c.cities || [],
    }));
    if (people.length) {
      out += AcrossCitiesPage.#tipHead('Who was active (labels · validations)');
      out += this.#tipPeople(people, 5, d.contributor_total);
    }
    if (this.#tipLinkCount > 0) out += AcrossCitiesPage.#tipPinHint();
    return `<div class="ac-tip" data-emph="">${out}</div>`;
  }

  /**
   * The hover card for one "Most active cities" cell: both windows' raw counts behind the delta chip, the AI output
   * beside them, and the people the count is made of — ranked by whichever kind of work the column is about (#4931).
   *
   * @param {Record<string, any>} city - The scorecard row, carrying `activity_window`.
   * @param {string} metric - 'activity' | 'labels' | 'validations' | 'contributors'.
   * @returns {string} The card's markup.
   */
  #cityTipHtml(city, metric) {
    this.#tipLinkCount = 0; // Counted per card, so the pin hint only goes on a card that has links to pin for.
    const w = city.activity_window;
    const { current, prior, ai } = this.#metricCounts(w, metric);
    const heading = { labels: 'labels', validations: 'validations', contributors: 'contributors' }[metric]
      ?? 'labels + validations';
    const title = `${util.escapeHTML(city.city_name || city.city_id)} · ${util.escapeHTML(heading)}`;
    let out = `<div class="ac-tip-title">${title}</div>`;
    out += AcrossCitiesPage.#tipRow('Last 7 days', this.#num(current));
    out += AcrossCitiesPage.#tipRow('7 days before', this.#num(prior));
    if (metric === 'contributors' && w.anon_sessions_7d) {
      out += AcrossCitiesPage.#tipRow('Anonymous sessions', this.#num(w.anon_sessions_7d), true);
    }
    if (ai) {
      out += AcrossCitiesPage.#tipRow(metric === 'contributors' ? 'AI accounts' : 'By AI', this.#num(ai), true);
    }

    // The Labels and Validations columns each rank people by the work that column is about; a top labeler and a top
    // validator are usually different people, and a single "busiest overall" list would bury one of them.
    const all = (w.contributors || []).map((c) => ({
      username: c.username, kind: c.kind, labels: c.labels_7d || 0, validations: c.validations_7d || 0,
    }));
    const rank = { labels: (p) => p.labels, validations: (p) => p.validations }[metric]
      ?? ((p) => p.labels + p.validations);
    // The rows above this list count people only, with AI reported separately, so the list has to be on that basis too.
    // Ranked together, one pipeline account sorts above every person and reads as the top contributor to a number it is
    // explicitly excluded from — so AI lines sit after the people, not among them.
    const ranked = all.filter((p) => rank(p) > 0).sort((a, b) => rank(b) - rank(a));
    const people = ranked.filter((p) => p.kind !== 'ai');
    const agents = ranked.filter((p) => p.kind === 'ai');
    if (people.length || agents.length) {
      const head = { labels: 'Top labelers', validations: 'Top validators' }[metric] ?? 'Contributors';
      out += AcrossCitiesPage.#tipHead(`${head} (labels · validations)`);
      // `contributor_total` counts AI alongside people, so discount the agents listed below to keep "+N more" about
      // the people this list is ranking.
      const peopleTotal = Math.max(people.length, (w.contributor_total ?? people.length) - agents.length);
      out += this.#tipPeople(people, 5, peopleTotal, city.url);
      out += this.#tipPeople(agents, agents.length, agents.length, city.url);
    }
    if (this.#tipLinkCount > 0) out += AcrossCitiesPage.#tipPinHint();
    return `<div class="ac-tip">${out}</div>`;
  }

  // --- Shared cell builders ---------------------------------------------------------------------------------------

  #cityLink(c) {
    const name = util.escapeHTML(c.city_name || c.city_id);
    return c.url ? `<a href="${util.escapeHTML(c.url)}" target="_blank" rel="noopener">${name}</a>` : name;
  }

  #coverageBar(coverage) {
    const pct = Math.round((coverage || 0) * 100);
    return `<div class="ac-bar" data-ps-tooltip="${pct}% audited">`
      + `<span class="ac-bar-fill" style="width:${pct}%"></span>`
      + `<span class="ac-bar-label">${pct}%</span></div>`;
  }

  /** A tiny inline-SVG sparkline for a row cell (no axes/labels). */
  #sparkline(values) {
    if (!values || !values.length) return '';
    const W = 90;
    const H = 22;
    const pad = 2;
    const max = Math.max(1, ...values);
    const n = values.length;
    const x = (i) => pad + (n === 1 ? (W - 2 * pad) / 2 : (i / (n - 1)) * (W - 2 * pad));
    const y = (v) => pad + (1 - v / max) * (H - 2 * pad);
    const d = values.map((v, i) => `${i === 0 ? 'M' : 'L'}${x(i).toFixed(1)},${y(v).toFixed(1)}`).join(' ');
    return `<svg class="ac-spark" viewBox="0 0 ${W} ${H}" preserveAspectRatio="none" aria-hidden="true">`
      + `<path d="${d}" fill="none" stroke="currentColor" stroke-width="1.5"/></svg>`;
  }

  // --- Helpers ----------------------------------------------------------------------------------------------------

  #setHtml(id, html) {
    const el = document.getElementById(id);
    if (el) el.innerHTML = html;
  }

  /** Full number with thousands separators ("1,234,567"). */
  #num(n) {
    return (n ?? 0).toLocaleString();
  }

  /** Compact number ("1.2M", "317k", "842"). */
  #compact(n) {
    const v = n ?? 0;
    // From 999,500 up, the "k" form would round to "1000k".
    if (v >= 999_500) return `${(v / 1e6).toFixed(1).replace(/\.0$/, '')}M`;
    if (v >= 1e4) return `${Math.round(v / 1e3)}k`;
    return v.toLocaleString();
  }

  /**
   * @param {?number} km - A distance in km.
   * @returns {string} The bare number in the reader's unit, with one decimal under 100 ("0.4", "12.7", "1,240").
   */
  #km(km) {
    const v = km ?? 0;
    return util.longDistanceToString(v, util.metersToLongDistance(v * 1000) < 100 ? 1 : 0, false);
  }

  /** Percentage with no decimals ("47%"). */
  #pct(fraction) {
    return `${Math.round((fraction || 0) * 100)}%`;
  }

  /** Human duration from seconds ("8s", "2.4 min", "1.3 h"). */
  #duration(seconds) {
    const s = seconds || 0;
    // Each cutoff sits where the smaller unit would round up to the next one ("60s", "60.0 min").
    if (s < 59.5) return `${Math.round(s)}s`;
    if (s < 3597) return `${(s / 60).toFixed(1)} min`;
    return `${(s / 3600).toFixed(1)} h`;
  }

  /**
   * Tooltip for the all-time cells: GA4 holds each property only from its creation date, so the figures have to say
   * what window they actually cover.
   *
   * @param {string} [isoDate] - The property's first day with data, as `YYYY-MM-DD`.
   * @returns {string} A sentence for the cell's tooltip.
   */
  static #gaSinceTip(isoDate) {
    if (!isoDate) return 'Covers this property\'s whole GA4 history.';
    const d = util.parseDate(isoDate);
    if (isNaN(d.getTime())) return 'Covers this property\'s whole GA4 history.';
    const when = d.toLocaleDateString(undefined, util.SHORT_DATE);
    return `GA4 data starts ${when}; earlier traffic isn't counted.`;
  }

  /** "Jun 9"-style short date from an ISO date string. */
  static #shortDate(iso) {
    const d = util.parseDate(iso);
    if (isNaN(d.getTime())) return iso;
    return d.toLocaleDateString(undefined, { month: 'short', day: 'numeric' });
  }

  /**
   * Formats a per-day average: one decimal below 10, where a whole number would hide most of the signal (2.4
   * contributors a day is not 2), and a rounded whole number with thousands separators above it.
   *
   * @param {number} v - The average.
   * @returns {string} e.g. "2.4", "1,240".
   * @example AcrossCitiesPage.#perDay(1239.6) // "1,240"
   */
  static #perDay(v) {
    return v < 10
      ? v.toLocaleString(undefined, { minimumFractionDigits: 1, maximumFractionDigits: 1 })
      : Math.round(v).toLocaleString();
  }

  /** "Oct 4, 2026"-style date from an ISO date string, for a span that can cross a year boundary. */
  static #shortDateYearFull(iso) {
    const d = util.parseDate(iso);
    if (isNaN(d.getTime())) return iso;
    return d.toLocaleDateString(undefined, { month: 'short', day: 'numeric', year: 'numeric' });
  }

  /** "Jun '19"-style month + year from an ISO date string, for multi-year x-axes. */
  static #shortDateYear(iso) {
    const d = util.parseDate(iso);
    if (isNaN(d.getTime())) return iso;
    return `${d.toLocaleDateString(undefined, { month: 'short' })} '${String(d.getFullYear()).slice(-2)}`;
  }

  /** "Thu, Jun 9"-style weekday + date from an ISO date string, for hover cards that have room to be unambiguous. */
  static #longDate(iso) {
    const d = util.parseDate(iso);
    if (isNaN(d.getTime())) return iso;
    return d.toLocaleDateString(undefined, { weekday: 'short', month: 'short', day: 'numeric' });
  }

  /** "Thu"-style short weekday from an ISO date string. */
  static #weekday(iso) {
    const d = util.parseDate(iso);
    if (isNaN(d.getTime())) return iso;
    return d.toLocaleDateString(undefined, { weekday: 'short' });
  }
}
