/**
 * The Progress view's key (#6150), a Mapbox control beside the zoom buttons: the ramp between 0% and 100%, titled
 * with the measure in force, and a caret at the hovered or selected neighborhood's value. It reuses the AccessScore
 * legend's stylesheet, so the two maps' keys read as one family.
 *
 * One picture with one name (`role="img"`): a gradient has no parts to read, and the same numbers are text in the
 * sidebar list and on every neighborhood.
 */

import i18next from 'i18next';
import { percentText } from './regionProgressText.js';
import '../../css/components/ps-map-legend.css';
import '../../css/components/ps-region-progress.css';

/** @typedef {import('./regionProgress.js').ProgressMeasure} ProgressMeasure */

export class RegionProgressLegend {
  #measure;
  #root = null;
  #title = null;
  #caret = null;

  /**
   * @param {ProgressMeasure} measure - The measure the legend opens on.
   */
  constructor(measure) {
    this.#measure = measure;
  }

  /**
   * Mapbox `IControl` hook: builds the legend's DOM.
   * @returns {HTMLElement} The control's root, which Mapbox places in the chosen corner.
   */
  onAdd() {
    const root = document.createElement('div');
    root.className = 'mapboxgl-ctrl ps-map-legend ps-region-legend';
    root.setAttribute('role', 'img');
    root.innerHTML = `
      <div class="ps-map-legend__title"></div>
      <div class="ps-map-legend__row">
        <span class="ps-map-legend__end"></span>
        <span class="ps-map-legend__bar"><span class="ps-map-legend__caret" hidden></span></span>
        <span class="ps-map-legend__end"></span>
      </div>`;
    const [low, high] = root.querySelectorAll('.ps-map-legend__end');
    low.textContent = percentText(0);
    high.textContent = percentText(1);
    this.#root = root;
    this.#title = root.querySelector('.ps-map-legend__title');
    this.#caret = root.querySelector('.ps-map-legend__caret');
    this.setMeasure(this.#measure);
    return root;
  }

  /** Mapbox `IControl` hook. */
  onRemove() {
    this.#root?.remove();
    this.#root = null;
    this.#title = null;
    this.#caret = null;
  }

  /**
   * Retitles the legend. The ramp itself is the same for every measure; only what it counts changes.
   * @param {ProgressMeasure} measure - The measure now in force.
   */
  setMeasure(measure) {
    this.#measure = measure;
    if (!this.#root) return;
    this.#title.textContent = i18next.t(`labelmap:progress-legend-${measure.name}`);
    this.#root.setAttribute('aria-label', i18next.t(`labelmap:progress-legend-${measure.name}-description`));
  }

  /**
   * Moves the caret to a neighborhood's value, or hides it.
   * @param {?number} share - A share from 0 to 1, or null for none.
   */
  mark(share) {
    if (!this.#caret) return;
    const show = typeof share === 'number' && Number.isFinite(share);
    this.#caret.hidden = !show;
    if (show) this.#caret.style.left = `${Math.min(100, Math.max(0, share * 100))}%`;
  }
}
