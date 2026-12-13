/**
 * The wording of the Label Map's neighborhood progress (#6150): every percent, distance and sentence the list, the
 * card, the tooltip, the legend and the map's own labels show, in one place, so the same neighborhood never reads two
 * ways on one page.
 */

import i18next from 'i18next';
import { util } from '../common/utilities.js';
import { kmsToMiles } from '../common/utilitiesMath.js';
import { percentOf, remainingMeters } from './regionProgress.js';

/** @typedef {import('./regionProgress.js').ProgressMeasure} ProgressMeasure */
/** @typedef {import('./regionProgress.js').RegionProgressProps} RegionProgressProps */

/** Under a tenth of a mile or kilometer, a distance reads better in feet or meters than as "0.0". */
const SMALL_UNIT_BELOW = 0.1;
/** The smallest step the short-distance format has, in each system's own unit. */
const SMALLEST_STEP_M = { metric: 25, imperial: 25 * 0.3048 };

/** @type {Map<string, Intl.NumberFormat>} */
const percentFormats = new Map();

/**
 * A share as this language writes a percent: "64%", "64 %".
 * @param {number} share - A share from 0 to 1.
 * @returns {string} The whole percent, floored as `percentOf` floors it.
 */
export function percentText(share) {
  // Built once per language: a big city asks for a thousand of these at a time (every neighborhood, each measure).
  let format = percentFormats.get(i18next.language);
  if (!format) {
    format = new Intl.NumberFormat(i18next.language, { style: 'percent', maximumFractionDigits: 0 });
    percentFormats.set(i18next.language, format);
  }
  return format.format(percentOf(share) / 100);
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
 * A neighborhood's progress under a measure: "64% explored", "45% up to date".
 * @param {RegionProgressProps} props - A region's properties.
 * @param {ProgressMeasure} measure - The measure to read.
 * @returns {string}
 */
export function valueText(props, measure) {
  return i18next.t(`labelmap:progress-value-${measure.name}`, { percent: percentText(props[measure.rateField]) });
}

/**
 * The hover tooltip's one line: "Cedar Lane · 64% explored".
 * @param {RegionProgressProps} props - A region's properties.
 * @param {ProgressMeasure} measure - The measure in force.
 * @returns {string} Plain text; the caller sets it as text, never as markup.
 */
export function tooltipText(props, measure) {
  if (!(props.total_distance_m > 0)) return props.name;
  return i18next.t('labelmap:progress-tooltip', {
    name: props.name, value: valueText(props, measure), interpolation: { escapeValue: false },
  });
}

/**
 * A list row's accessible name: "Cedar Lane, 64% explored, 3.6 mi left".
 * @param {RegionProgressProps} props - A region's properties.
 * @param {ProgressMeasure} measure - The measure in force.
 * @returns {string} Plain text for an `aria-label`.
 */
export function rowName(props, measure) {
  return i18next.t('labelmap:progress-row', {
    name: props.name,
    value: valueText(props, measure),
    distance: distanceText(remainingMeters(props, measure)),
    interpolation: { escapeValue: false },
  });
}
