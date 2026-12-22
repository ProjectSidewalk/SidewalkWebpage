/**
 * @typedef {object} CardContainerUi
 * @property {HTMLElement} holder - The grid the cards render into.
 * @property {HTMLButtonElement} prevPage
 * @property {HTMLButtonElement} nextPage
 * @property {HTMLElement} pageNumber - Where the current page number is written.
 * @property {HTMLElement} pageControl - The paging bar, hidden while a page loads.
 * @property {HTMLElement} pageLoading - The loading notice shown while a page loads.
 * @property {HTMLElement} labelsNotFound - The "no matches" notice for a filtered query that found nothing.
 * @property {HTMLElement} expandedView - The `.gallery-expanded-view` element the expanded view is built in.
 * @property {?HTMLButtonElement} [rapidUndo] - Rapid validation's (#6242) "Undo last vote"; null in the usual Gallery,
 *     as are the two below.
 * @property {?HTMLElement} [rapidNote] - Where rapid validation says there is nothing left to vote on, or an error.
 * @property {?HTMLElement} [rapidStatus] - The live region that announces each replacement card.
 */

/**
 * What a query for labels came back with.
 * @typedef {object} LabelFetch
 * @property {Card[]} newCards - The new cards, in server order.
 * @property {number[]} [unavailableLabelIds] - For a review list, the ids the server couldn't serve.
 * @property {number} [received] - How many labels the server sent. None means it has no more for these filters.
 * @property {boolean} [stale] - The filters or the order changed while the request was out, so it was dropped.
 */

/**
 * The filters the sidebar reports, in the shape the label query takes, plus the order.
 * @typedef {object} CardFilters
 * @property {string[]} types
 * @property {string[]} valOptions
 * @property {string[]|undefined} severities - Undefined when no selected type carries a rating.
 * @property {Record<string, string[]>} tagsByType
 * @property {string} sort
 * @property {string} source
 * @property {boolean} includeLowQuality
 */

/**
 * A vote that took its card off the page, with what taking the vote back has to restore (#6242).
 * @typedef {object} RapidSwap
 * @property {Card} voted - The card that left.
 * @property {'Agree'|'Disagree'|'Unsure'} vote - The vote cast on it.
 * @property {number} index - Where it was in the list.
 * @property {?Card} next - The card that replaced it; null when there was none and its place was left empty.
 * @property {number} [nextOrder] - Where `next` came in the fetch order.
 */

/**
 * What the page was opened with, as gallery.scala.html wrote it into the page.
 * @typedef {object} PageParams
 * @property {Record<string, any>} initialFilters - The filters the server parsed out of the URL.
 * @property {Record<string, string>} regionNames - Region names for the cards' location line, keyed by region id.
 * @typedef {ViewerParams & PageParams} CardContainerParams
 */

import i18next from 'i18next';
import { util } from '../../common/utilities.js';
import { closeReasonPopover } from '../../common/ReasonPopover.js';
import { Card } from './Card.js';
import { CardBucket } from './CardBucket.js';
import { isSorted } from './cardOrder.js';
import { ExpandedView } from '../expandedview/ExpandedView.js';
import '../../common/utilitiesSidewalk.js';
/** @typedef {import('../data/Tracker.js').Tracker} Tracker */
/** @typedef {import('../filter/GalleryFilter.js').GalleryFilter} GalleryFilter */
/** @typedef {import('../expandedview/ExpandedView.js').ViewerParams} ViewerParams */

/**
 * Card Container module. This is responsible for managing the Card objects that are to be rendered.
 *
 * Construct instances via the `static async create()` factory, which fetches the first batch of labels and builds
 * the ExpandedView before resolving.
 */
export class CardContainer {
  // The number of labels to grab from database on initial page load.
  static #initialLoad = 30;

  // Cards per page, by mode. Review-list mode has no sidebar, so its grid runs full width and falls to four, three
  // and two columns as the window narrows; twelve fills every one of those evenly, where nine leaves a ragged row
  // on four. The filtered grid sits beside the 275px sidebar and never reaches four columns, so it keeps nine.
  static #listCardsPerPage = 12;

  static #filteredCardsPerPage = 9;

  // Rapid validation's timings (#6242). EXIT_MS is the length of gallery-card.css's `gallery-card-leave` animation and
  // ENTER_MS that of `gallery-card-enter`; each is only the fallback for a browser that never reports the end of one.
  static #EXIT_MS = 100;

  static #ENTER_MS = 140;

  static #ANIMATION_SLACK_MS = 50;

  // Long enough to swallow the second click of an accidental double-click on the card that was there before.
  static #ENTER_GUARD_MS = 300;

  // Long enough for a browser to report the emptied live region before it is filled again.
  static #ANNOUNCE_DELAY_MS = 100;

  static #PRELOAD_AHEAD = 4;

  static #TOP_UP_RETRY_MS = 2000;

  #uiCardContainer;
  #params;
  #cardFilter;
  #tracker;

  #currentLabelTypes;
  #currentPage = 1;
  #lastPage = false;
  #pageNumberDisplay = null;
  #expandedView;

  // Map Cards to a CardBucket containing Cards of their label type.
  #cardsByType = {
    CurbRamp: new CardBucket(),
    NoCurbRamp: new CardBucket(),
    Obstacle: new CardBucket(),
    SurfaceProblem: new CardBucket(),
    Other: new CardBucket(),
    Occlusion: new CardBucket(),
    NoSidewalk: new CardBucket(),
    Crosswalk: new CardBucket(),
    Signal: new CardBucket(),
  };

  // Keep track of labels we have loaded already as to not grab the same label from the backend.
  #loadedLabelIds = new Set();

  // The position each loaded label arrived at, across fetches; cards are paged in this order. In a sorted order
  // (#2705) it is the server's ranking (every fetch returns the next ranked labels, and the cache is emptied whenever
  // that stops being true), used rather than the cards' own severity or votes because those change under the admin as
  // they vote or edit, which moved cards between pages mid-review. In the random order, whose cache survives filter
  // changes, it only keeps pages stable as more cards load.
  /** @type {Map<number, number>} Keyed as Card.getLabelId() types its answer. */
  #fetchOrder = new Map();

  // Current labels being displayed of current type based off filters.
  #currentCards = new CardBucket();

  // Review-list mode (#5444): the page was opened with ?labelIds=, so these exact labels are shown in this order and
  // the filter sidebar isn't rendered at all. Nothing is fetched after the first query — the list is the whole set.
  /** @type {number[]} */
  #listLabelIds = [];
  #listMode = false;

  // Set when a page rendered before the expanded view existed, so #init can hand it that page once it does. The
  // opening query is fired before the view is built and can land first; see #notifyExpandedViewRendered().
  #expandedViewHooksDeferred = false;

  // Whether the page just rendered has any cards on it, so the deferred handover knows whether the paging control
  // belongs on screen.
  #pageHasCards = false;

  // Counts the times the loaded cards stopped answering the filters, so a fetch made before one is dropped.
  #generation = 0;

  // Counts renders, so one still waiting for its images gives way to a newer one.
  #renderToken = 0;

  // Rapid validation (#6242): #currentCards holds the cards still to be voted on, and a vote swaps its card for the
  // first one beyond the page. The cards on screen are always the page's slice of that list, in order.
  #rapid = false;

  // How many labels the review list came back with, voted on or not.
  #listTotal = 0;

  /** @type {?Promise<?LabelFetch>} The one fetch for more cards in flight, if any. */
  #inFlight = null;

  // The server has no more labels for these filters.
  #serverDry = false;

  // Fetching more labels has failed, and is not being retried.
  #loadError = false;

  /** @type {?ReturnType<typeof setTimeout>} The one retry of a failed fetch that voted cards are waiting on. */
  #retryTimer = null;

  #retried = false;

  // From a page turn until its render, while the cards on screen are not (yet) the page's: the list may change, but
  // nothing is drawn, because the render draws it all.
  #turning = false;

  // Counts page turns, so one waiting for a fetch gives way to a newer one.
  #turnCount = 0;

  // A render is waiting for its images.
  #renderPending = false;

  // The done note has taken the paging control off the page, and clearing the note puts it back.
  #noteHidPager = false;

  /** @type {?RapidSwap} The vote "Undo last vote" would take back. */
  #lastSwap = null;

  /** @type {?Card} The card last voted on in the grid, whose swap Undo is offered for once it happens. */
  #lastVoted = null;

  /** @type {Set<Card>} Cards whose vote is being taken back; still voted, but back on the page and going nowhere. */
  #undoing = new Set();

  /** @type {Map<HTMLElement, {next: ?Card}>} The latest swap still to be drawn in each cell, by what stands in it. */
  #swaps = new Map();

  /** @type {Promise<void>} Settles once every batch of cards being added to the end of the page is on it. */
  #appending = Promise.resolve();

  /** @type {?ReturnType<typeof setTimeout>} The announcement about to be written to the live region. */
  #announceTimer = null;

  /**
   * @param {CardContainerUi} uiCardContainer - The card grid, its paging controls, and the notices around them.
   * @param {CardContainerParams} params - What the page was opened with.
   * @param {GalleryFilter} cardFilter - The sidebar, which owns the filter state the cards are fetched for.
   * @param {Tracker} tracker - Logs the paging.
   */
  constructor(uiCardContainer, params, cardFilter, tracker) {
    this.#uiCardContainer = uiCardContainer;
    this.#params = params;
    this.#cardFilter = cardFilter;
    this.#tracker = tracker;

    this.#listLabelIds = params.initialFilters.labelIds ?? [];
    this.#listMode = this.#listLabelIds.length > 0;
    this.#rapid = params.initialFilters.rapidValidation === true;

    // The sidebar is built first and owns the filter state, so the initial selection comes from it, not the page.
    this.#currentLabelTypes = cardFilter.getStatus().currentLabelTypes;
    cardFilter.onUpdate(() => this.updateCardsByFilter());
    cardFilter.onRestart(() => this.restartCards());
  }

  /**
   * Creates a CardContainer, fetches the first batch of labels, and builds the ExpandedView.
   * @param {CardContainerUi} uiCardContainer - The card grid, its paging controls, and the notices around them.
   * @param {CardContainerParams} params - What the page was opened with.
   * @param {GalleryFilter} cardFilter - The sidebar, which owns the filter state the cards are fetched for.
   * @param {Tracker} tracker - Logs the paging.
   * @returns {Promise<CardContainer>}
   */
  static async create(uiCardContainer, params, cardFilter, tracker) {
    const cardContainer = new CardContainer(uiCardContainer, params, cardFilter, tracker);
    await cardContainer.#init();
    return cardContainer;
  }

  async #init() {
    const uiCardContainer = this.#uiCardContainer;
    const initialFilters = this.#params.initialFilters;

    // Bind click actions to the forward/backward paging buttons.
    // The buttons also log a *Click event; the expanded view turns pages without one.
    uiCardContainer.nextPage.addEventListener('click', () => {
      this.nextPage();
      this.#tracker.push('NextPageClick', null, null);
    });
    uiCardContainer.prevPage.addEventListener('click', () => {
      this.prevPage();
      this.#tracker.push('PrevPageClick', null, null);
    });

    this.#pageNumberDisplay = uiCardContainer.pageNumber;
    this.#pageNumberDisplay.innerText = '1';
    uiCardContainer.pageControl.style.display = 'none';
    this.#cardFilter.disable();
    uiCardContainer.prevPage.disabled = true;
    if (this.#rapid) {
      uiCardContainer.rapidUndo.textContent = i18next.t('gallery:rapid-undo');
      uiCardContainer.rapidUndo.addEventListener('click', () => this.#undoLastVote());
    }

    // Grab first batch of labels to show.
    if (this.#listMode) {
      // The server already applied the only selection there is (the id list) and returned it in order, so the cards
      // go straight into the bucket — #collectCurrentCards would re-apply the sidebar's filters, which a review list
      // doesn't have.
      this.fetchLabels(
        [], this.#listLabelIds.length, [], [], undefined, undefined, undefined, undefined, this.#listLabelIds,
        undefined,
      ).then((result) => {
        // A failed request is not an empty list: rendering zero cards would show the filtered gallery's "No
        // matches, start exploring" copy and a "Showing 0 labels" count, telling a reviewer their queue is empty
        // when the server never answered. Say so instead, and leave the server-rendered count standing.
        if (result === null) {
          CardContainer.#showListError();
          uiCardContainer.pageLoading.style.display = 'none';
          // render() is never reached on this path, so the handover happens here instead: it releases the
          // filters and hands the view an empty page, where a ?labelId= still opens the label by id.
          this.#pageHasCards = false;
          this.#notifyExpandedViewRendered();
          return;
        }
        this.#listTotal = result.newCards.length;
        this.#currentCards = new CardBucket(
          this.#rapid ? result.newCards.filter((card) => this.#isInPlay(card)) : result.newCards,
        );
        this.#lastPage = this.#currentCards.getSize() <= this.#currentPage * this.getCardsPerPage();
        if (this.#rapid) this.#renderRemaining();
        else CardContainer.#renderListCount(this.#currentCards.getSize());
        CardContainer.#renderListTruncated();
        CardContainer.#renderUnavailableIds(result.unavailableLabelIds);
        this.render();
      });
    } else {
      const filters = this.#currentFilters();
      this.fetchLabels(
        filters.types,
        CardContainer.#initialLoad,
        filters.valOptions,
        Array.from(this.#loadedLabelIds),
        initialFilters.regionIds,
        filters.severities,
        filters.tagsByType,
        initialFilters.aiValidationOptions,
        undefined,
        filters.sort,
        filters.source,
        filters.includeLowQuality,
      ).then((result) => {
        this.#currentCards = this.#collectCurrentCards(filters);
        this.#lastPage = this.#currentCards.getCards().length <= this.#currentPage * this.getCardsPerPage();
        if (this.#rapid) this.#recordFetch(result);
        this.render();
      });
    }
    this.#expandedView = await ExpandedView.create(uiCardContainer.expandedView, this.#params, this, this.#tracker);
    // The opening query is fired above, before this await, so the request is in flight while the viewer builds —
    // and can finish first. A page rendered in that window has nobody to hand itself to, so this is where it goes.
    if (this.#expandedViewHooksDeferred) this.#notifyExpandedViewRendered();
    // Add the click event for opening the ExpandedView when a card is clicked.
    const cardClickSelector
      = '.static-gallery-image, .additional-count, .ai-icon-marker-card, .gallery-image-placeholder';
    uiCardContainer.holder.addEventListener('click', (event) => {
      const target = event.target.closest(cardClickSelector);
      if (!target) return;
      if (this.#rapid) closeReasonPopover(); // Before the card is looked up, since one asking why now leaves (#6242).
      // The image carries the card's id itself. The AI icon and the no-image placeholder sit beside it in the same
      // image holder (see Card), so they borrow its id. The "+n" pill lives down in the tags, whose container is
      // named by the bare label id instead.
      let cardId;
      if (target.classList.contains('static-gallery-image')) {
        cardId = target.id;
      } else if (target.classList.contains('additional-count')) {
        cardId = `label_id_${target.closest('.card-tags').id}`;
      } else {
        cardId = target.closest('.image-holder').querySelector('.static-gallery-image').id;
      }
      const index = this.#findCardIndex(cardId);
      if (this.#rapid && index < 0) return; // It is on its way out.
      this.#expandedView.updateCardIndex(index);
    });

    // Tag pills are fitted in measured pixels at render time (TagDisplay), so a card-column width change
    // (rotation, the narrow-layout re-stack, a desktop resize) leaves stale fits; re-fit the visible cards.
    // TagDisplay rebuilds from scratch, so re-running is idempotent; the width guard plus trailing debounce
    // keep it quiet during continuous resizes and height-only changes (which ResizeObserver also reports).
    let lastTagFitWidth = null;
    let tagRefitTimer = null;
    new ResizeObserver((entries) => {
      const width = entries[0].contentRect.width;
      if (width === lastTagFitWidth) return;
      lastTagFitWidth = width;
      clearTimeout(tagRefitTimer);
      tagRefitTimer = setTimeout(() => this.getCurrentPageCards().forEach((card) => card.refitTags()), 150);
    }).observe(uiCardContainer.holder);
  }

  /**
   * Returns the index of a card in the current CardBucket in use.
   *
   * @param {string} id - The id of the image Id to find.
   * @returns {number} The index of the matching card in the current CardBucket.
   */
  #findCardIndex(id) {
    return this.#currentCards.findCardIndexByImageId(id);
  }

  /**
   * Gets a card from the current CardBucket given an index.
   *
   * @param {number} index - The index of the card to find.
   * @returns {Card} The Card that has the matching index in the current CardBucket.
   */
  getCardByIndex(index) {
    return this.#currentCards.getCardByIndex(index);
  }

  /**
   * Turns to the next page. Also called by the expanded view when stepping past the page's last label.
   */
  nextPage() {
    this.#settleBeforeTurn();
    this.#tracker.push('NextPage', null, {
      from: this.#currentPage,
      to: this.#currentPage + 1,
    });
    this.#setPage(this.#currentPage + 1);
    this.updateCardsNewPage();
  }

  /**
   * Turns back a page, if there is one. Also called by the expanded view when stepping back past the first label.
   */
  prevPage() {
    if (this.#currentPage <= 1) return;
    this.#settleBeforeTurn();
    this.#tracker.push('PrevPage', null, {
      from: this.#currentPage,
      to: this.#currentPage - 1,
    });
    this.#uiCardContainer.nextPage.disabled = false;
    this.#setPage(this.#currentPage - 1);
    this.updateCardsNewPage();
  }

  /**
   * Sets the page number and the Prev button; Next is set in render(), once the last page is known.
   * @param {number} pageNumber
   */
  #setPage(pageNumber) {
    this.#uiCardContainer.prevPage.disabled = pageNumber <= 1;
    this.#currentPage = pageNumber;
    this.#pageNumberDisplay.innerText = pageNumber;
  }

  /**
   * Grab n labels of the specified label types, severities, and tags.
   *
   * @param {string[]} labelTypes - Label type names specifying which types of labels to grab.
   * @param {*} n - Number of labels to grab.
   * @param {string[]} validationOptions - Validation options for labels: correct, incorrect, and/or unvalidated.
   * @param {*} loadedLabels - Label Ids of labels already grabbed.
   * @param {*} regionIds - Region IDs the labels to be grabbed can be from (Set to undefined if N/A).
   * @param {*} severities - Severities the labels to be grabbed can have (Set to undefined if N/A).
   * @param {object} tagsByLabelType - Tags each label type is narrowed to, keyed by type name.
   * @param {string[]|undefined} aiValidationOptions - AI validation options: correct, incorrect, and/or unvalidated.
   * @param {number[]|undefined} labelIds - A review list (#5444). When non-empty the server ignores every filter
   *      above and returns exactly these labels in this order.
   * @param {string|undefined} sort - The admin's order (#2705), a `GallerySort` name. Random, or nothing, asks for
   *      the usual random sample; anything else asks for the next `n` labels in that order, the loaded ones excluded.
   * @param {string|undefined} [source] - Whose labels (#6105), a `LabelSource` name; sent only when it isn't the
   *      page's default, so the request for the default view is unchanged.
   * @param {boolean|undefined} [includeLowQuality] - Include low-quality contributors' labels (#6105); sent only when
   *      true. The server honors it for an admin only.
   * @returns {Promise<?LabelFetch>} Null (not an empty list) when the request failed.
   */
  async fetchLabels(
    labelTypes, n, validationOptions, loadedLabels, regionIds, severities, tagsByLabelType, aiValidationOptions,
    labelIds, sort, source, includeLowQuality,
  ) {
    const url = '/label/labels';
    const data = {
      label_types: labelTypes,
      n,
      validation_options: validationOptions,
      ...(regionIds !== undefined && { region_ids: regionIds }),
      ...(severities !== undefined && { severities }),
      ...(tagsByLabelType !== undefined && { tags_by_label_type: tagsByLabelType }),
      ...(aiValidationOptions !== undefined && { ai_validation_options: aiValidationOptions }),
      ...(labelIds !== undefined && labelIds.length > 0 && { label_ids: labelIds }),
      ...(isSorted(sort) && { sort }),
      ...(source !== undefined && source !== this.#params.initialFilters.defaultSource && { source }),
      ...(includeLowQuality === true && { include_low_quality: true }),
      // Not for a review list, where the server would call the labels it left out unavailable (#6242).
      ...(this.#rapid && !this.#listMode && { votable_only: true }),
      loaded_labels: loadedLabels,
    };
    const generation = this.#generation;
    let response;
    try {
      const res = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json; charset=utf-8' },
        body: JSON.stringify(data),
      });
      if (!res.ok) throw new Error(`${url} responded ${res.status}`);
      response = await res.json();
      if (!Array.isArray(response?.labelsOfType)) throw new Error(`${url} returned no labels`);
    } catch (err) {
      console.error(err);
      return generation === this.#generation ? null : { newCards: [], stale: true };
    }
    // Asked for under other filters or another order, so its labels have no place in the cache as it now stands.
    if (generation !== this.#generation) return { newCards: [], stale: true };
    const newCards = response.labelsOfType.map((labelProp) => {
      const card = new Card(labelProp, this.#params.regionNames, this.#tracker, this.#cardFilter, {
        rapid: this.#rapid,
        onUserValidationChange: (voted) => this.#onUserValidationChange(voted),
        onVoteReleased: (voted) => this.#onVoteReleased(voted),
      });
      this.push(card);
      this.#loadedLabelIds.add(card.getLabelId());
      this.#fetchOrder.set(card.getLabelId(), this.#fetchOrder.size);
      return card;
    });
    return { newCards, unavailableLabelIds: response.unavailableLabelIds, received: newCards.length };
  }

  /**
   * Returns cards of current type that are being rendered.
   */
  getCurrentCards() {
    return this.#currentCards;
  }

  /**
   * Finds a loaded card by its label id, whichever type bucket it sits in.
   * @param {number} labelId
   * @returns {?Card} Null when that label was never loaded.
   */
  findCardByLabelId(labelId) {
    for (const bucket of Object.values(this.#cardsByType)) {
      const card = bucket.getCards().find((c) => c.getLabelId() === labelId);
      if (card) return card;
    }
    return null;
  }

  /**
   * Push a card into the CardBucket of its label type.
   * @param {Card} card - Card to add.
   */
  push(card) {
    this.#cardsByType[card.getLabelType()].push(card);
  }

  /**
   * The filters the sidebar is currently reporting, in the shape the label query takes, plus the order.
   * @returns {CardFilters} The current filter state.
   */
  #currentFilters() {
    const cardFilter = this.#cardFilter;
    const types = cardFilter.getStatus().currentLabelTypes;
    // Severity is left out entirely when nothing selected can carry one — otherwise the "N/A" toggle, which those
    // labels all fall under, would silently decide whether they show at all.
    const anyHasSeverity = types.some((type) => util.misc.labelTypeHasSeverity(type));
    return {
      types,
      valOptions: cardFilter.getAppliedValidationOptions(),
      severities: anyHasSeverity ? cardFilter.getAppliedSeverities() : undefined,
      tagsByType: cardFilter.getAppliedTagsByType(),
      sort: cardFilter.getSort(),
      source: cardFilter.getSource(),
      includeLowQuality: cardFilter.getIncludeLowQuality(),
    };
  }

  /**
   * Gathers the loaded cards that pass the current filters, from every selected label type. In rapid validation, only
   * the ones still to be voted on (#6242).
   *
   * Cards accumulate across filter changes, so this re-applies the filters the server already applied when they were
   * fetched. Tags are per type — a curb ramp's "narrow" says nothing about an obstacle — so each type is filtered
   * against its own. The gathered cards go back into the sequence they arrived in. In a sorted order (#2705) that is
   * the server's order across the type buckets, which holds only because every card was fetched in this order (see
   * #resetLoadedCards). In the random order it keeps a page stable as more cards load: grouped by type, every fetch
   * of a common type would push the rarer types' cards onto later pages.
   *
   * @param {CardFilters} filters - The filters from #currentFilters().
   * @returns {CardBucket} The cards to page through.
   */
  #collectCurrentCards({ types, valOptions, severities, tagsByType }) {
    const bucket = new CardBucket();
    for (const type of types) {
      const cards = this.#cardsByType[type].copy();
      cards.filterOnTags(type === 'Occlusion' ? undefined : tagsByType[type]); // Occlusion labels carry no tags.
      cards.filterOnSeverities(severities);
      cards.filterOnValidationOptions(valOptions);
      cards.getCards().forEach((card) => {
        if (!this.#rapid || this.#isUnfinished(card)) bucket.push(card);
      });
    }
    bucket.getCards().sort((a, b) => this.#fetchOrder.get(a.getLabelId()) - this.#fetchOrder.get(b.getLabelId()));
    return bucket;
  }

  /**
   * Forgets every loaded card, so the next fetch starts over from the server.
   *
   * Sorted mode's cache rule (#2705): what the page holds has to be a prefix of the server's order under the
   * *current* filters, because a page is served from the cache until it runs short and only then fetches the next
   * ranked labels. Cards cached under a random order, or under a narrower filter, are not such a prefix — widening
   * the type filter, say, would show the cached lower-ranked cards of one type before the unloaded higher-ranked
   * cards of the other — so a change of order, or of a filter while ordered, starts the cache afresh. The random
   * Gallery keeps its cache across filter changes as it always has: no order, nothing to break.
   */
  #resetLoadedCards() {
    this.#startGeneration();
    for (const type of Object.keys(this.#cardsByType)) this.#cardsByType[type] = new CardBucket();
    this.#loadedLabelIds = new Set();
    this.#fetchOrder = new Map();
  }

  /**
   * Updates Cards being shown when user moves to next/previous page.
   */
  updateCardsNewPage() {
    this.#refreshUI();

    if (this.#rapid) {
      this.#turnRapidPage();
      return;
    }

    // The list is fully loaded, so paging within it is pure arithmetic — never another query.
    if (this.#listMode) {
      this.#lastPage = this.#currentCards.getSize() <= this.#currentPage * this.getCardsPerPage();
      this.render();
      return;
    }

    const filters = this.#currentFilters();

    // With no label type selected there is nothing to ask the server for, and nothing to show.
    if (filters.types.length === 0) {
      this.#currentCards = new CardBucket();
      this.#lastPage = true;
      this.render();
      return;
    }

    this.#currentCards = this.#collectCurrentCards(filters);

    if (this.#currentCards.getSize() < this.getCardsPerPage() * this.#currentPage + 1) {
      // When we don't have enough cards of specific query to show on one page, see if more can be grabbed.
      this.fetchLabels(
        filters.types,
        this.getCardsPerPage() * 2,
        filters.valOptions,
        Array.from(this.#loadedLabelIds),
        this.#params.initialFilters.regionIds,
        filters.severities,
        filters.tagsByType,
        this.#params.initialFilters.aiValidationOptions,
        undefined,
        filters.sort,
        filters.source,
        filters.includeLowQuality,
      ).then(() => {
        this.#currentCards = this.#collectCurrentCards(filters);
        this.#lastPage = this.#currentCards.getCards().length <= this.#currentPage * this.getCardsPerPage();
        this.render();
      });
    } else {
      this.#lastPage = false;
      this.render();
    }
  }

  /**
   * When a filter is updated; update which Cards are shown.
   */
  updateCardsByFilter() {
    this.#startTurn();
    this.#startGeneration();
    const newLabelTypes = this.#cardFilter.getStatus().currentLabelTypes;
    // Only need to refresh UI if the label types changed, since the tags are swapped out.
    if (newLabelTypes.join() !== this.#currentLabelTypes.join()) {
      this.#currentLabelTypes = newLabelTypes;
      this.#refreshUI();
    }

    // In an order, a filter change starts the cache over; see #resetLoadedCards for why.
    if (isSorted(this.#cardFilter.getSort())) this.#resetLoadedCards();
    this.#setPage(1);
    this.updateCardsNewPage();
  }

  /**
   * When the admin's "Sort by" (#2705), "Placed by" or low-quality toggle (#6105) changes: start over from page 1.
   *
   * Always from an empty cache, even going back to Random: cards fetched in an order are the top of a ranking, not a
   * sample, and a random Gallery seeded with them would open on, say, the thirty most severe labels. The random
   * Gallery re-filters its cache in the browser on an ordinary filter change, but it can't for who placed a label
   * or how its author rates: a card doesn't carry either.
   */
  restartCards() {
    this.#startTurn();
    this.#resetLoadedCards();
    this.#setPage(1);
    this.updateCardsNewPage();
  }

  /**
   * Renders current cards.
   */
  render() {
    const uiCardContainer = this.#uiCardContainer;
    // TODO: should we try to just empty in render method? Or assume it's was emptied in a method utilizing render?
    closeReasonPopover();
    this.#clearGrid();

    const token = ++this.#renderToken;
    const imagesToLoad = this.getCurrentPageCards();
    const imagePromises = imagesToLoad.map((img) => img.loadImage());
    this.#pageHasCards = imagesToLoad.length > 0;
    this.#renderPending = this.#pageHasCards;

    if (imagesToLoad.length > 0) {
      uiCardContainer.nextPage.disabled = this.#lastPage;

      // We wait for all the promises from grabbing pano images to resolve before showing cards.
      Promise.all(imagePromises).then(() => {
        if (token !== this.#renderToken) return;
        this.#renderPending = false;
        imagesToLoad.forEach((card) => {
          card.render(uiCardContainer.holder);
        });
        // A page turn closes the view, but rapid validation can redraw the page behind it (#6242).
        this.#expandedView?.dimArrivals?.();
        uiCardContainer.pageLoading.style.display = 'none';
        this.#notifyExpandedViewRendered();
      });
    } else if (this.#listMode) {
      // "No matches. Start exploring to contribute more data!" answers a filtered search that found nothing; it
      // answers nothing about a list whose ids this city doesn't have, and with no sidebar to sit beside it, it is
      // absolutely positioned straight over the strip that does explain it.
      uiCardContainer.pageLoading.style.display = 'none';
      this.#notifyExpandedViewRendered();
    } else {
      // The stylesheet hides this notice, so it needs an explicit display value to show.
      uiCardContainer.labelsNotFound.style.display = 'block';
      uiCardContainer.pageLoading.style.display = 'none';
      this.#notifyExpandedViewRendered();
    }
  }

  /**
   * Hands a freshly rendered page over: the controls that act on it, then the expanded view's pending cross-page
   * navigation and any `?labelId=` deep link.
   *
   * This is the one place a page becomes live, and it runs exactly once per render, whichever of the opening query
   * and the viewer build finishes second. Both halves need the view to exist. The paging handlers close the
   * expanded view, and in the query-wins ordering the view isn't up yet, so the controls stay hidden and the
   * filters disabled until the handover can happen. And `restoreFromUrl()`
   * consumes the pending deep-link id on entry, so a render that skips it leaves the id set for a later render to
   * spring open — which is why every branch of `render()` calls this, empty pages included.
   */
  #notifyExpandedViewRendered() {
    if (!this.#expandedView) {
      this.#expandedViewHooksDeferred = true;
      this.#afterRapidRender();
      return;
    }
    this.#expandedViewHooksDeferred = false;
    if (this.#pageHasCards) this.#uiCardContainer.pageControl.style.display = '';
    this.#afterRapidRender();
    this.#cardFilter.enable();
    this.#expandedView.onPageCardsRendered();
    this.#expandedView.restoreFromUrl();
  }

  /** Takes every card off the page, along with whatever was still to be drawn on it. */
  #clearGrid() {
    this.#uiCardContainer.holder.replaceChildren();
    this.#swaps.clear();
    this.#appending = Promise.resolve();
    this.#forgetLastSwap();
  }

  /**
   * Refreshes the UI after each query made by user.
   */
  #refreshUI() {
    // Close expanded views (if open) and empty cards from current page. The view is absent until the opening query
    // and the viewer build have both finished (see #notifyExpandedViewRendered).
    this.#expandedView?.closeExpandedView();
    closeReasonPopover();
    this.#clearGrid();

    // Place user back at top of page.
    window.scrollTo(0, 0);

    // Indicate query is sent, loading appropriate cards.
    const ui = this.#uiCardContainer;
    ui.pageLoading.style.display = '';

    // Disable interactable UI elements while query loads.
    this.#cardFilter.disable();
    ui.labelsNotFound.style.display = 'none';
    ui.pageControl.style.display = 'none';
    if (this.#rapid) {
      clearTimeout(this.#announceTimer); // Whatever it was about to say was about the page being left.
      this.#noteHidPager = false;
      ui.rapidNote.textContent = '';
    }
  }

  getCurrentPage() {
    return this.#currentPage;
  }

  /**
   * Get the cards that form the current page.
   * @returns {Card[]} Array of cards from the current page.
   */
  getCurrentPageCards() {
    let idx = (this.#currentPage - 1) * this.getCardsPerPage();
    const cardBucket = this.#currentCards.getCards();

    const currentPageCards = [];
    while (idx < this.#currentPage * this.getCardsPerPage() && idx < cardBucket.length) {
      currentPageCards.push(cardBucket[idx]);
      idx++;
    }

    return currentPageCards;
  }

  /**
   * Returns whether the current page is the last page of queried cards.
   * @returns {boolean} True if current page is last page of cards that satisfies applied query, false otherwise.
   */
  isLastPage() {
    return this.#lastPage;
  }

  getExpandedView() {
    return this.#expandedView;
  }

  /**
   * How many cards a page holds, which depends on the mode and so has to be asked for rather than assumed.
   *
   * The single source for every consumer — this container's page math, and ExpandedView's paging and position
   * indicator. Two copies of this number disagreeing is a review queue that skips or repeats a label at each page
   * boundary, which looks like nothing at all until someone audits the results.
   *
   * @returns {number} Cards per page in the mode this container is in.
   */
  getCardsPerPage() {
    return this.#listMode ? CardContainer.#listCardsPerPage : CardContainer.#filteredCardsPerPage;
  }

  /** @returns {boolean} Whether the page is in rapid validation, where a vote swaps its card for the next (#6242). */
  isRapid() {
    return this.#rapid;
  }

  /** @returns {boolean} Whether the page is showing an explicit `?labelIds=` review list (#5444). */
  isListMode() {
    return this.#listMode;
  }

  /**
   * @returns {number} How many labels the review list actually holds, or has left in rapid validation; 0 when not in
   *     list mode.
   */
  getListSize() {
    return this.#listMode ? this.#currentCards.getSize() : 0;
  }

  /**
   * Opens a review list's card for a label by its position in the list, paging to it first if it's on another page.
   *
   * This is what a `?labelId=` deep link uses in list mode: opening the label by id instead would leave the expanded
   * view with no reference card, so prev/next would restart from the top of the list and the position indicator
   * would have nothing to count from.
   *
   * @param {number} labelId - The label to open.
   * @returns {boolean} True if the list holds that label and it is being opened.
   */
  jumpToLabel(labelId) {
    if (!this.#listMode) return false;
    const index = this.#currentCards.getCards().findIndex((card) => card.getLabelId() === labelId);
    if (index < 0) return false;

    this.#expandedView.pendingCardIndex = index;
    const page = Math.floor(index / this.getCardsPerPage()) + 1;
    if (page === this.#currentPage) {
      // This page's cards are already rendered (render() is what calls restoreFromUrl), so open it right away.
      this.#expandedView.onPageCardsRendered();
    } else {
      this.#setPage(page);
      this.updateCardsNewPage();
    }
    return true;
  }

  /**
   * Writes the review list's size into the strip, replacing the count the page was rendered with.
   *
   * The server-rendered number is how many ids were *asked for*; this is how many came back. A list that came back
   * whole just says how many labels there are; a short one says both numbers, so the gap is on screen rather than
   * only inside the unavailable disclosure.
   *
   * @param {number} shown - How many labels the list is showing.
   */
  static #renderListCount(shown) {
    const countEl = document.getElementById('gallery-list-count');
    const requested = Number(countEl.dataset.requested);
    countEl.textContent = shown < requested
      ? i18next.t('gallery:list-count-partial', { shown, count: requested })
      : i18next.t('gallery:list-count', { count: shown });
  }

  /** Writes how much of a review list is left to vote on into the strip (#6242); the filtered Gallery has no strip. */
  #renderRemaining() {
    if (!this.#listMode) return;
    const left = this.#currentCards.getCards().filter((card) => this.#isInPlay(card)).length;
    document.getElementById('gallery-list-count').textContent
      = i18next.t('gallery:rapid-list-remaining', { left, count: this.#listTotal });
  }

  /**
   * Restates the truncation notice the page was rendered with, in the language the rest of the panel is now in.
   *
   * Both numbers come off the element the server wrote them onto — how many ids were dropped, and the cap that
   * dropped them — so the limit is never a frontend literal. A list that fits the cap renders no such element.
   * (The strip's other lines are static text and localize themselves through `data-i18n`.)
   */
  static #renderListTruncated() {
    const truncatedEl = document.getElementById('gallery-list-truncated');
    if (!truncatedEl) return;
    const dropped = Number(truncatedEl.dataset.dropped);
    const max = Number(truncatedEl.dataset.max);
    truncatedEl.textContent = i18next.t('gallery:list-truncated', { count: dropped, max });
  }

  /** Tells the reviewer the list could not be loaded, rather than letting a failed request read as an empty queue. */
  static #showListError() {
    document.getElementById('gallery-list-error').hidden = false;
  }

  /**
   * Fills the strip's unavailable disclosure, so a short list reads as explained rather than broken.
   *
   * Behind a disclosure rather than inline: the usual case is that every id came back, and a reviewer who needs to
   * chase the ones that didn't is the only one who wants a few hundred numbers on screen.
   *
   * @param {number[]|undefined} labelIds - The unavailable ids, in the order they were requested.
   */
  static #renderUnavailableIds(labelIds) {
    const disclosure = document.getElementById('gallery-list-unavailable');
    const list = disclosure.querySelector('.gallery-list-bar__ids');
    const summary = disclosure.querySelector('summary');
    if (!labelIds || labelIds.length === 0) {
      disclosure.hidden = true;
      return;
    }
    summary.textContent = i18next.t('gallery:list-unavailable', { count: labelIds.length });
    list.replaceChildren(...labelIds.map((labelId) => {
      const item = document.createElement('li');
      item.textContent = `#${labelId}`;
      return item;
    }));
    disclosure.hidden = false;
  }

  // ───────────────────────────────────────────────────────────────────
  // Rapid validation (#6242): a vote swaps its card for the next one
  // ───────────────────────────────────────────────────────────────────

  /**
   * @param {Card} card
   * @returns {boolean} Whether the viewer has voted on the card's label.
   */
  static #isVoted(card) {
    return (card.getProperty('user_validation') ?? null) !== null;
  }

  /**
   * @param {Card} card
   * @returns {boolean} Whether the card belongs in the list: the viewer can still vote on it, or is taking a vote back.
   */
  #isInPlay(card) {
    return this.#undoing.has(card) || (!CardContainer.#isVoted(card) && !card.getProperty('from_current_user'));
  }

  /**
   * @param {Card} card
   * @returns {boolean} Whether the card has a place in the list: it is in play, or its vote is held for its reason.
   */
  #isUnfinished(card) {
    return this.#isInPlay(card) || card.validationMenu.isHeld();
  }

  /**
   * @param {Card} card
   * @returns {boolean} Whether a voted card is ready to leave: its vote isn't being taken back, nor held.
   */
  #maySettle(card) {
    return CardContainer.#isVoted(card) && !this.#undoing.has(card) && !card.validationMenu.isHeld();
  }

  /** @returns {boolean} Whether the expanded view is open, over a grid that therefore holds still. */
  #isFrozen() {
    return this.#expandedView?.open === true;
  }

  /** @returns {number} The index just past the current page, where the cards waiting their turn start. */
  #pageEnd() {
    return this.#currentPage * this.getCardsPerPage();
  }

  /** @returns {boolean} Whether asking the server for more labels could bring any. */
  #moreMayCome() {
    return !this.#listMode && !this.#serverDry;
  }

  /**
   * Replaces a card as soon as its vote lands. Not while the expanded view is open: the grid behind it holds still, and
   * closing the view settles whatever was voted on in it, an admin's delete included, since that files a Disagree.
   * @param {Card} card
   */
  #onUserValidationChange(card) {
    if (!this.#rapid) return;
    if (!CardContainer.#isVoted(card)) {
      // A card waiting for its replacement can still be opened, and its vote taken back there.
      card.validationMenu.unretire();
      if (card === this.#lastVoted) this.#forgetLastSwap();
      this.#renderRemaining();
      return;
    }
    if (this.#isFrozen()) return;
    this.#settleGridVote(card);
  }

  /**
   * Replaces a card whose vote was held for its reason, now that it is let go. If another vote was cast meanwhile, Undo
   * stays with that one.
   * @param {Card} card
   */
  #onVoteReleased(card) {
    if (this.#isFrozen()) return;
    this.#settleCard(card);
    this.#updateUndo();
    this.#leaveEmptyPage();
  }

  /**
   * Settles the latest vote in the grid, the one Undo is for; one held for its reason settles when it is let go.
   * @param {Card} card
   */
  #settleGridVote(card) {
    // A vote that was still on its way when the cards were reloaded has nothing to settle.
    if (this.#currentCards.indexOf(card) < 0) return;
    this.#forgetLastSwap();
    this.#lastVoted = card;
    this.#settleCard(card);
    this.#updateUndo();
    this.#renderRemaining();
    this.#leaveEmptyPage();
  }

  /**
   * Takes a voted card out of the list and, when it is on the page, off the screen: the next card takes its place, or
   * its cell is left empty once there are none. While more may still come from the server it stays and waits, a failed
   * fetch included: that says nothing about whether there is more, so the next vote asks again.
   *
   * No other card on the page moves. The list changes before this returns, so of two votes landing together each takes
   * a different replacement; only the drawing waits, for the image and the animation.
   *
   * @param {Card} voted
   * @returns {number} The index on the current page that got a new card, or -1.
   */
  #settleCard(voted) {
    const cards = this.#currentCards;
    const index = cards.indexOf(voted);
    if (index < 0 || !this.#maySettle(voted)) return -1;

    voted.validationMenu.retire();
    const end = this.#pageEnd();
    if (index >= end) {
      cards.removeAt(index);
      this.#listChanged();
      return -1;
    }

    const next = this.#takeNext();
    if (!next && this.#moreMayCome()) {
      this.#fetchInBackground();
      this.#listChanged();
      return -1;
    }

    const nextOrder = next ? this.#fetchOrder.get(next.getLabelId()) : undefined;
    if (next) {
      cards.setAt(index, next);
      // A page turn rebuilds the filtered list in fetch order, which has to come out as the list now stands.
      this.#fetchOrder.set(next.getLabelId(), this.#fetchOrder.get(voted.getLabelId()));
    } else {
      cards.removeAt(index);
      // Undo would put its replacement back beyond a page that is now short, so on the page, where nothing draws it.
      if (this.#lastSwap?.next) this.#forgetLastSwap();
    }
    this.#listChanged();

    const onPage = index >= end - this.getCardsPerPage();
    if (!this.#turning) this.#drawSettled(voted, next, { index, nextOrder, onPage });
    return next && onPage ? index : -1;
  }

  /**
   * Shows on screen what #settleCard did to the list.
   * @param {Card} voted
   * @param {?Card} next - Its replacement, if there was one.
   * @param {object} settled
   * @param {number} settled.index - Where the voted card was in the list.
   * @param {number|undefined} settled.nextOrder - Where `next` came in the fetch order.
   * @param {boolean} settled.onPage - Whether that is on the current page.
   */
  #drawSettled(voted, next, { index, nextOrder, onPage }) {
    if (!onPage) {
      // A vote that landed after its page was left. A replacement filled its place out of sight; with none left, every
      // later card moved up one, the ones on this page included.
      if (!next) this.render();
      return;
    }
    this.#tracker.push('RapidCardReplace', null, {
      labelId: voted.getLabelId(), nextLabelId: next?.getLabelId() ?? 'none',
    });
    const el = this.#cellOf(voted);
    if (!el) {
      // The page is still waiting for its images, so it is drawn again from the list, without the voted card.
      this.render();
      return;
    }
    const vote = voted.getProperty('user_validation');
    // From here rather than from the click, so a vote whose card had to wait for a fetch can be taken back too.
    if (voted === this.#lastVoted && !this.#isFrozen()) {
      this.#lastSwap = { voted, vote, index, next, nextOrder };
      this.#updateUndo();
    }
    if (next) this.#swapIn(el, next, vote);
    else this.#leaveHole(el);
  }

  /**
   * @param {Card} card
   * @returns {?HTMLElement} What stands in the card's cell: its own element, or that of the card it is replacing until
   *     its image is ready. Null when it isn't on the page at all.
   */
  #cellOf(card) {
    if (card.getElement().isConnected) return card.getElement();
    for (const [el, swap] of this.#swaps) if (swap.next === card) return el;
    return null;
  }

  /**
   * Takes the first card beyond the page that can still be voted on out of the list, dropping any voted ones before it
   * (a label opened by id can be voted on before its turn). A card whose vote is still being taken back, or is held,
   * comes last, but does come: left behind, it would move up onto the page's list without being drawn.
   * @returns {?Card} Null when no such card is loaded.
   */
  #takeNext() {
    const cards = this.#currentCards;
    let index = this.#pageEnd();
    let lastResort = -1;
    while (index < cards.getSize()) {
      const card = cards.getCardByIndex(index);
      if (this.#undoing.has(card) || card.validationMenu.isHeld()) {
        if (lastResort < 0) lastResort = index;
        index += 1;
      } else if (CardContainer.#isVoted(card)) {
        cards.removeAt(index);
      } else {
        return cards.removeAt(index);
      }
    }
    return lastResort < 0 ? null : cards.removeAt(lastResort);
  }

  /**
   * Settles every voted card in the list.
   * @returns {number} The lowest index on the current page that got a new card, or -1.
   */
  #settle() {
    const refilled = this.#currentCards.getCards()
      .filter((card) => CardContainer.#isVoted(card))
      .map((card) => this.#settleCard(card))
      .filter((index) => index >= 0);
    return refilled.length > 0 ? Math.min(...refilled) : -1;
  }

  /**
   * Replaces the cards voted on in the expanded view, for that view to call as it closes or comes to the page's end.
   * @returns {number} The lowest index on the current page that got a new card, or -1.
   */
  settleVotedCards() {
    if (!this.#rapid) return -1;
    const refilled = this.#settle();
    this.#renderRemaining(); // For a vote still held while its reason is saved, which doesn't settle yet.
    this.#leaveEmptyPage();
    this.#updateNote(); // A vote taken back in the view leaves nothing to settle, but may have been the last one.
    return refilled;
  }

  /** Settles the voted cards of a page about to be left. Nothing is drawn, since the page turn redraws it all. */
  #settleBeforeTurn() {
    this.#startTurn();
    if (this.#rapid) this.#settle();
  }

  /** Stops drawing until the coming render, and lets go of a vote held for its reason, whose pop-up goes too. */
  #startTurn() {
    if (!this.#rapid) return;
    this.#turning = true;
    closeReasonPopover();
  }

  /** Turns back a page when settling has left the current one with nothing on it. */
  #leaveEmptyPage() {
    if (this.#turning || this.#isFrozen()) return;
    if (this.#currentPage <= 1 || this.getCurrentPageCards().length > 0) return;
    this.#setPage(this.#currentPage - 1);
    this.updateCardsNewPage();
  }

  /** Brings everything that reads the list up to date with it, and keeps the cards beyond the page coming. */
  #listChanged() {
    this.#updateLastPage();
    this.#renderRemaining();
    this.#updateNote();
    this.#preloadAhead();
    this.#topUpIfLow();
  }

  /** Works out whether there is a next page to turn to. */
  #updateLastPage() {
    this.#lastPage = this.#currentCards.getSize() <= this.#pageEnd();
    this.#uiCardContainer.nextPage.disabled = this.#lastPage;
    this.#expandedView?.updatePagingArrows?.();
  }

  /** Loads the images of the first few cards beyond the page, so a replacement is ready when its turn comes. */
  #preloadAhead() {
    const end = this.#pageEnd();
    this.#currentCards.getCards().slice(end, end + CardContainer.#PRELOAD_AHEAD).forEach((card) => card.loadImage());
  }

  /** What rapid validation does once a page has been rendered, empty or not. */
  #afterRapidRender() {
    if (!this.#rapid) return;
    this.#updateNote();
    this.#preloadAhead();
    this.#topUpIfLow();
  }

  // ── Drawing ─────────────────────────────────────────────────────────

  /**
   * Fades a voted card out and its replacement, once its image is ready, in at the same place. The cell is this swap's
   * only until something newer happens to it, which #swaps records: another swap, an Undo, or the page being redrawn.
   * @param {HTMLElement} el - What stands in the cell.
   * @param {Card} next
   * @param {'Agree'|'Disagree'|'Unsure'} vote - The vote just cast, whose button takes the focus on the replacement.
   */
  async #swapIn(el, next, vote) {
    const swap = { next };
    this.#swaps.set(el, swap);
    await Promise.all([next.loadImage(), this.#exit(el)]);
    if (this.#swaps.get(el) !== swap) return;
    this.#swaps.delete(el);

    const hadFocus = el.contains(document.activeElement);
    el.replaceWith(next.getElement());
    this.#welcome(next);
    next.validationMenu.holdVotes(CardContainer.#ENTER_GUARD_MS);
    if (hadFocus) next.validationMenu.focusOption(vote);
    this.#announce(i18next.t('gallery:rapid-next', { labelType: util.misc.labelTypeName(next.getLabelType()) }));
  }

  /**
   * Fades a voted card out with nothing left to replace it. Its cell keeps its size, so the cards after it stay put.
   * @param {HTMLElement} el - What stands in the cell.
   */
  async #leaveHole(el) {
    const swap = { next: null };
    this.#swaps.set(el, swap);
    await this.#exit(el);
    if (this.#swaps.get(el) !== swap) return;
    this.#swaps.delete(el);

    const hadFocus = el.contains(document.activeElement);
    el.classList.replace('gallery-card--leaving', 'gallery-card--gone');
    el.toggleAttribute('inert', true);
    if (hadFocus) this.#focusNear(el);
  }

  /**
   * Fades in a card that was just attached to a page already on screen.
   * @param {Card} card
   */
  #welcome(card) {
    card.afterAttach();
    this.#expandedView?.dimArrivals?.();
    const el = card.getElement();
    el.classList.add('gallery-card--entering');
    CardContainer.#animationEnd(el, CardContainer.#ENTER_MS)
      .then(() => el.classList.remove('gallery-card--entering'));
  }

  /**
   * @param {HTMLElement} el - A voted card's element, which starts to fade.
   * @returns {Promise<void>} Resolves once it has; at once for a viewer who asked for less motion.
   */
  #exit(el) {
    el.classList.add('gallery-card--leaving');
    if (window.matchMedia?.('(prefers-reduced-motion: reduce)').matches) return Promise.resolve();
    return CardContainer.#animationEnd(el, CardContainer.#EXIT_MS);
  }

  /**
   * @param {HTMLElement} el
   * @param {number} ms - How long the animation just started on it runs.
   * @returns {Promise<void>} Resolves when it ends, or when it should have (a hidden tab may never say).
   */
  static #animationEnd(el, ms) {
    return new Promise((resolve) => {
      const onEnd = (e) => {
        if (e.target !== el) return; // A child's own animation, bubbling.
        el.removeEventListener('animationend', onEnd);
        resolve();
      };
      el.addEventListener('animationend', onEnd);
      setTimeout(() => {
        el.removeEventListener('animationend', onEnd);
        resolve();
      }, ms + CardContainer.#ANIMATION_SLACK_MS);
    });
  }

  /**
   * Moves focus off a card that is gone: to the next card on the page, else the one before it, else the note.
   * @param {HTMLElement} el - The gone card's element.
   */
  #focusNear(el) {
    const cells = [...this.#uiCardContainer.holder.children];
    const at = cells.indexOf(el);
    const page = this.getCurrentPageCards();
    const near = [...cells.slice(at + 1), ...cells.slice(0, at).reverse()]
      .map((cell) => page.find((card) => card.getElement() === cell))
      .find((card) => card !== undefined);
    if (near) near.validationMenu.focusOption();
    else this.#uiCardContainer.rapidNote.focus();
  }

  /**
   * Tells a screen reader about a change that is plain to see. The region is emptied first and written a moment later,
   * because writing the words it already holds is no change to it, and a run of one label type repeats them every vote.
   * @param {string} text
   */
  #announce(text) {
    const region = this.#uiCardContainer.rapidStatus;
    region.textContent = '';
    clearTimeout(this.#announceTimer);
    this.#announceTimer = setTimeout(() => {
      region.textContent = text;
    }, CardContainer.#ANNOUNCE_DELAY_MS);
  }

  // ── Fetching more ───────────────────────────────────────────────────

  /** Drops what is known about, and being fetched for, the filters and order that applied until now. */
  #startGeneration() {
    this.#generation += 1;
    this.#inFlight = null;
    this.#serverDry = false;
    this.#loadError = false;
    this.#retried = false;
    this.#cancelRetry();
  }

  /** Calls off the pending retry, if there is one. */
  #cancelRetry() {
    clearTimeout(this.#retryTimer);
    this.#retryTimer = null;
  }

  /**
   * Asks for two more pages of labels, or joins the request already out for them. One at a time, because each one tells
   * the server what is already loaded: two at once would bring the same labels twice.
   * @returns {Promise<?LabelFetch>} As fetchLabels; what came back is in the list, or the state, by then.
   */
  #fetchMore() {
    if (this.#inFlight) return this.#inFlight;
    this.#cancelRetry();
    const generation = this.#generation;
    const filters = this.#currentFilters();
    this.#inFlight = this.fetchLabels(
      filters.types,
      this.getCardsPerPage() * 2,
      filters.valOptions,
      Array.from(this.#loadedLabelIds),
      this.#params.initialFilters.regionIds,
      filters.severities,
      filters.tagsByType,
      this.#params.initialFilters.aiValidationOptions,
      undefined,
      filters.sort,
      filters.source,
      filters.includeLowQuality,
    ).then((result) => {
      if (generation === this.#generation) {
        this.#inFlight = null;
        this.#land(result, filters);
      }
      return result;
    });
    return this.#inFlight;
  }

  /** Fetches more unless a failed fetch is about to be retried anyway. */
  #fetchInBackground() {
    if (this.#retryTimer === null) this.#fetchMore();
  }

  /** Fetches more once less than a page of cards is waiting beyond this one. */
  #topUpIfLow() {
    // After an error only a person's next vote or page turn asks again.
    if (this.#turning || !this.#moreMayCome() || this.#loadError) return;
    // The server reads no types as every type.
    if (this.#currentFilters().types.length === 0) return;
    if (this.#currentCards.getSize() - this.#pageEnd() < this.getCardsPerPage()) this.#fetchInBackground();
  }

  /**
   * Notes what a filtered fetch says about whether there is more to come.
   * @param {?LabelFetch} result
   */
  #recordFetch(result) {
    if (result === null) {
      if (this.#currentCards.getSize() === 0) this.#loadError = true;
      return;
    }
    this.#serverDry = result.received === 0;
    this.#loadError = false;
    this.#retried = false;
  }

  /**
   * Takes in a fetch for more cards. A page turn waiting on it collects the cards itself.
   * @param {?LabelFetch} result
   * @param {CardFilters} filters - What it was fetched for.
   */
  #land(result, filters) {
    this.#recordFetch(result);
    if (this.#turning) return;
    if (result !== null) {
      this.#ingest(filters);
      return;
    }
    // Voted cards sit on the page waiting for this. One more try, then say so; they stay where they are.
    if (this.getCurrentPageCards().some((card) => this.#maySettle(card))) {
      if (this.#retried) {
        this.#loadError = true;
      } else {
        this.#retried = true;
        this.#retryTimer = setTimeout(() => {
          this.#retryTimer = null;
          this.#fetchMore();
        }, CardContainer.#TOP_UP_RETRY_MS);
      }
    }
    this.#updateNote();
  }

  /**
   * Adds the cards a fetch brought to the end of the list. Added rather than the list rebuilt: a rebuild would drop
   * the voted cards still waiting, and shift the indices an open expanded view is counting on.
   * @param {CardFilters} filters
   */
  #ingest(filters) {
    const cards = this.#currentCards;
    const before = cards.getSize();
    const have = new Set(cards.getCards());
    this.#collectCurrentCards(filters).getCards().filter((card) => !have.has(card)).forEach((card) => cards.push(card));
    const arrivals = cards.getCards().slice(before, this.#pageEnd());

    this.#listChanged();
    if (!this.#isFrozen()) this.#settle();
    // The page was short, so some of these belong on it.
    if (arrivals.length > 0) {
      if (this.#pageHasCards && !this.#renderPending) this.#append(arrivals);
      else this.render();
    }
    this.#leaveEmptyPage();
  }

  /**
   * Adds cards to the end of a page that is already on screen, once their images are ready. Batches go on in the order
   * they came, since a later one going first would have its cards pushed along when the earlier one landed.
   * @param {Card[]} arrivals
   * @returns {Promise<void>} Resolves once they are on, or the page has been redrawn without them.
   */
  #append(arrivals) {
    const token = this.#renderToken;
    this.#appending = Promise.all([this.#appending, ...arrivals.map((card) => card.loadImage())]).then(() => {
      if (token !== this.#renderToken || this.#turning) return;
      const page = this.getCurrentPageCards();
      arrivals.filter((card) => page.includes(card) && !card.getElement().isConnected).forEach((card) => {
        this.#uiCardContainer.holder.append(card.getElement());
        this.#welcome(card);
      });
    });
    return this.#appending;
  }

  /**
   * Loads and renders the page just turned to, fetching until it is full and a next one is known to exist, the server
   * has no more, or a fetch fails.
   */
  async #turnRapidPage() {
    const turn = ++this.#turnCount;
    this.#turning = true;
    if (!this.#listMode) {
      const filters = this.#currentFilters();
      const fetchable = filters.types.length > 0;
      let failed = false;
      this.#currentCards = this.#collectCurrentCards(filters);
      while (fetchable && this.#currentCards.getSize() <= this.#pageEnd() && !this.#serverDry && !failed) {
        failed = await this.#fetchMore() === null;
        if (turn !== this.#turnCount) return;
        this.#currentCards = this.#collectCurrentCards(filters);
      }
    }
    // Settling the page being left can pull every card of this one onto it.
    while (this.#currentPage > 1 && this.getCurrentPageCards().length === 0) this.#setPage(this.#currentPage - 1);
    this.#turning = false;
    this.#updateLastPage();
    this.#renderRemaining();
    this.render();
  }

  // ── The note, and Undo ──────────────────────────────────────────────

  /**
   * @returns {?('error'|'done')} What the note has to say: that more labels couldn't be fetched, or that the viewer
   *     has voted on everything there was. Null for the rest, an empty result that never held a label included.
   */
  #noteState() {
    if (this.#loadError) return 'error';
    if (this.#currentCards.getCards().some((card) => this.#isUnfinished(card))) return null;
    const allSeen = this.#listMode
      ? this.#listTotal > 0
      : this.#serverDry && this.#currentFilters().types.length > 0;
    return allSeen ? 'done' : null;
  }

  /**
   * Writes the note, or takes it back: undoing the very last vote brings the page and its paging control back.
   * Waits while the expanded view is open or a page is being turned; both bring it up to date afterwards.
   */
  #updateNote() {
    if (!this.#rapid || this.#turning || this.#isFrozen()) return;
    const ui = this.#uiCardContainer;
    const state = this.#noteState();
    const text = state ? i18next.t(state === 'done' ? 'gallery:rapid-done' : 'gallery:list-error') : '';
    if (ui.rapidNote.textContent !== text) {
      ui.rapidNote.textContent = text;
      if (text) this.#announce(text);
    }
    // "No matches" answers a search that found nothing, which neither of these is.
    if (state) ui.labelsNotFound.style.display = 'none';
    if (state === 'done' && ui.pageControl.style.display !== 'none') {
      ui.pageControl.style.display = 'none';
      this.#noteHidPager = true;
    } else if (state !== 'done' && this.#noteHidPager) {
      ui.pageControl.style.display = '';
      this.#noteHidPager = false;
    }
  }

  /** For the expanded view to call when it opens on a card: a vote cast in the grid can't be undone from behind it. */
  onExpandedViewOpened() {
    this.#forgetLastSwap();
  }

  /** Withdraws the offer to undo the last vote, whose card the page has moved on from. */
  #forgetLastSwap() {
    this.#lastSwap = null;
    this.#lastVoted = null;
    this.#updateUndo();
  }

  /** Offers Undo when there is a swap to take back, or a held vote, which is the last one cast. */
  #updateUndo() {
    if (!this.#rapid) return;
    this.#uiCardContainer.rapidUndo.disabled = !this.#lastSwap && !this.#lastVoted?.validationMenu.isHeld();
  }

  /** Clears the last vote while it is still held for its reason. The card never left, so only the vote goes. */
  async #undoHeldVote() {
    const card = this.#lastVoted;
    this.#tracker.push('RapidUndoClick', null, { labelId: card.getLabelId() });
    card.validationMenu.focusOption(card.getProperty('user_validation'));
    const res = await card.validationMenu.clearVote();
    if (res?.ok) this.#announce(i18next.t('gallery:rapid-undone'));
  }

  /**
   * Puts the last voted card back where it was, its replacement back at the head of the queue, and clears the vote.
   * The card goes back first because clearing a vote measures it. If the clear fails it is still voted, so it leaves
   * again.
   */
  async #undoLastVote() {
    if (!this.#lastSwap) {
      if (this.#lastVoted?.validationMenu.isHeld()) await this.#undoHeldVote();
      return;
    }
    const { voted, vote, index, next, nextOrder } = this.#lastSwap;
    this.#forgetLastSwap();
    this.#undoing.add(voted);
    this.#tracker.push('RapidUndoClick', null, { labelId: voted.getLabelId() });

    const el = voted.getElement();
    if (next) {
      this.#currentCards.setAt(index, voted);
      this.#currentCards.insertAt(this.#pageEnd(), next);
      this.#fetchOrder.set(next.getLabelId(), nextOrder);
      // Not attached yet when the swap is still waiting; the swap is called off below.
      if (next.getElement().isConnected) next.getElement().replaceWith(el);
    } else {
      this.#currentCards.insertAt(index, voted);
    }
    this.#swaps.delete(el);
    el.classList.remove('gallery-card--leaving', 'gallery-card--gone');
    el.toggleAttribute('inert', false);
    voted.afterAttach();
    voted.validationMenu.unretire();
    voted.validationMenu.focusOption(vote);
    this.#listChanged();

    const res = await voted.validationMenu.clearVote();
    this.#undoing.delete(voted);
    if (res?.ok) {
      this.#announce(i18next.t('gallery:rapid-undone'));
      this.#listChanged();
    } else if (!this.#isFrozen()) {
      this.#settleGridVote(voted);
    }
  }
}
