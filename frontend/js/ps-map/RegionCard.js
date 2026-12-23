/**
 * The Label Map's neighborhood card (#6150): a small popup on the map with the neighborhood's name, two bars on one
 * scale, and what to do next. A click on a neighborhood opens it in either view, and so does a row of the Progress
 * view's list.
 *
 * The bars are "Explored" and "On current imagery", each with its percent and its length out of the same total
 * ("26% · 25.4 / 97.6 mi"), so the second reads as the part of the first that is on today's imagery. Always in
 * that order, whatever the sidebar's "Show progress for" says: a card that rearranged itself with the map's
 * shading would have to be read again each time. An "i" beside the second explains what current imagery is.
 *
 * Under the bars, one sentence on imagery age (`regionImageryAge.js`): how much of the neighborhood was explored on
 * imagery that newer imagery has since replaced, and since when. It is asked for when a card opens, and its place is
 * held meanwhile so the card jumps less when it arrives.
 *
 * It offers two buttons side by side, Explore and the neighborhood's report, and `cardActions` decides which is
 * filled: Explore while streets are left to explore, the report once the neighborhood reads 100% explored. Under
 * them, where the backend says so of the city's imagery source, a line says that Explore opens the newest imagery:
 * that is why exploring again is worth it. Where the imagery sentence already invites the reader to explore again,
 * it says that instead, and the line goes.
 *
 * A non-modal dialog. Opened by a pointer it takes no focus; opened from the list it takes focus on its filled
 * button, and closing it from inside hands focus back to whoever asked for it. Reading order is name, numbers,
 * buttons, close, so the close button comes last in the tab order though it is drawn top-right.
 *
 * Explore is a desktop tool, so on a phone the card says so in place of the way into it, as the label card does.
 * The report works on a phone, and is offered there too.
 */

import i18next from 'i18next';
import maplibregl from '../common/maplibregl.js';
import { util } from '../common/utilities.js';
import { tooltipShowing } from '../common/tooltipShowing.js';
import { measureInfo } from './measureInfo.js';
import {
  cardActions, hasStreets, leftMeters, needOf, percentOf, regionCtaActivity, reportUrl,
} from './regionProgress.js';
import { fetchImageryAge, imageryAgeHtml } from './regionImageryAge.js';
import { barText, distanceText } from './regionProgressText.js';
import '../../css/components/ps-region-progress.css';

/** @typedef {import('./regionProgress.js').CardAction} CardAction */
/** @typedef {import('./regionProgress.js').RegionMeasure} RegionMeasure */
/** @typedef {import('./regionProgress.js').RegionProgressProps} RegionProgressProps */

export class RegionCard {
  // One card per page, so one set of ids is enough for the dialog's name and description.
  static #NAME_ID = 'ps-region-card-name';
  static #NOTE_ID = 'ps-region-card-note';
  static #LEFT_ID = 'ps-region-card-left';
  static #NEWEST_ID = 'ps-region-card-newest';
  static #AGE_ID = 'ps-region-card-age';
  /** Each bar's wording (`labelmap:<key>`), by the measure it shows. */
  static #BAR_LABELS = Object.freeze({ explored: 'progress-bar-explored', current: 'progress-bar-current' });

  #map;
  #mapName;
  #exploreOpensNewest;
  #onClose;
  #popup;
  /** @type {?RegionProgressProps} */
  #props = null;

  /**
   * @param {maplibregl.Map} map - The map the card opens on.
   * @param {object} options
   * @param {string} options.mapName - The map's HTML id, which names the module in the button's log entry.
   * @param {boolean} [options.exploreOpensNewest=false] - Whether Explore shows this city's newest imagery, as the
   *     backend says of its imagery source.
   * @param {(regionId: number, via: 'button'|'keyboard') => void} options.onClose - The reader closed the card.
   */
  constructor(map, { mapName, exploreOpensNewest = false, onClose }) {
    this.#map = map;
    this.#mapName = mapName;
    this.#exploreOpensNewest = exploreOpensNewest;
    this.#onClose = onClose;
    // The page owns closing: MapLibre's close-on-click would shut the card on the very click that moves it to
    // another neighborhood, and its own close button would come first in the tab order.
    this.#popup = new maplibregl.Popup({
      closeButton: false, closeOnClick: false, focusAfterOpen: false, maxWidth: 'none', offset: 8,
      className: 'ps-explore-here-popup ps-region-card-popup',
    });
  }

  /** @returns {?number} The neighborhood whose card is open, or null. */
  regionId() {
    return this.#props ? this.#props.region_id : null;
  }

  /** @returns {?HTMLElement} The open card's element, or null. */
  element() {
    return this.#props ? this.#popup.getElement()?.querySelector('.ps-region-card') ?? null : null;
  }

  /** @returns {boolean} Whether keyboard focus is inside the open card. */
  hasFocus() {
    return Boolean(this.element()?.contains(document.activeElement));
  }

  /**
   * Opens the card for a neighborhood, replacing the one already open.
   * @param {RegionProgressProps} props - The neighborhood's properties.
   * @param {maplibregl.LngLatLike} at - Where to anchor it: the click, or the neighborhood's own anchor.
   * @param {object} [options]
   * @param {boolean} [options.focus=false] - Move focus into the card: true when it was opened from the keyboard.
   */
  open(props, at, { focus = false } = {}) {
    this.#props = props;
    this.#popup.setLngLat(at).setDOMContent(this.#build(props)).addTo(this.#map);
    if (focus) this.#focusInside();
    this.#loadAge(props);
  }

  /**
   * Fills the place held for the imagery-age sentence, or gives the place up when there is nothing to say.
   * @param {RegionProgressProps} props - The neighborhood the card was opened on.
   */
  async #loadAge(props) {
    if (!hasStreets(props)) return;
    const age = await fetchImageryAge(props.region_id);
    // The reader may have closed the card, or moved it to another neighborhood, while the answer was on its way.
    if (this.#props !== props) return;
    const card = this.element();
    const slot = card?.querySelector('.ps-region-card__age');
    if (!card || !slot) return;
    // The line on which imagery Explore opens is there only where an invitation to explore again would be true.
    const newest = card.querySelector('.ps-region-card__newest');
    const text = age === null ? null : imageryAgeHtml(age, { exploreAgain: newest !== null });
    if (text === null) {
      slot.remove();
    } else {
      // Markup from the translation (its bold lead), with every value in it escaped by imageryAgeHtml.
      slot.innerHTML = text;
      slot.classList.remove('ps-region-card__age--pending');
      slot.classList.toggle('ps-region-card__age--current', age.state === 'current');
      slot.dataset.cardSays = '';
      if (age.state === 'behind') newest?.remove();
    }
    RegionCard.#describe(card);
  }

  /**
   * Points the card's description at what it says now: its numbers and sentences, by id. Not the stats as a whole,
   * which would also read out the "i" button's name.
   * @param {HTMLElement} card - The card.
   */
  static #describe(card) {
    const says = [...card.querySelectorAll('[data-card-says]')].map((element) => element.id);
    card.setAttribute('aria-describedby', says.join(' '));
  }

  /** Closes the card without telling the host: for a close the host itself decided on. */
  close() {
    this.#props = null;
    this.#popup.remove();
  }

  /**
   * Moves focus to the first thing the card offers, or to the card itself in the states that offer nothing. Without
   * scrolling: a popup can stand partly outside the map's clipped container, and a browser scrolling that container
   * to show the focused element would slide the canvas out from under every pointer position.
   */
  #focusInside() {
    const card = this.element();
    const lead = card?.querySelector('[data-card-action].button--primary') ?? card?.querySelector('[data-card-action]');
    /** @type {?HTMLElement} */ (lead ?? card)?.focus({ preventScroll: true });
  }

  /**
   * Builds the card's content.
   * @param {RegionProgressProps} props - The neighborhood.
   * @returns {HTMLElement}
   */
  #build(props) {
    const card = document.createElement('div');
    card.className = 'ps-region-card';
    card.setAttribute('role', 'dialog');
    card.setAttribute('aria-labelledby', RegionCard.#NAME_ID);
    card.tabIndex = -1;
    card.innerHTML = `
      <h2 class="ps-region-card__name" id="${RegionCard.#NAME_ID}"></h2>
      <div class="ps-region-card__stats"></div>
      <div class="ps-region-card__actions"></div>
      <p class="ps-region-card__newest" hidden></p>
      <p class="ps-region-card__note" hidden></p>
      <button type="button" class="ps-region-card__close">
        <span aria-hidden="true">&times;</span>
      </button>`;
    card.querySelector('.ps-region-card__close').setAttribute('aria-label', i18next.t('common:close'));
    card.querySelector('.ps-region-card__name').textContent = props.name;
    card.querySelector('.ps-region-card__stats').append(...RegionCard.#stats(props));
    this.#fillActions(card, props);
    RegionCard.#describe(card);

    card.querySelector('.ps-region-card__close')
      .addEventListener('click', () => this.#onClose(props.region_id, 'button'));
    card.addEventListener('keydown', (event) => {
      // An explanation open over the card takes this press for itself (psTooltip closes it), and the card stays.
      if (event.key !== 'Escape' || tooltipShowing()) return;
      // Handled here, so the same press does not also reach the search box's or the map's own Escape.
      event.stopPropagation();
      this.#onClose(props.region_id, 'keyboard');
    });
    return card;
  }

  /**
   * Fills in what the reader can do from the card: its buttons, a line on which imagery Explore opens where that
   * can be said, and on a phone a line saying where exploring happens. An element the card has no use for is
   * removed, not hidden, so nothing empty is left in the tab order or the reading order.
   * @param {HTMLElement} card - The card being built.
   * @param {RegionProgressProps} props - The neighborhood.
   */
  #fillActions(card, props) {
    const { actions, mobileNote } = cardActions(props, { mobile: util.isMobile() });
    const row = /** @type {HTMLElement} */ (card.querySelector('.ps-region-card__actions'));
    const note = /** @type {HTMLElement} */ (card.querySelector('.ps-region-card__note'));
    row.append(...actions.map((action) => this.#action(props, action)));
    if (actions.length === 0) row.remove();
    const newest = /** @type {HTMLElement} */ (card.querySelector('.ps-region-card__newest'));
    if (this.#exploreOpensNewest && actions.some((action) => action.kind === 'explore')) {
      newest.hidden = false;
      newest.textContent = i18next.t('labelmap:progress-explore-newest');
      newest.id = RegionCard.#NEWEST_ID;
      newest.dataset.cardSays = '';
    } else {
      newest.remove();
    }
    if (!mobileNote) {
      note.remove();
      return;
    }
    note.hidden = false;
    note.textContent = i18next.t('labelmap:progress-mobile-note');
    // Part of what the card says, now that nothing on it leads into Explore.
    note.id = RegionCard.#NOTE_ID;
    note.dataset.cardSays = '';
  }

  /**
   * One of the card's buttons, as a link. Its visible label is one or two words so the pair fits on a row; its
   * accessible name adds the neighborhood after it ("Explore: Cedar Lane"), keeping the visible words first so
   * speech input can still call it by them (WCAG 2.5.3).
   * @param {RegionProgressProps} props - The neighborhood.
   * @param {CardAction} action - Where it leads, and whether it is the filled button.
   * @returns {HTMLAnchorElement}
   */
  #action(props, action) {
    const link = document.createElement('a');
    link.dataset.cardAction = action.kind;
    const label = i18next.t(`labelmap:progress-cta-${action.kind}`);
    link.textContent = label;
    link.setAttribute('aria-label', i18next.t('labelmap:progress-cta-name', {
      action: label, name: props.name, interpolation: { escapeValue: false },
    }));
    link.className = `button button--small ps-region-card__cta ${
      action.primary ? 'button--primary' : 'button--secondary'}`;
    const regionId = Number(props.region_id);
    if (action.kind === 'report') {
      link.href = reportUrl(props);
      link.addEventListener('click', () => {
        window.logWebpageActivity?.(
          `Click_module=LabelMapProgress_Report_regionId=${regionId}_as=${action.primary ? 'primary' : 'secondary'}`);
      });
    } else {
      link.href = `/explore?regionId=${regionId}`;
      link.addEventListener('click', () => {
        window.logWebpageActivity?.(`${regionCtaActivity(this.#mapName, props)}_cta=${action.cta}`);
      });
    }
    return link;
  }

  static #el(tag, className, text = '') {
    return Object.assign(document.createElement(tag), { className, textContent: text });
  }

  /**
   * The card's numbers, as elements. Each bar is followed by what it leaves to do, so the two kinds of work never
   * read as one: under "Explored", the length nobody has explored yet; under "On current imagery", the place for the
   * imagery-age callout, which says how much to explore again.
   * @param {RegionProgressProps} props - The neighborhood.
   * @returns {HTMLElement[]}
   */
  static #stats(props) {
    const el = RegionCard.#el;
    const sentence = (text) => {
      const line = el('p', 'ps-region-card__left', text);
      line.id = RegionCard.#LEFT_ID;
      line.dataset.cardSays = '';
      return line;
    };
    if (!hasStreets(props)) return [sentence(i18next.t('labelmap:progress-no-streets'))];

    const stats = [...RegionCard.#bar(props, 'explored', true)];
    const left = leftMeters(props);
    if (left > 0) stats.push(sentence(i18next.t('labelmap:progress-left', { distance: distanceText(left) })));
    stats.push(...RegionCard.#bar(props, 'current', false));
    // Said only once it is true both ways: explored, with streets on older imagery, is not the end of the work.
    if (left <= 0 && needOf(props, 'current') === null) stats.push(sentence(i18next.t('labelmap:progress-done')));
    // Filled in by #loadAge once the numbers arrive. Polite, so a screen reader hears the sentence when it does.
    // Part of what the card says only once it says something: #loadAge marks it then.
    const age = el('p', 'ps-region-card__age ps-region-card__age--pending');
    age.id = RegionCard.#AGE_ID;
    age.setAttribute('aria-live', 'polite');
    stats.push(age);
    return stats;
  }

  /**
   * One bar and the caption over it: what it measures, then its percent and length. The bar itself is hidden from
   * a screen reader, which reads the same numbers from the caption.
   * @param {RegionProgressProps} props - The neighborhood.
   * @param {RegionMeasure} measure - Which streets the bar counts.
   * @param {boolean} lead - Whether it is the card's first bar, drawn as its headline.
   * @returns {HTMLElement[]} The caption and the bar.
   */
  static #bar(props, measure, lead) {
    const el = RegionCard.#el;
    const caption = el('p', `ps-region-card__caption${lead ? ' ps-region-card__caption--lead' : ''}`);
    const label = el('span', 'ps-region-card__measure');
    const name = el('span', '', i18next.t(`labelmap:${RegionCard.#BAR_LABELS[measure]}`));
    const value = el('span', 'ps-region-card__value', barText(props, measure));
    name.id = `ps-region-card-${measure}`;
    value.id = `ps-region-card-${measure}-value`;
    name.dataset.cardSays = '';
    value.dataset.cardSays = '';
    label.append(name);
    // Its explanation opens downward, over the bars it explains and clear of the neighborhood's name.
    label.append(measureInfo(measure, { placement: 'bottom' }));
    caption.append(label, value);

    const percent = Number(percentOf(props, measure));
    const bar = el('div', `ps-region-card__bar${lead ? ' ps-region-card__bar--lead' : ''}`);
    bar.dataset.measure = measure;
    bar.setAttribute('aria-hidden', 'true');
    const fill = el('span', 'ps-region-card__part ps-region-card__part--covered');
    const rest = el('span', 'ps-region-card__part ps-region-card__part--left');
    fill.style.flexGrow = String(percent);
    rest.style.flexGrow = String(100 - percent);
    bar.append(...[fill, rest].filter((part) => Number(part.style.flexGrow) > 0));
    return [caption, bar];
  }
}
