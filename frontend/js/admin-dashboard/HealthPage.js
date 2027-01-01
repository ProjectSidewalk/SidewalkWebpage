/**
 * Owner-only Health dashboard page (#4561).
 *
 * Polls /adminapi/dbHealth and renders the current database & application operational-health signals — blocking
 * locks, idle-in-transaction sessions, stuck evolutions, table bloat, connection pressure, and pano-backup coverage —
 * and /adminapi/fleetHealth for every city instance's build and liveness (#4548). All status colors come from
 * server-provided thresholds (never hard-coded here). Admin-only surface, English only.
 */

import { util } from '../common/utilities.js';
import { AdminShell } from './AdminShell.js';

export class HealthPage {
  #healthUrl;
  #fleetUrl;
  #pollMs;
  #fleetLoading = false;
  #fleetHtml = null; // Last fleet table drawn, so a poll with nothing new leaves the focused link alone.
  #thresholds = null;
  #loading = false;
  #lastUpdatedMs = null;
  #panosHtml = null; // Last pano markup drawn, so a poll with nothing new leaves the focusable cards alone.

  /**
   * @param {object} opts
   * @param {string} opts.healthUrl - URL of the JSON health endpoint.
   * @param {string} [opts.fleetUrl] - URL of the fleet endpoint; the panel stays empty without one.
   * @param {number} [opts.pollSeconds=20] - Refresh interval in seconds.
   */
  constructor(opts) {
    this.#healthUrl = opts.healthUrl;
    this.#fleetUrl = opts.fleetUrl;
    this.#pollMs = (opts.pollSeconds || 20) * 1000;
  }

  /** Loads once, then polls on an interval, pausing while the tab is hidden. */
  async init() {
    await this.#load();
    setInterval(() => {
      if (!document.hidden) this.#load();
    }, this.#pollMs);
    // Tick the "updated Ns ago" age between polls so staleness stays visible — especially after a failed poll, when
    // every panel keeps showing the last good data.
    setInterval(() => this.#renderAge(), 1000);
    document.addEventListener('visibilitychange', () => {
      if (!document.hidden) this.#load();
    });
  }

  /**
   * Fetches the payload and repaints every panel; on failure marks the pulse without blanking prior data. Guards
   * against overlapping polls: if a fetch is already in flight (e.g. the endpoint is slow under load, or a
   * visibilitychange fires mid-poll), this returns immediately rather than stacking a second concurrent request onto
   * the same DB connection pool — the page must not compound the pressure it is meant to observe.
   */
  async #load() {
    // Ahead of the guard and not awaited: the fleet probe waits on other servers and must neither delay this
    // instance's DB signals nor be skipped while they are slow, which is when someone is watching it.
    if (this.#fleetUrl) this.#loadFleet();
    if (this.#loading) return;
    this.#loading = true;
    try {
      const data = await util.fetchJson(this.#healthUrl);
      // Age is measured from the client clock at response receipt, not the server's generated_at timestamp, so
      // browser/server clock skew can't distort the "updated Ns ago" readout.
      this.#lastUpdatedMs = Date.now();
      this.#thresholds = data.thresholds || {};
      this.#renderPulse(data);
      this.#renderKpis(data);
      this.#renderMeta(data);
      this.#renderLocks(data.blocking_sessions || []);
      this.#renderActive(data.active_queries || []);
      this.#renderIdle(data.idle_in_transaction || []);
      this.#renderEvolutions(data.stuck_evolutions || []);
      this.#renderBloat(data.table_bloat || []);
      this.#renderConnections(data.connections || []);
      this.#renderPanos(data.pano_backups || null);
      this.#renderNightlyJobs(data.nightly_jobs || []);
      this.#renderBackups(data.backups || null);
    } catch (e) {
      AdminShell.setHtml('health-pulse', `<strong>Could not load health data.</strong> ${util.escapeHTML(e.message)}`);
    } finally {
      this.#loading = false;
    }
  }

  /** A fleet failure marks its own panel, not the pulse: the DB signals may be fine. Same overlap guard as #load. */
  async #loadFleet() {
    if (this.#fleetLoading) return;
    this.#fleetLoading = true;
    try {
      this.#renderFleet(await util.fetchJson(this.#fleetUrl));
    } catch (e) {
      this.#renderProblem('health-fleet', `Could not probe the fleet. ${e.message}`);
      this.#fleetHtml = null;
      // The summary line would otherwise keep describing the last good probe under an error.
      AdminShell.setHtml('health-fleet-note', '');
    } finally {
      this.#fleetLoading = false;
    }
  }

  // ---- Panel: overall pulse + KPIs -------------------------------------------------------------------------------

  /** Summarizes the worst signal into a one-line status banner. */
  #renderPulse(data) {
    const t = this.#thresholds;
    const problems = [];
    let tone = 'good';
    const blocking = (data.blocking_sessions || []).length;
    if (blocking > 0) {
      tone = 'bad';
      problems.push(`${blocking} blocking session${blocking === 1 ? '' : 's'}`);
    }
    const badIdle = (data.idle_in_transaction || [])
      .filter((s) => (s.idle_seconds || 0) >= t.idle_txn_bad_seconds).length;
    if (badIdle > 0) {
      tone = tone === 'bad' ? 'bad' : 'warn';
      problems.push(`${badIdle} long idle transaction${badIdle === 1 ? '' : 's'}`);
    }
    const longQ = data.active_queries || [];
    if (longQ.length > 0) {
      const longQBad = longQ.filter((q) => (q.query_seconds || 0) >= t.active_query_bad_seconds).length;
      tone = longQBad > 0 || tone === 'bad' ? 'bad' : 'warn';
      problems.push(`${longQ.length} long-running quer${longQ.length === 1 ? 'y' : 'ies'}`);
    }
    const stuck = (data.stuck_evolutions || []).length;
    if (stuck > 0) {
      tone = 'bad';
      problems.push(`${stuck} stuck evolution${stuck === 1 ? '' : 's'}`);
    }
    const bloated = (data.table_bloat || []).filter((b) => this.#bloatTone(b) !== 'good').length;
    if (bloated > 0) {
      tone = tone === 'bad' ? 'bad' : 'warn';
      problems.push(`${bloated} bloated table${bloated === 1 ? '' : 's'}`);
    }
    const slots = data.connection_slots;
    const slotsTone = slots ? this.#slotsTone(slots) : 'good';
    if (slotsTone !== 'good') {
      tone = slotsTone === 'bad' || tone === 'bad' ? 'bad' : 'warn';
      problems.push(`server connections ${Math.round(100 * slots.in_use / slots.usable)}% full`);
    }
    const backupTone = HealthPage.#backupPulseTone(data.backups);
    if (backupTone !== 'good') {
      tone = backupTone === 'bad' || tone === 'bad' ? 'bad' : 'warn';
      problems.push(HealthPage.#backupProblem(data.backups));
    }
    const label = tone === 'good' ? 'All clear' : 'Needs attention';
    const detail = problems.length
      ? ` — ${problems.map((p) => util.escapeHTML(p)).join(', ')}`
      : ' — nothing blocking, stuck, or idle too long.';
    AdminShell.setHtml('health-pulse', `<span class="ac-badge ac-badge--${tone}">${label}</span>${detail}`);
  }

  /** Fills the top-line KPI numbers. */
  #renderKpis(data) {
    const t = this.#thresholds;
    const blocking = data.blocking_sessions || [];
    const active = data.active_queries || [];
    const idle = data.idle_in_transaction || [];
    const evolutions = data.stuck_evolutions || [];
    const slots = data.connection_slots;
    const atRisk = data.pano_backups?.at_risk;
    const bloated = (data.table_bloat || []).filter((b) => this.#bloatTone(b) !== 'good').length;
    const longIdle = idle.filter((s) => (s.idle_seconds || 0) >= t.idle_txn_warn_seconds).length;
    const activeBad = active.filter((q) => (q.query_seconds || 0) >= t.active_query_bad_seconds).length;
    this.#setKpi('kpi-blocking', blocking.length, blocking.length > 0 ? 'bad' : 'good');
    this.#setKpi('kpi-active', active.length, activeBad > 0 ? 'bad' : active.length > 0 ? 'warn' : 'good');
    this.#setKpi('kpi-idle', idle.length, longIdle > 0 ? 'warn' : 'good');
    this.#setKpi('kpi-evolutions', evolutions.length, evolutions.length > 0 ? 'bad' : 'good');
    this.#setKpi('kpi-bloat', bloated, bloated > 0 ? 'warn' : 'good');
    // No reading means unknown, not healthy.
    const slotsText = slots ? `${AdminShell.num(slots.in_use)} / ${AdminShell.num(slots.usable)}` : '—';
    this.#setKpi('kpi-connections', slotsText, slots ? this.#slotsTone(slots) : 'ok');
    // A missing value ("—") means unknown, not healthy, so tone it neutral ('ok') instead of 'good' (green).
    const panoTone = AdminShell.nil(atRisk) ? 'ok' : atRisk > 0 ? 'warn' : 'good';
    this.#setKpi('kpi-panos', AdminShell.nil(atRisk) ? '—' : HealthPage.#compact(atRisk), panoTone);
  }

  /** Renders the "updated Ns ago · db · role" meta line, including whether other sessions' query text is visible. */
  #renderMeta(data) {
    const parts = [`updated <span id="health-meta-age">${this.#ageText()}</span>`];
    if (data.current_database) parts.push(`db <code>${util.escapeHTML(data.current_database)}</code>`);
    if (data.current_role) parts.push(`role <code>${util.escapeHTML(data.current_role)}</code>`);
    if (data.can_see_all_queries === false) {
      // Without pg_read_all_stats Postgres nulls out other sessions' state/wait/query, so those rows drop out of the
      // state-filtered panels entirely — say so, rather than implying only the query text is missing.
      parts.push(`role lacks <code>pg_read_all_stats</code> (usually via <code>pg_monitor</code>), so the
        idle-transaction and long-query panels show only this app's own sessions`);
    }
    AdminShell.setHtml('health-meta', parts.join(' · '));
  }

  // ---- Panel: blocking locks -------------------------------------------------------------------------------------

  #renderLocks(rows) {
    if (!rows.length) return this.#renderEmpty('health-locks', 'No sessions are blocking others.');
    const t = this.#thresholds;
    const body = rows.map((r) => {
      const wait = r.max_wait_seconds || 0;
      const tone = wait >= t.lock_wait_bad_seconds ? 'bad' : wait >= t.lock_wait_warn_seconds ? 'warn' : 'ok';
      return `
        <tr>
          <td class="ac-num">${r.pid}</td>
          <td>${util.escapeHTML(r.usename || '—')}</td>
          <td>${this.#stateBadge(r.state)}</td>
          <td class="ac-num">${AdminShell.dur(r.xact_seconds)}</td>
          <td class="ac-num"><span class="ac-badge ac-badge--${tone}">${r.blocking_count}</span></td>
          <td class="ac-num">${AdminShell.dur(r.max_wait_seconds)}</td>
          <td class="ac-muted">${util.escapeHTML(r.held_locks) || '—'}</td>
          <td class="ac-muted">${this.#queryCell(r.query)}</td>
        </tr>`;
    }).join('');
    this.#table('health-locks',
      [['PID', true], 'Role', 'State', ['Txn age', true], ['Blocks', true], ['Longest wait', true], 'Held locks',
        'Query'], body);
  }

  // ---- Panel: long-running queries -------------------------------------------------------------------------------

  #renderActive(rows) {
    if (!rows.length) return this.#renderEmpty('health-active', 'No long-running queries.');
    const t = this.#thresholds;
    const body = rows.map((r) => {
      const secs = r.query_seconds || 0;
      const tone = secs >= t.active_query_bad_seconds ? 'bad' : secs >= t.active_query_warn_seconds ? 'warn' : 'ok';
      return `
        <tr>
          <td class="ac-num">${r.pid}</td>
          <td>${util.escapeHTML(r.usename || '—')}</td>
          <td>${util.escapeHTML(r.application_name || '—')}</td>
          <td class="ac-num"><span class="ac-badge ac-badge--${tone}">${AdminShell.dur(r.query_seconds)}</span></td>
          <td>${util.escapeHTML(r.wait_event_type || '—')}</td>
          <td class="ac-muted">${this.#queryCell(r.query)}</td>
        </tr>`;
    }).join('');
    this.#table('health-active',
      [['PID', true], 'Role', 'Application', ['Running for', true], 'Waiting on', 'Query'], body);
  }

  // ---- Panel: idle in transaction --------------------------------------------------------------------------------

  #renderIdle(rows) {
    if (!rows.length) return this.#renderEmpty('health-idle', 'No sessions are idle in a transaction.');
    const t = this.#thresholds;
    const body = rows.map((r) => {
      const idle = r.idle_seconds || 0;
      const tone = idle >= t.idle_txn_bad_seconds ? 'bad' : idle >= t.idle_txn_warn_seconds ? 'warn' : 'ok';
      return `
        <tr>
          <td class="ac-num">${r.pid}</td>
          <td>${util.escapeHTML(r.usename || '—')}</td>
          <td>${util.escapeHTML(r.application_name || '—')}</td>
          <td class="ac-num"><span class="ac-badge ac-badge--${tone}">${AdminShell.dur(r.idle_seconds)}</span></td>
          <td class="ac-num">${AdminShell.dur(r.xact_seconds)}</td>
          <td class="ac-muted">${this.#queryCell(r.query)}</td>
        </tr>`;
    }).join('');
    this.#table('health-idle',
      [['PID', true], 'Role', 'Application', ['Idle for', true], ['Txn age', true], 'Query'], body);
  }

  // ---- Panel: stuck evolutions -----------------------------------------------------------------------------------

  #renderEvolutions(rows) {
    if (!rows.length) return this.#renderEmpty('health-evolutions', 'All evolutions are applied cleanly.');
    const body = rows.map((r) => `
        <tr class="ac-row--flagged">
          <td>${util.escapeHTML(r.schema)}</td>
          <td class="ac-num">${r.id}</td>
          <td><span class="ac-badge ac-badge--bad">${util.escapeHTML(r.state || 'unknown')}</span></td>
          <td class="ac-muted">${util.escapeHTML((r.applied_at || '').slice(0, 19)) || '—'}</td>
          <td class="ac-muted">${util.escapeHTML(r.last_problem || '—')}</td>
        </tr>`).join('');
    this.#table('health-evolutions', ['Schema', ['Evolution', true], 'State', 'Applied at', 'Problem'], body);
  }

  // ---- Panel: table bloat ----------------------------------------------------------------------------------------

  #renderBloat(rows) {
    if (!rows.length) return this.#renderEmpty('health-bloat', 'No stats for the largest tables.');
    const body = rows.map((r) => {
      const tone = this.#bloatTone(r);
      const ratioPct = AdminShell.nil(r.dead_ratio) ? '—' : `${(r.dead_ratio * 100).toFixed(1)}%`;
      const vacuumed = AdminShell.nil(r.vacuum_age_seconds) ? 'never' : `${AdminShell.dur(r.vacuum_age_seconds)} ago`;
      return `
        <tr${tone !== 'good' ? ' class="ac-row--flagged"' : ''}>
          <td>${util.escapeHTML(r.schema_name)}</td>
          <td>${util.escapeHTML(r.rel_name)}</td>
          <td class="ac-num">${HealthPage.#compact(r.live_tuples)}</td>
          <td class="ac-num">${HealthPage.#compact(r.dead_tuples)}</td>
          <td class="ac-num"><span class="ac-badge ac-badge--${tone === 'good' ? 'good' : tone}">${ratioPct}</span></td>
          <td class="ac-num">${vacuumed}</td>
        </tr>`;
    }).join('');
    this.#table('health-bloat',
      ['Schema', 'Table', ['Live rows', true], ['Dead rows', true], ['Dead ratio', true], ['Last vacuum', true]],
      body);
  }

  /** Bloat is only meaningful with a real absolute dead-tuple count (post-restore estimates read as 0 live rows). */
  #bloatTone(r) {
    const t = this.#thresholds;
    if (AdminShell.nil(r.dead_ratio) || (r.dead_tuples || 0) < t.bloat_min_dead_tuples) return 'good';
    if (r.dead_ratio >= t.bloat_bad_ratio) return 'bad';
    if (r.dead_ratio >= t.bloat_warn_ratio) return 'warn';
    return 'good';
  }

  // ---- Panel: connections ----------------------------------------------------------------------------------------

  #renderConnections(rows) {
    if (!rows.length) return this.#renderEmpty('health-connections', 'No client connections.');
    const t = this.#thresholds;
    // Group the (role, state) counts into one row per role.
    const byRole = new Map();
    for (const r of rows) {
      const role = r.usename || '—';
      const entry = byRole.get(role) || { active: 0, idle: 0, total: 0 };
      const n = r.count || 0;
      entry.total += n;
      if (r.state === 'active') entry.active += n;
      else if (r.state === 'idle') entry.idle += n;
      byRole.set(role, entry);
    }
    const body = [...byRole.entries()]
      .sort((a, b) => b[1].total - a[1].total)
      .map(([role, e]) => {
        const poolMax = t.conn_pool_max_by_role[role] ?? t.conn_pool_max;
        // A full pool only hints that queries may be waiting; the Fleet table's count is the real signal.
        const tone = e.active >= poolMax ? 'warn' : 'ok';
        return `
        <tr>
          <td>${util.escapeHTML(role)}</td>
          <td class="ac-num"><span class="ac-badge ac-badge--${tone}">${e.active} / ${poolMax}</span></td>
          <td class="ac-num">${e.idle}</td>
          <td class="ac-num">${e.total}</td>
        </tr>`;
      }).join('');
    // Each city's app connects as its own role, so a role's active count is one app's draw on its pool.
    this.#table('health-connections', ['Role', ['Active / pool', true], ['Idle', true], ['Total', true]], body);
  }

  // ---- Panel: pano downloads -------------------------------------------------------------------------------------

  #renderPanos(p) {
    if (!p) {
      this.#panosHtml = null;
      return this.#renderEmpty('health-panos', 'Pano backup stats are unavailable.');
    }
    // Every count is a share of labeled panos, so show its percentage alongside the raw number.
    const share = (n) => (p.labeled_panos > 0 ? Math.round((n / p.labeled_panos) * 100) : 0);
    const atRiskValue = p.at_risk > 0
      ? `<span class="ac-badge ac-badge--warn">${HealthPage.#compact(p.at_risk)}</span>`
      : HealthPage.#compact(p.at_risk);
    const cards = [
      { value: HealthPage.#compact(p.labeled_panos), label: 'Labeled panos',
        title: 'Distinct panos that have at least one label.' },
      { value: HealthPage.#compact(p.backed_up), label: `Backed up (${share(p.backed_up)}%)`,
        title: 'Has a local backup image.' },
      { value: HealthPage.#compact(p.unchecked), label: `Unchecked (${share(p.unchecked)}%)`,
        title: 'Backup status not checked yet.' },
      { value: HealthPage.#compact(p.no_backup), label: `No backup (${share(p.no_backup)}%)`,
        title: 'Checked; no local backup exists.' },
      { value: atRiskValue, label: `At risk (${share(p.at_risk)}%)`,
        title: 'Source imagery expired and no local backup exists, so these labels can’t be shown.' },
    ];
    const html = cards.map((c) => `
        <div class="ps-kpi" tabindex="0" data-ps-tooltip="${util.escapeHTML(c.title)}">
          <span class="ps-kpi-value">${c.value}</span>
          <span class="ps-kpi-label">${c.label}</span>
        </div>`).join('');
    // Redrawing would destroy a card that has keyboard focus and drop the reader back to the top of the page.
    if (html !== this.#panosHtml) AdminShell.setHtml('health-panos', `<div class="ps-kpis">${html}</div>`);
    this.#panosHtml = html;
    AdminShell.setHtml('health-panos-note',
      'Backup status fills in nightly, so a large "unchecked" count is normal.');
  }

  // ---- Panel: fleet ----------------------------------------------------------------------------------------------

  /**
   * One row per city, problems first (unreachable or wrong instance, unhealthy, older build) so a release in progress
   * reads at a glance. "Older" is relative to the server's `latest_git_sha`, the build of the most recently started
   * instance, so the verdict is the same whichever city the page is viewed from. Comparison is by full SHA;
   * `git_describe` is only the label.
   *
   * @param {Record<string, any>} data - The `/adminapi/fleetHealth` payload.
   */
  #renderFleet(data) {
    const cities = data.cities || [];
    if (!cities.length) {
      AdminShell.setHtml('health-fleet-note', '');
      this.#fleetHtml = null;
      return this.#renderProblem('health-fleet', 'No cities are configured for this stage.');
    }
    const verdict = (c) => {
      if (c.error || !c.health) {
        return { rank: 0, tone: 'bad', label: c.http_status ? `HTTP ${c.http_status}` : 'unreachable' };
      }
      if (c.health.status !== 'ok') return { rank: 1, tone: 'bad', label: c.health.status };
      if (data.latest_git_sha && c.health.git_sha !== data.latest_git_sha) {
        return { rank: 2, tone: 'warn', label: 'older build' };
      }
      return { rank: 3, tone: 'good', label: 'ok' };
    };
    const rows = cities.map((c) => ({ c, v: verdict(c) }))
      .sort((a, b) => a.v.rank - b.v.rank || a.c.city_name.localeCompare(b.c.city_name));
    const newTab = (text) => `aria-label="${util.escapeHTML(text)} (opens in new tab)"`;
    const body = rows.map(({ c, v }) => {
      const h = c.health || {};
      const self = c.city_id === data.this_city_id ? ' <span class="ac-muted">(this instance)</span>' : '';
      // Same `*` and tooltip for a dirty build as the deployment strip.
      const label = `${h.git_describe || (h.git_sha || '').slice(0, 7)}${h.git_dirty ? '*' : ''}`;
      const commitUrl = `https://github.com/ProjectSidewalk/SidewalkWebpage/commit/${h.git_sha}`;
      const dirtyTip = h.git_dirty ? ' data-ps-tooltip="* means built with uncommitted local changes"' : '';
      const build = h.git_sha
        ? `<a href="${util.escapeHTML(commitUrl)}" target="_blank" rel="noopener" ${newTab(`commit ${label}`)}>`
        + `<code${dirtyTip}>${util.escapeHTML(label)}</code></a>`
        : '—';
      const detail = util.escapeHTML(c.error || h.error || '');
      const started = h.app_started_at ? AdminShell.relativeTime(h.app_started_at) : '—';
      // An older build doesn't report it.
      const waiting = AdminShell.nil(h.db_queued)
        ? '—'
        : `<span class="ac-badge ac-badge--${h.db_queued > 0 ? 'warn' : 'ok'}">${AdminShell.num(h.db_queued)}</span>`;
      const cityLink = `<a href="${util.escapeHTML(c.url)}" target="_blank" rel="noopener" ${newTab(c.city_name)}>`
        + `${util.escapeHTML(c.city_name)}</a>`;
      return `
        <tr${v.tone === 'good' ? '' : ' class="ac-row--flagged"'}>
          <td>${cityLink}${self}</td>
          <td><span class="ac-badge ac-badge--${v.tone}">${util.escapeHTML(v.label)}</span> ${detail}</td>
          <td>${build}</td>
          <td>${util.escapeHTML(h.version || '—')}</td>
          <td class="ac-num">${waiting}</td>
          <td class="ac-muted">${util.escapeHTML(started)}</td>
        </tr>`;
    }).join('');
    // Redrawing would drop keyboard focus from a link in the table.
    if (body !== this.#fleetHtml) {
      this.#table('health-fleet', ['City', 'Status', 'Build', 'Version', ['Queries waiting', true], 'Started'], body);
    }
    this.#fleetHtml = body;
    const onBuild = rows.filter(({ v }) => v.rank === 3).length;
    const down = rows.filter(({ v }) => v.rank < 2).length;
    const noun = cities.length === 1 ? 'city is' : 'cities are';
    const parts = [`${onBuild} of ${cities.length} ${noun} healthy and on the newest build`];
    if (down > 0) parts.push(`${down} not answering healthily`);
    const absent = data.not_deployed || [];
    if (absent.length) parts.push(`no instance on this stage: ${absent.join(', ')}`);
    const probed = AdminShell.relativeTime(data.generated_at);
    AdminShell.setHtml('health-fleet-note', util.escapeHTML(`${parts.join(' · ')} · probed ${probed}`));
  }

  // ---- Panel: nightly jobs ---------------------------------------------------------------------------------------

  /**
   * Every scheduled job and the state of its last *scheduled* run (#4928).
   *
   * Ordered worst-first rather than by schedule: on a healthy night every row says the same thing, and the whole point
   * of the panel is the one row that doesn't.
   *
   * @param {Array<Record<string, any>>} jobs - `nightly_jobs` entries from the health payload.
   */
  #renderNightlyJobs(jobs) {
    // The roster is a compile-time constant, so the server always returns a row per job unless the read of
    // background_job_run failed and was recovered to an empty list. An empty panel is therefore a failure, never a
    // healthy "nothing scheduled" — rendering it as the latter would be the exact blind spot this panel exists for.
    if (jobs.length === 0) {
      return this.#renderProblem('health-jobs',
        'Could not read the nightly-job history. This panel is blind, not clear.');
    }
    const t = this.#thresholds;
    // A status this page has not been taught sorts most-urgent (AdminShell.jobStatusBadge tones it to match):
    // on a health panel, an unrecognized value is a reason to look, not a reason to relax.
    const rank = { never_run: 0, abandoned: 1, interrupted: 2, failed: 3, running: 4, succeeded: 5 };
    const sorted = [...jobs].sort((a, b) => {
      if (a.overdue !== b.overdue) return a.overdue ? -1 : 1;
      return (rank[a.last_status] ?? -1) - (rank[b.last_status] ?? -1);
    });

    const body = sorted.map((job) => `
      <tr>
        <td>${util.escapeHTML(job.label)}</td>
        <td class="ac-muted">${util.escapeHTML(job.scheduled_at)}</td>
        <td>${AdminShell.jobStatusBadge(job)}</td>
        <td>${AdminShell.jobLastRun(job)}</td>
        <td class="ac-num">${AdminShell.dur(job.last_duration_seconds)}</td>
        <td class="ac-muted">${util.escapeHTML(AdminShell.jobDetails(job))}</td>
        <td class="ac-num">${job.failures_in_window > 0
          ? `<span class="ac-badge ac-badge--warn">${job.failures_in_window}/${job.runs_in_window}</span>`
          : `${AdminShell.num(job.failures_in_window)}/${AdminShell.num(job.runs_in_window)}`}</td>
      </tr>`).join('');
    /** @type {Array<string|[string, boolean]>} */
    const headers = ['Job', 'Scheduled', 'Last run', 'When', ['Duration', true], 'Result',
      [`Failures (${t.job_window_days}d)`, true]];
    this.#table('health-jobs', headers, body);
    const overdue = jobs.filter((job) => job.overdue).length;
    AdminShell.setHtml('health-jobs-note', overdue === 0
      ? `Every job has succeeded on schedule within the last ${util.escapeHTML(t.job_overdue_hours)} hours.`
      : `${overdue} job${overdue === 1 ? ' has' : 's have'} not succeeded on schedule in the last `
        + `${util.escapeHTML(t.job_overdue_hours)} hours.`);
  }

  // ---- Panel: database backups ----------------------------------------------------------------------------------

  /**
   * The nightly dump directory's freshness (#4571), plus the "Newest DB backup" KPI.
   *
   * Every status and note comes from the server; this only turns its bytes and epoch-ms timestamps into words. An
   * unconfigured directory is the normal state off production, so it renders neutral rather than as an alarm.
   *
   * @param {Record<string, any>|null} report - The payload's `backups` object.
   */
  #renderBackups(report) {
    if (!report) {
      this.#setKpi('kpi-backups', '—', 'ok');
      AdminShell.setHtml('health-backups-note', '');
      return this.#renderProblem('health-backups', 'Could not read the backup status. This panel is blind, not clear.');
    }
    if (report.state === 'not_configured') {
      this.#setKpi('kpi-backups', '—', 'ok');
      AdminShell.setHtml('health-backups', `<p class="coverage-status">
        <span class="ac-badge ac-badge--ok">–</span> No backup directory is configured on this server
        (<code>SIDEWALK_BACKUP_DIR</code>), so backups are not checked here.
      </p>`);
      AdminShell.setHtml('health-backups-note', '');
      return undefined;
    }
    // The reading is cached for minutes, so it can be older than the page's own "updated" age.
    const checked = `Checked ${util.escapeHTML(AdminShell.relativeTime(report.checked_at_ms))}.`;
    if (report.state === 'unavailable') {
      this.#setKpi('kpi-backups', '!', 'bad');
      AdminShell.setHtml('health-backups-note', checked);
      return this.#renderProblem('health-backups',
        `${report.error || 'The backup directory could not be read.'} The backup job may have stopped, or its `
        + 'storage is not mounted.');
    }

    const tone = HealthPage.#knownTone(report.status);
    const newest = AdminShell.nil(report.newest_modified_ms)
      ? 'none'
      : AdminShell.relativeTime(report.newest_modified_ms);
    this.#setKpi('kpi-backups', newest, tone);

    const notes = {
      fresh: 'fresh', stale: 'stale', none_found: 'none found', small: 'possibly truncated',
      writing: 'probably still writing',
    };
    const body = (report.kinds || []).map((k) => {
      const kindTone = HealthPage.#knownTone(k.status);
      return `
        <tr${kindTone !== 'good' ? ' class="ac-row--flagged"' : ''}>
          <td>${util.escapeHTML(k.label)}</td>
          <td><span class="ac-badge ac-badge--${kindTone}">${util.escapeHTML(notes[k.note] || k.note)}</span></td>
          <td class="ac-muted">${k.newest_name ? `<code>${util.escapeHTML(k.newest_name)}</code>` : '—'}</td>
          <td>${AdminShell.nil(k.newest_modified_ms) ? '—' : AdminShell.relativeTime(k.newest_modified_ms)}</td>
          <td class="ac-num">${HealthPage.#bytes(k.newest_bytes)}</td>
          <td class="ac-num">${HealthPage.#bytes(k.largest_other_bytes)}</td>
          <td class="ac-num">${AdminShell.num(k.count)}</td>
        </tr>`;
    }).join('');
    this.#table('health-backups',
      ['Kind', 'Status', 'Newest file', 'Modified', ['Size', true], ['Largest other', true], ['Files', true]], body);

    const t = this.#thresholds;
    const days = (ms) => `${Math.round(ms / 86400000)} days`;
    const newestKind = (report.kinds || []).find((k) => k.kind === report.newest_kind);
    const parts = [];
    parts.push(newestKind
      ? `Newest: ${util.escapeHTML(newestKind.label)}, ${util.escapeHTML(newest)}, `
      + `${HealthPage.#bytes(newestKind.newest_bytes)}.`
      : 'No backup files found.');
    parts.push(`Anything older than ${days(t.backup_newest_warn_ms)} is stale and older than `
      + `${days(t.backup_newest_bad_ms)} is an outage; each kind alternates nightly, so a kind reads stale past `
      + `${days(t.backup_kind_warn_ms)} and red past ${days(t.backup_kind_bad_ms)}. A newest file under `
      + `${Math.round(t.backup_small_ratio * 100)}% of the largest other file of its kind, or under `
      + `${HealthPage.#bytes(t.backup_min_bytes)}, is flagged.`);
    if (report.other_count > 0) {
      const hint = (report.kinds || []).some((k) => k.note === 'none_found')
        ? '; if those are the dumps, the job now writes a suffix this panel does not recognize'
        : '';
      parts.push(`${AdminShell.num(report.other_count)} other file${report.other_count === 1 ? '' : 's'} `
        + `in the directory ignored${hint}.`);
    }
    parts.push(checked);
    AdminShell.setHtml('health-backups-note', parts.join(' '));
    return undefined;
  }

  /**
   * How the backups panel weighs into the page's pulse. "Not configured" is neutral, so it never raises the pulse.
   *
   * @param {Record<string, any>|null|undefined} report - The payload's `backups` object.
   * @returns {'good'|'warn'|'bad'} The tone the pulse should take from it.
   */
  static #backupPulseTone(report) {
    if (!report || report.state === 'not_configured') return 'good';
    if (report.state === 'unavailable') return 'bad';
    return HealthPage.#knownTone(report.status);
  }

  /**
   * The pulse's words for a backups panel that is not green. A short file is a different problem from a missing one
   * (the job ran and may have died), so the pulse says which it saw.
   *
   * @param {Record<string, any>} report - The payload's `backups` object, known not to be neutral or good.
   * @returns {string} The problem, as the pulse lists it.
   */
  static #backupProblem(report) {
    if (report.state === 'unavailable') return 'backup directory unreadable';
    const notes = (report.kinds || []).map((k) => k.note);
    if (notes.includes('stale') || notes.includes('none_found')) return 'stale or missing backups';
    if (notes.includes('small')) return 'a backup looks truncated';
    if (report.newest_status !== 'good') return 'no backup landed recently';
    return 'backups need a look';
  }

  /**
   * A server status as a badge tone; one this page has not been taught reads as a reason to look, never as healthy.
   *
   * @param {string} status - `good`, `warn` or `bad`.
   * @returns {'good'|'warn'|'bad'} The tone.
   */
  static #knownTone(status) {
    return status === 'good' || status === 'bad' ? status : 'warn';
  }

  /**
   * A byte count in decimal units, matching what `ls -h --si` and the ops notes say ("343 GB").
   *
   * @param {number|null|undefined} n - Bytes.
   * @returns {string} The size, or an em dash when absent.
   */
  static #bytes(n) {
    if (AdminShell.nil(n)) return '—';
    const units = ['B', 'kB', 'MB', 'GB', 'TB'];
    let v = Number(n);
    let i = 0;
    while (v >= 1000 && i < units.length - 1) {
      v /= 1000;
      i += 1;
    }
    return `${i === 0 || v >= 100 ? Math.round(v) : v.toFixed(1)} ${units[i]}`;
  }

  // ---- Small helpers ---------------------------------------------------------------------------------------------

  /**
   * Renders the dashboard's standard table into a container.
   *
   * @param {string} id - Container element id.
   * @param {Array<string|[string, boolean]>} headers - Column headers; `[label, true]` right-aligns a numeric column.
   * @param {string} bodyHtml - Pre-rendered `<tr>` rows.
   */
  #table(id, headers, bodyHtml) {
    AdminShell.setHtml(id, AdminShell.tableHtml(headers, bodyHtml));
  }

  /** Renders an "all clear" line for an empty panel. */
  #renderEmpty(id, msg) {
    AdminShell.setHtml(id, `<p class="coverage-status">
      <span class="ac-badge ac-badge--good">✓</span> ${util.escapeHTML(msg)}
    </p>`);
  }

  /** The counterpart to #renderEmpty for a panel with nothing to show *because the read failed*. */
  #renderProblem(id, msg) {
    AdminShell.setHtml(id, `<p class="coverage-status">
      <span class="ac-badge ac-badge--bad">!</span> ${util.escapeHTML(msg)}
    </p>`);
  }

  /** A session state as a toned badge ("idle in transaction" is the notable one). */
  #stateBadge(state) {
    if (!state) return '—';
    const tone = state.startsWith('idle in transaction') ? 'warn' : state === 'active' ? 'ok' : 'good';
    return `<span class="ac-badge ac-badge--${tone}">${util.escapeHTML(state)}</span>`;
  }

  /** A query cell: the statement, or a note when the role can't read another session's statement text. */
  #queryCell(query) {
    if (AdminShell.nil(query)) return '<em>hidden</em>';
    const q = query.length > 160 ? `${query.slice(0, 160)}…` : query;
    return `<code>${util.escapeHTML(q)}</code>`;
  }

  /**
   * @param {{in_use: number, usable: number}} slots - The server's connections in use and its limit.
   * @returns {string} 'bad', 'warn' or 'good', by how full the server is.
   */
  #slotsTone(slots) {
    const t = this.#thresholds;
    const share = slots.in_use / slots.usable;
    return share >= t.conn_bad_fraction ? 'bad' : share >= t.conn_warn_fraction ? 'warn' : 'good';
  }

  #setKpi(id, value, tone) {
    const el = document.getElementById(id);
    if (!el) return;
    el.textContent = typeof value === 'number' ? AdminShell.num(value) : value;
    el.classList.remove('health-kpi--good', 'health-kpi--warn', 'health-kpi--bad', 'health-kpi--ok');
    el.classList.add(`health-kpi--${tone}`);
  }

  /** Compact number ("1.2M", "317k"). */
  static #compact(n) {
    const v = Number(n);
    if (!isFinite(v)) return '—';
    // The M cutoff sits where the k form would round to "1000k" (999,500+), so that never renders.
    if (Math.abs(v) >= 999500) return `${(v / 1e6).toFixed(1)}M`;
    if (Math.abs(v) >= 1e3) return `${(v / 1e3).toFixed(0)}k`;
    return String(v);
  }

  /** Repaints just the "updated Ns ago" text; called on a 1s ticker between polls. */
  #renderAge() {
    const el = document.getElementById('health-meta-age');
    if (el) el.textContent = this.#ageText();
  }

  /**
   * Age of the last successful load as "Ns ago" / "Nm ago".
   *
   * @returns {string} The age text.
   */
  #ageText() {
    const secs = Math.max(0, Math.round((Date.now() - this.#lastUpdatedMs) / 1000));
    return secs < 60 ? `${secs}s ago` : `${Math.round(secs / 60)}m ago`;
  }
}
