/**
 * The Progress view's panel in the Label Map's sidebar (#6150): the neighborhoods that most need help, as a list of
 * buttons, each a name, a bar and a percent. The list is the keyboard's way to everything a click on the map does,
 * since a polygon on a canvas cannot take focus, so every neighborhood with work left is reachable from it.
 *
 * A city can have a hundred neighborhoods and more, so the list never grows past what the sidebar can hold: the
 * first few rows, then "Show all" opens the rest inside a box about ten rows tall that scrolls, with the Streets
 * rows still in reach under it. In a city with enough neighborhoods to lose one in, a "Find a neighborhood" field
 * looks any of them up by name, including the ones with nothing left to do, which the ranked list leaves out.
 *
 * Over the list sits the one choice about what progress means here, "Show progress for": all explored streets, or
 * only those explored on current imagery. Two radios, since the two are alternatives and each needs its name. The
 * panel reports the choice and the host applies it to the map and back to this list (`setMeasure`). The list
 * always counts by that choice. Where every neighborhood is explored, it is empty under the first option, and a
 * link under the news offers the second ("See where newer imagery is waiting").
 *
 * The list's markup is server-rendered by `filterSidebar.scala.html` (the "progress" section); this class fills the
 * list, builds the choice above it, and reports what the reader does. It holds no map.
 */

import i18next from 'i18next';
import { currentImageryInfo } from './currentImageryInfo.js';
import { findRegions, foldName, listRegions, needOf, percentOf } from './regionProgress.js';
import { percentText, rowName } from './regionProgressText.js';
import '../../css/components/ps-region-progress.css';

/** @typedef {import('./regionProgress.js').ListedRegion} ListedRegion */
/** @typedef {import('./regionProgress.js').RegionMeasure} RegionMeasure */
/** @typedef {import('./regionProgress.js').RegionProgressProps} RegionProgressProps */

export class RegionProgressPanel {
  /** How many rows show before "Show all": enough to choose from, few enough to leave the Streets rows in view. */
  static COLLAPSED_ROWS = 5;
  /**
   * The "Find a neighborhood" field is offered in a city with more neighborhoods than this. Up to here the whole
   * list fits in a screen and a half of scrolling, and a search field would be one more thing to read past.
   */
  static FIND_ABOVE = 15;
  /** How long the reader must stop typing before a screen reader is told how many neighborhoods match. */
  static ANNOUNCE_AFTER_MS = 500;
  /** The two ways of counting, in the order they are offered, with each one's wording (`labelmap:<key>`). */
  static #MEASURES = Object.freeze([
    ['explored', 'progress-measure-explored'], ['current', 'progress-measure-current'],
  ]);

  #onSelect;
  #onMeasure;
  /** @type {HTMLInputElement[]} The "Show progress for" radios. */
  #radios;
  #onHover;
  #onShowAll;
  #onFind;
  #announce;
  #list;
  #more;
  #note;
  /** @type {HTMLButtonElement} The way from "every neighborhood is explored" to the other measure. */
  #seeCurrent;
  #find;
  #input;
  #clear;
  #empty;
  #expanded = false;
  #query = '';
  #announceTimer = 0;
  /** Whether the host has been told of the search in the field, so one search is one log entry. */
  #findLogged = false;
  /** @type {?Element} The row marked as the one the map's pointer is over. */
  #hoveredRow = null;
  /** @type {?number} */
  #selected = null;
  /** @type {RegionProgressProps[]} */
  #regions;
  /** @type {RegionMeasure} */
  #measure;
  /** @type {ListedRegion[]} Every neighborhood with streets: the ranked ones, then those with nothing left. */
  #all;
  /** @type {ListedRegion[]} The neighborhoods that need help, the one needing it most first. */
  #ranked;

  /**
   * @param {HTMLElement} root - The server-rendered `.ps-region-progress` section.
   * @param {object} options
   * @param {RegionProgressProps[]} options.regions - Every neighborhood's properties.
   * @param {(regionId: number, how: {keyboard: boolean}) => void} options.onSelect - A row was activated.
   * @param {(regionId: ?number) => void} options.onHover - The pointer or focus is on a row, or left the list.
   * @param {(expanded: boolean) => void} [options.onShowAll] - The list was expanded or collapsed.
   * @param {() => void} [options.onFind] - The reader began looking a neighborhood up by name.
   * @param {(message: string) => void} [options.announce] - Says a sentence to a screen reader. The host's, since
   *     its live region has to sit outside this panel, which is hidden in the other view.
   * @param {RegionMeasure} [options.measure='explored'] - Which streets count as covered, which ranks the list.
   * @param {(measure: RegionMeasure) => void} [options.onMeasure] - The reader chose what progress counts.
   */
  constructor(root, {
    regions, onSelect, onHover, onShowAll = () => {}, onFind = () => {}, announce = () => {}, measure = 'explored',
    onMeasure = () => {},
  }) {
    this.#regions = regions;
    this.#measure = measure;
    this.#rank();
    this.#onSelect = onSelect;
    this.#onMeasure = onMeasure;
    this.#radios = this.#buildMeasure(root);
    this.#onHover = onHover;
    this.#onShowAll = onShowAll;
    this.#onFind = onFind;
    this.#announce = announce;
    this.#list = root.querySelector('.ps-region-progress__list');
    this.#more = root.querySelector('.ps-region-progress__more');
    this.#note = root.querySelector('.ps-region-progress__note');
    this.#seeCurrent = this.#buildSeeCurrent();
    this.#find = root.querySelector('.ps-region-progress__find');
    this.#input = root.querySelector('.ps-region-progress__find-input');
    this.#clear = root.querySelector('.ps-region-progress__find-clear');
    this.#empty = root.querySelector('.ps-region-progress__empty');
    this.#bind();
    this.#render();
  }

  /**
   * Re-ranks the list by another measure. The list stays as open, as searched and as selected as it was, and goes
   * back to its top: the rows that were in view may be anywhere in the new order.
   * @param {RegionMeasure} measure - Which streets count as covered from now on.
   */
  setMeasure(measure) {
    for (const radio of this.#radios) radio.checked = radio.value === measure;
    if (measure === this.#measure) return;
    this.#measure = measure;
    this.#rank();
    this.#render();
    this.#list.scrollTop = 0;
    this.#markScroll();
  }

  /**
   * Builds "Show progress for" at the top of the panel: a fieldset of two radios, which the arrow keys move
   * between as in any radio group. The "i" sits beside its option's label, not inside it, so a press on it does
   * not also choose the option.
   * @param {HTMLElement} root - The panel's section.
   * @returns {HTMLInputElement[]} The radios.
   */
  #buildMeasure(root) {
    const group = document.createElement('fieldset');
    group.className = 'ps-region-progress__measure';
    const legend = document.createElement('legend');
    legend.className = 'ps-region-progress__measure-legend';
    legend.textContent = i18next.t('labelmap:progress-measure-legend');
    group.append(legend);
    const radios = RegionProgressPanel.#MEASURES.map(([measure, key]) => {
      const option = document.createElement('div');
      option.className = 'ps-region-progress__option';
      const radio = document.createElement('input');
      radio.type = 'radio';
      radio.name = 'labelmap-progress-measure';
      radio.value = measure;
      radio.id = `labelmap-progress-measure-${measure}`;
      radio.className = 'ps-region-progress__radio';
      radio.checked = measure === this.#measure;
      radio.addEventListener('change', () => {
        if (radio.checked) this.#onMeasure(/** @type {RegionMeasure} */ (measure));
      });
      const label = document.createElement('label');
      label.className = 'ps-region-progress__option-label';
      label.htmlFor = radio.id;
      label.textContent = i18next.t(`labelmap:${key}`);
      option.append(radio, label);
      // Out over the map, where it covers nothing of the choice it explains.
      if (measure === 'current') option.append(currentImageryInfo({ placement: 'right' }));
      group.append(option);
      return radio;
    });
    root.prepend(group);
    return radios;
  }

  /**
   * Builds the link shown under "Every neighborhood is fully explored": it chooses "Streets on current imagery",
   * as that radio would, and leaves focus on the radio, which says where the reader now is.
   * @returns {HTMLButtonElement} The button, hidden, after the note.
   */
  #buildSeeCurrent() {
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'ps-region-progress__see-current';
    button.textContent = i18next.t('labelmap:progress-see-current');
    button.hidden = true;
    button.addEventListener('click', () => {
      this.#onMeasure('current');
      this.#radios.find((radio) => radio.value === 'current').focus();
    });
    this.#note.after(button);
    return button;
  }

  /** Orders the neighborhoods by the measure in force. */
  #rank() {
    this.#all = listRegions(this.#regions, this.#measure);
    this.#ranked = this.#all.filter(({ need }) => need !== null);
  }

  /**
   * Marks the row of the neighborhood whose card is open, and brings it into view if the list has scrolled past it.
   * @param {?number} regionId - The neighborhood, or null for none.
   */
  setSelected(regionId) {
    this.#selected = regionId;
    this.#rows().forEach((row) => {
      if (Number(row.dataset.regionId) === regionId) {
        row.setAttribute('aria-current', 'true');
        this.#reveal(row);
      } else {
        row.removeAttribute('aria-current');
      }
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

  /** @returns {boolean} Whether the reader is looking a neighborhood up by name. */
  #finding() {
    return foldName(this.#query) !== '';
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

  /** Binds the list, its "Show all" button and the search field. Delegated, since the rows come and go. */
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
    this.#list.addEventListener('keydown', (event) => this.#stepRows(event));
    this.#list.addEventListener('scroll', () => this.#markScroll(), { passive: true });
    // A list hidden with its view comes back scrolled to the top, and no scroll event says so.
    if (typeof ResizeObserver !== 'undefined') new ResizeObserver(() => this.#markScroll()).observe(this.#list);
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
    this.#input.addEventListener('input', () => this.#search(this.#input.value));
    this.#input.addEventListener('keydown', (event) => {
      // An input method uses these keys to pick or cancel a candidate, and a modifier makes them the caret's.
      if (event.isComposing || RegionProgressPanel.#modified(event)) return;
      if (event.key === 'Escape' && this.#input.value !== '') {
        // This press empties the field and nothing else: it must not also close the card that is open on the map.
        event.preventDefault();
        event.stopPropagation();
        this.#search('');
      } else if (event.key === 'ArrowDown' && this.#rows().length > 0) {
        event.preventDefault();
        this.#rows()[0].focus();
      }
    });
    this.#clear.addEventListener('click', () => {
      this.#search('');
      this.#input.focus();
    });
  }

  /**
   * Arrow keys walk the rows, Home and End jump to the ends: with a hundred rows open, Tab alone would be a
   * hundred presses to the "Show fewer" button under them. Every row stays a tab stop, so nothing is lost to a
   * reader who never finds the arrows.
   * @param {KeyboardEvent} event - A key press inside the list.
   */
  #stepRows(event) {
    const rows = this.#rows();
    const at = rows.indexOf(/** @type {HTMLButtonElement} */ (this.#rowOf(event)));
    // With a modifier these keys are the browser's (Alt+Home, Ctrl+End).
    if (at === -1 || RegionProgressPanel.#modified(event)) return;
    // Up from the first row is the field the reader came down from, when there is one.
    const above = at === 0 ? (this.#find.hidden ? null : this.#input) : rows[at - 1];
    const targets = new Map([
      ['ArrowDown', rows[at + 1] ?? null], ['ArrowUp', above], ['Home', rows[0]], ['End', rows.at(-1)],
    ]);
    if (!targets.has(event.key)) return;
    // Kept from the browser even at either end, where there is nowhere to go: an arrow key must not scroll the
    // sidebar out from under the list instead.
    event.preventDefault();
    targets.get(event.key)?.focus();
  }

  /**
   * Looks neighborhoods up by name, or goes back to the ranked list for an empty search.
   * @param {string} query - What the reader typed.
   */
  #search(query) {
    this.#query = query;
    if (this.#input.value !== query) this.#input.value = query;
    this.#render();
    // A new set of rows starts at its top, wherever the last one had been scrolled to.
    this.#list.scrollTop = 0;
    this.#markScroll();

    const matches = this.#list.childElementCount;
    // Told once per search, when the field stops being empty: the letters themselves are nobody's business.
    if (this.#finding() && !this.#findLogged) this.#onFind();
    this.#findLogged = this.#finding();
    // Said once the typing stops, not at every letter, and never for a search that has since been emptied.
    window.clearTimeout(this.#announceTimer);
    if (!this.#finding()) {
      this.#announce('');
      return;
    }
    this.#announceTimer = window.setTimeout(() => {
      this.#announce(matches === 0
        ? i18next.t('labelmap:progress-find-none')
        : i18next.t('labelmap:progress-find-count', { count: matches }));
    }, RegionProgressPanel.ANNOUNCE_AFTER_MS);
  }

  /**
   * @returns {string} The translation key of the line under the heading: an invitation to explore, or the news
   *     that nothing is left by the measure in force. On current imagery the invitation speaks of the newest
   *     imagery and not of exploring again, since a street nobody has explored is on that list too.
   */
  #noteKey() {
    const current = this.#measure === 'current';
    if (this.#ranked.length > 0) return current ? 'labelmap:progress-pick-current' : 'labelmap:progress-pick';
    return current ? 'labelmap:progress-none-current' : 'labelmap:progress-none';
  }

  /**
   * Builds the list: the matches while the reader is looking a neighborhood up, else the first few ranked rows, or
   * all of them once expanded.
   */
  #render() {
    const finding = this.#finding();
    let shown = this.#expanded ? this.#ranked : this.#ranked.slice(0, RegionProgressPanel.COLLAPSED_ROWS);
    if (finding) shown = findRegions(this.#all, this.#query);
    this.#list.replaceChildren(...shown.map((listed) => this.#row(listed)));
    this.#list.hidden = shown.length === 0;
    // More than the collapsed rows only ever shows inside the box that scrolls.
    this.#list.classList.toggle('ps-region-progress__list--scroll', finding || this.#expanded);
    this.#note.textContent = i18next.t(this.#noteKey());
    // Only where it leads somewhere: every neighborhood explored, and some of it on older imagery.
    this.#seeCurrent.hidden = !(this.#measure === 'explored' && this.#ranked.length === 0
      && this.#regions.some((props) => needOf(props, 'current') !== null));

    this.#find.hidden = this.#all.length <= RegionProgressPanel.FIND_ABOVE;
    this.#clear.hidden = this.#input.value === '';
    this.#empty.hidden = !(finding && shown.length === 0);

    // While a search is showing, "Show all" has nothing to say: the rows are the matches, however many.
    const extra = this.#ranked.length > RegionProgressPanel.COLLAPSED_ROWS;
    this.#more.hidden = !extra || finding;
    this.#more.setAttribute('aria-expanded', String(this.#expanded));
    this.#more.textContent = this.#expanded
      ? i18next.t('labelmap:progress-show-fewer')
      : i18next.t('labelmap:progress-show-all', { total: this.#ranked.length });
    this.setSelected(this.#selected);
    this.#markScroll();
  }

  /**
   * Says on the list whether rows are out of sight above or below, which the stylesheet draws as a fade at that
   * edge: the sign that the box scrolls, on a system that hides its scrollbars until they are used.
   */
  #markScroll() {
    const { scrollTop, scrollHeight, clientHeight } = this.#list;
    this.#list.toggleAttribute('data-more-above', scrollTop > 1);
    this.#list.toggleAttribute('data-more-below', scrollTop + clientHeight < scrollHeight - 1);
  }

  /**
   * Scrolls the list, and only the list, far enough to show a row. Not `scrollIntoView`, which would also scroll
   * the sidebar and the page to do it.
   * @param {HTMLElement} row - A rendered row.
   */
  #reveal(row) {
    const box = this.#list.getBoundingClientRect();
    const at = row.getBoundingClientRect();
    // A row's height in from each edge, which is where the fade over rows beyond that edge ends: a row under the
    // fade is as good as out of view.
    const clear = at.bottom - at.top;
    const [top, bottom] = [box.top + clear, box.bottom - clear];
    if (at.top < top) this.#list.scrollTop = Math.max(0, this.#list.scrollTop - (top - at.top));
    else if (at.bottom > bottom) this.#list.scrollTop += at.bottom - bottom;
  }

  /**
   * @param {KeyboardEvent} event - A key press.
   * @returns {boolean} Whether a modifier key is held with it.
   */
  static #modified(event) {
    return event.altKey || event.ctrlKey || event.metaKey || event.shiftKey;
  }

  /**
   * One neighborhood as a row: its name, then a bar and its percent by the measure in force. A neighborhood with
   * nothing left, which only a search lists, is a full bar at 100%. The name is set as text, since it is data.
   * @param {ListedRegion} listed - The neighborhood, and why it is listed.
   * @returns {HTMLLIElement}
   */
  #row({ props, need }) {
    const item = document.createElement('li');
    item.innerHTML = `
      <button type="button" class="ps-region-progress__row">
        <span class="ps-region-progress__name"></span>
        <span class="ps-region-progress__track" aria-hidden="true"><span class="ps-region-progress__fill"></span></span>
        <span class="ps-region-progress__percent"></span>
      </button>`;
    const row = item.querySelector('button');
    row.dataset.regionId = String(Number(props.region_id));
    item.querySelector('.ps-region-progress__name').textContent = props.name;
    const fill = /** @type {HTMLElement} */ (item.querySelector('.ps-region-progress__fill'));
    const percent = Number(percentOf(props, this.#measure));
    fill.style.width = `${percent}%`;
    item.querySelector('.ps-region-progress__percent').textContent = percentText(percent);
    row.setAttribute('aria-label', rowName(props, need, this.#measure));
    return item;
  }
}
