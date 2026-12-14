/**
 * The Progress view's panel in the Label Map's sidebar (#6150): the neighborhoods that most need help, as a list of
 * buttons. Two kinds of row, in that order: a neighborhood with streets left to explore (name, bar, percent), then
 * one that is explored but has streets on older imagery ("3.2 mi to re-check"). The list is the keyboard's way to
 * everything a click on the map does, since a polygon on a canvas cannot take focus, so every neighborhood with
 * work left is reachable from it.
 *
 * The markup is server-rendered by `filterSidebar.scala.html` (the "progress" section); this class fills the list and
 * reports what the reader does. It holds no map.
 */

import i18next from 'i18next';
import { rankRegions } from './regionProgress.js';
import { percentText, recheckText, rowName } from './regionProgressText.js';
import '../../css/components/ps-region-progress.css';

/** @typedef {import('./regionProgress.js').RankedRegion} RankedRegion */
/** @typedef {import('./regionProgress.js').RegionProgressProps} RegionProgressProps */

export class RegionProgressPanel {
  /** How many rows show before "Show all": enough to choose from, few enough to leave the Streets rows in view. */
  static COLLAPSED_ROWS = 5;

  #onSelect;
  #onHover;
  #onShowAll;
  #announce;
  #list;
  #more;
  #note;
  #expanded = false;
  /** @type {?Element} The row marked as the one the map's pointer is over. */
  #hoveredRow = null;
  /** @type {?number} */
  #selected = null;
  /** @type {RankedRegion[]} */
  #ranked;

  /**
   * @param {HTMLElement} root - The server-rendered `.ps-region-progress` section.
   * @param {object} options
   * @param {RegionProgressProps[]} options.regions - Every neighborhood's properties.
   * @param {(regionId: number, how: {keyboard: boolean}) => void} options.onSelect - A row was activated.
   * @param {(regionId: ?number) => void} options.onHover - The pointer or focus is on a row, or left the list.
   * @param {(expanded: boolean) => void} [options.onShowAll] - The list was expanded or collapsed.
   * @param {(message: string) => void} [options.announce] - Says a sentence to a screen reader. The host's, since
   *     its live region has to sit outside this panel, which is hidden in the other view.
   */
  constructor(root, { regions, onSelect, onHover, onShowAll = () => {}, announce = () => {} }) {
    this.#ranked = rankRegions(regions);
    this.#onSelect = onSelect;
    this.#onHover = onHover;
    this.#onShowAll = onShowAll;
    this.#announce = announce;
    this.#list = root.querySelector('.ps-region-progress__list');
    this.#more = root.querySelector('.ps-region-progress__more');
    this.#note = root.querySelector('.ps-region-progress__note');
    this.#bind();
    this.#render();
  }

  /**
   * Marks the row of the neighborhood whose card is open.
   * @param {?number} regionId - The neighborhood, or null for none.
   */
  setSelected(regionId) {
    this.#selected = regionId;
    this.#rows().forEach((row) => {
      if (Number(row.dataset.regionId) === regionId) row.setAttribute('aria-current', 'true');
      else row.removeAttribute('aria-current');
    });
  }

  /**
   * Marks the row of the neighborhood the pointer is on in the map.
   * @param {?number} regionId - The neighborhood, or null for none.
   */
  setHovered(regionId) {
    // One row out, one row in: the map reports a hover at every boundary the pointer crosses, list open or not.
    this.#hoveredRow?.classList.remove('ps-region-progress__row--hover');
    this.#hoveredRow = regionId === null
      ? null
      : this.#list.querySelector(`.ps-region-progress__row[data-region-id="${Number(regionId)}"]`);
    this.#hoveredRow?.classList.add('ps-region-progress__row--hover');
  }

  /**
   * Sends focus back to a neighborhood's row, for a card closed from the keyboard.
   * @param {number} regionId - The neighborhood.
   * @returns {boolean} Whether focus is now on its row. False when the row is not listed, and when it is listed but
   *     not on screen (the Labels view, a closed drawer), where `focus()` does nothing.
   */
  focusRow(regionId) {
    const row = this.#rows().find((r) => Number(r.dataset.regionId) === regionId);
    row?.focus();
    return Boolean(row) && document.activeElement === row;
  }

  /**
   * @param {Event} event - An event from inside the list.
   * @returns {?HTMLElement} The row it happened on, or null.
   */
  #rowOf(event) {
    return /** @type {Element} */ (event.target).closest('.ps-region-progress__row');
  }

  /** @returns {HTMLButtonElement[]} The rendered rows. */
  #rows() {
    return Array.from(this.#list.querySelectorAll('.ps-region-progress__row'));
  }

  /** Binds the list and its "Show all" button. Delegated, since the rows come and go. */
  #bind() {
    this.#list.addEventListener('click', (event) => {
      const row = this.#rowOf(event);
      // A click with no pointer behind it is Enter or Space: the map then jumps instead of flying.
      if (row) this.#onSelect(Number(row.dataset.regionId), { keyboard: event.detail === 0 });
    });
    const hover = (event) => {
      const row = this.#rowOf(event);
      this.#onHover(row ? Number(row.dataset.regionId) : null);
    };
    this.#list.addEventListener('mouseover', hover);
    this.#list.addEventListener('focusin', hover);
    this.#list.addEventListener('mouseleave', () => this.#onHover(null));
    this.#list.addEventListener('focusout', () => this.#onHover(null));
    this.#more.addEventListener('click', () => {
      this.#expanded = !this.#expanded;
      this.#render();
      this.#onShowAll(this.#expanded);
      // The rows appear above the button; focus goes to the first of them, or a keyboard would have to walk back
      // up through all of them to reach it.
      if (this.#expanded) this.#rows()[RegionProgressPanel.COLLAPSED_ROWS]?.focus();
      // Cleared on the way back, or the same sentence set a second time would change nothing and go unsaid.
      this.#announce(this.#expanded
        ? i18next.t('labelmap:progress-showing-all', { count: this.#ranked.length })
        : '');
    });
  }

  /**
   * @returns {string} The translation key of the line under the heading: an invitation to explore, to re-check
   *     where every neighborhood is already explored, or the news that nothing is left.
   */
  #noteKey() {
    if (this.#ranked.length === 0) return 'labelmap:progress-none';
    return this.#ranked[0].need === 'explore' ? 'labelmap:progress-pick' : 'labelmap:progress-pick-recheck';
  }

  /** Builds the list: the first few rows, or all of them once expanded. */
  #render() {
    const shown = this.#expanded ? this.#ranked : this.#ranked.slice(0, RegionProgressPanel.COLLAPSED_ROWS);
    this.#list.replaceChildren(...shown.map((ranked) => this.#row(ranked)));
    this.#list.hidden = this.#ranked.length === 0;
    this.#note.textContent = i18next.t(this.#noteKey());

    const extra = this.#ranked.length > RegionProgressPanel.COLLAPSED_ROWS;
    this.#more.hidden = !extra;
    this.#more.setAttribute('aria-expanded', String(this.#expanded));
    this.#more.textContent = this.#expanded
      ? i18next.t('labelmap:progress-show-fewer')
      : i18next.t('labelmap:progress-show-all', { total: this.#ranked.length });
    this.setSelected(this.#selected);
  }

  /**
   * One neighborhood as a row: its name, then a bar and its percent, or how much of it is worth a re-check. The
   * name is set as text, since it is data.
   * @param {RankedRegion} ranked - The neighborhood, and why it is listed.
   * @returns {HTMLLIElement}
   */
  #row({ props, need }) {
    const item = document.createElement('li');
    item.innerHTML = need === 'explore'
      ? `
      <button type="button" class="ps-region-progress__row ps-region-progress__row--explore">
        <span class="ps-region-progress__name"></span>
        <span class="ps-region-progress__track" aria-hidden="true"><span class="ps-region-progress__fill"></span></span>
        <span class="ps-region-progress__percent"></span>
      </button>`
      : `
      <button type="button" class="ps-region-progress__row ps-region-progress__row--recheck">
        <span class="ps-region-progress__name"></span>
        <span class="ps-region-progress__recheck">
          <span class="ps-region-progress__dash" aria-hidden="true"></span>
          <span class="ps-region-progress__recheck-text"></span>
        </span>
      </button>`;
    const row = item.querySelector('button');
    row.dataset.regionId = String(Number(props.region_id));
    item.querySelector('.ps-region-progress__name').textContent = props.name;
    if (need === 'explore') {
      const fill = /** @type {HTMLElement} */ (item.querySelector('.ps-region-progress__fill'));
      fill.style.width = `${Number(props.explored_percent)}%`;
      item.querySelector('.ps-region-progress__percent').textContent = percentText(props.explored_percent);
    } else {
      item.querySelector('.ps-region-progress__recheck-text').textContent = recheckText(props);
    }
    row.setAttribute('aria-label', rowName(props, need));
    return item;
  }
}
