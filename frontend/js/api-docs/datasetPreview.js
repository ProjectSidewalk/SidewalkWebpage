/** Renders the highlights of the Dataset API's answer as a two-column table in `#dataset-preview`. */

import { util } from '../common/utilities.js';
import { createApiTableWrapper } from './apiTableWrapper.js';

export let config = {
  apiBaseUrl: '/v3/api',
  containerId: 'dataset-preview',
  maxWidth: 1000,
  endpoint: '/dataset',
};

// Read in UTC, so each date is the one the API's answer gives.
const DAY = { ...util.SHORT_DATE, timeZone: 'UTC' };
/** @type {Intl.DateTimeFormatOptions} */
const MONTH = { month: 'short', year: 'numeric', timeZone: 'UTC' };

/**
 * @param {string} iso - A month, day or timestamp, ISO 8601.
 * @param {Intl.DateTimeFormatOptions} precision - `DAY` or `MONTH`.
 * @returns {string} For example "Mar 4, 2019" or "Aug 2007".
 */
function written(iso, precision) {
  return new Date(iso).toLocaleDateString(undefined, precision);
}

/**
 * @param {?string} first - The earlier date, ISO 8601.
 * @param {?string} last - The later date, ISO 8601.
 * @param {Intl.DateTimeFormatOptions} precision - `DAY` or `MONTH`.
 * @returns {string} "first – last", or a dash when there is no data yet.
 */
function dateRange(first, last, precision) {
  return first && last ? `${written(first, precision)} – ${written(last, precision)}` : '—';
}

/**
 * @param {number} n - How many.
 * @param {string} one - The noun for one of them.
 * @param {string} many - The noun for any other number.
 * @returns {string} For example "1 person" or "2,811 people".
 */
function counted(n, one, many) {
  return `${n.toLocaleString()} ${n === 1 ? one : many}`;
}

/**
 * Writes a total, naming AI's part of it only when there is some.
 * @param {number} total - Everyone's records.
 * @param {number} ai - How many of them AI accounts made.
 * @returns {string} For example "261,845" or "439,478 (187,203 by AI)".
 */
function withAiPart(total, ai) {
  return ai > 0 ? `${total.toLocaleString()} (${ai.toLocaleString()} by AI)` : total.toLocaleString();
}

/**
 * Writes a count of contributors, naming the AI accounts only when there are some.
 * @param {{human: number, ai: number}} counts - How many people and how many AI accounts.
 * @returns {string} For example "2,811 people" or "1,930 people and 1 AI".
 */
function contributors(counts) {
  const people = counted(counts.human, 'person', 'people');
  return counts.ai > 0 ? `${people} and ${counts.ai.toLocaleString()} AI` : people;
}

/**
 * @param {Record<string, any>} data - The Dataset API's answer.
 * @returns {Array<[string, string]>} Each row's name and value.
 */
function previewRows(data) {
  const counts = data.record_counts;
  const sources = Object.entries(data.imagery_sources)
    .map(([source, labels]) => `${source} (${counted(labels, 'label', 'labels')})`);
  return [
    ['City', [data.city_name, data.state_name, data.country_name].filter(Boolean).join(', ')],
    ['Launched', written(data.launch_date, DAY)],
    ['Labels', withAiPart(counts.labels, counts.ai_labels)],
    ['Validations', withAiPart(counts.validations, counts.ai_validations)],
    ['Label edits', counts.label_edits.toLocaleString()],
    ['Label clusters', counts.label_clusters.toLocaleString()],
    ['Streets', counts.streets.toLocaleString()],
    ['Regions', counts.regions.toLocaleString()],
    ['Labels placed', dateRange(data.temporal_coverage.first_label, data.temporal_coverage.last_label, DAY)],
    ['Imagery captured',
      dateRange(data.temporal_coverage.first_image_capture, data.temporal_coverage.last_image_capture, MONTH)],
    ['Imagery sources', sources.join(', ') || '—'],
    ['Labelers', contributors(data.contributors.labelers)],
    ['Validators', contributors(data.contributors.validators)],
    ['Taxonomy version', data.taxonomy_version],
    ['Labeling protocol version', data.labeling_protocol_version],
    ['Clustering version', data.clustering.code_version],
    ['License', data.license.name],
  ];
}

export const DatasetPreview = {
  /**
   * @param {object} options - Overrides for `config`.
   * @returns {typeof DatasetPreview} The preview, for chaining.
   */
  setup(options) {
    config = Object.assign(config, options);
    return this;
  },

  /** @returns {Promise} Resolves once the preview, or its failure message, is on the page. */
  init() {
    const container = document.getElementById(config.containerId);
    if (!container) {
      console.error(`Container element with id '${config.containerId}' not found.`);
      return Promise.reject(new Error('Container element not found'));
    }

    if (config.maxWidth) {
      container.style.maxWidth = `${config.maxWidth}px`;
      container.style.width = '100%';
      container.style.margin = '20px 0';
    }

    container.innerHTML = '<div class="loading-message">Loading dataset description...</div>';

    return fetch(`${config.apiBaseUrl}${config.endpoint}?utm_source=apiDocs`)
      .then((response) => {
        if (!response.ok) {
          throw new Error(`HTTP error! Status: ${response.status}`);
        }
        return response.json();
      })
      .then((data) => this.render(data, container))
      .catch((error) => {
        const message = `Failed to load the dataset description: ${util.escapeHTML(error.message)}`;
        container.innerHTML = `<div class="message message-error" role="alert">${message}</div>`;
        // The failure is already surfaced in the container above, and init() is fire-and-forget at its call site, so
        // re-rejecting here can only ever become an unhandled rejection.
      });
  },

  /**
   * @param {Record<string, any>} data - The Dataset API's answer.
   * @param {HTMLElement} container - Where the table goes.
   * @returns {HTMLTableElement} The rendered table.
   */
  render(data, container) {
    const table = document.createElement('table');
    table.className = 'ps-table';
    const tbody = document.createElement('tbody');
    previewRows(data).forEach(([name, value]) => {
      const row = document.createElement('tr');
      const header = document.createElement('th');
      header.scope = 'row';
      header.textContent = name;
      const cell = document.createElement('td');
      cell.textContent = value;
      row.append(header, cell);
      tbody.appendChild(row);
    });
    table.appendChild(tbody);

    container.innerHTML = '';
    container.appendChild(createApiTableWrapper(table, 'Dataset description'));
    return table;
  },
};
