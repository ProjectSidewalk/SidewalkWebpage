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
 *
 * The panel asks for `labeled`: its headline score sits right above this neighborhood's tick, which rises to meet it,
 * and the median is named under the track. Above and below can never collide, however close the two scores are, and
 * naming those two is what makes the plain ticks read as "the other neighborhoods" with no legend. `peekStrip` uses
 * the row under the track to name a third. The hover card has no room for either and leaves them out.
 * @param {AccessScoreRegionProfileData} p - A scored profile.
 * @param {{labeled?: boolean}} [options] - `labeled` for the panel's named version.
 * @returns {string} The strip's markup, or '' unless scored.
 */
export function scoreStripHtml(p, { labeled = false } = {}) {
  if (p.state !== 'scored' || p.scores.length === 0) return '';
  const ticks = p.scores.map((s) => `<span class="acs-strip__tick" style="left: ${stripAt(s)}"></span>`).join('');
  const median = p.median === null ? '' : `<span class="acs-strip__median" style="left: ${stripAt(p.median)}"></span>`;
  const label = t('strip-label', {
    name: p.name, score: formatScore(p.score), rank: p.rank, count: p.count,
    median: p.median === null ? '' : formatScore(p.median),
  });
  const track = `<div class="acs-strip" role="img" aria-label="${label}">
    ${ticks}${median}
    <span class="acs-strip__self" style="left: ${stripAt(p.score)}; background-color: ${ScoreRamp.at(p.score)}"></span>
    ${labeled ? '<span class="acs-strip__peek" hidden></span>' : ''}
  </div>`;
  if (!labeled) return track;
  // Decorative: the track's own name says all of this to a screen reader.
  const medianLabel = p.median === null
    ? ''
    : `<span class="acs-strip__label acs-strip__label--median"
      ${placed(p.median)}>${t('strip-mark-median')} <strong>${formatScore(p.median)}</strong></span>`;
  return `<div class="acs-strip-wrap">
    <div class="acs-strip__hero" aria-hidden="true" ${placed(p.score)}>
      <span class="acs-strip__hero-caption">${t('strip-mark-self')}</span>
      <span class="acs-panel__score">${formatScore(p.score)}</span>
    </div>
    ${track}
    <div class="acs-strip__below" aria-hidden="true">${medianLabel}<span class="acs-strip__label acs-strip__label--peek"
      hidden></span></div>
  </div>`;
}

/**
 * Where on the track a score sits.
 * @param {number} score - 0 to 1.
 * @returns {string} A CSS `left`.
 */
function stripAt(score) {
  return `${(Math.min(1, Math.max(0, score)) * 100).toFixed(2)}%`;
}

/**
 * Which way a label hangs from its tick: centered on it, except near an end, where it lines up with that end rather
 * than running off the track.
 * @param {number} score - 0 to 1.
 * @returns {string} 'start', 'center' or 'end'.
 */
function stripAlign(score) {
  if (score < 0.15) return 'start';
  if (score > 0.85) return 'end';
  return 'center';
}

/**
 * The attributes that put a label at a score: its `left` and which way it hangs.
 * @param {number} score - 0 to 1.
 * @returns {string} Attribute markup.
 */
function placed(score) {
  return `style="left: ${stripAt(score)}" data-align="${stripAlign(score)}"`;
}

/**
 * Marks another neighborhood on a labeled strip and names it under the track, in the median's place while it shows,
 * or clears the mark: what the rank step buttons show while the pointer or focus is on one.
 * @param {ParentNode} root - Where the strip was rendered.
 * @param {?{name: string, score: number}} neighbor - The neighborhood to mark, or null to clear.
 */
export function peekStrip(root, neighbor) {
  const tick = /** @type {?HTMLElement} */ (root.querySelector('.acs-strip__peek'));
  const label = /** @type {?HTMLElement} */ (root.querySelector('.acs-strip__label--peek'));
  const median = /** @type {?HTMLElement} */ (root.querySelector('.acs-strip__label--median'));
  if (!tick || !label) return;
  tick.hidden = !neighbor;
  label.hidden = !neighbor;
  if (median) median.hidden = Boolean(neighbor);
  if (!neighbor) return;
  tick.style.left = stripAt(neighbor.score);
  label.style.left = stripAt(neighbor.score);
  label.dataset.align = stripAlign(neighbor.score);
  const name = util.escapeHTML(neighbor.name);
  // eslint-disable-next-line ps/escape-in-markup -- a formatted number, which can never hold markup
  label.innerHTML = `${name} <strong>${formatScore(neighbor.score)}</strong>`;
}
