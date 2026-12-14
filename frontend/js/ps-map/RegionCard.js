/**
 * The Label Map's neighborhood card (#6150): a small popup on the map with the neighborhood's name, how much of it is
 * explored, what is left to do in plain words (streets to explore, streets on older imagery worth a re-check), and
 * what to do next. A click on a neighborhood opens it in either view, and so does a row of the Progress view's list.
 *
 * It offers two things, and `cardActions` decides which leads: a way into Explore, and the neighborhood's report.
 * While streets are left, exploring is the button and the report a quieter link under it; once the neighborhood
 * reads 100%, the report is the button and exploring again is the link.
 *
 * A non-modal dialog. Opened by a pointer it takes no focus; opened from the list it takes focus on its button, and
 * closing it from inside hands focus back to whoever asked for it. Reading order is name, numbers, button, link,
 * close, so the close button comes last in the tab order though it is drawn top-right.
 *
 * Explore is a desktop tool, so on a phone the card says so in place of the way into it, as the label card does.
 * The report works on a phone, and is offered there too.
 */

import i18next from 'i18next';
import mapboxgl from '../common/mapboxgl.js';
import { util } from '../common/utilities.js';
import {
  cardActions, hasOlderImagery, hasStreets, needOf, regionCtaActivity, reportUrl, unexploredMeters,
} from './regionProgress.js';
import { distanceText, exploredText } from './regionProgressText.js';
import '../../css/components/ps-region-progress.css';

/** @typedef {import('./regionProgress.js').CardAction} CardAction */
/** @typedef {import('./regionProgress.js').RegionProgressProps} RegionProgressProps */

export class RegionCard {
  // One card per page, so one pair of ids is enough for the dialog's name and description.
  static #NAME_ID = 'ps-region-card-name';
  static #STATS_ID = 'ps-region-card-stats';
  static #NOTE_ID = 'ps-region-card-note';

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
    /** @type {?HTMLElement} */ (card?.querySelector('[data-card-action]') ?? card)?.focus({ preventScroll: true });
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
   * Fills in what the reader can do from the card: its button, the quieter link under it, and on a phone a line
   * saying where exploring happens. An element the card has no use for is removed, not hidden, so nothing empty is
   * left in the tab order or the reading order.
   * @param {HTMLElement} card - The card being built.
   * @param {RegionProgressProps} props - The neighborhood.
   */
  #fillActions(card, props) {
    const { primary, secondary, mobileNote } = cardActions(props, { mobile: util.isMobile() });
    const actions = /** @type {HTMLElement} */ (card.querySelector('.ps-region-card__actions'));
    const note = /** @type {HTMLElement} */ (card.querySelector('.ps-region-card__note'));
    if (primary) actions.append(this.#action(props, primary, true));
    if (secondary) actions.append(this.#action(props, secondary, false));
    if (!primary) actions.remove();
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
   * One thing the card offers, as a link: the button, or the text link under it.
   * @param {RegionProgressProps} props - The neighborhood.
   * @param {CardAction} action - Where it leads and how it is worded.
   * @param {boolean} leads - Whether it is the card's button; otherwise the quieter link.
   * @returns {HTMLAnchorElement}
   */
  #action(props, action, leads) {
    const link = document.createElement('a');
    link.dataset.cardAction = action.kind;
    link.textContent = i18next.t(`labelmap:progress-cta-${action.key}`);
    if (leads) {
      // "Explore it anyway" is an aside, not an invitation: it is the one button that does not ask to be pressed.
      link.className = `button button--small ps-region-card__cta ${
        action.key === 'anyway' ? 'button--secondary' : 'button--primary'}`;
    } else {
      link.className = 'ps-region-card__link';
      // Says the link leads somewhere else; decoration, so it stays out of the link's name.
      const arrow = Object.assign(document.createElement('span'), { className: 'ps-region-card__arrow' });
      arrow.setAttribute('aria-hidden', 'true');
      arrow.textContent = '\u2192';
      link.append(arrow);
    }
    const regionId = Number(props.region_id);
    if (action.kind === 'report') {
      link.href = reportUrl(props);
      link.addEventListener('click', () => {
        window.logWebpageActivity?.(
          `Click_module=LabelMapProgress_Report_regionId=${regionId}_as=${leads ? 'button' : 'link'}`);
      });
    } else {
      link.href = `/explore?regionId=${regionId}`;
      link.addEventListener('click', () => {
        window.logWebpageActivity?.(`${regionCtaActivity(this.#mapName, props)}_cta=${action.key}`);
      });
    }
    return link;
  }

  /**
   * The card's numbers, as elements: the percent explored over its bar, then what is left in plain words. A
   * neighborhood can have both kinds of work, and then says both.
   * @param {RegionProgressProps} props - The neighborhood.
   * @returns {HTMLElement[]}
   */
  #stats(props) {
    const line = (className, text) => {
      const p = document.createElement('p');
      p.className = className;
      p.textContent = text;
      return p;
    };
    if (!hasStreets(props)) return [line('ps-region-card__left', i18next.t('labelmap:progress-no-streets'))];

    const track = document.createElement('div');
    track.className = 'ps-region-card__track';
    const fill = document.createElement('div');
    fill.className = 'ps-region-card__fill';
    fill.style.width = `${Number(props.explored_percent)}%`;
    track.append(fill);

    const stats = [line('ps-region-card__rate', exploredText(props)), track];
    const unexplored = unexploredMeters(props);
    if (unexplored > 0) {
      stats.push(line('ps-region-card__left',
        i18next.t('labelmap:progress-left', { distance: distanceText(unexplored) })));
    }
    if (hasOlderImagery(props)) {
      const recheck = line('ps-region-card__left ps-region-card__left--recheck',
        i18next.t('labelmap:progress-older-imagery', { distance: distanceText(props.outdated_distance_m) }));
      // The dash the map draws along those streets, so the line reads as their key.
      recheck.prepend(Object.assign(document.createElement('span'), { className: 'ps-region-progress__dash' }));
      stats.push(recheck);
    }
    if (needOf(props) === null) stats.push(line('ps-region-card__left', i18next.t('labelmap:progress-done')));
    return stats;
  }
}
