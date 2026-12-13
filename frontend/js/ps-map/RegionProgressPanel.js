/**
 * The Progress view's panel in the Label Map's sidebar (#6150): the "Shade by" measure switch, and the neighborhoods
 * that most need work as a list of buttons. The list is the keyboard's way to everything a click on the map does,
 * since a polygon on a canvas cannot take focus, so every neighborhood with work left is reachable from it.
 *
 * The markup is server-rendered by `filterSidebar.scala.html` (the "progress" section); this class fills the list and
 * reports what the reader does. It holds no map.
 */

import i18next from 'i18next';
import { percentOf, rankRegions } from './regionProgress.js';
import { percentText, rowName } from './regionProgressText.js';
import '../../css/components/ps-segmented.css';
import '../../css/components/ps-region-progress.css';

/** @typedef {import('./regionProgress.js').ProgressMeasure} ProgressMeasure */
/** @typedef {import('./regionProgress.js').RegionProgressProps} RegionProgressProps */

export class RegionProgressPanel {
  /** How many rows show before "Show all": enough to choose from, few enough to leave the Streets rows in view. */
  static COLLAPSED_ROWS = 5;

  #root;
  #regions;
  #measures;
  #measure;
  #onSelect;
  #onHover;
  #onMeasure;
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
  /** @type {RegionProgressProps[]} */
  #ranked = [];

  /**
   * @param {HTMLElement} root - The server-rendered `.ps-region-progress` section.
   * @param {object} options
   * @param {RegionProgressProps[]} options.regions - Every neighborhood's properties.
   * @param {ProgressMeasure[]} options.measures - The measures the switch offers.
   * @param {ProgressMeasure} options.measure - The measure in force.
   * @param {boolean} options.showMeasures - Whether to offer the switch: false where the measures cannot differ.
   * @param {(regionId: number, how: {keyboard: boolean}) => void} options.onSelect - A row was activated.
   * @param {(regionId: ?number) => void} options.onHover - The pointer or focus is on a row, or left the list.
   * @param {(measure: ProgressMeasure) => void} options.onMeasure - The reader chose another measure.
   * @param {(expanded: boolean) => void} [options.onShowAll] - The list was expanded or collapsed.
   * @param {(message: string) => void} [options.announce] - Says a sentence to a screen reader. The host's, since
   *     its live region has to sit outside this panel, which is hidden in the other view.
   */
  constructor(root, {
    regions, measures, measure, showMeasures, onSelect, onHover, onMeasure, onShowAll = () => {}, announce = () => {},
  }) {
    this.#root = root;
    this.#regions = regions;
    this.#measures = measures;
    this.#measure = measure;
    this.#onSelect = onSelect;
    this.#onHover = onHover;
    this.#onMeasure = onMeasure;
    this.#onShowAll = onShowAll;
    this.#announce = announce;
    this.#list = root.querySelector('.ps-region-progress__list');
    this.#more = root.querySelector('.ps-region-progress__more');
    this.#note = root.querySelector('.ps-region-progress__note');
    root.querySelector('.ps-region-progress__measure').hidden = !showMeasures;
    this.#bind();
    this.#render();
  }

  /**
   * Re-sorts the list by another measure. The switch's radio is set to match, for a measure that came from the URL.
   * @param {ProgressMeasure} measure - The measure now in force.
   */
  setMeasure(measure) {
    this.#measure = measure;
    const radio = /** @type {?HTMLInputElement} */ (
      this.#root.querySelector(`input[name="labelmap-measure"][value="${measure.name}"]`));
    if (radio) radio.checked = true;
    this.#render();
  }

  /** @returns {number} How many neighborhoods still need work under the measure in force: the list's full length. */
  count() {
    return this.#ranked.length;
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

  #bind() {
    this.#root.querySelectorAll('input[name="labelmap-measure"]').forEach((radio) => {
      radio.addEventListener('change', () => {
        const measure = this.#measures.find((m) => m.name === /** @type {HTMLInputElement} */ (radio).value);
        if (measure) this.#onMeasure(measure);
      });
    });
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

  /** Rebuilds the list for the measure in force. */
  #render() {
    this.#ranked = rankRegions(this.#regions, this.#measure);
    const shown = this.#expanded ? this.#ranked : this.#ranked.slice(0, RegionProgressPanel.COLLAPSED_ROWS);
    this.#list.replaceChildren(...shown.map((props) => this.#row(props)));
    this.#list.hidden = this.#ranked.length === 0;
    this.#note.textContent = i18next.t(this.#ranked.length === 0
      ? `labelmap:progress-none-${this.#measure.name}`
      : 'labelmap:progress-pick');

    const extra = this.#ranked.length > RegionProgressPanel.COLLAPSED_ROWS;
    this.#more.hidden = !extra;
    this.#more.setAttribute('aria-expanded', String(this.#expanded));
    this.#more.textContent = this.#expanded
      ? i18next.t('labelmap:progress-show-fewer')
      : i18next.t('labelmap:progress-show-all', { total: this.#ranked.length });
    this.setSelected(this.#selected);
  }

  /**
   * One neighborhood as a row: its name, a bar, and its percent. The name is set as text, since it is data.
   * @param {RegionProgressProps} props - The neighborhood.
   * @returns {HTMLLIElement}
   */
  #row(props) {
    const share = props[this.#measure.rateField];
    const item = document.createElement('li');
    item.innerHTML = `
      <button type="button" class="ps-region-progress__row" data-region-id="${Number(props.region_id)}">
        <span class="ps-region-progress__name"></span>
        <span class="ps-region-progress__track" aria-hidden="true"><span class="ps-region-progress__fill"></span></span>
        <span class="ps-region-progress__percent"></span>
      </button>`;
    item.querySelector('.ps-region-progress__name').textContent = props.name;
    /** @type {HTMLElement} */ (item.querySelector('.ps-region-progress__fill')).style.width = `${percentOf(share)}%`;
    item.querySelector('.ps-region-progress__percent').textContent = percentText(share);
    item.querySelector('button').setAttribute('aria-label', rowName(props, this.#measure));
    return item;
  }
}
