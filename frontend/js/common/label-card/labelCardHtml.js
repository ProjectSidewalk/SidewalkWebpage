/**
 * Turns a label card, as `GET /v3/api/labelCards` serves it, into the markup of the shared hover card (#6125): title
 * and shortcut key, the padded 2:1 drawing, three example photos, then the headline, the rule, and a footer with the
 * standards it cites and one small line crediting the photos.
 *
 * The photo credit is a line, not a section (#6148): "Photos: Famartin, Google Street View · Credits", in the smallest
 * type, with "Credits" linking to the card's section of the labeling guide's Photo Credits page, where each photo's
 * full credit, source and license are. It names Google, and each photographer whose license asks to be named, on the
 * card itself, so the credit stays beside the imagery without competing with what the card teaches.
 *
 * A host short on room asks for `size: 'compact'`: about half the full card's area, holding the title, key, drawing,
 * two photos, headline and credit. The photos keep the size they have in the full card, and the drawing shrinks to the
 * width of the two. A "More" disclosure widens the card to full size and adds the third photo, the rule and the
 * standards.
 *
 * The markup is meant for psTooltip's `data-ps-tooltip-html` with `data-ps-tooltip-interactive` (see
 * `attachLabelCard`), so it is built to survive `util.sanitizeHtml`: the disclosure is a `<details>`, since the
 * sanitizer strips `<button>`. Every value from the card is escaped, and only http(s) URLs and site paths become links.
 *
 * @example
 * button.setAttribute('data-ps-tooltip-html', labelCardHtml(card, { keyChar: 'N', size: 'compact' }));
 */

import i18next from 'i18next';
import { util } from '../utilities.js';
import '../utilitiesSidewalk.js';
import '../../../css/components/label-card.css';

/**
 * @typedef {object} LabelCardPhoto
 * @property {string} url
 * @property {string} alt
 * @property {string} credit - The full credit line.
 * @property {string} short_credit - The name to credit it by where there is room for only a name.
 * @property {?string} [author]
 * @property {?string} [license] - E.g. `CC BY-SA 4.0`.
 * @property {?string} [license_url]
 * @property {string} source_url - Where the photo came from.
 */

/**
 * A card as `GET /v3/api/labelCards` serves it (`docs/api.md`).
 * @typedef {object} LabelCard
 * @property {string} kind - `label_type`, `tag` or `validation_reason`.
 * @property {string} label_type
 * @property {?string} [tag]
 * @property {?string} [validation_reason]
 * @property {string} language
 * @property {string} title
 * @property {string} headline
 * @property {string} rule
 * @property {Array<{label: string, url: string}>} standard_links
 * @property {?string} [drawing_url]
 * @property {?string} [drawing_alt]
 * @property {LabelCardPhoto[]} photos
 * @property {?string} [credits_url] - This card's section of the Photo Credits page.
 */

const esc = util.escapeHTML;

// The width and height each image is drawn at in the 380 px card, so the browser reserves its box before the file
// arrives and the card doesn't grow under the pointer. CSS scales both; only their ratio matters.
const DRAWING_SIZE = { width: 356, height: 178 };
const PHOTO_SIZE = { width: 114, height: 76 };

/**
 * @param {?string} url
 * @returns {boolean} Whether the URL is one the card may link to: http(s), or a path on this site (the credits page),
 *   so a bad value can't run script.
 */
const isSafeUrl = (url) => /^(https?:\/\/|\/(?!\/))/i.test(url ?? '');

/**
 * A link that opens in a new tab and says so to a screen reader. A new tab even for the credits page, which is on this
 * site: the card is read mid-task, and following a link must not end the labeler's mission.
 * @param {string} url - An http(s) URL or a site path.
 * @param {string} innerHtml - The link's (already escaped) content.
 * @param {string} kind - What it leads to, for logging: `standard` or `credits`.
 * @param {?string} [ariaLabel] - A full accessible name, for a link whose text alone says too little.
 * @returns {string} Markup.
 */
function newTabLink(url, innerHtml, kind, ariaLabel = null) {
  const newTab = i18next.t('common:label-card.new-tab');
  const label = ariaLabel === null ? '' : ` aria-label="${esc(`${ariaLabel} ${newTab}`)}"`;
  const hint = ariaLabel === null ? `<span class="sr-only"> ${esc(newTab)}</span>` : '';
  return `<a href="${esc(url)}" target="_blank" rel="noopener noreferrer" data-label-card-link="${kind}"${label}>`
    + `${innerHtml}${hint}</a>`;
}

/**
 * The names a card's photo credit line gives: each photo's short credit, once, in photo order, except that Google
 * Street View goes last. Most cards are all Street View, so their line is just "Photos: Google Street View"; on a mixed
 * card the photographers lead, since theirs are the names a reader can't guess.
 * @param {LabelCardPhoto[]} photos - The card's photos.
 * @returns {string[]} The names, e.g. `['Famartin', 'Google Street View']`.
 */
function creditNames(photos) {
  const names = [...new Set(photos.map((photo) => photo.short_credit).filter(Boolean))];
  const streetView = names.filter((name) => name === 'Google Street View');
  return [...names.filter((name) => name !== 'Google Street View'), ...streetView];
}

/**
 * The photo credit line (#6148): the photos' short credits, then "Credits", linked to the card's section of the
 * Photo Credits page.
 * @param {LabelCard} card - The card.
 * @returns {string} Markup, or '' for a card with no photos.
 */
function creditLineHtml(card) {
  if (card.photos.length === 0) return '';
  const names = esc(`${i18next.t('common:label-card.photos')} ${creditNames(card.photos).join(', ')}`);
  const link = isSafeUrl(card.credits_url)
    ? ` · ${newTabLink(card.credits_url, esc(i18next.t('common:label-card.credits')), 'credits',
      i18next.t('common:label-card.credits-label'))}`
    : '';
  return `<p class="ps-label-card__credit">${names}${link}</p>`;
}

/**
 * @param {LabelCard} card - The card.
 * @param {boolean} compact - Whether this is a compact card, whose CSS hides the photos past the second until it is
 *   opened, so they may wait to load until then.
 * @returns {string} The photo row's markup, or '' for a card with no photos.
 */
function photosHtml(card, compact) {
  if (card.photos.length === 0) return '';
  return `<div class="ps-label-card__photos">${card.photos.map((photo, i) => (
    `<img class="ps-label-card__img ps-label-card__photo" src="${esc(photo.url)}" alt="${esc(photo.alt)}"`
    + ` width="${PHOTO_SIZE.width}" height="${PHOTO_SIZE.height}"${compact && i > 1 ? ' loading="lazy"' : ''}>`
  )).join('')}</div>`;
}

/**
 * @param {LabelCard} card - The card.
 * @param {boolean} showStandards - False to leave out the standard links.
 * @returns {string} The standards the card's rule cites, or '' when there are none to show.
 */
function standardsHtml(card, showStandards) {
  return showStandards && card.standard_links.length > 0
    ? `<p class="ps-label-card__standards">${card.standard_links.map((s) => (
      isSafeUrl(s.url) && !s.url.startsWith('/')
        ? newTabLink(s.url, `${esc(s.label)} <span aria-hidden="true">↗</span>`, 'standard')
        : esc(s.label)
    )).join(' ')}</p>`
    : '';
}

/**
 * The full card's last row: the standards on the left, the photo credit on the right. Sharing a row keeps the credit
 * from adding a line to most cards.
 * @param {LabelCard} card - The card.
 * @param {boolean} showStandards - False to leave out the standard links.
 * @returns {string} Markup, or '' when there is neither.
 */
function footHtml(card, showStandards) {
  const standards = standardsHtml(card, showStandards);
  const credit = creditLineHtml(card);
  return standards || credit ? `<div class="ps-label-card__foot">${standards}${credit}</div>` : '';
}

/**
 * @param {LabelCard} card - One item of `/v3/api/labelCards`' `label_cards`.
 * @param {object} [options]
 * @param {?string} [options.keyChar] - The shortcut key that adds this tag or label type, for a host that has one
 *   (Explore); the card shows none without it.
 * @param {boolean} [options.showStandards] - False to leave out the standard links.
 * @param {'full'|'compact'} [options.size] - `compact` for a host short on room (see the header).
 * @returns {string} The card's markup, every value escaped.
 */
export function labelCardHtml(card, { keyChar = null, showStandards = true, size = 'full' } = {}) {
  const compact = size === 'compact';
  // Not "to add": a tag's key also removes the tag, and "to add" pushed the compact card's title onto a second line.
  const key = keyChar
    ? `<span class="ps-label-card__key">${i18next.t('common:label-card.press-key', {
      key: keyChar, interpolation: { escapeValue: true },
    })}</span>`
    : '';
  const dotColor = util.misc.getLabelColors(card.label_type);
  const head = `<div class="ps-label-card__head"><span class="ps-label-card__name">`
    + `<span class="ps-label-card__dot" style="background-color: ${esc(dotColor)}" aria-hidden="true"></span>`
    + `<span class="ps-label-card__title" data-ps-tooltip-title>${esc(card.title)}</span></span>${key}</div>`;

  const drawing = card.drawing_url
    ? `<div class="ps-label-card__drawing"><img class="ps-label-card__img" src="${esc(card.drawing_url)}"`
    + ` alt="${esc(card.drawing_alt ?? '')}" width="${DRAWING_SIZE.width}" height="${DRAWING_SIZE.height}"></div>`
    : '';
  const headline = `<p class="ps-label-card__headline" data-ps-tooltip-describe>${esc(card.headline)}</p>`;
  const rule = `<p class="ps-label-card__rule" data-ps-tooltip-describe>${esc(card.rule)}</p>`;
  const photos = photosHtml(card, compact);
  const hint = `<p class="ps-label-card__hint" data-ps-tooltip-describe>${
    esc(i18next.t('common:label-card.keyboard-hint'))}</p>`;
  const open = `<div class="ps-label-card${compact ? ' ps-label-card--compact' : ''}" lang="${esc(card.language)}">`;

  if (compact) {
    return `${open}${head}${drawing}${photos}<div class="ps-label-card__text">${headline}</div>`
      + `<div class="ps-label-card__foot"><details class="ps-label-card__more">`
      + `<summary>${esc(i18next.t('common:label-card.more'))}</summary>`
      + `<div class="ps-label-card__more-body">${rule}${standardsHtml(card, showStandards)}</div></details>`
      + `${creditLineHtml(card)}</div>${hint}</div>`;
  }
  const text = `<div class="ps-label-card__text">${headline}${rule}</div>`;
  return `${open}${head}${drawing}${photos}${text}${footHtml(card, showStandards)}${hint}</div>`;
}
