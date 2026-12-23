/**
 * Renders the admin API Analytics page (#4272). Frames v3 public-API usage around real external adoption vs
 * everything else (our own pages, our docs' "Try it" widgets, crawlers; #5533): KPIs, an external-vs-other usage
 * trend (shared MiniLineChart), top endpoints, and requested formats. Backed by /adminapi/apiAnalyticsBySource (one
 * source-split call); a time-range toggle re-fetches.
 */

import { util } from '../common/utilities.js';
import { MiniLineChart } from './MiniLineChart.js';
import { AdminShell } from './AdminShell.js';

export class ApiAnalyticsPage {
  #dataUrl;
  #days = 30;
  #showOther = { endpoints: false, formats: false };
  #data = null;

  /** @param {{dataUrl: string}} opts */
  constructor(opts) {
    this.#dataUrl = opts.dataUrl;
  }

  init() {
    this.#wireRange();
    this.#wireOtherToggle();
    this.#load();
  }

  async #load() {
    this.#setStatus('Loading API analytics…', false);
    try {
      const days = this.#days;
      const data = await util.fetchJson(`${this.#dataUrl}?days=${days}`);
      // A quick second range click can answer first; drop the older reply rather than draw it under the new range.
      if (days !== this.#days) return;
      this.#data = data;
      this.#renderRangeCaptions(data);
      this.#renderKpis(data);
      this.#renderTrend(data);
      this.#renderEndpoints(data);
      this.#renderFormats(data);
      this.#setStatus('', false, true);
    } catch (err) {
      console.error('API Analytics page failed to load:', err);
      this.#setStatus('Could not load API analytics. Please try again.', true);
    }
  }

  /**
   * Adds up every count on a row but `external`. The server decides which sources there are, so none is named here.
   *
   * @param {Record<string, any>} row - A row's label (a string) and its count per source.
   * @returns {number} Its calls that did not come from outside.
   */
  static #other(row) {
    return Object.entries(row).reduce((sum, [f, n]) => (f !== 'external' && typeof n === 'number' ? sum + n : sum), 0);
  }

  #renderKpis(d) {
    const sources = d.sources || {};
    const ext = sources.external || {};
    const extCalls = ext.calls || 0;
    const callsFrom = (source) => ((sources[source] || {}).calls || 0).toLocaleString();
    const total = d.total_calls || 0;
    const busiest = (d.endpoints || []).find((e) => (e.external || 0) > 0);

    AdminShell.setText('kpi-external-calls', extCalls.toLocaleString());
    // Display names only: a source the server adds later still shows, under its own field name.
    const names = { own_pages: 'our pages', api_docs: 'docs', crawlers: 'crawlers' };
    const others = Object.keys(sources).filter((source) => source !== 'external');
    const otherCalls = others.map((source) => `${callsFrom(source)} ${names[source] ?? source}`);
    AdminShell.setText('kpi-external-calls-note', otherCalls.length ? `+ ${otherCalls.join(' · ')}` : '');
    AdminShell.setText('kpi-external-clients', (ext.unique_ips || 0).toLocaleString());
    AdminShell.setText('kpi-busiest', busiest ? ApiAnalyticsPage.#short(busiest.endpoint) : '—');
    AdminShell.setText('kpi-busiest-note', busiest ? `${busiest.external.toLocaleString()} external calls` : '');
    AdminShell.setText('kpi-pct-external', total ? ApiAnalyticsPage.#pct(extCalls / total) : '—');
    AdminShell.setText('kpi-pct-external-note', `${total.toLocaleString()} total calls`);
  }

  /**
   * External-vs-other call volume over time, drawn with the shared MiniLineChart. Buckets by day for the dated ranges
   * (30/90) and by month for "All time" (readable over long spans). The axis is continuous and zero-filled, and
   * always ends at *today* so the right edge reads as "now" rather than the last day that happened to have traffic
   * (which also keeps gaps honest instead of collapsing them into adjacent points).
   */
  #renderTrend(d) {
    const el = document.getElementById('api-trend');
    if (!(d.total_calls > 0)) {
      el.innerHTML = `<p class="dq-empty">${this.#trendEmptyMsg(d.last_api_call)}</p>`;
      return;
    }
    const monthly = this.#days === 0;
    const byBucket = new Map();
    for (const r of d.daily || []) {
      const key = monthly ? String(r.date).slice(0, 7) : String(r.date);
      const a = byBucket.get(key) || { ext: 0, other: 0 };
      a.ext += r.external || 0;
      a.other += ApiAnalyticsPage.#other(r);
      byBucket.set(key, a);
    }
    const dataKeys = [...byBucket.keys()].sort();
    const keys = ApiAnalyticsPage.#axisKeys(dataKeys[0], monthly, this.#days);
    // Only "All time" can come up one bucket short: all activity lands in the current month, so there's no second
    // point to draw a line to yet.
    if (keys.length < 2) {
      el.innerHTML = '<p class="dq-empty">Only one month of API activity so far; no trend to plot yet.</p>';
      return;
    }
    const at = (k) => byBucket.get(k) || { ext: 0, other: 0 };
    const labels = keys.map((k) => (monthly ? ApiAnalyticsPage.#monthLabel(k) : ApiAnalyticsPage.#dayLabel(k)));
    const series = [
      { name: 'External', key: 'external', values: keys.map((k) => at(k).ext) },
      { name: 'Our pages, docs, crawlers', key: 'other', values: keys.map((k) => at(k).other) },
    ];
    const fmt = (v) => `${Math.round(v).toLocaleString()} calls`;
    MiniLineChart.renderInto(el, labels, series, { valueFormat: fmt, ariaLabel: 'API call volume over time' });
  }

  /**
   * Builds the continuous list of bucket keys for the trend axis, always ending at today so the chart's right edge
   * reads as "now". Dated ranges span the selected window (extended back if a boundary call predates it); "All time"
   * spans from the first month with data. Buckets the caller has no data for are absent here and get zero-filled.
   *
   * @param {string} firstDataKey - Earliest bucket key present in the data ('YYYY-MM-DD' or 'YYYY-MM').
   * @param {boolean} monthly - Month buckets (All time) vs day buckets (dated ranges).
   * @param {number} days - Selected range in days (0 = all time).
   * @returns {string[]} Ordered bucket keys from the start through today.
   */
  static #axisKeys(firstDataKey, monthly, days) {
    const now = new Date();
    const today = new Date(now.getFullYear(), now.getMonth(), now.getDate());
    if (monthly) {
      const keys = [];
      let [y, mo] = firstDataKey.split('-').map(Number);
      const ey = today.getFullYear();
      const em = today.getMonth() + 1;
      while (y < ey || (y === ey && mo <= em)) {
        keys.push(`${y}-${String(mo).padStart(2, '0')}`);
        if (++mo > 12) {
          mo = 1;
          y++;
        }
      }
      return keys;
    }
    const windowStart = new Date(today.getFullYear(), today.getMonth(), today.getDate() - (days - 1));
    const keys = [];
    let cur = util.parseDate([util.localIsoDate(windowStart), firstDataKey].sort()[0]);
    while (cur <= today) {
      keys.push(util.localIsoDate(cur));
      cur = new Date(cur.getFullYear(), cur.getMonth(), cur.getDate() + 1);
    }
    return keys;
  }

  /**
   * Explains an empty window, naming the selected range and (when known) when activity last happened so the admin
   * knows whether to widen the range or whether the API is simply unused.
   *
   * @param {?string} lastApiCall - ISO date of the most recent call ever (window-independent), or null/undefined.
   * @returns {string} Human-readable empty-state message.
   */
  #trendEmptyMsg(lastApiCall) {
    if (!lastApiCall) return 'No v3 API calls have been recorded yet.';
    const range = this.#days > 0 ? `in the past ${this.#days} days` : 'over all time';
    const ago = ApiAnalyticsPage.#daysAgo(lastApiCall);
    const agoText = ago === null ? '' : ` (${ago} ${ago === 1 ? 'day' : 'days'} ago)`;
    const lastDate = util.escapeHTML(ApiAnalyticsPage.#fmtDate(lastApiCall));
    return `No API calls ${range}. The last was on ${lastDate}${agoText}. Try a longer range.`;
  }

  /** Writes the active date range ("Date range: …") onto every chart so the selected window is always explicit. */
  #renderRangeCaptions(d) {
    const label = `Date range: ${this.#rangeLabel(d)}`;
    for (const id of ['api-trend-range', 'api-endpoints-range', 'api-formats-range']) AdminShell.setText(id, label);
  }

  /**
   * The selected window as a concrete date span ending today: the dated ranges (30/90) count back from today; "All
   * time" runs from the earliest day with data. Falls back to a plain note when there's no activity to bound.
   *
   * @param {Record<string, any>} d - The analytics payload (used for the All time start date).
   * @returns {string} The range, e.g. "May 28 – Jun 26, 2026", or "May 21, 2025 – Jun 26, 2026" across years.
   */
  #rangeLabel(d) {
    const now = new Date();
    const today = new Date(now.getFullYear(), now.getMonth(), now.getDate());
    let start;
    if (this.#days > 0) {
      start = new Date(today.getFullYear(), today.getMonth(), today.getDate() - (this.#days - 1));
    } else {
      const dates = (d.daily || []).map((r) => String(r.date)).sort();
      if (!dates.length) return 'all time (no API activity yet)';
      const [y, m, day] = dates[0].split('-').map(Number);
      start = new Date(y, m - 1, day);
    }
    return ApiAnalyticsPage.#fmtRange(start, today);
  }

  /** Formats a start–end span, showing the year on the start only when it differs from the end's, plus on the end. */
  static #fmtRange(start, end) {
    const sameYear = start.getFullYear() === end.getFullYear();
    const withYear = { month: 'short', day: 'numeric', year: 'numeric' };
    const noYear = { month: 'short', day: 'numeric' };
    const startStr = start.toLocaleDateString(undefined, sameYear ? noYear : withYear);
    return `${startStr} – ${end.toLocaleDateString(undefined, withYear)}`;
  }

  /** Formats an ISO `YYYY-MM-DD` date as a localized long date. */
  static #fmtDate(iso) {
    const date = util.parseDate(iso);
    return isNaN(date.getTime()) ? String(iso) : date.toLocaleDateString(undefined, { dateStyle: 'long' });
  }

  /** Whole days between an ISO `YYYY-MM-DD` date and today (local midnight to local midnight); null if unparseable. */
  static #daysAgo(iso) {
    const then = util.parseDate(iso);
    if (isNaN(then.getTime())) return null;
    const now = new Date();
    const today = new Date(now.getFullYear(), now.getMonth(), now.getDate());
    return Math.max(0, Math.round((today.getTime() - then.getTime()) / 86400000));
  }

  /** Short day label, e.g. "Jun 1", from an ISO `YYYY-MM-DD`. */
  static #dayLabel(iso) {
    return util.parseDate(iso).toLocaleDateString(undefined, { month: 'short', day: 'numeric' });
  }

  /** Short month label, e.g. "Jun 2026", from a `YYYY-MM` bucket key. */
  static #monthLabel(ym) {
    return util.parseDate(ym).toLocaleDateString(undefined, { month: 'short', year: 'numeric' });
  }

  /**
   * Top endpoints, ranked by external calls. The bar shows external usage; when the chart's switch is on, the calls
   * from our own pages, docs and crawlers are stacked on in a second (grey) segment. Rank order stays by external
   * regardless of the toggle so rows don't reshuffle when it's flipped.
   */
  #renderEndpoints(d) {
    const eps = (d.endpoints || []).filter((e) => (e.external || 0) + ApiAnalyticsPage.#other(e) > 0);
    const el = document.getElementById('api-endpoints');
    el.innerHTML = eps.length === 0
      ? '<p class="dq-empty">No API calls recorded for this range.</p>'
      : this.#bars(eps, (e) => ApiAnalyticsPage.#short(e.endpoint), this.#showOther.endpoints);
  }

  /** Requested output formats, ranked by external calls; other traffic stacks on when this chart's switch is on. */
  #renderFormats(d) {
    const fmts = (d.formats || []).filter((f) => (f.external || 0) + ApiAnalyticsPage.#other(f) > 0);
    const el = document.getElementById('api-formats');
    el.innerHTML = fmts.length === 0
      ? '<p class="dq-empty">No format data for this range.</p>'
      : this.#bars(fmts, (f) => f.format, this.#showOther.formats);
  }

  /**
   * Renders a list of source-split rows to HTML. The bar denominator is the largest external count, or the largest
   * external+other total when other traffic is shown, so stacked bars never overflow their track.
   *
   * @param {Array<Record<string, any>>} items - Rows with a count per source.
   * @param {(item: Record<string, any>) => string} labelOf - Extracts the row label from an item.
   * @param {boolean} showOther - Whether this chart stacks the non-external segment onto its bars.
   * @returns {string} Concatenated row HTML.
   */
  #bars(items, labelOf, showOther) {
    const other = ApiAnalyticsPage.#other;
    const max = Math.max(1, ...items.map((i) => (i.external || 0) + (showOther ? other(i) : 0)));
    return items.map((i) => {
      const ext = (i.external || 0).toLocaleString();
      const value = showOther ? `${ext} <span class="dq-sub">· ${other(i).toLocaleString()} other</span>` : ext;
      return ApiAnalyticsPage.#row(labelOf(i), i.external || 0, other(i), max, showOther, value);
    }).join('');
  }

  /**
   * A label + usage-bar + value row. The bar is a single external segment, or external+other stacked when showOther
   * is on. valueHtml is trusted (built here); label is escaped.
   *
   * @param {string} label - Row label (escaped before insertion).
   * @param {number} extVal - External call count.
   * @param {number} otherVal - Call count from our own pages, docs and crawlers.
   * @param {number} max - Bar denominator (shared across the chart's rows).
   * @param {boolean} showOther - Whether to stack the non-external segment onto the bar.
   * @param {string} valueHtml - Trusted HTML for the trailing value text.
   * @returns {string} Row HTML.
   */
  static #row(label, extVal, otherVal, max, showOther, valueHtml) {
    const w = (v) => `${Math.max(0, Math.min(1, v / max)) * 100}%`;
    const track = showOther
      ? `<div class="dq-bar-track dq-stack">`
      + `<div class="api-bar-external" style="width:${w(extVal)}"></div>`
      + `<div class="api-bar-other" style="width:${w(otherVal)}"></div>`
      + `</div>`
      : `<div class="dq-bar-track">`
        + `<div class="dq-bar" style="width:${w(extVal)};background:var(--api-external, #2171b5)"></div></div>`;
    return [
      '<div class="api-ep-row">',
      `<span class="api-ep-label" title="${util.escapeHTML(label)}">${util.escapeHTML(label)}</span>`,
      track,
      `<span class="api-ep-value">${valueHtml}</span>`,
      '</div>',
    ].join('');
  }

  /** Strips the /v3/api/ prefix for a compact endpoint label. */
  static #short(endpoint) {
    return String(endpoint).replace('/v3/api/', '');
  }

  #wireRange() {
    const buttons = document.querySelectorAll('.api-range-btn');
    buttons.forEach((btn) => {
      btn.addEventListener('click', () => {
        if (btn.classList.contains('is-active')) return;
        buttons.forEach((b) => {
          const isTarget = b === btn;
          b.classList.toggle('is-active', isTarget);
          b.setAttribute('aria-pressed', String(isTarget));
        });
        this.#days = parseInt(btn.dataset.days, 10);
        this.#load();
      });
    });
  }

  /**
   * Wires each chart's "Show other traffic" switch (one under Top endpoints, one under Formats). Off by default so
   * the charts read as real external adoption; flipping a switch re-renders only that chart from the already-loaded
   * data (no refetch) and reveals its colour legend.
   */
  #wireOtherToggle() {
    /** @type {NodeListOf<HTMLInputElement>} */ (document.querySelectorAll('.api-other-toggle')).forEach((input) => {
      const chart = input.dataset.chart;
      const legend = input.closest('.api-other-control').querySelector('.api-other-legend');
      input.addEventListener('change', () => {
        this.#showOther[chart] = input.checked;
        legend.classList.toggle('ps-hidden', !input.checked);
        if (!this.#data) return;
        if (chart === 'endpoints') this.#renderEndpoints(this.#data);
        else this.#renderFormats(this.#data);
      });
    });
  }

  static #pct(frac) {
    return `${Math.round((frac || 0) * 100)}%`;
  }

  #setStatus(message, isError, hide = false) {
    const status = document.getElementById('api-status');
    status.textContent = message;
    status.classList.toggle('error', !!isError);
    status.classList.toggle('ps-hidden', hide);
  }
}
