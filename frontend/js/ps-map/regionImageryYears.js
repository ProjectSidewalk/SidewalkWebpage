/**
 * The neighborhood card's imagery-year chart (#6150): a small mirrored bar chart on one axis of years. Above the
 * axis, street length by the year of the imagery it was explored on; below it, street length by the year of the
 * newest imagery those streets have now. Where the top sits to the left of the bottom, newer imagery has arrived
 * since the streets were explored.
 *
 * The backend sends the two series and decides what a sentence may claim (`/regions/:regionId/imageryYears`): the
 * year holding the most length in each, and whether the streets were explored on the newest imagery they have. In
 * that last case there is nothing to compare, so a sentence stands in for the chart. A screen reader gets the
 * sentence in every case, as the chart's name.
 *
 * A street with no dated imagery is in neither series (the backend says which), so the bars need not add up to
 * the lengths the card's two progress bars give.
 */

import i18next from 'i18next';

/**
 * A year and the street length that falls in it.
 * @typedef {object} YearLength
 * @property {number} year
 * @property {number} distance_m
 */

/**
 * A region's street length by imagery year, as `/regions/:regionId/imageryYears` reports it.
 * @typedef {object} RegionImageryYears
 * @property {number} region_id
 * @property {YearLength[]} explored - By the year of the imagery the streets were explored on, oldest first.
 * @property {YearLength[]} newest - By the year of the newest imagery the streets have now, oldest first.
 * @property {number} [explored_year] - The year holding the most explored length; absent when none is dated.
 * @property {number} [newest_year] - The year holding the most length by newest imagery; absent when none is known.
 * @property {boolean} explored_on_newest - Whether the streets were explored on the newest imagery they have.
 */

/** A chart this narrow has room for a label at each end and one between them, from this many years up. */
const MIDDLE_TICK_FROM_YEARS = 5;

/** @type {Map<number, Promise<?RegionImageryYears>>} One request per neighborhood per page load. */
const requests = new Map();

/**
 * Asks for a neighborhood's imagery years, once: a card reopened on the same neighborhood reuses the answer.
 * @param {number} regionId - The region.
 * @returns {Promise<?RegionImageryYears>} The answer, or null when it could not be had; a failure is asked again
 *     the next time.
 */
export function fetchImageryYears(regionId) {
  const id = Number(regionId);
  if (!requests.has(id)) {
    const request = fetch(`/regions/${id}/imageryYears`)
      .then((response) => (response.ok ? response.json() : null))
      .catch(() => null)
      .then((years) => {
        if (years === null) requests.delete(id);
        return years;
      });
    requests.set(id, request);
  }
  return requests.get(id);
}

/**
 * The one sentence the chart stands for: "Most streets were explored on 2022 imagery; the newest imagery is mostly
 * from 2026."
 * @param {RegionImageryYears} years - The region's imagery years.
 * @returns {?string} The sentence, or null when no street has a dated image either way.
 */
export function imageryYearsSummary(years) {
  const { explored_year: explored, newest_year: newest } = years;
  if (years.explored_on_newest) return i18next.t('labelmap:progress-years-same');
  if (explored !== undefined && newest !== undefined) {
    return i18next.t('labelmap:progress-years-summary', { explored, newest });
  }
  if (explored !== undefined) return i18next.t('labelmap:progress-years-explored-only', { explored });
  if (newest !== undefined) return i18next.t('labelmap:progress-years-newest-only', { newest });
  return null;
}

/**
 * @param {string} tag - The element to make.
 * @param {string} className - Its class.
 * @param {string} [text] - Its text.
 * @returns {HTMLElement}
 */
function el(tag, className, text = '') {
  return Object.assign(document.createElement(tag), { className, textContent: text });
}

/**
 * Which years get a label under the axis: the first, the last, and one between them when there is room.
 * @param {number} count - How many years the axis spans.
 * @returns {number[]} Their positions on the axis, 0 for the first year.
 */
export function tickPositions(count) {
  if (count === 1) return [0];
  const ends = [0, count - 1];
  return count >= MIDDLE_TICK_FROM_YEARS ? [0, Math.floor((count - 1) / 2), count - 1] : ends;
}

/**
 * One series' bars, a column per year of the axis.
 * @param {YearLength[]} series - The series.
 * @param {'explored'|'newest'} name - Which it is: above the axis or below.
 * @param {number} first - The axis' first year.
 * @param {number} tallest - The length a full-height bar stands for, shared by both series.
 * @returns {HTMLElement[]}
 */
function bars(series, name, first, tallest) {
  return series.filter(({ distance_m: meters }) => meters > 0).map(({ year, distance_m: meters }) => {
    const bar = el('span', `ps-region-years__bar ps-region-years__bar--${name}`);
    bar.style.gridColumn = String(year - first + 1);
    bar.style.height = `${(100 * meters) / tallest}%`;
    bar.dataset.year = String(year);
    return bar;
  });
}

/**
 * Builds what the card shows about imagery years: the chart with its key and its year labels, or one sentence when
 * the streets were explored on the newest imagery they have.
 * @param {RegionImageryYears} years - The region's imagery years.
 * @returns {?HTMLElement} The element, or null when no street has a dated image either way.
 */
export function imageryYearsChart(years) {
  const summary = imageryYearsSummary(years);
  if (summary === null) return null;
  if (years.explored_on_newest) return el('p', 'ps-region-years ps-region-years--same', summary);

  const all = [...years.explored, ...years.newest];
  const first = Math.min(...all.map(({ year }) => year));
  const count = Math.max(...all.map(({ year }) => year)) - first + 1;
  // One scale for both halves, so a bar above and a bar below of the same height are the same length of street.
  const tallest = Math.max(...all.map(({ distance_m: meters }) => meters));

  const root = el('div', 'ps-region-years');
  const key = el('p', 'ps-region-years__key');
  // The chart's name says what the key and the labels show.
  key.setAttribute('aria-hidden', 'true');
  for (const name of ['explored', 'newest']) {
    const item = el('span', 'ps-region-years__key-item');
    item.append(
      el('span', `ps-region-years__swatch ps-region-years__swatch--${name}`),
      el('span', '', i18next.t(`labelmap:progress-years-key-${name}`)));
    key.append(item);
  }

  const chart = el('div', 'ps-region-years__chart');
  chart.setAttribute('role', 'img');
  chart.setAttribute('aria-label', summary);
  chart.style.gridTemplateColumns = `repeat(${count}, 1fr)`;
  chart.append(
    ...bars(years.explored, 'explored', first, tallest),
    el('span', 'ps-region-years__axis'),
    ...bars(years.newest, 'newest', first, tallest));

  const ticks = el('p', 'ps-region-years__ticks');
  ticks.setAttribute('aria-hidden', 'true');
  const positions = tickPositions(count);
  ticks.append(...positions.map((position) => {
    const tick = el('span', 'ps-region-years__tick', String(first + position));
    // The ends sit flush with the chart's edges; one between them is centered under its year's column.
    if (position === 0) {
      tick.style.left = '0';
    } else if (position === count - 1) {
      tick.style.right = '0';
    } else {
      tick.style.left = `${(100 * (position + 0.5)) / count}%`;
      tick.classList.add('ps-region-years__tick--middle');
    }
    return tick;
  }));

  root.append(key, chart, ticks);
  return root;
}
