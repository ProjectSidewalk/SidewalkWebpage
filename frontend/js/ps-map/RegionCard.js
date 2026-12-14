/**
 * The Label Map's neighborhood card (#6150): a small popup on the map with the neighborhood's name, how much of it is
 * explored, a bar that splits its streets into explored on current imagery, explored with newer imagery available
 * and not explored, a key to that bar in plain words, and what to do next. A click on a neighborhood opens it in
 * either view, and so does a row of the Progress view's list.
 *
 * It offers two buttons side by side, Explore and the neighborhood's report, and `cardActions` decides which is
 * filled: Explore while streets are left, the report once the neighborhood reads 100%.
 *
 * A non-modal dialog. Opened by a pointer it takes no focus; opened from the list it takes focus on its filled
 * button, and closing it from inside hands focus back to whoever asked for it. Reading order is name, numbers,
 * buttons, close, so the close button comes last in the tab order though it is drawn top-right.
 *
 * Explore is a desktop tool, so on a phone the card says so in place of the way into it, as the label card does.
 * The report works on a phone, and is offered there too.
 */

import i18next from 'i18next';
import mapboxgl from '../common/mapboxgl.js';
import { util } from '../common/utilities.js';
import { cardActions, hasStreets, needOf, regionCtaActivity, reportUrl, streetSplit } from './regionProgress.js';
import { distanceText, exploredText, percentText, streetKey } from './regionProgressText.js';
import '../../css/components/ps-region-progress.css';

/** @typedef {import('./regionProgress.js').CardAction} CardAction */
/** @typedef {import('./regionProgress.js').RegionProgressProps} RegionProgressProps */

export class RegionCard {
  // One card per page, so one pair of ids is enough for the dialog's name and description.
  static #NAME_ID = 'ps-region-card-name';
  static #STATS_ID = 'ps-region-card-stats';
  static #NOTE_ID = 'ps-region-card-note';
  static #KEY_ID = 'ps-region-card-key';

  /**
   * TODO(#6150): remove before the PR, with `#twoBars`. `?cardBar=two` swaps the stacked bar for two bars on one
   * scale while the two are being compared.
   * @param {string} search - The page's query string.
   * @returns {'stacked'|'two'} Which bar the card draws.
   */
  static barStyle(search) {
    return new URLSearchParams(search).get('cardBar') === 'two' ? 'two' : 'stacked';
  }

  #map;
  #mapName;
  #onClose;
  #popup;
  /** @type {?RegionProgressProps} */
  #props = null;

  /**
   * @param {mapboxgl.Map} map - The map the card opens on.
   * @param {object} options
   * @param {string} options.mapName - The map's HTML id, which names the module in the button's log entry.
   * @param {(regionId: number, via: 'button'|'keyboard') => void} options.onClose - The reader closed the card.
   */
  constructor(map, { mapName, onClose }) {
    this.#map = map;
    this.#mapName = mapName;
    this.#onClose = onClose;
    // The page owns closing: Mapbox's close-on-click would shut the card on the very click that moves it to
    // another neighborhood, and its own close button would come first in the tab order.
    this.#popup = new mapboxgl.Popup({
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
   * @param {mapboxgl.LngLatLike} at - Where to anchor it: the click, or the neighborhood's own anchor.
   * @param {object} [options]
   * @param {boolean} [options.focus=false] - Move focus into the card: true when it was opened from the keyboard.
   */
  open(props, at, { focus = false } = {}) {
    this.#props = props;
    this.#popup.setLngLat(at).setDOMContent(this.#build(props)).addTo(this.#map);
    if (focus) this.#focusInside();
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
    card.setAttribute('aria-describedby', RegionCard.#STATS_ID);
    card.tabIndex = -1;
    card.innerHTML = `
      <h2 class="ps-region-card__name" id="${RegionCard.#NAME_ID}"></h2>
      <div class="ps-region-card__stats" id="${RegionCard.#STATS_ID}"></div>
      <div class="ps-region-card__actions"></div>
      <p class="ps-region-card__note" hidden></p>
      <button type="button" class="ps-region-card__close">
        <span aria-hidden="true">&times;</span>
      </button>`;
    this.#fillActions(card, props);
    card.querySelector('.ps-region-card__close').setAttribute('aria-label', i18next.t('common:close'));
    card.querySelector('.ps-region-card__name').textContent = props.name;
    card.querySelector('.ps-region-card__stats').append(...this.#stats(props));

    card.querySelector('.ps-region-card__close')
      .addEventListener('click', () => this.#onClose(props.region_id, 'button'));
    card.addEventListener('keydown', (event) => {
      if (event.key !== 'Escape') return;
      // Handled here, so the same press does not also reach the search box's or the map's own Escape.
      event.stopPropagation();
      this.#onClose(props.region_id, 'keyboard');
    });
    return card;
  }

  /**
   * Fills in what the reader can do from the card: its buttons, and on a phone a line saying where exploring
   * happens. An element the card has no use for is removed, not hidden, so nothing empty is left in the tab order
   * or the reading order.
   * @param {HTMLElement} card - The card being built.
   * @param {RegionProgressProps} props - The neighborhood.
   */
  #fillActions(card, props) {
    const { actions, mobileNote } = cardActions(props, { mobile: util.isMobile() });
    const row = /** @type {HTMLElement} */ (card.querySelector('.ps-region-card__actions'));
    const note = /** @type {HTMLElement} */ (card.querySelector('.ps-region-card__note'));
    row.append(...actions.map((action) => this.#action(props, action)));
    if (actions.length === 0) row.remove();
    if (!mobileNote) {
      note.remove();
      return;
    }
    note.hidden = false;
    note.textContent = i18next.t('labelmap:progress-mobile-note');
    // Part of what the card says, now that nothing on it leads into Explore.
    note.id = RegionCard.#NOTE_ID;
    card.setAttribute('aria-describedby', `${RegionCard.#STATS_ID} ${RegionCard.#NOTE_ID}`);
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
   * The card's numbers, as elements: the percent explored, the bar, and the bar's key.
   * @param {RegionProgressProps} props - The neighborhood.
   * @returns {HTMLElement[]}
   */
  #stats(props) {
    const el = RegionCard.#el;
    if (!hasStreets(props)) return [el('p', 'ps-region-card__left', i18next.t('labelmap:progress-no-streets'))];
    // TODO(#6150): remove before the PR; see `barStyle`.
    if (RegionCard.barStyle(window.location.search) === 'two') return RegionCard.#twoBars(props);

    const split = streetSplit(props);
    const rows = streetKey(props);
    const bar = el('div', 'ps-region-card__bar');
    // Named by the key under it, which says in words what each part of the bar is.
    bar.setAttribute('role', 'img');
    bar.setAttribute('aria-labelledby', RegionCard.#KEY_ID);
    const key = el('ul', 'ps-region-card__key');
    key.id = RegionCard.#KEY_ID;
    for (const { part, text } of rows) {
      const segment = el('span', `ps-region-card__part ps-region-card__part--${part}`);
      segment.style.flexGrow = String(split[part]);
      bar.append(segment);
      const row = el('li', 'ps-region-card__key-row');
      const swatch = el('span', `ps-swatch ${
        part === 'newer' ? 'ps-swatch--newer-imagery' : `ps-region-card__part--${part}`}`);
      swatch.setAttribute('aria-hidden', 'true');
      row.append(swatch, el('span', '', text));
      key.append(row);
    }
    const stats = [el('p', 'ps-region-card__rate', exploredText(props)), bar, key];
    if (needOf(props) === null) stats.push(el('p', 'ps-region-card__left', i18next.t('labelmap:progress-done')));
    return stats;
  }

  /**
   * TODO(#6150): remove before the PR; see `barStyle`. The alternative on trial: two bars on one scale, the whole
   * length of the neighborhood's streets, the second the part of the first that is on current imagery. English
   * only while it is a trial. If it is kept, its second percent must come from the backend, as the first does.
   * @param {RegionProgressProps} props - The neighborhood.
   * @returns {HTMLElement[]}
   */
  static #twoBars(props) {
    const el = RegionCard.#el;
    const split = streetSplit(props);
    const total = Number(props.total_distance_m);
    const explored = split.current + split.newer;
    const currentPercent = Math.min(Number(props.explored_percent), Math.round((100 * split.current) / total));
    const pair = (modifier, label, percent, meters, id) => {
      const caption = el('p', `ps-region-card__caption ps-region-card__caption--${modifier}`);
      caption.id = id;
      caption.append(el('span', '', `${label} ${percentText(percent)}`));
      if (meters > 0) caption.append(el('span', '', distanceText(meters)));
      const bar = el('div', `ps-region-card__bar ps-region-card__bar--${modifier}`);
      bar.setAttribute('role', 'img');
      bar.setAttribute('aria-labelledby', id);
      const fill = el('span', 'ps-region-card__part ps-region-card__part--current');
      const rest = el('span', 'ps-region-card__part ps-region-card__part--left');
      fill.style.flexGrow = String(percent);
      rest.style.flexGrow = String(100 - percent);
      bar.append(...[fill, rest].filter((part) => Number(part.style.flexGrow) > 0));
      return [caption, bar];
    };
    const stats = [
      ...pair('all', 'Explored', Number(props.explored_percent), explored, 'ps-region-card-bar-all'),
      ...pair('current', 'On current imagery', currentPercent, split.current, 'ps-region-card-bar-current'),
    ];
    if (split.left > 0) {
      stats.push(el('p', 'ps-region-card__left',
        i18next.t('labelmap:progress-left', { distance: distanceText(split.left) })));
    }
    return stats;
  }
}
