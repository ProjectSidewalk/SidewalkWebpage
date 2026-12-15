/**
 * The neighborhood hover card (#6152): a few label and value pairs from `regionProfile`, rather than sentences in
 * model units. The map shows it on hover and on a ranked row's keyboard focus; the neighborhood panel reuses its
 * strip and its floor bar. Every string it interpolates is escaped.
 */

import i18next from 'i18next';
import { util } from '../common/utilities.js';
import { ScoreRamp } from '../common/scoreRamp.js';
import { AccessScoreGradeRamp } from '../common/AccessScoreGradeRamp.js';
import { formatScore } from './AccessScoreText.js';
import { GRADE_DRIVER } from './AccessScoreRegionProfile.js';
import '../common/utilitiesSidewalk.js';
/** @typedef {import('./AccessScoreRegionProfile.js').AccessScoreRegionProfileData} AccessScoreRegionProfileData */

/**
 * How the card is drawn beyond the profile itself.
 * @typedef {object} AccessScoreRegionCardOptions
 * @property {boolean} [customWeights] - The weights or grade settings differ from the defaults: the card says so,
 *   since its score and rank are then the reader's own.
 * @property {boolean} [showingGrade] - The map is colored by grade (#6151): the card leads with grade.
 * @property {number} [walkingLimit] - The walking-surface grade limit, as a fraction, which the grade line quotes.
 * @property {boolean} [hint] - Whether to end with what a click does. Off where nothing opens on a click.
 */

/**
 * A translated string, escaped for markup.
 * @param {string} key - The key, without its namespace.
 * @param {object} [values] - Its interpolations.
 * @returns {string}
 */
function t(key, values = {}) {
  return i18next.t(`accessscore:${key}`, { ...values, interpolation: { escapeValue: true } });
}

/**
 * A driver's name: the label type's, or grade's.
 * @param {string} key - A label type, or `GRADE_DRIVER`.
 * @returns {string} Escaped.
 */
function driverName(key) {
  return key === GRADE_DRIVER ? t('popup-slope') : util.escapeHTML(util.misc.labelTypeName(key));
}

/**
 * One label and value pair.
 * @param {string} label - Escaped markup.
 * @param {string} value - Escaped markup.
 * @returns {string}
 */
function pair(label, value) {
  return `<dt>${label}</dt><dd>${value}</dd>`;
}

/**
 * The neighborhood's card.
 *
 * @example
 * tooltip.setHTML(regionCardHtml(regionProfile(model, id), { customWeights: !model.weightsAreDefault }));
 *
 * @param {AccessScoreRegionProfileData} p - The profile.
 * @param {AccessScoreRegionCardOptions} [options] - How to draw it.
 * @returns {string} The card's markup.
 */
export function regionCardHtml(p, { customWeights = false, showingGrade = false, walkingLimit = null,
  hint = true } = {}) {
  const pairs = [];
  let head = '';
  let lead = '';
  if (p.state === 'scored') {
    const score = `<span class="acs-card__score">${formatScore(p.score)}</span>`;
    const rank = p.rank === null
      ? ''
      : `<span class="acs-card__rank">${t('card-rank', {
        rank: p.rank, count: p.count })}</span>`;
    if (showingGrade && p.grade) {
      pairs.push(pair(t('card-score'), `${formatScore(p.score)}${rank ? ` · ${rank}` : ''}`));
    } else {
      head = `<div class="acs-card__headline">${score}${rank}</div>${p.single ? '' : scoreStripHtml(p)}`;
    }
    if (p.lowers) pairs.push(pair(t('card-lowers'), driverName(p.lowers.key)));
    if (p.raises) pairs.push(pair(t('card-raises'), driverName(p.raises.key)));
    pairs.push(pair(t('card-explored'), `${p.percent}%`));
  } else if (p.state === 'unexplored') {
    head = `<div class="acs-card__state">${t('not-explored')}</div>`;
    pairs.push(pair(t('card-streets'), `${p.streetCount.toLocaleString(i18next.language)} · ${
      t('length-large', { km: p.totalLengthM / 1000 })}`));
  } else {
    head = `<div class="acs-card__state">${t('not-scored')}</div>`;
    if (p.state === 'unscored') head += floorBarHtml(p);
    const toGo = p.streetCount - p.exploredStreetCount;
    pairs.push(pair(t('card-explored'), p.state === 'unscored' && toGo > 0
      ? `${p.percent}% · ${t('card-to-go', { count: toGo })}`
      : `${p.percent}%`));
    if (p.state === 'unscored') pairs.push(pair(t('card-scored-at'), `${p.floorPercent}%`));
    if (p.lowers) pairs.push(pair(t('card-drag-so-far'), driverName(p.lowers.key)));
  }
  if (showingGrade && p.grade) lead = gradeLeadHtml(p, walkingLimit, pairs);
  const stamp = customWeights && p.state === 'scored'
    ? `<span class="acs-card__stamp">${t('custom-weights')}</span>`
    : '';
  let hintText = '';
  if (hint) hintText = p.state === 'scored' || p.state === 'noScore' ? t('click-for-details') : t('card-help-hint');
  return `<div class="acs-card">
    <div class="acs-card__title"><strong>${util.escapeHTML(p.name)}</strong>${stamp}</div>
    ${lead}${head}
    <dl class="acs-card__pairs">${pairs.join('')}</dl>
    ${hintText ? `<div class="acs-tooltip__hint">${hintText}</div>` : ''}
  </div>`;
}

/**
 * The grade line a card leads with while the map is colored by grade, and the pairs it adds below.
 * @param {AccessScoreRegionProfileData} p - The profile, with `grade`.
 * @param {?number} walkingLimit - The walking-surface limit the line quotes.
 * @param {string[]} pairs - The card's pairs, appended to.
 * @returns {string} The line's markup.
 */
function gradeLeadHtml(p, walkingLimit, pairs) {
  const g = p.grade;
  const percent = AccessScoreGradeRamp.percent;
  if (!g.sufficient) {
    return `<div class="acs-card__lead">${t('grade-share-insufficient', { percent: percent(g.coverage) })}</div>`;
  }
  if (g.steepestGrade !== null) pairs.push(pair(t('card-grade-steepest'), percent(g.steepestGrade)));
  // Compared as printed, so a neighborhood measured but for a few meters doesn't claim a partial "100%".
  if (percent(g.coverage) !== percent(1)) pairs.push(pair(t('card-grade-measured'), percent(g.coverage)));
  const share = walkingLimit === null || g.over5Share === null
    ? ''
    : t('grade-share-tooltip', {
        share: percent(g.over5Share), limit: percent(walkingLimit) });
  return share ? `<div class="acs-card__lead">${share}</div>` : '';
}

/**
 * How far a neighborhood under the floor has to go: a bar of its share explored, with the floor marked. The card and
 * the neighborhood panel both draw it.
 * @param {AccessScoreRegionProfileData} p - The profile.
 * @returns {string} Decorative markup: the pairs beside it say the same in words.
 */
export function floorBarHtml(p) {
  return `<div class="acs-card__progress" aria-hidden="true">
    <span class="acs-card__progress-fill" style="width: ${Math.min(100, p.percent)}%"></span>
    <span class="acs-card__progress-floor" style="left: ${Math.min(100, p.floorPercent)}%"></span>
  </div>`;
}

/**
 * Where a neighborhood's score sits among all the scored ones: a tick per neighborhood on a 0–100 track, the city
 * median, and this one marked in its ramp color. One image with a sentence for its accessible name.
 * @param {AccessScoreRegionProfileData} p - A scored profile.
 * @returns {string} The strip's markup, or '' unless scored.
 */
export function scoreStripHtml(p) {
  if (p.state !== 'scored' || p.scores.length === 0) return '';
  const at = (score) => `${(Math.min(1, Math.max(0, score)) * 100).toFixed(2)}%`;
  const ticks = p.scores.map((s) => `<span class="acs-strip__tick" style="left: ${at(s)}"></span>`).join('');
  const median = p.median === null ? '' : `<span class="acs-strip__median" style="left: ${at(p.median)}"></span>`;
  const label = t('strip-label', {
    name: p.name, score: formatScore(p.score), rank: p.rank, count: p.count,
    median: p.median === null ? '' : formatScore(p.median),
  });
  return `<div class="acs-strip" role="img" aria-label="${label}">
    ${ticks}${median}
    <span class="acs-strip__self" style="left: ${at(p.score)}; background-color: ${ScoreRamp.at(p.score)}"></span>
  </div>`;
}

/**
 * A key to the strip's three marks. The panel shows it; the hover card has no room, and its rank line says the same.
 * @returns {string} Decorative markup: the strip's own label already says all of this to a screen reader.
 */
export function stripLegendHtml() {
  return `<div class="acs-strip-legend" aria-hidden="true">
    <span><span class="acs-strip-legend__mark acs-strip-legend__mark--self"></span>${t('strip-legend-self')}</span>
    <span><span class="acs-strip-legend__mark acs-strip-legend__mark--median"></span>${t('strip-legend-median')}</span>
    <span><span class="acs-strip-legend__mark acs-strip-legend__mark--other"></span>${t('strip-legend-other')}</span>
  </div>`;
}
