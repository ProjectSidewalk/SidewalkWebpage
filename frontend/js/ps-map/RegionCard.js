/**
 * The Label Map's neighborhood card (#6150): a small popup on the map with the neighborhood's name, how much of it is
 * explored, how much is left, and a button that starts exploring it. A click on a neighborhood opens it in either
 * view, and so does a row of the Progress view's list.
 *
 * A non-modal dialog. Opened by a pointer it takes no focus; opened from the list it takes focus on its button, and
 * closing it from inside hands focus back to whoever asked for it. Reading order is name, numbers, button, close, so
 * the close button comes last in the tab order though it is drawn top-right.
 *
 * Explore is a desktop tool, so on a phone the card says so in place of the button, as the label card does.
 */

import i18next from 'i18next';
import mapboxgl from '../common/mapboxgl.js';
import { util } from '../common/utilities.js';
import { hasStreets, isWhole, percentOf, regionCtaActivity, remainingMeters } from './regionProgress.js';
import { distanceText, valueText } from './regionProgressText.js';
import '../../css/components/ps-region-progress.css';

/** @typedef {import('./regionProgress.js').ProgressMeasure} ProgressMeasure */
/** @typedef {import('./regionProgress.js').RegionProgressProps} RegionProgressProps */

export class RegionCard {
  // One card per page, so one pair of ids is enough for the dialog's name and description.
  static #NAME_ID = 'ps-region-card-name';
  static #STATS_ID = 'ps-region-card-stats';
  static #NOTE_ID = 'ps-region-card-note';

  #map;
  #mapName;
  #explored;
  #measures;
  #onClose;
  #popup;
  /** @type {?RegionProgressProps} */
  #props = null;

  /**
   * @param {mapboxgl.Map} map - The map the card opens on.
   * @param {object} options
   * @param {string} options.mapName - The map's HTML id, which names the module in the button's log entry.
   * @param {ProgressMeasure} options.explored - The default measure: the one "left to explore" and the button's
   *     wording are about, whatever the map is shaded by.
   * @param {ProgressMeasure[]} options.measures - The measures whose numbers the card shows: all of them where they
   *     can differ, otherwise just the default.
   * @param {(regionId: number, via: 'button'|'keyboard') => void} options.onClose - The reader closed the card.
   */
  constructor(map, { mapName, explored, measures, onClose }) {
    this.#map = map;
    this.#mapName = mapName;
    this.#explored = explored;
    this.#measures = measures;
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
   * @param {object} options
   * @param {ProgressMeasure} options.measure - The measure in force, which the bar shows and the numbers lead with.
   * @param {boolean} [options.focus=false] - Move focus into the card: true when it was opened from the keyboard.
   */
  open(props, at, { measure, focus = false }) {
    this.#props = props;
    this.#popup.setLngLat(at).setDOMContent(this.#build(props, measure)).addTo(this.#map);
    if (focus) this.#focusInside();
  }

  /**
   * Rebuilds the open card for another measure, where it stands, keeping focus inside it if it was there.
   * @param {ProgressMeasure} measure - The measure now in force.
   */
  update(measure) {
    if (!this.#props) return;
    const hadFocus = this.hasFocus();
    this.#popup.setDOMContent(this.#build(this.#props, measure));
    if (hadFocus) this.#focusInside();
  }

  /** Closes the card without telling the host: for a close the host itself decided on. */
  close() {
    this.#props = null;
    this.#popup.remove();
  }

  /**
   * Moves focus to the card's button, or to the card itself in the states that have none. Without scrolling: a
   * popup can stand partly outside the map's clipped container, and a browser scrolling that container to show the
   * focused element would slide the canvas out from under every pointer position.
   */
  #focusInside() {
    const card = this.element();
    /** @type {?HTMLElement} */ (card?.querySelector('.ps-region-card__cta') ?? card)?.focus({ preventScroll: true });
  }

  /**
   * Which button a neighborhood gets. A neighborhood explored end to end still invites a second pass, most of all
   * when its imagery has been replaced since.
   * @param {RegionProgressProps} props - The neighborhood.
   * @returns {?{key: string, primary: boolean}} The button's translation key suffix and weight, or null for none.
   */
  #cta(props) {
    if (!hasStreets(props)) return null;
    if (!isWhole(props[this.#explored.rateField])) return { key: 'explore', primary: true };
    return props.outdated_distance_m > 0 ? { key: 'reexplore', primary: true } : { key: 'anyway', primary: false };
  }

  /**
   * Builds the card's content.
   * @param {RegionProgressProps} props - The neighborhood.
   * @param {ProgressMeasure} measure - The measure in force.
   * @returns {HTMLElement}
   */
  #build(props, measure) {
    const cta = this.#cta(props);
    const card = document.createElement('div');
    card.className = 'ps-region-card';
    card.setAttribute('role', 'dialog');
    card.setAttribute('aria-labelledby', RegionCard.#NAME_ID);
    card.setAttribute('aria-describedby', RegionCard.#STATS_ID);
    card.tabIndex = -1;
    card.innerHTML = `
      <h2 class="ps-region-card__name" id="${RegionCard.#NAME_ID}"></h2>
      <div class="ps-region-card__stats" id="${RegionCard.#STATS_ID}"></div>
      <a class="button button--small ps-region-card__cta" hidden></a>
      <p class="ps-region-card__note" hidden></p>
      <button type="button" class="ps-region-card__close">
        <span aria-hidden="true">&times;</span>
      </button>`;
    this.#fillAction(card, props, cta);
    card.querySelector('.ps-region-card__close').setAttribute('aria-label', i18next.t('common:close'));
    card.querySelector('.ps-region-card__name').textContent = props.name;
    card.querySelector('.ps-region-card__stats').append(...this.#stats(props, measure));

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
   * Fills in what the reader can do from the card: the button into Explore, or on a phone a line saying where
   * exploring happens. A neighborhood without streets gets neither, and the unused element is removed, not hidden,
   * so nothing empty is left in the tab order or the reading order.
   * @param {HTMLElement} card - The card being built.
   * @param {RegionProgressProps} props - The neighborhood.
   * @param {?{key: string, primary: boolean}} cta - The button it gets, or null.
   */
  #fillAction(card, props, cta) {
    const button = /** @type {HTMLAnchorElement} */ (card.querySelector('.ps-region-card__cta'));
    const note = /** @type {HTMLElement} */ (card.querySelector('.ps-region-card__note'));
    const mobile = util.isMobile();
    if (!cta || mobile) button.remove();
    if (!cta || !mobile) note.remove();
    if (!cta) return;
    if (mobile) {
      note.hidden = false;
      note.textContent = i18next.t('labelmap:progress-mobile-note');
      // Part of what the card says, now that no button says it.
      note.id = RegionCard.#NOTE_ID;
      card.setAttribute('aria-describedby', `${RegionCard.#STATS_ID} ${RegionCard.#NOTE_ID}`);
      return;
    }
    button.hidden = false;
    button.classList.add(cta.primary ? 'button--primary' : 'button--secondary');
    button.href = `/explore?regionId=${Number(props.region_id)}`;
    button.textContent = i18next.t(`labelmap:progress-cta-${cta.key}`);
    button.addEventListener('click', () => {
      window.logWebpageActivity?.(`${regionCtaActivity(this.#mapName, props)}_cta=${cta.key}`);
    });
  }

  /**
   * The card's numbers, as elements: each measure's percent, a bar for the measure in force, then what is left.
   * @param {RegionProgressProps} props - The neighborhood.
   * @param {ProgressMeasure} measure - The measure in force.
   * @returns {HTMLElement[]}
   */
  #stats(props, measure) {
    const line = (className, text) => {
      const p = document.createElement('p');
      p.className = className;
      p.textContent = text;
      return p;
    };
    if (!hasStreets(props)) return [line('ps-region-card__left', i18next.t('labelmap:progress-no-streets'))];

    const rates = document.createElement('p');
    rates.className = 'ps-region-card__rates';
    this.#measures.forEach((m, i) => {
      if (i > 0) rates.append(' · ');
      const value = document.createElement(m.name === measure.name ? 'strong' : 'span');
      value.textContent = valueText(props, m);
      rates.append(value);
    });

    const track = document.createElement('div');
    track.className = 'ps-region-card__track';
    const fill = document.createElement('div');
    fill.className = 'ps-region-card__fill';
    fill.style.width = `${percentOf(props[measure.rateField])}%`;
    track.append(fill);

    const stats = [rates, track];
    const unexplored = remainingMeters(props, this.#explored);
    if (unexplored > 0) {
      stats.push(line('ps-region-card__left',
        i18next.t('labelmap:progress-left', { distance: distanceText(unexplored) })));
    }
    if (props.outdated_distance_m > 0) {
      const reaudit = line('ps-region-card__left ps-region-card__left--reaudit',
        i18next.t('labelmap:progress-reaudit', { distance: distanceText(props.outdated_distance_m) }));
      reaudit.prepend(Object.assign(document.createElement('span'), { className: 'ps-region-card__dash' }));
      stats.push(reaudit);
    }
    if (unexplored === 0 && !(props.outdated_distance_m > 0)) {
      stats.push(line('ps-region-card__left', i18next.t('labelmap:progress-done')));
    }
    return stats;
  }
}
