/**
 * A Card module.
 */

import i18next from 'i18next';
import { aiLabelIndicator } from '../../common/aiLabelIndicator.js';
import { createPanoAttribution } from '../../common/pano-viewer/PanoAttribution.js';
import { createPanoViewerLogo } from '../../common/pano-viewer/PanoViewerLogo.js';
import { util } from '../../common/utilities.js';
import { validationReasons } from '../../common/validationReasons.js';
import { buildBackupImageData, fetchCropImageMetadata, retrySignedImage } from '../../common/utilitiesSidewalk.js';
import { LabelMiniCard } from '../../common/LabelMiniCard.js';
import { SeverityDisplay } from '../displays/SeverityDisplay.js';
import { TagDisplay } from '../displays/TagDisplay.js';
import { ValidationInfoDisplay } from '../displays/ValidationInfoDisplay.js';
import { ValidationMenu } from '../validation/ValidationMenu.js';
/** @typedef {import('../data/Tracker.js').Tracker} Tracker */
/** @typedef {import('../filter/GalleryFilter.js').GalleryFilter} GalleryFilter */

/**
 * One entry of POST /label/labels: a label and the imagery the card has to show it with.
 * @typedef {object} CardRecord
 * @property {*} label - Properties of the label.
 * @property {?string} cropUrl - Locally-saved crop image url, or null if no crop exists.
 * @property {?string} gsvImageUrl - Google Street View static image url, or null if non-GSV imagery.
 * @property {?{x: number, y: number}} [cropMarker] - Where the label is in the crop, as fractions of its width and
 *     height; null when no crop exists or nothing has recorded it yet.
 */

export class Card {
  // Width:height of the card's photo box (.static-gallery-image fills a 3:2 container); crops are cover-fitted into it.
  static CARD_IMAGE_ASPECT = 3 / 2;

  #params;
  #cropUrl;
  /** Counts load attempts, so a re-sign answering after a newer call has taken over the image is dropped. */
  #loadAttempt = 0;
  #cropMarker;
  #gsvImageUrl;
  #tracker;
  #cardFilter;
  /** @type {?string} */ #voteSource;
  #rapid;
  /** @type {?((card: Card) => void)} */ #onUserValidationChange;
  /** @type {?((card: Card) => void)} */ #onVoteReleased;
  /** @type {?(() => boolean)} */ #isViewOpen;
  /** @type {?((card: Card) => void)} */ #onVoteLock;
  /** @type {?Promise<boolean>} Rapid validation's load in flight, if any. */
  #imageLoad = null;
  #regionNames;

  #markerWrapper;
  #sourceLogo;
  #attribution;

  // UI card element.
  #card = null;
  #imageId = null;

  // Properties of the label in the card.
  #properties = {
    label_id: undefined,
    label_type: undefined,
    pano_id: undefined,
    pano_source: undefined,
    pano_data: undefined,
    lat: undefined,
    lng: undefined,
    camera_lat: undefined,
    camera_lng: undefined,
    expired: undefined,
    image_capture_date: undefined,
    label_timestamp: undefined,
    heading: undefined,
    pitch: undefined,
    zoom: undefined,
    original_canvas_x: undefined,
    original_canvas_y: undefined,
    original_canvas_width: undefined,
    original_canvas_height: undefined,
    severity: undefined,
    description: undefined,
    street_edge_id: undefined,
    region_id: undefined,
    correct: undefined,
    val_counts: undefined,
    correctness: undefined,
    user_validation: undefined,
    ai_validation: undefined,
    tags: [],
    ai_generated: false,
    comments: [],
    from_current_user: false,
    can_edit: false,
    deleted: false,
    can_restore: false,
  };

  // Status to determine if static imagery has been loaded.
  #status;

  // The static pano image.
  #panoImage;

  // What the frame shows when no image loads, or null while the image is up.
  #placeholder = null;

  /**
   * @param {CardRecord} record - The label and its imagery, as the server sent them.
   * @param {Record<string, string>} regionNames - Region names for the location line, keyed by region id.
   * @param {Tracker} tracker - Logs the card's interactions.
   * @param {GalleryFilter} cardFilter - The sidebar, asked which tags are applied so those are shown first.
   * @param {object} [options]
   * @param {?string} [options.voteSource] - The source its votes are recorded under on a page other than Gallery,
   *     since analyses key on it; Gallery's own two sources otherwise.
   * @param {boolean} [options.rapid=false] - Whether the page is in rapid validation (#6242).
   * @param {(card: Card) => void} [options.onUserValidationChange] - Told of each change to the viewer's vote, once
   *     the card shows it.
   * @param {() => boolean} [options.isViewOpen] - Whether the expanded view is open over the grid.
   * @param {(card: Card) => void} [options.onVoteReleased] - Told once a vote held for its reason no longer is.
   * @param {(card: Card) => void} [options.onVoteLock] - Told as the vote is locked and unlocked in rapid validation.
   */
  constructor({ label, cropUrl, gsvImageUrl, cropMarker = null }, regionNames, tracker, cardFilter, options = {}) {
    this.#voteSource = options.voteSource ?? null;
    this.#rapid = options.rapid === true;
    this.#onUserValidationChange = options.onUserValidationChange ?? null;
    this.#onVoteReleased = options.onVoteReleased ?? null;
    this.#isViewOpen = options.isViewOpen ?? null;
    this.#onVoteLock = options.onVoteLock ?? null;
    this.#params = label;
    this.#cropUrl = cropUrl;
    this.#cropMarker = cropMarker;
    this.#gsvImageUrl = gsvImageUrl;
    this.#regionNames = regionNames;
    this.#tracker = tracker;
    this.#cardFilter = cardFilter;

    this.#status = {
      imageFetched: false,
      imageSource: cropUrl ? 'crop' : 'api',
    };

    // The label icon to be placed on the static pano image.
    this.labelIcon = new Image();
    this.#panoImage = new Image();

    this.#init(label);
  }

  /**
   * Initialize Card.
   *
   * @param {*} param - Label properties.
   */
  #init(param) {
    const properties = this.#properties;
    const labelIcon = this.labelIcon;
    const panoImage = this.#panoImage;

    for (const attrName in param) {
      if (Object.hasOwn(param, attrName) && Object.hasOwn(properties, attrName)) properties[attrName] = param[attrName];
    }
    properties.pov = { heading: param.heading, pitch: param.pitch, zoom: param.zoom };
    properties.original_canvas_x = param.canvas_x;
    properties.original_canvas_y = param.canvas_y;
    // The frame the click was made in (#5085); the boxed 720x480 covers payloads that predate the columns.
    properties.original_canvas_width = param.canvas_width ?? util.EXPLORE_CANVAS_WIDTH;
    properties.original_canvas_height = param.canvas_height ?? util.EXPLORE_CANVAS_HEIGHT;
    properties.val_counts = {
      Agree: param.agree_count,
      Disagree: param.disagree_count,
      Unsure: param.unsure_count,
    };
    if (properties.correct) properties.correctness = 'correct';
    else if (properties.correct === false) properties.correctness = 'incorrect';
    else if (param.agree_count + param.disagree_count + param.unsure_count > 0) properties.correctness = 'unsure';
    else properties.correctness = 'unvalidated';

    const labelTypeName = util.misc.labelTypeName(this.getLabelType());

    labelIcon.src = util.misc.getIconImagePaths(this.getLabelType()).iconImagePath;
    labelIcon.classList.add('label-icon', 'label-icon-gallery');
    // Decorative: it only marks where in the image the label sits, and its type is already the header's text.
    labelIcon.alt = '';

    this.#imageId = `label_id_${properties.label_id}`;
    panoImage.id = this.#imageId;
    panoImage.className = 'static-gallery-image';
    panoImage.alt = i18next.t('gallery:card-image-alt', { labelType: labelTypeName });

    // Create the container card.
    this.#card = document.createElement('div');
    this.#card.id = `gallery_card_${properties.label_id}`;
    this.#card.className = 'gallery-card';
    const imageHolder = document.createElement('div');
    imageHolder.className = 'image-holder';
    this.#card.appendChild(imageHolder);

    // Create the div for the severity and tags information.
    const cardInfo = document.createElement('div');
    cardInfo.className = 'card-info';

    // Create the div to store the label type, and the region the label sits in when we know its name.
    const cardHeader = document.createElement('div');
    cardHeader.className = 'card-header';
    cardHeader.innerHTML = `<div class="card-header__type">${labelTypeName}</div>`;
    const regionName = this.#regionNames[properties.region_id];
    if (regionName) {
      // The name is a way out to this label on the LabelMap — the same ?labelId= deep link the expanded view's
      // "View on Label Map" uses. Same tab: Gallery keeps its filters in the URL, so Back returns to this grid intact.
      const location = document.createElement('a');
      location.className = 'card-location';
      location.href = `/labelMap?labelId=${properties.label_id}`;
      location.setAttribute('data-ps-tooltip', i18next.t('labelmap:open-label-on-labelmap'));
      // The visible text is the region, so the accessible name leads with it (WCAG 2.5.3) and the promise
      // the sighted user gets on hover follows.
      location.setAttribute('aria-label', `${regionName}: ${i18next.t('labelmap:open-label-on-labelmap')}`);
      location.addEventListener('click', () => {
        this.#tracker.push('CardLocationClick', null, {
          Label_Id: properties.label_id,
          Region_Id: properties.region_id,
        });
      });
      const pin = document.createElement('img');
      pin.className = 'card-location__pin';
      pin.src = util.assetPath('images/icons/map-pin-feather.svg');
      pin.alt = '';
      const name = document.createElement('span');
      name.className = 'card-location__name';
      name.textContent = regionName; // Set as text, not markup: region names are city data, not ours.
      location.append(pin, name);
      cardHeader.appendChild(location);
    }
    cardInfo.appendChild(cardHeader);

    // Create the div that will hold the severity and tags.
    const cardData = document.createElement('div');
    cardData.className = 'card-data';
    cardInfo.appendChild(cardData);

    // Create the div to store the severity of the label (if the label type supports severity/quality ratings).
    if (util.misc.labelTypeHasSeverity(this.getLabelType())) {
      const cardSeverity = document.createElement('div');
      cardSeverity.className = 'card-severity';
      new SeverityDisplay(cardSeverity, properties.severity, this.getLabelType());
      cardData.appendChild(cardSeverity);
    }

    // Create the div to store the validation info of the label.
    const cardValidationInfo = document.createElement('div');
    cardValidationInfo.className = 'card-validation-info';
    this.validationInfoDisplay = new ValidationInfoDisplay(
      cardValidationInfo, properties.val_counts.Agree, properties.val_counts.Disagree, properties.ai_validation,
      properties.user_validation,
    );
    cardData.appendChild(cardValidationInfo);

    // Create the div to store the tags related to a card. Tags won't be populated until card is added to the DOM.
    const cardTags = document.createElement('div');
    cardTags.className = 'card-tags';
    cardTags.innerHTML = `<div class="label-tags-header"></div>`;
    cardTags.id = properties.label_id;
    cardData.appendChild(cardTags);

    // Append the overlays for label information on top of the image.
    const markerWrapper = document.createElement('div');
    markerWrapper.className = 'gallery-marker-wrapper';
    this.#markerWrapper = markerWrapper;
    this.#positionMarker();
    markerWrapper.appendChild(labelIcon);
    if (properties.ai_generated) {
      markerWrapper.appendChild(aiLabelIndicator(['ai-icon', 'ai-icon-marker', 'ai-icon-marker-card']));
    }
    imageHolder.appendChild(markerWrapper);
    imageHolder.appendChild(panoImage);

    this.#sourceLogo = createPanoViewerLogo(imageHolder, properties.pano_source);
    this.#attribution = createPanoAttribution(imageHolder, { compact: true });
    this.#creditImage(this.#status.imageSource);

    this.#card.appendChild(cardInfo);
    this.validationMenu = new ValidationMenu(this, imageHolder, this.#tracker);
  }

  /** @returns {?string} The source to record this card's votes under, when its page has its own. */
  getVoteSource() {
    return this.#voteSource;
  }

  /** @returns {boolean} Whether the page is in rapid validation, where a vote swaps the card for the next (#6242). */
  isRapid() {
    return this.#rapid;
  }

  /** @returns {boolean} Whether the expanded view is open over the grid this card is in. */
  isBehindView() {
    return this.#isViewOpen?.() === true;
  }

  /** For ValidationMenu to say that a vote held for its reason no longer is (#6242). */
  releaseVote() {
    this.#onVoteReleased?.(this);
  }

  /** For ValidationMenu to say that its isLocked has changed (#6242). */
  noteVoteLock() {
    this.#onVoteLock?.(this);
  }

  getElement() {
    return this.#card;
  }

  /**
   * This function returns labelId property.
   *
   * @returns {number}
   */
  getLabelId() {
    return this.#properties.label_id;
  }

  /**
   * This function returns labelType property.
   *
   * @returns {string}
   */
  getLabelType() {
    return this.#properties.label_type;
  }

  /**
   * Return a deep copy of the properties object, so the caller can only modify properties from setProperty().
   * @returns {Record<string, any>}
   */
  getProperties() {
    return structuredClone(this.#properties);
  }

  /**
   * Get a property.
   *
   * @param {string} propName - Property name.
   * @returns {*} Property value.
   */
  getProperty(propName) {
    return this.#properties[propName];
  }

  /**
   * Get status of card.
   */
  getStatus() {
    return this.#status;
  }

  getCropUrl() {
    return this.#cropUrl;
  }

  /** @returns {?{x: number, y: number}} The crop marker as fractions; null when nothing recorded it. */
  getCropMarker() {
    return this.#cropMarker;
  }

  /**
   * @returns {{x: number, y: number}} Fractions of the card's 3:2 photo box, into which the image is cover-fitted.
   */
  #markerFraction() {
    return util.misc.labelMarkerFraction(this.#status.imageSource, this.#cropMarker,
      this.#properties.original_canvas_x, this.#properties.original_canvas_y, {
        canvasWidth: this.#properties.original_canvas_width,
        canvasHeight: this.#properties.original_canvas_height,
        boxAspect: Card.CARD_IMAGE_ASPECT,
      });
  }

  /** Custom properties rather than offsets, so the marker's centring on the point stays in CSS beside its size. */
  #positionMarker() {
    const { x, y } = this.#markerFraction();
    this.#markerWrapper.style.setProperty('--gallery-marker-x', String(x));
    this.#markerWrapper.style.setProperty('--gallery-marker-y', String(y));
  }

  getBackupImageData() {
    return buildBackupImageData(this.#params);
  }

  /**
   * Loads the image, preferring the crop. A crop that fails is re-signed and tried once more, since its signed URL may
   * have expired while the page sat open (#5861); after that it falls back to GSV.
   *
   * In rapid validation a call made while a load is in flight joins it (#6242): a card is preloaded before its turn,
   * and starting over would take the image's handlers from the first caller, whose promise would then never settle.
   * @returns {Promise<boolean>} Resolves with true once the image has loaded, or false if all sources failed.
   */
  loadImage() {
    if (!this.#rapid) return this.#startImageLoad();
    this.#imageLoad ??= this.#startImageLoad().finally(() => {
      this.#imageLoad = null;
    });
    return this.#imageLoad;
  }

  /** @returns {Promise<boolean>} As loadImage. */
  #startImageLoad() {
    return new Promise((resolve) => {
      if (!this.#status.imageFetched) {
        const img = this.#panoImage;
        const primaryUrl = this.#cropUrl || this.#gsvImageUrl;
        const fallbackUrl = this.#cropUrl ? this.#gsvImageUrl : null;
        // Non-GSV imagery with no crop cut yet has no source at all; assigning the null would request "/null".
        if (!primaryUrl) {
          // The nightly job cuts crops from our saved copy of the pano, so without one no crop is coming.
          this.#hideMissingImage(this.#params.backup_image_url ? 'coming' : 'unavailable');
          resolve(false);
          return;
        }
        // The container asks again on every page and filter render, so a card whose last attempt fell back to the
        // still, or failed outright, starts over from the crop rather than keeping that attempt's marker and credit.
        this.#useSource(this.#cropUrl ? 'crop' : 'api');
        const attempt = ++this.#loadAttempt;
        delete img.dataset.resigned; // Each attempt gets its own retry.
        img.onload = () => {
          this.#status.imageFetched = true;
          this.#showImage();
          resolve(true);
        };
        const fallBack = () => {
          if (fallbackUrl) {
            // The crop failed; try the still, and place the marker and the credit for it.
            this.#useSource('api');
            img.onerror = () => { // Prevent infinite loop.
              this.#hideMissingImage();
              resolve(false);
            };
            img.src = fallbackUrl;
          } else {
            this.#hideMissingImage();
            resolve(false);
          }
        };
        // A report card shows the crop's thumbnail (reportCards.js), so it re-signs to one.
        const thumbnail = /\/thumbnail(\?|$)/.test(this.#cropUrl ?? '');
        img.onerror = () => {
          if (this.#status.imageSource !== 'crop') {
            fallBack();
            return;
          }
          retrySignedImage(img, {
            fetchMetadata: () => fetchCropImageMetadata(this.getLabelType(), this.getLabelId())
              .then((meta) => meta && { image_url: thumbnail ? meta.thumbnail_url : meta.image_url }),
            isCurrent: () => attempt === this.#loadAttempt,
            onFresh: (url) => {
              this.#cropUrl = url;
            },
            onGiveUp: fallBack,
          });
        };
        img.src = primaryUrl;
      } else {
        resolve(true);
      }
    });
  }

  /**
   * Records which source is being shown and places the marker and the credit for it: the crop's recorded position
   * describes the crop only, and only the crop owes a credit.
   * @param {string} source - 'crop' or 'api'.
   */
  #useSource(source) {
    this.#status.imageSource = source;
    this.#positionMarker();
    this.#creditImage(source);
  }

  /**
   * Shows the imagery credit over a crop, our cut of someone else's panorama, and takes it down for anything else
   * (#4865, #5202): the still brands itself (see PanoViewerLogo). Only licensed imagery carries a licence, so
   * createPanoAttribution hides itself for a source with none, leaving the logo alone.
   * @param {?string} source - What the card is showing: 'crop', 'api', or null once every source has failed.
   */
  #creditImage(source) {
    if (source === 'crop') {
      this.#sourceLogo.showSourceLogo();
      this.#attribution.show(this.#properties.pano_data?.attribution);
    } else {
      this.#sourceLogo.hide();
      this.#attribution.hide();
    }
  }

  /**
   * Hides the image and its marker once no source has loaded (#5327): with `return_error_code` on the still, an
   * expired pano answers 404 rather than a grey "no imagery" card. Type, severity, tags and votes are still worth
   * showing; a broken-image icon and a marker pointing into an empty frame are not. The mini cards' placeholder fills
   * the frame so it reads as "no picture here", not as a broken card (#5757).
   * @param {('unavailable'|'coming')} [reason='unavailable'] - 'coming' when the crop just hasn't been cut yet.
   */
  #hideMissingImage(reason = 'unavailable') {
    this.#placeholder?.remove();
    this.#placeholder = LabelMiniCard.placeholder(this.#properties.label_type, reason);
    this.#placeholder.classList.add('gallery-image-placeholder');
    // Right after the image, so the logo, credit and hover menu that follow it still draw on top.
    this.#panoImage.after(this.#placeholder);
    this.#panoImage.classList.add('static-gallery-image--missing');
    // Its alt would describe a picture that isn't there.
    this.#panoImage.setAttribute('aria-hidden', 'true');
    this.#markerWrapper.classList.add('gallery-marker-wrapper--missing');
    this.#creditImage(null);
  }

  /** Undoes #hideMissingImage once a source has loaded, so a retry after a transient failure shows the image. */
  #showImage() {
    this.#placeholder?.remove();
    this.#placeholder = null;
    this.#panoImage.classList.remove('static-gallery-image--missing');
    this.#panoImage.removeAttribute('aria-hidden');
    this.#markerWrapper.classList.remove('gallery-marker-wrapper--missing');
  }

  /**
   * Renders the card.
   * TODO: should there be a safety check here to make sure pano is loaded?
   *
   * @param {HTMLElement} cardContainer - UI element to render card in.
   */
  render(cardContainer) {
    cardContainer.append(this.#card);
    this.afterAttach();
  }

  /** Finishes a card just put on the page: its tags are fitted by measuring, so they need it attached. */
  afterAttach() {
    // Left over from the expanded view having been open the last time this card was on the page.
    this.#card.classList.remove('expanded-view-background-card');
    this.#renderTags();
  }

  /**
   * Renders the tags on the card when the card is loaded onto on the DOM.
   */
  #renderTags() {
    new TagDisplay(
      this.#card.querySelector('.card-tags'), this.#properties.tags, this.#cardFilter.getAppliedTagNames(),
    );
  }

  /** Re-runs the pixel-measured tag fit against the card's current width (see CardContainer's ResizeObserver). */
  refitTags() {
    // Detaching the page's cards changes the holder's width, so the observer can fire on cards already out of the
    // DOM, where every tag measures zero and the fit collapses to a bare "+n". They re-fit on re-render anyway.
    if (!this.#card.isConnected) return;
    this.#renderTags();
  }

  /**
   * Sets a property.
   *
   * @param {string} key - Property name.
   * @param {*} value - Property value.
   * @returns {Card}
   */
  setProperty(key, value) {
    this.#properties[key] = value;
    return this;
  }

  /**
   * Fades the card after a delete from the expanded view (#3591) rather than removing it, so paging and the grid hold
   * until the next load. Remembered in the properties the expanded view is rebuilt from.
   * @param {boolean} deleted
   * @param {boolean} canRestore - Whether the viewer may undo it, as the server said.
   */
  setDeleted(deleted, canRestore) {
    this.#properties.deleted = deleted;
    this.#properties.can_restore = canRestore;
    this.#card.classList.toggle('gallery-card--deleted', deleted);
  }

  /** @param {Array<Record<string, any>|string>} comments - What the expanded view opens with. */
  updateComments(comments) {
    this.#properties.comments = comments;
  }

  /**
   * Applies a type change made in the expanded view (#3671). The card stays even if the new type no longer matches
   * Gallery's filter; the next load sorts that out.
   * @param {string} labelType
   */
  updateLabelType(labelType) {
    if (labelType === this.getLabelType()) return;
    this.#properties.label_type = labelType;
    const labelTypeName = util.misc.labelTypeName(labelType);
    const iconPath = util.misc.getIconImagePaths(labelType).iconImagePath;
    this.labelIcon.src = iconPath;
    const placeholderIcon = this.#placeholder?.querySelector('img');
    if (placeholderIcon) placeholderIcon.src = iconPath;
    this.#card.querySelector('.card-header__type').textContent = labelTypeName;
    this.#panoImage.alt = i18next.t('gallery:card-image-alt', { labelType: labelTypeName });
    // The severity block exists only for rated types; updateSeverityAndTags fills it if present.
    let cardSeverity = this.#card.querySelector('.card-severity');
    if (util.misc.labelTypeHasSeverity(labelType) && !cardSeverity) {
      cardSeverity = document.createElement('div');
      cardSeverity.className = 'card-severity';
      this.#card.querySelector('.card-data').prepend(cardSeverity);
    } else if (!util.misc.labelTypeHasSeverity(labelType) && cardSeverity) {
      cardSeverity.remove();
    }
  }

  /**
   * Applies an edit made in the expanded view (#2575) to the small card, redrawing its severity and tag displays.
   * @param {?number} severity
   * @param {string[]} tags
   */
  updateSeverityAndTags(severity, tags) {
    this.#properties.severity = severity;
    this.#properties.tags = tags;
    const cardSeverity = this.#card.querySelector('.card-severity');
    if (cardSeverity) {
      cardSeverity.replaceChildren();
      new SeverityDisplay(cardSeverity, severity, this.getLabelType());
    }
    // TagDisplay leaves an empty list untouched; clear the old tags here.
    this.#card.querySelector('.card-tags').innerHTML = `<div class="label-tags-header"></div>`;
    this.#renderTags();
  }

  /**
   * Adds or removes the AI badge, as a type change or its undo in the expanded view can flip it (#5925).
   * @param {boolean} aiGenerated - Whether the label shows the AI badge.
   */
  setAiGenerated(aiGenerated) {
    this.#properties.ai_generated = aiGenerated;
    this.#markerWrapper.querySelector('.ai-icon-marker-card')?.remove();
    if (aiGenerated) {
      this.#markerWrapper.appendChild(aiLabelIndicator(['ai-icon', 'ai-icon-marker', 'ai-icon-marker-card']));
    }
  }

  /**
   * Replaces the votes outright, since a type change counts only the new type's (#5853).
   * @param {{num_agree: number, num_disagree: number, num_unsure: number, user_validation: ?string,
   *     ai_validation: ?string}} votes - The label's votes as `/label/id/:id` serves them.
   */
  setVotes(votes) {
    const properties = this.#properties;
    properties.val_counts = { Agree: votes.num_agree, Disagree: votes.num_disagree, Unsure: votes.num_unsure };
    properties.user_validation = votes.user_validation ?? null;
    properties.ai_validation = votes.ai_validation ?? null;
    this.validationInfoDisplay.setAiValidation(properties.ai_validation);
    this.validationInfoDisplay.updateValCounts(votes.num_agree, votes.num_disagree, properties.user_validation);
    this.validationMenu.showValidationOnCard(properties.user_validation);
  }

  /**
   * Updates metadata and visuals on the small card based on a new validation from the user.
   * @param {?('Agree'|'Disagree'|'Unsure')} newUserValidation - The user's new vote, or null when they cleared it
   *     (#4653). Either end can be null, so both count adjustments are guarded.
   * @param {object} [opts]
   * @param {boolean} [opts.dropOwnComment=true] - Whether the change reaches the user's comment, as a vote cleared
   *     or changed from a card does (#5475). An admin's delete files its Disagree without touching the comment, so
   *     that path passes false.
   */
  updateUserValidation(newUserValidation, { dropOwnComment = true } = {}) {
    const properties = this.#properties;
    if (newUserValidation !== properties.user_validation) {
      // Update the metadata.
      if (properties.user_validation) {
        properties.val_counts[properties.user_validation] = Math.max(
          0, properties.val_counts[properties.user_validation] - 1,
        );
      }
      // Follows the server (#5475), or the pop-up and expanded view would show a comment it no longer holds. A first
      // vote counts too: a comment that predates clear-deletes-comment (#4653) can outlive its vote, and the server
      // treats that vote as a change. In place: the expanded view's card shares this very array.
      if (dropOwnComment && Array.isArray(properties.comments)) {
        for (let i = properties.comments.length - 1; i >= 0; i -= 1) {
          const c = properties.comments[i];
          if (!c || typeof c !== 'object' || !c.mine) continue;
          if (newUserValidation && validationReasons.survivesVoteChange(properties.label_type, c.reason,
            newUserValidation)) {
            c.validation = newUserValidation;
          } else {
            properties.comments.splice(i, 1);
          }
        }
      }
      if (newUserValidation) properties.val_counts[newUserValidation] += 1;
      properties.user_validation = newUserValidation;

      // Update the small card's validation displays.
      this.validationInfoDisplay.updateValCounts(
        properties.val_counts.Agree, properties.val_counts.Disagree, newUserValidation,
      );
      this.validationMenu.showValidationOnCard(newUserValidation);
      this.#onUserValidationChange?.(this);
    }
  }

  /**
   * Returns the current ImageID being displayed in the image.
   * @returns {string} The image ID of the card that is being displayed.
   */
  getImageId() {
    return this.#imageId;
  }

  /**
   * Returns the current image source: 'api' or 'crop'.
   */
  getImageSource() {
    return this.#status.imageSource;
  }
}
