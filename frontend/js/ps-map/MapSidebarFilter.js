/**
 * Applies the shared filter sidebar's state to a Mapbox map.
 *
 * The sidebar itself is FilterSidebar (`common/filter-sidebar/`), which owns the controls and their interaction
 * rules; this class is the map's half of that split. It mirrors the sidebar's state into the `mapData` tracker,
 * rewrites the layer filters, facets the counts, and logs the interaction.
 *
 * Whether the drawer is open is MapSidebarDrawer's, not this class's: that state has to be live from map-ready,
 * and this one can only be built once the label feed has loaded.
 */

import { FilterSidebar } from '../common/filter-sidebar/FilterSidebar.js';
import { emphasizeStreetState, filterLabelLayers, filterStreetLayer, toggleLabelLayer } from './psMapUtilities.js';
/** @typedef {import('../common/filter-sidebar/FilterSidebar.js').FilterSidebarChange} FilterSidebarChange */
/** @typedef {import('./psMapUtilities.js').MapLayerTracker} MapLayerTracker */
/** @typedef {import('../common/filter-sidebar/FilterSidebar.js').SidebarFilterState} SidebarFilterState */

export class MapSidebarFilter {
  /** @type {mapboxgl.Map} */
  #map;
  /** @type {MapLayerTracker} */
  #mapData;
  /** @type {boolean} */
  #highQualityFilter;
  /** @type {HTMLElement} */
  #sidebar;
  /** @type {FilterSidebar} */
  #filters;
  /** @type {boolean} */
  #showsCounts;
  /** @type {boolean} */
  #viewportCounts;
  /** @type {Record<string, boolean>} Last-applied per-type layer visibility, so unchanged layers aren't re-set. */
  #layerVisibility = {};
  /** @type {Map<string, ?HTMLInputElement>} Each label type's checkbox (null when the sidebar omits it). */
  #typeCheckboxes = new Map();
  /** @type {Array<() => void>} */
  #changeCallbacks = [];
  /**
   * @type {?{value: string, default: string, aiPlaced: Record<string, ?boolean>}} The label source the sidebar was
   *   rendered with (#6105), from its `data-label-source`: the value, the default, and which labels each value keeps.
   *   Null on a sidebar without it, which then shows every label as before.
   */
  #sourceConfig = null;
  /** @type {?HTMLSelectElement} The admin's "Placed by" (#6105); absent for everyone else. */
  #sourceSelect = null;
  /** Whether every label layer is off the map whatever the filters say: the Label Map's Progress view (#6150). */
  #labelLayersHidden = false;
  /**
   * The street rows a view starts with and the zoom those untouched defaults are drawn from (#6150); null on a map
   * whose streets are simply what the rows say.
   * @type {?{defaultStreets: string[], streetsFromZoom: number}}
   */
  #streetDefaults = null;
  /** Whether the reader, or a link's `streets=`, has chosen the street rows. A choice is drawn at every zoom. */
  #streetsChosen = false;
  /** The street rows being held back for zoom right now, so a zoom event that changes nothing repaints nothing. */
  #streetsHeldBack = [];

  /**
   * Initializes the sidebar filter, binding all event handlers and enabling controls.
   * @param {mapboxgl.Map} map - The Mapbox map instance.
   * @param {MapLayerTracker} mapData - The layer tracker from CreateMapLayerTracker.
   * @param {object} [options] - Configuration options.
   * @param {boolean} [options.highQualityFilter=true] - Whether to apply the high-quality user filter.
   * @param {boolean} [options.viewportCounts=false] - Count only labels inside the current viewport. For pages
   *     with viewport-scoped label loading (#5002), where the loaded set is padded beyond the view: the counts
   *     then mean "in the current view" and agree with a view-scoped download. The host page is responsible for
   *     calling refresh() when the data or the viewport changes.
   */
  constructor(map, mapData, { highQualityFilter = true, viewportCounts = false } = {}) {
    this.#map = map;
    this.#mapData = mapData;
    this.#highQualityFilter = highQualityFilter;
    this.#viewportCounts = viewportCounts;
    this.#sidebar = document.getElementById('filter-sidebar');
    this.#showsCounts = this.#sidebar.querySelector('.filter-sidebar__count') !== null;

    this.#filters = new FilterSidebar(this.#sidebar, {
      onChange: (change) => this.#onFilterChange(change),
      onSectionToggle: ({ section, expanded }) => {
        this.#logActivity(`Click_module=MapSidebar_Section${expanded ? 'Expand' : 'Collapse'}_section=${section}`);
      },
    });

    for (const labelType of Object.keys(this.#mapData.layerNames)) {
      this.#layerVisibility[labelType] = true;
      this.#typeCheckboxes.set(labelType, this.#sidebar.querySelector(`#${labelType}-checkbox`));
    }

    this.#filters.enable();
    this.#initSource();

    // Sync the streets layer visibility with the initial checkbox state (the streets layer starts hidden).
    this.#applyStreets();
    this.#bindStreetRowEmphasis();
    this.#updateCounts();
  }

  /**
   * Takes every label layer off the map, or puts back the ones the filters show. For the Label Map's Progress view
   * (#6150), which is about neighborhoods: the filters keep their state while hidden and apply again on return.
   * @param {boolean} hidden - Whether the label layers should be off the map.
   */
  setLabelLayersHidden(hidden) {
    if (hidden === this.#labelLayersHidden) return;
    this.#labelLayersHidden = hidden;
    for (const labelType of Object.keys(this.#mapData.layerNames)) {
      if (!this.#layerVisibility[labelType]) continue;
      toggleLabelLayer(labelType, !hidden, this.#map, this.#mapData);
    }
  }

  /** @returns {boolean} Whether the label layers are off the map whatever the filters say. */
  labelLayersHidden() {
    return this.#labelLayersHidden;
  }

  /**
   * Puts the street rows in a view's starting state (#6150): its default rows checked, drawn only from its zoom up,
   * so a city's whole street network does not bury what the view is about. The first change to a street row, or a
   * `streets=` link, is a choice and is drawn at every zoom from then on.
   *
   * @param {{defaultStreets: string[], streetsFromZoom: number}} defaults - The view's street defaults, from the
   *     backend's `LabelMapView`: checkbox ids, and the zoom their streets appear at.
   * @param {?{streets: string[], chosen: boolean}} [memory=null] - What `streetMemory()` returned when this view
   *     was last left, to come back to it as it was; null for a view's first showing.
   */
  useStreetDefaults(defaults, memory = null) {
    // Only a page with per-view defaults has streets that wait on the zoom, so only it listens for one.
    if (this.#streetDefaults === null) {
      this.#map.on('zoom', () => this.#applyStreets({ onlyIfHeldBackChanged: true }));
    }
    this.#streetDefaults = defaults;
    this.#streetsChosen = memory?.chosen ?? false;
    const on = new Set(memory?.streets ?? defaults.defaultStreets);
    this.#filters.setSection('streets', (value) => on.has(value));
    this.#applyStreets();
  }

  /**
   * @returns {{streets: string[], chosen: boolean}} The street rows as they stand, for `useStreetDefaults` to
   *     restore when the reader comes back to this view.
   */
  streetMemory() {
    return { streets: this.getState().sections.streets ?? [], chosen: this.#streetsChosen };
  }

  /**
   * @returns {?string[]} The checkbox ids of the current view's default street rows, or null on a map with no
   *     per-view defaults, where the rendered markup is the default.
   */
  streetDefaults() {
    return this.#streetDefaults ? [...this.#streetDefaults.defaultStreets] : null;
  }

  /**
   * @returns {boolean} Whether the street rows are a choice, not a view's untouched defaults. Only ever true on a
   *     map with per-view defaults; a link has to carry a choice even when it equals them, or it would reopen
   *     zoom-gated.
   */
  streetsChosen() {
    return this.#streetDefaults !== null && this.#streetsChosen;
  }

  /**
   * Draws the streets the rows ask for, holding a view's untouched defaults back until the map is zoomed in far
   * enough, and says so under the rows while it does.
   * @param {object} [options]
   * @param {boolean} [options.onlyIfHeldBackChanged=false] - Skip the repaint unless what is held back changed: the
   *     zoom handler's case, which fires many times a second.
   */
  #applyStreets({ onlyIfHeldBackChanged = false } = {}) {
    const gated = this.#streetDefaults !== null && !this.#streetsChosen
      && this.#map.getZoom() < this.#streetDefaults.streetsFromZoom;
    const heldBack = gated ? this.#streetDefaults.defaultStreets : [];
    if (onlyIfHeldBackChanged && heldBack.length === this.#streetsHeldBack.length) return;
    this.#streetsHeldBack = heldBack;
    filterStreetLayer(this.#map, heldBack);
    const note = this.#sidebar.querySelector('.filter-sidebar__streets-note');
    if (note) note.hidden = heldBack.length === 0;
  }

  /**
   * Reads the label source the page opened on (#6105) and, for an admin, wires the "Placed by" select.
   *
   * The value-to-`aiPlaced` map comes from the sidebar's `data-label-source`, rendered from the backend enum, so this
   * file declares no source names. A non-default source is applied here, since the server-rendered defaults that let
   * the constructor skip a first pass don't cover it. The select renders disabled like its neighbours and is enabled
   * here, right after them: FilterSidebar only knows checkboxes.
   */
  #initSource() {
    this.#sourceConfig = MapSidebarFilter.#parseSourceConfig(this.#sidebar.dataset.labelSource);
    if (!this.#sourceConfig) return;

    this.#setSourceState(this.#sourceConfig.value);
    if (this.getSource() !== this.getDefaultSource()) this.#applyFilters();

    this.#sourceSelect = this.#sidebar.querySelector('#labelmap-source');
    if (!this.#sourceSelect) return;
    this.#sourceSelect.value = this.getSource();
    this.#sourceSelect.disabled = false;
    this.#sourceSelect.addEventListener('change', () => {
      this.#setSourceState(this.#sourceSelect.value);
      this.#logActivity(`Click_module=MapSidebar_Source_source=${this.getSource()}`);
      this.#applyFilters();
      this.#changeCallbacks.forEach((callback) => callback());
    });
  }

  /**
   * Parses the sidebar's `data-label-source`. The attribute is server-rendered, so a bad one is a bug there: the map
   * then shows every label, as on a sidebar without one, rather than failing to start.
   * @param {string|undefined} raw - The attribute's value.
   * @returns {?{value: string, default: string, aiPlaced: Record<string, ?boolean>}} The config, or null.
   */
  static #parseSourceConfig(raw) {
    if (!raw) return null;
    let config;
    try {
      config = JSON.parse(raw);
    } catch {
      return null;
    }
    const { value, default: fallback, aiPlaced } = config ?? {};
    const valid = typeof value === 'string' && typeof fallback === 'string'
      && aiPlaced !== null && typeof aiPlaced === 'object' && !Array.isArray(aiPlaced)
      && Object.hasOwn(aiPlaced, fallback)
      && Object.values(aiPlaced).every((v) => v === null || typeof v === 'boolean');
    return valid ? config : null;
  }

  /**
   * Mirrors a source into the tracker the layer filter is built from. An unknown name is the default's.
   * @param {string} source - A `LabelSource` name.
   */
  #setSourceState(source) {
    const { aiPlaced, default: fallback } = this.#sourceConfig;
    const known = Object.hasOwn(aiPlaced, source) ? source : fallback;
    this.#mapData.source = known;
    this.#mapData.sourceAiPlaced = aiPlaced[known] ?? null;
  }

  /**
   * Whose labels the map shows (#6105).
   * @returns {?string} A `LabelSource` name, or null on a sidebar that carries no source.
   */
  getSource() {
    return this.#sourceConfig ? this.#mapData.source : null;
  }

  /**
   * The source the map shows when the URL names none; what URL sync leaves out.
   * @returns {?string} A `LabelSource` name, or null on a sidebar that carries no source.
   */
  getDefaultSource() {
    return this.#sourceConfig?.default ?? null;
  }

  /**
   * Thickens a street state's lines on the map while its sidebar row is hovered or focused (#5258).
   *
   * The three states differ only by color and dash pattern, which at a 1px line width is most of a pixel to read a
   * legend by. Pointing at a row swells the streets it stands for, so the mapping is shown rather than described.
   *
   * Pointer and keyboard are tracked separately, not as one "active row": they overlap, and collapsing them means a
   * pointer leaving the panel cancels an emphasis the keyboard still holds. The pointer wins while both are on a row,
   * being the later intent. Focus counts only when it is `:focus-visible`, the same test the sidebar's own CSS makes
   * -- clicking a row focuses its checkbox, so without it a mouse user's click would strand the emphasis on after
   * they moved away.
   *
   * The emphasis is decorative and the row label already names the state, so nothing here needs announcing.
   */
  #bindStreetRowEmphasis() {
    let hovered = null;
    let focused = null;
    const apply = () => emphasizeStreetState(this.#map, hovered ?? focused);

    this.#sidebar.querySelectorAll('[data-filter-section="streets"] .filter-sidebar__item').forEach((row) => {
      const checkboxId = row.querySelector('input[data-filter-type="streets"]')?.id;
      if (!checkboxId) return;
      const streetState = checkboxId.replace('-street', '');

      row.addEventListener('mouseenter', () => {
        hovered = streetState;
        apply();
      });
      row.addEventListener('mouseleave', () => {
        if (hovered === streetState) hovered = null;
        apply();
      });
      row.addEventListener('focusin', (event) => {
        if (!MapSidebarFilter.#isFocusVisible(/** @type {Element} */ (event.target))) return;
        focused = streetState;
        apply();
      });
      row.addEventListener('focusout', () => {
        if (focused === streetState) focused = null;
        apply();
      });
    });
  }

  /**
   * Whether an element is focused in a way the browser would draw a focus ring for.
   * @param {Element} element - The element that just received focus.
   * @returns {boolean} True when it matches `:focus-visible`, or when the engine can't tell us.
   */
  static #isFocusVisible(element) {
    try {
      return element.matches(':focus-visible');
    } catch {
      return true; // An engine without the selector gets the affordance rather than silently losing it.
    }
  }

  /**
   * Registers a callback invoked after a user-driven filter change has been fully applied to the map.
   * Programmatic applyState() calls do not notify, so a subscriber that applies state can't loop back into itself.
   * @param {() => void} callback - The callback to invoke.
   */
  onChange(callback) {
    this.#changeCallbacks.push(callback);
  }

  /**
   * Returns the sidebar's current filter state.
   * @returns {SidebarFilterState}
   */
  getState() {
    return this.#filters.getState();
  }

  /**
   * Returns how many loaded labels the current filters leave visible on the map.
   *
   * Computed on demand (an O(labels) walk) rather than maintained on every filter click, so consumers that only
   * need it occasionally — like the download menu on open — pay for it only then. The spotlighted label's filter
   * bypass is deliberately not counted: it isn't part of the matching data, just a popup affordance.
   *
   * @returns {number} The visible label count across all checked label types.
   */
  getVisibleLabelCount() {
    const bounds = this.#countBounds();
    let total = 0;
    for (const [labelType, features] of Object.entries(this.#mapData.sortedLabels)) {
      if (!this.#typeChecked(labelType)) continue;
      for (const feature of features) {
        if (bounds && !bounds.contains(/** @type {[number, number]} */ (feature.geometry.coordinates))) continue;
        if (this.#passesLabelFilters(labelType, feature.properties)) total += 1;
      }
    }
    return total;
  }

  /**
   * Returns true when the current filters leave a loaded label visible on the map: its type is checked and it
   * passes the quality, severity, tag, and validation filters. The viewport is not consulted — a label just off
   * screen is still a legitimate place to page to — and neither is the spotlight bypass, which is a popup
   * affordance rather than part of the matching data. Backs the popup's prev/next navigator, so the arrows step
   * only among labels the user can see (#5124).
   *
   * @param {string} labelType - The label's type key (e.g. 'CurbRamp').
   * @param {GeoJSON.Feature} feature   - The label's GeoJSON feature.
   * @returns {boolean} Whether the label matches the active filters.
   */
  matchesFilters(labelType, feature) {
    return this.#typeChecked(labelType) && this.#passesLabelFilters(labelType, feature.properties);
  }

  /**
   * Recomputes the faceted counts — the hook for viewport label loading, where the data (a refetch) or the
   * counted area (a pan under viewportCounts) changes without a filter interaction.
   */
  refresh() {
    this.#updateCounts();
  }

  /**
   * Applies a batch of selections (e.g. restored from the URL) to the sidebar controls and the map in one pass.
   * Only the provided sections change; onChange subscribers are not notified.
   *
   * @param {object} [state] - The selections to apply.
   * @param {number[]} [state.severities] - Severities (0=N/A through 3) to enable; others are disabled.
   * @param {string[]} [state.labelTypes] - Label type keys to check; others are unchecked and their tags cleared.
   * @param {string[]} [state.validationOptions] - Validation checkbox ids to check; others are unchecked.
   * @param {Array<{labelType: string, tag: string}>} [state.tags] - Tag pairs to activate on checked label types.
   * @param {string[]} [state.streets] - Street checkbox ids to check; others are unchecked.
   */
  applyState({ severities, labelTypes, validationOptions, tags, streets } = {}) {
    if (severities) {
      const on = new Set(severities);
      this.#filters.setSection(FilterSidebar.SEVERITY, (value) => on.has(Number(value)));
    }
    if (labelTypes) {
      const on = new Set(labelTypes);
      this.#filters.setSection('label-type', (value) => on.has(value), { clearTagsWhenOff: true });
    }
    if (validationOptions) {
      const on = new Set(validationOptions);
      this.#filters.setSection('label-validations', (value) => on.has(value));
    }
    // After labelTypes: applyTags only activates pills on checked types.
    if (tags) this.#filters.applyTags(tags);
    if (streets) {
      const on = new Set(streets);
      this.#filters.setSection('streets', (value) => on.has(value));
      // A link that names its streets has chosen them.
      this.#streetsChosen = true;
      this.#applyStreets();
    }

    // One full pipeline pass regardless of which sections changed — the constructor deliberately skips it (the
    // server-rendered defaults already match the tracker's), so this is where restored non-default state lands.
    this.#applyFilters();
  }

  /**
   * Pushes a sidebar change onto the map: mirror the state into mapData, reapply the layer filters, refresh counts.
   * @param {FilterSidebarChange} change - The change descriptor from FilterSidebar.
   */
  #onFilterChange(change) {
    this.#log(change);

    // Streets are a separate Mapbox layer with its own filter, and they carry no label counts.
    if (change.section === 'streets') {
      this.#streetsChosen = true;
      this.#applyStreets();
    } else {
      this.#applyFilters();
    }
    this.#changeCallbacks.forEach((callback) => callback());
  }

  /** Applies the sidebar's label filters to the map layers and refreshes the counts. */
  #applyFilters() {
    const state = this.getState();
    this.#syncMapData(state);
    this.#syncLayerVisibility(state);
    filterLabelLayers(this.#map, this.#mapData, this.#highQualityFilter);
    this.#updateCounts();
  }

  /**
   * Mirrors the sidebar's state into the mapData tracker that the Mapbox filter expressions are built from.
   * @param {SidebarFilterState} state - The state from FilterSidebar.getState().
   */
  #syncMapData(state) {
    // Each section is mirrored only when the page actually renders it. A section the sidebar omits has no state to
    // report, and treating that as "nothing selected" would filter the map down to nothing — the admin-only control
    // is absent on the public LabelMap, and a host may drop severity for label types that have none.
    if (this.#sidebar.querySelector('.severity-button')) {
      for (const severity of Object.keys(this.#mapData.severities)) {
        this.#mapData.severities[severity] = state.severities.includes(Number(severity));
      }
    }

    const validations = state.sections['label-validations'];
    if (validations) {
      for (const option of ['correct', 'incorrect', 'unsure', 'unvalidated']) {
        this.#mapData[option] = validations.includes(option);
      }
    }

    // Admin-only filter (#4243), rendered on the admin map tab only.
    const adminOnly = state.sections['admin-validation'];
    if (adminOnly) this.#mapData.notAdminValidated = adminOnly.includes('not-admin-validated');

    // Admin-only "Include low-quality users" (#6105), on both label maps' admin blocks.
    const lowQuality = state.sections['admin-quality'];
    if (lowQuality) this.#mapData.lowQualityUsers = lowQuality.includes('include-low-quality');

    for (const [labelType, tags] of Object.entries(state.tags)) {
      const selected = this.#mapData.selectedTags[labelType];
      if (!selected) continue;
      selected.clear();
      tags.forEach((tag) => selected.add(tag));
    }
  }

  /**
   * Shows or hides each label type's layer. Diffed against what's already applied because setting the layout
   * property is a style change, and a batch action like "Only" would otherwise touch all nine layers every click.
   * @param {SidebarFilterState} state - The state from FilterSidebar.getState().
   */
  #syncLayerVisibility(state) {
    const shown = new Set(state.sections['label-type'] ?? []);
    for (const labelType of Object.keys(this.#mapData.layerNames)) {
      const visible = shown.has(labelType);
      if (this.#layerVisibility[labelType] === visible) continue;
      this.#layerVisibility[labelType] = visible;
      // Recorded either way, so the layers come back as the filters left them once they are shown again.
      if (!this.#labelLayersHidden) toggleLabelLayer(labelType, visible, this.#map, this.#mapData);
    }
  }

  /**
   * Recomputes and renders the per-option label counts. No-op on pages that don't render count slots.
   *
   * Counts are faceted: each option's count applies every *other* active filter but ignores its own section's
   * on/off state, so it answers "how many labels would this option contribute if it were enabled" and never
   * zeroes out just because the option itself is unchecked.
   */
  #updateCounts() {
    if (!this.#showsCounts) return;

    const bounds = this.#countBounds();
    const typeCounts = {};
    const validationCounts = { correct: 0, incorrect: 0, unsure: 0, unvalidated: 0 };
    for (const [labelType, features] of Object.entries(this.#mapData.sortedLabels)) {
      const typeChecked = this.#typeChecked(labelType);
      let count = 0;
      for (const feature of features) {
        const props = feature.properties;
        if (bounds && !bounds.contains(/** @type {[number, number]} */ (feature.geometry.coordinates))) continue;
        if (!this.#passesQualityFilters(props)) continue;
        const severityOk = this.#passesSeverity(props);
        const tagsOk = this.#passesTags(labelType, props);
        if (severityOk && tagsOk && this.#mapData[this.#validationCategory(props)]) count += 1;
        if (severityOk && tagsOk && typeChecked) validationCounts[this.#validationCategory(props)] += 1;
      }
      typeCounts[labelType] = count;
    }

    // Street counts are whatever loaded — no label filter narrows a street — so they come straight off the tracker.
    const streets = this.#mapData.streetCounts;
    const streetCounts = streets
      ? {
          'audited-street': streets.audited,
          'outdated-street': streets.outdated,
          'unaudited-street': streets.unaudited,
        }
      : {};

    this.#filters.setCounts({ ...typeCounts, ...validationCounts, ...streetCounts });
  }

  /** @returns {?mapboxgl.LngLatBounds} The current viewport under viewportCounts, else null (no restriction). */
  #countBounds() {
    return this.#viewportCounts ? this.#map.getBounds() : null;
  }

  /**
   * Returns true when the label type's sidebar checkbox is checked. The elements are looked up once at construction
   * (this runs per label inside city-sized scans) but `checked` is read live, so the DOM stays the source of truth.
   *
   * A type the sidebar doesn't render counts as unchecked: every host renders every type the feed can carry, and a
   * host that dropped one would hide its layer on the first filter change anyway (#syncLayerVisibility only shows
   * checked types), so "not pageable" is the state the map converges to.
   *
   * @param {string} labelType - The label type key.
   * @returns {boolean} Whether labels of this type are currently shown.
   */
  #typeChecked(labelType) {
    return this.#typeCheckboxes.get(labelType)?.checked ?? false;
  }

  /**
   * Returns true when a label passes every per-label filter other than its type checkbox: quality, severity,
   * tags, and validation status. The faceted counts can't use this whole (they ignore one axis at a time), so it
   * serves the all-axes consumers: the visible-label count and the popup navigator.
   * @param {string} labelType - The label's type key.
   * @param {Record<string, any>} props     - The label's GeoJSON properties.
   * @returns {boolean} Whether the label survives all four axes.
   */
  #passesLabelFilters(labelType, props) {
    return this.#passesQualityFilters(props) && this.#passesSeverity(props) && this.#passesTags(labelType, props)
      && this.#mapData[this.#validationCategory(props)] === true;
  }

  /**
   * Returns true when the label passes the selected severity toggles (toggle 0 covers labels with no severity).
   * @param {Record<string, any>} props - The label's GeoJSON properties.
   * @returns {boolean} Whether the label's severity is currently enabled.
   */
  #passesSeverity(props) {
    return Boolean(Number.isInteger(props.severity)
      ? this.#mapData.severities[props.severity]
      : this.#mapData.severities[0]);
  }

  /**
   * Returns which validation checkbox a label falls under. Mirrors the Mapbox expressions in filterLabelLayers.
   * @param {Record<string, any>} props - The label's GeoJSON properties.
   * @returns {string} One of 'correct', 'incorrect', 'unsure', 'unvalidated'.
   */
  #validationCategory(props) {
    if (props.correct === true) return 'correct';
    if (props.correct === false) return 'incorrect';
    return props.has_validations ? 'unsure' : 'unvalidated';
  }

  /**
   * Returns true when the label passes the page-level filters: high-quality users, admin validation, and who placed
   * it (#6105). Mirrors the base clauses filterLabelLayers adds, so the counts agree with the map.
   * @param {Record<string, any>} props - The label's GeoJSON properties.
   * @returns {boolean} Whether the label survives the quality/admin/source base filters.
   */
  #passesQualityFilters(props) {
    if (this.#highQualityFilter && !this.#mapData.lowQualityUsers && props.high_quality_user !== true) return false;
    if (this.#mapData.notAdminValidated && props.has_admin_validation !== false) return false;
    const aiPlaced = this.#mapData.sourceAiPlaced;
    // Strict, as the layer filter's `==` is: a label whose feed row lacks ai_generated matches neither source.
    if (aiPlaced !== null && aiPlaced !== undefined && props.ai_generated !== aiPlaced) return false;
    return true;
  }

  /**
   * Returns true when the label matches the active tag filters for its label type (no tags selected = pass).
   * @param {string} labelType - The label type key.
   * @param {Record<string, any>} props - The label's GeoJSON properties.
   * @returns {boolean} Whether the label carries at least one of the selected tags.
   */
  #passesTags(labelType, props) {
    const selected = this.#mapData.selectedTags[labelType];
    if (!selected || selected.size === 0) return true;
    const tags = props.tags ?? [];
    // A plain loop over the Set: this runs per label inside city-sized scans, so no per-call array copy.
    for (const tag of selected) {
      if (tags.includes(tag)) return true;
    }
    return false;
  }

  /**
   * Translates a sidebar change into this page's `Click_module=MapSidebar_*` activity string.
   * @param {FilterSidebarChange} change - The change descriptor from FilterSidebar.
   */
  #log({ kind, section, value, checked, labelType, tag }) {
    const applied = checked ? 'Apply' : 'Unapply';

    if (kind === 'selectAll') {
      this.#logActivity(`Click_module=MapSidebar_${checked ? 'SelectAll' : 'DeselectAll'}_section=${section}`);
    } else if (kind === 'only') {
      this.#logActivity(`Click_module=MapSidebar_Only_section=${section}_value=${value}`);
    } else if (kind === 'tag') {
      this.#logActivity(`Click_module=MapSidebar_Tag${applied}_labelType=${labelType}_tag=${tag}`);
    } else if (section === FilterSidebar.SEVERITY) {
      this.#logActivity(`Click_module=MapSidebar_Severity${applied}_severity=${value === 0 ? 'null' : value}`);
    } else if (section === 'label-type') {
      this.#logActivity(`Click_module=MapSidebar_LabelType${applied}_labelType=${value}`);
    } else if (section === 'label-validations') {
      this.#logActivity(`Click_module=MapSidebar_ValidationOption${applied}_option=${value}`);
    } else if (section === 'streets') {
      this.#logActivity(`Click_module=MapSidebar_Street${applied}_street=${String(value).replace('-street', '')}`);
    } else if (section === 'admin-validation') {
      this.#logActivity(`Click_module=MapSidebar_NotAdminValidated_checked=${checked}`);
    } else if (section === 'admin-quality') {
      this.#logActivity(`Click_module=MapSidebar_IncludeLowQuality_checked=${checked}`);
    }
  }

  /**
   * Logs a sidebar interaction to the `webpage_activity` table. No-op on pages without the shared logger.
   * @param {string} activity - The activity string, following the Click_module=<Action> convention.
   */
  #logActivity(activity) {
    window.logWebpageActivity?.(activity);
  }
}
