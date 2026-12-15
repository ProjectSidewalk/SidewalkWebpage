/**
 * The neighborhood card's imagery years (#6150): which years of imagery a neighborhood's streets were explored on,
 * beside the years of the newest imagery there is now. Both are imagery capture years, never the dates anyone
 * explored. Where the first sits to the left of the second, newer imagery has arrived since the streets were
 * explored.
 *
 * Two forms are on trial, picked by the page's `?imagery=` parameter:
 * - `rails` (the default): two rows on one shared axis of years, "Explored on" over "Newest now". Each year is a
 *   chip at its place on the axis, reading "2022 · 15 mi".
 * - `line`: one sentence with the years as chips in it, "Explored on [2022] [2025] imagery → newest [2026]".
 *
 * The backend sends both series and decides what may be claimed (`/regions/:regionId/imageryYears`): street length
 * by the imagery year it was explored on, street length by the year of its newest imagery (explored or not, since
 * that is what Explore would show), and whether the streets were explored on the newest imagery they have.
 *
 * A row shows its few largest years; the many small ones would crowd a card this narrow. Those older than every
 * year shown fold into one "+ older" chip. Every chip's length is real text, hidden from the eye where there is no
 * room for it and still offered in a tooltip.
 */

import i18next from 'i18next';
import { util } from '../common/utilities.js';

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

/**
 * What one row shows of a series.
 * @typedef {object} YearChips
 * @property {YearLength[]} shown - The years that get a chip, oldest first.
 * @property {number} olderMeters - The length on years older than every chip, or 0 when too little to mention.
 */

/** @typedef {'rails'|'line'} ImageryYearsVariant */

/** A row has room for this many years beside its label. */
const MAX_CHIPS = 3;
/** A year needs this share of its row's length to get a chip, unless it is the row's largest. */
const CHIP_SHARE = 0.05;
/** The years older than every chip get the "+ older" chip from this share of the row's length. */
const OLDER_SHARE = 0.02;
/** Room kept between two chips on a rail, before the card's scale. */
const CHIP_GAP_PX = 4;
/** How far from its year a chip may land, before the card's scale, before a neighbor gives up its length for it. */
const CHIP_SLIP_PX = 16;
/** Stand-ins for the chips while the `line` form's sentence is translated around them. */
const EXPLORED_MARK = '<explored>';
const NEWEST_MARK = '<newest>';
/** Stands in for a chip's year while its wording is translated around it. */
const YEAR_MARK = '<year>';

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
 * @returns {ImageryYearsVariant} The form on trial for this page load: `line` when the address asks for it.
 */
export function imageryYearsVariant() {
  return new URLSearchParams(window.location.search).get('imagery') === 'line' ? 'line' : 'rails';
}

/**
 * Picks the years a row shows: its largest few, and what to say of the older rest.
 * @param {YearLength[]} series - A series, in any order.
 * @returns {YearChips}
 */
export function yearChips(series) {
  const dated = series.filter(({ distance_m: meters }) => meters > 0);
  const total = dated.reduce((sum, { distance_m: meters }) => sum + meters, 0);
  const bySize = [...dated].sort((a, b) => b.distance_m - a.distance_m || b.year - a.year);
  const shown = bySize
    .filter(({ distance_m: meters }, index) => index === 0 || meters >= CHIP_SHARE * total)
    .slice(0, MAX_CHIPS)
    .sort((a, b) => a.year - b.year);
  if (shown.length === 0) return { shown, olderMeters: 0 };
  const older = dated
    .filter(({ year }) => year < shown[0].year)
    .reduce((sum, { distance_m: meters }) => sum + meters, 0);
  return { shown, olderMeters: older >= OLDER_SHARE * total ? older : 0 };
}

/**
 * Places a rail's year chips, each as near its year as the others allow: none overlaps another and none leaves the
 * rail, so long as they fit side by side at all.
 * @param {{at: number, width: number}[]} chips - Each chip's place on the axis (0 its start, 1 its end) and its
 *     width, in axis order.
 * @param {number} railWidth - The rail's width.
 * @param {number} gap - Room to keep between two chips.
 * @param {number} [lead=0] - Where the axis starts on the rail: the room the "+ older" chip takes before it.
 * @returns {{lefts: number[], slip: number}} Each chip's left edge, and the furthest any landed from its year:
 *     `Infinity` when they do not fit side by side, and so overlap.
 */
export function placeChips(chips, railWidth, gap, lead = 0) {
  // A chip at the axis' start sits flush with it and one at its end flush right, so the ends never overhang.
  const wanted = chips.map(({ at, width }) => lead + at * Math.max(railWidth - lead - width, 0));
  const lefts = [...wanted];
  for (let i = 1; i < chips.length; i += 1) {
    lefts[i] = Math.max(lefts[i], lefts[i - 1] + chips[i - 1].width + gap);
  }
  // Whatever the first pass pushed past the rail's end is pushed back, and its neighbors with it.
  for (let i = chips.length - 1; i >= 0; i -= 1) {
    const limit = i === chips.length - 1 ? railWidth : lefts[i + 1] - gap;
    lefts[i] = Math.max(Math.min(lefts[i], limit - chips[i].width), lead);
  }
  const needed = chips.reduce((sum, { width }) => sum + width, 0) + gap * (chips.length - 1);
  if (needed > railWidth - lead) return { lefts, slip: Infinity };
  return { lefts, slip: Math.max(0, ...lefts.map((left, i) => Math.abs(left - wanted[i]))) };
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
 * A length as a chip has room for it: whole miles or kilometers, "15 mi".
 * @param {number} meters - The length.
 * @returns {string}
 */
function chipDistance(meters) {
  return util.longDistanceToString(meters / 1000, 0);
}

/**
 * One chip: its year (or "+ older"), then its length. The length is its own element so a crowded rail can hide it
 * from the eye and keep it read out; the tooltip has it either way.
 * @param {string} name - The year, or the wording for older years.
 * @param {number} meters - The street length it stands for.
 * @param {string} kind - Which chip it is, as its class suffix: `explored`, `newest` or `older`.
 * @param {object} [options]
 * @param {boolean} [options.short=false] - Whether the length starts out hidden from the eye.
 * @returns {HTMLElement}
 */
function chip(name, meters, kind, { short = false } = {}) {
  // Translated around a marker for the year, so the year stays an element of its own wherever a language puts it,
  // and whatever else the wording holds (the separator, the length) hides and shows as one.
  const [before, after = ''] = i18next.t('labelmap:progress-years-chip', {
    year: YEAR_MARK, distance: chipDistance(meters), interpolation: { escapeValue: false },
  }).split(YEAR_MARK);
  const element = el('span', `ps-region-years__chip ps-region-years__chip--${kind}`);
  const length = (text) => el('span', `ps-region-years__km${short ? ' sr-only' : ''}`, text);
  element.append(...[before && length(before), el('span', 'ps-region-years__year', name), after && length(after)]
    .filter(Boolean));
  element.dataset.meters = String(meters);
  element.setAttribute('data-ps-tooltip', `${before}${name}${after}`);
  return element;
}

/**
 * @param {HTMLElement} element - A chip.
 * @param {boolean} hidden - Whether its length is hidden from the eye. It stays in the chip for a screen reader.
 */
function hideLength(element, hidden) {
  element.querySelectorAll('.ps-region-years__km').forEach((length) => length.classList.toggle('sr-only', hidden));
}

/**
 * Puts each of a rail's year chips at its year. A chip that cannot land near its year, because a neighbor is in
 * the way, has the lengths on the rail hidden from the eye, smallest first, until it can or none is left to hide:
 * where a chip stands is the point of the rail, and its length is in its tooltip either way.
 * @param {HTMLElement} rail - A rail holding chips, laid out.
 * @param {number} lead - Where the axis starts on the rail.
 * @param {number} scale - The card's scale.
 */
function fitRail(rail, lead, scale) {
  const chips = /** @type {HTMLElement[]} */ ([...rail.querySelectorAll('.ps-region-years__chip[data-year]')]);
  const railWidth = rail.getBoundingClientRect().width;
  if (chips.length === 0) return;
  const gap = CHIP_GAP_PX * scale;
  const place = () => placeChips(chips.map((element) => ({
    at: Number(element.dataset.at), width: element.getBoundingClientRect().width,
  })), railWidth, gap, lead);
  let placed = place();
  const bySize = [...chips].sort((a, b) => Number(a.dataset.meters) - Number(b.dataset.meters));
  for (const element of bySize) {
    if (placed.slip <= CHIP_SLIP_PX * scale) break;
    hideLength(element, true);
    placed = place();
  }
  rail.classList.add('ps-region-years__rail--placed');
  chips.forEach((element, i) => {
    element.style.left = `${placed.lefts[i]}px`;
  });
}

/**
 * Lays out the rails of an imagery-years element that is now on the page, and again whenever a chip changes size:
 * a card opened as the page loads is measured in a fallback font, and its chips are another width once the page's
 * own font is in. Needs layout: where nothing has a size (a test's DOM) the chips stay in a plain row. Nothing to
 * do for the `line` form.
 * @param {HTMLElement} root - What `imageryYearsElement` built.
 */
export function fitImageryYears(root) {
  const all = /** @type {HTMLElement[]} */ ([...root.querySelectorAll('.ps-region-years__rail')]);
  const fit = () => {
    if (!root.isConnected || all.every((rail) => rail.getBoundingClientRect().width === 0)) return;
    const scale = Number.parseFloat(getComputedStyle(root).getPropertyValue('--ui-scale')) || 1;
    // Back to the plain row, so a second pass measures the chips as they were built.
    all.forEach((rail) => {
      rail.classList.remove('ps-region-years__rail--placed');
      rail.querySelectorAll('.ps-region-years__chip[data-year]').forEach((element) => {
        hideLength(/** @type {HTMLElement} */ (element), false);
      });
    });
    // One start for both rails' axes, past the widest "+ older" chip of either, so a year stands at one place in
    // both rows whether or not its own row has older years to mention.
    const older = Math.max(0, ...[...root.querySelectorAll('.ps-region-years__chip--older')]
      .map((element) => element.getBoundingClientRect().width));
    const lead = older > 0 ? older + CHIP_GAP_PX * scale : 0;
    root.style.setProperty('--ps-region-years-lead', `${lead}px`);
    all.forEach((rail) => fitRail(rail, lead, scale));
  };
  fit();
  if (all.length === 0 || typeof ResizeObserver === 'undefined') return;
  // A pass that changes nothing ends the exchange: the observer speaks up again only for a size it has not seen.
  const observer = new ResizeObserver(() => {
    if (root.isConnected) fit();
    else observer.disconnect();
  });
  root.querySelectorAll('.ps-region-years__chip').forEach((element) => observer.observe(element));
}

/**
 * One row of the `rails` form: its label, then a rail of chips, or words where there is nothing to place.
 * @param {'explored'|'newest'} name - Which series.
 * @param {YearChips} chips - What the row shows.
 * @param {(year: number) => number} at - A year's place on the shared axis, 0 its start and 1 its end.
 * @returns {HTMLElement[]} The label and the rail.
 */
function railRow(name, chips, at) {
  const label = el('span', 'ps-region-years__label', i18next.t(`labelmap:progress-years-key-${name}`));
  const rail = el('span', `ps-region-years__rail ps-region-years__rail--${name}`);
  if (chips.shown.length === 0) {
    if (name === 'explored') {
      rail.append(el('span', 'ps-region-years__none', i18next.t('labelmap:progress-years-none')));
    }
    return [label, rail];
  }
  if (chips.olderMeters > 0) {
    const older = chip(i18next.t('labelmap:progress-years-older'), chips.olderMeters, 'older', { short: true });
    rail.append(older);
  }
  rail.append(...chips.shown.map(({ year, distance_m: meters }) => {
    const element = chip(String(year), meters, name);
    element.dataset.year = String(year);
    element.dataset.at = String(at(year));
    return element;
  }));
  return [label, rail];
}

/**
 * The `rails` form: two rows on one axis of years, the axis' first and last year under them, and a note where the
 * streets were explored on the newest imagery they have.
 * @param {RegionImageryYears} years - The region's imagery years.
 * @param {YearChips} explored - What the first row shows.
 * @param {YearChips} newest - What the second row shows.
 * @returns {HTMLElement}
 */
function rails(years, explored, newest) {
  const all = [...explored.shown, ...newest.shown].map(({ year }) => year);
  const first = Math.min(...all);
  const last = Math.max(...all);
  // One year alone sits at the axis' end, where "now" is.
  const at = (year) => (last === first ? 1 : (year - first) / (last - first));

  const root = el('div', 'ps-region-years ps-region-years--rails');
  const axis = el('span', 'ps-region-years__axis');
  // The chips name their own years; the axis only shows the eye where the scale runs.
  axis.setAttribute('aria-hidden', 'true');
  // One year alone is labeled at the end, under its chips.
  axis.append(el('span', '', last === first ? '' : String(first)), el('span', '', String(last)));
  root.append(...railRow('explored', explored, at), ...railRow('newest', newest, at), axis);
  if (years.explored_on_newest) {
    root.append(el('span', 'ps-region-years__note', i18next.t('labelmap:progress-years-same')));
  }
  return root;
}

/**
 * The `line` form: one sentence, with each year a chip that shows its length when pointed at or focused.
 * @param {RegionImageryYears} years - The region's imagery years.
 * @param {YearChips} explored - The years the streets were explored on.
 * @param {YearChips} newest - The years of the newest imagery.
 * @returns {HTMLElement}
 */
function line(years, explored, newest) {
  let key = 'progress-years-line';
  if (explored.shown.length === 0) key = 'progress-years-line-none';
  else if (years.explored_on_newest) key = 'progress-years-line-same';
  const group = (name, chips) => {
    const span = el('span', 'ps-region-years__group');
    chips.shown.forEach(({ year, distance_m: meters }, index) => {
      const element = chip(String(year), meters, name, { short: true });
      element.dataset.year = String(year);
      // Reachable by keyboard, since its length shows on focus as it does on hover.
      element.tabIndex = 0;
      if (index > 0) span.append(' ');
      span.append(element);
    });
    return span;
  };
  // The sentence is translated around two markers, and each marker gives way to its chips: the chips are elements,
  // and a translation decides where in its own word order they go.
  const sentence = i18next.t(`labelmap:${key}`, {
    explored: EXPLORED_MARK, newest: NEWEST_MARK, interpolation: { escapeValue: false },
  });
  const root = el('p', 'ps-region-years ps-region-years--line');
  root.append(...sentence.split(/(<explored>|<newest>)/).filter((part) => part !== '').map((part) => {
    if (part === EXPLORED_MARK) return group('explored', explored);
    if (part === NEWEST_MARK) return group('newest', newest);
    return part;
  }));
  return root;
}

/**
 * Builds what the card shows about imagery years, in the form on trial. Call `fitImageryYears` on it once it is on
 * the page.
 * @param {RegionImageryYears} years - The region's imagery years.
 * @param {ImageryYearsVariant} [variant='rails'] - Which form.
 * @returns {?HTMLElement} The element, or null when no street has dated imagery to speak of.
 */
export function imageryYearsElement(years, variant = 'rails') {
  const explored = yearChips(years.explored);
  const newest = yearChips(years.newest);
  if (newest.shown.length === 0) return null;
  return variant === 'line' ? line(years, explored, newest) : rails(years, explored, newest);
}
