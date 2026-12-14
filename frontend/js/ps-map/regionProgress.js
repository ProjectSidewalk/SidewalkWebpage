/**
 * What the Label Map's Progress view (#6150) says about a neighborhood, as plain functions over the properties
 * `addRegionsToMap` merges onto each region feature from `/regions/completionRates`. Nothing here touches the map or
 * the page, so the list, the card, the tooltip and the map's shading all derive their answers the same way.
 *
 * The percent a neighborhood shows and whether it still needs exploring are the backend's (`explored_percent`,
 * `needs_exploring`, and the same pair counting only current imagery): nothing here rounds a share or compares one
 * with 1, so no two parts of the page can disagree about a neighborhood a few meters short of done.
 */

/**
 * The region properties these helpers read.
 * @typedef {object} RegionProgressProps
 * @property {number} region_id
 * @property {string} name
 * @property {number} total_distance_m - Length of the region's streets.
 * @property {number} completed_distance_m - Length explored, streets on older imagery included.
 * @property {number} outdated_distance_m - Length explored on imagery that has since been replaced.
 * @property {number} current_imagery_distance_m - Length explored on the imagery the streets have today.
 * @property {number} explored_percent - Whole percent explored, 0 to 100, as the backend gives it.
 * @property {boolean} needs_exploring - Whether that percent is short of 100.
 * @property {number} current_imagery_percent - Whole percent explored on today's imagery, by the same rule.
 * @property {boolean} needs_current_imagery - Whether that percent is short of 100.
 * @property {string} [report_url] - The neighborhood's report, as the backend addresses it.
 * @property {[number, number]} [label_point] - [lng, lat] of the point inside the neighborhood furthest from its
 *     boundary, where a map label belongs.
 * @property {number} completionRate - Percent explored, 0 to 100, unrounded, as the older region popup uses.
 * @property {number} dist_remaining_converted - Distance left in the reader's unit (miles or kilometers).
 */

/**
 * Which streets count as covered: every explored one, or only those explored on the imagery they have today. The
 * Progress view's "Only count current imagery" checkbox switches the map, the list and the card from the first to
 * the second.
 * @typedef {'explored'|'current'} RegionMeasure
 */

/**
 * What a neighborhood needs: exploring, or, once explored, a second look at streets whose imagery has been replaced.
 * Counting only current imagery there is one need, exploring, since a street on older imagery then counts as left.
 * @typedef {'explore'|'recheck'} RegionNeed
 */

/**
 * A neighborhood in the "Needs help most" list, with the reason it is there.
 * @typedef {object} RankedRegion
 * @property {RegionProgressProps} props
 * @property {RegionNeed} need
 */

/**
 * A neighborhood as a row of the sidebar's list: one of the ranked ones, or, when the reader is looking one up by
 * name, any neighborhood with streets.
 * @typedef {object} ListedRegion
 * @property {RegionProgressProps} props
 * @property {?RegionNeed} need - What it needs, or null for a neighborhood with nothing left to do.
 */

/**
 * Something the neighborhood card offers: a way into Explore, or the neighborhood's report.
 * @typedef {object} CardAction
 * @property {'explore'|'report'} kind - Also names its wording (`labelmap:progress-cta-<kind>`).
 * @property {boolean} primary - Whether it is the filled button; otherwise the outlined one.
 * @property {'explore'|'reexplore'|'anyway'} [cta] - For Explore, the `_cta` its click logs: what the
 *     neighborhood needed when it was pressed.
 */

/**
 * The zoom span over which the Progress view hands the map over from the neighborhoods' shading to the streets
 * themselves. Out past `from` a neighborhood is a block of color with its percent on it; in past `to` it is an
 * outline and a faint tint, and the streets say what is left in the Streets rows' own colors, on a ground light
 * enough to read them against.
 */
export const HANDOFF_ZOOM = Object.freeze({ from: 13, to: 14.5 });

/**
 * How far along the handoff a zoom is.
 *
 * Usage: `handoffAt(12)` is 0, `handoffAt(13.75)` is 0.5, `handoffAt(16)` is 1.
 *
 * @param {number} zoom - The map's zoom.
 * @returns {number} From 0, the neighborhoods fully shaded, to 1, handed over to the streets.
 */
export function handoffAt(zoom) {
  const { from, to } = HANDOFF_ZOOM;
  return Math.min(1, Math.max(0, (zoom - from) / (to - from)));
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
 * @param {RegionMeasure} [measure='explored'] - Which streets count.
 * @returns {number} The whole percent of the region covered by that measure, 0 to 100, as the backend gives it.
 */
export function percentOf(props, measure = 'explored') {
  return measure === 'current' ? props.current_imagery_percent : props.explored_percent;
}

/**
 * @param {RegionProgressProps} props - A region's properties.
 * @param {RegionMeasure} [measure='explored'] - Which streets count.
 * @returns {number} The length of the region's streets covered by that measure, in meters.
 */
export function coveredMeters(props, measure = 'explored') {
  return measure === 'current' ? props.current_imagery_distance_m : props.completed_distance_m;
}

/**
 * What a neighborhood needs most, if anything. Exploring comes first: a neighborhood with streets nobody has seen
 * is listed for those, whatever else is true of it.
 * @param {RegionProgressProps} props - A region's properties.
 * @param {RegionMeasure} [measure='explored'] - Which streets count as covered.
 * @returns {?RegionNeed} The need, or null for a neighborhood that is done or has no streets.
 */
export function needOf(props, measure = 'explored') {
  if (!hasStreets(props)) return null;
  if (measure === 'current') return props.needs_current_imagery ? 'explore' : null;
  if (props.needs_exploring) return 'explore';
  return props.needs_current_imagery ? 'recheck' : null;
}

/**
 * The distance still to cover, in meters.
 * @param {RegionProgressProps} props - A region's properties.
 * @param {RegionMeasure} [measure='explored'] - Which streets count as covered.
 * @returns {number} Meters, never negative, and 0 for a neighborhood the backend counts as done by that measure.
 */
export function leftMeters(props, measure = 'explored') {
  if (needOf(props, measure) !== 'explore') return 0;
  return Math.max(0, props.total_distance_m - coveredMeters(props, measure));
}

/**
 * The neighborhoods that need help, the one needing it most first: those with streets left to explore, least
 * explored first, then the explored ones with streets to re-check, most to re-check first. Ties go by name, so the
 * order is the same on every load. Counting only current imagery, the second group joins the first: a street on
 * older imagery is then a street left.
 *
 * @param {RegionProgressProps[]} regions - Every region's properties.
 * @param {RegionMeasure} [measure='explored'] - Which streets count as covered.
 * @returns {RankedRegion[]} A new array; regions that are done or have no streets are left out.
 */
export function rankRegions(regions, measure = 'explored') {
  const byName = (a, b) => a.name.localeCompare(b.name);
  const explore = regions
    .filter((props) => needOf(props, measure) === 'explore')
    .sort((a, b) => (percentOf(a, measure) - percentOf(b, measure)
      || leftMeters(b, measure) - leftMeters(a, measure) || byName(a, b)));
  const recheck = regions
    .filter((props) => needOf(props, measure) === 'recheck')
    .sort((a, b) => b.outdated_distance_m - a.outdated_distance_m || byName(a, b));
  return [
    ...explore.map((props) => ({ props, need: /** @type {RegionNeed} */ ('explore') })),
    ...recheck.map((props) => ({ props, need: /** @type {RegionNeed} */ ('recheck') })),
  ];
}

/**
 * Every neighborhood a reader could look up by name: the ranked ones in their order, then those with nothing left
 * to do, by name. A region without streets is left out, as it is from the map's shading.
 *
 * @param {RegionProgressProps[]} regions - Every region's properties.
 * @param {RegionMeasure} [measure='explored'] - Which streets count as covered.
 * @returns {ListedRegion[]} A new array.
 */
export function listRegions(regions, measure = 'explored') {
  const done = regions
    .filter((props) => hasStreets(props) && needOf(props, measure) === null)
    .sort((a, b) => a.name.localeCompare(b.name));
  return [...rankRegions(regions, measure), ...done.map((props) => ({ props, need: null }))];
}

/**
 * A name or a search as it is compared: without accents and without case, so "cote" finds "Côte-des-Neiges" and
 * "CEDAR" finds "Cedar Lane".
 *
 * Usage: `foldName('  Côte-des-Neiges ')` is `'cote-des-neiges'`.
 *
 * @param {string} text - A neighborhood's name, or what the reader typed.
 * @returns {string} The text trimmed, lower-cased, with its combining marks removed.
 */
export function foldName(text) {
  return String(text ?? '').normalize('NFD').replace(/\p{M}+/gu, '').toLowerCase().trim();
}

/**
 * The neighborhoods whose name contains what the reader typed, in the order they were given.
 *
 * @param {ListedRegion[]} listed - The neighborhoods to look through, as `listRegions` orders them.
 * @param {string} query - What the reader typed.
 * @returns {ListedRegion[]} The matches; all of `listed` for a search that is empty once trimmed.
 */
export function findRegions(listed, query) {
  const wanted = foldName(query);
  return wanted === '' ? listed.slice() : listed.filter(({ props }) => foldName(props.name).includes(wanted));
}

/**
 * The address of a neighborhood's report, if the backend gave one that stays on this site.
 * @param {RegionProgressProps} props - A region's properties.
 * @returns {?string} A path on this site, or null.
 */
export function reportUrl(props) {
  const url = props.report_url;
  // A browser reads a backslash as "/" and drops tabs and newlines before parsing, so a path that starts with "/"
  // and a backslash, or has a tab in it, can leave the site as surely as "//host" does.
  return typeof url === 'string' && /^\/(?![/\\])[^\\\s]*$/.test(url) ? url : null;
}

/**
 * The neighborhood card's buttons, in the order they are drawn: Explore, then the report. The order never changes,
 * so a button is where it was on the last card; which one is filled does. Exploring leads while streets are left
 * by the measure in force, and the report once the neighborhood reads 100% by it, when it is what there is to see.
 * Explore is a desktop tool, so on a phone the card has no way into it and says so (`mobileNote`); the report works
 * everywhere.
 *
 * Usage: for a neighborhood at 64% on a computer, `cardActions(props).actions` is
 * `[{ kind: 'explore', primary: true, cta: 'explore' }, { kind: 'report', primary: false }]`.
 *
 * @param {RegionProgressProps} props - The neighborhood.
 * @param {object} [options]
 * @param {boolean} [options.mobile=false] - Whether the reader is on a phone.
 * @param {RegionMeasure} [options.measure='explored'] - Which streets count as covered, which decides the filled
 *     button. The `cta` logged stays what the neighborhood needs with every explored street counted, so the log
 *     reads the same whichever way the reader was counting.
 * @returns {{actions: CardAction[], mobileNote: boolean}} The buttons, and whether to say that exploring happens
 *     on a computer. A neighborhood without streets gets neither.
 */
export function cardActions(props, { mobile = false, measure = 'explored' } = {}) {
  if (!hasStreets(props)) return { actions: [], mobileNote: false };
  const need = needOf(props);
  const exploringLeads = needOf(props, measure) === 'explore';
  /** @type {CardAction[]} */
  const actions = [];
  if (!mobile) {
    const cta = need === 'explore' ? 'explore' : (need === 'recheck' ? 'reexplore' : 'anyway');
    actions.push({ kind: 'explore', primary: exploringLeads, cta });
  }
  if (reportUrl(props)) actions.push({ kind: 'report', primary: mobile || !exploringLeads });
  return { actions, mobileNote: mobile };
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
