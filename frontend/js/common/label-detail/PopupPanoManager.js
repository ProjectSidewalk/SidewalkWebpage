/**
 * PopupPanoManager wraps a PanoViewer for the label popup (LabelPopup.js). It manages init, pano-load + fallback image,
 * label markers, and POV calculations.
 *
 * TODO so much of this code is a copy of code that's elsewhere (SVLabel/SVValidate/Gallery PanoManagers).
 */

import panzoom from 'panzoom';
import i18next from 'i18next';
import { LabelVisibilityToggle } from '../LabelVisibilityToggle.js';
import { PanoMarker } from '../PanoMarker.js';
import { aiLabelIndicator } from '../aiLabelIndicator.js';
import { MapillaryViewer } from '../pano-viewer/MapillaryViewer.js';
import { PannellumViewer } from '../pano-viewer/PannellumViewer.js';
import { createPanoAttribution } from '../pano-viewer/PanoAttribution.js';
import { createPanoViewerLogo } from '../pano-viewer/PanoViewerLogo.js';
import { personHasActed, whenFirstInputLands } from '../personInput.js';
import { util } from '../utilities.js';
import { PanoViewer } from '../pano-viewer/PanoViewer.js';
import '../pano-viewer/panoUtilities.js';
import {
  fetchBackupImageMetadata, fetchCropImageMetadata, freshBackupImage, retrySignedImage,
} from '../utilitiesSidewalk.js';

export class PopupPanoManager {
  // panoViewer always points at the active viewer (primary or Pannellum). Callers should query it through this
  // field so that label markers, POV math, and screenshots all hit the right thing per-label.
  panoViewer = undefined;
  label = undefined;
  activeViewerName = ''; // 'Default' (primary viewer), 'Pannellum', 'StaticApi', or 'StaticCrop'.
  /** @type {HTMLElement} */
  svHolder;

  #admin;
  #viewerType;
  #viewerAccessToken;
  /** @type {HTMLElement} */
  #buttonHolder;
  #labelMarkers = [];
  // The GSV/Mapillary/Infra3d viewer. Built on the first setPano() that needs it, not at init (#5128): Google bills
  // every StreetViewPanorama constructed, visible or not, and most visits to a hosting page never open a label. Nor
  // before a person has acted on the page (#6161), so a crawler loading a label's link gets none.
  #primaryViewer = undefined;
  #primaryViewerCreation = null; // In-flight #ensureViewer() promise, so concurrent setPano() calls share one build.
  #buildFailures = 0;
  // A failed build is retried for the next label (a transient quota or network blip shouldn't be permanent), but
  // the provider bills the constructor whether or not its init then succeeds, so a persistent failure (bad key,
  // exhausted quota, blocked script) must not turn every label opened into another billable attempt.
  static #MAX_BUILD_ATTEMPTS = 3;
  // Longest a deep-linked host should hold its own init on warmUp() before carrying on without the viewer; a
  // healthy build takes well under a second even on a cold cache.
  static DEEP_LINK_BUILD_WAIT_MS = 3000;
  // The whole zoom steps Explore's and Validate's zoom buttons offer. A convention of our viewers (all of them speak
  // GSV's zoom scale), not a domain value the backend owns, so it is not sourced from it.
  static #MIN_ZOOM = 1;
  static #MAX_ZOOM = 3;
  #pannellumViewer = undefined;  // Only constructed when an expired pano with a self-hosted image is shown.
  #loadingEl; // The card's "Loading imagery" overlay (.label-detail__pano-loading), a sibling of the holder.
  // Identifies the newest setPano() call. Its late work — the deferred resize/POV, the reveal, the fallback panel —
  // all mutates one shared holder, so an abandoned load reaching those steps would paint over the label that
  // replaced it. LabelDetail guards its own async tail the same way, on #currentLabelMeta.
  #loadToken = 0;
  // Each canvas holds its viewer's mount and the label markers side by side. The viewer renders into the mount, so an
  // image filter there (#6248) leaves the markers alone.
  #panoCanvas;
  #pannellumCanvas;
  #panoImagery;
  #pannellumImagery;
  #panoNotAvailable;
  #waitingPanel;
  #waitingPressSeen = false; // One press of "Show imagery" can arrive as a key and then its click.
  #fallbackContainer;
  #fallbackPanzoomWrap;
  #fallbackImage;
  #fallbackMarker;
  #fallbackPanzoom;
  #logo;
  #attribution;
  #cropUrl;
  // Whether the crop, or the "Show imagery" button, is standing in for live imagery that waits for a person (#6161).
  #stillUp = false;

  /**
   * Called when a crop setPano() reported as shown fails for good, so the host can relock what it unlocked.
   * @type {?Function}
   */
  onFallbackLost = null;

  /**
   * Called when the "Show imagery" button is pressed, so the host can log it.
   * @type {?((viaKeyboard: boolean) => void)}
   */
  onShowImageryPress = null;
  #labelsHidden = false;

  /**
   * A label type's canonical marker icon, from util.misc's central label-type registry.
   * @param {string} labelType
   * @returns {string} The icon URL.
   */
  #iconFor(labelType) {
    return util.misc.getIconImagePaths(labelType).iconImagePath;
  }

  /**
   * @param {boolean} admin - Whether the user is an admin (enables pano navigation).
   * @param {typeof PanoViewer} viewerType - The type of pano viewer to initialize.
   * @param {string} viewerAccessToken - Access token for requesting pano viewer images.
   */
  constructor(admin, viewerType, viewerAccessToken) {
    this.#admin = admin;
    this.#viewerType = viewerType;
    this.#viewerAccessToken = viewerAccessToken;
  }

  /**
   * Builds a PopupPanoManager and its DOM. The pano viewer itself is created by the first setPano() (#5128).
   *
   * @param {HTMLElement} svHolder - One single DOM element.
   * @param {HTMLElement} buttonHolder - DOM element that holds the validation buttons.
   * @param {boolean} admin
   * @param {typeof PanoViewer} viewerType
   * @param {string} viewerAccessToken
   * @returns {Promise<PopupPanoManager>}
   */
  static create(svHolder, buttonHolder, admin, viewerType, viewerAccessToken) {
    const manager = new PopupPanoManager(admin, viewerType, viewerAccessToken);
    // A promise, matching the provider viewers' create() factories that hosts await the same way; an executor so a
    // failure in #init rejects it rather than throwing synchronously.
    return new Promise((resolve) => {
      manager.#init(svHolder, buttonHolder);
      resolve(manager);
    });
  }

  /**
   * @param {string} tag
   * @param {string} id
   * @param {Partial<CSSStyleDeclaration>} styles
   * @param {string} [className]
   * @returns {HTMLElement}
   */
  static #build(tag, id, styles, className = '') {
    const el = document.createElement(tag);
    el.id = id;
    if (className) el.className = className;
    Object.assign(el.style, styles);
    return el;
  }

  /**
   * Builds the pano canvas, the fallback viewers' DOM, and the provider logo, and schedules the free part of the
   * viewer's load. Nothing here talks to the imagery provider.
   * @param {HTMLElement} svHolder
   * @param {HTMLElement} buttonHolder
   */
  #init(svHolder, buttonHolder) {
    this.#buttonHolder = buttonHolder;
    this.svHolder = svHolder;
    this.svHolder.classList.add('admin-panorama');
    this.#loadingEl = svHolder.parentElement.querySelector('.label-detail__pano-loading');

    // svHolder's children are absolutely aligned, svHolder's position has to be either absolute or relative
    const position = getComputedStyle(this.svHolder).position;
    if (position !== 'absolute' && position !== 'relative') {
      this.svHolder.style.position = 'relative';
    }

    // Panorama will be added to a mount inside panoCanvas. Use 100%/100% so the viewer fills the CSS-driven container
    // rather than locking in whatever pixel dimensions the element happened to measure at init time.
    this.#panoCanvas = PopupPanoManager.#build('div', 'pano', { width: '100%', height: '100%' });
    this.#panoImagery = PopupPanoManager.#build('div', 'pano-imagery', { width: '100%', height: '100%' });
    this.#panoCanvas.append(this.#panoImagery);

    // Separate container for the Pannellum fallback viewer. Created up-front but only mounted with a Pannellum
    // instance when we hit an expired pano that has a self-hosted copy.
    this.#pannellumCanvas = PopupPanoManager.#build('div', 'pano-pannellum', {
      width: '100%', height: '100%', display: 'none',
    });
    this.#pannellumImagery = PopupPanoManager.#build('div', 'pano-pannellum-imagery', {
      width: '100%', height: '100%',
    });
    this.#pannellumCanvas.append(this.#pannellumImagery);

    // No-imagery / expired-label panel (#4483): a branded logo, one concise line, and a button CTA. Absolutely fills
    // svHolder (kept position:relative above) and centers its content; styled via .pano-not-avail in label-detail.css.
    this.#panoNotAvailable = PopupPanoManager.#build('div', 'pano-not-avail', {}, 'pano-not-avail');
    this.#panoNotAvailable.innerHTML = `
        <img class="pano-not-avail__logo" alt=""
             src="${util.assetPath('images/logos/ProjectSidewalkLogo_NoText_WheelchairCircleCentered_100x100.png')}">
        <p class="pano-not-avail__msg">${i18next.t('common:errors.title')}</p>
        <a id="explore-street" class="pano-not-avail__cta"
           href="#">${i18next.t('common:errors.explore-street')}<span aria-hidden="true">→</span></a>`;

    // What a label with no saved crop shows while its live imagery waits for a person (#6161); nothing is loading
    // yet, so no loading notice. Pressing the button is itself the input being waited for.
    this.#waitingPanel = PopupPanoManager.#build('div', 'pano-waiting', {}, 'pano-not-avail');
    this.#waitingPanel.innerHTML = `
        <img class="pano-not-avail__logo" alt=""
             src="${util.assetPath('images/logos/ProjectSidewalkLogo_NoText_WheelchairCircleCentered_100x100.png')}">
        <button type="button" class="pano-not-avail__cta pano-not-avail__cta--button">
          ${i18next.t('common:show-imagery')}</button>`;
    // The press hides the panel at once, so a pointer's own click never reaches the button: its pointerdown is the
    // press. A screen reader's press is a click alone.
    for (const type of ['pointerdown', 'keydown', 'click']) {
      this.#waitingPanel.querySelector('button').addEventListener(type, (e) => {
        if (e instanceof KeyboardEvent && e.key !== 'Enter' && e.key !== ' ') return;
        if (this.#waitingPressSeen) return;
        this.#waitingPressSeen = true;
        this.onShowImageryPress?.(e.type !== 'pointerdown');
      });
    }

    this.#fallbackContainer = PopupPanoManager.#build('div', 'pano-fallback-container', {
      position: 'relative',
      width: '100%',
      height: '100%',
      display: 'none',
      overflow: 'hidden',
    });
    // The panzoom target — wraps the image. The marker stays OUTSIDE this wrapper so it doesn't scale
    // with the image; instead we reposition it manually whenever panzoom emits a transform event.
    // Cursor comes from CSS (#pano-fallback-pz grab/grabbing) — an inline cursor here would override the
    // :active grabbing state.
    this.#fallbackPanzoomWrap = PopupPanoManager.#build('div', 'pano-fallback-pz', { width: '100%', height: '100%' });
    this.#fallbackImage = PopupPanoManager.#build('img', 'pano-fallback-image', {
      width: '100%',
      height: '100%',
      objectFit: 'cover',
      userSelect: 'none',
      pointerEvents: 'none',
    });
    // A div, not an img, so it wears the shared .label-marker styles — including the hidden state, which fades an
    // icon drawn by ::before and so can't reach into an <img> (#2477).
    this.#fallbackMarker = PopupPanoManager.#build('div', 'pano-fallback-marker', {
      position: 'absolute',
      width: '28px',
      height: '28px',
      transform: 'translate(-50%, -50%)',
      display: 'none',
      pointerEvents: 'none',
    }, 'icon-outline label-marker');
    this.#fallbackImage.addEventListener('error', () => this.#onFallbackImageError());
    this.#fallbackPanzoomWrap.append(this.#fallbackImage);
    this.#fallbackContainer.append(this.#fallbackPanzoomWrap, this.#fallbackMarker);

    this.svHolder.append(
      this.#panoCanvas, this.#pannellumCanvas, this.#fallbackContainer, this.#panoNotAvailable, this.#waitingPanel,
    );

    // Capturing the pointer sends a drag's release to the imagery wherever it is let go. Infra3D only listens on its
    // own canvas, and a disabled button over the imagery would swallow mouseup (#5295, #5294). Touch viewers end on
    // touchend; links and buttons keep their own click.
    this.svHolder.addEventListener('pointerdown', (e) => {
      if (e.pointerType === 'touch' || e.button !== 0 || !(e.target instanceof Element)) return;
      if (e.target.closest('a, button')) return;
      e.target.setPointerCapture(e.pointerId);
    }, true);

    // Initialize panzoom on the wrapper.
    this.#fallbackPanzoom = panzoom(this.#fallbackPanzoomWrap, {
      minZoom: 1,
      maxZoom: 8,
      bounds: true,
      boundsPadding: 1,
      zoomDoubleClickSpeed: 1, // Disables double-click zoom (it would conflict with the dialog UI).
      disableKeyboardInteraction: true,
    });
    this.#fallbackPanzoom.on('transform', () => this.#updateFallbackMarkerPosition());

    this.#logo = createPanoViewerLogo(this.svHolder, this.#viewerType.SOURCE);
    this.#logo.showPrimaryLogo();
    this.#attribution = createPanoAttribution(this.svHolder);

    // Pre-pay the viewer library's download (free) so the first open only pays for the viewer itself. Idle-timed so
    // it never competes with the host page's own load; a failure here just means the first open downloads it.
    util.afterLoadIdle(() => {
      this.#viewerType.preloadLibrary().catch((err) => console.warn('Pano viewer library preload failed:', err));
    });
  }

  /**
   * Returns the primary viewer, building it on the first call. Concurrent callers share the one in-flight build; a
   * failed build is retried by the next call, up to #MAX_BUILD_ATTEMPTS, after which it rejects without building.
   *
   * Reached through setPano() and warmUp(), both after the host has laid out the popup — `visibility: hidden`
   * qualifies (Gallery's closed expanded view), `display: none` does not — because Mapillary measures its container
   * at init. Deliberately does NOT point `panoViewer` at the result: that is setPano()'s job, per label, or a build
   * resolving late would hijack a Pannellum viewer that is showing an expired label.
   *
   * @returns {Promise<PanoViewer>} The primary viewer.
   */
  #ensureViewer() {
    if (this.#primaryViewer) return Promise.resolve(this.#primaryViewer);
    if (this.#buildFailures >= PopupPanoManager.#MAX_BUILD_ATTEMPTS) {
      return Promise.reject(new Error('Pano viewer build abandoned after repeated failures'));
    }
    if (!this.#primaryViewerCreation) {
      /** @type {Record<string, any>} */
      const panoOptions = {
        accessToken: this.#viewerAccessToken,
        scrollwheel: true,
        defaultNavigation: !!this.#admin, // Only allow navigation on admin version, not on normal LabelMap.
        // The popup never reads a pano's links (the admin arrows are the SDK's own), and waiting for Mapillary's
        // linked-pano graph only delays the reveal (#5581).
        linkedPanos: false,
      };
      // Paging through labels jumps between unrelated panos, where Mapillary's animated transition only shows the
      // wrong place turning toward the next label (#5582).
      if (this.#viewerType === MapillaryViewer) panoOptions.instantTransitions = true;
      // Starts from a resolved promise so a synchronous throw in create() rejects like any other failure.
      this.#primaryViewerCreation = Promise.resolve()
        .then(() => this.#viewerType.create(this.#panoImagery, panoOptions))
        .then((viewer) => {
          this.#primaryViewer = viewer;
          viewer.addListener('pano_changed', () => {
            // Only show the label if we're looking at the correct pano.
            for (const marker of this.#labelMarkers) {
              marker.marker.setVisible(marker.panoId === viewer.getPanoId());
            }
          });
          return viewer;
        }, (err) => {
          // Loud, because setPano() otherwise folds this into the same silent fallback as a single missing pano,
          // and "the provider won't initialize" is a different diagnosis from "this pano is gone".
          this.#buildFailures += 1;
          console.error(
            `Pano viewer failed to build (attempt ${this.#buildFailures} of ${PopupPanoManager.#MAX_BUILD_ATTEMPTS}):`,
            err,
          );
          throw err;
        })
        .finally(() => {
          this.#primaryViewerCreation = null;
        });
    }
    return this.#primaryViewerCreation;
  }

  /**
   * Starts building the primary viewer now, if it doesn't exist yet, so that work overlaps the label's metadata
   * fetch instead of queueing behind it. Call once the host has shown the popup and knows a label is coming: this is
   * the billable step, so it must not run for a visitor who merely loaded the page, and it does nothing until a
   * person has acted on the page (#6161). Never rejects — setPano() makes the real attempt and owns the fallback.
   *
   * @param {number} [maxWaitMs] - Resolve after this long even if the build hasn't settled. For a host holding its
   *     own init on the build: a provider whose bootstrap never loads leaves the build pending forever, and the host
   *     must not hang with it.
   * @returns {Promise<void>} Settles once the build has succeeded or failed (or the wait has elapsed), or at once
   *     when there is no build to wait for, for a host that wants to hold its own heavy init until then (a
   *     deep-linked label: the build competes badly with a map coming up beside it).
   */
  async warmUp(maxWaitMs) {
    if (!personHasActed()) return;
    const build = this.#ensureViewer().then(() => undefined, () => undefined);
    if (maxWaitMs === undefined) return build;
    await Promise.race([build, new Promise((resolve) => setTimeout(resolve, maxWaitMs))]);
  }

  /**
   * The elements the image adjustments filter goes on: every element that can hold the label's imagery and nothing
   * the card draws over it, so the markers and the "no imagery" panel keep their own colors (#6248). A credit or logo
   * that a viewer draws inside its own canvas is filtered with it, as on Explore. They exist from init, before any
   * viewer is built, so filtering them never brings a (billable) build forward.
   * @returns {HTMLElement[]} The live viewer's mount, the Pannellum viewer's mount, and the saved crop.
   */
  adjustableImagery() {
    return [this.#panoImagery, this.#pannellumImagery, this.#fallbackImage];
  }

  /**
   * Clears all labels from the panorama.
   */
  clearLabels() {
    for (const marker of this.#labelMarkers) {
      marker.marker.removeMarker();
    }
    this.#labelMarkers = [];
  }

  /**
   * Sets the panorama ID and POV from label metadata. Fallback chain, in order of preference:
   *   1. Live primary viewer (GSV/Mapillary/Infra3d) — skipped if `expired` is set.
   *   2. Self-hosted Pannellum copy from /backupImage/:panoId — used when `backupImage` is provided.
   *   3. Static screenshot at `cropUrl`.
   *   4. "Imagery not available" error message.
   *
   * Steps 2 and 3 show Project Sidewalk's own copy of the imagery, so they carry the attribution the provider's live
   * viewer would otherwise draw itself (#4865).
   *
   * Step 1 costs money, so it waits for a person to act on the page (#6161). The label's crop, or a "Show imagery"
   * button when it has none, is up meanwhile, and the promise stays pending for as long as nobody does.
   *
   * @param {string} panoId
   * @param {{heading: number, pitch: number, zoom: number}} pov
   * @param {?string} cropUrl - URL for the screenshot fallback image, if available.
   * @param {boolean} [expired=false] - When true, skips the live attempt (imagery known to be expired).
   * @param {?Record<string, any>} [backupImage=null] - Self-hosted pano metadata; fetched from the backend if null.
   * @param {?Record<string, any>} [attribution=null] - The pano's structured imagery attribution
   *     (`pano_data.attribution` in the label payload). Falls back to the backup metadata's, when there is one.
   * @returns {Promise<boolean>} Whether a viewable image of the label was shown — live/Pannellum imagery or the
   *                             static crop (step 1–3). Only `false` for step 4, the "imagery not available" panel.
   */
  async setPano(panoId, pov, cropUrl, expired = false, backupImage = null, attribution = null) {
    const load = ++this.#loadToken;
    this.#cropUrl = typeof cropUrl === 'string' ? cropUrl : null;
    delete this.#fallbackImage.dataset.resigned; // One element serves every label; each gets its own retry.
    this.#coverWithLoading(); // Hidden until we've finished rendering.
    // Reset fallback zoom/pan so a previous label's manipulation doesn't leak into this one.
    this.#resetFallbackTransform();

    // Step 1: try the live primary viewer, unless we already know the imagery is gone. Building the viewer is part
    // of the attempt: if the provider can't even initialize, the label still gets its backup/crop.
    if (!expired) {
      if (!personHasActed()) {
        this.#putUpStill(attribution);
        // The input may be Esc closing the card, so wait for it to land and build nothing for a closed card.
        await whenFirstInputLands();
        if (load !== this.#loadToken || this.#closedByHost()) return false;
        // A crop stays up until the pano has loaded under it; without one the loading notice is now true.
        if (!this.#cropUrl) this.#coverWithLoading();
      }
      try {
        const primaryViewer = await this.#ensureViewer();
        await primaryViewer.setPano(panoId);
        this.#teardownPannellum();
        this.activeViewerName = 'Default';
        await this.#panoSuccessCallback(pov, load);
        this.#finishLoad(load);
        return true;
      } catch {
        // Primary viewer failed — lazy-fetch backup metadata if caller didn't pre-supply it.
        if (!backupImage) backupImage = await fetchBackupImageMetadata(panoId);
      }
    } else if (!backupImage) {
      // Already known expired and no backup pre-supplied — fetch now before trying Pannellum.
      backupImage = await fetchBackupImageMetadata(panoId);
    }
    // A label payload from page load can carry a URL whose signature has since expired (#5861).
    backupImage = await freshBackupImage(backupImage);
    // A newer label took over during the requests above; its own load owns the viewer now.
    if (load !== this.#loadToken) return false;
    const ownCopyAttribution = attribution || (backupImage && backupImage.attribution) || null;

    // Step 2: try the self-hosted Pannellum copy if we have its metadata.
    if (backupImage) {
      try {
        await this.#showPannellumPano(backupImage, pov);
        this.activeViewerName = 'Pannellum';
        this.#finishLoad(load, { showAttribution: true, attribution: ownCopyAttribution });
        return true;
      } catch (err) {
        // The pano area belongs to the newest load. Loads on the viewer run one at a time, so this one's failure
        // can arrive after its successor has put the Pannellum canvas up and begun loading into it; hiding the
        // canvas now would leave that label with a marker over an empty pano area.
        if (load !== this.#loadToken) return false;
        console.error('PannellumViewer failed to load; falling back to crop:', err);
        this.#teardownPannellum();
      }
    } else if (load === this.#loadToken) {
      this.#teardownPannellum();
    }

    // Step 3 & 4: hand off to the existing failure callback, which shows the crop if cropUrl is set
    // and a generic "imagery not available" message otherwise. Its return distinguishes those two outcomes.
    if (load !== this.#loadToken) return false;
    this.activeViewerName = 'StaticCrop';
    const cropShown = await this.#panoFailureCallback();
    this.#finishLoad(load, { showAttribution: cropShown, attribution: ownCopyAttribution });
    return cropShown;
  }

  /**
   * Ends a load: settles the attribution overlay, drops the spinner, and reveals the imagery — unless a newer label
   * has taken over or the host closed over this one. The overlay belongs here rather than at each call site so a
   * superseded load can't credit its own imagery over the label that replaced it.
   *
   * @param {number} load - The token this load was issued.
   * @param {object} [options]
   * @param {boolean} [options.showAttribution=false] - Whether the image on screen is Project Sidewalk's own copy,
   *     which carries the credit the provider's live viewer would otherwise draw itself (#4865).
   * @param {?Record<string, any>} [options.attribution=null] - The structured attribution to show, when there is one.
   */
  #finishLoad(load, { showAttribution = false, attribution = null } = {}) {
    if (load !== this.#loadToken) return;
    if (this.#stillUp) {
      this.#takeDownStill();
      // The crop stayed up over the viewer loading under it, so it comes down here.
      if (this.activeViewerName !== 'StaticCrop') this.#fallbackContainer.style.display = 'none';
    }
    if (showAttribution) this.#attribution.show(attribution);
    else this.#attribution.hide();
    // Focus was parked on the overlay by a press of "Show imagery"; it moves on to the imagery that replaces it.
    const focusParked = document.activeElement === this.#loadingEl;
    this.#loadingEl.hidden = true;
    if (!this.svHolder.dataset.closedDuringLoad) this.svHolder.style.visibility = 'visible';
    if (focusParked) PopupPanoManager.#focusForNow(this.svHolder.parentElement);
  }

  /**
   * Shows the label's saved crop, or a "Show imagery" button without one, while its live imagery waits for a person
   * (#6161). Either sits over the viewers, not in their place: the viewer is built underneath and needs its layout.
   * @param {?Record<string, any>} attribution - The credit our own copy of the imagery has to carry (#4865).
   */
  #putUpStill(attribution) {
    this.#stillUp = true;
    this.activeViewerName = 'StaticCrop';
    this.#panoCanvas.style.display = 'block';
    for (const canvas of [this.#panoCanvas, this.#pannellumCanvas]) canvas.style.visibility = 'hidden';
    if (this.#cropUrl) {
      Object.assign(this.#fallbackContainer.style, { position: 'absolute', inset: '0' });
      this.#showCrop();
      this.#attribution.show(attribution);
    } else {
      this.#showWaitingPanel();
    }
    this.#loadingEl.hidden = true;
    if (!this.svHolder.dataset.closedDuringLoad) this.svHolder.style.visibility = 'visible';
  }

  /** Shows the "Show imagery" button alone, for a label with no crop to wait behind. */
  #showWaitingPanel() {
    this.#fallbackContainer.style.display = 'none';
    this.#panoNotAvailable.style.display = 'none';
    this.#attribution.hide();
    this.#logo.hide();
    this.#waitingPressSeen = false;
    this.#waitingPanel.style.display = 'flex';
  }

  /** Undoes #putUpStill()'s styling; whether the crop stays on screen is up to the load that follows. */
  #takeDownStill() {
    if (!this.#stillUp) return;
    this.#stillUp = false;
    for (const canvas of [this.#panoCanvas, this.#pannellumCanvas]) canvas.style.visibility = '';
    Object.assign(this.#fallbackContainer.style, { position: 'relative', inset: '' });
    this.#waitingPanel.style.display = 'none';
  }

  /**
   * Hands the pano area to the "Loading imagery" overlay, as every load starts. A pressed "Show imagery" button
   * vanishes with its panel, so its focus moves to the overlay: a screen reader keeps its place and hears the result.
   */
  #coverWithLoading() {
    const pressed = this.#waitingPanel.contains(document.activeElement);
    this.#takeDownStill();
    this.svHolder.style.visibility = 'hidden';
    this.#loadingEl.hidden = false;
    if (pressed) PopupPanoManager.#focusForNow(this.#loadingEl);
  }

  /**
   * Puts keyboard focus on an element that isn't a control, only for as long as focus stays there, so it doesn't
   * become something a click can focus.
   * @param {HTMLElement} el
   */
  static #focusForNow(el) {
    el.tabIndex = -1;
    el.addEventListener('blur', () => el.removeAttribute('tabindex'), { once: true });
    el.focus({ preventScroll: true });
  }

  /**
   * @returns {boolean} Whether the host has closed the card. A dialog is asked directly: it keeps its layout while
   *     it fades out, and its close event, which sets the host's flag, arrives later.
   */
  #closedByHost() {
    if (this.svHolder.dataset.closedDuringLoad || this.svHolder.closest('dialog')?.open === false) return true;
    const { width, height } = this.svHolder.getBoundingClientRect();
    return width === 0 || height === 0;
  }

  /**
   * Hides the Pannellum canvas and points panoViewer back at the primary viewer (undefined until the first live
   * pano has built it).
   */
  #teardownPannellum() {
    this.#pannellumCanvas.style.display = 'none';
    this.panoViewer = this.#primaryViewer;
    this.#logo.showPrimaryLogo();
  }

  /**
   * Shows the Pannellum viewer for the given pano. Creates the viewer on the first call, then reused on later calls.
   *
   * @param {Record<string, any>} backupImage
   * @param {{heading: number, pitch: number, zoom: number}} pov
   */
  async #showPannellumPano(backupImage, pov) {
    // Hide primary canvas, fallback image, and any error messages. A still stays up until this pano has loaded.
    this.#panoCanvas.style.display = 'none';
    if (!this.#stillUp) this.#fallbackContainer.style.display = 'none';
    this.#panoNotAvailable.style.display = 'none';
    this.#buttonHolder.style.display = '';
    this.#pannellumCanvas.style.display = 'block';

    if (this.#pannellumViewer) {
      await this.#pannellumViewer.loadPano(backupImage.pano_id, backupImage, pov);
    } else {
      this.#pannellumViewer = await PannellumViewer.create(this.#pannellumImagery, {
        panoMetadata: backupImage,
        startPanoId: backupImage.pano_id,
        startHeading: pov.heading,
        startPitch: pov.pitch,
        startZoom: pov.zoom,
      });
    }
    this.panoViewer = this.#pannellumViewer;
    this.#logo.showSourceLogo();

    this.renderLabel(this.label);
  }

  /**
   * Refreshes all views for the new pano and saves historic pano metadata.
   * @param {{heading: number, pitch: number, zoom: number}} targetPov - The desired pov to set for the pano.
   * @param {number} [load] - The issuing setPano()'s token; its deferred work is dropped once a newer load exists.
   * @returns {Promise<void>} Resolves once the pano and label have rendered.
   */
  async #panoSuccessCallback(targetPov, load) {
    // Show the pano, hide the fallback image and error messages. A still stays up until the pano has rendered.
    this.#panoCanvas.style.display = 'block';
    if (!this.#stillUp) this.#fallbackContainer.style.display = 'none';
    this.#panoNotAvailable.style.display = 'none';
    this.#buttonHolder.style.display = '';

    // There is a bug that can sometimes cause Google's panos to go black when you load a new one. We can deal with
    // it by triggering a resize event after a short delay. This seems to only be an issue with the label popup, not
    // with Explore/Gallery/Validate. Probably because of how we show/hide the popup.
    return await new Promise((resolve) => {
      setTimeout(() => {
        // A newer label may own the viewer by now — this.label is already its data, so rendering here would put its
        // marker on whatever pano the shared viewer is showing.
        if (load !== undefined && load !== this.#loadToken) {
          resolve();
          return;
        }
        // The host may have closed over this load: a viewer measured at 0x0 derives a tile zoom of NaN and wedges
        // retrying a request the provider rejects, so let the next open run these against a laid-out container.
        const { width, height } = this.svHolder.getBoundingClientRect();
        if (width > 0 && height > 0) {
          this.panoViewer.resize();
          this.panoViewer.setPov(targetPov);
        }
        this.renderLabel(this.label);
        resolve();
      }, 250);
    });
  }

  /**
   * Re-signs a failed signed crop and tries it once more, since its signature likely expired (#5861); otherwise, or
   * on a second failure, shows the "imagery not available" panel.
   */
  #onFallbackImageError() {
    const load = this.#loadToken;
    const failed = this.#fallbackImage.getAttribute('src');
    // An error for a crop this load no longer shows (a newer label's, or one already given up) is stale.
    if (!failed || failed !== this.#cropUrl) return;
    // The crop loads ahead of the live pano (#6161), so it can fail after a viewer has replaced it. That viewer's
    // imagery, credit and logo are on screen by then, and a lost crop changes none of them.
    const cropOnScreen = () => this.#stillUp || this.activeViewerName === 'StaticCrop';
    if (!cropOnScreen()) {
      this.#cropUrl = null;
      return;
    }
    const label = this.label;
    retrySignedImage(this.#fallbackImage, {
      fetchMetadata: () => fetchCropImageMetadata(label.label_type, label.labelId),
      isCurrent: () => load === this.#loadToken,
      onFresh: (url) => {
        this.#cropUrl = url;
      },
      onGiveUp: () => {
        this.#cropUrl = null;
        if (!cropOnScreen()) return;
        this.#attribution?.hide();
        this.#logo.showPrimaryLogo();
        // A still only covered a wait. Until someone acts the button covers it; after that the loading overlay does.
        if (this.#stillUp) {
          this.#fallbackContainer.style.display = 'none';
          if (personHasActed()) this.#coverWithLoading();
          else this.#showWaitingPanel();
          return;
        }
        this.#panoFailureCallback();
        this.onFallbackLost?.();
      },
    });
  }

  /**
   * Shows an error message (or the crop fallback) if the pano fails to load.
   * @returns {Promise<boolean>} Whether the crop fallback was shown (false only when no imagery is available at all).
   */
  #panoFailureCallback() {
    this.#panoCanvas.style.display = 'none';
    if (this.#cropUrl) {
      // Show the screenshot as a fallback instead of the error message.
      this.#showCrop();
    } else {
      // Clear any inline height the failed viewer left on svHolder so its CSS (aspect-ratio) height returns; the
      // absolute-positioned .pano-not-avail panel fills that box.
      this.svHolder.style.height = '';
      this.#fallbackContainer.style.display = 'none';
      // Same reason as LabelDetail's "Explore here": /explore bounces mobile visitors, so the CTA goes away
      // rather than promising a destination this device can't reach.
      const exploreStreet = this.#panoNotAvailable.querySelector('#explore-street');
      exploreStreet.hidden = util.isMobile();
      exploreStreet.setAttribute('href', `/explore?streetEdgeId=${this.label.streetEdgeId}`);
      this.#panoNotAvailable.style.display = 'flex';
      this.#buttonHolder.style.display = 'none';
    }
    return Promise.resolve(Boolean(this.#cropUrl));
  }

  /** Shows the label's saved crop with its marker, and the provider's logo since no live viewer brands it. */
  #showCrop() {
    this.#fallbackImage.src = this.#cropUrl;
    this.#fallbackContainer.style.display = 'block';
    this.#logo.showSourceLogo();
    this.#fallbackMarker.style.setProperty('--label-icon', `url(${this.#iconFor(this.label.label_type)})`);
    this.#fallbackMarker.style.setProperty('--label-color', util.misc.getLabelColors(this.label.label_type));
    this.#fallbackMarker.style.display = 'block';
    this.#updateFallbackMarkerPosition();
    this.#panoNotAvailable.style.display = 'none';
    this.#buttonHolder.style.display = '';
  }

  /**
   * @param {Record<string, any>} label - Plain-object label shape (see renderLabel).
   */
  setLabel(label) {
    this.label = label;
  }

  /**
   * Redraws the markers, on the pano and the crop fallback alike, as the label's new type (#3671).
   * @param {string} labelType
   */
  setLabelType(labelType) {
    this.label.label_type = labelType;
    const icon = this.#iconFor(labelType);
    const color = util.misc.getLabelColors(labelType);
    for (const { marker } of this.#labelMarkers) {
      marker.setIcon(icon);
      marker.marker_.style.setProperty('--label-color', color);
    }
    this.#fallbackMarker.style.setProperty('--label-icon', `url(${icon})`);
    this.#fallbackMarker.style.setProperty('--label-color', color);
  }

  /**
   * Adds or removes the AI badge on the pano markers, as a type change or its undo can flip it (#5925).
   * @param {boolean} aiGenerated - Whether the label shows the AI badge.
   */
  setAiGenerated(aiGenerated) {
    this.label.aiGenerated = aiGenerated;
    for (const { marker } of this.#labelMarkers) {
      marker.marker_.querySelector('.admin-ai-icon-marker')?.remove();
      if (aiGenerated) marker.marker_.appendChild(aiLabelIndicator(['admin-ai-icon-marker']));
    }
  }

  /**
   * Resets the fallback image's zoom/pan back to the identity transform.
   */
  #resetFallbackTransform() {
    this.#fallbackPanzoom.zoomAbs(0, 0, 1);
    this.#fallbackPanzoom.moveTo(0, 0);
  }

  /**
   * Repositions the fallback marker to track the current panzoom transform of the fallback image.
   */
  #updateFallbackMarkerPosition() {
    // Panzoom reports every transform, including the reset each load starts with; the marker only matters on a crop.
    if (this.#fallbackMarker.style.display === 'none') return;

    const W = this.#fallbackContainer.clientWidth;
    const H = this.#fallbackContainer.clientHeight;
    if (W === 0 || H === 0) return;

    const t = this.#fallbackPanzoom.getTransform();
    // The canvas fraction is only right for an Explore snapshot; a recorded crop says where its label is (#2660). The
    // crop is cover-fitted into the container, so a crop of another aspect has its overflow trimmed (#5085).
    const { x, y } = util.misc.labelMarkerFraction(
      'crop', this.label.cropMarker, this.label.canvasX, this.label.canvasY,
      { canvasWidth: this.label.originalCanvasWidth, canvasHeight: this.label.originalCanvasHeight, boxAspect: W / H },
    );
    this.#fallbackMarker.style.left = `${t.x + x * W * t.scale}px`;
    this.#fallbackMarker.style.top = `${t.y + y * H * t.scale}px`;
  }

  /**
   * Renders a PanoMarker (label) onto a Streetview Panorama.
   * @param {Record<string, any>} label - Plain-object label shape produced by LabelPopup.
   *   Expected fields: labelId, label_type, canvasX, canvasY, originalCanvasWidth, originalCanvasHeight, panoSource,
   *   pov, streetEdgeId, aiGenerated, and cropMarker ({x, y} fractions of the crop image, or null).
   */
  renderLabel(label) {
    const pos = this.#labelPov(label);
    // Mount the marker inside whichever canvas is currently visible so it sits over the right viewer.
    const activeCanvas = this.panoViewer === this.#pannellumViewer ? this.#pannellumCanvas : this.#panoCanvas;
    const panoMarker = new PanoMarker({
      markerContainer: activeCanvas,
      panoViewer: this.panoViewer,
      position: { heading: pos.heading, pitch: pos.pitch },
      icon: this.#iconFor(label.label_type),
      size: { width: 28, height: 28 },
    });
    // Halo pulse draws the eye to the (small, often low-contrast) marker when the card opens. A marker is built
    // fresh per render, so the class plays once on a new element and needs no restart.
    panoMarker.marker_.classList.add('label-detail__marker', 'label-marker-pulse');
    // The colour the ring takes once the label is hidden.
    panoMarker.marker_.style.setProperty('--label-color', util.misc.getLabelColors(label.label_type));
    panoMarker.marker_.classList.toggle(LabelVisibilityToggle.HIDDEN_CLASS, this.#labelsHidden);
    this.#labelMarkers.push({
      panoId: this.panoViewer.getPanoId(),
      marker: panoMarker,
    });
    if (label.aiGenerated) panoMarker.marker_.appendChild(aiLabelIndicator(['admin-ai-icon-marker']));
  }

  /**
   * Hides or shows the label markers on both views — the pano's and the crop fallback's. The state is remembered
   * because a marker is rebuilt per label, and hiding is meant to carry to the next one paged to (#2477).
   *
   * @param {boolean} hidden - Whether the markers should step aside.
   */
  setLabelsHidden(hidden) {
    this.#labelsHidden = hidden;
    const markers = this.#labelMarkers.map((entry) => entry.marker.marker_).concat(this.#fallbackMarker);
    for (const marker of markers) marker.classList.toggle(LabelVisibilityToggle.HIDDEN_CLASS, hidden);
  }

  /**
   * Calculates heading & position for placing this Label onto the pano from the same POV when the label was placed.
   * @returns {{heading: number, pitch: number}}
   */
  getOriginalPosition() {
    return this.#labelPov(this.label);
  }

  /**
   * The label's own direction: its stored click projected through the frame it was made in, with the fov that
   * frame's aspect rendered at (#5085) on the imagery it was placed with, which is the label's own pano source
   * rather than whatever this popup is showing: a GSV label shown on the self-hosted backup was still clicked
   * through GSV's clamp.
   * @param {Record<string, any>} label - Plain-object label shape produced by LabelPopup (see renderLabel).
   * @returns {{heading: number, pitch: number, zoom: number}}
   */
  #labelPov(label) {
    const hFov = util.pano.renderedHFov(
      label.pov.zoom, label.originalCanvasWidth / label.originalCanvasHeight,
      label.panoSource ?? this.panoViewer?.getViewerType(),
    );
    return util.pano.canvasCoordToCenteredPov(
      label.pov, label.canvasX, label.canvasY, label.originalCanvasWidth, label.originalCanvasHeight, hFov,
    );
  }

  /**
   * Returns the pov of the viewer.
   * @returns {?{heading: number, pitch: number, zoom: number}} Null while there is nothing to read a POV from: no
   *     viewer built yet (no label shown, or only crop/no-imagery labels so far), or a viewer with no pano loaded.
   */
  getPov() {
    const pov = this.panoViewer?.getPov();
    if (!pov) return null;

    // Adjust heading to be between 0 and 360.
    while (pov.heading < 0) pov.heading += 360;
    while (pov.heading > 360) pov.heading -= 360;

    return pov;
  }

  /**
   * Steps the imagery one zoom level in, for Gallery's Z shortcut (#5142).
   * @returns {boolean} Whether the view changed: false at the top step, or when no pano is on screen.
   */
  zoomIn() {
    return this.#stepZoom(1);
  }

  /**
   * Steps the imagery one zoom level out, for Gallery's Shift+Z shortcut (#5142).
   * @returns {boolean} Whether the view changed: false at the bottom step, or when no pano is on screen.
   */
  zoomOut() {
    return this.#stepZoom(-1);
  }

  /**
   * Moves the active viewer to the next whole zoom step in the direction pressed, within Explore/Validate's
   * {1, 2, 3} buttons.
   *
   * The scroll wheel can leave a viewer between steps or outside them (GSV past 3, Mapillary below 1), so the
   * target is the nearest step strictly beyond the current zoom in that direction rather than the current zoom
   * rounded and then stepped: rounding would leave Z dead at 2.6 and make Shift+Z skip 3 from 3.4, and clamping
   * would make Z zoom *out* of a view wheeled in past 3.
   *
   * @param {number} delta - +1 to zoom in, -1 to zoom out.
   * @returns {boolean} Whether the view changed.
   *
   * @example
   * // From 2.6, Z goes to 3; from 3.4 or 4, Shift+Z goes to 3; from 0.4, Z goes to 1; at 3, Z does nothing.
   */
  #stepZoom(delta) {
    // Only a live or self-hosted pano has a zoom to step. While the crop or no-imagery panel shows, panoViewer still
    // points at the hidden primary viewer (#teardownPannellum), and before the first label it is unbuilt (#5128).
    if (this.activeViewerName !== 'Default' && this.activeViewerName !== 'Pannellum') return false;
    const pov = this.getPov();
    if (!pov) return false;

    // Pannellum reports zoom through a fov round trip, so a view set to 2 can read back as 1.9999999.
    const EPSILON = 0.01;
    const min = PopupPanoManager.#MIN_ZOOM;
    const max = PopupPanoManager.#MAX_ZOOM;
    let zoom;
    if (delta > 0) {
      if (pov.zoom >= max - EPSILON) return false;
      zoom = Math.min(max, Math.max(min, Math.floor(pov.zoom + EPSILON) + 1));
    } else {
      if (pov.zoom <= min + EPSILON) return false;
      zoom = Math.max(min, Math.min(max, Math.ceil(pov.zoom - EPSILON) - 1));
    }
    this.panoViewer.setPov({ ...pov, zoom });
    return true;
  }
}
