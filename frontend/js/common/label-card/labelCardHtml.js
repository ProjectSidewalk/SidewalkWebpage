/**
 * Turns a label card, as `GET /v3/api/labelCards` serves it, into the markup of the shared hover card (#6125): title
 * and shortcut key, the padded 2:1 drawing, three example photos with their sources and credits, then the headline,
 * the rule and the standards it cites.
 *
 * The markup is meant for psTooltip's `data-ps-tooltip-html` with `data-ps-tooltip-interactive` (see
 * `attachLabelCard`), so it is built to survive `util.sanitizeHtml`: the Credits disclosure is a `<details>`, since
 * the sanitizer strips `<button>`. Every value from the card is escaped, and only http(s) URLs become links.
 *
 * @example
 * button.setAttribute('data-ps-tooltip-html', labelCardHtml(card, { keyChar: 'N' }));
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
 */

const esc = util.escapeHTML;

// The width and height each image is drawn at in the 380 px card, so the browser reserves its box before the file
// arrives and the card doesn't grow under the pointer. CSS scales both; only their ratio matters.
const DRAWING_SIZE = { width: 356, height: 178 };
const PHOTO_SIZE = { width: 114, height: 76 };

/**
 * @param {?string} url
 * @returns {boolean} Whether the URL is one the card may link to: http(s) only, so a bad value can't run script.
 */
const isWebUrl = (url) => /^https?:\/\//i.test(url ?? '');

/**
 * A link that opens in a new tab and says so to a screen reader.
 * @param {string} url - An http(s) URL.
 * @param {string} innerHtml - The link's (already escaped) content.
 * @param {string} kind - What it leads to, for logging: `standard`, `photo` or `license`.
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
 * The short name a photo's source goes by in the sources line: the host it came from, plus its license when it has
 * one. Taken from the data rather than from a list of known sites, so a photo from a new source still gets a name.
 * @param {LabelCardPhoto} photo - A card photo.
 * @returns {string} E.g. `commons.wikimedia.org, CC BY-SA 4.0`.
 */
function sourceName(photo) {
  let host;
  try {
    host = new URL(photo.source_url).hostname.replace(/^www\./, '');
  } catch {
    host = photo.source_url;
  }
  return photo.license ? `${host}, ${photo.license}` : host;
}

/**
 * The one short sources line under the photos (decision B3): photos from the same source share its name, and each
 * photo's number links to where that photo came from.
 * @param {LabelCardPhoto[]} photos - The card's photos.
 * @returns {string} Markup.
 */
function sourcesHtml(photos) {
  /** @type {Map<string, number[]>} */
  const groups = new Map();
  photos.forEach((photo, i) => {
    const name = sourceName(photo);
    if (!groups.has(name)) groups.set(name, []);
    groups.get(name).push(i);
  });
  const parts = [...groups].map(([name, indexes]) => {
    const numbers = indexes.map((i) => {
      const n = i + 1;
      const url = photos[i].source_url;
      const label = i18next.t('common:label-card.photo-source', { n });
      return isWebUrl(url) ? newTabLink(url, String(n), 'photo', label) : String(n);
    });
    return `${esc(name)} (${numbers.join(', ')})`;
  });
  return `<p class="ps-label-card__sources">${esc(i18next.t('common:label-card.photos'))} ${parts.join(' · ')}</p>`;
}

/**
 * The Credits disclosure: each photo's full credit line, numbered to match the sources line, with its license linked.
 * @param {LabelCardPhoto[]} photos - The card's photos.
 * @returns {string} Markup.
 */
function creditsHtml(photos) {
  const items = photos.map((photo) => {
    const license = isWebUrl(photo.license_url)
      ? ` ${newTabLink(photo.license_url, esc(i18next.t('common:label-card.license')), 'license')}`
      : '';
    return `<li>${esc(photo.credit)}${license}</li>`;
  });
  return `<details class="ps-label-card__credits"><summary>${esc(i18next.t('common:label-card.credits'))}</summary>`
    + `<ol class="ps-label-card__credit-list">${items.join('')}</ol></details>`;
}

/**
 * @param {LabelCard} card - One item of `/v3/api/labelCards`' `label_cards`.
 * @param {object} [options]
 * @param {?string} [options.keyChar] - The shortcut key that adds this tag or label type, for a host that has one
 *   (Explore); the card shows none without it.
 * @param {boolean} [options.showStandards] - False to leave out the standard links.
 * @returns {string} The card's markup, every value escaped.
 */
export function labelCardHtml(card, { keyChar = null, showStandards = true } = {}) {
  const key = keyChar
    ? `<span class="ps-label-card__key">${i18next.t('common:label-card.press-to-add', {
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

  const photoImgs = card.photos.map((photo) => (
    `<img class="ps-label-card__img ps-label-card__photo" src="${esc(photo.url)}" alt="${esc(photo.alt)}"`
    + ` width="${PHOTO_SIZE.width}" height="${PHOTO_SIZE.height}">`
  )).join('');
  const photos = card.photos.length === 0
    ? ''
    : `<div class="ps-label-card__photos">${photoImgs}</div>${sourcesHtml(card.photos)}${creditsHtml(card.photos)}`;

  const standards = showStandards && card.standard_links.length > 0
    ? `<p class="ps-label-card__standards">${card.standard_links.map((s) => (
      isWebUrl(s.url)
        ? newTabLink(s.url, `${esc(s.label)} <span aria-hidden="true">↗</span>`, 'standard')
        : esc(s.label)
    )).join(' ')}</p>`
    : '';

  return `<div class="ps-label-card" lang="${esc(card.language)}">${head}${drawing}${photos}`
    + '<div class="ps-label-card__text">'
    + `<p class="ps-label-card__headline" data-ps-tooltip-describe>${esc(card.headline)}</p>`
    + `<p class="ps-label-card__rule" data-ps-tooltip-describe>${esc(card.rule)}</p>${standards}</div>`
    + `<p class="ps-label-card__hint" data-ps-tooltip-describe>${esc(i18next.t('common:label-card.keyboard-hint'))}</p>`
    + '</div>';
}
