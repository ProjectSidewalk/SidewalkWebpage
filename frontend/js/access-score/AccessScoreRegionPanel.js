/**
 * The neighborhood panel (#6152): what opens when a neighborhood is clicked in the AccessScore tool, in the same frame
 * as the street panel (`AccessScorePanelShell`). It sits beside the neighborhood rather than over it, and stays open
 * and recomputes as the weights change, so a reader can watch one neighborhood respond to them.
 *
 * Top to bottom: the score with where it stands among the city's neighborhoods (rank, a strip of every score with
 * the median, the difference from the median, how much is explored), two buttons to the neighbors in rank, what drives
 * the score (a row per type with clusters, grade among them, each with its signed effect, a bar, and a tick at the
 * median neighborhood's), the lowest-scoring streets, photos, and the grade facts (#6151). While the map is colored
 * by grade the grade facts come first. A neighborhood not scored yet says how far it has to go and leads with
 * "Help explore", as the City Report does.
 *
 * A pressed driver row keeps only that type's photos and, through `onOnlyType`, only that type's cluster dots on the
 * map. A street in the list, or the steepest one, hands off to the street panel (`onOpenStreet`).
 *
 * Kept apart from the Label Map's `ps-map/RegionCard.js` on purpose: that card says how much of a neighborhood is
 * mapped, this panel why it scores what it does.
 */

import i18next from 'i18next';
import { util } from '../common/utilities.js';
import { AccessScoreGradeRamp } from '../common/AccessScoreGradeRamp.js';
import { AccessScorePanelShell } from './AccessScorePanelShell.js';
import { AccessScorePhotoStrip } from './AccessScorePhotoStrip.js';
import { floorBarHtml, peekStrip, scoreStripHtml } from './AccessScoreRegionCard.js';
import { GRADE_DRIVER, regionProfile } from './AccessScoreRegionProfile.js';
import { formatScore, regionActionsHtml, signed, streetTitle } from './AccessScoreText.js';
import '../common/utilitiesSidewalk.js';
/** @typedef {import('./AccessScoreModel.js').AccessScoreModel} AccessScoreModel */
/** @typedef {import('./AccessScoreModel.js').AccessScoreConfig} AccessScoreConfig */
/** @typedef {import('./AccessScoreRegionProfile.js').AccessScoreRegionProfileData} AccessScoreRegionProfileData */
/** @typedef {import('./AccessScoreRegionProfile.js').AccessScoreRegionDriver} AccessScoreRegionDriver */

/**
 * A translated string, escaped for markup.
 * @param {string} key - The key, without its namespace.
 * @param {object} [values] - Its interpolations.
 * @returns {string}
 */
function t(key, values = {}) {
  return i18next.t(`accessscore:${key}`, { ...values, interpolation: { escapeValue: true } });
}

export class AccessScoreRegionPanel {
  /** Rows in "Lowest-scoring streets": enough to act on, short enough to leave the photos in reach. */
  static STREET_ROWS = 5;
  /** The smallest length share a street-condition row prints (0.1%), the least the one-decimal percent can show. */
  static MIN_SHARE = 0.001;
  /** The largest share short of all of it (99.9%), so a neighborhood with any clean street never reads "100%". */
  static MAX_PARTIAL_SHARE = 0.999;

  /** @type {AccessScorePanelShell} */
  #shell;
  /** @type {AccessScoreModel} */
  #model;
  /** @type {AccessScoreConfig} */
  #config;
  #callbacks;
  /** @type {AccessScorePhotoStrip} */
  #photos;
  /** The strip's element, kept across renders and moved into each new body, as the street panel keeps its card. */
  #photosEl;
  /** @type {?number} */
  #regionId = null;
  /** @type {?AccessScoreRegionProfileData} */
  #profile = null;
  /** The type a pressed driver row keeps the photos and the map's dots to, or null. */
  #pinnedType = null;

  /**
   * @param {AccessScorePanelShell} shell - The panel's frame, which this view fills.
   * @param {object} options - Data and callbacks.
   * @param {AccessScoreModel} options.model - The scoring model.
   * @param {AccessScoreConfig} options.config - The engine config, for the grade limits.
   * @param {import('./AccessScoreClusterFeed.js').AccessScoreClusterFeed} options.feed - The page's cluster cache,
   *   shared with the dock's strip and the street panel.
   * @param {(regionId: number) => string} options.reportHref - A neighborhood's report under the weights in force.
   * @param {() => {customWeights?: boolean, showingGrade?: boolean}} [options.drawing] - How the page is drawn right
   *   now: whether the weights differ from the defaults (the score is then the reader's own) and whether the map is
   *   colored by grade (the grade facts lead).
   * @param {(labelId: number, labelIds: number[]) => void} options.onOpenLabel - Opens the full label card.
   * @param {(regionId: number) => void} [options.onStep] - A rank step button pressed: select that neighborhood. The
   *   host's selection comes back as `show` with `focus` false, and this view puts focus back on the step buttons.
   * @param {(streetId: number) => void} [options.onOpenStreet] - A street in the list, or the steepest, pressed.
   * @param {(type: ?string) => void} [options.onOnlyType] - A driver row pinned or unpinned: the map should draw only
   *   that type's cluster dots, or every type again with null.
   * @param {(kind: string, value?: string|number) => void} [options.log] - Called for an interaction worth logging.
   */
  constructor(shell, {
    model, config, feed, reportHref, drawing = () => ({}), onOpenLabel, onStep = () => {}, onOpenStreet = () => {},
    onOnlyType = () => {}, log = () => {},
  }) {
    this.#shell = shell;
    this.#model = model;
    this.#config = config;
    this.#callbacks = { reportHref, drawing, onStep, onOpenStreet, onOnlyType, log };
    this.#photosEl = document.createElement('div');
    this.#photosEl.className = 'acs-photos acs-panel__photos';
    this.#photos = new AccessScorePhotoStrip(this.#photosEl, {
      types: config.scored_types, onOpenLabel, log, feed, grid: true,
    });
    // Delegated once on the shell's body, which outlives every render; the street view's markup never carries these
    // attributes, and a click while another view holds the shell is not this view's.
    shell.els.body.addEventListener('click', (e) => {
      if (this.open) this.#onClick(e);
    });
    // A rank step names its neighbor on the strip while the pointer or focus is on it, so the reader sees where the
    // step goes before taking it.
    const peek = (e) => {
      if (!this.open) return;
      const step = /** @type {?HTMLElement} */ (/** @type {?Element} */ (e.target)?.closest?.('[data-acs-step]'));
      const n = step ? this.#profile?.[step.dataset.acsStep] : null;
      peekStrip(shell.els.body, n ? { name: n.name, score: n.score } : null);
    };
    shell.els.body.addEventListener('mouseover', peek);
    shell.els.body.addEventListener('focusin', peek);
    shell.els.body.addEventListener('mouseleave', () => peekStrip(shell.els.body, null));
    shell.els.body.addEventListener('focusout', () => peekStrip(shell.els.body, null));
  }

  /** @returns {boolean} Whether the panel is on screen showing this view. */
  get open() {
    return this.#shell.view === this && this.#shell.open;
  }

  /** @returns {?number} The neighborhood on show, or null. */
  get regionId() {
    return this.#regionId;
  }

  /** @returns {?string} The type a pressed driver row is keeping to, or null. */
  get pinnedType() {
    return this.#pinnedType;
  }

  /**
   * Shows a neighborhood.
   * @param {number} regionId - The neighborhood's id.
   * @param {object} [options] - How it was asked for.
   * @param {boolean} [options.fromUrl] - A selection a link carried in: no focus move, no log.
   * @param {boolean} [options.focus] - False for a rank step: focus goes back to the step buttons, not the title.
   * @param {?{lng: number, lat: number}} [options.reveal] - A point to keep clear of the panel (the neighborhood's
   *   center on a map click, which flies nowhere).
   * @returns {boolean} False for an unknown neighborhood, which leaves the panel as it was.
   */
  show(regionId, { fromUrl = false, focus = true, reveal = null } = {}) {
    const profile = regionProfile(this.#model, regionId);
    if (!profile) return false;
    // Where focus was among the step buttons, read before the re-render removes them.
    const step = focus ? null : AccessScoreRegionPanel.#stepOf(document.activeElement);
    this.#shell.claim(this);
    // The status speaks for one rank step; left in place it would name the step's neighborhood under the next title.
    if (this.#els.status) this.#els.status.textContent = '';
    this.#setPinned(null);
    this.#regionId = regionId;
    this.#profile = profile;
    this.#renderHead();
    this.#els.body.innerHTML = this.#bodyHtml();
    this.#els.body.querySelector('[data-acs-photos-slot]')?.appendChild(this.#photosEl);
    this.#renderFigures();
    this.#loadPhotos();
    this.#shell.show({ reveal, fromUrl, focus });
    if (step) this.#refocusStep(step);
    return true;
  }

  /** Closes the panel, if it shows this view. The host calls this from its deselect. */
  close() {
    if (this.open) this.#shell.close();
  }

  /** Drops the neighborhood, for the shell when it closes or another view claims it; the map gets every type back. */
  release() {
    this.#setPinned(null);
    this.#regionId = null;
    this.#profile = null;
    // The strip's answer for this neighborhood may still be on its way: a blank scope supersedes it.
    this.#photos.show({ caption: '', regionId: null });
    this.#photosEl.remove();
  }

  /**
   * Re-reads the neighborhood under new weights: the score, rank, strip, step buttons, drivers and streets change;
   * the photos do not (the clusters are the same) and a pinned row stays pinned while it has a row. Focus on a
   * control the re-render replaces is put back on its successor, so a reader on a driver row stays there through a
   * slider move.
   */
  refresh() {
    if (!this.open || this.#regionId === null) return;
    const profile = regionProfile(this.#model, this.#regionId);
    if (!profile) return;
    const key = document.activeElement instanceof HTMLElement && this.#shell.root.contains(document.activeElement)
      ? document.activeElement.dataset.acsKey ?? null
      : null;
    this.#profile = profile;
    // A pinned type weighted to nothing loses its row; the pin goes with it, or the map and photos would stay kept to
    // a type the panel no longer shows, with nothing left to press to release them.
    if (this.#pinnedType !== null && !profile.drivers.some((d) => d.key === this.#pinnedType)) {
      this.#setPinned(null);
      this.#loadPhotos();
    }
    this.#renderHead();
    this.#renderFigures();
    if (key) {
      const successor = /** @type {?HTMLElement} */ (
        this.#shell.root.querySelector(`[data-acs-key="${CSS.escape(key)}"]`));
      // A control the new weights removed (a driver row weighted to nothing) leaves focus on the title, not the page.
      (successor ?? this.#els.title).focus();
    }
  }

  /**
   * Re-renders one photo from fresh label JSON, after a vote cast in the full label card.
   * @param {Record<string, any>} label - A `/label/id/:id` JSON.
   */
  refreshLabel(label) {
    this.#photos.refreshLabel(label);
  }

  /**
   * Pins a type, as a press on its driver row does: the photos and the map's dots keep to it. Pressing the pinned row,
   * or the chip beside the photos' heading, lifts it.
   * @param {?string} type - A label type, or null to unpin.
   */
  pin(type) {
    const next = this.#pinnedType === type ? null : type;
    if (next === this.#pinnedType) return;
    this.#callbacks.log(next ? 'PanelPinRow' : 'PanelUnpinRow', next ?? this.#pinnedType);
    // The chip hides itself on unpin; focus on it would fall to the document, so it goes to the photos' heading.
    const chip = this.#els.body.querySelector('[data-acs-filter-clear]');
    const fromChip = next === null && chip !== null && document.activeElement === chip;
    this.#setPinned(next);
    this.#markRows();
    this.#loadPhotos();
    if (fromChip) /** @type {?HTMLElement} */ (this.#els.body.querySelector('#acs-region-photos-title'))?.focus();
  }

  /** @returns {AccessScorePanelShell['els']} The frame's parts. */
  get #els() {
    return this.#shell.els;
  }

  /** Sets the pin and tells the map, only on a change, so a release with nothing pinned costs the map nothing. */
  #setPinned(type) {
    if (type === this.#pinnedType) return;
    this.#pinnedType = type;
    this.#callbacks.onOnlyType(type);
  }

  // ---- Rendering ----

  /** The head: the kind, the name, the street count and length, and the calls to action for the state. */
  #renderHead() {
    const p = this.#profile;
    const els = this.#els;
    if (els.eyebrow) {
      els.eyebrow.textContent = i18next.t('accessscore:panel-kind-region');
      els.eyebrow.hidden = false;
    }
    // The actions take a row of their own under the title: beside it a long name wraps to three or four lines.
    this.#shell.root.dataset.acsKind = 'region';
    els.title.textContent = p.name;
    els.meta.innerHTML = [
      t('count-streets', { count: p.streetCount }),
      t('length-large', { km: p.totalLengthM / 1000 }),
    ].join(' · ');
    if (els.actions) els.actions.innerHTML = regionActionsHtml(p, this.#callbacks.reportHref(p.regionId));
  }

  /** The body's fixed sections, which `#renderFigures` fills and a refresh rewrites in place. */
  #bodyHtml() {
    const p = this.#profile;
    const explored = p.state !== 'unexplored';
    const photos = explored
      ? `<section class="acs-panel__section" aria-labelledby="acs-region-photos-title" data-acs-region-photos>
          <div class="acs-panel__heading-row">
            <h3 class="acs-panel__subtitle" id="acs-region-photos-title" tabindex="-1">${t('region-photos')}</h3>
            <button type="button" class="acs-panel__filter button button--small button--secondary"
              data-acs-filter-clear data-acs-key="filter-clear" hidden></button>
          </div>
          <div data-acs-photos-slot></div>
        </section>`
      : '';
    return `
      <div class="acs-panel__verdict acs-region__verdict" data-acs-verdict></div>
      <div data-acs-grade-lead></div>
      ${explored
        ? `
        <section class="acs-panel__section" aria-labelledby="acs-region-drivers-title" data-acs-drivers></section>
        <section class="acs-panel__section" aria-labelledby="acs-region-streets-title" data-acs-streets></section>`
        : ''}
      ${photos}
      <div data-acs-grade-tail></div>`;
  }

  /**
   * The body's controls: a driver row pins, a step selects a neighbor, a street opens, the chip unpins.
   * @param {MouseEvent} e - A click inside the body.
   */
  #onClick(e) {
    const target = e.target instanceof Element ? e.target : null;
    const row = /** @type {?HTMLElement} */ (target?.closest('[data-acs-driver]'));
    if (row) {
      this.pin(row.dataset.acsDriver);
      return;
    }
    const step = /** @type {?HTMLElement} */ (target?.closest('[data-acs-step]'));
    if (step) {
      // Safari leaves focus where it was on a button click; the step's refocus and status read it from focus.
      step.focus();
      this.#callbacks.log('PanelRegionStep', step.dataset.acsStep);
      this.#callbacks.onStep(Number(step.dataset.regionId));
      return;
    }
    const street = /** @type {?HTMLElement} */ (target?.closest('[data-acs-open-street]'));
    if (street) {
      const id = Number(street.dataset.acsOpenStreet);
      this.#callbacks.log('PanelRegionStreet_streetId', id);
      this.#callbacks.onOpenStreet(id);
      return;
    }
    if (target?.closest('[data-acs-filter-clear]')) this.pin(null);
  }

  /** Everything that follows from the weights: the verdict, the steps, the drivers, the streets, the grade facts. */
  #renderFigures() {
    const q = (sel) => this.#els.body.querySelector(sel);
    q('[data-acs-verdict]').innerHTML = this.#verdictHtml();
    const drivers = q('[data-acs-drivers]');
    if (drivers) drivers.innerHTML = this.#driversHtml();
    const streets = q('[data-acs-streets]');
    if (streets) {
      const html = this.#streetsHtml();
      streets.innerHTML = html;
      streets.hidden = html === '';
    }
    // The grade facts lead while grade is what the map is colored by, and follow the photos otherwise.
    const grade = this.#gradeHtml();
    const lead = Boolean(this.#callbacks.drawing().showingGrade);
    q('[data-acs-grade-lead]').innerHTML = lead ? grade : '';
    q('[data-acs-grade-tail]').innerHTML = lead ? '' : grade;
    this.#markRows();
  }

  /** The score and where it stands, or why there is none, then the rank steps. */
  #verdictHtml() {
    const p = this.#profile;
    const pair = (label, value) => `<dt>${label}</dt><dd>${value}</dd>`;
    const explored = `${t('region-explored-streets', {
      explored: p.exploredStreetCount.toLocaleString(i18next.language),
      total: p.streetCount.toLocaleString(i18next.language),
    })} · ${p.percent}%`;
    if (p.state === 'unexplored') {
      return `<p class="acs-card__state">${t('not-explored')}</p>
        <p class="acs-panel__sentence">${t('region-unexplored-note', { percent: p.floorPercent })}</p>`;
    }
    if (p.state !== 'scored') {
      const pairs = [pair(t('card-explored'), explored)];
      if (p.state === 'unscored') {
        const toGo = p.streetCount - p.exploredStreetCount;
        if (toGo > 0) pairs.push(pair(t('region-still'), t('count-streets', { count: toGo })));
        pairs.push(pair(t('card-scored-at'), `${p.floorPercent}%`));
      }
      return `<p class="acs-card__state">${t('not-scored')}</p>
        ${p.state === 'unscored' ? floorBarHtml(p) : ''}
        <dl class="acs-card__pairs acs-region__facts">${pairs.join('')}</dl>`;
    }
    const custom = this.#callbacks.drawing().customWeights
      ? `<span class="acs-card__stamp">${t('custom-weights')}</span>`
      : '';
    const pairs = [];
    if (!p.single) {
      pairs.push(pair(t('region-rank'), t('region-rank-value', { rank: p.rank, count: p.count })));
      if (p.median !== null) {
        // Signed as printed: a difference that rounds to nothing reads "0.0", never "−0.0" or "+0.0".
        const diff = Number(((p.score - p.median) * 100).toFixed(1));
        let sign = '';
        if (diff > 0) sign = '+';
        else if (diff < 0) sign = '−';
        const text = `${sign}${Math.abs(diff).toFixed(1)}`;
        pairs.push(pair(t('region-against-median'), t('region-median-diff', {
          diff: text, median: formatScore(p.median),
        })));
      }
    }
    pairs.push(pair(t('card-explored'), explored));
    // With others to compare against, the score is drawn over its own tick on the strip instead of on its own line.
    const headline = p.single
      ? `<div class="acs-panel__headline"><span class="acs-panel__score">${formatScore(p.score)}</span>${custom}</div>`
      : `${custom ? `<div class="acs-panel__headline">${custom}</div>` : ''}${scoreStripHtml(p, { labeled: true })}`;
    return `${headline}
      <dl class="acs-card__pairs acs-region__facts">${pairs.join('')}</dl>
      ${p.single ? '' : this.#stepsHtml()}`;
  }

  /**
   * The two neighbors in rank, each a button showing its score. Lower sits left and higher right, as on the strip
   * above them; the one at an end of the list is left out, its slot kept so the other stays on its own side.
   * @returns {string} The buttons' markup.
   */
  #stepsHtml() {
    const p = this.#profile;
    const button = (dir, n) => {
      if (!n) return '<span></span>';
      const arrow = `<span class="acs-region__step-arrow" aria-hidden="true">${dir === 'better' ? '→' : '←'}</span>`;
      // One line always: a long name is cut short, never the score after it.
      const key = dir === 'better' ? 'region-step-better' : 'region-step-worse';
      const text = `<span class="acs-region__step-name">${t(key, { name: n.name })}</span><span
        class="acs-region__step-score">${formatScore(n.score)}</span>`;
      return `<button type="button" class="button button--small button--secondary acs-region__step"
          data-acs-step="${dir}" data-acs-key="step-${dir}" data-region-id="${n.regionId}">${
            dir === 'better' ? `${text}${arrow}` : `${arrow}${text}`}</button>`;
    };
    return `<div class="acs-region__steps">${button('worse', p.worse)}${button('better', p.better)}</div>`;
  }

  /**
   * What drives the score: a row per driver, largest effect first, its signed effect on a bar shared by every row,
   * and the median neighborhood's as a tick. A label type's row is a button that pins it; grade's is not, since it
   * has no photos or dots to keep to.
   */
  #driversHtml() {
    const p = this.#profile;
    const scored = p.state === 'scored';
    const ticks = scored && !p.single;
    const title = scored ? t('popup-terms') : t('region-so-far');
    const note = scored ? '' : `<p class="acs-panel__empty">${t('region-so-far-note')}</p>`;
    const head = `<div class="acs-panel__heading-row">
        <h3 class="acs-panel__subtitle" id="acs-region-drivers-title">${title}</h3>
        ${AccessScorePanelShell.infoHtml(i18next.t('accessscore:region-drivers-help'))}
      </div>${note}`;
    if (p.drivers.length === 0) return `${head}<p class="acs-panel__empty">${t('popup-no-clusters')}</p>`;
    const values = p.drivers.flatMap((d) => [d.value, ticks && d.typical !== null ? d.typical : 0]);
    const scale = Math.max(1, ...values.map(Math.abs));
    const at = (v) => 50 + (v / scale) * 50;
    const contributions = this.#model.regionContributions(p.regionId);
    const rows = p.drivers.map((d) => {
      const width = (Math.abs(d.value) / scale) * 50;
      const left = d.value < 0 ? 50 - width : 50;
      const tone = d.value < 0 ? 'problem' : 'feature';
      const tick = ticks && d.typical !== null
        ? `<i class="acs-row__tick" style="left: ${at(d.typical).toFixed(1)}%;"></i>`
        : '';
      const tickText = tick ? `<span class="sr-only">${t('region-tick')}: ${signed(d.typical)}</span>` : '';
      const chip = ticks && p.standout?.key === d.key
        ? `<span class="acs-region__chip acs-region__chip--${p.standout.better ? 'better' : 'worse'}">${
          t(p.standout.better ? 'region-chip-better' : 'region-chip-worse')}</span>`
        : '';
      const inner = `
        <span class="acs-row__swatch${d.key === GRADE_DRIVER ? ' acs-row__swatch--grade' : ''}"${
          d.key === GRADE_DRIVER ? '' : ` style="background-color: ${util.misc.getLabelColors(d.key)};"`}></span>
        <span class="acs-row__label">${this.#driverName(d.key)}<small>${this.#driverNote(d, contributions)}</small>${
          chip}</span>
        <span class="acs-row__effect acs-row__effect--${tone}">${signed(d.value)}${tickText}</span>
        <span class="acs-row__bar"><i class="acs-row__fill acs-row__fill--${tone}"
          style="left: ${left.toFixed(1)}%; width: ${width.toFixed(1)}%;"></i>${tick}</span>`;
      if (d.key === GRADE_DRIVER) return `<li class="acs-row acs-row--region" data-type="grade">${inner}</li>`;
      const key = util.escapeHTML(d.key);
      return `<li><button type="button" class="acs-row acs-row--region" data-type="${key}" data-acs-driver="${key}"
        data-acs-key="driver-${key}" aria-pressed="${String(this.#pinnedType === d.key)}">${inner}</button></li>`;
    });
    const legend = ticks
      ? `<p class="acs-region__tick-legend" aria-hidden="true"><i class="acs-region__tick-key"></i>${
        t('region-tick')}</p>`
      : '';
    return `${head}<ul class="acs-rows" role="list">${rows.join('')}</ul>${legend}`;
  }

  /** @returns {string} A driver's name, escaped. */
  #driverName(key) {
    return key === GRADE_DRIVER ? t('popup-slope') : util.escapeHTML(util.misc.labelTypeName(key));
  }

  /**
   * The line under a driver's name: how steep the place is; for a type scored once per street (NoSidewalk), the share
   * of explored street length it was reported on, since a count of its clusters would read as a tally of spots when
   * the label describes the whole street; for any other type, how many clusters stand behind its effect.
   * @param {AccessScoreRegionDriver} d - The driver.
   * @param {?import('./AccessScoreModel.js').AccessScoreContributions} c - The neighborhood's contributions.
   * @returns {string} Escaped.
   */
  #driverNote(d, c) {
    const percent = AccessScoreGradeRamp.percent;
    if (d.key === GRADE_DRIVER) {
      const g = this.#profile.grade;
      const limit = this.#config.grade?.walking_surface_limit;
      if (!g?.sufficient || g.over5Share === null || typeof limit !== 'number') return '';
      return t('region-row-grade', { share: percent(g.over5Share), limit: percent(limit) });
    }
    // The model keys these by street-condition type only, so it alone decides which rows read as a length share.
    const shares = this.#model.regionConditionShares(this.#profile.regionId);
    if (shares && Object.hasOwn(shares, d.key)) {
      const share = shares[d.key];
      if (share === null) return '';
      // A row with any flagged length must not round to "0%", which would read as none at all; one with any
      // clean length must not round to "100%", which would read as every street.
      let shown = share;
      if (share > 0) shown = Math.max(shown, AccessScoreRegionPanel.MIN_SHARE);
      if (share < 1) shown = Math.min(shown, AccessScoreRegionPanel.MAX_PARTIAL_SHARE);
      return t('region-row-length-share', { share: percent(shown) });
    }
    if (!c) return '';
    const perStreet = c.clusterMeans[d.key] ?? 0;
    return t('region-row-clusters', {
      count: Math.round(perStreet * c.streets),
      perStreet: perStreet.toLocaleString(i18next.language, { maximumFractionDigits: 1, minimumFractionDigits: 1 }),
    });
  }

  /** The neighborhood's lowest-scoring streets, each opening the street panel, and the report's full list. */
  #streetsHtml() {
    const p = this.#profile;
    const rows = this.#model.rankedStreets({
      worst: true, limit: AccessScoreRegionPanel.STREET_ROWS, regionId: p.regionId,
    });
    if (rows.length === 0) return '';
    const items = rows.map((r) => `<li><button type="button" class="acs-region__street" data-acs-open-street="${
      r.streetId}" data-acs-key="street-${r.streetId}">
        <span class="acs-region__street-name">${streetTitle({ name: r.name, streetId: r.streetId })}</span>
        <span class="acs-region__street-score">${formatScore(r.score)}</span>
      </button></li>`).join('');
    const all = `${util.escapeHTML(this.#callbacks.reportHref(p.regionId))}#report-overview`;
    return `<h3 class="acs-panel__subtitle" id="acs-region-streets-title">${t('region-streets-title')}</h3>
      <ol class="acs-region__streets" role="list">${items}</ol>
      <a class="acs-region__all" href="${all}" data-acs-hop="OpenReport_value=neighborhood-streets">${
        t('region-streets-all', { count: p.exploredStreetCount })}</a>`;
  }

  /**
   * The grade facts (#6151): the share over each limit, the steepest street as a button, and how much was measured
   * where that is not all of it. Nothing in a city without neighborhood grade.
   */
  #gradeHtml() {
    const g = this.#profile.grade;
    const grade = this.#config.grade;
    if (!g || !this.#model.regionGradeAvailable) return '';
    const percent = AccessScoreGradeRamp.percent;
    const lines = [];
    if (g.sufficient) {
      const over = (share, limit) => t('grade-share-popup-over', { share: percent(share), limit: percent(limit) });
      if (g.over5Share !== null) lines.push(over(g.over5Share, grade.walking_surface_limit));
      if (g.over8Share !== null) lines.push(over(g.over8Share, grade.ramp_limit));
      if (g.steepestGrade !== null) {
        const text = t('grade-share-popup-steepest', { grade: percent(g.steepestGrade) });
        lines.push(g.steepestStreetId === null
          ? text
          : `<button type="button" class="acs-region__steepest" data-acs-open-street="${g.steepestStreetId}"
            data-acs-key="steepest">${text}</button>`);
      }
      // Compared as printed, so a neighborhood measured but for a few meters doesn't claim a partial "100%".
      if (percent(g.coverage) !== percent(1)) {
        lines.push(t('grade-share-popup-coverage', { percent: percent(g.coverage) }));
      }
    } else {
      lines.push(t('grade-share-insufficient', { percent: percent(g.coverage) }));
    }
    return `<section class="acs-panel__section" aria-labelledby="acs-region-grade-title">
      <h3 class="acs-panel__subtitle" id="acs-region-grade-title">${t('grade-share-popup-title')}</h3>
      ${lines.map((line) => `<p class="acs-panel__empty acs-region__grade-line">${line}</p>`).join('')}
    </section>`;
  }

  /** The pressed row reads as pressed, and the chip by the photos names the type kept to. */
  #markRows() {
    for (const row of this.#els.body.querySelectorAll('[data-acs-driver]')) {
      const pinned = row.getAttribute('data-acs-driver') === this.#pinnedType;
      row.classList.toggle('is-pinned', pinned);
      row.setAttribute('aria-pressed', String(pinned));
    }
    const chip = /** @type {?HTMLElement} */ (this.#els.body.querySelector('[data-acs-filter-clear]'));
    if (!chip) return;
    chip.hidden = this.#pinnedType === null;
    if (this.#pinnedType !== null) {
      chip.textContent = i18next.t('accessscore:panel-filter-clear', {
        type: util.misc.labelTypeName(this.#pinnedType),
      });
    }
  }

  /**
   * The photos for the neighborhood, kept to the pinned type if one is. The caption says they are a sample, so nine
   * pictures are not read as everything found here.
   */
  #loadPhotos() {
    const p = this.#profile;
    if (!p || p.state === 'unexplored') return;
    this.#photos.show({
      caption: this.#pinnedType === null
        ? i18next.t('accessscore:region-photos-note')
        : i18next.t('accessscore:region-photos-note-type', { type: util.misc.labelTypeName(this.#pinnedType) }),
      regionId: p.regionId,
      labelType: this.#pinnedType,
    });
  }

  /**
   * After a rank step: focus back on the button pressed, or on the other where the list ends; the status line says
   * where the step landed, since focus did not move to the title that would have.
   * @param {string} step - 'better' or 'worse'.
   */
  #refocusStep(step) {
    const other = step === 'better' ? 'worse' : 'better';
    const q = (dir) => /** @type {?HTMLElement} */ (this.#els.body.querySelector(`[data-acs-step="${dir}"]`));
    (q(step) ?? q(other) ?? this.#els.title).focus();
    const p = this.#profile;
    if (this.#els.status && p.state === 'scored') {
      this.#els.status.textContent = i18next.t('accessscore:region-status', {
        name: p.name, score: formatScore(p.score), rank: p.rank, count: p.count,
      });
    }
  }

  /**
   * @param {?Element} el - What has focus.
   * @returns {?string} 'better' or 'worse' when it is a rank step button.
   */
  static #stepOf(el) {
    return el instanceof HTMLElement ? el.dataset.acsStep ?? null : null;
  }
}
