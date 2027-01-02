/**
 * Gallery ExpandedView — inline wrapper around the shared LabelDetail controller.
 *
 * Hosts LabelDetail inside a `.label-detail.label-detail--inline` container. Manages open/close visibility, prev/next
 * paging, thumbnail highlighting, card transparency, and syncing validation results back onto the small cards.
 *
 * Construct instances via the `static async create()` factory, which initializes LabelDetail before resolving.
 */

import i18next from 'i18next';
import { LabelDetail } from '../../common/label-detail/LabelDetail.js';
import { PopupPanoManager } from '../../common/label-detail/PopupPanoManager.js';
import { closeReasonPopover } from '../../common/ReasonPopover.js';
/** @typedef {import('../cards/Card.js').Card} Card */
/** @typedef {import('../cards/CardContainer.js').CardContainer} CardContainer */
/** @typedef {import('../data/Tracker.js').Tracker} Tracker */

/**
 * What the imagery viewer is built with, as the page carries it.
 * @typedef {object} ViewerParams
 * @property {typeof import('../../common/pano-viewer/PanoViewer.js').PanoViewer} panoViewerType - The viewer class.
 * @property {string} viewerAccessToken - An access token that authorizes image requests for the pano viewer.
 * @property {?string} currUsername - The viewer's username when signed in to a real account, else null.
 */

export class ExpandedView {
  static #unselectedCardClassName = 'expanded-view-background-card';

  #root;
  #viewerParams;
  #cardContainer;
  #tracker;

  /**
   * @type {?{cards: Card[], at: number, onClose: (last: Card) => void}} The voted cards being looked back through in
   *     rapid validation (#6242), which the view then pages through instead of the grid's.
   */
  #reviewing = null;

  /**
   * @param {HTMLElement} root - The `.gallery-expanded-view` container element.
   * @param {ViewerParams} viewerParams - What the imagery viewer is built with.
   * @param {CardContainer} cardContainer - The cards this view pages through; it builds this view and hands itself in.
   * @param {Tracker} tracker - Logs the paging.
   */
  constructor(root, viewerParams, cardContainer, tracker) {
    this.#root = root;
    this.#viewerParams = viewerParams;
    this.#cardContainer = cardContainer;
    this.#tracker = tracker;
  }

  /**
   * Creates an ExpandedView and initializes its LabelDetail controller.
   * @param {HTMLElement} root - The `.gallery-expanded-view` container element.
   * @param {ViewerParams} viewerParams - What the imagery viewer is built with.
   * @param {CardContainer} cardContainer - The cards this view pages through.
   * @param {Tracker} tracker - Logs the paging.
   * @returns {Promise<ExpandedView>}
   */
  static async create(root, viewerParams, cardContainer, tracker) {
    const expandedView = new ExpandedView(root, viewerParams, cardContainer, tracker);
    await expandedView.#init();
    return expandedView;
  }

  /**
   * Initialization: instantiate LabelDetail inside the host root, then wire up close and paging buttons.
   */
  async #init() {
    const root = this.#root;
    this.open = false;
    this.cardIndex = -1;
    this.refCard = null;
    this.pendingCardIndex = undefined; // Set by nextLabel/previousLabel for cross-page navigation.

    // Initialize the shared LabelDetail controller inside our inline host.
    this.labelDetail = await LabelDetail.create(root, {
      admin: false,
      viewerType: this.#viewerParams.panoViewerType,
      viewerAccessToken: this.#viewerParams.viewerAccessToken,
      currUsername: this.#viewerParams.currUsername,
      onVote: this.#handleVote,
      onEdit: this.#handleEdit,
      onComments: this.#handleComments,
      onDelete: this.#handleDelete,
      panoOverlaySource: 'GalleryExpandedImage',
      voteColumnSource: 'GalleryExpandedThumbs',
      showLabelMapLink: true,
      showExploreHereLink: true,
      // This host hides its panel with CSS rather than closing a <dialog>, so the card can't tell on its own
      // whether it is on screen — and its keyboard shortcuts (#5194) must not vote on the last-shown label after
      // the panel has been closed.
      isOpen: () => this.open,
    });

    // Expose panoManager for Keyboard.js zoom shortcuts.
    this.panoManager = this.labelDetail.panoManager;

    // Wire paging buttons.
    this.leftArrow = root.querySelector('.label-detail__paging--prev');
    this.rightArrow = root.querySelector('.label-detail__paging--next');
    // A click whose `detail` is 0 didn't come from a pointer: it's the card's arrow-key or S shortcut (#5194, #5883),
    // or Enter or Space on the focused arrow; both are logged as shortcuts. A switched-off arrow ignores every click.
    this.leftArrow?.addEventListener('click', (e) => {
      if (this.leftArrow.getAttribute('aria-disabled') !== 'true') this.previousLabel(e.detail === 0);
    });
    this.rightArrow?.addEventListener('click', (e) => {
      if (this.rightArrow.getAttribute('aria-disabled') !== 'true') this.nextLabel(e.detail === 0);
    });

    // Wire close button.
    const closeBtn = root.querySelector('[data-action="close-label-detail"]');
    if (closeBtn) closeBtn.addEventListener('click', () => this.closeExpandedViewAndRemoveCardTransparency());

    // Capture a ?labelId= deep link now: the initial query's refreshUI() closes the expanded view, which also
    // scrubs the param from the URL, so it must be read before that and acted on after (restoreFromUrl()).
    this.initialUrlLabelId = LabelDetail.urlLabelId();
    // That label is what this visit is for, so start its viewer (the billable, deferred part of LabelDetail's
    // init) now rather than after the cards have rendered. The container is visibility:hidden, which keeps its
    // layout, so the viewer can still measure it. Bounded so a provider that never loads can't hold the cards.
    // Nothing is started, or waited for, until a person has acted on the page (#6161).
    if (this.initialUrlLabelId) await this.panoManager.warmUp(PopupPanoManager.DEEP_LINK_BUILD_WAIT_MS);
  }

  /**
   * Reopens the label a shared or refreshed ?labelId= URL points at. Called by CardContainer after cards have
   * rendered — any earlier and the initial query's refreshUI() would immediately close it again. The deep link
   * opens the detail directly by id: no reference card, so paging picks up from the first card.
   */
  restoreFromUrl() {
    if (!this.initialUrlLabelId) return;
    const labelId = this.initialUrlLabelId;
    this.initialUrlLabelId = null; // One shot; later renders (paging, filters) shouldn't reopen it.
    LabelDetail.syncUrlLabelId(labelId); // refreshUI's close scrubbed the param; put it back for refresh/re-share.

    // A review list (#5444) knows where the label sits, so open it by index: prev/next then walk the list from
    // there and the position indicator has something to count. A ?labelId= naming a label outside the list still
    // falls through to the by-id path below.
    if (this.#cardContainer.isListMode() && this.#cardContainer.jumpToLabel(labelId)) return;

    this.#root.style.visibility = 'visible';
    this.open = true;
    // With no reference card, paging picks up from the first card (Next), so there is nothing to page back to;
    // an enabled Prev here would drive cardIndex below -1 and break the paging state machine.
    this.leftArrow?.setAttribute('aria-disabled', 'true');
    this.#dimCardsExcept(labelId);
    this.labelDetail.showLabel(labelId, 'GalleryExpanded')
      .catch(() => this.closeExpandedViewAndRemoveCardTransparency());
  }

  /**
   * Converts a Gallery Card's properties into the meta object shape that LabelDetail.showLabel() expects.
   * @param {Card} card
   * @returns {object} A meta object compatible with LabelDetail._handleData().
   */
  #cardToMeta(card) {
    const p = card.getProperties();
    return {
      label_id: p.label_id,
      label_type: p.label_type,
      pano_id: p.pano_id,
      lat: p.lat,
      lng: p.lng,
      camera_lat: p.camera_lat,
      camera_lng: p.camera_lng,
      image_capture_date: p.image_capture_date,
      timestamp: p.label_timestamp,
      heading: p.heading,
      pitch: p.pitch,
      zoom: p.zoom,
      canvas_x: p.original_canvas_x,
      canvas_y: p.original_canvas_y,
      canvas_width: p.original_canvas_width,
      canvas_height: p.original_canvas_height,
      pano_source: p.pano_source,
      severity: p.severity,
      description: p.description,
      street_edge_id: p.street_edge_id,
      region_id: p.region_id,
      num_agree: p.val_counts.Agree,
      num_disagree: p.val_counts.Disagree,
      num_unsure: p.val_counts.Unsure,
      user_validation: p.user_validation,
      ai_validation: p.ai_validation,
      tags: p.tags,
      ai_generated: p.ai_generated,
      crop_url: card.getCropUrl(),
      crop_marker: card.getCropMarker(),
      backup_image: card.getBackupImageData(),
      pano_data: p.pano_data,
      from_current_user: p.from_current_user,
      can_edit: p.can_edit,
      deleted: p.deleted,
      can_restore: p.can_restore,
      expired: p.expired,
      comments: p.comments,
      view_count: p.view_count,
    };
  }

  /**
   * @param {number} labelId
   * @returns {?Card} The label's card. One being looked back at may be gone from the container, which starts over when
   *     an admin changes the order.
   */
  #cardOf(labelId) {
    return this.#reviewing?.cards.find((card) => card.getLabelId() === labelId)
      ?? this.#cardContainer.findCardByLabelId(labelId);
  }

  /**
   * Called by LabelDetail after a successful validation POST. Syncs the new vote back onto the small card. Looked up
   * by id, like #handleDelete, since a quick A then S pages on before the vote lands (#5883).
   * @param {?('Agree'|'Disagree'|'Unsure')} action - The vote now on record, or null when it was cleared.
   * @param {{label_id: number}} meta - The metadata of the label voted on.
   */
  #handleVote = (action, meta) => {
    this.#cardOf(meta.label_id)?.updateUserValidation(action);
  };

  /**
   * Called by LabelDetail after a successful edit (#2575, #3671); syncs the small card, including the votes, which a
   * type change swaps for the new type's (#5853). Looked up by id, like #handleDelete.
   * @param {Record<string, any>} meta - The label's metadata as it now stands.
   */
  #handleEdit = (meta) => {
    const card = this.#cardOf(meta.label_id);
    if (!card) return;
    const typeChanged = card.getLabelType() !== meta.label_type;
    card.updateLabelType(meta.label_type);
    card.updateSeverityAndTags(meta.severity, meta.tags);
    if (typeChanged) {
      card.setVotes(/** @type {any} */ (meta));
      card.setAiGenerated(meta.ai_generated);
    }
  };

  /**
   * Syncs the small card's comments so reopening the label shows them. Looked up by id, like #handleDelete.
   * @param {{label_id: number, comments: Array<Record<string, any>|string>}} meta - The label's metadata.
   */
  #handleComments = (meta) => {
    this.#cardOf(meta.label_id)?.updateComments(meta.comments);
  };

  /**
   * Called by LabelDetail after a delete or restore (#3591); syncs the small card, incl. an admin delete's Disagree.
   * Looked up by id, since paging while the request was in flight may have moved refCard on to a neighbor.
   * @param {{label_id: number, deleted: boolean, can_restore: boolean,
   *     user_validation: ?('Agree'|'Disagree'|'Unsure')}} meta - The label's metadata as it now stands.
   */
  #handleDelete = (meta) => {
    const card = this.#cardOf(meta.label_id);
    if (!card) return;
    card.setDeleted(!!meta.deleted, !!meta.can_restore);
    // An admin's delete files a Disagree but leaves their comment; a restore clears that vote the same way.
    card.updateUserValidation(meta.user_validation ?? null, { dropOwnComment: false });
  };

  /**
   * Opens the expanded view for the current refCard by passing the card data to LabelDetail.
   */
  #openExpandedView() {
    // A grid card's pop-up would otherwise float over the view opening on top of its card.
    closeReasonPopover();
    // Clear the close-guard so the in-flight pano load is allowed to show once this card's load completes.
    const panoEl = this.#root.querySelector('.label-detail__pano');
    if (panoEl) delete panoEl.dataset.closedDuringLoad;

    const meta = this.#cardToMeta(this.refCard);
    this.labelDetail.showLabel(meta, 'GalleryExpanded');

    // Highlight selected card thumbnail.
    this.#highlightThumbnail(document.getElementById(`gallery_card_${this.refCard.getLabelId()}`));
    this.#root.style.visibility = 'visible';
    this.open = true;
    LabelDetail.syncUrlLabelId(this.refCard.getLabelId());
    this.#cardContainer.onExpandedViewOpened?.();
  }

  /**
   * Performs the actions to close the expanded view.
   * NOTE: does not remove card transparency. For that, use closeExpandedViewAndRemoveCardTransparency().
   */
  closeExpandedView() {
    this.labelDetail?.saveOpenEdits();
    // Hiding by visibility leaves the pop-up's host connected, so it wouldn't notice; one holding an "Other…" draft
    // even outlasts the click on ✕.
    closeReasonPopover();
    this.#root.style.visibility = 'hidden';
    LabelDetail.syncUrlLabelId(null);
    // Clear the inline visibility set by PopupPanoManager.setPano() so the parent's visibility:hidden cascades.
    // Also set a data flag so that if a pano load is still in-flight, it won't reveal itself when it finishes.
    const panoEl = this.#root.querySelector('.label-detail__pano');
    if (panoEl) {
      panoEl.style.visibility = '';
      panoEl.dataset.closedDuringLoad = 'true';
    }
    this.open = false;
    this.#reviewing = null;
  }

  /**
   * Removes transparency from the current page of cards.
   */
  #removeCardTransparency() {
    const currentPageCards = this.#cardContainer.getCurrentPageCards();
    for (const card of currentPageCards) {
      const cardDomEl = document.getElementById(`gallery_card_${card.getLabelId()}`);
      if (cardDomEl && cardDomEl.classList.contains(ExpandedView.#unselectedCardClassName)) {
        cardDomEl.classList.remove(ExpandedView.#unselectedCardClassName);
      }
    }
  }

  /**
   * Closes expanded view, removes transparency from cards, and scrolls the reference card to the top of the viewport,
   * unless it was open on a card already voted on, which has left the grid.
   *
   * In rapid validation the cards voted on while the view was open are replaced now (#6242). Not from
   * closeExpandedView(), which CardContainer calls once the page number and cards have already moved on.
   */
  closeExpandedViewAndRemoveCardTransparency() {
    const { refCard } = this;
    const reviewing = this.#reviewing;
    const cardToScrollTo = reviewing ? null : refCard;
    const slot = this.cardIndex;
    this.closeExpandedView();
    this.#removeCardTransparency();
    this.#cardContainer.settleVotedCards?.();
    reviewing?.onClose(refCard);
    if (cardToScrollTo) {
      requestAnimationFrame(() => {
        const cardEl = document.getElementById(`gallery_card_${cardToScrollTo.getLabelId()}`)
          ?? this.#cardContainer.getCardByIndex(slot)?.getElement?.();
        if (cardEl?.isConnected) {
          const navbar = document.getElementById('header');
          const navbarHeight = navbar ? navbar.offsetHeight : 0;
          // The grid's row gap is the card's breathing room, so leaving it above the card stops it landing flush
          // against the navbar.
          const gridRowGap = parseFloat(window.getComputedStyle(cardEl.parentElement).rowGap) || 0;
          const targetScrollY = cardEl.getBoundingClientRect().top + window.scrollY - navbarHeight - gridRowGap;
          window.scrollTo({ top: targetScrollY, behavior: 'smooth' });
        }
      });
    }
  }

  /**
   * Tries to update the current card to the given input index.
   * @param {number} index - The index of the card to update to.
   */
  #updateExpandedViewCardByIndex(index) {
    this.cardIndex = index;
    this.refCard = this.#cardContainer.getCardByIndex(this.cardIndex);

    // An index with no card behind it (e.g. paging from a deep link on an empty page, or a filter change that
    // shrank the card set) has nothing to show — close gracefully rather than crash on the missing card.
    if (!this.refCard) {
      this.closeExpandedViewAndRemoveCardTransparency();
      return;
    }

    this.#openExpandedView();
    this.updatePagingArrows();
    this.#updatePosition(index);
  }

  /**
   * Switches each paging arrow off at its end of the cards. In rapid validation cards can come and go behind an open
   * card (#6242), so the container calls this too. A card opened by its id has no place among them to work from.
   */
  updatePagingArrows() {
    if (!this.open || !this.refCard) return;
    if (this.#reviewing) {
      const { cards: reviewed, at } = this.#reviewing;
      this.leftArrow?.setAttribute('aria-disabled', String(at === 0));
      this.rightArrow?.setAttribute('aria-disabled', String(at === reviewed.length - 1));
      return;
    }
    // `aria-disabled` so the arrow just pressed keeps focus (#5135).
    const cards = this.#cardContainer;
    const lastIndex = (cards.getCurrentPage() - 1) * cards.getCardsPerPage() + cards.getCurrentPageCards().length - 1;
    this.leftArrow?.setAttribute('aria-disabled', String(this.cardIndex === 0));
    this.rightArrow?.setAttribute('aria-disabled', String(cards.isLastPage() && this.cardIndex === lastIndex));
  }

  /**
   * Keeps up with the open card when rapid validation has moved it along the list (#6242).
   * @returns {boolean} Whether the list still has it.
   */
  followCard() {
    if (this.#reviewing) return true; // Its place in the grid's list, if it still has one, is beside the point.
    const at = this.refCard ? this.#cardContainer.getCurrentCards().indexOf(this.refCard) : -1;
    if (!this.open || at < 0) return false;
    this.cardIndex = at;
    this.updatePagingArrows();
    this.#updatePosition(at);
    return true;
  }

  /**
   * Shows how far through a review list the current card is ("k of N"), or hides the indicator where there is no list.
   *
   * Only a `?labelIds=` list has an N, and so do the voted cards being looked back through: everywhere else the card
   * set grows as the user pages, so a total would be whatever happened to be loaded rather than how much there is to
   * review.
   *
   * @param {number} index - The current card's index in that list.
   */
  #updatePosition(index) {
    const positionEl = this.#root.querySelector('.label-detail__position');
    if (!positionEl) return;

    let total = this.#cardContainer.isListMode() ? this.#cardContainer.getListSize() : 0;
    if (this.#reviewing) total = this.#reviewing.cards.length;
    positionEl.hidden = total === 0;
    positionEl.textContent = total === 0 ? '' : i18next.t('common:list-position', { k: index + 1, n: total });
  }

  /**
   * Opens the view on the card at this index, or closes it when no card is there.
   * @param {number} newIndex - The new index of the card being displayed.
   */
  updateCardIndex(newIndex) {
    this.#reviewing = null;
    this.#updateExpandedViewCardByIndex(newIndex);
  }

  /**
   * Opens the view on a card already voted on in rapid validation (#6242), which may have left the grid, and pages
   * through the ones given with it.
   * @param {Card[]} cards
   * @param {number} at - The index of the one to open.
   * @param {(last: Card) => void} onClose - Called with the card the view is on when it is closed.
   */
  openReviewed(cards, at, onClose) {
    this.#reviewing = { cards, at, onClose };
    this.cardIndex = -1;
    this.refCard = cards[at];
    this.#openExpandedView();
    this.updatePagingArrows();
    this.#updatePosition(at);
    // The card leaves the arrow and vote keys alone while something outside it has the focus. The title takes it rather
    // than a button, which the Enter that opened this would press if held.
    if (!this.#root.contains(document.activeElement)) {
      const title = /** @type {HTMLElement} */ (this.#root.querySelector('.label-detail__title'));
      title.tabIndex = -1;
      title.focus();
    }
  }

  /** @param {1|-1} step - Which way to go; the arrow pressed is switched off when there is none that way. */
  #pageReviewed(step) {
    const { cards, at, onClose } = this.#reviewing;
    this.openReviewed(cards, at + step, onClose);
  }

  /**
   * Moves to the next label.
   * @param {boolean} keyboardShortcut - Whether the action came from a keyboard shortcut.
   */
  nextLabel(keyboardShortcut) {
    this.#tracker.push(`NextLabel${keyboardShortcut ? 'KeyboardShortcut' : 'Click'}`);
    if (this.#reviewing) {
      this.#pageReviewed(1);
      return;
    }
    // Page size is asked of the container on every use rather than copied into this class: it differs between the
    // filtered grid and a review list (#5444), and a stale copy would page past or repeat a label at the boundary.
    const page = this.#cardContainer.getCurrentPage();
    const lastSlot = page * this.#cardContainer.getCardsPerPage() - 1;
    // Rapid validation (#6242): the cards voted on this lap make way for new ones, and the view goes round again on
    // those. A lap with nothing voted on moves to the next page, unless settling used up everything on it.
    if (this.#cardContainer.isRapid?.() && this.cardIndex >= lastSlot) {
      const refilled = this.#cardContainer.settleVotedCards();
      if (refilled >= 0) {
        this.#updateExpandedViewCardByIndex(refilled);
        return;
      }
      if (this.#cardContainer.isLastPage()) {
        // Cards leaving without a replacement moved the rest up, and this one may have left too.
        if (!this.followCard()) this.closeExpandedViewAndRemoveCardTransparency();
        return;
      }
    }
    if (this.cardIndex < lastSlot) {
      this.#updateExpandedViewCardByIndex(this.cardIndex + 1);
    } else {
      this.cardIndex += 1;
      this.pendingCardIndex = this.cardIndex;
      this.#cardContainer.nextPage();
    }
  }

  /**
   * Moves to the previous label.
   * @param {boolean} keyboardShortcut - Whether the action came from a keyboard shortcut.
   */
  previousLabel(keyboardShortcut) {
    this.#tracker.push(`PrevLabel${keyboardShortcut ? 'KeyboardShortcut' : 'Click'}`);
    if (this.#reviewing) {
      this.#pageReviewed(-1);
      return;
    }
    const page = this.#cardContainer.getCurrentPage();
    if (this.cardIndex > (page - 1) * this.#cardContainer.getCardsPerPage()) {
      this.#updateExpandedViewCardByIndex(this.cardIndex - 1);
    } else {
      this.cardIndex -= 1;
      this.pendingCardIndex = this.cardIndex;
      this.#cardContainer.prevPage();
    }
  }

  /**
   * Highlights the selected thumbnail and dims the rest of the cards on the page.
   * @param {?HTMLElement} galleryCard - Null while a rapid validation replacement is still on its way in (#6242).
   */
  #highlightThumbnail(galleryCard) {
    // Scroll the selected card into view. One being looked back at has left the grid, or only its empty place is there.
    const index = this.cardIndex;
    const page = this.#cardContainer.getCurrentPage();
    const totalCards = this.#cardContainer.getCurrentCards().getSize();
    if (!this.#reviewing) {
      galleryCard?.scrollIntoView({
        block: (index < page * this.#cardContainer.getCardsPerPage() - 1 && index < totalCards - 1) ? 'center' : 'end',
        behavior: 'smooth',
      });
    }

    this.#dimCardsExcept(this.refCard.getLabelId());
  }

  /** Fades a card that has just come onto the page behind the open view, as the cards around it are (#6242). */
  dimArrivals() {
    if (this.open && this.refCard) this.#dimCardsExcept(this.refCard.getLabelId());
  }

  /**
   * Fades every card on the page but the open label's, which a deep link may not have on the page.
   * @param {number} openLabelId
   */
  #dimCardsExcept(openLabelId) {
    for (const card of this.#cardContainer.getCurrentPageCards()) {
      const cardDomEl = document.getElementById(`gallery_card_${card.getLabelId()}`);
      cardDomEl?.classList.toggle(ExpandedView.#unselectedCardClassName, card.getLabelId() !== openLabelId);
    }
  }

  /**
   * Returns the reference card currently being displayed.
   * @returns {Card}
   */
  getReferenceCard() {
    return this.refCard;
  }

  /**
   * Called by CardContainer after new cards have been rendered to the DOM. If a cross-page navigation
   * was pending (i.e., the user clicked next/prev from the last/first card on a page), reopens the
   * expanded view for the target card on the new page.
   */
  onPageCardsRendered() {
    if (this.pendingCardIndex === undefined) return;
    const idx = this.pendingCardIndex;
    this.pendingCardIndex = undefined;
    this.#updateExpandedViewCardByIndex(idx);
  }
}
