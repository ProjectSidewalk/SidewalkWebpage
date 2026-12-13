/**
 * The sidebar's filter state, as getState() reads it off the DOM.
 * @typedef {object} SidebarFilterState
 * @property {number[]} severities - Enabled severities.
 * @property {number[]} allSeverities - Every rendered severity.
 * @property {Record<string, string[]>} sections - Each section's selected values: label types as bare type names,
 *     everything else as control ids.
 * @property {Record<string, string[]>} tags - Each label type's active tags, including types with none selected so
 *     hosts can clear stale tag filters.
 * @property {string[]} allLabelTypes - Every rendered label type.
 */
import i18next from 'i18next';
import { setFold } from '../disclosure.js';
import '../../../css/components/filter-sidebar.css';

/**
 * What an onChange callback is told about the interaction that just happened.
 * @typedef {object} FilterSidebarChange
 * @property {'option'|'selectAll'|'only'|'tag'} kind
 * @property {string} section
 * @property {string|number} [value] - The option's value; a number for severity.
 * @property {boolean} [checked]
 * @property {string} [labelType]
 * @property {string} [tag]
 * @property {boolean} [typeTurnedOn]
 */

/**
 * What an onSectionToggle callback is told when a section is folded or unfolded.
 * @typedef {object} FilterSidebarSectionToggle
 * @property {string} section - The section name (a `data-filter-type` value, or 'severity').
 * @property {boolean} expanded - Whether the section ended up open.
 */

/**
 * Host-agnostic controller for the shared filter sidebar (#4585).
 *
 * Owns the sidebar's interaction rules — toggling an option, select/deselect all, the "Only" affordance, tag pills
 * and their drawers, the indeterminate glyph, count rendering — and knows nothing about what the filters filter.
 * Hosts subscribe with `onChange` and apply `getState()` however they like: LabelMap rewrites Mapbox layer filters
 * in place, Gallery re-queries the server. That split is the point: the two differ in how filters are *applied*,
 * not in how they are *chosen*.
 *
 * The DOM is the single source of truth for filter state — checkbox `checked`, `aria-pressed` on severity toggles,
 * and the `tag-pill--active` class — so there is no second copy that can drift out of sync with what's on screen.
 *
 * Sections are discovered from the markup: every `input[data-filter-type="<section>"]` belongs to that section, and
 * the severity toggles form a section of their own ("severity") because they're buttons rather than checkboxes.
 *
 * Each section's heading folds it (#6150). Which sections are folded is a reading preference, not a filter: it is
 * kept per browser in localStorage, shared by every page that renders the sidebar, and never reaches `onChange` or
 * the URL, so a shared link opens with the recipient's own layout. A folded section still filters, so its heading
 * says how much of it is selected ("2 of 4") whenever that isn't everything, and how many tags narrow it.
 */
export class FilterSidebar {
  /** Section name for the severity toggles, which are buttons rather than checkboxes. */
  static SEVERITY = 'severity';

  /** The localStorage key holding the names of the folded sections, as a JSON array. */
  static FOLDED_SECTIONS_KEY = 'ps-filter-sidebar-folded-sections';

  /** @type {HTMLElement} */
  #root;
  /** @type {(change: FilterSidebarChange) => void} */
  #onChange;
  /** @type {?((toggle: FilterSidebarSectionToggle) => void)} */
  #onSectionToggle;

  /**
   * @param {HTMLElement} root - The sidebar element containing the filter controls.
   * @param {object} options - Configuration options.
   * @param {(change: FilterSidebarChange) => void} options.onChange - Called after every interaction that can
   *      change the filters. Read `getState()` inside the callback for the resulting filter state.
   * @param {(toggle: FilterSidebarSectionToggle) => void} [options.onSectionToggle] - Called after a section is
   *      folded or unfolded by its heading, for the host's log. Kept apart from `onChange` because a fold changes no
   *      filter, and hosts refetch or repaint on the strength of `onChange`.
   */
  constructor(root, { onChange, onSectionToggle = null }) {
    this.#root = root;
    this.#onChange = onChange;
    this.#onSectionToggle = onSectionToggle;

    this.#initSeverityToggles();
    this.#initOptionCheckboxes();
    this.#initSelectAllButtons();
    this.#initOnlyButtons();
    this.#initTagToggles();
    this.#initTagPills();
    this.#initSectionToggles();

    // The markup ships a fixed label, but a section whose defaults aren't all-on (validations, where "incorrect"
    // starts off) already wants "Select all" on arrival.
    this.#root.querySelectorAll('.filter-sidebar__deselect-all').forEach((btn) => {
      this.#syncSectionAction(btn.dataset.section);
    });

    // A type can arrive already narrowed by tags — Gallery renders the URL's tags as applied — and its glyph
    // has to say so from the first paint, not from the first click.
    this.#optionsIn('label-type').forEach((cb) => this.#syncPartialGlyph(FilterSidebar.#valueOf(cb)));
  }

  /**
   * Returns the current filter state, read straight off the DOM.
   *
   * `allSeverities` and `allLabelTypes` report what the host actually *rendered*, not what the app supports: a page
   * may drop the severity toggles or a label type entirely, and a consumer that needs to recognize "everything is
   * selected" has to compare against the rendered set rather than a hardcoded count.
   *
   * @returns {SidebarFilterState}
   */
  getState() {
    const severityButtons = this.#severityButtons();
    const allSeverities = severityButtons.map((btn) => Number(btn.dataset.severity));
    const severities = severityButtons
      .filter((btn) => btn.getAttribute('aria-pressed') === 'true')
      .map((btn) => Number(btn.dataset.severity));

    const sections = {};
    for (const cb of this.#optionCheckboxes()) {
      const section = cb.dataset.filterType;
      sections[section] ??= [];
      if (cb.checked) sections[section].push(FilterSidebar.#valueOf(cb));
    }

    const tags = {};
    for (const cb of this.#optionsIn('label-type')) {
      tags[FilterSidebar.#valueOf(cb)] = [];
    }
    for (const pill of this.#root.querySelectorAll('.tag-pill--active')) {
      tags[pill.dataset.labelType]?.push(pill.dataset.tag);
    }

    return { severities, allSeverities, sections, tags, allLabelTypes: Object.keys(tags) };
  }

  /**
   * Renders per-option counts into the sidebar's count slots. Hosts compute the numbers — the map facets its loaded
   * labels, a server-backed host would ask the backend — because only they know what "how many" means.
   *
   * @param {object} countsByValue - Map of control value (label type or option id) to count.
   */
  setCounts(countsByValue) {
    for (const span of this.#root.querySelectorAll('.filter-sidebar__count')) {
      const count = countsByValue[span.dataset.countFor];
      if (count === undefined) continue;
      span.textContent = count.toLocaleString(i18next.language);
    }
  }

  /** Drops the loading appearance and enables the controls, which render disabled until their data has loaded. */
  enable() {
    this.#root.classList.remove('filter-sidebar--loading');
    /** @type {NodeListOf<HTMLInputElement>} */ (this.#root.querySelectorAll('input[disabled]')).forEach((cb) => {
      cb.disabled = false;
    });
  }

  /** Puts the controls back into the loading appearance, e.g. while a host refetches what the filters select. */
  disable() {
    this.#root.classList.add('filter-sidebar--loading');
    this.#optionCheckboxes().forEach((cb) => {
      cb.disabled = true;
    });
  }

  /**
   * Returns true when every control in the section is on.
   * @param {string} section - The section name (a `data-filter-type` value, or 'severity').
   * @returns {boolean} Whether the section is fully selected.
   */
  isAllActive(section) {
    if (section === FilterSidebar.SEVERITY) {
      return this.#severityButtons().every((btn) => btn.getAttribute('aria-pressed') === 'true');
    }
    return this.#optionsIn(section).every((cb) => cb.checked);
  }

  /** Binds the severity toggle buttons, which carry their state in aria-pressed and swap filled/outline icons. */
  #initSeverityToggles() {
    this.#severityButtons().forEach((btn) => {
      btn.addEventListener('click', () => {
        const checked = btn.getAttribute('aria-pressed') !== 'true';
        this.#setSeverityButton(btn, checked);
        this.#syncSectionAction(FilterSidebar.SEVERITY);
        this.#onChange({
          kind: 'option', section: FilterSidebar.SEVERITY, value: Number(btn.dataset.severity), checked,
        });
      });
    });
  }

  /**
   * Binds every option control, in whatever section it belongs to. Bound to `change` rather than `click` so that
   * only a control whose state actually moved reports one — a host refetches on the strength of these.
   */
  #initOptionCheckboxes() {
    this.#optionCheckboxes().forEach((cb) => {
      cb.addEventListener('change', () => {
        const section = cb.dataset.filterType;
        const value = FilterSidebar.#valueOf(cb);
        // Hiding a label type drops its tag filters: a tag narrows a type that is being shown, so keeping them would
        // leave an invisible constraint waiting to surprise the user when they turn the type back on.
        if (section === 'label-type' && !cb.checked) this.clearTags(value);
        this.#syncSectionAction(section);
        this.#onChange({ kind: 'option', section, value, checked: cb.checked });
      });
    });
  }

  /**
   * Expands or collapses one label type's tag drawer, keeping the chevron's direction and ARIA state in step.
   * @param {HTMLElement} item - The label type's list item.
   * @param {boolean} expanded - Whether the drawer should end up open.
   */
  #setDrawer(item, expanded) {
    // The template renders a type's toggle, its chevron and its drawer together, so each is there when one is.
    const pills = /** @type {HTMLElement} */ (item.querySelector('.filter-sidebar__tag-pills'));
    const btn = item.querySelector('.filter-sidebar__tag-toggle');
    btn.setAttribute('aria-expanded', String(expanded));
    const img = btn.querySelector('img');
    img.src = expanded ? img.dataset.upSrc : img.dataset.downSrc;
    pills.hidden = !expanded;
  }

  /** Binds the per-section action that flips the whole section on or off. */
  #initSelectAllButtons() {
    this.#root.querySelectorAll('.filter-sidebar__deselect-all').forEach((btn) => {
      btn.addEventListener('click', () => {
        const section = btn.dataset.section;
        // Offer the action with the most left to give: once anything is off — one "Only" click, say — restoring the
        // section is more useful than clearing what little is left, so the button becomes "Select all".
        const checked = !this.isAllActive(section);
        this.setSection(section, () => checked);
        if (section === 'label-type' && !checked) this.clearAllTags();
        this.#onChange({ kind: 'selectAll', section, checked });
      });
    });
  }

  /** Binds the hover-revealed "Only" buttons, which exclusive-select one value within their section. */
  #initOnlyButtons() {
    this.#root.querySelectorAll('.filter-sidebar__only').forEach((btn) => {
      // Give the visible "Only" text its row's context for screen readers (e.g. "Only: Obstacle").
      const row = btn.closest('.filter-sidebar__item-row, .filter-sidebar__item, .filter-sidebar__severity-cell');
      // Collapsed, not just trimmed: a row with a sub-label spans two elements, so its text arrives with the
      // markup's indentation between them.
      const rowLabel = row.querySelector('.filter-sidebar__item-name, label, .severity-button__label')
        .textContent.replace(/\s+/g, ' ').trim();
      btn.setAttribute('aria-label', `${i18next.t('common:only')}: ${rowLabel}`);

      btn.addEventListener('click', () => {
        // Ignored while the host loads, not disabled: disabling it would drop a keyboard user's focus to the page.
        if (this.#root.classList.contains('filter-sidebar--loading')) return;
        const { section, value } = btn.dataset;
        this.setSection(section, (candidate) => String(candidate) === value, { clearTagsWhenOff: true });
        this.#onChange({ kind: 'only', section, value });
        // A pointer click focuses it without showing it; left focused, it would take the next Space or Enter.
        if (!btn.matches(':focus-visible')) btn.blur();
      });
    });
  }

  /**
   * Sets every control in a section from a predicate.
   *
   * @param {string} section - The section name.
   * @param {(value: string) => boolean} isOn - Given a control's value, whether it should end up selected.
   * @param {object} [options] - Configuration options.
   * @param {boolean} [options.clearTagsWhenOff=false] - Whether to drop the tag filters of label types turned off.
   */
  setSection(section, isOn, { clearTagsWhenOff = false } = {}) {
    if (section === FilterSidebar.SEVERITY) {
      this.#severityButtons().forEach((btn) => this.#setSeverityButton(btn, isOn(btn.dataset.severity)));
      this.#syncSectionAction(section);
      return;
    }
    this.#optionsIn(section).forEach((cb) => {
      const value = FilterSidebar.#valueOf(cb);
      cb.checked = isOn(value);
      if (section !== 'label-type') return;
      if (!cb.checked && clearTagsWhenOff) this.clearTags(value);
      // Derived from the pills rather than blanket-cleared: a type that keeps its tags must keep its dash, or the
      // glyph would claim the type is unfiltered while the tag filter is still narrowing it.
      this.#syncPartialGlyph(value);
    });
    this.#syncSectionAction(section);
  }

  /** Binds the chevrons that expand and collapse a label type's tag drawer. */
  #initTagToggles() {
    this.#root.querySelectorAll('.filter-sidebar__tag-toggle').forEach((btn) => {
      btn.addEventListener('click', () => {
        this.#setDrawer(btn.closest('.filter-sidebar__item'), btn.getAttribute('aria-expanded') !== 'true');
      });
    });
  }

  /** Binds the tag pills that narrow a label type to labels carrying one of the selected tags. */
  #initTagPills() {
    this.#root.querySelectorAll('.tag-pill').forEach((pill) => {
      pill.addEventListener('click', () => {
        const { tag, labelType } = pill.dataset;
        const checked = pill.classList.toggle('tag-pill--active');

        // Selecting a tag on a hidden label type turns the type back on; otherwise the tag filter would silently
        // narrow nothing.
        const cb = this.#checkboxFor(labelType);
        const typeTurnedOn = Boolean(checked && cb && !cb.checked);
        if (typeTurnedOn) {
          cb.checked = true;
          this.#syncSectionAction('label-type');
        }

        this.#syncPartialGlyph(labelType);
        this.#onChange({ kind: 'tag', section: 'label-type', labelType, tag, checked, typeTurnedOn });
      });
    });
  }

  /**
   * Activates tag pills on the label types they belong to, syncing the partial glyph and opening the drawer so
   * the restored tags are visible. Pairs rather than bare names because tag names repeat across types ("narrow"
   * belongs to both curb ramps and sidewalks), and activating every pill of a given name would narrow types the
   * caller never asked about. Pills on unchecked types are skipped — the same rule the server-rendered restore
   * applies (a tag narrows a type that is being shown), and implying the type here would re-enable types a
   * `labelTypes` filter had just excluded. Does not fire onChange.
   * @param {Array<{labelType: string, tag: string}>} pairs - The label-type/tag pairs to activate.
   */
  applyTags(pairs) {
    // Matched on dataset rather than an attribute selector: tag names carry characters (colons, spaces) that
    // would otherwise need escaping.
    const wanted = new Map();
    for (const { labelType, tag } of pairs) {
      if (!wanted.has(labelType)) wanted.set(labelType, new Set());
      wanted.get(labelType).add(tag);
    }
    this.#root.querySelectorAll('.tag-pill[data-tag]').forEach((pill) => {
      const { tag, labelType } = pill.dataset;
      if (!wanted.get(labelType)?.has(tag) || !this.#checkboxFor(labelType)?.checked) return;
      pill.classList.add('tag-pill--active');
      this.#syncPartialGlyph(labelType);
      this.#setDrawer(pill.closest('.filter-sidebar__item'), true);
    });
  }

  /**
   * Clears the tag filters of one label type.
   * @param {string} labelType - The label type key.
   */
  clearTags(labelType) {
    this.#root.querySelectorAll(`.tag-pill[data-label-type="${labelType}"]`).forEach((pill) => {
      pill.classList.remove('tag-pill--active');
    });
    this.#syncPartialGlyph(labelType);
  }

  /** Clears every tag filter in the sidebar. */
  clearAllTags() {
    this.#root.querySelectorAll('.tag-pill--active').forEach((pill) => {
      pill.classList.remove('tag-pill--active');
    });
    this.#root.querySelectorAll('.checkbox--partial').forEach((cb) => {
      cb.classList.remove('checkbox--partial');
    });
    FilterSidebar.#syncSectionSummary(this.#root, 'label-type');
  }

  /**
   * Swaps a section action between "Deselect all" and "Select all" to match what the click would do. No-op for
   * sections that don't render one (the admin-only filter).
   * @param {string} section - The section name.
   */
  #syncSectionAction(section) {
    FilterSidebar.#syncSectionSummary(this.#root, section);
    const btn = this.#root.querySelector(`.filter-sidebar__deselect-all[data-section="${section}"]`);
    if (!btn) return;
    btn.textContent = i18next.t(this.isAllActive(section) ? 'labelmap:deselect-all' : 'labelmap:select-all');
  }

  /**
   * Folds the sections this browser left folded, binding nothing. The constructor does this itself; a host that shows
   * the sidebar before it can build the controller (the map panels wait on their label feed) calls it as the panel
   * appears, so the sections are already as the reader left them instead of folding under their eyes once the data
   * arrives. Calling it more than once is harmless.
   *
   * Usage: `FilterSidebar.restoreFolds(document.getElementById('filter-sidebar'))`.
   *
   * @param {HTMLElement} root - The sidebar element containing the filter controls.
   */
  static restoreFolds(root) {
    const folded = FilterSidebar.#readFoldedSections();
    /** @type {NodeListOf<HTMLElement>} */ (root.querySelectorAll('.filter-sidebar__section-toggle')).forEach((btn) => {
      FilterSidebar.#setSectionFold(root, btn, !folded.has(btn.dataset.section));
    });
  }

  /**
   * Binds the section headings that fold their section, and folds the ones this browser left folded. Sections
   * without a folding heading (search, the admin block) are untouched.
   */
  #initSectionToggles() {
    FilterSidebar.restoreFolds(this.#root);
    this.#sectionToggles().forEach((btn) => {
      btn.addEventListener('click', () => {
        const { section } = btn.dataset;
        const expanded = FilterSidebar.#setSectionFold(this.#root, btn, btn.getAttribute('aria-expanded') !== 'true');
        // Read again rather than reuse what the page loaded with: another tab may have folded a section since, and
        // writing a stale set back would silently undo it.
        const folded = FilterSidebar.#readFoldedSections();
        if (expanded) folded.delete(section);
        else folded.add(section);
        FilterSidebar.#writeFoldedSections(folded);
        this.#onSectionToggle?.({ section, expanded });
      });
    });
  }

  /**
   * Folds or unfolds one section. The section's action ("Deselect all") goes with its body: acting on controls
   * nobody can see invites a click whose effect is invisible, and its place in the row is where the summary reads.
   * @param {HTMLElement} root - The sidebar element.
   * @param {HTMLElement} btn - The section's heading button.
   * @param {boolean} open - Whether the section should end up showing.
   * @returns {boolean} The state now in force.
   */
  static #setSectionFold(root, btn, open) {
    const body = /** @type {HTMLElement} */ (root.querySelector(`#${btn.getAttribute('aria-controls')}`));
    setFold(btn, body, open);
    const action = /** @type {?HTMLElement} */ (
      root.querySelector(`.filter-sidebar__deselect-all[data-section="${btn.dataset.section}"]`));
    if (action) action.hidden = !open;
    FilterSidebar.#syncSectionSummary(root, btn.dataset.section);
    return open;
  }

  /**
   * Writes how much of a section is selected beside its heading, where a folded section shows it; empty when
   * everything is on and no tag narrows it, the state that filters nothing. Tags count too ("2 tags"): they hide
   * labels of a type whose row is still checked. No-op for sections without a folding heading.
   * @param {HTMLElement} root - The sidebar element.
   * @param {string} section - The section name.
   */
  static #syncSectionSummary(root, section) {
    const summary = root.querySelector(
      `.filter-sidebar__section-toggle[data-section="${section}"] .filter-sidebar__section-summary`);
    if (!summary) return;
    /** @type {NodeListOf<HTMLInputElement>} */
    const options = root.querySelectorAll(`input[data-filter-type="${section}"]`);
    const states = section === FilterSidebar.SEVERITY
      ? Array.from(root.querySelectorAll('.severity-button'), (btn) => btn.getAttribute('aria-pressed') === 'true')
      : Array.from(options, (cb) => cb.checked);
    const count = states.filter(Boolean).length;
    // Only pills under a checked type filter anything, and only label types carry pills.
    const activeTagsUnder = (cb) => cb.closest('.filter-sidebar__item')?.querySelectorAll('.tag-pill--active').length;
    const tags = Array.from(options).filter((cb) => cb.checked).reduce((n, cb) => n + (activeTagsUnder(cb) ?? 0), 0);
    summary.textContent = [
      count === states.length ? '' : i18next.t('labelmap:section-summary', { count, total: states.length }),
      tags === 0 ? '' : i18next.t('labelmap:section-summary-tags', { count: tags }),
    ].filter(Boolean).join(' · ');
  }

  /** @returns {HTMLElement[]} The heading buttons that fold a section. */
  #sectionToggles() {
    return Array.from(this.#root.querySelectorAll('.filter-sidebar__section-toggle'));
  }

  /**
   * @returns {Set<string>} The sections this browser left folded; empty when nothing is stored, the stored value is
   *     not a list, or storage is unavailable (private browsing, blocked cookies), so every section opens.
   */
  static #readFoldedSections() {
    try {
      const parsed = JSON.parse(localStorage.getItem(FilterSidebar.FOLDED_SECTIONS_KEY) ?? '[]');
      return new Set(Array.isArray(parsed) ? parsed.filter((name) => typeof name === 'string') : []);
    } catch {
      return new Set();
    }
  }

  /**
   * Remembers the folded sections for this browser's next visit.
   * @param {Set<string>} folded - The folded sections' names.
   */
  static #writeFoldedSections(folded) {
    try {
      localStorage.setItem(FilterSidebar.FOLDED_SECTIONS_KEY, JSON.stringify([...folded]));
    } catch {
      // Storage unavailable: the fold still holds for this page load.
    }
  }

  /** Shows the indeterminate glyph on a label type that active tags are narrowing. */
  #syncPartialGlyph(labelType) {
    const cb = this.#checkboxFor(labelType);
    const hasActiveTags = this.#root.querySelector(`.tag-pill--active[data-label-type="${labelType}"]`) !== null;
    cb?.classList.toggle('checkbox--partial', hasActiveTags);
    FilterSidebar.#syncSectionSummary(this.#root, 'label-type');
  }

  /** Applies a severity toggle's on/off state to both its ARIA state and its filled/outline icon. */
  #setSeverityButton(btn, on) {
    btn.setAttribute('aria-pressed', String(on));
    const img = /** @type {HTMLImageElement} */ (btn.querySelector('.severity-button__icon'));
    img.src = on ? img.dataset.selectedSrc : img.dataset.unselectedSrc;
  }

  /** @returns {HTMLElement[]} The severity toggle buttons. */
  #severityButtons() {
    return Array.from(this.#root.querySelectorAll('.severity-button'));
  }

  /**
   * @param {string} section - The section name.
   * @returns {HTMLInputElement[]} The section's option checkboxes.
   */
  #optionsIn(section) {
    return Array.from(this.#root.querySelectorAll(`input[data-filter-type="${section}"]`));
  }

  /** @returns {HTMLInputElement[]} Every section's option checkboxes. */
  #optionCheckboxes() {
    return Array.from(this.#root.querySelectorAll('input[data-filter-type]'));
  }

  /**
   * @param {string} labelType - The label type key.
   * @returns {?HTMLInputElement} That label type's checkbox, or null on pages that don't render it.
   */
  #checkboxFor(labelType) {
    return this.#root.querySelector(`#${labelType}-checkbox`);
  }

  /**
   * A control's semantic value: label types drop the `-checkbox` suffix their ids carry, everything else is its id.
   * @param {HTMLInputElement} cb - The option checkbox.
   * @returns {string} The value hosts filter on.
   */
  static #valueOf(cb) {
    return cb.dataset.filterType === 'label-type' ? cb.id.replace('-checkbox', '') : cb.id;
  }
}
