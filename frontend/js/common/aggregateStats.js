/**
 * Project Sidewalk Statistics Aggregator
 *
 * This module fetches aggregated statistics from the Project Sidewalk API (/v3/api/aggregateStats) to populate the API
 * documentation landing page with real-time data.
 */

import i18next from 'i18next';
import { peopleCount, showAiCaptions } from './statCaption.js';
import { util } from './utilities.js';
import './utilitiesMath.js';

/**
 * Configuration object for the statistics aggregator.
 */
export const CONFIG = {
  AGGREGATE_STATS_ENDPOINT: '/v3/api/aggregateStats',
  REQUEST_TIMEOUT: 15000, // 15 seconds
  RETRY_ATTEMPTS: 2,
  RETRY_DELAY: 1000, // 1 second
};

/**
 * Aggregated statistics data structure from the API.
 * @typedef {object} AggregatedStats
 * @property {string} status - API response status
 * @property {number} km_explored - Total kilometers explored, counting a street once per completed audit
 * @property {number} km_explored_no_overlap - Total kilometers of streets with a completed audit, each counted once
 * @property {number} km_mapped - Total kilometers of mapped streets, the distance the site shows
 * @property {number} total_labels - Total number of labels contributed, AI's included
 * @property {number} ai_labels - The part of total_labels placed by AI accounts
 * @property {number} total_validations - Total number of validations, AI's included
 * @property {number} ai_validations - The part of total_validations cast by AI accounts
 * @property {number} num_cities - Total number of deployed cities
 * @property {number} num_countries - Total number of countries
 * @property {number} num_languages - Total number of supported languages
 * @property {object} by_label_type - Label statistics by type
 */

/**
 * Fetches data from a URL with timeout and retry logic.
 *
 * Timeouts are retried like any other failure: the server finishes computing an aborted request and caches the
 * result, so a follow-up attempt typically succeeds quickly even when the first one timed out (#4600).
 *
 * @param {string} url - The URL to fetch data from
 * @param {number} [timeout=CONFIG.REQUEST_TIMEOUT] - Request timeout in milliseconds
 * @param {number} [retries=CONFIG.RETRY_ATTEMPTS] - Number of retry attempts
 * @returns {Promise<object>} The parsed JSON response
 * @throws {Error} When the request fails after all retries
 *
 * @example
 * const data = await fetchWithRetry('/v3/api/aggregateStats');
 */
async function fetchWithRetry(url, timeout = CONFIG.REQUEST_TIMEOUT, retries = CONFIG.RETRY_ATTEMPTS) {
  try {
    const response = await fetch(url, {
      signal: AbortSignal.timeout(timeout),
      headers: {
        Accept: 'application/json',
      },
    });

    if (!response.ok) {
      throw new Error(`HTTP ${response.status}: ${response.statusText}`);
    }

    return await response.json();
  } catch (error) {
    // Aborts surface as "signal is aborted without reason" — rewrap them into something a reader can act on.
    const isTimeout = error.name === 'TimeoutError' || error.name === 'AbortError';
    const friendlyError = isTimeout ? new Error(`Request timed out after ${timeout / 1000} seconds`) : error;

    if (retries > 0) {
      console.warn(`Request failed, retrying... (${retries} attempts left)`, friendlyError.message);
      await new Promise((resolve) => setTimeout(resolve, CONFIG.RETRY_DELAY));
      return fetchWithRetry(url, timeout, retries - 1);
    }

    throw friendlyError;
  }
}

/**
 * Fetches aggregated statistics from the Project Sidewalk API.
 *
 * @returns {Promise<AggregatedStats>} The aggregated statistics object
 * @throws {Error} When the API request fails or returns invalid data
 *
 * @example
 * const stats = await fetchAggregateStats();
 * console.log(`Total cities: ${stats.num_cities}`);
 */
export async function fetchAggregateStats() {
  try {
    const response = await fetchWithRetry(CONFIG.AGGREGATE_STATS_ENDPOINT);

    // Validate that we have the expected fields
    const requiredFields = ['km_mapped', 'total_labels', 'ai_labels', 'total_validations', 'ai_validations',
      'num_cities', 'num_countries', 'num_languages'];
    const missingFields = requiredFields.filter((field) => typeof response[field] !== 'number');

    if (missingFields.length > 0) {
      throw new Error(`Missing or invalid fields in API response: ${missingFields.join(', ')}`);
    }

    return /** @type {AggregatedStats} */ (response);
  } catch (error) {
    console.error('Failed to fetch aggregate statistics:', error);
    throw new Error(`Unable to fetch aggregate statistics: ${error.message}`, { cause: error });
  }
}

/**
 * Formats numbers with appropriate units and thousands separators.
 *
 * @param {number} value - The number to format
 * @param {string} [unit=''] - Optional unit to append
 * @returns {string} Formatted number string
 *
 * @example
 * formatNumber(1234567) // "1,234,567"
 * formatNumber(1234.5, 'km') // "1,235 km"
 */
function formatNumber(value, unit = '') {
  const roundedValue = Math.round(value);
  const formattedValue = i18next.t('common:format-number', { val: roundedValue });
  return unit ? `${formattedValue} ${unit}` : formattedValue;
}

/**
 * Formats distance in both kilometers and miles.
 *
 * @param {number} kilometers - Distance in kilometers
 * @returns {string} Formatted distance string with both km and miles
 *
 * @example
 * formatDistance(1000) // "1,000 km (621 mi)"
 */
function formatDistance(kilometers) {
  const miles = util.math.kmsToMiles(kilometers);
  return `${formatNumber(kilometers, 'km')} (${formatNumber(miles, 'mi')})`;
}

/**
 * Updates the paragraph with aggregated statistics.
 *
 * @param {AggregatedStats} stats - The aggregated statistics object
 *
 * @example
 * updateStatsDisplay(aggregatedStats);
 */
function updateStatsDisplay(stats) {
  // The site shows people's work as the big number, with AI's share in the caption (statCaption.js).
  const shown = {
    ...stats,
    people_labels: peopleCount(stats.total_labels, stats.ai_labels),
    people_validations: peopleCount(stats.total_validations, stats.ai_validations),
  };

  // Update main stats paragraph (API landing page).
  const mainTargetParagraph = document.getElementById('project-sidewalk-aggregate-stats');
  if (mainTargetParagraph) {
    mainTargetParagraph.innerHTML = `
      Join our movement that spans the globe. Working with local community groups and governmental partners, we have
      deployed Project Sidewalk in <strong>${util.escapeHTML(stats.num_cities)} cities</strong> across
      <strong>${util.escapeHTML(stats.num_countries)} countries</strong> and
      <strong>${util.escapeHTML(stats.num_languages)} natively translated languages</strong>, including Spanish,
      German, and Chinese. Together, our users have assessed over
      <strong>${util.escapeHTML(formatDistance(stats.km_mapped))}</strong> of city streets, contributing
      <strong>${util.escapeHTML(formatNumber(shown.people_labels))} labels</strong> and
      <strong>${util.escapeHTML(formatNumber(shown.people_validations))} validations</strong>. This is more than just
      data; it's the foundation for more inclusive and accessible cities.
    `;
  }

  // Update live-number placeholders on localized pages (e.g. About). The server renders config-derived counts as
  // the crawlable no-JS fallback; only the number's textContent is replaced so the translated copy around it is
  // untouched. Loading/error states deliberately leave the fallback numbers in place.
  document.querySelectorAll('[data-live-stat]').forEach((el) => {
    el.textContent = formatNumber(shown[/** @type {HTMLElement} */ (el).dataset.liveStat]);
  });
  showAiCaptions(document, { labels: stats.ai_labels, validations: stats.ai_validations });

  // Update cities page intro paragraph.
  const citiesTargetParagraph = document.getElementById('cities-deployment-stats');
  if (citiesTargetParagraph) {
    citiesTargetParagraph.innerHTML = `
      Project Sidewalk is deployed in <strong>${util.escapeHTML(stats.num_cities)} cities</strong> across
      <strong>${util.escapeHTML(stats.num_countries)} countries</strong>. The Cities API lists all Project Sidewalk
      deployment sites, including the city's name, ID, and URL as well as geographic information such as the city
      center point <code>lat, lng</code> and bounding box.
    `;
  }
}

/**
 * Displays a loading state in target paragraphs.
 */
function showLoadingState() {
  const mainTargetParagraph = document.getElementById('project-sidewalk-aggregate-stats');
  if (mainTargetParagraph) {
    mainTargetParagraph.innerHTML = `<em>Loading Project Sidewalk statistics...</em>`;
  }

  const citiesTargetParagraph = document.getElementById('cities-deployment-stats');
  if (citiesTargetParagraph) {
    citiesTargetParagraph.innerHTML = `
      Project Sidewalk is deployed in multiple cities across several countries. The Cities API lists all Project
      Sidewalk deployment sites, including the city's name, ID, and URL as well as geographic information such as the
      city center point <code>lat, lng</code> and bounding box.
    `;
  }
}

/**
 * Displays an error state in target paragraphs with fallback content.
 *
 * @param {Error} error - The error object
 */
function showErrorState(error) {
  const mainTargetParagraph = document.getElementById('project-sidewalk-aggregate-stats');
  if (mainTargetParagraph) {
    mainTargetParagraph.innerHTML = `
      Working with local community groups and governmental partners, we have deployed Project Sidewalk in multiple
      cities across several countries and natively translated languages, including Spanish, German, and Chinese.
      Together, our users have assessed thousands of kilometers of city streets.
      <br><small><em>Note: Unable to load real-time statistics. ${util.escapeHTML(error.message)}</em></small>
    `;
  }

  const citiesTargetParagraph = document.getElementById('cities-deployment-stats');
  if (citiesTargetParagraph) {
    citiesTargetParagraph.innerHTML = `
      Project Sidewalk is deployed in multiple cities across several countries. The Cities API lists all Project
      Sidewalk deployment sites, including the city's name, ID, and URL as well as geographic information such as the
      city center point <code>lat, lng</code> and bounding box.
      <br><small><em>Note: Unable to load real-time statistics. ${util.escapeHTML(error.message)}</em></small>
    `;
  }
}

/**
 * Main function to load and display Project Sidewalk statistics aggregated statistics from the API.
 * @returns {Promise<void>}
 */
export async function loadProjectSidewalkStats() {
  try {
    showLoadingState();
    const aggregatedStats = await fetchAggregateStats();
    updateStatsDisplay(aggregatedStats);
  } catch (error) {
    console.error('Failed to load Project Sidewalk statistics:', error);
    showErrorState(error);
  }
}

// Auto-initialize when translations are ready.
window.appManager.ready(() => {
  loadProjectSidewalkStats();
});
