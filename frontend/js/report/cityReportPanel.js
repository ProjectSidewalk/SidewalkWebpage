/**
 * The selected neighborhood's profile beside the map on the city reports page (#6041). The server renders it for the
 * neighborhood the page opens on (app/views/apps/report/cityPanel.scala.html); this redraws the same markup for each
 * later selection. Every value comes from the page's data already in words, so the server stays the one place a
 * neighborhood's sentence, dates and distances are written; only the panel's own labels are translated here.
 */

import { localizeSubtree } from '../common/i18nDom.js';
import { util } from '../common/utilities.js';

/**
 * @typedef {object} CityReportRowText
 * @property {?string} score - The score as the page prints it, or null when there is none.
 * @property {string} why - The sentence saying what lowers it.
 * @property {?string} explored
 * @property {?string} toGo - How much more must be explored before it is scored.
 * @property {?string} reviewed
 * @property {?string} latest
 * @property {?string} imagery
 * @property {?string} labelers
 * @property {?string} density
 * @property {?string} streets
 *
 * @typedef {object} CityReportRow
 * @property {number} id
 * @property {string} name
 * @property {string} report - Its report's address.
 * @property {?string} explore - Explore's address for it, when it asks for help exploring.
 * @property {boolean} scored
 * @property {boolean} provisional
 * @property {boolean} hasStreets
 * @property {?number} score - 0 to 1.
 * @property {?number} completion - Explored share, 0 to 1; null with no streets.
 * @property {CityReportBar[]} bars - Its profile's bars: what lowers it, largest first, then the other types that lower
 *   the typical neighborhood's score, all on the city's one scale.
 * @property {CityReportRowText} text
 *
 * @typedef {object} CityReportBar
 * @property {string} type
 * @property {number} share - Its length, as a share of a full-width bar.
 * @property {?number} median - Where the typical scored neighborhood's bar would end; null when it has none.
 * @property {?string} compare - How this one compares with that, in words.
 * @property {?string} tickTip - The median tick's hover.
 *
 * @typedef {object} CityReportPage
 * @property {boolean} scoresReady
 * @property {boolean} qualityReady
 * @property {Record<string, string>} typeNames - Each type's name, and grade's, in the page's language.
 * @property {string} gradeKey - What the server calls grade among the causes.
 * @property {?string} medianScore - The city's median score, in words.
 * @property {Record<string, string>} tips - Each fact's hover, by its key.
 */

/**
 * One fact in the panel's list, its label carrying a hover that says what it means.
 * @param {string} key - Its label's key in the report namespace, and its hover's in the page's tips.
 * @param {?string} value - The value in words; null for none.
 * @param {boolean} qualityReady - Whether a missing value means "none" or "still counting".
 * @param {Record<string, string>} tips - Each fact's hover.
 * @returns {string} Markup.
 */
function fact(key, value, qualityReady, tips) {
  const fallback = qualityReady ? 'report:city.no-data' : 'report:city.counting';
  const dd = value === null
    ? `<dd data-i18n="${util.escapeHTML(fallback)}"></dd>`
    : `<dd>${util.escapeHTML(value)}</dd>`;
  const tip = util.escapeHTML(tips[key] ?? '');
  // views/common/term's markup, its word and name from the locale.
  const i18nKey = `report:city.${util.escapeHTML(key)}`;
  return `<div class="reports-panel__fact"><dt><span class="ps-term" role="button" tabindex="0" aria-haspopup="dialog"
    aria-expanded="false" data-ps-tooltip="${tip}" data-ps-tooltip-pinnable data-i18n="${i18nKey}"
    data-i18n-aria-label="${i18nKey}"></span></dt>${dd}</div>`;
}

/**
 * The score beside the city's median, or the words for none where the table says them too.
 * @param {CityReportRow} row
 * @param {CityReportPage} page
 * @returns {string} Markup; empty when the panel says nothing about a score.
 */
function scoreOf(row, page) {
  if (!row.scored) {
    return page.scoresReady && row.hasStreets
      ? `<div class="reports-panel__score-line"><p class="reports-panel__score reports-panel__score--none"
        data-i18n="report:city.not-scored"></p></div>`
      : '';
  }
  const score = util.escapeHTML(row.text.score);
  const median = page.medianScore
    ? `<p class="reports-panel__median"><span class="reports-panel__key-mark" aria-hidden="true"></span>${
      util.escapeHTML(page.medianScore)}</p>`
    : '';
  return `<div class="reports-panel__score-line"><span class="reports-swatch reports-swatch--large"
    data-score="${Number(row.score)}" aria-hidden="true"></span><p class="reports-panel__score">${score}</p>${median}
    </div>`;
}

/**
 * One bar per type, on the city's one scale, each with a tick at the typical neighborhood's. The comparison is the
 * tick's hover and, for a screen reader, text beside the bar.
 * @param {CityReportRow} row
 * @param {CityReportPage} page
 * @returns {string} Markup; empty with no bars.
 */
function barsOf(row, page) {
  if (!row.bars.length) return '';
  const barClass = `reports-bar reports-bar--single${row.provisional ? ' reports-bar--provisional' : ''}`;
  const items = row.bars.map((b) => {
    const type = util.escapeHTML(b.type);
    const compare = b.compare ? util.escapeHTML(b.compare) : '';
    const median = b.median === null
      ? ''
      : `<span class="reports-bar__median reports-mark" data-share="${Number(b.median)}"
        data-ps-tooltip="${util.escapeHTML(b.tickTip ?? '')}"></span>`;
    return `
    <li>
      <span class="reports-panel__cause-name">${util.escapeHTML(page.typeNames[b.type] ?? b.type)}</span>
      <span class="${barClass}" aria-hidden="true"><span class="reports-bar__seg" data-label-type="${type}"
        data-share="${Number(b.share)}"></span>${median}</span>
      ${compare ? `<span class="sr-only">${compare}</span>` : ''}
    </li>`;
  });
  return `<ul class="reports-panel__causes">${items.join('')}</ul>`;
}

/**
 * The way to help explore it, when it asks for help.
 * @param {CityReportRow} row
 * @returns {string} Markup; empty when it doesn't.
 */
function exploreOf(row) {
  if (!row.explore) return '';
  return `<p class="reports-panel__links"><a class="reports-link" href="${util.escapeHTML(row.explore)}"
    data-city-event="HelpExplore" data-i18n="report:city.help-explore"></a></p>`;
}

/**
 * Redraws the panel for a neighborhood.
 * @param {HTMLElement} panel - The `#reports-panel` section.
 * @param {CityReportRow} row - The neighborhood.
 * @param {CityReportPage} page - What the page knows of the city.
 */
export function renderPanel(panel, row, page) {
  const { text } = row;
  const explored = text.toGo ? `${text.explored} · ${text.toGo}` : text.explored;
  const { tips } = page;
  const facts = [
    row.hasStreets ? fact('explored', explored, true, tips) : '',
    fact('reviewed', text.reviewed, page.qualityReady, tips),
    fact('latest', text.latest, page.qualityReady, tips),
    fact('imagery', text.imagery, page.qualityReady, tips),
    fact('labelers', text.labelers, page.qualityReady, tips),
    fact('observations', text.density, page.qualityReady, tips),
    row.hasStreets ? fact('streets', text.streets, true, tips) : '',
  ];
  panel.dataset.regionId = String(row.id);
  panel.innerHTML = `
    <div class="reports-panel__head">
      ${scoreOf(row, page)}
      <h2 class="reports-panel__name" id="reports-panel-name">${util.escapeHTML(row.name)}</h2>
      <a class="button button--primary button--small reports-panel__open" href="${util.escapeHTML(row.report)}"
        data-city-event="OpenReport" data-i18n="report:city.open-report"></a>
    </div>
    <p class="reports-panel__why">${util.escapeHTML(text.why)}</p>
    ${barsOf(row, page)}
    <dl class="reports-panel__facts">${facts.join('')}</dl>
    ${exploreOf(row)}`;
  localizeSubtree(panel);
}
