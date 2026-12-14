/**
 * The wording of the Label Map's neighborhood progress (#6150): every percent, distance and sentence the list, the
 * card, the tooltip, the legend and the map's own labels show, in one place, so the same neighborhood never reads two
 * ways on one page.
 */

import i18next from 'i18next';
import { util } from '../common/utilities.js';
import { kmsToMiles } from '../common/utilitiesMath.js';
import { hasStreets, streetSplit, unexploredMeters } from './regionProgress.js';

/** @typedef {import('./regionProgress.js').RegionNeed} RegionNeed */
/** @typedef {import('./regionProgress.js').RegionProgressProps} RegionProgressProps */

/** Under a tenth of a mile or kilometer, a distance reads better in feet or meters than as "0.0". */
const SMALL_UNIT_BELOW = 0.1;
/** The smallest step the short-distance format has, in each system's own unit. */
const SMALLEST_STEP_M = { metric: 25, imperial: 25 * 0.3048 };

/** @type {Map<string, Intl.NumberFormat>} */
const percentFormats = new Map();

/**
 * A whole percent as this language writes one: "64%", "64 %".
 * @param {number} percent - A whole percent from 0 to 100, as the backend's `explored_percent` is.
 * @returns {string}
 */
export function percentText(percent) {
  // Built once per language: a big city asks for hundreds of these at a time.
  let format = percentFormats.get(i18next.language);
  if (!format) {
    format = new Intl.NumberFormat(i18next.language, { style: 'percent', maximumFractionDigits: 0 });
    percentFormats.set(i18next.language, format);
  }
  return format.format(Number.isFinite(percent) ? percent / 100 : 0);
}

/**
 * A distance in the reader's units: "3.6 mi", or "250 ft" once it is too short for a decimal to say anything.
 * Never "0": a distance worth mentioning is at least the short format's smallest step.
 *
 * @param {number} meters - The distance in meters.
 * @returns {string} The distance with its unit.
 */
export function distanceText(meters) {
  const metric = util.isMetric();
  const large = metric ? meters / 1000 : kmsToMiles(meters / 1000);
  if (large >= SMALL_UNIT_BELOW) return util.longDistanceToString(meters / 1000, 1);
  return util.distanceToString(Math.max(meters, metric ? SMALLEST_STEP_M.metric : SMALLEST_STEP_M.imperial));
}

/**
 * How much of a neighborhood is explored: "64% explored".
 * @param {RegionProgressProps} props - A region's properties.
 * @returns {string}
 */
export function exploredText(props) {
  return i18next.t('labelmap:progress-explored', { percent: percentText(props.explored_percent) });
}

/**
 * The card's key to its bar: one line per part of the neighborhood's streets that is not empty, in the bar's
 * order. "3.8 mi explored, up to date", "21.6 mi explored, newer imagery available", "72.2 mi left to explore".
 * @param {RegionProgressProps} props - A region's properties.
 * @returns {{part: 'current'|'newer'|'left', text: string}[]}
 */
export function streetKey(props) {
  const split = streetSplit(props);
  const keys = { current: 'progress-key-current', newer: 'progress-key-newer', left: 'progress-left' };
  return /** @type {('current'|'newer'|'left')[]} */ (['current', 'newer', 'left'])
    .filter((part) => split[part] > 0)
    .map((part) => ({ part, text: i18next.t(`labelmap:${keys[part]}`, { distance: distanceText(split[part]) }) }));
}

/**
 * How much of an explored neighborhood has newer imagery to look at: "3.2 mi with newer imagery".
 * @param {RegionProgressProps} props - A region's properties.
 * @returns {string}
 */
export function recheckText(props) {
  return i18next.t('labelmap:progress-recheck', { distance: distanceText(props.outdated_distance_m) });
}

/**
 * The hover tooltip's one line: "Cedar Lane · 64% explored".
 * @param {RegionProgressProps} props - A region's properties.
 * @returns {string} Plain text; the caller sets it as text, never as markup.
 */
export function tooltipText(props) {
  if (!hasStreets(props)) return props.name;
  return i18next.t('labelmap:progress-tooltip', {
    name: props.name, value: exploredText(props), interpolation: { escapeValue: false },
  });
}

/**
 * A list row's accessible name: "Cedar Lane, 64% explored, 3.6 mi left" for a neighborhood with streets to explore,
 * "Sagamore Park, 3.2 mi with newer imagery" for an explored one, and "Windsor Park, 100% explored" for one with
 * nothing left, which is listed only when the reader looks it up by name.
 * @param {RegionProgressProps} props - A region's properties.
 * @param {?RegionNeed} need - Why the neighborhood is listed, or null for one with nothing left to do.
 * @returns {string} Plain text for an `aria-label`.
 */
export function rowName(props, need) {
  if (need === null) {
    return i18next.t('labelmap:progress-row-done', {
      name: props.name, value: exploredText(props), interpolation: { escapeValue: false },
    });
  }
  if (need === 'recheck') {
    return i18next.t('labelmap:progress-row-recheck', {
      name: props.name, value: recheckText(props), interpolation: { escapeValue: false },
    });
  }
  return i18next.t('labelmap:progress-row', {
    name: props.name,
    value: exploredText(props),
    distance: distanceText(unexploredMeters(props)),
    interpolation: { escapeValue: false },
  });
}
