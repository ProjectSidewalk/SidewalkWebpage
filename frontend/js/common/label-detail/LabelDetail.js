/**
 * LabelDetail — host-agnostic controller for the label detail view.
 *
 * Two hosts use this:
 *   - LabelPopup wrapper (label-popup.js): mounts inside a <dialog id="label-modal" class="label-detail">.
 *   - Gallery's expanded view: mounts inline inside a <div class="label-detail label-detail--inline">.
 *
 * The controller scopes all DOM queries to `root` and never touches the document outside of it. Multiple instances on
 * different pages cannot collide. The pano viewer is built on the first showLabel(), not in create() (#5128), so the
 * host must have `root` laid out (visible, non-zero size) by the time it calls showLabel(): the viewer measures its
 * container at init.
 */

import i18next from 'i18next';
import { BadgeAchievements } from '../BadgeAchievements.js';
import { ConfirmDialog } from '../ConfirmDialog.js';
import { KeyboardShortcuts } from '../KeyboardShortcuts.js';
import { LabelTypeDropdown } from '../LabelTypePicker.js';
import { LabelVisibilityToggle } from '../LabelVisibilityToggle.js';
import { PanoImageAdjustments } from '../PanoImageAdjustments.js';
import { PanoImageAdjustmentsPopover } from '../PanoImageAdjustmentsPopover.js';
import { Toast } from '../Toast.js';
import { PopupPanoManager } from './PopupPanoManager.js';
import { StorySection } from './StorySection.js';
import { TagEditor } from './TagEditor.js';
import { PanoInfoPopover } from '../pano-viewer/PanoInfoPopover.js';
import { ReasonChips } from '../ReasonChips.js';
import { reasonPopover } from '../ReasonPopover.js';
import { validationReasons } from '../validationReasons.js';
import { ShareWidget } from '../share/ShareWidget.js';
import { camelToKebab, util } from '../utilities.js';
import { buildBackupImageData } from '../utilitiesSidewalk.js';
import { PanoViewer } from '../pano-viewer/PanoViewer.js';
import '../urlQuery.js';
import '../pano-viewer/panoUtilities.js';
import { newTabNote } from '../newTabNote.js';
import '../../../css/components/label-detail.css';

export class LabelDetail {
  /**
   * Sets or clears the ?labelId= query param without adding history entries, so the open label is shareable
   * and survives a refresh but Back still leaves the page. The single deep-link contract for every host
   * (LabelPopup, Gallery's ExpandedView, the LabelMap page).
   * @param {?number} labelId - The open label's ID, or null to clear the param.
   */
  static syncUrlLabelId(labelId) {
    const url = new URL(window.location.href);
    if (labelId) url.searchParams.set('labelId', String(labelId));
    else url.searchParams.delete('labelId');
    util.url.replaceQuery(url);
  }

  /**
   * Reads the ?labelId= deep-link param syncUrlLabelId() writes.
   * @returns {?number} The label ID in the URL, or null when absent/invalid.
   */
  static urlLabelId() {
    return parseInt(new URLSearchParams(window.location.search).get('labelId'), 10) || null;
  }

  /**
   * Resolves the pano, camera position, and point of view to record with a validation or a validator comment.
   *
   * A pano viewer only describes this label while it's actually showing it. On the static-crop fallback it isn't:
   * the primary viewer still reports whatever pano it last loaded, and reports nothing at all when the crop was the
   * first thing opened. That silently stored the previous label's POV with a validation (#4711) and threw outright
   * on the null position when submitting a comment (#4697).
   *
   * The crop is a screenshot of the label's own pano at its stored POV, so the label's metadata describes it
   * exactly — the same answer Gallery's card-hover menu and the landing validation grid already submit for their
   * static images. None of these fields are optional server-side: label_validation.heading/pitch/zoom and
   * validation_task_comment.lat/lng are NOT NULL, and the comment's pano_id is a foreign key into pano_data.
   *
   * @param {?{panoId: ?string, position: ?{lat: number, lng: number},
   *     pov: ?{heading: number, pitch: number, zoom: number}}} viewer - What the viewer showing this label reports,
   *     or null when none is (the static-crop fallback). Its own fields may still be null before imagery resolves.
   * @param {Record<string, any>} meta - The current label's metadata payload.
   * @returns {{panoId: ?string, lat: ?number, lng: ?number, heading: ?number, pitch: ?number, zoom: ?number}}
   */
  static submissionContext(viewer, meta) {
    const viewerPos = viewer && viewer.position;
    const position = Number.isFinite(viewerPos?.lat) && Number.isFinite(viewerPos?.lng)
      ? viewerPos
      : { lat: meta.camera_lat ?? meta.lat, lng: meta.camera_lng ?? meta.lng };
    const pov = (viewer && viewer.pov) || { heading: meta.heading, pitch: meta.pitch, zoom: meta.zoom };
    return {
      // `||` rather than `??` on purpose: an empty pano ID is as unusable as a missing one — the column is a foreign
      // key into pano_data — so "" has to fall through to the label's own instead of being sent as-is.
      panoId: (viewer && viewer.panoId) || meta.pano_id || null,
      lat: position.lat ?? null,
      lng: position.lng ?? null,
      heading: pov.heading ?? null,
      pitch: pov.pitch ?? null,
      zoom: pov.zoom ?? null,
    };
  }

  panoManager; // Public: hosts (ExpandedView, LabelPopup callsites) reach in for the pano manager.

  #root;
  #admin;
  #viewerType;
  #viewerAccessToken;
  #currUsername;
  #onVote;
  #onEdit;
  #onComments;
  #onDelete;
  #panoOverlaySource;
  #voteColumnSource;
  #showLabelMapLink;
  #showExploreHereLink;
  #isOpenHook;

  // Updated in each showLabel() call so PanoInfoPopover's accessor closures see the current label.
  #currentLabelMeta = null;
  #requestedLabelId; // The label last asked for: ahead of #currentLabelMeta while its metadata is being fetched.

  /** @type {Array<'low_quality'|'incomplete'|'stale'>} */
  #FLAG_NAMES = ['low_quality', 'incomplete', 'stale'];

  // Field references — populated in #cacheElements().
  #els = {};

  #source = undefined;      // Set in showLabel().
  #redrawing = false;       // Set by #redrawShownLabel() for exactly one showLabel() call: keeps it out of the log.
  #readonly = false;        // Set per-label in #handleData() based on meta.from_current_user.
  #canEdit = false;         // Set per-label in #handleData() from meta.can_edit (#2575).
  #deleted = false;         // Set per-label in #handleData() from meta.deleted (#3591).
  #canRestore = false;      // Set per-label in #handleData() from meta.can_restore (#3591).
  #deletedHere = false;     // A delete made from this card, until another label shows: what Ctrl+Z undoes.
  #tagEditor;
  /** @type {LabelTypeDropdown} */
  #typeDropdown;
  /** @type {number[]} The hold and fade timers for the edit-status line; both are cleared when it is re-shown. */
  #editStatusTimers = [];

  /**
   * How long an edit-status message stays fully visible, in ms, before it starts fading.
   *
   * A confirmation is short: "Saved" is a glance, and the change it describes is already on screen in the
   * highlighted face or the new pill, so the line is reassurance rather than information. A failure is held far
   * longer — it is the only place the rollback is explained, and it asks the reader to try again.
   */
  static #EDIT_STATUS_HOLD_MS = 1000;
  static #EDIT_STATUS_HOLD_ERROR_MS = 5000;
  /** The least of an address worth showing before the meta strip wraps instead. */
  static #MIN_ADDRESS_WIDTH_PX = 60;

  /** How long a vote refresh may take; edits queued behind it wait this long at most. */
  static #REFRESH_TIMEOUT_MS = 10000;
  // A type change's status carries the Undo, which needs time to be read and hit.
  static #EDIT_STATUS_HOLD_UNDO_MS = 8000;

  /**
   * Fade-out duration in ms; must match the transition on .label-detail__edit-status.
   *
   * Also the reason the hold can be as short as it is: the text is not removed until the fade ends, so the node
   * outlives the hold by this much. Screen readers announce on insertion, but taking the content away within a
   * beat of adding it has been observed to lose the announcement, and hold + fade stays clear of that.
   */
  static #EDIT_STATUS_FADE_MS = 400;
  #editQueue = Promise.resolve(); // Saves run in click order, so the last response is the one shown.
  #noImagery = false;  // Set per-label once setPano() resolves; true when no navigable imagery could be loaded.
  #panoLoading = false;     // True from #handleData() until this label's setPano() resolves. See #interactionBlocked.
  #validationCounts = { Agree: null, Disagree: null, Unsure: null };
  #flags = { low_quality: null, incomplete: null, stale: null };
  #prevAction = null;
  #taskId = null;
  #aiValidation;
  #comments = [];
  #myCommentIdx;
  #commentStatusTimer = null;
  #editingComment = false;
  // Keeps the comment section up after the reader deletes theirs, so the "deleted" note and focus have a place to land.
  #deletedComment = false;
  // Words a refused pop-up save handed to the box, holding it open over a vote the pop-up would otherwise ask about.
  #holdingWords = false;
  // Set when held words reached the box while the pano was loading and it was disabled; focus follows once it isn't.
  #focusCommentOnLoad = false;
  // Set while a vote's reason pop-up is up: the comment box holds its state so the card never reflows under it.
  #awaitingReason = false;
  #quietClose = false;
  // Bumped by each comment save or delete, so a refresh fetched before one doesn't overwrite it.
  #commentWrites = 0;
  #escapeCancelledEdit = false;  // Set on an Escape keydown that ended an edit; read by the matching keyup.
  // A vote POST, and a reason pick, in flight for the label on screen. Either locks both the vote controls and the
  // reason pop-up: a reason explains the vote on record, so neither may move while the other is being written (#5475).
  #votePending = false;
  #pickPending = false;
  /** @type {?HTMLElement} The control that cast the vote in flight, where its reason pop-up will hang (#5475). */
  #voteAnchor = null;
  /** @type {?HTMLElement} Set by a keyboard shortcut ahead of the click it dispatches, since that click lands on the
   * overlay button, which is invisible without hover; the thumb is the anchor a shortcut vote gets. */
  #shortcutAnchor = null;
  #shareWidget;
  #storySection;
  #highlightStoryId;
  #metaRowObserver;
  #panoControlsObserver;

  /** @type {?PanoImageAdjustmentsPopover} The image adjustments panel (#6248); null on markup without the pill. */
  #imageAdjustmentsPopover = null;
  /**
   * @type {?Record<string, number>} Settings the page opened with, carried in from an earlier visit; null at the
   * defaults, and once logged.
   */
  #restoredImageAdjustments = null;

  /**
   * @param {HTMLElement} root - The host element containing the labelDetail markup (see labelDetail.scala.html).
   * @param {object} opts
   * @param {boolean} opts.admin - If true, this is an admin UI, so additional info can be shown.
   * @param {typeof PanoViewer} opts.viewerType - The type of pano viewer to initialize.
   * @param {string} opts.viewerAccessToken - An access token for requesting pano viewer images.
   * @param {string} [opts.currUsername] - Username of the current viewer; identifies comments from this user.
   * @param {(action: ?('Agree'|'Disagree'|'Unsure'), meta: Record<string, any>) => void} [opts.onVote] - Fired after
   *      a vote is successfully submitted, with null when the user cleared their vote (#4653). Hosts use this to sync
   *      upstream UI (e.g. recolor a Gallery card).
   * @param {(meta: Record<string, any>) => void} [opts.onEdit] - Fired with the updated metadata after an edit to
   *      the label's type, severity or tags is saved (#2575, #3671), so hosts that cache label data (Gallery's
   *      cards, the LabelMap's layers) can stay in sync.
   * @param {(meta: Record<string, any>) => void} [opts.onComments] - Fired when the comment list changes, so hosts
   *      that cache it (Gallery's cards) stay in sync.
   * @param {(meta: Record<string, any>) => void} [opts.onDelete] - Fired after a delete or restore from the card
   *      (#3591), `meta.deleted` saying which, so a host that draws the label itself can sync its marker.
   * @param {string} [opts.panoOverlaySource] - Source recorded when voting via the pano overlay buttons.
   * @param {string} [opts.voteColumnSource] - Source recorded when voting via the column vote buttons.
   * @param {boolean} [opts.showLabelMapLink] - Show a footer link to this label on /labelMap (for hosts that
   *     aren't the LabelMap itself).
   * @param {boolean} [opts.showExploreHereLink] - Show a footer link that opens Explore at this label's pano and
   *     point of view (#4637).
   * @param {?number} [opts.highlightStoryId] - Story to scroll to and highlight once its label's story list loads,
   *     for story-anchored share links (/label/:id?storyId=, #4722). One-shot; see StorySection.
   * @param {() => boolean} [opts.isOpen] - Whether the card is on screen right now, which the keyboard shortcuts
   *     (#5194) will not fire without. Only inline hosts that show and hide their panel need it (Gallery's
   *     expanded view): a <dialog> host answers for itself, and a host that never hides the card (the share page,
   *     where the card *is* the page) has nothing to answer.
   */
  constructor(root, opts) {
    this.#root = root;
    this.#admin = opts.admin;
    this.#viewerType = opts.viewerType;
    this.#viewerAccessToken = opts.viewerAccessToken;
    this.#currUsername = opts.currUsername;
    this.#onVote = opts.onVote;
    this.#onEdit = opts.onEdit;
    this.#onComments = opts.onComments;
    this.#onDelete = opts.onDelete;
    this.#panoOverlaySource = opts.panoOverlaySource;
    this.#voteColumnSource = opts.voteColumnSource;
    this.#showLabelMapLink = !!opts.showLabelMapLink;
    this.#showExploreHereLink = !!opts.showExploreHereLink;
    this.#highlightStoryId = opts.highlightStoryId || null;
    this.#isOpenHook = opts.isOpen || null;
  }

  /**
   * Builds a LabelDetail and its pano manager (whose viewer is created on the first showLabel()).
   *
   * @param {HTMLElement} root
   * @param {ConstructorParameters<typeof LabelDetail>[1]} opts - See the constructor.
   * @returns {Promise<LabelDetail>} Resolves once the view is wired and ready for showLabel().
   */
  static async create(root, opts) {
    const detail = new LabelDetail(root, opts);
    await detail.#init();
    return detail;
  }

  /**
   * Scoped querySelector: finds a single element within the host root.
   * @param {string} sel
   * @returns {?HTMLElement}
   */
  #q(sel) {
    return this.#root.querySelector(sel);
  }

  // ───────────────────────────────────────────────────────────────────
  // Init
  // ───────────────────────────────────────────────────────────────────

  /**
   * One-time setup: caches element references, wires event handlers, and builds the pano manager.
   */
  async #init() {
    this.#cacheElements();
    this.#tagEditor = new TagEditor(this.#els.tags);
    this.#typeDropdown = new LabelTypeDropdown(this.#els.title, this.#els.typePopover, {
      onOpen: () => this.#prepareTypePicker(),
      onPick: (labelType) => this.#submitEdit({ labelType, severity: this.#severityAfterTypeChange(labelType) }),
      hint: i18next.t('common:label-type-picker.change-type-hint'),
    });
    this.#wireHandlers();
    this.#wireKeyboard();

    this.panoManager = await PopupPanoManager.create(
      this.#els.svHolder,
      this.#els.panoOverlay,
      this.#admin,
      this.#viewerType,
      this.#viewerAccessToken,
    );
    // The crop setPano() reported shown failed for good, so there's nothing left to judge (#5861).
    this.panoManager.onFallbackLost = () => {
      this.#noImagery = true;
      this.#applyInteractionLock();
    };
    this.panoManager.onShowImageryPress = (viaKeyboard) => this.#logAction('ShowImagery', viaKeyboard);

    this.#initInfoPopover();
    this.#initHideLabelToggle();
    this.#initImageAdjustments();
    this.#initShareWidget();
    this.#initStorySection();

    // Static section-header tooltip; per-control tooltips are set as content renders.
    const tagsTitle = this.#q('.label-detail__col--tags .label-detail__col-title');
    LabelDetail.#setTooltip(tagsTitle, i18next.t('labelmap:tags-tooltip'));

    // Re-fit the meta strip whenever the card's width changes (mobile, rotation, window resize). Toggling the
    // strip's own child visibility never changes the observed row's width, so this can't feed back on itself.
    if (typeof ResizeObserver !== 'undefined') {
      this.#metaRowObserver = new ResizeObserver(() => this.#fitMetaRow());
      this.#metaRowObserver.observe(this.#els.metaRow);
    }

    // Seed the all-time counts so a validation here can celebrate a newly unlocked validation badge.
    BadgeAchievements.seedCounts();
  }

  /**
   * Wires the pano's Hide-label toggle (#2477). Built after the pano manager, which is what its changes act on.
   */
  #initHideLabelToggle() {
    new LabelVisibilityToggle({
      buttons: [this.#els.hideLabelButton],
      text: {
        hide: i18next.t('common:hide-label'),
        show: i18next.t('common:show-label'),
        hideTooltip: i18next.t('common:hide-label-tooltip'),
        showTooltip: i18next.t('common:show-label-tooltip'),
      },
      onChange: (visible, { viaClick }) => {
        this.panoManager.setLabelsHidden(!visible);
        if (viaClick) this.#logAction(visible ? 'ShowLabel' : 'HideLabel');
      },
    });
  }

  /**
   * Wires the Image pill to the shadows/brightness/contrast panel Explore and Validate have (#6248), on the settings
   * they share. Needs no pano viewer: the elements the filter goes on exist before one is built.
   */
  #initImageAdjustments() {
    const { imageAdjustButton: pill, imageAdjustPanel: panel, hideLabelButton, position, panoWrap } = this.#els;
    if (!pill || !panel || !this.panoManager.adjustableImagery) return;

    const model = new PanoImageAdjustments(this.panoManager.adjustableImagery());
    if (!model.isDefault()) this.#restoredImageAdjustments = model.values();

    // Paging on closes the panel only after the card has moved to the next label, so its events keep the label it was
    // opened on. That is the one asked for, since the pill is there while a label's metadata is still on its way.
    let labelId;
    const log = (action) => this.#logAction(action, false, labelId);
    this.#imageAdjustmentsPopover = new PanoImageAdjustmentsPopover(model, pill, panel, {
      placement: 'below',
      followScroll: true,
      onOpen: () => {
        labelId = this.#requestedLabelId;
        log('ImageAdjustmentsOpen');
      },
      onClose: (via) => log(`ImageAdjustmentsClose_via=${via}`),
      onChange: (values) => log(`ImageAdjustmentsChange_${LabelDetail.#imageAdjustmentsNote(values)}`),
      onReset: () => log('ImageAdjustmentsReset'),
    });

    // Hide Label's wording, the counter and the fonts all change what fits, not only the card's width.
    if (typeof ResizeObserver !== 'undefined') {
      this.#panoControlsObserver = new ResizeObserver(() => this.#fitPanoControls());
      for (const el of [panoWrap, hideLabelButton, pill, position]) {
        if (el) this.#panoControlsObserver.observe(el);
      }
    }
  }

  /**
   * @param {Record<string, number>} values - The image adjustments, as PanoImageAdjustments.values() gives them.
   * @returns {string} The values as they go in an event name, e.g. `shadows=40_brightness=100_contrast=100`.
   */
  static #imageAdjustmentsNote(values) {
    return PanoImageAdjustments.KEYS.map((key) => `${key}=${values[key]}`).join('_');
  }

  /**
   * Logs, once per page load, that the first label was seen under settings carried in from an earlier visit; the
   * panel's own events only cover edits made here. Waits for that label's metadata, since a fetch supplies its id.
   */
  #logRestoredImageAdjustments() {
    if (!this.#restoredImageAdjustments) return;
    const note = LabelDetail.#imageAdjustmentsNote(this.#restoredImageAdjustments);
    this.#restoredImageAdjustments = null;
    window.logWebpageActivity(
      `LabelDetail_ImageAdjustmentsRestored_${note}_labelId=${this.#currentLabelMeta.label_id}`,
    );
  }

  /**
   * Keeps the Image pill clear of the "k of N" counter and the imagery's edge (#6248): beside Hide Label when it fits
   * there, else in the top-right corner, and down to its icon when even that is too tight. Measured rather than set at
   * a breakpoint, since the fit turns on wording: Hide against Show, the language, the counter's digits.
   *
   * Idempotent, like #fitMetaRow: it always measures from the roomiest state, in one go. The pill dropping or regaining
   * its word does change a width the driving ResizeObserver watches, so that runs this once more, to the same result.
   */
  #fitPanoControls() {
    const { imageAdjustButton: pill, hideLabelButton, position, panoWrap } = this.#els;
    pill.classList.remove('label-detail__image-adjust--right', 'label-detail__image-adjust--compact');
    const width = panoWrap.clientWidth;
    // Both are 0 when hidden, and the pill can't be placed against imagery that isn't laid out.
    if (!width || !pill.offsetWidth) return;

    const gap = 6; // .label-detail__pano-controls' gap and inset.
    const inset = 10;
    // offsetWidth, not the counter's position: it is centered with a transform, which offsetLeft leaves out.
    const counterWidth = position?.offsetWidth ?? 0;
    const hideLabelEnd = inset + hideLabelButton.offsetWidth;
    const pillWidth = pill.offsetWidth;
    const leftLimit = counterWidth ? (width - counterWidth) / 2 - gap : width - inset;
    if (hideLabelEnd + gap + pillWidth <= leftLimit) return;

    pill.classList.add('label-detail__image-adjust--right');
    const taken = Math.max(hideLabelEnd, counterWidth ? (width + counterWidth) / 2 : 0);
    if (taken + gap + pillWidth > width - inset) pill.classList.add('label-detail__image-adjust--compact');
  }

  /**
   * Instantiates the ShareWidget on the footer share button. The widget is built once and re-pointed at the current
   * label in each #handleData() call via this.#shareWidget.setTarget().
   */
  #initShareWidget() {
    this.#shareWidget = new ShareWidget(/** @type {HTMLButtonElement} */ (this.#q('.label-detail__share-trigger')));
  }

  /**
   * Instantiates the StorySection on the stories disclosure (#4054). Built once; re-pointed at the current label in
   * each #handleData() call. Deliberately NOT part of #applyInteractionLock() — sharing a story about your own label
   * is a first-class use case, the inverse of the own-label validation lock.
   */
  #initStorySection() {
    this.#storySection = new StorySection(this.#root, {
      currUsername: this.#currUsername,
      highlightStoryId: this.#highlightStoryId,
    });
  }

  /**
   * Mounts a PanoInfoPopover into the .label-detail__info-button-host span. Accessor closures read from
   * #currentLabelMeta, which is updated on every showLabel() call.
   */
  #initInfoPopover() {
    const host = this.#q('.label-detail__info-button-host');

    // Resolve panoManager.panoViewer per use rather than capturing it: it swaps between the primary viewer and
    // Pannellum as labels are opened, and a captured viewer keeps describing the previously shown pano (#4813).
    // Undefined until a label has built a viewer, which the popover tolerates.
    const panoViewer = () => this.panoManager.panoViewer;
    new PanoInfoPopover(
      host,
      panoViewer,
      () =>
        this.#currentLabelMeta && { lat: this.#currentLabelMeta.camera_lat, lng: this.#currentLabelMeta.camera_lng },
      () => this.#currentLabelMeta && this.#currentLabelMeta.pano_id,
      () => this.#currentLabelMeta && this.#currentLabelMeta.street_edge_id,
      () => this.#currentLabelMeta && this.#currentLabelMeta.region_id,
      () => this.#currentLabelMeta && util.parseDate(this.#currentLabelMeta.image_capture_date),
      () => panoViewer()?.currPanoData?.getProperty('address') ?? null,
      () => this.#currentLabelMeta && {
        heading: this.#currentLabelMeta.heading, pitch: this.#currentLabelMeta.pitch, zoom: this.#currentLabelMeta.zoom,
      },
      false, // whiteIcon
      () => this.#logAction('PanoInfoButton'),
      () => this.#logAction('PanoInfoCopyToClipboard'),
      () => this.#logAction('PanoInfoViewInPano'),
      {
        id: () => this.#currentLabelMeta && this.#currentLabelMeta.label_id,
        linkLogging: (labelId) => this.#logAction('PanoInfoLabelLink', false, labelId),
      },
    );

    // The popover's own trigger is the (i) icon it appends into the host span; forward clicks on the rest of the
    // Details chip to it so the whole pill is one hit target. stopPropagation keeps the popover's outside-click
    // light-dismiss from seeing the original event and instantly re-closing the popover it just opened.
    const chip = this.#q('.label-detail__meta-cell--details');
    const infoImg = host.querySelector('img');
    infoImg.alt = ''; // The chip's visible "Details" text labels the control; a non-empty alt would be read twice.
    chip.addEventListener('click', (e) => {
      if (e.target !== infoImg) {
        e.stopPropagation();
        infoImg.click();
      }
    });
  }

  /**
   * Logs a card interaction to the webpage_activity table, tagged with the shown label.
   * @param {string} action - The interaction name, e.g. 'ViewOnLabelMap' (see docs/logged-events.md).
   * @param {boolean} [viaKeyboard=false] - The action came from the keyboard rather than a pointer. The two input
   *     paths are logged under different event names (`KeyboardShortcut_…` vs `Click_…`) so they stay countable
   *     apart, which is the convention every other tool's tracker follows.
   * @param {number} [labelId] - The label to log it under, where that may not be the one now shown.
   */
  #logAction(action, viaKeyboard = false, labelId = this.#currentLabelMeta?.label_id) {
    window.logWebpageActivity(
      `${viaKeyboard ? 'KeyboardShortcut' : 'Click'}_module=LabelDetail_action=${action}_labelId=${labelId}`,
    );
  }

  /**
   * Caches element references inside the host root. We use these to update content when showing labels.
   */
  #cacheElements() {
    const els = this.#els;
    els.svHolder = this.#q('.label-detail__pano');
    els.panoWrap = this.#q('.label-detail__pano-wrap');
    els.panoOverlay = this.#q('.label-detail__pano-overlay');
    els.title = this.#q('.label-detail__title');
    els.typePopover = this.#q('.label-type-popover');
    els.ownBadge = this.#q('.label-detail__own-badge');
    els.metaRow = this.#q('.label-detail__meta-row');
    els.timestamp = this.#q('.label-detail__timestamp');
    els.imageDate = this.#q('.label-detail__image-capture-date');
    els.viewsCell = this.#q('.label-detail__meta-cell--views');
    els.viewsDivider = this.#q('.label-detail__meta-divider--views');
    els.views = this.#q('.label-detail__views');
    els.addressCell = this.#q('.label-detail__meta-cell--address');
    els.addressDivider = this.#q('.label-detail__meta-divider--address');
    els.address = this.#q('.label-detail__address');
    els.severitySection = this.#q('.label-detail__col--severity');
    els.severity = this.#q('.label-detail__severity-faces');
    els.severityTitle = this.#q('.label-detail__severity-title');
    els.tags = this.#q('.label-detail__tags');
    els.tagsTitle = this.#q('.label-detail__tags-title');
    els.tagsEdit = this.#q('.label-detail__tags-edit');
    els.labeledWord = this.#q('.label-detail__labeled-word');
    // One status span per editable column, so a save's outcome is announced beside the control that produced it
    // rather than in a single shared slot the reader has to go looking for.
    els.editStatus = {
      type: this.#q('.label-detail__edit-status--type'),
      severity: this.#q('.label-detail__col--severity .label-detail__edit-status'),
      tags: this.#q('.label-detail__col--tags .label-detail__edit-status'),
    };
    els.descriptionSection = this.#q('.label-detail__description-section');
    els.description = this.#q('.label-detail__description');
    els.commentsSection = this.#q('.label-detail__comments-section');
    els.validatorComments = this.#q('.label-detail__validator-comments');
    els.commentsCount = this.#q('.label-detail__comments-count');
    els.descComments = this.#q('.label-detail__desc-comments');
    els.hideLabelButton = this.#q('.label-detail__hide-label');
    els.imageAdjustButton = this.#q('.label-detail__image-adjust');
    els.imageAdjustPanel = this.#q('.pano-image-adjustments');
    els.position = this.#q('.label-detail__position');
    els.labelMapLink = this.#q('.label-detail__labelmap-link');
    els.exploreHereLink = this.#q('.label-detail__explore-link');
    els.deleteButton = this.#q('.label-detail__delete');
    els.restoreButton = this.#q('.label-detail__restore');
    els.deletedNotice = this.#q('.label-detail__deleted-notice');
    els.commentRow = this.#q('.label-detail__comment-row');
    els.commentLabel = this.#q('.label-detail__comment-row label');
    els.commentInput = this.#q('.label-detail__comment-input');
    els.commentButton = this.#q('.label-detail__comment-submit');
    els.commentConfirm = this.#q('.label-detail__comment-confirmation');
    els.commentCancel = this.#q('.label-detail__comment-cancel');
    // Prev/next arrows, rendered only when the host asks for them (`withPaging`). The host owns their click
    // handlers; the card's arrow-key shortcuts go through the buttons, so whatever hides or disables one applies
    // to the keyboard as well.
    els.pagingPrev = this.#q('.label-detail__paging--prev');
    els.pagingNext = this.#q('.label-detail__paging--next');

    // Validation count display: <img> elements whose `src` is swapped between the four icon variants
    // (outline / filled / outline-ai / filled-ai) by #voteIconSrc.
    els.voteDisplay = this.#root.querySelector('.label-detail__vote-display');
    const voteEl = (variant, child) => this.#root.querySelector(`.label-detail__vote--${variant} ${child}`);
    els.voteIcons = {
      Agree:    voteEl('agree', '.label-detail__vote-icon'),
      Disagree: voteEl('disagree', '.label-detail__vote-icon'),
      Unsure:   voteEl('unsure', '.label-detail__vote-icon'),
    };
    els.voteButtons = {
      Agree:    this.#root.querySelector('.label-detail__vote--agree'),
      Disagree: this.#root.querySelector('.label-detail__vote--disagree'),
      Unsure:   this.#root.querySelector('.label-detail__vote--unsure'),
    };
    els.voteCounts = {
      Agree:    voteEl('agree', '.label-detail__vote-count'),
      Disagree: voteEl('disagree', '.label-detail__vote-count'),
      Unsure:   voteEl('unsure', '.label-detail__vote-count'),
    };
    // Each vote's icon and count together, the shape util.misc.animateVoteChange takes.
    els.voteTallies = Object.fromEntries(Object.keys(els.voteIcons).map((action) => (
      [action, { icon: els.voteIcons[action], count: els.voteCounts[action] }])));
    // Hover-reveal overlay buttons on the pano. Both these and the column buttons fire a vote.
    els.panoOverlayButtons = {
      Agree:    this.#root.querySelector('.label-detail__pano-overlay-button--agree'),
      Disagree: this.#root.querySelector('.label-detail__pano-overlay-button--disagree'),
      Unsure:   this.#root.querySelector('.label-detail__pano-overlay-button--unsure'),
    };

    if (this.#admin) {
      els.adminUsername = this.#q('.label-detail__admin-username');
      els.adminTask = this.#q('.label-detail__admin-task');
      els.adminViews = this.#q('.label-detail__admin-views');
      els.adminPrevVals = this.#q('.label-detail__admin-prev-validations');
      els.flagButtons = {
        low_quality: this.#q('.label-detail__flag-button[data-flag="low_quality"]'),
        incomplete:  this.#q('.label-detail__flag-button[data-flag="incomplete"]'),
        stale:       this.#q('.label-detail__flag-button[data-flag="stale"]'),
      };
    }
  }

  /**
   * Adds event listeners to buttons inside the host root. The host wrapper is responsible for the close button (popup
   * closes the dialog; gallery hides the inline panel) and for prev/next paging (gallery only). LabelDetail just emits
   * the close event via the data-action attribute.
   */
  #wireHandlers() {
    const els = this.#els;
    // Cross-surface hop into the LabelMap (only shown on hosts that aren't the LabelMap itself).
    els.labelMapLink.addEventListener('click', () => this.#logAction('ViewOnLabelMap'));
    els.exploreHereLink.addEventListener('click', () => this.#logAction('ExploreHere'));
    els.deleteButton.addEventListener('click', () => this.#deleteLabel());
    // `detail` 0 is the keyboard (Ctrl+Z, or Enter/Space on the button), logged apart from a click.
    els.restoreButton.addEventListener('click', (e) => this.#restoreLabel(e.detail === 0));
    // The three vote controls are toggles: clicking the one you already picked clears your vote (#4653). There's no
    // separate "clear" affordance — a dedicated control would cost card space for a rare action (Mikey, #4653).
    // buttonSource overrides #source for this specific button group; falls back to #source if null.
    // `detail === 0` marks a click the keyboard produced — the card's own A/D/U shortcut, or Enter/Space on the
    // focused button — which only the ClearVote event needs, since casting a vote is recorded by its own row.
    const voteHandler = (action, buttonSource) => (e) => {
      if (this.#votesLocked) return;
      // The reason pop-up hangs off the control that cast the vote (#5475); a shortcut names the thumb instead.
      this.#voteAnchor = this.#shortcutAnchor ?? e.currentTarget;
      this.#shortcutAnchor = null;
      this.#setVoteButtonsDisabled(true);
      this.#submitValidation(action, buttonSource || this.#source, this.#prevAction === action, e.detail === 0);
    };
    for (const action of Object.keys(els.panoOverlayButtons)) {
      els.panoOverlayButtons[action].addEventListener('click', voteHandler(action, this.#panoOverlaySource));
      els.voteButtons[action].addEventListener('click', voteHandler(action, this.#voteColumnSource));
      // Tells the open pop-up that a press here is a re-vote for it to follow, not a click outside to dismiss on.
      els.panoOverlayButtons[action].dataset.reasonAnchor = '';
      els.voteButtons[action].dataset.reasonAnchor = '';
      els.panoOverlayButtons[action].addEventListener('mouseleave', (e) => {
        e.currentTarget.classList.remove('is-just-voted');
      });

      // Hover preview of what clicking would do: the filled icon variant for a vote, and — on the option already
      // voted — the outline variant, previewing the vote being cleared.
      const btn = els.voteButtons[action];
      const img = els.voteIcons[action];
      btn.addEventListener('mouseenter', () => {
        if (this.#interactionBlocked) return;
        img.src = LabelDetail.#voteIconSrc(action, this.#prevAction !== action, this.#aiValidation === action);
      });
      btn.addEventListener('mouseleave', () => {
        if (this.#interactionBlocked) return;
        this.#renderVoteIcons();
      });
    }

    // Editing (#2575): a face click saves that severity; the Tags control opens the tag editor and saves on close.
    els.severity.querySelectorAll('.severity-button').forEach((face) => {
      face.addEventListener('click', () => {
        if (!this.#editingEnabled) return;
        this.#submitEdit({ severity: Number(face.dataset.severity) });
      });
    });
    els.tagsEdit.addEventListener('click', () => {
      if (!this.#editingEnabled) return;
      if (this.#tagEditor.isOpen) this.#finishTagEditing();
      else this.#startTagEditing();
    });
    els.commentInput.addEventListener('input', () => {
      els.commentButton.classList.toggle('is-active', els.commentInput.value.trim().length > 0);
    });
    els.commentInput.addEventListener('keydown', (e) => {
      // Safari reports the Enter that confirms an IME composition with isComposing false but keyCode 229, the
      // "composing" sentinel; neither `code` nor `key` carries it, so this is the one place the deprecated field is
      // the only signal.
      // eslint-disable-next-line no-restricted-properties
      if (e.isComposing || e.keyCode === 229) return;
      if (e.key === 'Enter') {
        e.preventDefault();
        if (this.#interactionBlocked) return;
        const comment = els.commentInput.value.trim();
        if (comment) this.#submitComment(comment);
      } else if (e.key === 'Escape') {
        // Swallow the first Escape so it only blurs the input. Second esc will close the dialog.
        e.preventDefault();
        e.stopPropagation();
        // Mid-edit that first Escape does more than blur: it abandons the edit, which is the way out a reader
        // reaches for when they opened the box by mistake. Focus deliberately stays in the input until the matching
        // keyup — see the keyup handler below.
        this.#escapeCancelledEdit = this.#editingComment;
        if (this.#editingComment) this.#cancelCommentEdit(false);
      }
    });
    // Same method for swallowing first Escape, but need to use 'keyup' for Gallery — where the shortcut handler is
    // on `window` and stands down only for an INPUT/TEXTAREA (`KeyboardManager.#documentKeyUp`). So the focus move
    // that ends an edit has to wait for this event: hand focus to a <button> during keydown and the keyup arrives
    // here on the button instead, past both this listener and that guard, and Escape closes the whole expanded view
    // on the same press that cancelled the edit.
    els.commentInput.addEventListener('keyup', (e) => {
      if (e.key === 'Escape') {
        e.stopPropagation();
        if (this.#escapeCancelledEdit) {
          this.#escapeCancelledEdit = false;
          this.#focusCommentEditButton();
        } else {
          els.commentInput.blur();
        }
      }
    });
    els.commentButton.addEventListener('click', () => {
      const comment = els.commentInput.value.trim();
      if (comment) this.#submitComment(comment);
    });
    els.commentCancel.addEventListener('click', () => this.#cancelCommentEdit());

    if (this.#admin) {
      for (const flag of this.#FLAG_NAMES) {
        els.flagButtons[flag].addEventListener('click', () => this.#setFlag(flag, !this.#flags[flag]));
      }
    }
  }

  // ───────────────────────────────────────────────────────────────────
  // Keyboard shortcuts (#5194)
  // ───────────────────────────────────────────────────────────────────

  /**
   * The vote each shortcut casts, keyed the way KeyboardShortcuts.keyOf names a key: by the letter printed on it, so
   * the card reads the same keys as Validate on any layout (#5618). A/Y for agree and D/N for disagree are the pairs
   * Validate and Gallery have long offered, kept so the muscle memory carries over.
   */
  static #VOTE_KEYS = {
    KeyA: 'Agree', KeyY: 'Agree', KeyD: 'Disagree', KeyN: 'Disagree', KeyU: 'Unsure',
  };

  /**
   * Which way each paging shortcut moves. S sits between A and D, so the left hand can vote and move on without
   * reaching for the arrows, the way S submits and moves on in Validate (#5883).
   */
  static #PAGING_KEYS = { ArrowLeft: 'prev', ArrowRight: 'next', KeyS: 'next' };

  /**
   * Listens for the card's shortcuts: left/right arrows (and S) page to the previous/next label, and A/Y, D/N and U
   * cast agree, disagree and unsure (#5194).
   *
   * On `window`, in the capture phase, for two reasons that pull the same way. The card is often the frontmost
   * thing on the page with nothing inside it holding focus — Gallery's expanded view opens from a click on an
   * `<img>`, which takes none — so a listener on the root would never see those keys at all. And every pano viewer
   * registers a window-capture listener that `stopPropagation()`s the arrow keys (plus A/D/W/S on GSV) to keep
   * them from steering the imagery, which ends the dispatch there: a bubble-phase listener anywhere on the page
   * would be dead on exactly the keys this handles. #ownsKeyboard() is what keeps a window-wide listener honest.
   */
  #wireKeyboard() {
    window.addEventListener('keydown', (e) => this.#handleShortcut(e), { capture: true });
  }

  /**
   * Runs the shortcut for a keypress this card owns, then claims the event so nothing else acts on it too.
   *
   * The shortcuts drive the card's own buttons rather than reaching past them, so each action keeps one code path:
   * the host's paging and logging, and every hidden/disabled guard already on the control, apply unchanged to the
   * keyboard. A key whose button isn't there to press is left alone entirely — no preventDefault, no
   * stopPropagation — so the page keeps whatever it would otherwise do with it (the arrows still scroll).
   *
   * @param {KeyboardEvent} e
   */
  #handleShortcut(e) {
    if (LabelDetail.#isUndoChord(e)) {
      this.#pressUndo(e);
      return;
    }
    if (!this.#ownsKeyboard(e)) return;

    const key = KeyboardShortcuts.keyOf(e);
    // Focus on a reason chip (#5475): the arrows move along the chips (ReasonChips' own handler), not through the
    // labels; every other key is still the card's, so A/D/U vote from a chip as from anywhere else.
    if (key.startsWith('Arrow') && reasonPopover().containsFocus()) return;

    const vote = LabelDetail.#VOTE_KEYS[key];
    const paging = LabelDetail.#PAGING_KEYS[key];
    // Paging away throws out words typed into "Other…" but not yet saved, so a paging key waits until they are.
    if (paging && reasonPopover().isOpenFor(this.#root) && reasonPopover().hasUnsavedWords) return;
    let button = null;
    if (vote) button = this.#els.panoOverlayButtons[vote];
    else if (paging) button = paging === 'next' ? this.#els.pagingNext : this.#els.pagingPrev;
    if (!button || button.hidden || button.getAttribute('aria-disabled') === 'true') return;

    e.preventDefault();
    e.stopPropagation();
    // A shortcut has no pointer on a control, so its reason pop-up hangs off the thumb in the Validations column,
    // which is on screen whatever the mouse is doing; the overlay button below is only there under hover.
    if (vote) this.#shortcutAnchor = this.#els.voteButtons[vote];
    // A click whose `detail` is 0 — exactly what the browser fires for a button reached with Tab and pressed with
    // Enter or Space — so the handlers behind these buttons can still log the keyboard apart from the mouse (the
    // idiom Navbar.js uses).
    button.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, view: window, detail: 0 }));
  }

  /**
   * The rating a label keeps when it becomes `labelType`: the one on screen when both types read a 1-3 rating the same
   * way, else none. A Quality rating says nothing about a Severity one, and an unrated type carries no rating at all.
   * @param {string} labelType - The type the label is becoming.
   * @returns {?number}
   */
  #severityAfterTypeChange(labelType) {
    const meta = this.#currentLabelMeta;
    const sameScale = util.misc.labelTypeHasSeverity(labelType)
      && util.misc.getRatingScale(labelType) === util.misc.getRatingScale(meta.label_type);
    return sameScale ? meta.severity ?? null : null;
  }

  /** @returns {boolean} Ctrl+Z or Cmd+Z, the undo chord on every platform. */
  static #isUndoChord(e) {
    return (e.ctrlKey || e.metaKey) && !e.shiftKey && !e.altKey && KeyboardShortcuts.keyOf(e) === 'KeyZ';
  }

  /**
   * Presses the Undo on screen: the type-change status line's (#3671), else Restore for a delete made from this
   * card (#3591). Otherwise the chord is the page's, and a text field's.
   * @param {KeyboardEvent} e
   */
  #pressUndo(e) {
    const typeUndo = this.#els.editStatus.type.querySelector('.label-detail__edit-status-action');
    const restore = this.#els.restoreButton;
    const restoreUp = this.#deletedHere && !restore.hidden;
    const undo = restoreUp ? restore : typeUndo;
    const target = e.target instanceof Element ? e.target : null;
    if (!undo || !this.#isShowing || target?.closest('input, textarea, [contenteditable]')) return;
    e.preventDefault();
    e.stopPropagation();
    undo.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, view: window, detail: 0 }));
  }

  /**
   * Whether a keypress is this card's to act on: the card has to be the frontmost thing on the page *and* the
   * keypress has to have been aimed at it (#5194). The listener is window-wide, so this is the whole of the scope.
   *
   * @param {KeyboardEvent} e
   * @returns {boolean}
   */
  #ownsKeyboard(e) {
    // Chords belong to the browser and the OS — Alt+Left is Back, Cmd/Ctrl+A selects the page — and a repeat is a
    // key being held, which shouldn't page through labels at the OS repeat rate.
    if (e.ctrlKey || e.metaKey || e.altKey || e.repeat) return false;
    if (!this.#isShowing) return false;
    // The open image adjustments panel has the keyboard to itself, its buttons and blank areas included (#6248).
    if (this.#imageAdjustmentsPopover?.isOpen()) return false;

    const target = e.target instanceof Element ? e.target : null;
    // A typed "a" has to stay an "a", and the arrows have to move the caret: the comment box is inside the card.
    if (target?.closest('input, textarea, select, [contenteditable=""], [contenteditable="true"]')) return false;
    if (this.#typeDropdown.contains(target)) return false; // Its chips are buttons; A/D/U must not vote.

    const hostDialog = this.#root.tagName === 'DIALOG' ? this.#root : null;
    const active = document.activeElement;

    // Focus inside the card. Anything stacked over it still owns the keyboard while it is up, and the story
    // composer and the story photo lightbox are rendered *inside* the card's own markup — so being inside the
    // card doesn't settle it. The innermost open <dialog> around the focused control has to be the card itself
    // on a popup host, and none at all on an inline one.
    if (active && this.#root.contains(active)) return active.closest('dialog') === hostDialog;
    // The reason pop-up is the card's too, though it lives in the top layer outside the card's markup (#5475).
    if (active && reasonPopover().isOpenFor(this.#root) && reasonPopover().containsFocus()) return true;

    // Focus nowhere in particular, which the card owns just as much. It is the resting state on an inline host,
    // where the click that opens the card takes no focus (a Gallery card is an `<img>`). On a popup host it is
    // reached constantly *while paging*: whenever the control holding focus stops being focusable under the
    // reader, the browser drops focus to the body, and paging is full of that — the comment box disables while
    // the next label's imagery loads, the comment list and the pano viewer are rebuilt for the new label. A modal
    // popup is still the only thing on the page that can be typed at in that state, so the key is the card's.
    if (active && active !== document.body && active !== document.documentElement) return false;

    // With no focused node there is no ancestry to read the top layer off, so ask the document instead: any open
    // dialog that isn't this card's own host is above the card, whether it lives inside the card's markup (the
    // story composer) or elsewhere on the page (ConfirmDialog's).
    return !Array.from(document.querySelectorAll('dialog[open]')).some((d) => d !== hostDialog);
  }

  /**
   * Whether the card is on screen, which the shortcuts don't fire without. A <dialog> host answers for itself; an
   * inline host that shows and hides its panel says so through opts.isOpen; one that never hides it (the share
   * page, where the card *is* the page) needs neither. A root taken out of the document is never showing — a card
   * the host replaced shouldn't keep answering keys from its detached copy of the markup.
   *
   * @returns {boolean}
   */
  get #isShowing() {
    if (!this.#root.isConnected) return false;
    if (this.#isOpenHook) return !!this.#isOpenHook();
    return this.#root.tagName === 'DIALOG' ? this.#root.open : true;
  }

  /**
   * Saves a tag pick still open, as Done would, and closes the image adjustments panel; for a host closing the card,
   * which is a way out like paging.
   */
  saveOpenEdits() {
    if (this.#tagEditor.isOpen) this.#finishTagEditing();
    this.#imageAdjustmentsPopover?.close('host');
  }

  // ───────────────────────────────────────────────────────────────────
  // Show a label
  // ───────────────────────────────────────────────────────────────────

  /**
   * Shows the given label. Accepts either a label id (in which case the metadata is fetched from the server) or a
   * pre-built meta object (in which case it's rendered directly — used by Gallery, which already has the data in
   * memory from its initial fetch).
   *
   * An arrow instance field (not a prototype method) because LabelPopup detaches and re-invokes it.
   *
   * Every call logs `LabelDetail_Show_labelId=<id>_source=<source>` (#5139) — the card's only open signal, since
   * the hosts open it from map clicks, deep links, list rows and the paging arrows alike (docs/logged-events.md).
   * It is logged before the fetch, so an open counts even when the label then fails to load. A redraw of the label
   * already on screen is not an open, so it comes through #redrawShownLabel() and stays out of the count.
   *
   * @param {number|object} idOrMeta - Either a label id (number) to fetch, or a pre-built meta object.
   * @param {string} source - The UI that created the popup (recorded with validations).
   * @returns {Promise<object>} The label metadata payload that was rendered.
   */
  showLabel = async (idOrMeta, source) => {
    // Read and cleared before any await, so the suppression covers this one call and never a later, real open.
    const redraw = this.#redrawing;
    this.#redrawing = false;
    const labelId = typeof idOrMeta === 'object' && idOrMeta !== null
      ? /** @type {Record<string, any>} */ (idOrMeta).label_id
      : idOrMeta;
    this.#requestedLabelId = labelId;
    if (!redraw) {
      window.logWebpageActivity(`LabelDetail_Show_labelId=${labelId}_source=${source}`);
    }

    this.#source = source;
    this.#resetVoteButtonStyles();
    // A reason pop-up still up belongs to the label being left; closed quietly, since nobody dismissed it.
    this.#closeReasonPopoverQuietly();
    this.panoManager.clearLabels();

    if (typeof idOrMeta === 'object' && idOrMeta !== null) {
      this.#handleData(idOrMeta);
      return idOrMeta;
    }

    // The viewer's build (its first time) and this label's fetch are independent; run them side by side so a first
    // open pays for the longer of the two rather than their sum.
    this.panoManager.warmUp();
    const url = this.#admin ? `/adminapi/label/id/${labelId}` : `/label/id/${labelId}`;
    let meta;
    try {
      const response = await fetch(url, { method: 'GET', headers: { 'Content-Type': 'application/json' } });
      if (!response.ok) {
        alert('Server error. Most likely a label with this ID did not exist.');
        throw new Error(`HTTP error ${response.status}`);
      }
      meta = await response.json();
    } catch (err) {
      // The card still shows the last label, unless another has been asked for since.
      if (this.#requestedLabelId === labelId) this.#requestedLabelId = this.#currentLabelMeta?.label_id;
      throw err;
    }
    this.#handleData(meta);
    return meta;
  };

  /**
   * Reloads the label already on screen, for a save the server refused because the label changed under the card.
   * It goes through `this.showLabel` rather than the fetch-and-render body directly, because a LabelPopup host
   * has replaced that with its wrapper, whose onMetadata callback is what tells LabelMap the label's new type; the
   * flag only keeps the redraw out of the open count (#5139). That holds only while every such wrapper calls the
   * inner showLabel() before its own first await (LabelPopup's and the admin dashboard's both do): a wrapper that
   * awaited first would let a real open slip in while the flag is up, and that open would go uncounted.
   *
   * The label is re-shown with the source it was shown with, never a vote button's source: that would become the
   * card's source for later edits and deletes, and a LabelPopup host's source for the next paging event.
   *
   * @param {number} labelId - The ID of the label being redrawn, which is the one currently shown.
   * @returns {Promise<void>} Resolves once the label has been redrawn.
   */
  async #redrawShownLabel(labelId) {
    this.#redrawing = true;
    try {
      await this.showLabel(labelId, this.#source);
    } finally {
      // A wrapper that threw before reaching the inner showLabel() would otherwise leave the next open unlogged.
      this.#redrawing = false;
    }
  }

  /**
   * Populates the view with the label metadata fetched (or passed in directly) by showLabel().
   * @param {Record<string, any>} meta - The label metadata payload.
   */
  #handleData(meta) {
    const els = this.#els;
    // Paging on with a tag pick open saves it, as Done would; it was made on the label being left, so it is saved
    // before that label stops being the current one. A redraw of the same label drops the pick instead, since the
    // redraw is there because the label changed under it.
    if (this.#tagEditor.isOpen && this.#currentLabelMeta?.label_id !== meta.label_id) this.#finishTagEditing();
    this.#currentLabelMeta = meta;
    this.#logRestoredImageAdjustments();

    // Read-only mode for the user's own labels — no validating/commenting. Imagery availability is unknown until
    // setPano() resolves below, so assume it's present for now and re-apply the lock once we know. Submitting is
    // held until then either way: there's nothing on screen to judge yet, and nothing that describes this label.
    this.#readonly = !!meta.from_current_user;
    this.#noImagery = false;
    this.#panoLoading = true;
    // The server decides who may edit (the labeler and admins, #2575); the card only mirrors its answer. Settled
    // before the lock is applied, since #applyEditLock() reads it.
    this.#canEdit = !!meta.can_edit;
    this.#deleted = !!meta.deleted;
    this.#canRestore = !!meta.can_restore;
    this.#deletedHere = false;
    if (this.#tagEditor.isOpen) this.#tagEditor.close();
    this.#applyInteractionLock();

    this.#showEditStatus('');
    this.#applyOwnLabelWording();
    els.ownBadge.hidden = !meta.from_current_user;
    const ownLabel = i18next.t('labelmap:own-label');
    els.ownBadge.setAttribute('aria-label', ownLabel);
    LabelDetail.#setTooltip(els.ownBadge, ownLabel);

    const labelPov = { heading: meta.heading, pitch: meta.pitch, zoom: meta.zoom };

    // Plain-object label shape consumed by PopupPanoManager.
    const popupLabel = {
      labelId: meta.label_id,
      label_type: meta.label_type,
      canvasX: meta.canvas_x,
      canvasY: meta.canvas_y,
      // The frame the click was made in (#5085); the boxed 720x480 covers payloads that predate the columns.
      originalCanvasWidth: meta.canvas_width ?? util.EXPLORE_CANVAS_WIDTH,
      originalCanvasHeight: meta.canvas_height ?? util.EXPLORE_CANVAS_HEIGHT,
      // The imagery the click was made on decides the fov it was projected with (#5083).
      panoSource: meta.pano_source,
      pov: labelPov,
      streetEdgeId: meta.street_edge_id,
      aiGenerated: meta.ai_generated,
      cropMarker: meta.crop_marker || null,
    };
    this.panoManager.setLabel(popupLabel);
    // Accept a pre-constructed backup_image object (Gallery path) or build from server fields (API path).
    const backupImage = meta.backup_image || buildBackupImageData(meta);
    // setPano() resolves to whether a viewable image of the label was shown — live/Pannellum imagery or the static
    // crop. It's only false for the "imagery not available" panel, i.e. nothing to look at. Lock validating/
    // commenting only in that case: if the user can see the label in an image (crop included), they can validate it.
    const attribution = (meta.pano_data && meta.pano_data.attribution) || null;
    this.panoManager.setPano(meta.pano_id, labelPov, meta.crop_url, meta.expired, backupImage, attribution)
      .then((imageShown) => {
        // Guard against a newer label having been opened while this resolved.
        if (this.#currentLabelMeta !== meta) return;
        this.#noImagery = !imageShown;
        this.#panoLoading = false;
        this.#applyInteractionLock();
        if (this.#focusCommentOnLoad) {
          this.#focusCommentOnLoad = false;
          const input = this.#els.commentInput;
          if (!input.disabled && this.#els.commentRow.classList.contains('is-open')) input.focus();
        }

        // The live imagery's metadata may carry an address the label payload didn't. Only read it when the shown
        // pano is actually this label's on the primary viewer — on the static-crop fallback, currPanoData still
        // describes whatever pano the viewer showed last.
        const panoData = this.panoManager.panoViewer?.currPanoData;
        const livePano = imageShown && this.panoManager.activeViewerName === 'Default'
          && panoData && panoData.getPanoId() === meta.pano_id;
        const address = (livePano && panoData.getProperty('address'))
          || meta.pano_data?.address || meta.backup_image?.address || null;
        // Link the address to the provider's public viewer only when live imagery actually loaded — for an
        // expired pano the provider link would land on a "no imagery here" page.
        if (address) this.#showAddress(address, livePano ? this.#panoLink(meta) : null);

        if (imageShown) this.#showPanHintOnce();
      })
      .catch((err) => {
        // setPano() resolves its own failures into the fallback chain, so a rejection here means the pipeline broke
        // outright. Land on "no imagery" rather than leaving the card locked on a load that will never finish.
        if (this.#currentLabelMeta !== meta) return;
        console.error('setPano failed; treating the label as having no imagery:', err);
        this.#noImagery = true;
        this.#panoLoading = false;
        this.#applyInteractionLock();
      });

    // Validation counts + AI validation.
    this.#validationCounts.Agree = meta.num_agree;
    this.#validationCounts.Disagree = meta.num_disagree;
    this.#validationCounts.Unsure = meta.num_unsure;
    this.#prevAction = meta.user_validation;
    this.#aiValidation = meta.ai_validation;
    this.#renderVoteCounts();
    this.#renderVoteIcons();

    // Admin flags.
    if (this.#admin) {
      this.#flags.low_quality = meta.low_quality;
      this.#flags.incomplete = meta.incomplete;
      this.#flags.stale = meta.stale;
      this.#renderFlagButtons();
    }

    this.#typeDropdown.setOpen(false);
    this.#typeDropdown.setType(meta.label_type);
    const labelTypeName = util.misc.labelTypeName(meta.label_type);

    // Cross-surface hop to the LabelMap, which opens this label's popup and pulses its map location.
    if (this.#showLabelMapLink) {
      els.labelMapLink.href = `/labelMap?labelId=${meta.label_id}`;
      els.labelMapLink.hidden = false;
    }

    // Drop into Explore at this label (#4637): an address-style drop-in (#4451) seeded at the label's coordinates,
    // with the label's pano + stored POV riding along so the user arrives facing what they clicked. The pano is
    // skipped when known-expired; either way the coordinates are the fallback if it fails to load (#4635). Paging
    // can move between labels with and without coordinates, so the link re-hides when there's nothing to seed.
    // /explore bounces phones to /mobileLanding, and phones do reach this card (/stories, /dashboard, /profile), so
    // there the link would only pull the reader away from the label they came to see.
    const canExploreHere = this.#showExploreHereLink && !util.isMobile()
      && Number.isFinite(meta.lat) && Number.isFinite(meta.lng);
    if (canExploreHere) {
      const exploreParams = new URLSearchParams({ lat: meta.lat, lng: meta.lng });
      // The POV rides along even without the pano: it's Explore's signal to face the label (rather than the
      // route direction) when it has to land on a different camera.
      if ([meta.heading, meta.pitch, meta.zoom].every(Number.isFinite)) {
        exploreParams.set('heading', meta.heading);
        exploreParams.set('pitch', meta.pitch);
        exploreParams.set('zoom', String(Math.round(meta.zoom)));
      }
      // A known-expired pano is skipped up front; the coordinates above are the seed instead.
      if (meta.pano_id && !meta.expired) exploreParams.set('panoId', meta.pano_id);
      const address = meta.pano_data?.address;
      if (address) exploreParams.set('placeName', address);
      els.exploreHereLink.href = `/explore?${exploreParams.toString()}`;
    }
    els.exploreHereLink.hidden = !canExploreHere;

    // Point the share widget at this label's public permalink (#456). The /label/:id route renders the label
    // spotlight page and serves the og:image crawlers embed in the share card.
    // The title feeds the native sheet and the email subject, so it carries the descriptive text, not "Share".
    const shareText = i18next.t('common:share.text', { labelType: labelTypeName });
    this.#shareWidget.setTarget({
      url: `${window.location.origin}/label/${meta.label_id}`,
      title: shareText,
      text: shareText,
    });

    this.#renderSeverity(meta.severity, meta.label_type);
    this.#renderTags(meta.tags);

    // Description text; #updateCommentRow shows or hides the section based on whether the labeler wrote one.
    els.description.textContent = meta.description ?? '';

    // Dates. Short month names keep the meta chips on one line (#4572). The clock time lives in its own span so
    // #fitMetaRow can drop it first when the row gets cramped.
    const labeled = new Date(meta.timestamp);
    els.timestamp.textContent = labeled.toLocaleDateString(i18next.language, util.SHORT_DATE);
    const timePart = document.createElement('span');
    timePart.className = 'label-detail__timestamp-time';
    timePart.textContent = `, ${labeled.toLocaleTimeString(i18next.language, { timeStyle: 'short' })}`;
    els.timestamp.appendChild(timePart);
    els.imageDate.textContent = util.monthYear(meta.image_capture_date, { short: true }) ?? '';

    // The server sends no count for a label with too few views to show (#6260). Before the address, which re-fits
    // the strip.
    const views = meta.view_count ?? null;
    els.viewsCell.hidden = views === null;
    els.viewsDivider.hidden = views === null;
    els.views.textContent = views?.toLocaleString(i18next.language) ?? '';

    // Address (#4489): seed from the stored pano address; the setPano() callback above upgrades to the live
    // imagery's value once it loads, which covers panos whose address hasn't been captured server-side yet.
    this.#showAddress(meta.pano_data?.address ?? meta.backup_image?.address ?? null);

    this.#loadComments(meta.comments);

    // The status message is per-label: without this, paging within its 1.5s leaves the last label's "Comment
    // Submitted" over this one.
    clearTimeout(this.#commentStatusTimer);
    els.commentConfirm.hidden = true;

    // Lived-experience stories (#4054): lazy per-label fetch, so the metadata payload stays untouched. The type name
    // rides along so the composer's title can name the label ("Write your story about this Missing Curb Ramp").
    // Withheld for the two types whose names aren't a thing you can have a story "about" — "…about this Other" and
    // "…about this Can't See the Sidewalk" don't read as English — leaving those on the generic title.
    const NO_STORY_SUBJECT = ['Other', 'Occlusion'];
    this.#storySection.setLabel(
      meta.label_id, NO_STORY_SUBJECT.includes(meta.label_type) ? null : labelTypeName);

    // Fill in some admin-only fields at the bottom if applicable.
    if (this.#admin) {
      this.#taskId = meta.audit_task_id;
      els.adminTask.textContent = meta.audit_task_id;
      // English only, like the rest of the section.
      const count = (n, noun) => `${n.toLocaleString('en')} ${noun}${n === 1 ? '' : 's'}`;
      els.adminViews.textContent = meta.admin_views
        ? `${count(meta.admin_views.views, 'view')} · ${count(meta.admin_views.page_loads, 'page load')}`
        : 'Unavailable';

      const userLink = document.createElement('a');
      userLink.href = `/admin/user/${encodeURI(meta.username)}`;
      userLink.textContent = meta.username;
      els.adminUsername.replaceChildren(userLink);

      const prevVals = meta.admin_data.previous_validations;
      els.adminPrevVals.replaceChildren();
      if (prevVals.length === 0) {
        els.adminPrevVals.textContent = i18next.t('common:none');
      } else {
        prevVals.forEach((pv, i) => {
          if (i > 0) els.adminPrevVals.appendChild(document.createElement('br'));
          const a = document.createElement('a');
          a.href = `/admin/user/${encodeURI(pv.username)}`;
          a.textContent = pv.username;
          els.adminPrevVals.appendChild(a);
          els.adminPrevVals.appendChild(
            document.createTextNode(`: ${i18next.t(`common:${camelToKebab(pv.validation)}`)}`),
          );
        });
      }
    }

    // If the user has already validated this label, mark the chosen vote on the pano overlay.
    if (meta.user_validation && !this.#readonly) this.#highlightVote(meta.user_validation);
    else this.#highlightVote(null);
    this.#updateCommentRow();
  }

  /** The prompt each vote puts on the comment box's label and placeholder. Its keys are also the votes that open it. */
  static #COMMENT_PROMPT_KEYS = {
    Agree: 'labelmap:why-agree',
    Disagree: 'labelmap:why-disagree',
    Unsure: 'labelmap:why-unsure',
  };

  /**
   * Shows the comment box alongside the user's vote, with a per-vote prompt: Disagree/Unsure ask for the
   * reasoning behind the dispute, Agree invites an optional note (#5015). Comments stay tied to a vote —
   * open-ended notes about a place belong to lived-experience stories (#4054), not here.
   *
   * Once the user has a comment on this label the box closes and their comment carries Edit/Delete instead, the same
   * way a story of your own replaces the "share your story" CTA (`StorySection`). A comment is unique per
   * (label, user), so a second submission silently replaced the first — an open, inviting box above your own comment
   * offered exactly the action that destroyed it.
   *
   * Revealing the box never moves focus into it, whichever way the vote was cast. A vote is usually one step of a
   * run through labels — page, judge, page — and focus landing in a text field ends that run for the keyboard and
   * makes the two input paths behave differently for no reason the reader can see. The box is a visible, labelled
   * invitation; whoever wants to answer it reaches it with Tab or a click (Jon, #5194).
   */
  #updateCommentRow() {
    const els = this.#els;
    const action = this.#prevAction;
    const voted = Object.hasOwn(LabelDetail.#COMMENT_PROMPT_KEYS, action ?? '');
    // Editing opens the box even with no vote: clearing a vote deletes its comment, but comments predating that rule
    // still exist, and their author must be able to reach their own text.
    const held = els.commentRow.classList.contains('is-open');
    const show = !this.#locked && (this.#editingComment || this.#holdingWords
      || (this.#awaitingReason ? held : voted && this.#myCommentIdx < 0));
    els.commentRow.classList.toggle('is-open', show);
    if (show) {
      // An edit with no vote behind it has no per-vote prompt to show, so it falls back to the neutral one.
      const prompt = voted
        ? i18next.t(LabelDetail.#COMMENT_PROMPT_KEYS[action])
        : i18next.t('labelmap:add-comment');
      els.commentInput.placeholder = prompt;
      els.commentLabel.textContent = prompt;
    }
    els.commentButton.textContent = i18next.t(this.#editingComment ? 'labelmap:comment-save' : 'labelmap:comment');
    els.commentCancel.hidden = !this.#editingComment;

    // Show each half of the zone only when it has something to say: the labeler's description when one was
    // written, the validator comments when any exist or the comment box is open. An empty heading over nothing
    // is wasted space (#4572, Mikey review). The whole zone (and its single divider) collapses when neither half
    // would show.
    const desc = this.#currentLabelMeta?.description;
    const hasDescription = desc !== null && desc !== undefined && String(desc).trim() !== '';
    const hasComments = this.#comments.length > 0;
    els.descriptionSection.hidden = !hasDescription;
    const keepComments = hasComments || show || this.#deletedComment;
    els.commentsSection.hidden = !keepComments;
    els.descComments.hidden = !hasDescription && !keepComments;
  }

  // ───────────────────────────────────────────────────────────────────
  // Validation submission
  // ───────────────────────────────────────────────────────────────────

  /**
   * Whether a pano viewer is rendering the label currently on the card, and so may be believed about it.
   *
   * Only 'Default' (the primary GSV/Mapillary/Infra3d viewer) and 'Pannellum' mean one is. On the static-crop
   * fallback — and before the very first pano resolves — panoViewer still points at imagery that isn't this
   * label's, so nothing it reports may be recorded against it.
   *
   * The load window is the same trap one step earlier: activeViewerName is only assigned once setPano() settles on
   * a viewer, so until then it still names the one that showed the *previous* label. #interactionBlocked keeps a
   * submission from being made in that window at all; this makes the staleness unreadable rather than merely
   * unreachable.
   *
   * @param {string} activeViewerName - PopupPanoManager's name for the viewer that last won a setPano() race.
   * @param {boolean} panoLoading - Whether this label's setPano() is still in flight.
   * @returns {boolean}
   */
  static viewerShowsLabel(activeViewerName, panoLoading) {
    if (panoLoading) return false;
    return activeViewerName === 'Default' || activeViewerName === 'Pannellum';
  }

  /**
   * What the pano viewer can truthfully report about the label on screen, or null when it isn't showing it.
   * Feeds submissionContext(), which supplies the label's own metadata in that case.
   *
   * @returns {?{panoId: ?string, position: ?{lat: number, lng: number},
   *     pov: ?{heading: number, pitch: number, zoom: number}}} Null when no viewer is showing this label; individual
   *     fields may still be null when a viewer is up but its imagery hasn't resolved.
   */
  #viewerState() {
    if (!LabelDetail.viewerShowsLabel(this.panoManager.activeViewerName, this.#panoLoading)) return null;
    return {
      panoId: this.panoManager.panoViewer.getPanoId(),
      position: this.panoManager.panoViewer.getPosition(),
      pov: this.panoManager.getPov(),
    };
  }

  /**
   * POSTs JSON to a session-requiring endpoint via util.lazyIdentityFetch (#4442): every host page renders with no
   * session for a first-time visitor, so an auth-shaped failure mints the shared anonymous session and retries once.
   * A real rejection — 409 duplicate, 429 rate limit, 400 validation — surfaces instead of being re-posted.
   *
   * @param {string} url - The endpoint to POST to.
   * @param {object} data - The JSON-serializable request body.
   * @returns {Promise<Response>} The first non-auth-failure response, or the retry's (which may itself not be OK).
   */
  #postJson(url, data) {
    return util.lazyIdentityFetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json; charset=utf-8' },
      body: JSON.stringify(data),
    });
  }

  /**
   * POSTs a validation for the current label to /labelmap/validate, then updates the count and validation display.
   * Fires opts.onVote after a successful submission so hosts can sync upstream UI.
   *
   * @param {'Agree'|'Disagree'|'Unsure'} action - The vote being cast, or the one being cleared when `undone`.
   * @param {string} source - The UI source string to record with this validation.
   * @param {boolean} [undone=false] - Clear the user's existing `action` vote instead of casting one (#4653). The
   *     backend deletes the validation and the user's comment on the label rather than inserting a new row, so the
   *     label returns to no-vote for this user.
   * @param {boolean} [viaKeyboard=false] - The vote came from the keyboard rather than a pointer. Reaches the
   *     ClearVote event, which logs the two input paths apart, and the reason pop-up, which it then opens with focus.
   */
  #submitValidation(action, source, undone = false, viaKeyboard = false) {
    const isNewValidation = !undone && !this.#prevAction;
    // Whatever the pop-up was asking about is about to change under it; it comes back once the vote is
    // answered, with any words typed and not saved, unless the vote is now an Agree or none. Quietly, so the box stays
    // as it is until then.
    const standingVote = this.#prevAction;
    const standingAnchor = reasonPopover().anchor;
    const draft = reasonPopover().isOpenFor(this.#root) ? reasonPopover().unsavedWords : null;
    this.#closeReasonPopoverQuietly();
    const validationTimestamp = new Date();
    // Whole pixels; the backend rejects a fraction.
    const canvasWidth = this.panoManager.svHolder.clientWidth;
    const canvasHeight = this.panoManager.svHolder.clientHeight;
    const panoMarkerPov = this.panoManager.getOriginalPosition();
    // Where the validator was looking. On the static-crop fallback that's the label's stored POV — what the crop is
    // a screenshot of — rather than whatever the idle pano viewer happens to report (#4711). canvas_x/canvas_y are
    // derived from it, so they follow.
    const context = LabelDetail.submissionContext(this.#viewerState(), this.#currentLabelMeta);
    const userPov = { heading: context.heading, pitch: context.pitch, zoom: context.zoom };

    const labelRadius = 10;
    const pixelCoordinates = util.pano.centeredPovToCanvasCoord(
      panoMarkerPov, userPov, canvasWidth, canvasHeight, labelRadius,
      util.pano.renderedHFov(userPov.zoom, canvasWidth / canvasHeight, this.panoManager.panoViewer?.getViewerType()),
    );

    const data = {
      label_id: this.panoManager.label.labelId,
      label_type: this.panoManager.label.label_type,
      validation_result: action,
      // A vote from the card never carries a change: edits go through /label/edit on their own (#2575).
      severity: this.#currentLabelMeta.severity ?? null,
      tags: this.#currentLabelMeta.tags ?? [],
      canvas_x: pixelCoordinates ? Math.round(pixelCoordinates.x) : null,
      canvas_y: pixelCoordinates ? Math.round(pixelCoordinates.y) : null,
      heading: userPov.heading,
      pitch: userPov.pitch,
      zoom: userPov.zoom,
      canvas_height: canvasHeight,
      canvas_width: canvasWidth,
      start_timestamp: validationTimestamp,
      end_timestamp: validationTimestamp,
      source,
      undone,
      redone: !undone && action !== this.#prevAction,
      viewer_type: this.panoManager.activeViewerName,
    };

    // Paging to another label isn't blocked while this is in flight, so pin the label this vote belongs to and bail
    // if a newer one has been shown by the time it resolves — otherwise the counts, icons, and comment list of the
    // *new* label get rewritten with this label's result. Same guard the setPano() callback uses.
    const votedLabelMeta = this.#currentLabelMeta;

    this.#postJson('/labelmap/validate', data).then(async (res) => {
      if (res.status === 409) {
        // The type changed under this card, so the vote judged a type the label lost (#3671): reload and say so.
        if (this.#currentLabelMeta !== votedLabelMeta) return;
        this.#setVoteButtonsDisabled(false);
        await this.#redrawShownLabel(votedLabelMeta.label_id);
        if (draft !== null) this.#keepTypedWords(draft);
        this.#showTypeConflictToast();
        return;
      }
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const newAction = undone ? null : action;
      // Casting a vote is recorded by the label_validation row itself; clearing one deletes that row, so this event
      // is the only trace it happened. Logged on success so the count tracks clears that actually landed.
      if (undone) this.#logAction(`ClearVote_result=${action}`, viaKeyboard, votedLabelMeta.label_id);
      if (this.#currentLabelMeta !== votedLabelMeta) {
        // The card has moved on (a quick A then S), so only the vote's record-keeping is left: the badge count, and
        // the host, or paging back shows no vote.
        if (isNewValidation) BadgeAchievements.recordValidation(this.panoManager.svHolder);
        if (typeof this.#onVote === 'function') this.#onVote(newAction, votedLabelMeta);
        return;
      }
      const previousAction = this.#prevAction;
      this.#updateVoteCount(newAction);
      this.#highlightVote(newAction);
      // Show the vote's result until the mouse leaves, rather than instantly previewing an undo.
      const overlayButton = this.#els.panoOverlayButtons[action];
      if (overlayButton?.matches(':hover')) overlayButton.classList.add('is-just-voted');
      // Every vote, however cast, pops the icon it gained and moves the counts it changed, as a Gallery card does.
      util.misc.animateVoteChange(this.#els.voteTallies, previousAction, newAction);
      // Mirrors the server (#5475) so the list and its vote chips (#5015) match what a reload would show.
      const commentDropped = undone ? this.#dropOwnComment() : data.redone && this.#carryOwnComment(action);
      this.#awaitingReason = !undone && !this.#locked && this.#reasonsOffered();
      this.#updateCommentRow();
      if (commentDropped) this.#flashCommentStatus('labelmap:comment-cleared', 'removed');
      this.#setVoteButtonsDisabled(false);
      // Now that the vote is on record, ask why (#5475). After the POST rather than before it: a changed vote
      // archives a canned reason it doesn't offer, so a pick racing the vote could be archived by it.
      // An admin's type change while the vote was out reloads the comments, which drops the anchor; the vote's own
      // button stands in for it.
      const anchor = this.#voteAnchor ?? this.#els.voteButtons[action];
      this.#voteAnchor = null;
      if (this.#awaitingReason && !this.#openReasonPopover(anchor, viaKeyboard, draft)) this.#releaseReasonHold();
      if (isNewValidation) BadgeAchievements.recordValidation(this.panoManager.svHolder);
      if (typeof this.#onVote === 'function') this.#onVote(newAction, this.#currentLabelMeta);
    }).catch((err) => {
      console.error(err);
      this.#voteAnchor = null;
      this.#setVoteButtonsDisabled(false);
      const wordsReturn = draft !== null && !this.#locked && this.#currentLabelMeta === votedLabelMeta
        && this.#prevAction === standingVote && this.#openReasonPopover(standingAnchor, false, draft);
      if (!wordsReturn) this.#releaseReasonHold();
    });
  }

  // ───────────────────────────────────────────────────────────────────
  // One-tap reasons (#5475)
  // ───────────────────────────────────────────────────────────────────

  /** @returns {boolean} Whether the label's type offers canned reasons for the reader's current vote. */
  #reasonsOffered() {
    const meta = this.#currentLabelMeta;
    const action = this.#prevAction;
    return !!meta && !!action && validationReasons.hasReasons(meta.label_type, action);
  }

  /**
   * @returns {?(string|symbol)} The reason the reader's own comment already records, `ReasonChips.OTHER` for typed
   *     words, or null with no comment of theirs on the label.
   */
  #selectedReason() {
    const own = this.#comments[this.#myCommentIdx];
    if (!own || typeof own !== 'object') return null;
    return typeof own.reason === 'string' ? own.reason : ReasonChips.OTHER;
  }

  /** @returns {string} The reader's own typed comment on the label, for "Other…" to open holding, or ''. */
  #ownTypedComment() {
    const own = this.#comments[this.#myCommentIdx];
    if (!own || typeof own !== 'object' || typeof own.reason === 'string') return '';
    return typeof own.comment === 'string' ? own.comment : '';
  }

  /**
   * Opens the reason pop-up on the reader's current vote, hung off the given control, with the reason their own
   * comment already records marked. Called only for a landed vote the label's type has reasons for, on an unlocked
   * card; the pop-up itself still refuses a card that has left the page.
   *
   * @param {HTMLElement} anchor - The control the pop-up points at.
   * @param {boolean} viaKeyboard - Opened from the keyboard, so focus moves into the chips.
   * @param {?string} [draft] - Unsaved words to bring back into "Other…".
   * @returns {boolean} Whether it opened.
   */
  #openReasonPopover(anchor, viaKeyboard, draft = null) {
    const opened = reasonPopover().open({
      anchor,
      host: this.#root,
      labelType: this.#currentLabelMeta.label_type,
      vote: this.#prevAction,
      selected: this.#selectedReason(),
      otherText: this.#ownTypedComment(),
      draft,
      viaKeyboard,
      onPick: (id, kb) => this.#pickReason(id, kb),
      onOther: (kb) => this.#logAction(`${this.#prevAction}Reason_Other`, kb),
      onSubmitOther: (text, kb) => this.#submitOtherReason(text, kb),
      onDismiss: (via, kb) => this.#logAction('ReasonMenu_Dismiss', kb),
      onClose: () => {
        if (!this.#quietClose) this.#releaseReasonHold();
      },
    });
    if (opened) this.#syncControlLocks();
    return opened;
  }

  /** Closes this card's pop-up without letting the comment box react, for a close the card itself is causing. */
  #closeReasonPopoverQuietly() {
    if (!reasonPopover().isOpenFor(this.#root)) return;
    this.#quietClose = true;
    try {
      reasonPopover().close();
    } finally {
      this.#quietClose = false;
    }
  }

  /** Lets the comment box follow the vote again once the pop-up is gone, opening it if no reason was given. */
  #releaseReasonHold() {
    this.#awaitingReason = false;
    this.#updateCommentRow();
  }

  /**
   * Records a picked reason as the reader's comment on the label, through the same path a typed one takes, so it
   * replaces whatever they had said before and shows up in the list with their vote.
   *
   * @param {string} id - The reason id, from the catalog.
   * @param {boolean} viaKeyboard - Picked with a number key (or Enter/Space on the chip) rather than a pointer.
   */
  #pickReason(id, viaKeyboard) {
    const vote = this.#prevAction;
    const text = validationReasons.text(id);
    if (!vote || !text || this.#interactionBlocked) return;
    this.#logAction(`${vote}Reason_Option=${id}`, viaKeyboard);
    this.#saveReasonComment(text, id);
  }

  /**
   * Records the words typed into the pop-up's "Other…" field as the reader's comment, with no reason id.
   * @param {string} text - Trimmed, never empty.
   * @param {boolean} viaKeyboard - Saved with Enter rather than a click on Save.
   */
  #submitOtherReason(text, viaKeyboard) {
    const vote = this.#prevAction;
    if (!vote || this.#interactionBlocked) return;
    this.#logAction(`${vote}Reason_Other_Save`, viaKeyboard);
    this.#saveReasonComment(text, null);
  }

  /**
   * Posts an answer from the pop-up, holding the vote controls until it lands, and tells the pop-up how it went.
   * @param {string} text - The comment.
   * @param {?string} id - The reason id, or null for typed words.
   */
  #saveReasonComment(text, id) {
    const meta = this.#currentLabelMeta;
    this.#pickPending = true;
    this.#syncControlLocks();
    this.#submitComment(text, { reason: id, fromPopover: true }).then((saved) => {
      // A reply for a label already paged away from must not unlock, or report to, the label now on screen.
      if (this.#currentLabelMeta !== meta) return;
      this.#pickPending = false;
      this.#syncControlLocks();
      // The pop-up is shared: by now it may be open for another card, whose chips this reply says nothing about.
      if (!reasonPopover().isOpenFor(this.#root)) return;
      if (saved) reasonPopover().markSaved(id ?? ReasonChips.OTHER);
      else reasonPopover().markFailed();
    });
  }

  /**
   * Hands words typed in the pop-up to the card's own box after a save that the redraw on a type change (#5510)
   * refused, since that redraw takes the pop-up and its field with it. Opened, so the words are seen, not parked in a
   * hidden input.
   * @param {string} text
   */
  #keepTypedWords(text) {
    if (this.#myCommentIdx >= 0) {
      // The redraw resolves before the new pano does, so the box has to open while it is still loading.
      this.#startCommentEdit(false, true);
    } else {
      this.#holdingWords = true;
      this.#updateCommentRow();
    }
    const input = this.#els.commentInput;
    input.value = text;
    this.#els.commentButton.classList.toggle('is-active', text.trim().length > 0);
    if (input.disabled) this.#focusCommentOnLoad = true;
    else if (!input.closest('[hidden]')) input.focus();
  }

  /**
   * Whether a comment entry belongs to the current viewer. Admin payloads carry usernames; non-admin ones carry a
   * `mine` flag instead (no identifiers on public surfaces), so the test differs by surface.
   * @param {Record<string, any>|string} comment - An entry from #comments.
   * @returns {boolean}
   */
  #isOwnComment(comment) {
    if (!comment || typeof comment !== 'object') return false;
    return this.#admin ? !!this.#currUsername && comment.username === this.#currUsername : !!comment.mine;
  }

  /**
   * Follows the current user's comment across a vote change, as the server does (#5475).
   *
   * @param {string} vote - The vote it changed to.
   * @returns {boolean} Whether the comment was dropped.
   */
  #carryOwnComment(vote) {
    const own = this.#comments.find((c) => this.#isOwnComment(c));
    if (!own) return false;
    if (!validationReasons.survivesVoteChange(this.#currentLabelMeta.label_type, own.reason, vote)) {
      return this.#dropOwnComment();
    }
    own.validation = vote;
    this.#renderComments();
    this.#commentsChanged(this.#currentLabelMeta);
    return false;
  }

  /**
   * Removes the current user's validator comments from the rendered list, mirroring the server-side delete that
   * rides along with clearing a vote, or changing it away from a canned reason. No-op when they hadn't commented.
   *
   * Filters by identity rather than trusting the stored #myCommentIdx, since that index is only valid for the list as
   * it stood when it was computed and this runs a network round-trip later. Filtering also matches the breadth of
   * `ValidationTaskCommentTable.archive`, which clears by (label, user, type) rather than by row id.
   *
   * @returns {boolean} Whether anything was actually removed.
   */
  #dropOwnComment() {
    // In place, not a new array: a Gallery host hands the card its own comments array and reads it back when the
    // label is reopened, so replacing it here would leave the host with the list as it stood before this vote.
    let removed = false;
    for (let i = this.#comments.length - 1; i >= 0; i -= 1) {
      if (this.#isOwnComment(this.#comments[i])) {
        this.#comments.splice(i, 1);
        removed = true;
      }
    }
    if (!removed) return false;
    this.#myCommentIdx = -1;
    this.#renderComments();
    this.#commentsChanged(this.#currentLabelMeta);
    return true;
  }

  /**
   * Opens the comment box on the user's existing comment, prefilled and focused, so changing it is a deliberate act
   * rather than a side effect of typing into an empty box (#5015).
   *
   * @param {boolean} [prefill=true] - Start from the existing text. "Other…" passes false over a canned reason, whose
   *     text would only be in the way of the words replacing it.
   * @param {boolean} [whileLoading=false] - Open even before the pano has loaded; only a lock still refuses.
   * @returns {boolean} Whether the box opened; the Edit button logs on that, a reopen the card makes itself doesn't.
   */
  #startCommentEdit(prefill = true, whileLoading = false) {
    const own = this.#comments[this.#myCommentIdx];
    if (!own || this.#locked || (this.#panoLoading && !whileLoading)) return false;
    this.#editingComment = true;
    this.#updateCommentRow();
    this.#renderComments(); // Drops the Edit/Delete pair; the box below now speaks for this comment.
    const els = this.#els;
    // The last save's confirmation is about to be contradicted by an open box, so it goes now rather than on its timer.
    clearTimeout(this.#commentStatusTimer);
    els.commentConfirm.hidden = true;
    // #isOwnComment only ever matches an object, so #myCommentIdx cannot point at a bare comment string.
    els.commentInput.value = prefill ? own.comment : '';
    els.commentButton.classList.toggle('is-active', els.commentInput.value.trim().length > 0);
    els.commentInput.focus();
    if (prefill) els.commentInput.select();
    return true;
  }

  /**
   * Leaves edit mode without saving, closing the box and returning focus to the Edit button that opened it.
   *
   * @param {boolean} [restoreFocus=true] - Whether to move focus to that Edit button now. The Escape path passes
   *     `false` and defers the move to its own `keyup` handler, because focus has to still be in the input when the
   *     keyup lands — see the handler for what happens in Gallery otherwise.
   */
  #cancelCommentEdit(restoreFocus = true) {
    if (!this.#editingComment) return;
    this.#editingComment = false;
    this.#els.commentInput.value = '';
    this.#els.commentButton.classList.remove('is-active');
    this.#updateCommentRow();
    this.#renderComments();
    if (restoreFocus) this.#focusCommentEditButton();
  }

  /** Moves focus to the Edit control on the user's own comment, when one is on screen. */
  #focusCommentEditButton() {
    this.#els.validatorComments.querySelector('.label-detail__comment-edit')?.focus();
  }

  /**
   * Deletes the user's own comment after a confirm, then reopens the box so they can leave a different one.
   *
   * Deleting is otherwise only reachable by clearing the vote the comment rode in on, which discards the verdict
   * along with the text — the two are worth separating (#5015).
   */
  async #deleteOwnComment() {
    // Paging isn't blocked by the confirm or the request, so pin the label whose comment this is: a newer card must
    // neither lose its own comment to the request nor be told this one was deleted.
    const meta = this.#currentLabelMeta;
    const { labelId, label_type: labelType } = this.panoManager.label;
    const confirmed = await ConfirmDialog.confirm({
      message: i18next.t('labelmap:comment-delete-confirm'),
      confirmText: i18next.t('labelmap:comment-delete'),
      cancelText: i18next.t('common:cancel'),
      danger: true,
      confirmIconSrc: util.assetPath('images/icons/trash-2-white-feather.svg'),
    });
    if (!confirmed || this.#currentLabelMeta !== meta) return;
    try {
      // The type the card shows, so a card behind a type change deletes the comment the user is looking at.
      const url = `/labelmap/comment/${labelId}?labelType=${encodeURIComponent(labelType)}`;
      const res = await fetch(url, { method: 'DELETE' });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      this.#commentWrites++;
      if (this.#currentLabelMeta !== meta) {
        // The card has moved on, but its host still holds this label's comments, which lose the deleted one too.
        meta.comments = meta.comments.filter((c) => !this.#isOwnComment(c));
        if (typeof this.#onComments === 'function') this.#onComments(meta);
        return;
      }
      this.#editingComment = false;
      this.#deletedComment = true;
      this.#dropOwnComment();
      this.#updateCommentRow();
      this.#flashCommentStatus('labelmap:comment-deleted', 'removed');
      this.#logAction('DeleteComment');
      // The Delete button had focus and the re-render above just destroyed it, so focus would otherwise fall back to
      // the document. The reopened box is both the accessible landing spot and the useful one — it is where a
      // replacement comment gets typed. A comment with no vote behind it, or a box held shut under the reason pop-up,
      // leaves it shut, so fall back to the section heading rather than stranding focus.
      const els = this.#els;
      if (els.commentRow.classList.contains('is-open')) els.commentInput.focus();
      else this.#q('.label-detail__comments-title').focus();
    } catch (err) {
      console.error(err);
      if (this.#currentLabelMeta !== meta) return;
      // They confirmed a destructive action in a modal; silence here is indistinguishable from it having worked.
      this.#flashCommentStatus('labelmap:comment-delete-failed', 'failed');
    }
  }

  /**
   * How long a comment-status message holds, by what it is asking of the reader.
   *
   * A save can be brief: the comment appears directly below the message, so the message is a second opinion on
   * something already visible. A removal has no such backstop — it reports an absence, and an absence gives the
   * reader nothing to check it against — so it holds twice as long. A failure holds longest because it asks for
   * another attempt rather than confirming one.
   */
  static #COMMENT_STATUS_MS = { saved: 1500, removed: 3000, failed: 5000 };

  /**
   * Flashes a message in the comment section's polite live region.
   *
   * Every outcome — saved, updated, deleted, cleared by a vote, failed — shares this one announcer rather than each
   * adding an `aria-live` node for them to talk over each other with. The region sits outside the comment row on
   * purpose: saving closes that row, and a live region collapsed in the same frame its text is set announces to no
   * one and shows for no one.
   *
   * @param {string} key - i18next key for the message to announce.
   * @param {'saved'|'removed'|'failed'} [tone='saved'] - What the message is doing, which sets both its color and
   *     how long it holds. See #COMMENT_STATUS_MS.
   */
  #flashCommentStatus(key, tone = 'saved') {
    const el = this.#els.commentConfirm;
    clearTimeout(this.#commentStatusTimer);
    el.classList.toggle('is-error', tone === 'failed');
    // Unhidden before the text lands: mutating a live region that is still `hidden` is the case screen readers are
    // least consistent about, and several skip it outright.
    el.hidden = false;
    el.textContent = i18next.t(key);
    this.#commentStatusTimer = setTimeout(() => {
      el.hidden = true;
    }, LabelDetail.#COMMENT_STATUS_MS[tone]);
  }

  /**
   * Disables the vote controls for the duration of a vote's POST, then hands them back.
   *
   * Re-enabling defers to the card's own lock: a POST that resolves after the user has paged on must not switch the
   * controls back on over a label that can't be voted on, or one whose imagery hasn't loaded yet.
   *
   * @param {boolean} disabled
   */
  #setVoteButtonsDisabled(disabled) {
    this.#votePending = disabled;
    this.#syncControlLocks();
  }

  /**
   * Applies the one lock the vote controls and the reason pop-up share: the card's own lock, plus any vote or pick
   * still in flight for this label. A reason explains the vote on record, so while either is being written the
   * other must hold, or a pick could race the server's delete of the old comment and land under the new vote
   * (#5475). Re-run whenever any input to it changes, including a new label, so nothing stays stuck from the last one.
   */
  #syncControlLocks() {
    const off = this.#votesLocked;
    // `aria-disabled` so the button just pressed keeps focus while its vote saves (#5135).
    for (const btn of [...Object.values(this.#els.panoOverlayButtons), ...Object.values(this.#els.voteButtons)]) {
      btn.setAttribute('aria-disabled', String(off));
    }
    if (reasonPopover().isOpenFor(this.#root)) reasonPopover().setBusy(off);
  }

  /** @returns {boolean} Whether the vote controls are locked; click handlers check it, since aria-disabled won't. */
  get #votesLocked() {
    return this.#interactionBlocked || this.#votePending || this.#pickPending;
  }

  #renderVoteCounts() {
    for (const action of Object.keys(this.#els.voteCounts)) {
      this.#els.voteCounts[action].textContent = this.#validationCounts[action] ?? 0;
    }
    this.#renderVoteTooltips(); // Counts are part of the tooltip text, so refresh them together.
  }

  /**
   * Adjusts the in-memory validation counts after a successful vote, and mirrors the new state onto the label
   * metadata so a host that re-renders from it (Gallery's expanded view pages through cached meta) stays in sync.
   * @param {?('Agree'|'Disagree'|'Unsure')} action - The new vote, or null when it was cleared (#4653).
   */
  #updateVoteCount(action) {
    if (this.#prevAction) {
      this.#validationCounts[this.#prevAction] = Math.max(0, this.#validationCounts[this.#prevAction] - 1);
    }
    this.#prevAction = action;
    if (action) this.#validationCounts[action] += 1;
    this.#renderVoteCounts();

    this.#currentLabelMeta.user_validation = action;
    this.#currentLabelMeta.num_agree = this.#validationCounts.Agree;
    this.#currentLabelMeta.num_disagree = this.#validationCounts.Disagree;
    this.#currentLabelMeta.num_unsure = this.#validationCounts.Unsure;
  }

  /**
   * Reflects the current vote on the pano overlay (selected button + border color around the pano). All six vote
   * controls carry `aria-pressed` so assistive tech gets the toggle semantics the filled icon and colored border
   * convey visually (#4653).
   * @param {?string} action
   */
  #highlightVote(action) {
    for (const [key, btn] of Object.entries(this.#els.panoOverlayButtons)) {
      btn.classList.toggle('is-selected', key === action);
      btn.setAttribute('aria-pressed', String(key === action));
    }
    for (const [key, btn] of Object.entries(this.#els.voteButtons)) {
      btn.setAttribute('aria-pressed', String(key === action));
    }
    // Border on the pano wrap reflects the current validation.
    this.#els.panoWrap.classList.remove('is-agree', 'is-disagree', 'is-unsure');
    if (action) this.#els.panoWrap.classList.add(`is-${action.toLowerCase()}`);
    this.#renderVoteIcons();
    this.#renderVoteTooltips(); // Which option is selected changes what its tooltip says clicking will do.
  }

  #resetVoteButtonStyles() {
    // A vote pop still running belongs to the label being left, and the icon and count elements it runs on are
    // cached once and reused for every label the card shows, so left alone it would go on reporting a vote on a
    // label the reader never voted on, which is the one thing an affordance that reports a vote must never say.
    for (const { icon, count } of Object.values(this.#els.voteTallies)) {
      for (const el of [icon, count]) el?.getAnimations?.().forEach((animation) => animation.cancel());
    }
    for (const btn of Object.values(this.#els.panoOverlayButtons)) {
      btn.classList.remove('is-selected', 'is-just-voted');
      btn.setAttribute('aria-pressed', 'false');
    }
    for (const btn of Object.values(this.#els.voteButtons)) {
      btn.setAttribute('aria-pressed', 'false');
    }
    this.#els.panoWrap.classList.remove('is-agree', 'is-disagree', 'is-unsure');
    this.#syncControlLocks();
  }

  /**
   * Whether validating/commenting is blocked for the current label: the viewer's own label, no available imagery,
   * or a label that has been deleted (#3591).
   * @returns {boolean}
   */
  get #locked() {
    return this.#readonly || this.#noImagery || this.#deleted;
  }

  /**
   * Whether the card's interactive controls are off right now. Everything #locked covers, plus the window where
   * this label's imagery is still loading: setPano() hides the pano holder on entry and only names the viewer it
   * settled on once it resolves, so until then there is nothing on screen to judge the label by and
   * activeViewerName still describes the *previous* label (the #4711 staleness, one step earlier). A crop
   * standing in while live imagery waits for a person (#6161) counts too: pressing a control ends that wait, so the
   * imagery is about to change.
   *
   * Kept separate from #locked because this one is transient: the comment row stays put through it rather than
   * animating shut and back open on every page-through.
   * @returns {boolean}
   */
  get #interactionBlocked() {
    return this.#locked || this.#panoLoading;
  }

  /**
   * The reason validating/commenting is blocked for the current label, or null when it's allowed. The viewer's
   * own label wins over no-imagery since it's the more specific reason to surface. A label whose imagery is merely
   * still loading gets no reason: the controls are disabled for the moment it takes, and a tooltip that appears and
   * vanishes within it would be noise (and a translated string in every locale for a state nobody can read).
   * @returns {?string}
   */
  #lockReason() {
    if (this.#deleted) return i18next.t('labelmap:deleted-label-disabled');
    if (this.#readonly) return i18next.t('labelmap:own-label-disabled');
    if (this.#noImagery) return i18next.t('labelmap:no-imagery-disabled');
    return null;
  }

  /**
   * Whether severity and tags are editable on this label: the server let this viewer edit it (the labeler or an
   * admin) *and* there is an image of it on screen to judge it by.
   *
   * The imagery half is deliberately not #locked, because the two locks don't line up (#5047). On the viewer's own
   * label validating is off but editing stays on — they're its labeler, and re-rating your own label is the point.
   * No imagery blocks both: rating a label or picking tags for it from nothing is the same problem as validating it
   * from nothing. The static-crop fallback counts as imagery, so this only bites when nothing loaded at all. A
   * deleted label is off limits too, until it is restored (#3591).
   * @returns {boolean}
   */
  get #editingAllowed() {
    return this.#canEdit && !this.#noImagery && !this.#deleted;
  }

  /**
   * Whether an edit may actually be saved right now — everything #editingAllowed covers, plus the window where this
   * label's imagery is still loading and we don't yet know which way it will go.
   *
   * Kept out of what #applyEditLock() renders, mirroring the #locked / #interactionBlocked split: this one flips on
   * every page-through, and dimming the controls for the moment a pano takes to load would flicker them on each
   * label. Being a click-time guard only, the cost of that is a click in the gap doing nothing.
   * @returns {boolean}
   */
  get #editingEnabled() {
    return this.#editingAllowed && !this.#panoLoading;
  }

  /**
   * The reason editing is blocked, or null when it's allowed. Only a viewer who could otherwise edit gets one — for
   * everyone else severity and tags were never controls, so naming a lock on them would be noise. The transient
   * loading window gets none either, for the same reason #lockReason() skips it.
   * @returns {?string}
   */
  #editLockReason() {
    if (!this.#canEdit) return null;
    if (this.#deleted) return i18next.t('labelmap:deleted-label-disabled');
    return this.#noImagery ? i18next.t('labelmap:no-imagery-edit-disabled') : null;
  }

  /**
   * Toggles the disabled state + tooltip on interactive elements based on the current lock reasons. Vote-control
   * tooltips are built by #renderVoteTooltips (they also depend on counts/AI, which change independently of the
   * lock); this just refreshes them and drives the disabled state + comment-box tooltips.
   */
  #applyInteractionLock() {
    const els = this.#els;
    const blocked = this.#interactionBlocked;
    this.#root.classList.toggle('label-detail--readonly', blocked);
    const tip = this.#lockReason() ?? '';

    this.#renderVoteTooltips();
    // The toggle goes with the marker it acts on; a load still in flight keeps it, since a marker is coming.
    els.hideLabelButton.hidden = this.#noImagery;
    if (els.imageAdjustButton) {
      // A deleted label's notice and its Restore button take the pill's place across the top of the imagery.
      const noPill = this.#noImagery || this.#deleted;
      if (noPill) this.#imageAdjustmentsPopover?.close('host'); // First, since closing hands focus back to the pill.
      els.imageAdjustButton.hidden = noPill;
    }
    // Your own label is never going to be validatable by you, so the overlay goes away rather than sitting there
    // greyed across the imagery (#5047). Every other lock keeps the buttons: those are states that pass, and a
    // disabled control that explains itself is the thing that tells you to come back.
    els.panoOverlay.hidden = this.#readonly || this.#deleted;
    this.#syncControlLocks();

    // Comment input and submit button. The reason rides the row rather than the two controls it applies to: a
    // disabled control swallows the hover that opens a tooltip on it.
    els.commentInput.disabled = blocked;
    els.commentButton.disabled = blocked;
    els.commentCancel.disabled = blocked;
    // The Edit/Delete controls on the user's own comment lead back into that same box, so they follow its lock.
    for (const btn of els.validatorComments.querySelectorAll('.label-detail__comment-own-control')) {
      btn.disabled = blocked;
    }
    LabelDetail.#setTooltip(els.commentRow, tip);
    // A durable lock also hides the comment box (it only shows with a Disagree/Unsure vote); a load in flight
    // leaves it in place and just disables it, since it's about to be usable again.
    this.#updateCommentRow();
    this.#applyEditLock(); // Imagery availability drives both locks, so they always settle together.
    this.#applyDeletedState();
  }

  /** Draws the deleted state (#3591); the card stays open so the undo is right where the eye lands. */
  #applyDeletedState() {
    const els = this.#els;
    const deleted = this.#deleted;
    this.#root.classList.toggle('label-detail--deleted', deleted);
    els.deletedNotice.hidden = !deleted;
    const key = this.#deletedHere ? 'labelmap:you-deleted-label' : 'labelmap:label-was-deleted';
    els.deletedNotice.querySelector('.label-detail__deleted-notice-text').textContent = deleted ? i18next.t(key) : '';
    // Delete follows the edit lock: inert without imagery, with the reason on hover, like the other edit controls.
    els.deleteButton.hidden = !this.#canEdit || deleted;
    els.deleteButton.setAttribute('aria-disabled', String(!this.#editingAllowed));
    LabelDetail.#setTooltip(els.deleteButton, this.#editLockReason() ?? i18next.t('labelmap:delete-label'));
    els.restoreButton.hidden = !deleted || !this.#canRestore;
  }

  /**
   * Deletes the label after a confirm (#3591); an admin deleting someone else's is told their Disagree goes with it.
   */
  async #deleteLabel() {
    const meta = this.#currentLabelMeta;
    if (!meta || !this.#editingEnabled) return;
    const asAdmin = !meta.from_current_user;
    const confirmed = await ConfirmDialog.confirm({
      message: i18next.t(asAdmin ? 'labelmap:delete-label-confirm-admin' : 'labelmap:delete-label-confirm'),
      confirmText: i18next.t('labelmap:delete-label'),
      cancelText: i18next.t('common:cancel'),
      danger: true,
      confirmIconSrc: util.assetPath('images/icons/trash-2-white-feather.svg'),
    });
    // Paging isn't blocked by the confirm; a newer label's card must not be told this one was deleted.
    if (!confirmed || this.#currentLabelMeta !== meta) return;
    try {
      const url = `/label/${meta.label_id}?source=${encodeURIComponent(this.#source)}`;
      const res = await util.lazyIdentityFetch(url, { method: 'DELETE' });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const state = await res.json();
      // An admin's delete files their Disagree with it, which only the server can count.
      if (asAdmin && this.#currentLabelMeta === meta) await this.#refreshVotes(meta);
      this.#logAction('DeleteLabel', false, meta.label_id);
      if (!this.#setDeleted(meta, true, !!state.can_restore, true)) return;
      // Delete had focus and just hid; Restore is where the next move is.
      this.#els.restoreButton.focus();
    } catch (err) {
      console.error(err);
      if (this.#currentLabelMeta !== meta) return;
      // They confirmed a destructive action in a modal; silence here is indistinguishable from it having worked.
      this.#showEditStatus(i18next.t('labelmap:edit-failed-short'), {
        columns: ['type'], error: true, detail: i18next.t('labelmap:delete-label-failed'),
      });
    }
  }

  /**
   * Undoes a delete (#3591).
   * @param {boolean} [viaKeyboard=false] - Logged apart from a click.
   */
  async #restoreLabel(viaKeyboard = false) {
    const meta = this.#currentLabelMeta;
    const undo = this.#deletedHere;
    try {
      const res = await util.lazyIdentityFetch(`/label/${meta.label_id}/restore`, { method: 'POST' });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      this.#logAction(`RestoreLabel${undo ? '_undo=true' : ''}`, viaKeyboard, meta.label_id);
      // Read before Restore hides: the browser only moves focus off a hidden element at its next render.
      const hadFocus = document.activeElement === this.#els.restoreButton;
      if (!this.#setDeleted(meta, false, false, false)) return;
      // Only a Restore that had focus hands it to Delete; a Ctrl+Z from elsewhere leaves focus alone.
      if (hadFocus) this.#els.deleteButton.focus();
    } catch (err) {
      console.error(err);
      if (this.#currentLabelMeta !== meta) return;
      this.#showEditStatus(i18next.t('labelmap:edit-failed-short'), {
        columns: ['type'], error: true, detail: i18next.t('labelmap:restore-label-failed'),
      });
    }
  }

  /**
   * Records the deleted state and tells the host, then redraws the card if that label is still the one on screen.
   * @param {Record<string, any>} meta - Updated in place.
   * @param {boolean} deleted
   * @param {boolean} canRestore - The server's say; a delete can find that an admin got there first.
   * @param {boolean} viaThisCard - A delete just made here is what Ctrl+Z may undo.
   * @returns {boolean} Whether the card was redrawn.
   */
  #setDeleted(meta, deleted, canRestore, viaThisCard) {
    meta.deleted = deleted;
    meta.can_restore = canRestore;
    if (typeof this.#onDelete === 'function') this.#onDelete(meta);
    if (this.#currentLabelMeta !== meta) return false;
    this.#deleted = deleted;
    this.#canRestore = canRestore;
    this.#deletedHere = deleted && viaThisCard;
    // A type-change Undo still on screen would now edit a deleted label, which the server refuses.
    if (deleted) this.#showEditStatus('');
    this.#applyInteractionLock();
    return true;
  }

  /**
   * Names the meta strip's date and the two editable columns for whoever is reading (#5047).
   *
   * On the viewer's own label the card is showing them their own work, and the own-label chip alone was easy to
   * miss, so the wording says it where they are already reading: "You labeled: <date>", "Your Rating", "Your Tags".
   * On anyone else's label all three keep the neutral wording. The severity heading is set in #renderSeverity()
   * instead, which owns that element and re-runs whenever the rating does.
   */
  #applyOwnLabelWording() {
    const els = this.#els;
    const own = this.#readonly;
    els.labeledWord.textContent = i18next.t(own ? 'labelmap:you-labeled' : 'common:labeled');
    els.tagsTitle.textContent = i18next.t(own ? 'labelmap:your-tags' : 'common:tags');
  }

  /**
   * Puts the severity faces and the Tags control into their live or inert state, with the reason on hover (#5047).
   *
   * The controls stay in place rather than disappearing when imagery is missing — a viewer who *can* edit needs to
   * be told why they can't right now, and a hidden control can't say anything. Neither carries the `disabled`
   * attribute for the same reason: a natively disabled element swallows the hover that opens its tooltip, so both
   * are marked `aria-disabled` and inert via their click guards instead, which also keeps the Tags button focusable
   * so keyboard users reach the explanation too.
   */
  #applyEditLock() {
    const els = this.#els;
    const meta = this.#currentLabelMeta;
    const allowed = this.#editingAllowed;
    const tip = this.#editLockReason() ?? '';
    // Doubles as the dimmed "not a control" cue: the same rule dims severity and tags for a viewer who can't edit.
    this.#root.classList.toggle('label-detail--editable', allowed);

    // Imagery that resolved to unavailable while the editor was open abandons the pick rather than saving it — the
    // tags were chosen against an image that turned out not to be there.
    if (this.#tagEditor.isOpen && !allowed) {
      this.#tagEditor.close();
      this.#renderTags(meta.tags);
    }
    els.tagsEdit.hidden = !this.#canEdit;
    els.tagsEdit.setAttribute('aria-disabled', String(this.#canEdit && !allowed));
    LabelDetail.#setTooltip(els.tagsEdit, tip);
    this.#setTagsEditLabel(this.#tagEditor.isOpen);
    this.#typeDropdown.setEditable(this.#canEdit);
    this.#typeDropdown.setDisabled(this.#canEdit && !allowed);
    LabelDetail.#setTooltip(this.#typeDropdown.button, tip);
    this.#renderSeverity(meta.severity, meta.label_type);
  }

  /**
   * Sets the count-aware tooltip on each column vote control (the thumbs in the Validations section) so hovering
   * anywhere on one — icon, count, or word — reads what clicking does, how many validators have already voted that
   * way, and whether our AI's vote is among them (#4572). When the label is locked, the lock reason wins instead.
   *
   * The option the user voted for gets its own phrasing: it counts the user separately from the others ("You and 2
   * other validators have agreed…" rather than "3 validators have agreed", Jon #4653) and says that clicking again
   * clears the vote, since for that one button the visible word no longer describes what clicking does.
   *
   * That last point is also why the pano hover-overlay buttons get a tooltip only while selected: unselected, their
   * full-width Agree/Disagree/Unsure labels already say what they do (Jon, #4574), so a tooltip would just repeat
   * them — but the selected one now clears rather than casts, which nothing else on it says.
   *
   * While the label is locked the reason goes on the vote column as a whole, since these sentences don't apply.
   */
  #renderVoteTooltips() {
    const els = this.#els;
    const lockTip = this.#lockReason();
    LabelDetail.#setTooltip(els.voteDisplay, lockTip ?? '');
    for (const action of Object.keys(els.voteButtons)) {
      const isVoted = !lockTip && this.#prevAction === action;
      let tip = '';
      if (!lockTip) {
        if (isVoted) {
          // {{count}} is the *other* validators, so the user isn't double-counted in their own tooltip. The i18next
          // `_zero` key covers "nobody else" without a second key and a branch here — it resolves whenever count is
          // 0, even in languages (zh-TW) whose CLDR rules have no zero category, so those carry only _zero/_other.
          const others = Math.max(0, (this.#validationCounts[action] ?? 1) - 1);
          tip = i18next.t(`labelmap:vote-tooltip-voted-${action.toLowerCase()}`, { count: others });
        } else {
          const count = this.#validationCounts[action] ?? 0;
          tip = i18next.t(`labelmap:vote-tooltip-${action.toLowerCase()}`, { count });
        }
        // The AI's vote is folded into this option's count, so flag it where it applies. Sentences are appended in
        // order of usefulness, so what clicking *does* lands last rather than trailing off into a footnote.
        if (this.#aiValidation === action) tip += ` ${i18next.t('labelmap:vote-tooltip-ai-included')}`;
        if (isVoted) tip += ` ${i18next.t('labelmap:vote-tooltip-clear')}`;
      }
      LabelDetail.#setTooltip(els.voteButtons[action], tip);
      LabelDetail.#setTooltip(els.panoOverlayButtons[action], isVoted ? i18next.t('labelmap:vote-tooltip-clear') : '');
    }
  }

  /**
   * Points the shared tooltip (psTooltip.js) at an element, or takes it away. The card's own tooltips go through
   * this rather than the native `title` attribute so a long sentence wraps inside a bounded card instead of
   * stretching into a single browser-drawn line the width of the card (#4778).
   * @param {Element} el - The trigger.
   * @param {string} text - The tooltip text, or an empty string to remove the tooltip.
   */
  static #setTooltip(el, text) {
    if (text) el.setAttribute('data-ps-tooltip', text);
    else el.removeAttribute('data-ps-tooltip');
  }

  /**
   * The URL of one vote icon variant: the four are the cross of filled/outline with the `-ai` suffix.
   *
   * @param {string} action - 'Agree', 'Disagree', or 'Unsure'.
   * @param {boolean} filled - Whether to fill the icon in, which reads as "this is the vote".
   * @param {boolean} isAi - Whether the AI validated this option, which the `-ai` variant marks.
   * @returns {string} The icon's asset URL.
   */
  static #voteIconSrc(action, filled, isAi) {
    const state = filled ? 'filled' : 'outline';
    return util.assetPath(`images/icons/validation/${action.toLowerCase()}-${state}${isAi ? '-ai' : ''}.svg`);
  }

  /**
   * Updates the three column icons to the right variant based on the user's current vote and the AI validation:
   *   - filled when the user voted this option, otherwise outline
   *   - `-ai` suffix when the AI validated this option
   * The icon carries no title of its own; hovering it falls through to the vote button's unified tooltip
   * (#renderVoteTooltips), so the icon and the button never show two competing explanations.
   */
  #renderVoteIcons() {
    for (const [action, img] of Object.entries(this.#els.voteIcons)) {
      img.src = LabelDetail.#voteIconSrc(action, this.#prevAction === action, this.#aiValidation === action);
    }
  }

  /**
   * Briefly shows the "drag to look around" hint over the imagery, once per session — nothing else signals
   * that the pano is pannable until the cursor is already over it.
   */
  #showPanHintOnce() {
    if (this.#deleted) return; // The deleted notice sits over the imagery instead, and the pano can't be judged.
    try {
      if (sessionStorage.getItem('psLabelDetailPanHintShown')) return;
      sessionStorage.setItem('psLabelDetailPanHintShown', 'true');
    } catch {
      return; // Storage access throws under "block all site data" settings; skip the hint rather than reject.
    }
    Toast.show({
      message: i18next.t('common:drag-to-look-around'),
      reference: this.#els.panoWrap,
      top: 14,       // Clear of the validation buttons along the bottom of the imagery.
      dark: true,    // It floats over street imagery, where a white card glares.
      compact: true, // An aside, not an announcement.
    });
  }

  /**
   * Shows or hides the address meta cell. The whole cell is hidden when no address is known so the meta row
   * doesn't render a dangling "Address:" label (non-GSV imagery and never-captured panos have none).
   * @param {?string} address - The street-level address to display, or null/empty to hide the cell.
   * @param {?{url: string, tooltip: string}} [link] - Imagery-provider link for the address; plain text when null.
   */
  #showAddress(address, link = null) {
    const els = this.#els;
    els.address.textContent = address || '';
    els.addressCell.hidden = !address;
    els.addressDivider.hidden = !address;
    if (address && link) {
      els.address.href = link.url;
      els.address.target = '_blank';
      els.address.rel = 'noopener noreferrer';
      els.address.append(newTabNote());
      // Full address (the strip may ellipsize it) plus where the link goes.
      els.address.title = `${address} — ${link.tooltip}`;
    } else {
      els.address.removeAttribute('href');
      els.address.removeAttribute('target');
      els.address.removeAttribute('rel');
      els.address.title = address || ''; // Native tooltip reveals the full address when the strip ellipsizes it.
    }
    this.#fitMetaRow(); // The address is the row's widest, most variable cell, so re-fit whenever it changes.
  }

  /**
   * Keeps the meta strip on a single line (#4572, Mikey review), giving up room in order: the clock time, then the
   * "Details" word (the ⓘ and its aria-label remain), then wrapping, which brings the word
   * back. With a view count (#6260) a phone always wraps.
   *
   * Out of room means the address clips or the fixed cells overflow the row outright. With no address only the
   * row's own overflow reports it — unhandled, it scrolls the whole card sideways (#5021).
   *
   * Idempotent: resets to the roomiest state before measuring, so it is safe to re-run on every address change and
   * card resize. Reset and re-measure are synchronous, so the driving ResizeObserver sees no net size change.
   */
  #fitMetaRow() {
    const els = this.#els;
    els.metaRow.classList.remove('label-detail__meta-row--no-time', 'label-detail__meta-row--compact-details',
      'label-detail__meta-row--wrap');
    // +1 absorbs sub-pixel rounding so a flush-fitting row doesn't flap the classes on and off.
    const rowOverflows = () => els.metaRow.scrollWidth > els.metaRow.clientWidth + 1;
    const addressClipped = () => !els.addressCell.hidden && els.address.scrollWidth > els.address.clientWidth + 1;
    const cramped = () => addressClipped() || rowOverflows();

    if (cramped()) els.metaRow.classList.add('label-detail__meta-row--no-time');
    if (cramped()) els.metaRow.classList.add('label-detail__meta-row--compact-details');
    // An address cut to a few letters says nothing, so it gets a line of its own.
    const addressTooShort = () => addressClipped() && els.address.clientWidth < LabelDetail.#MIN_ADDRESS_WIDTH_PX;
    if (rowOverflows() || addressTooShort()) {
      els.metaRow.classList.add('label-detail__meta-row--wrap');
      // There is room again, and a lone ⓘ on the last line would look stranded.
      els.metaRow.classList.remove('label-detail__meta-row--compact-details');
    }
  }

  /**
   * External link for viewing the label's pano on its imagery provider's own site, at the label's stored POV.
   * @param {Record<string, any>} meta - The label metadata payload (pano id + the label's POV).
   * @returns {?{url: string, tooltip: string}} The provider link, or null for providers without a public
   *     viewer (e.g. Infra3d).
   */
  #panoLink(meta) {
    const link = this.panoManager.panoViewer.publicViewerLink(meta.pano_id, {
      heading: meta.heading,
      pitch: meta.pitch,
    });
    return link && { url: link.url, tooltip: i18next.t(link.i18nKey) };
  }

  /** @returns {boolean} Whether the picker may open; if so it has been logged and drawn for the current type. */
  #prepareTypePicker() {
    const meta = this.#currentLabelMeta;
    if (!this.#editingEnabled || !meta) return false;
    this.#logAction('EditLabelTypeOpen');
    this.#typeDropdown.picker.render({ current: meta.label_type });
    return true;
  }

  /**
   * Highlights one of the three severity faces based on the label's numeric severity.
   * @param {?number} severity - The label's 1–3 severity, or null for unrated.
   * @param {string} labelType - The label type (drives positive/negative icon set).
   */
  #renderSeverity(severity, labelType) {
    const els = this.#els;
    // Hide entire section if the label type doesn't support severity ratings.
    els.severitySection.hidden = !util.misc.labelTypeHasSeverity(labelType);
    if (!util.misc.labelTypeHasSeverity(labelType)) return;

    const positive = util.misc.isPositiveLabelType(labelType);
    const titleKey = positive ? 'quality' : 'severity';
    const levelKeys = util.misc.getRatingLevelKeys(labelType);

    // On the viewer's own label the column is titled "Your Rating" rather than the per-type "Quality"/"Severity"
    // (#5047): the point of the heading there is whose rating it is, and the faces and their level words carry the
    // positive/negative scale the type-specific word would have named.
    const title = this.#readonly ? i18next.t('labelmap:your-rating') : i18next.t(`common:${titleKey}`);
    els.severityTitle.textContent = title;
    els.severity.setAttribute('aria-label', title);

    const editable = this.#editingAllowed;
    // A face that can't be clicked because the imagery didn't load explains that instead of naming its own level:
    // "Severity: Low" reads like an offer, and the lock is the more useful thing to say (#5047).
    const lockTip = this.#editLockReason();
    const scaleName = i18next.t(`common:${titleKey}`);

    els.severity.querySelectorAll('.severity-button').forEach((face) => {
      const faceSev = Number(face.dataset.severity);
      const selected = faceSev === Number(severity);
      face.classList.toggle('is-selected', selected);
      face.querySelector('.severity-button__icon').src = util.misc.getSmileyIconPath(faceSev, labelType, selected);
      const levelName = i18next.t(`common:${levelKeys[faceSev]}`);
      LabelDetail.#setTooltip(face, lockTip ?? `${scaleName}: ${levelName}`);
      const labelSpan = face.querySelector('.severity-button__label');
      labelSpan.textContent = levelName;

      // Editable faces are a focusable pick-one control (#2575); read-only ones stay out of the tab order.
      face.classList.toggle('severity-button--static', !editable);
      face.setAttribute('aria-pressed', String(selected));
      if (editable) face.removeAttribute('aria-disabled');
      else face.setAttribute('aria-disabled', 'true');
      // A face that's off but has a reason to give stays focusable so a keyboard user can land on it and hear the
      // reason; aria-disabled marks it inert without taking it out of reach. Plain read-only faces say nothing.
      if (editable || lockTip) face.removeAttribute('tabindex');
      else face.setAttribute('tabindex', '-1');
    });
  }

  /**
   * Renders the label's tags as read-only pills, or "None".
   * @param {string[]} tags
   */
  #renderTags(tags) {
    const els = this.#els;
    els.tags.replaceChildren();
    els.tags.classList.remove('label-detail__empty');
    if (tags && tags.length) {
      for (const tag of tags) {
        const pill = document.createElement('span');
        pill.className = 'tag-pill';
        const pillLabel = document.createElement('span');
        pillLabel.className = 'tag-pill__label';
        pillLabel.textContent = i18next.t(`common:tag.${tag.replace(/:/g, '-')}`);
        pill.appendChild(pillLabel);
        els.tags.appendChild(pill);
      }
    } else {
      els.tags.classList.add('label-detail__empty');
      els.tags.textContent = i18next.t('common:none');
    }
  }

  // ───────────────────────────────────────────────────────────────────
  // Editing severity and tags (#2575)
  // ───────────────────────────────────────────────────────────────────

  /**
   * Labels the Tags control for the state it's in: "Done" with the editor open, otherwise "Add" over a label with no
   * tags and "Edit" over one that has some — the list below an untagged label reads "None", so there is nothing to
   * edit yet (#5047).
   *
   * The visible word stays terse because the control sits inline beside the "Tags" heading, so the noun rides an
   * aria-label instead: a card can show two bare "Edit" buttons (this one and a story's), which is exactly the
   * ambiguity WCAG 2.4.6 is about.
   *
   * @param {boolean} editing - Whether the tag editor is open.
   */
  #setTagsEditLabel(editing) {
    const btn = this.#els.tagsEdit;
    let key = 'done-editing-tags';
    if (!editing) key = this.#currentLabelMeta?.tags?.length ? 'edit-tags' : 'add-tags';
    btn.textContent = i18next.t(`labelmap:${key}`);
    btn.setAttribute('aria-label', i18next.t(`labelmap:${key}-label`));
    btn.setAttribute('aria-expanded', String(editing));
  }

  /** A toast, not the small status by the title: the whole card was just redrawn, so it has to be noticed (#3671). */
  #showTypeConflictToast() {
    this.#showEditStatus('');
    Toast.show({
      message: i18next.t('labelmap:edit-conflict'),
      reference: this.#root,
      dark: true,    // It floats over the card's street imagery, where a white card glares.
      compact: true, // An aside on a redraw the reader can already see, not an announcement.
    });
  }

  /**
   * Shows a short status beside an editable column's heading, clearing it after a few seconds.
   *
   * Severity and tags save the moment they're clicked, with no button to press and no dialog to dismiss, so the
   * only thing telling the user their change was kept is this line (#5047). It rides the column's `aria-live`
   * span, which announces the outcome without moving focus off the control they just used.
   *
   * The message is held, then faded out over LabelDetail.#EDIT_STATUS_FADE_MS rather than cut, and the text is
   * only removed once the fade has finished — long enough that a screen reader has announced it.
   *
   * A success is held for a fraction of a failure's time: "Saved" is glanced at, if it's read at all, while a
   * failure asks the reader to do something about it.
   *
   * @param {string} text - The visible word. Empty to clear every column's status.
   * @param {object} [opts]
   * @param {string[]} [opts.columns] - Which columns to show it on ('type', 'severity', 'tags'); needed with a text.
   * @param {boolean} [opts.error=false] - Style it as a failure rather than a confirmation.
   * @param {string} [opts.detail=''] - The full sentence, when the visible word is only a summary of it.
   * @param {{label: string, onClick: (e: MouseEvent) => void}} [opts.action] - A button after the text (Undo); the
   *   status is held longer so there is time to reach it.
   */
  #showEditStatus(text, { columns, error = false, detail = '', action = null } = {}) {
    const spans = this.#els.editStatus;
    for (const timer of this.#editStatusTimers) clearTimeout(timer);
    this.#editStatusTimers = [];
    const shown = text ? columns : [];
    for (const [name, el] of Object.entries(spans)) {
      const on = shown.includes(name);
      LabelDetail.#fillEditStatus(el, on ? text : '', on ? detail : '', on ? action : null);
      el.classList.toggle('label-detail__edit-status--error', on && error);
      el.classList.remove('label-detail__edit-status--fading');
    }
    if (!text) return;

    let hold = error ? LabelDetail.#EDIT_STATUS_HOLD_ERROR_MS : LabelDetail.#EDIT_STATUS_HOLD_MS;
    if (action) hold = LabelDetail.#EDIT_STATUS_HOLD_UNDO_MS;
    this.#editStatusTimers.push(setTimeout(() => {
      for (const el of Object.values(spans)) el.classList.add('label-detail__edit-status--fading');
    }, hold));
    this.#editStatusTimers.push(setTimeout(() => {
      for (const el of Object.values(spans)) {
        LabelDetail.#fillEditStatus(el, '', '');
        el.classList.remove('label-detail__edit-status--fading');
      }
    }, hold + LabelDetail.#EDIT_STATUS_FADE_MS));
  }

  /**
   * Fills one column's status span: a terse word for the eye, the full sentence for the screen reader and the
   * tooltip.
   *
   * The two are separate nodes because the long form cannot sit in the flow. `.label-detail__col--severity` is
   * `flex: 0 0 auto`, so anything in its header sets the column's width outright — a sentence there widened it by
   * roughly its own length, squeezing the tags column to its 120px floor (and wrapping the row on a narrow host)
   * for as long as the message was up. An `sr-only` node is out of flow, so it costs no width at all.
   *
   * @param {HTMLElement} el - The column's status span.
   * @param {string} text - The visible word, or '' to clear.
   * @param {string} detail - The full sentence, or '' when the visible word is the whole message.
   * @param {?{label: string, onClick: (e: MouseEvent) => void}} action - A button to offer after the text, if any.
   */
  static #fillEditStatus(el, text, detail, action = null) {
    el.replaceChildren();
    LabelDetail.#setTooltip(el, detail);
    if (!text) return;
    if (action) {
      const button = document.createElement('button');
      button.type = 'button';
      button.className = 'label-detail__edit-status-action';
      button.textContent = action.label;
      button.addEventListener('click', action.onClick);
      el.append(document.createTextNode(text), button);
      return;
    }
    if (!detail) {
      el.textContent = text;
      return;
    }
    // The summary is hidden from the accessibility tree so the live region announces the sentence once rather than
    // the summary and then a restatement of it.
    const summary = document.createElement('span');
    summary.setAttribute('aria-hidden', 'true');
    summary.textContent = text;
    const announced = document.createElement('span');
    announced.className = 'sr-only';
    announced.textContent = detail;
    el.append(summary, announced);
  }

  /** The failure status: a terse word inline, the sentence explaining the rollback announced and on hover. */
  #showEditFailure(columns) {
    this.#showEditStatus(i18next.t('labelmap:edit-failed-short'), {
      columns, error: true, detail: i18next.t('labelmap:edit-failed'),
    });
  }

  /** Replaces the read-only pills with the tag editor's pick-any pills for this label's type. */
  #startTagEditing() {
    const meta = this.#currentLabelMeta;
    this.#logAction('EditTagsOpen');
    this.#setTagsEditLabel(true);
    this.#els.tags.classList.remove('label-detail__empty');
    this.#els.tags.textContent = '';
    this.#tagEditor.open(meta.label_type, meta.tags || []).catch((err) => {
      console.error('Could not load the tag list for editing:', err);
      this.#tagEditor.close();
      this.#setTagsEditLabel(false);
      this.#renderTags(meta.tags);
      this.#showEditFailure(['tags']);
    });
  }

  /** Closes the tag editor and saves the picked tags if they differ from the label's. */
  #finishTagEditing() {
    const picked = this.#tagEditor.close();
    this.#setTagsEditLabel(false);
    this.#submitEdit({ tags: picked });
  }

  /**
   * Queues a change for saving; serializing keeps two quick clicks from racing each other's responses.
   * @param {{labelType?: string, severity?: ?number, tags?: string[], undo?: boolean, viaKeyboard?: boolean}} change
   *   - The fields to change; an omitted one keeps its value. `undo` is the re-post of a type change's previous
   *   state, `viaKeyboard` that Ctrl+Z asked for it.
   * @returns {Promise<void>}
   */
  #submitEdit(change) {
    // The label the change was made on, captured at click time rather than read at the queue's turn: a save can
    // wait behind an in-flight one for longer than it takes to page to the next label, and #currentLabelMeta by
    // then names that one — which is the label this change would otherwise be written to.
    const meta = this.#currentLabelMeta;
    const save = () => this.#saveEdit(change, meta);
    this.#editQueue = this.#editQueue.then(save, save);
    return this.#editQueue;
  }

  /**
   * Saves a change through /label/edit, rendering it optimistically and rolling back on failure. The server's
   * response is what's rendered in the end, since it may drop tags invalid for the label type.
   *
   * A type change is not drawn ahead of the response, since the server decides the rating and tags under the new
   * type (#3671). Its status carries an Undo that re-posts the previous state, which the server folds with the
   * change so an undone slip leaves no edit behind.
   *
   * The save goes through even if the user has paged on — the edit was made and is theirs to keep — but nothing it
   * would draw reaches a card showing some other label; see the guard in `render`.
   *
   * @param {{labelType?: string, severity?: ?number, tags?: string[], undo?: boolean, viaKeyboard?: boolean}} change
   * @param {Record<string, any>} meta - The metadata of the label the change was made on.
   */
  async #saveEdit(change, meta) {
    const labelType = change.labelType ?? meta.label_type;
    const severity = Object.hasOwn(change, 'severity') ? change.severity : meta.severity;
    const tags = change.tags ?? meta.tags ?? [];
    const prev = { labelType: meta.label_type, severity: meta.severity ?? null, tags: meta.tags ?? [] };
    const typeChange = labelType !== prev.labelType;
    const sameTags = tags.length === prev.tags.length && tags.every((t) => prev.tags.includes(t));
    // The tag editor's pills are the tag display while it's open; redrawing would wipe the picks.
    const render = () => {
      if (this.#currentLabelMeta !== meta) return; // Paged on; this label's card isn't the one on screen.
      this.#typeDropdown.setType(meta.label_type);
      this.panoManager.setLabelType?.(meta.label_type);
      this.#renderSeverity(meta.severity, meta.label_type);
      if (!this.#tagEditor.isOpen) this.#renderTags(meta.tags);
      // The control reads "Add" or "Edit" by whether the label has tags, so the first tag saved (or a rollback to
      // none) flips it.
      this.#setTagsEditLabel(this.#tagEditor.isOpen);
    };
    if (!typeChange && severity === prev.severity && sameTags) {
      render(); // The tag editor may have just closed over an unchanged pick.
      return;
    }

    // Which columns this save speaks for, so its outcome is announced beside the control the user actually
    // touched. Derived rather than passed in, so a change carrying several fields would name each.
    const columns = [];
    if (typeChange) columns.push('type');
    if (severity !== prev.severity) columns.push('severity');
    if (!sameTags) columns.push('tags');

    if (typeChange) {
      // A tag pick in progress was for the old type; it is abandoned rather than saved under the new one. A pick
      // open on a label paged to since is left alone.
      if (this.#currentLabelMeta === meta && this.#tagEditor.isOpen) this.#tagEditor.close();
    } else {
      meta.severity = severity;
      meta.tags = tags;
      render();
    }

    try {
      const res = await this.#postJson('/label/edit', {
        label_id: meta.label_id,
        label_type: prev.labelType, // What the card showed; a card behind a change made elsewhere is told so (409).
        new_label_type: typeChange ? labelType : null,
        severity,
        tags,
        source: this.#source,
      });
      const conflict = res.status === 409;
      if (!res.ok && !conflict) throw new Error(`HTTP ${res.status}`);
      const body = await res.json();
      // Kept even after paging on, since saves queued behind this one for the same label start from these values.
      meta.label_type = body.label_type ?? meta.label_type;
      meta.severity = body.severity ?? null;
      meta.tags = body.tags ?? [];
      if (!conflict) this.#logEdit(meta, prev, change, sameTags);
      // Paging isn't blocked while the save is in flight; a newer label's card must not be rewritten with this one.
      // The host still hears of a plain save, which is how a tag pick saved by paging on reaches Gallery's grid.
      if (this.#currentLabelMeta !== meta) {
        if (!conflict && !typeChange && typeof this.#onEdit === 'function') this.#onEdit(meta);
        return;
      }
      render();
      if (conflict) {
        this.#showTypeConflictToast();
        if (meta.label_type !== prev.labelType) {
          await this.#refreshVotes(meta);
          if (typeof this.#onEdit === 'function') this.#onEdit(meta);
        }
        return;
      }
      if (typeChange && !change.undo) {
        const name = util.misc.labelTypeName(meta.label_type);
        this.#showEditStatus(i18next.t('labelmap:edit-type-changed', { labelType: name }), {
          columns: ['type'],
          action: {
            label: i18next.t('labelmap:edit-undo'),
            // `detail` 0 is the Ctrl+Z path, logged apart from the button.
            onClick: (e) => this.#submitEdit({ ...prev, undo: true, viaKeyboard: e.detail === 0 }),
          },
        });
      } else {
        this.#showEditStatus(i18next.t('labelmap:edit-saved'), { columns });
      }
      // Votes are per type, so the host hears of a type change only once they've been re-read for the new one.
      if (typeChange) await this.#refreshVotes(meta);
      if (typeof this.#onEdit === 'function') this.#onEdit(meta);
    } catch (err) {
      console.error(err);
      // Rolled back even after paging on, or saves queued behind this one would resend the values the server refused.
      meta.label_type = prev.labelType;
      meta.severity = prev.severity;
      meta.tags = prev.tags;
      if (this.#currentLabelMeta !== meta) {
        // The card shows another label now, so the failure can't be shown beside the control; a toast says it.
        Toast.show({ message: i18next.t('labelmap:edit-failed-previous'), reference: this.#root, dark: true });
        return;
      }
      render();
      this.#showEditFailure(columns);
    }
  }

  /**
   * Logs each field a saved edit changed, under the label it was made on even if the reader has paged on.
   * @param {Record<string, any>} meta - The label's metadata, holding the saved values.
   * @param {{labelType: string, severity: ?number, tags: string[]}} prev - The values before the edit.
   * @param {{undo?: boolean, viaKeyboard?: boolean}} change - The change as submitted.
   * @param {boolean} sameTags - The edit left the tags as they were.
   */
  #logEdit(meta, prev, change, sameTags) {
    const id = meta.label_id;
    if (meta.label_type !== prev.labelType) {
      const undoNote = change.undo ? '_undo=true' : '';
      const action = `EditLabelType_old=${prev.labelType}_new=${meta.label_type}${undoNote}`;
      this.#logAction(action, !!change.viaKeyboard, id);
    }
    if (meta.severity !== prev.severity) {
      this.#logAction(`EditSeverity_old=${prev.severity}_new=${meta.severity}`, false, id);
    }
    if (!sameTags) this.#logAction(`EditTags_old=${prev.tags.join('|')}_new=${meta.tags.join('|')}`, false, id);
  }

  /**
   * Re-reads votes, comments and the AI badge after a change only the server can resolve: a type change (the old
   * type's votes stop showing, #5510, and the badge may go, #5925) or an admin's delete (which files their Disagree,
   * #3591). A failure leaves them as they were.
   * @param {Record<string, any>} meta - The metadata of the label that changed.
   */
  async #refreshVotes(meta) {
    const url = this.#admin ? `/adminapi/label/id/${meta.label_id}` : `/label/id/${meta.label_id}`;
    const commentWrites = this.#commentWrites;
    // A vote cast now would be overwritten by the older counts on their way back.
    this.#setVoteButtonsDisabled(true);
    try {
      const response = await fetch(url, {
        method: 'GET',
        headers: { 'Content-Type': 'application/json' },
        signal: AbortSignal.timeout(LabelDetail.#REFRESH_TIMEOUT_MS),
      });
      if (!response.ok) return;
      const fresh = await response.json();
      if (this.#currentLabelMeta !== meta) return;
      const refreshed = ['num_agree', 'num_disagree', 'num_unsure', 'user_validation', 'ai_validation', 'ai_generated'];
      for (const key of refreshed) meta[key] = fresh[key];
      this.panoManager.setAiGenerated?.(meta.ai_generated);
      this.#validationCounts.Agree = meta.num_agree;
      this.#validationCounts.Disagree = meta.num_disagree;
      this.#validationCounts.Unsure = meta.num_unsure;
      this.#prevAction = meta.user_validation;
      this.#aiValidation = meta.ai_validation;
      this.#renderVoteCounts();
      // The border and pressed button show the user's own vote, which may be gone under the new type.
      this.#highlightVote(this.#readonly ? null : meta.user_validation);
      if (this.#commentWrites === commentWrites) {
        this.#loadComments(fresh.comments);
        this.#commentsChanged(meta);
      }
      this.#updateCommentRow();
    } catch (err) {
      console.error('Could not refresh the vote counts:', err);
    } finally {
      if (this.#currentLabelMeta === meta) this.#setVoteButtonsDisabled(false);
    }
  }

  // ───────────────────────────────────────────────────────────────────
  // Comment submission
  // ───────────────────────────────────────────────────────────────────

  /**
   * Shows a fresh comment list, dropping any edit or unsent text, which was about the label (or type) it replaces.
   * @param {Array<Record<string, any>|string>} [comments] - Admin endpoints send objects, others bare strings.
   */
  #loadComments(comments) {
    this.#comments = comments || [];
    this.#myCommentIdx = this.#comments.findIndex((c) => this.#isOwnComment(c));
    this.#editingComment = false;
    this.#deletedComment = false;
    this.#holdingWords = false;
    this.#focusCommentOnLoad = false;
    this.#awaitingReason = false;
    this.#votePending = false;
    this.#pickPending = false;
    this.#voteAnchor = null;
    this.#renderComments();
    this.#els.commentInput.value = '';
    this.#els.commentButton.classList.remove('is-active');
  }

  /** @param {Record<string, any>} meta - The metadata of the label whose comments changed. */
  #commentsChanged(meta) {
    meta.comments = this.#comments;
    if (typeof this.#onComments === 'function') this.#onComments(meta);
  }

  /**
   * The thumbs-up / thumbs-down / question glyphs the vote chip draws, keyed by vote. These are the path data from
   * images/icons/validation/{vote}-outline.svg, inlined for the same two reasons AVATAR_SVG below is: the icon files
   * hardcode their stroke color, and their `stroke-width: 1` over a 20-unit viewBox thins to a sub-pixel hairline at
   * chip size. Inlined they inherit `currentColor` — so the glyph's contrast is the chip text's contrast — at a
   * stroke tuned for this size (#5015).
   */
  static #VOTE_GLYPH_PATHS = {
    Agree: ['M7.04837 9.16083L9.48707 3C9.97215 3 10.4374 3.19651 10.7804 3.54631C11.1234 3.8961 11.3161 4.93574 '
      + '11.3161 5.43042V7.91736H14.7668C14.9436 7.91532 15.1187 7.95249 15.2799 8.0263C15.4412 8.10011 15.5848 '
      + '8.20879 15.7008 8.34482C15.8168 8.48084 15.9024 8.64095 15.9516 8.81406C16.0009 8.98717 16.0127 9.16914 '
      + '15.9862 9.34736L15.1448 14.943C15.1008 15.2395 14.9531 15.5097 14.729 15.704C14.5049 15.8982 14.2196 '
      + '16.0033 13.9255 15.9999H7.04837M7.04837 9.16083V15.9999M7.04837 9.16083H5.21935C4.89596 9.16083 4.58581 '
      + '9.29184 4.35714 9.52504C4.12847 9.75823 4 10.0745 4 10.4043V14.7565C4 15.0862 4.12847 15.4025 4.35714 '
      + '15.6357C4.58581 15.8689 4.89596 15.9999 5.21935 15.9999H7.04837'],
    Disagree: ['M7.04837 10.8392L9.48707 17C9.97215 17 10.4374 16.8035 10.7804 16.4537C11.1234 16.1039 11.3161 '
      + '15.0643 11.3161 14.5696V12.0826H14.7668C14.9436 12.0847 15.1187 12.0475 15.2799 11.9737C15.4412 11.8999 '
      + '15.5848 11.7912 15.7008 11.6552C15.8168 11.5192 15.9024 11.359 15.9516 11.1859C16.0009 11.0128 16.0127 '
      + '10.8309 15.9862 10.6526L15.1448 5.05703C15.1008 4.76052 14.9531 4.49025 14.729 4.29602C14.5049 4.10179 '
      + '14.2196 3.99669 13.9255 4.00008H7.04837M7.04837 10.8392V4.00008M7.04837 10.8392H5.21935C4.89596 10.8392 '
      + '4.58581 10.7082 4.35714 10.475C4.12847 10.2418 4 9.92548 4 9.5957V5.24355C4 4.91376 4.12847 4.59748 '
      + '4.35714 4.36428C4.58581 4.13109 4.89596 4.00008 5.21935 4.00008H7.04837'],
    Unsure: ['M4.66667 9.25L5.99026 9.25C6.54865 9.25 7.10308 9.34353 7.63056 9.52671L12.1812 11.107C12.8428 '
      + '11.3368 13.3361 11.896 13.4815 12.5812L13.5848 13.0682M4.66667 9.25V15.2955M4.66667 9.25H3C2.44772 9.25 '
      + '2 9.69772 2 10.25V14.2955C2 14.8477 2.44772 15.2955 3 15.2955H4.66667M4.66667 15.2955L9.84287 '
      + '16.0901C10.5297 16.1955 11.2309 16.1567 11.9018 15.976L17.3819 14.5001C17.7447 14.4024 18.0602 14.0948 '
      + '17.9507 13.7354C17.8166 13.295 17.3792 12.8963 16.2852 13.0682C14.3724 13.2803 10.0743 13.3227 8.18396 '
      + '11.7955',
    'M10 5.19823C10.1026 4.87321 10.4787 4.33616 11.2308 4.54819C12.1538 4.80844 12.4615 6.1733 10.9231 '
    + '6.82334V7.47337M10.9231 8.94841V9'],
  };

  /**
   * The words to show for a comment: a canned reason in the reader's own language, else the text as written.
   *
   * A canned reason is stored as the text of the button its writer saw, in whatever language they were reading, and
   * as its id (#5475). The id is what travels between languages, so a Dutch reader sees a Dutch "This is a driveway"
   * whichever language it was picked in; an id this page's locale files don't know falls back to the stored text.
   *
   * @param {Record<string, any>|string} c - An entry from #comments.
   * @returns {string}
   */
  static commentText(c) {
    if (typeof c !== 'object' || c === null) return String(c);
    const localized = typeof c.reason === 'string' ? validationReasons.text(c.reason) : null;
    return localized ?? c.comment;
  }

  /**
   * Builds the chip that pairs a comment with its author's vote on the label.
   *
   * The vote is the commenter's *current* one — the server joins it per (label_id, user_id) rather than storing it
   * with the comment — so a comment from someone whose vote was since cleared gets no chip (#5015).
   *
   * @param {Record<string, any>|string} c - An entry from #comments. Bare strings and entries with no vote yield null.
   * @returns {?HTMLSpanElement} The chip, or null when there is no vote to show.
   */
  static voteChipFor(c) {
    const vote = typeof c === 'object' && c !== null ? c.validation : null;
    if (!Object.hasOwn(LabelDetail.#VOTE_GLYPH_PATHS, vote)) return null;
    const word = i18next.t(`common:${util.camelToKebab(vote)}`);

    const chip = document.createElement('span');
    chip.className = `label-detail__comment-vote label-detail__comment-vote--${util.camelToKebab(vote)}`;
    // Read as one labeled node rather than a bare verb running into the comment text: `role="img"` collapses the
    // glyph and the word into a single announcement, and the label says whose verdict this is.
    chip.setAttribute('role', 'img');
    chip.setAttribute('aria-label', i18next.t('labelmap:commenter-voted', { vote: word }));

    const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    svg.setAttribute('viewBox', '0 0 20 20');
    svg.setAttribute('fill', 'none');
    svg.setAttribute('stroke', 'currentColor');
    svg.setAttribute('stroke-width', '1.8');
    svg.setAttribute('stroke-linecap', 'round');
    svg.setAttribute('stroke-linejoin', 'round');
    svg.setAttribute('aria-hidden', 'true');
    for (const d of LabelDetail.#VOTE_GLYPH_PATHS[vote]) {
      const path = document.createElementNS('http://www.w3.org/2000/svg', 'path');
      path.setAttribute('d', d);
      svg.appendChild(path);
    }
    chip.appendChild(svg);
    chip.appendChild(document.createTextNode(word));
    return chip;
  }

  /**
   * Renders the validator comments list. Admin mode receives {username, …} entries and hyperlinks the username to
   * /admin/user/<username>; non-admin mode receives {comment, mine, …} entries with no identifiers on them. Both
   * carry the commenter's vote, drawn as a chip beside the text.
   */
  #renderComments() {
    const els = this.#els;
    const count = this.#comments.length;

    // Count badge next to the section eyebrow — signals comments exist before the reader reaches the list.
    els.commentsCount.textContent = String(count);
    els.commentsCount.hidden = count === 0;

    els.validatorComments.replaceChildren();
    els.validatorComments.classList.remove('label-detail__empty');
    if (count === 0) {
      els.validatorComments.classList.add('label-detail__empty');
      els.validatorComments.textContent = i18next.t('labelmap:no-comments-yet');
      return;
    }
    // Anonymous avatar: a person glyph on a color keyed by the backend's per-label commenter index, so each
    // validator reads as a consistent "someone" within this card without any usernames on public surfaces.
    // The glyph is images/icons/user-feather.svg's path data, inlined (the icon files hardcode their stroke
    // color) so it inherits currentColor, with a heavier stroke tuned for this tiny size.
    const AVATAR_SVG = `
      <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round"
          stroke-linejoin="round" aria-hidden="true">
        <path d="M20 21v-2a4 4 0 0 0-4-4H8a4 4 0 0 0-4 4v2"/><circle cx="12" cy="7" r="4"/>
      </svg>`;
    const avatarFor = (c) => {
      const idx = typeof c === 'object' && c !== null && Number.isInteger(c.commenter) ? c.commenter : 0;
      const avatar = document.createElement('span');
      avatar.className = `label-detail__comment-avatar label-detail__comment-avatar--${idx % 6}`;
      avatar.innerHTML = AVATAR_SVG; // Static markup above — no user data involved.
      return avatar;
    };

    // Newest first, so a just-submitted comment lands right beneath the input above the list.
    [...this.#comments].reverse().forEach((c, i) => {
      if (i > 0) els.validatorComments.appendChild(document.createElement('hr'));
      const p = document.createElement('p');
      p.style.margin = '0';
      p.appendChild(avatarFor(c));

      // Relative-time pill; the exact date lives in the tooltip.
      const timeCreated = typeof c === 'object' && c !== null ? c.time_created : null;
      const whenPill = () => {
        const when = document.createElement('span');
        when.className = 'label-detail__comment-when';
        when.textContent = util.timeAgo(new Date(timeCreated));
        when.title = new Date(timeCreated).toLocaleString(i18next.language, util.SHORT_DATE_TIME);
        return when;
      };

      // Edit/Delete on your own comment, matching the pair a story of your own carries (`StorySection`). They trail
      // the comment text rather than leading it, so the reader meets what was said before what can be done to it.
      // Rendered only while the box is closed: mid-edit the box below is already acting on this comment, and a
      // second Edit beside it would just reopen what is open.
      const ownControls = () => {
        if (!this.#isOwnComment(c) || this.#locked || this.#editingComment) return [];
        const make = (cls, key, onClick) => {
          const btn = document.createElement('button');
          btn.type = 'button';
          btn.className = `label-detail__comment-own-control ${cls}`;
          btn.textContent = i18next.t(key);
          btn.disabled = this.#interactionBlocked;
          btn.addEventListener('click', onClick);
          return btn;
        };
        return [
          make('label-detail__comment-edit', 'labelmap:comment-edit', () => {
            if (this.#startCommentEdit()) this.#logAction('EditCommentOpen');
          }),
          make('label-detail__comment-delete', 'labelmap:comment-delete', () => this.#deleteOwnComment()),
        ];
      };

      const voteChip = LabelDetail.voteChipFor(c);
      const text = LabelDetail.commentText(c);
      if (this.#admin && typeof c === 'object' && c !== null) {
        const a = document.createElement('a');
        a.href = `/admin/user/${encodeURI(c.username)}`;
        a.textContent = c.username;
        p.appendChild(a);
        if (timeCreated) {
          p.appendChild(document.createTextNode(' '));
          p.appendChild(whenPill());
        }
        if (voteChip) {
          if (!timeCreated) p.appendChild(document.createTextNode(' '));
          p.appendChild(voteChip);
        }
        p.appendChild(document.createTextNode(`: ${text}`));
        for (const btn of ownControls()) p.appendChild(btn);
      } else {
        // Non-admin: {comment, mine} objects. A small "You" chip marks the signed-in user's own comment; the
        // admin branch above doesn't need one since it shows usernames. textContent/createTextNode escape — no
        // HTML injection.
        if (typeof c === 'object' && c !== null && c.mine) {
          const you = document.createElement('span');
          you.className = 'label-detail__comment-you';
          you.textContent = i18next.t('labelmap:you');
          p.appendChild(you);
        }
        if (timeCreated) p.appendChild(whenPill());
        if (voteChip) p.appendChild(voteChip);
        p.appendChild(document.createTextNode(text));
        for (const btn of ownControls()) p.appendChild(btn);
      }
      els.validatorComments.appendChild(p);
    });
  }

  /**
   * POSTs a comment for the current label to /labelmap/comment. On success, clears the input, briefly shows the
   * confirmation message, and updates the visible comments list — replacing the user's previous entry if one exists.
   * @param {string} comment - Trimmed, non-empty comment text.
   * @param {object} [opts]
   * @param {?string} [opts.reason=null] - The canned reason the text is (#5475), so analysis needn't match strings.
   * @param {boolean} [opts.fromPopover=false] - Written in the reason pop-up rather than the card's box, which keeps
   *     whatever the reader has in that box: it is no edit of theirs, and an unsent draft there is not this comment.
   * @returns {Promise<boolean>} Whether the comment was stored. Never rejects: a failure is reported on the card.
   */
  #submitComment(comment, { reason = null, fromPopover = false } = {}) {
    const els = this.#els;
    const context = LabelDetail.submissionContext(this.#viewerState(), this.#currentLabelMeta);

    els.commentButton.disabled = true;

    const data = {
      label_id: this.panoManager.label.labelId,
      label_type: this.panoManager.label.label_type,
      comment,
      reason,
      pano_id: context.panoId,
      heading: context.heading,
      pitch: context.pitch,
      zoom: context.zoom,
      lat: context.lat,
      lng: context.lng,
    };

    // Paging isn't blocked while this is in flight, so pin the label the comment belongs to and leave the card alone
    // if a newer one has been shown by the time the reply lands, the same guard #submitValidation keeps. The comment
    // itself landed server-side; reopening that label shows it.
    const commentedLabelMeta = this.#currentLabelMeta;
    return this.#postJson('/labelmap/comment', data).then(async (res) => {
      if (res.status === 409) {
        // The type changed under this card (#5510): reload so the user sees the right comments, keeping their text.
        if (this.#currentLabelMeta !== commentedLabelMeta) return false;
        await this.#redrawShownLabel(commentedLabelMeta.label_id);
        if (!reason && fromPopover) this.#keepTypedWords(comment);
        else if (!reason) els.commentInput.value = comment;
        this.#showTypeConflictToast();
        return false;
      }
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      this.#commentWrites++;
      const body = await res.json();
      if (this.#currentLabelMeta !== commentedLabelMeta) return true;
      const wasEdit = this.#editingComment && !fromPopover;
      if (!fromPopover) {
        els.commentInput.value = '';
        els.commentButton.classList.remove('is-active');
      }
      if (wasEdit && !reason) this.#logAction('EditComment');

      // Update the visible list. Admin views render objects with a username; non-admin views render bare comment
      // strings. Replace the user's existing comment (if any) rather than appending — the backend deletes prior
      // comments from the same user before inserting, so the visible list should match.
      const timeCreated = new Date().toISOString();
      // Keep the avatar color stable across the replace-own-comment flow; new commenters take the next index.
      const commenter = this.#myCommentIdx >= 0 && this.#comments[this.#myCommentIdx]
        ? this.#comments[this.#myCommentIdx].commenter ?? 0
        : this.#comments.reduce((max, c) => Math.max(max, (c && c.commenter) ?? -1), -1) + 1;
      // The chip mirrors the server's (label_id, user_id) join: the commenter's current vote, or none.
      const validation = this.#prevAction ?? null;
      const newEntry = this.#admin
        ? { username: body.username, comment, reason, time_created: timeCreated, commenter, validation }
        : { comment, reason, mine: true, time_created: timeCreated, commenter, validation };
      if (this.#myCommentIdx >= 0 && this.#myCommentIdx < this.#comments.length) {
        this.#comments[this.#myCommentIdx] = newEntry;
      } else {
        this.#comments.push(newEntry);
        this.#myCommentIdx = this.#comments.length - 1;
      }
      // The box closes now that a comment of theirs exists; Edit on the entry below is the way back into it. An edit
      // left open beside a pop-up save stays open, holding its own words.
      if (!fromPopover) {
        this.#editingComment = false;
        this.#holdingWords = false;
      }
      this.#updateCommentRow();
      this.#renderComments();
      this.#commentsChanged(commentedLabelMeta);
      // Announced after the row has settled — the live region sits outside it, so the collapse doesn't take the
      // message with it, and the reader hears the outcome of a card that is already in its final state.
      let statusKey = wasEdit ? 'labelmap:comment-updated' : 'labelmap:comment-submitted';
      if (reason || fromPopover) statusKey = 'common:validation-reason.saved';
      this.#flashCommentStatus(statusKey);
      return true;
    }).catch((err) => {
      console.error(err);
      if (this.#currentLabelMeta === commentedLabelMeta) {
        this.#flashCommentStatus('labelmap:comment-save-failed', 'failed');
      }
      return false;
    }).finally(() => {
      // Not a blanket re-enable: a stale reply must not unlock a card that is locked or still loading its next label.
      els.commentButton.disabled = this.#interactionBlocked;
    });
  }

  // ───────────────────────────────────────────────────────────────────
  // Admin flag controls
  // ───────────────────────────────────────────────────────────────────

  /**
   * Sets or clears one of the admin task flags (low_quality / incomplete / stale) on the current label's
   * audit task via /adminapi/setTaskFlag, then re-renders the flag buttons to reflect the new state.
   * @param {'low_quality'|'incomplete'|'stale'} flag
   * @param {boolean} state
   */
  #setFlag(flag, state) {
    fetch('/adminapi/setTaskFlag', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json; charset=utf-8' },
      body: JSON.stringify({ audit_task_id: this.#taskId, flag, state }),
    }).then((res) => {
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      this.#flags[flag] = state;
      this.#renderFlagButtons();
    }).catch((err) => console.error(err));
  }

  #renderFlagButtons() {
    for (const flag of this.#FLAG_NAMES) {
      this.#els.flagButtons[flag].classList.toggle('is-active', !!this.#flags[flag]);
    }
  }
}
