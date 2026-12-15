/**
 * The neighborhood card's sentence on imagery age (#6150): how much of a neighborhood was explored on imagery that
 * newer imagery has since replaced. "Newer imagery (up to 2026) is available for 46.5 km of explored streets.
 * Explore again to see what's changed."
 *
 * A length, not a percent: the bars above already give percents of the neighborhood, and a third would invite
 * subtracting them, which does not give it. Only the latest newest year, and nothing of the years the streets were
 * explored on: streets can have left off years apart, and any one such year or range misleads for some mix of them.
 *
 * The backend decides what may be claimed (`/regions/:regionId/imageryAge`): whether the neighborhood is
 * `unexplored`, `current` or `behind`, and when behind, the percent, the length and the years. Every year is a year
 * the imagery was captured, never a date anyone explored. A neighborhood nobody has explored gets no sentence: the
 * bars already say so.
 */

import i18next from 'i18next';
import { distanceText } from './regionProgressText.js';

/**
 * A region's imagery age, as `/regions/:regionId/imageryAge` reports it.
 * @typedef {object} RegionImageryAge
 * @property {number} region_id
 * @property {'unexplored'|'current'|'behind'} state - What can be said of the neighborhood.
 * @property {number} [behind_distance_m] - When behind: the length of the streets behind.
 * @property {number} [newest_year] - When behind: the latest year of their newest imagery.
 */

/** @type {Map<number, Promise<?RegionImageryAge>>} One request per neighborhood per page load. */
const requests = new Map();

/**
 * Asks for a neighborhood's imagery age, once: a card reopened on the same neighborhood reuses the answer.
 * @param {number} regionId - The region.
 * @returns {Promise<?RegionImageryAge>} The answer, or null when it could not be had; a failure is asked again the
 *     next time.
 */
export function fetchImageryAge(regionId) {
  const id = Number(regionId);
  if (!requests.has(id)) {
    const request = fetch(`/regions/${id}/imageryAge`)
      .then((response) => (response.ok ? response.json() : null))
      .catch(() => null)
      .then((age) => {
        if (age === null) requests.delete(id);
        return age;
      });
    requests.set(id, request);
  }
  return requests.get(id);
}

/**
 * What the card says of a neighborhood's imagery age, as HTML: the translation bolds its lead, and every value in it
 * is escaped.
 * @param {RegionImageryAge} age - The neighborhood's imagery age.
 * @param {object} [options]
 * @param {boolean} [options.exploreAgain=false] - Whether to ask the reader to explore the streets again: only where
 *     Explore opens the newest imagery and the card offers Explore, or the invitation would lead to the old imagery.
 * @returns {?string} The sentence's HTML, or null when there is nothing to say.
 *
 * @example
 * imageryAgeHtml({ region_id: 7, state: 'behind', behind_distance_m: 46468, newest_year: 2026 },
 *   { exploreAgain: true });
 * // "<strong>Newer imagery (up to 2026)</strong> is available for 46.5 km of explored streets. Explore again to
 * //  see what's changed."
 */
export function imageryAgeHtml(age, { exploreAgain = false } = {}) {
  if (age.state === 'current') return i18next.t('labelmap:progress-age-current');
  if (age.state !== 'behind' || age.newest_year === undefined) return null;
  // One message with the invitation and one without, not two joined: a language decides how its sentences meet.
  return i18next.t(`labelmap:${exploreAgain ? 'progress-age-behind-explore' : 'progress-age-behind'}`, {
    distance: distanceText(age.behind_distance_m),
    newest: age.newest_year,
    interpolation: { escapeValue: true },
  });
}
