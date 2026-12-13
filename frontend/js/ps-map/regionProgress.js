/**
 * What the Label Map's Progress view (#6150) says about a neighborhood, as plain functions over the properties
 * `addRegionsToMap` merges onto each region feature from `/regions/completionRates`. Nothing here touches the map or
 * the page, so the list, the card, the tooltip and the map's shading all derive their numbers the same way.
 *
 * A measure is one of the backend's `RegionProgressMeasure` values: its `name` and the `rateField` holding its share
 * (0 to 1) on a region. The page reads both from the server-rendered switch, so no measure is declared here.
 */

/**
 * A way of counting progress, as the server-rendered measure switch describes it.
 * @typedef {object} ProgressMeasure
 * @property {string} name - The measure's name in the URL and in translation keys ('explored', 'uptodate').
 * @property {string} rateField - The region property holding this measure's share, from 0 to 1.
 */

/**
 * The region properties these helpers read.
 * @typedef {object} RegionProgressProps
 * @property {number} region_id
 * @property {string} name
 * @property {number} total_distance_m - Length of the region's streets.
 * @property {number} completed_distance_m - Length explored, streets needing a re-audit included.
 * @property {number} outdated_distance_m - Length explored on imagery that has since been replaced.
 * @property {number} rate - Share explored, 0 to 1.
 * @property {number} up_to_date_rate - Share explored on the imagery in use now, 0 to 1.
 * @property {number} completionRate - Percent explored, 0 to 100, as the older region popup and its log entry use.
 * @property {number} dist_remaining_converted - Distance left in the reader's unit (miles or kilometers).
 */

/**
 * A share as the whole percent to show. Floored, so a neighborhood at 99.6% never reads "100%" beside a button that
 * says there is still work; the nudge keeps a share like 0.29, which is 28.999… as a product, from losing a point.
 *
 * Usage: `percentOf(0.996)` is 99; `percentOf(1)` is 100; `percentOf(undefined)` is 0.
 *
 * @param {number} share - A share from 0 to 1.
 * @returns {number} A whole percent from 0 to 100.
 */
export function percentOf(share) {
  if (!Number.isFinite(share)) return 0;
  return Math.min(100, Math.max(0, Math.floor(share * 100 + 1e-9)));
}

/**
 * Whether a share counts as all of it. Asked through `percentOf`, so "done" and "100%" are one fact: a share a
 * rounding error short of 1 reads 100%, and must not also be listed as needing work.
 * @param {number} share - A share from 0 to 1.
 * @returns {boolean}
 */
export function isWhole(share) {
  return percentOf(share) === 100;
}

/**
 * @param {RegionProgressProps} props - A region's properties.
 * @returns {boolean} Whether the region has any street to explore. One without is drawn and listed as nothing.
 */
export function hasStreets(props) {
  return props.total_distance_m > 0;
}

/**
 * @param {RegionProgressProps} props - A region's properties.
 * @param {ProgressMeasure} measure - The measure in force.
 * @returns {boolean} Whether any of the region's street distance is still to do under the measure.
 */
export function needsWork(props, measure) {
  return hasStreets(props) && !isWhole(props[measure.rateField]);
}

/**
 * The distance still to do under a measure, in meters.
 * @param {RegionProgressProps} props - A region's properties.
 * @param {ProgressMeasure} measure - The measure in force.
 * @returns {number} Meters, never negative, and 0 once the share reads 100%.
 */
export function remainingMeters(props, measure) {
  if (isWhole(props[measure.rateField])) return 0;
  return Math.max(0, props.total_distance_m * (1 - props[measure.rateField]));
}

/**
 * The neighborhoods that still need work under a measure, the one furthest from done first. Ties go by name, so the
 * order is the same on every load.
 *
 * @param {RegionProgressProps[]} regions - Every region's properties.
 * @param {ProgressMeasure} measure - The measure in force.
 * @returns {RegionProgressProps[]} A new array; regions without streets or already done are left out.
 */
export function rankRegions(regions, measure) {
  return regions
    .filter((props) => needsWork(props, measure))
    .sort((a, b) => a[measure.rateField] - b[measure.rateField] || a.name.localeCompare(b.name));
}

/**
 * @param {RegionProgressProps[]} regions - Every region's properties.
 * @returns {boolean} Whether any explored street in the city needs a re-audit. Where none does, the two measures are
 *     the same number and the page offers no choice between them.
 */
export function anyOutdated(regions) {
  return regions.some((props) => props.outdated_distance_m > 0);
}

/**
 * The `distanceLeft` bucket the neighborhood call-to-action logs, shared by the landing map's tooltip and the Label
 * Map's card so one query covers both.
 *
 * @param {object} props - A region's properties as `addRegionsToMap` leaves them.
 * @param {number} props.completionRate - Percent explored, 0 to 100.
 * @param {number} props.dist_remaining_converted - Distance left in the reader's unit (miles or kilometers).
 * @returns {'0'|'<1'|'1'|'>1'} The bucket.
 */
export function distanceLeftBucket(props) {
  const rounded = Math.round(props.dist_remaining_converted);
  if (props.completionRate === 100) return '0';
  if (rounded === 0) return '<1';
  return rounded === 1 ? '1' : '>1';
}

/**
 * The activity a click on a neighborhood's call to action logs.
 *
 * Usage: `regionCtaActivity('labelmap-choropleth', props)` is
 * `'Click_module=labelmap-choropleth_regionId=5_distanceLeft=>1_needsReaudit=false_target=audit'`.
 *
 * @param {string} mapName - The map's HTML id, which names the module in the log.
 * @param {Pick<RegionProgressProps, 'region_id'|'outdated_distance_m'|'completionRate'|'dist_remaining_converted'>}
 *     props - A region's properties as `addRegionsToMap` leaves them.
 * @returns {string} The activity string.
 */
export function regionCtaActivity(mapName, props) {
  const needsReaudit = (props.outdated_distance_m || 0) > 0;
  return `Click_module=${mapName}_regionId=${props.region_id}`
    + `_distanceLeft=${distanceLeftBucket(props)}_needsReaudit=${needsReaudit}_target=audit`;
}
