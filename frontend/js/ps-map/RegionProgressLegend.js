/**
 * The Progress view's key (#6150), a Mapbox control above the zoom buttons: the ramp between 0% and 100% explored,
 * a caret at the hovered or selected neighborhood's value, and under the ramp the one choice about what it counts,
 * "Only count current imagery". It reuses the AccessScore legend's stylesheet, so the two maps' keys read as one
 * family.
 *
 * The checkbox sits here, beside the colors it changes, and not in the sidebar: it changes what the shading means,
 * so the title over the ramp changes with it. The class only reports the choice; `LabelMapViews` applies it to the
 * map, the list and the card.
 *
 * The key follows the map through the zoom handoff (`HANDOFF_ZOOM`): as the neighborhoods' shading thins to a tint
 * the ramp thins with it, and once the streets have taken over a line under it says so. The key then looks like
 * the map beside it at every zoom.
 *
 * The ramp is one picture with one name (`role="img"`): a gradient has no parts to read, and the same numbers are
 * text in the sidebar list and on every neighborhood.
 */

import i18next from 'i18next';
import { currentImageryInfo } from './currentImageryInfo.js';
import { handoffAt } from './regionProgress.js';
import { percentText } from './regionProgressText.js';
import '../../css/components/ps-map-legend.css';
import '../../css/components/ps-region-progress.css';

/** @typedef {import('./regionProgress.js').RegionMeasure} RegionMeasure */

export class RegionProgressLegend {
  static #CHECK_ID = 'ps-region-legend-current';

  #map = null;
  #root = null;
  #key = null;
  #title = null;
  #caret = null;
  #note = null;
  #check = null;
  /** @type {RegionMeasure} */
  #measure;
  #onMeasure;
  #onZoom = () => this.#follow();

  /**
   * @param {object} [options]
   * @param {RegionMeasure} [options.measure='explored'] - What the map counts when the legend first shows.
   * @param {(measure: RegionMeasure) => void} [options.onMeasure] - The reader ticked or cleared "Only count
   *     current imagery".
   */
  constructor({ measure = 'explored', onMeasure = () => {} } = {}) {
    this.#measure = measure;
    this.#onMeasure = onMeasure;
  }

  /**
   * Mapbox `IControl` hook: builds the legend's DOM and starts following the map's zoom.
   * @param {mapboxgl.Map} map - The map the control is added to.
   * @returns {HTMLElement} The control's root, which Mapbox places in the chosen corner.
   */
  onAdd(map) {
    const root = document.createElement('div');
    root.className = 'mapboxgl-ctrl ps-map-legend ps-region-legend';
    root.innerHTML = `
      <div class="ps-region-legend__key" role="img">
        <div class="ps-map-legend__title"></div>
        <div class="ps-map-legend__row">
          <span class="ps-map-legend__end"></span>
          <span class="ps-map-legend__bar"><span class="ps-map-legend__caret" hidden></span></span>
          <span class="ps-map-legend__end"></span>
        </div>
      </div>
      <div class="ps-region-legend__option">
        <input type="checkbox" class="ps-region-legend__check" id="${RegionProgressLegend.#CHECK_ID}">
        <label class="ps-region-legend__check-label" for="${RegionProgressLegend.#CHECK_ID}"></label>
      </div>
      <div class="ps-region-legend__note" aria-hidden="true" hidden></div>`;
    const [low, high] = root.querySelectorAll('.ps-map-legend__end');
    low.textContent = percentText(0);
    high.textContent = percentText(100);
    this.#key = root.querySelector('.ps-region-legend__key');
    this.#title = root.querySelector('.ps-map-legend__title');
    // Said by the key's own name once the map is zoomed in, so the visible line would only be a second telling.
    this.#note = root.querySelector('.ps-region-legend__note');
    this.#note.textContent = i18next.t('labelmap:progress-legend-zoomed');
    this.#check = root.querySelector('.ps-region-legend__check');
    this.#check.checked = this.#measure === 'current';
    this.#check.addEventListener('change', () => {
      this.#measure = this.#check.checked ? 'current' : 'explored';
      this.#describe();
      this.#onMeasure(this.#measure);
    });
    root.querySelector('.ps-region-legend__check-label').textContent = i18next.t('labelmap:progress-current-only');
    // Beside the label, not inside it: a press on the "i" must not also tick the box. Its explanation opens
    // downward, clear of the title, the ramp and the checkbox it is explaining.
    root.querySelector('.ps-region-legend__option').append(currentImageryInfo({ placement: 'bottom' }));
    this.#root = root;
    this.#caret = root.querySelector('.ps-map-legend__caret');
    this.#map = map;
    map.on('zoom', this.#onZoom);
    this.#follow();
    return root;
  }

  /** Mapbox `IControl` hook. */
  onRemove() {
    this.#map?.off('zoom', this.#onZoom);
    this.#root?.remove();
    this.#map = null;
    this.#root = null;
    this.#key = null;
    this.#title = null;
    this.#caret = null;
    this.#note = null;
    this.#check = null;
  }

  /** Thins the ramp as the map's shading thins, and says so in words once the streets have taken over. */
  #follow() {
    this.#root.style.setProperty('--region-handoff', handoffAt(this.#map.getZoom()).toFixed(2));
    this.#describe();
  }

  /** Words the key for what it counts and for the zoom: its title, its name, and the line under it. */
  #describe() {
    const zoomedIn = handoffAt(this.#map.getZoom()) >= 1;
    const current = this.#measure === 'current';
    this.#title.textContent = i18next.t(current ? 'labelmap:progress-legend-current' : 'labelmap:progress-legend');
    this.#note.hidden = !zoomedIn;
    this.#key.setAttribute('aria-label', [
      i18next.t(current
        ? 'labelmap:progress-legend-description-current'
        : 'labelmap:progress-legend-description'),
      ...(zoomedIn ? [i18next.t('labelmap:progress-legend-zoomed')] : []),
    ].join(' '));
  }

  /**
   * Moves the caret to a neighborhood's value, or hides it.
   * @param {?number} percent - A whole percent from 0 to 100, or null for none.
   */
  mark(percent) {
    if (!this.#caret) return;
    const show = typeof percent === 'number' && Number.isFinite(percent);
    this.#caret.hidden = !show;
    if (show) this.#caret.style.left = `${Math.min(100, Math.max(0, percent))}%`;
  }
}
