/**
 * The Progress view's key (#6150), a Mapbox control beside the zoom buttons: the ramp between 0% and 100% explored,
 * and a caret at the hovered or selected neighborhood's value. It reuses the AccessScore legend's stylesheet, so the
 * two maps' keys read as one family.
 *
 * The key follows the map through the zoom handoff (`HANDOFF_ZOOM`): as the neighborhoods' shading thins to a tint
 * the ramp thins with it, and once the streets have taken over a line under it says so. The key then looks like
 * the map beside it at every zoom.
 *
 * One picture with one name (`role="img"`): a gradient has no parts to read, and the same numbers are text in the
 * sidebar list and on every neighborhood.
 */

import i18next from 'i18next';
import { handoffAt } from './regionProgress.js';
import { percentText } from './regionProgressText.js';
import '../../css/components/ps-map-legend.css';
import '../../css/components/ps-region-progress.css';

export class RegionProgressLegend {
  #map = null;
  #root = null;
  #caret = null;
  #note = null;
  #onZoom = () => this.#follow();

  /**
   * Mapbox `IControl` hook: builds the legend's DOM and starts following the map's zoom.
   * @param {mapboxgl.Map} map - The map the control is added to.
   * @returns {HTMLElement} The control's root, which Mapbox places in the chosen corner.
   */
  onAdd(map) {
    const root = document.createElement('div');
    root.className = 'mapboxgl-ctrl ps-map-legend ps-region-legend';
    root.setAttribute('role', 'img');
    root.innerHTML = `
      <div class="ps-map-legend__title"></div>
      <div class="ps-map-legend__row">
        <span class="ps-map-legend__end"></span>
        <span class="ps-map-legend__bar"><span class="ps-map-legend__caret" hidden></span></span>
        <span class="ps-map-legend__end"></span>
      </div>
      <div class="ps-region-legend__note" hidden></div>`;
    const [low, high] = root.querySelectorAll('.ps-map-legend__end');
    low.textContent = percentText(0);
    high.textContent = percentText(100);
    root.querySelector('.ps-map-legend__title').textContent = i18next.t('labelmap:progress-legend');
    this.#note = root.querySelector('.ps-region-legend__note');
    this.#note.textContent = i18next.t('labelmap:progress-legend-zoomed');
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
    this.#caret = null;
    this.#note = null;
  }

  /** Thins the ramp as the map's shading thins, and says so in words once the streets have taken over. */
  #follow() {
    const handoff = handoffAt(this.#map.getZoom());
    const zoomedIn = handoff >= 1;
    this.#root.style.setProperty('--region-handoff', handoff.toFixed(2));
    this.#note.hidden = !zoomedIn;
    this.#root.setAttribute('aria-label', [
      i18next.t('labelmap:progress-legend-description'),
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
