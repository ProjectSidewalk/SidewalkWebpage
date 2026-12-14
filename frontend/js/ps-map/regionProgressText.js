/**
 * The wording of the Label Map's neighborhood progress (#6150): every percent, distance and sentence the list, the
 * card, the tooltip, the legend and the map's own labels show, in one place, so the same neighborhood never reads two
 * ways on one page.
 */

import i18next from 'i18next';
import { util } from '../common/utilities.js';
import { kmsToMiles } from '../common/utilitiesMath.js';
import { coveredMeters, hasStreets, leftMeters, percentOf } from './regionProgress.js';

/** @typedef {import('./regionProgress.js').RegionMeasure} RegionMeasure */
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
 * How much of a neighborhood is covered: "64% explored", or "12% explored on current imagery".
 * @param {RegionProgressProps} props - A region's properties.
 * @param {RegionMeasure} [measure='explored'] - Which streets count.
 * @returns {string}
 */
export function coverageText(props, measure = 'explored') {
  const key = measure === 'current' ? 'labelmap:progress-explored-current' : 'labelmap:progress-explored';
  return i18next.t(key, { percent: percentText(percentOf(props, measure)) });
}

/**
 * What one of the card's bars shows, in numbers: "26% · 25.4 / 97.6 mi". Both lengths are in one unit, named once,
 * and the second is the whole neighborhood's, so two bars of one card read against the same total. A neighborhood
 * too small for a decimal of a mile or kilometer to say anything gets both in feet or meters, to the foot or meter:
 * rounded to the short format's steps, two lengths this close would no longer agree with their percent.
 * @param {RegionProgressProps} props - A region's properties.
 * @param {RegionMeasure} measure - Which streets the bar counts.
 * @returns {string}
 */
export function barText(props, measure) {
  const total = props.total_distance_m;
  const small = (util.isMetric() ? total / 1000 : kmsToMiles(total / 1000)) < SMALL_UNIT_BELOW;
  const smallFormat = (withUnit) => `distance(style: fine; precision: 0${withUnit ? '' : '; unit: false'})`;
  const length = (meters, withUnit) => (small
    ? i18next.services.formatter.format(meters, smallFormat(withUnit), i18next.language, {})
    : util.longDistanceToString(meters / 1000, 1, withUnit));
  return i18next.t('labelmap:progress-bar-value', {
    percent: percentText(percentOf(props, measure)),
    // Never past the total, which a covered length computed a moment after it can be.
    covered: length(Math.min(Math.max(0, coveredMeters(props, measure)), total), false),
    total: length(total, true),
  });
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
 * @param {RegionMeasure} [measure='explored'] - Which streets count.
 * @returns {string} Plain text; the caller sets it as text, never as markup.
 */
export function tooltipText(props, measure = 'explored') {
  if (!hasStreets(props)) return props.name;
  return i18next.t('labelmap:progress-tooltip', {
    name: props.name, value: coverageText(props, measure), interpolation: { escapeValue: false },
  });
}

/**
 * A list row's accessible name: "Cedar Lane, 64% explored, 3.6 mi left" for a neighborhood with streets to explore,
 * "Sagamore Park, 3.2 mi with newer imagery" for an explored one, and "Windsor Park, 100% explored" for one with
 * nothing left, which is listed only when the reader looks it up by name.
 * @param {RegionProgressProps} props - A region's properties.
 * @param {?RegionNeed} need - Why the neighborhood is listed, or null for one with nothing left to do.
 * @param {RegionMeasure} [measure='explored'] - Which streets count as covered.
 * @returns {string} Plain text for an `aria-label`.
 */
export function rowName(props, need, measure = 'explored') {
  if (need === null) {
    return i18next.t('labelmap:progress-row-done', {
      name: props.name, value: coverageText(props, measure), interpolation: { escapeValue: false },
    });
  }
  if (need === 'recheck') {
    return i18next.t('labelmap:progress-row-recheck', {
      name: props.name, value: recheckText(props), interpolation: { escapeValue: false },
    });
  }
  return i18next.t('labelmap:progress-row', {
    name: props.name,
    value: coverageText(props, measure),
    distance: distanceText(leftMeters(props, measure)),
    interpolation: { escapeValue: false },
  });
}
