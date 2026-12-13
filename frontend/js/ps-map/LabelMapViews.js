/**
 * The Label Map's two views (#6150) and the neighborhood interactions they share.
 *
 * **Labels** is the map as it has always been, with neighborhoods as outlines: hovering an empty part of one names
 * it, and a click there opens its card. **Progress** hides the labels and their filters and shades each neighborhood
 * by how much of it is explored; the sidebar lists the neighborhoods that most need work, and "Shade by" switches
 * between explored ever and explored on the imagery in use now.
 *
 * This class owns the view, the measure and the selected neighborhood, and keeps the pieces in step: the switch and
 * its count, `RegionProgressLayer` (the map), `RegionProgressPanel` (the list), `RegionCard` and the legend. It is
 * built as soon as the neighborhoods load, which is long before a big city's streets and labels do; `attachFilter`
 * then hands it the sidebar's filter, through which it hides the label layers and swaps each view's street rows.
 *
 * The views, their street defaults and the measures all come from the server-rendered sidebar (`LabelMapView` and
 * `RegionProgressMeasure` on the backend), so none is declared here.
 *
 * URL: `view` and `measure` when they are not the defaults, and `regionId` while a neighborhood is selected in the
 * Progress view, written with `replaceState`. In the Labels view `regionId` keeps its older meaning, a neighborhood
 * to frame on load: one that arrived on the link is left alone there, and none is written.
 */

import i18next from 'i18next';
import { util } from '../common/utilities.js';
import '../common/urlQuery.js';
import { RegionCard } from './RegionCard.js';
import { RegionProgressLayer } from './RegionProgressLayer.js';
import { RegionProgressLegend } from './RegionProgressLegend.js';
import { RegionProgressPanel } from './RegionProgressPanel.js';
import { anyOutdated, hasStreets } from './regionProgress.js';
import { percentText, tooltipText } from './regionProgressText.js';
import '../../css/components/ps-segmented.css';

/** @typedef {import('./regionProgress.js').ProgressMeasure} ProgressMeasure */
/** @typedef {import('./regionProgress.js').RegionProgressProps} RegionProgressProps */
/** @typedef {import('./MapSidebarFilter.js').MapSidebarFilter} MapSidebarFilter */
/** @typedef {import('./MapSidebarUrlSync.js').MapSidebarUrlSync} MapSidebarUrlSync */

export class LabelMapViews {
  /** The view that shades neighborhoods; the other name the page uses is whatever else the backend renders. */
  static PROGRESS = 'progress';
  /** The drawer covers the map below this width, so choosing a neighborhood from the list has to close it. */
  static NARROW_QUERY = '(width <= 600px)';
  /** Room kept between the card and the sidebar when the map is nudged to uncover it. */
  static CARD_CLEARANCE_PX = 12;

  #map;
  #sidebar;
  #onViewChange;
  /** @type {Record<string, {defaultStreets: string[], streetsFromZoom: number}>} */
  #viewDefaults;
  #view;
  #defaultView;
  /** @type {ProgressMeasure[]} */
  #measures;
  /** @type {ProgressMeasure} */
  #measure;
  /** @type {ProgressMeasure} */
  #defaultMeasure;
  /** @type {Map<number, RegionProgressProps>} */
  #regions;
  #layer;
  #panel;
  #card;
  #legend;
  #legendShown = false;
  /** @type {?MapSidebarFilter} */
  #filter = null;
  /** @type {?MapSidebarUrlSync} */
  #urlSync = null;
  /** Each view's street rows as the reader left them, so coming back to a view finds it as it was. */
  #streetMemory = {};
  /** @type {?number} */
  #selected = null;
  /** The row to hand focus back to when a card opened from the list is closed from inside it. */
  #openedFromList = false;
  /** Whether the URL's `regionId` is this class's selection, and so its to remove, or one the link arrived with. */
  #ownsRegionParam = false;
  /** Counts selections, so a card waiting on the map's flight knows when something newer has replaced it. */
  #selectionCount = 0;

  /**
   * @param {mapboxgl.Map} map - The map, with the neighborhoods already on it.
   * @param {object} options
   * @param {HTMLElement} options.sidebar - The filter sidebar, carrying `data-map-view` and `data-map-views`.
   * @param {GeoJSON.FeatureCollection} options.regions - The neighborhoods, completion numbers merged on.
   * @param {string} options.mapName - The map's HTML id, which names the module in the card's log entry.
   * @param {(e: mapboxgl.MapMouseEvent) => boolean} options.claims - True when a label or street is under the
   *     pointer and owns it.
   * @param {(view: string) => void} [options.onViewChange] - Called after a switch, for what the page itself
   *     shows per view (the download control, the label loader).
   */
  constructor(map, { sidebar, regions, mapName, claims, onViewChange = () => {} }) {
    this.#map = map;
    this.#sidebar = sidebar;
    this.#onViewChange = onViewChange;
    this.#viewDefaults = JSON.parse(sidebar.dataset.mapViews);
    this.#view = sidebar.dataset.mapView;
    this.#defaultView = this.#viewRadios().find((radio) => radio.dataset.default === 'true')?.value ?? this.#view;
    this.#regions = new Map(regions.features.map((f) => (
      [f.properties.region_id, /** @type {RegionProgressProps} */ (f.properties)])));

    const measureRadios = /** @type {HTMLInputElement[]} */ (
      Array.from(sidebar.querySelectorAll('input[name="labelmap-measure"]')));
    const allMeasures = measureRadios.map((radio) => ({ name: radio.value, rateField: radio.dataset.rateField }));
    this.#defaultMeasure = allMeasures[measureRadios.findIndex((radio) => radio.dataset.default === 'true')];
    // Where no explored street needs a re-audit the measures are one number: no switch, and the default throughout.
    const props = [...this.#regions.values()];
    const measuresDiffer = anyOutdated(props);
    this.#measures = measuresDiffer ? allMeasures : [this.#defaultMeasure];
    const checked = allMeasures[measureRadios.findIndex((radio) => radio.checked)];
    this.#measure = measuresDiffer ? checked : this.#defaultMeasure;

    this.#layer = new RegionProgressLayer(map, {
      regions,
      measures: allMeasures,
      measure: this.#measure,
      percentText,
      claims,
      onHover: (regionId) => this.#onMapHover(regionId),
      onSelect: (regionId, at, cause) => this.#onMapClick(regionId, at, cause),
      tooltipText: (regionId) => tooltipText(this.#regions.get(regionId), this.#shownMeasure()),
    });
    this.#panel = new RegionProgressPanel(sidebar.querySelector('.ps-region-progress'), {
      regions: props,
      measures: allMeasures,
      measure: this.#measure,
      showMeasures: measuresDiffer,
      onSelect: (regionId, { keyboard }) => this.#selectFromList(regionId, keyboard),
      onHover: (regionId) => this.#layer.setHovered(regionId),
      onMeasure: (measure) => this.#setMeasure(measure),
      onShowAll: (expanded) => this.#log(`Click_module=LabelMapProgress_ShowAll_expanded=${expanded}`),
      announce: (message) => this.#announce(message),
    });
    this.#card = new RegionCard(map, {
      mapName,
      explored: this.#defaultMeasure,
      measures: this.#measures,
      onClose: (regionId, via) => this.#closeCard(via),
    });
    this.#legend = new RegionProgressLegend(this.#measure);

    this.#viewRadios().forEach((radio) => {
      radio.addEventListener('change', () => {
        if (!radio.checked) return;
        this.#log(`Click_module=MapSidebar_View_view=${radio.value}`);
        this.#setView(radio.value);
        this.#announce(i18next.t(`labelmap:view-announce-${radio.value}`));
      });
    });
    // Escape with focus anywhere but inside the card, which answers its own: the map, a list row, the page.
    document.addEventListener('keydown', (event) => {
      if (event.key !== 'Escape' || this.#selected === null || event.defaultPrevented) return;
      if (document.querySelector('dialog[open]') || this.#keepsEscape(event.target)) return;
      this.#closeCard('keyboard');
    });

    this.#syncCount();
    this.#applyView();
    this.#restoreSelection();
    // The switch takes a keyboard before this class exists to hear it; the radio then says what the reader chose.
    const chosen = this.#viewRadios().find((radio) => radio.checked)?.value;
    if (chosen && chosen !== this.#view) this.#setView(chosen);
  }

  /** @returns {string} The view now showing. */
  view() {
    return this.#view;
  }

  /** @returns {boolean} Whether the Progress view is showing. */
  isProgress() {
    return this.#view === LabelMapViews.PROGRESS;
  }

  /**
   * @returns {ProgressMeasure} The measure the tooltip and the card speak in: the one the map is shaded by, and in
   *     the Labels view, where nothing is shaded, the default.
   */
  #shownMeasure() {
    return this.isProgress() ? this.#measure : this.#defaultMeasure;
  }

  /**
   * Hands over the sidebar's filter once it exists: from here on a view switch also hides or shows the label layers
   * and swaps the street rows. Applies the current view to it at once.
   * @param {MapSidebarFilter} filter - The sidebar filter.
   */
  attachFilter(filter) {
    this.#filter = filter;
    filter.setLabelLayersHidden(this.isProgress());
    filter.useStreetDefaults(this.#viewDefaults[this.#view]);
    // The streets and labels were added after the percent labels, and so above them.
    this.#layer.raise();
  }

  /**
   * Hands over the URL sync, built after the filter: a view switch changes which of its params belong in the URL.
   * @param {MapSidebarUrlSync} urlSync - The URL sync.
   */
  attachUrlSync(urlSync) {
    this.#urlSync = urlSync;
  }

  /** @returns {HTMLInputElement[]} The view switch's radios. */
  #viewRadios() {
    return Array.from(this.#sidebar.querySelectorAll('input[name="labelmap-view"]'));
  }

  /**
   * Says a sentence to a screen reader without moving focus, through the live region beside the switch.
   * @param {string} message - The sentence.
   */
  #announce(message) {
    this.#sidebar.querySelector('#labelmap-view-status').textContent = message;
  }

  /**
   * @param {EventTarget} target - Where a key was pressed.
   * @returns {boolean} Whether it is somewhere with its own use for Escape: a field, a select, the address search
   *     and its suggestions, the download panel.
   */
  #keepsEscape(target) {
    return target instanceof Element && Boolean(target.closest(
      'input:not([type="radio"], [type="checkbox"]), textarea, select, #labelmap-search-box, .map-download-control'));
  }

  /**
   * Switches views.
   * @param {string} view - The view to show.
   */
  #setView(view) {
    if (view === this.#view) return;
    if (this.#filter) this.#streetMemory[this.#view] = this.#filter.streetMemory();
    this.#view = view;
    this.#applyView();
    this.#card.update(this.#shownMeasure());
    if (this.#filter) {
      this.#filter.setLabelLayersHidden(this.isProgress());
      this.#filter.useStreetDefaults(this.#viewDefaults[view], this.#streetMemory[view] ?? null);
    }
    this.#onViewChange(view);
    this.#writeUrl();
    // What the filter's own params say depends on the view: the label filters stay out of a Progress link.
    this.#urlSync?.scheduleWrite();
  }

  /** Shows the current view everywhere but the filter: the sidebar's sections, the map's shading, the legend. */
  #applyView() {
    // The stylesheet hides the other view's sections off this one attribute, so they also leave the tab order.
    this.#sidebar.dataset.mapView = this.#view;
    this.#layer.setView(this.isProgress() ? 'progress' : 'labels');
    if (this.isProgress() && !this.#legendShown) this.#map.addControl(this.#legend, 'top-right');
    if (!this.isProgress() && this.#legendShown) this.#map.removeControl(this.#legend);
    this.#legendShown = this.isProgress();
    this.#markLegend();
  }

  /**
   * Shades, sorts and titles by another measure.
   * @param {ProgressMeasure} measure - The measure the reader chose.
   */
  #setMeasure(measure) {
    if (measure.name === this.#measure.name) return;
    this.#measure = measure;
    this.#log(`Click_module=LabelMapProgress_Measure_measure=${measure.name}`);
    this.#layer.setMeasure(measure);
    this.#panel.setMeasure(measure);
    this.#legend.setMeasure(measure);
    this.#syncCount();
    this.#markLegend();
    this.#card.update(measure);
    this.#writeUrl();
    // The list was re-sorted and may have changed length, away from where a screen reader's attention is.
    const count = this.#panel.count();
    this.#announce(count === 0
      ? i18next.t(`labelmap:progress-none-${measure.name}`)
      : i18next.t(`labelmap:view-count-${measure.name}`, { count }));
  }

  /**
   * Writes the count on the switch: how many neighborhoods still need work under the measure in force, which is the
   * list's length. The number is for the eye; the sentence is what the radio's accessible name ends with.
   */
  #syncCount() {
    const badge = this.#sidebar.querySelector('#labelmap-view-count');
    if (!badge) return;
    const count = this.#panel.count();
    badge.hidden = count === 0;
    const number = new Intl.NumberFormat(i18next.language).format(count);
    badge.querySelector('.ps-segmented__count-number').textContent = `· ${number}`;
    badge.querySelector('.sr-only').textContent = i18next.t(`labelmap:view-count-${this.#measure.name}`, { count });
  }

  /**
   * Puts the legend's caret at a neighborhood's value: the hovered one, else the selected one, else nowhere.
   * @param {?number} [hovered=null] - The neighborhood under the pointer, if any.
   */
  #markLegend(hovered = null) {
    const props = this.#regions.get(hovered ?? this.#selected);
    this.#legend.mark(props && hasStreets(props) ? props[this.#measure.rateField] : null);
  }

  /**
   * The pointer moved onto a neighborhood on the map, or off them all.
   * @param {?number} regionId - The neighborhood, or null.
   */
  #onMapHover(regionId) {
    this.#panel.setHovered(regionId);
    this.#markLegend(regionId);
  }

  /**
   * A click on the map.
   * @param {?number} regionId - The neighborhood clicked, or null.
   * @param {?mapboxgl.LngLat} at - Where.
   * @param {'region'|'claimed'|'map'} cause - What the click landed on.
   */
  #onMapClick(regionId, at, cause) {
    if (cause === 'region') {
      this.#openedFromList = false;
      this.#log(`Click_module=LabelMapProgress_Region_regionId=${regionId}_source=map_view=${this.#view}`);
      this.#select(regionId, at, { focus: false });
    } else if (this.#selected !== null) {
      // A click on a label or street opens that thing's own card or popup; this one makes way without a word.
      if (cause === 'map') this.#log(`Click_module=LabelMapProgress_CardClose_regionId=${this.#selected}_via=map`);
      this.#deselect();
    }
  }

  /**
   * A row of the list was activated: frame the neighborhood, then open its card with focus inside it.
   * @param {number} regionId - The neighborhood.
   * @param {boolean} keyboard - Whether Enter or Space did it, which jumps the map instead of flying it.
   */
  #selectFromList(regionId, keyboard) {
    this.#log(`Click_module=LabelMapProgress_Region_regionId=${regionId}_source=list_view=${this.#view}`);
    this.#openedFromList = true;
    const narrow = window.matchMedia(LabelMapViews.NARROW_QUERY).matches;
    // On a phone the drawer covers the map the card opens on.
    if (narrow) /** @type {?HTMLElement} */ (this.#sidebar.querySelector('#filter-sidebar-close'))?.click();
    const animate = !keyboard && !window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    const flying = this.#layer.frame(regionId, { animate }) && animate;
    // Focus follows a keyboard into the card always, since closing the drawer has just hidden the row it was on;
    // a pointer's only where the list it came from is still on screen to come back to.
    const asked = ++this.#selectionCount;
    const open = () => {
      // The reader picked something else, or closed the card, while the map was still on its way here.
      if (asked === this.#selectionCount) this.#select(regionId, null, { focus: keyboard || !narrow });
    };
    if (flying) this.#map.once('moveend', open);
    else open();
  }

  /**
   * Selects a neighborhood and opens its card.
   * @param {number} regionId - The neighborhood.
   * @param {?mapboxgl.LngLat} at - Where to anchor the card; null for the neighborhood's own anchor.
   * @param {object} options
   * @param {boolean} options.focus - Whether focus moves into the card.
   */
  #select(regionId, at, { focus }) {
    const anchor = at ?? this.#layer.anchorOf(regionId);
    // A neighborhood with no shape has nowhere on the map for a card to stand.
    if (!anchor) return;
    this.#selectionCount += 1;
    this.#selected = regionId;
    this.#layer.setSelected(regionId);
    this.#panel.setSelected(regionId);
    this.#markLegend();
    this.#card.open(this.#regions.get(regionId), anchor, { measure: this.#shownMeasure(), focus });
    this.#uncoverCard();
    this.#writeUrl();
  }

  /**
   * Nudges the map so the card clears the sidebar. Mapbox flips a popup away from the canvas's edges, but the
   * sidebar lies over the canvas, and a card under it could not be read or reached (WCAG 2.4.11).
   */
  #uncoverCard() {
    const card = this.#card.element()?.closest('.mapboxgl-popup');
    if (!card || this.#sidebar.classList.contains('filter-sidebar--hidden')) return;
    const overlap = this.#sidebar.getBoundingClientRect().right - card.getBoundingClientRect().left;
    if (overlap <= -LabelMapViews.CARD_CLEARANCE_PX) return;
    this.#map.panBy([-(overlap + LabelMapViews.CARD_CLEARANCE_PX), 0], { duration: 200 });
  }

  /** Clears the selection and closes its card. */
  #deselect() {
    this.#selectionCount += 1;
    this.#selected = null;
    this.#card.close();
    this.#layer.setSelected(null);
    this.#panel.setSelected(null);
    this.#markLegend();
    this.#writeUrl();
  }

  /**
   * The reader closed the card. Focus goes back to the row that opened it, and only when it was inside the card: a
   * card opened and closed with a pointer never moves focus.
   * @param {'button'|'keyboard'} via - The close button, or Escape.
   */
  #closeCard(via) {
    const regionId = this.#selected;
    if (regionId === null) return;
    const hadFocus = this.#card.hasFocus();
    this.#log(via === 'keyboard'
      ? `KeyboardShortcut_module=LabelMapProgress_CardClose_regionId=${regionId}`
      : `Click_module=LabelMapProgress_CardClose_regionId=${regionId}_via=button`);
    this.#deselect();
    if (hadFocus && !(this.#openedFromList && this.#panel.focusRow(regionId))) this.#map.getCanvas().focus();
  }

  /**
   * Reopens the neighborhood a Progress link names. The Labels view leaves `regionId` to the page, which frames it
   * as it always has.
   */
  #restoreSelection() {
    if (!this.isProgress()) return;
    const params = new URLSearchParams(window.location.search);
    // Read as a number only when there is one: a missing param would otherwise read as neighborhood 0.
    const regionId = params.get('regionId') ? Number(params.get('regionId')) : NaN;
    if (!this.#regions.has(regionId)) return;
    // An explicit viewport in the link wins over the framing, as it does for every other deep link (#4696).
    if (!params.has('lat') || !params.has('lng')) this.#layer.frame(regionId, { animate: false });
    this.#select(regionId, null, { focus: false });
  }

  /** Rewrites this class's URL params, and nothing else in the URL. */
  #writeUrl() {
    const url = new URL(window.location.href);
    const set = (name, value) => (value === null ? url.searchParams.delete(name) : url.searchParams.set(name, value));
    set('view', this.#view === this.#defaultView ? null : this.#view);
    set('measure', this.isProgress() && this.#measure.name !== this.#defaultMeasure.name ? this.#measure.name : null);
    if (this.isProgress() || this.#ownsRegionParam) {
      this.#ownsRegionParam = this.isProgress() && this.#selected !== null;
      set('regionId', this.#ownsRegionParam ? String(this.#selected) : null);
    }
    util.url.replaceQuery(url);
  }

  /** @param {string} activity - The activity string to log. */
  #log(activity) {
    window.logWebpageActivity?.(activity);
  }
}
