/**
 * Rapid validation (`/gallery?rapidValidation=true`, #6242): a vote takes its card out of the grid and puts the next
 * one in the same place, moving no other card. CardContainer builds this only when the page asks for it.
 *
 * CardContainer keeps the cards, the paging and the rendering of a page. This keeps what a vote adds to that: which
 * cards are still to be voted on, the swaps being drawn, the vote Undo would take back, and the fetching of more labels
 * while the viewer works. The container's list holds the cards still to be voted on, and the ones on screen are always
 * the page's slice of it, in order.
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

import i18next from 'i18next';
import { util } from '../../common/utilities.js';
import { closeReasonPopover } from '../../common/ReasonPopover.js';
import '../../common/utilitiesSidewalk.js';
/** @typedef {import('./Card.js').Card} Card */
/** @typedef {import('./CardBucket.js').CardBucket} CardBucket */
/** @typedef {import('./CardContainer.js').CardContainer} CardContainer */
/** @typedef {import('./CardContainer.js').CardContainerUi} CardContainerUi */
/** @typedef {import('./CardContainer.js').CardFilters} CardFilters */
/** @typedef {import('./CardContainer.js').LabelFetch} LabelFetch */
/** @typedef {import('../data/Tracker.js').Tracker} Tracker */

export class RapidValidation {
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

  /** @type {CardContainer} */
  #grid;
  #ui;
  #tracker;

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

  // The page's cards are on screen, not being loaded for a render or about to be.
  #drawn = false;

  // Counts the times the grid was emptied, so cards waiting to be added to it give way.
  #clears = 0;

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
   * @param {CardContainer} grid - Keeps the cards and draws the pages.
   * @param {CardContainerUi} ui
   * @param {Tracker} tracker
   */
  constructor(grid, ui, tracker) {
    this.#grid = grid;
    this.#ui = ui;
    this.#tracker = tracker;
    ui.rapidUndo.textContent = i18next.t('gallery:rapid-undo');
    ui.rapidUndo.addEventListener('click', () => this.#undoLastVote());
  }

  /** @returns {CardBucket} The cards still to be voted on. */
  get #cards() {
    return this.#grid.getCurrentCards();
  }

  /**
   * Takes in what the opening query came back with, once its cards are in the list.
   * @param {?LabelFetch} result
   */
  onOpened(result) {
    if (this.#grid.isListMode()) {
      this.#listTotal = result.newCards.length;
      this.#renderRemaining();
    } else {
      this.#recordFetch(result);
    }
  }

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
    return this.#undoing.has(card) || (!RapidValidation.#isVoted(card) && !card.getProperty('from_current_user'));
  }

  /**
   * @param {Card} card
   * @returns {boolean} Whether the card has a place in the list: it is in play, or its vote is held for its reason.
   */
  #isUnfinished(card) {
    return this.#isInPlay(card) || card.validationMenu.isHeld();
  }

  /**
   * @param {Card[]} cards
   * @returns {Card[]} The ones that have a place in the list.
   */
  unfinished(cards) {
    return cards.filter((card) => this.#isUnfinished(card));
  }

  /**
   * @param {Card} card
   * @returns {boolean} Whether a voted card is ready to leave: its vote isn't being taken back, nor held.
   */
  #maySettle(card) {
    return RapidValidation.#isVoted(card) && !this.#undoing.has(card) && !card.validationMenu.isHeld();
  }

  /** @returns {boolean} Whether the expanded view is open, over a grid that therefore holds still. */
  #isFrozen() {
    return this.#grid.getExpandedView()?.open === true;
  }

  /** @returns {number} The index just past the current page, where the cards waiting their turn start. */
  #pageEnd() {
    return this.#grid.getCurrentPage() * this.#grid.getCardsPerPage();
  }

  /** @returns {boolean} Whether asking the server for more labels could bring any. */
  #moreMayCome() {
    return !this.#grid.isListMode() && !this.#serverDry;
  }

  /**
   * Replaces a card as soon as its vote lands. Not while the expanded view is open: the grid behind it holds still, and
   * closing the view settles whatever was voted on in it, an admin's delete included, since that files a Disagree.
   * @param {Card} card
   */
  onUserValidationChange(card) {
    if (!RapidValidation.#isVoted(card)) {
      // A card waiting for its replacement can still be opened, and its vote taken back there.
      card.validationMenu.unretire();
      if (card === this.#lastVoted) this.forgetLastVote();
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
  onVoteReleased(card) {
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
    if (this.#cards.indexOf(card) < 0) return;
    this.forgetLastVote();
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
    const cards = this.#cards;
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

    const order = this.#grid.getFetchOrder();
    const nextOrder = next ? order.get(next.getLabelId()) : undefined;
    if (next) {
      cards.setAt(index, next);
      // A page turn rebuilds the filtered list in fetch order, which has to come out as the list now stands.
      order.set(next.getLabelId(), order.get(voted.getLabelId()));
    } else {
      cards.removeAt(index);
      // Undo would put its replacement back beyond a page that is now short, so on the page, where nothing draws it.
      if (this.#lastSwap?.next) this.forgetLastVote();
    }
    this.#listChanged();

    const onPage = index >= end - this.#grid.getCardsPerPage();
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
      if (!next) this.#grid.render();
      return;
    }
    this.#tracker.push('RapidCardReplace', null, {
      labelId: voted.getLabelId(), nextLabelId: next?.getLabelId() ?? 'none',
    });
    const el = this.#cellOf(voted);
    if (!el) {
      // The page is still waiting for its images, so it is drawn again from the list, without the voted card.
      this.#grid.render();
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
    const cards = this.#cards;
    let index = this.#pageEnd();
    let lastResort = -1;
    while (index < cards.getSize()) {
      const card = cards.getCardByIndex(index);
      if (this.#undoing.has(card) || card.validationMenu.isHeld()) {
        if (lastResort < 0) lastResort = index;
        index += 1;
      } else if (RapidValidation.#isVoted(card)) {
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
    const refilled = this.#cards.getCards()
      .filter((card) => RapidValidation.#isVoted(card))
      .map((card) => this.#settleCard(card))
      .filter((index) => index >= 0);
    return refilled.length > 0 ? Math.min(...refilled) : -1;
  }

  /**
   * Replaces the cards voted on in the expanded view, for that view to call as it closes or comes to the page's end.
   * @returns {number} The lowest index on the current page that got a new card, or -1.
   */
  settleVotedCards() {
    const refilled = this.#settle();
    this.#renderRemaining(); // For a vote still held while its reason is saved, which doesn't settle yet.
    this.#leaveEmptyPage();
    this.#updateNote(); // A vote taken back in the view leaves nothing to settle, but may have been the last one.
    return refilled;
  }

  /** Settles the voted cards of a page about to be left. Nothing is drawn, since the page turn redraws it all. */
  leavePage() {
    this.startTurn();
    this.#settle();
  }

  /** Stops drawing until the coming render, and lets go of a vote held for its reason, whose pop-up goes too. */
  startTurn() {
    this.#turning = true;
    closeReasonPopover();
  }

  /** Turns back a page when settling has left the current one with nothing on it. */
  #leaveEmptyPage() {
    if (this.#turning || this.#isFrozen()) return;
    if (this.#grid.getCurrentPage() <= 1 || this.#grid.getCurrentPageCards().length > 0) return;
    this.#grid.setPage(this.#grid.getCurrentPage() - 1);
    this.#grid.updateCardsNewPage();
  }

  /** Brings everything that reads the list up to date with it, and keeps the cards beyond the page coming. */
  #listChanged() {
    this.#updateLastPage();
    this.#renderRemaining();
    this.#updateNote();
    this.#preloadAhead();
    this.#topUpIfLow();
  }

  /** Writes how much of a review list is left to vote on into the strip (#6242); the filtered Gallery has no strip. */
  #renderRemaining() {
    if (!this.#grid.isListMode()) return;
    const left = this.#cards.getCards().filter((card) => this.#isInPlay(card)).length;
    document.getElementById('gallery-list-count').textContent
      = i18next.t('gallery:rapid-list-remaining', { left, count: this.#listTotal });
  }

  /** Works out whether there is a next page to turn to. */
  #updateLastPage() {
    this.#grid.setLastPage(this.#cards.getSize() <= this.#pageEnd());
    this.#grid.getExpandedView()?.updatePagingArrows?.();
  }

  /** Loads the images of the first few cards beyond the page, so a replacement is ready when its turn comes. */
  #preloadAhead() {
    const end = this.#pageEnd();
    this.#cards.getCards().slice(end, end + RapidValidation.#PRELOAD_AHEAD).forEach((card) => card.loadImage());
  }

  /**
   * What follows once a page has been rendered.
   * @param {boolean} hasCards - Whether there are any cards on it.
   */
  onRendered(hasCards) {
    this.#drawn = hasCards;
    this.#updateNote();
    this.#preloadAhead();
    this.#topUpIfLow();
  }

  /** Drops whatever was still to be drawn on the page, whose cards have just been taken off it. */
  onGridCleared() {
    this.#drawn = false;
    this.#swaps.clear();
    this.#appending = Promise.resolve();
    this.#clears += 1;
    this.forgetLastVote();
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
    next.validationMenu.holdVotes(RapidValidation.#ENTER_GUARD_MS);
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
    this.#grid.getExpandedView()?.dimArrivals?.();
    const el = card.getElement();
    el.classList.add('gallery-card--entering');
    RapidValidation.#animationEnd(el, RapidValidation.#ENTER_MS)
      .then(() => el.classList.remove('gallery-card--entering'));
  }

  /**
   * @param {HTMLElement} el - A voted card's element, which starts to fade.
   * @returns {Promise<void>} Resolves once it has; at once for a viewer who asked for less motion.
   */
  #exit(el) {
    el.classList.add('gallery-card--leaving');
    if (window.matchMedia?.('(prefers-reduced-motion: reduce)').matches) return Promise.resolve();
    return RapidValidation.#animationEnd(el, RapidValidation.#EXIT_MS);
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
      }, ms + RapidValidation.#ANIMATION_SLACK_MS);
    });
  }

  /**
   * Moves focus off a card that is gone: to the next card on the page, else the one before it, else the note.
   * @param {HTMLElement} el - The gone card's element.
   */
  #focusNear(el) {
    const cells = [...this.#ui.holder.children];
    const at = cells.indexOf(el);
    const page = this.#grid.getCurrentPageCards();
    const near = [...cells.slice(at + 1), ...cells.slice(0, at).reverse()]
      .map((cell) => page.find((card) => card.getElement() === cell))
      .find((card) => card !== undefined);
    if (near) near.validationMenu.focusOption();
    else this.#ui.rapidNote.focus();
  }

  /**
   * Tells a screen reader about a change that is plain to see. The region is emptied first and written a moment later,
   * because writing the words it already holds is no change to it, and a run of one label type repeats them every vote.
   * @param {string} text
   */
  #announce(text) {
    const region = this.#ui.rapidStatus;
    region.textContent = '';
    clearTimeout(this.#announceTimer);
    this.#announceTimer = setTimeout(() => {
      region.textContent = text;
    }, RapidValidation.#ANNOUNCE_DELAY_MS);
  }

  // ── Fetching more ───────────────────────────────────────────────────

  /** Drops what is known about, and being fetched for, the filters and order that applied until now. */
  onFiltersChanged() {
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
    const filters = this.#grid.currentFilters();
    const request = this.#grid.fetchMoreLabels(filters).then((result) => {
      if (this.#inFlight === request) { // Else the filters changed meanwhile.
        this.#inFlight = null;
        this.#land(result, filters);
      }
      return result;
    });
    this.#inFlight = request;
    return request;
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
    if (this.#grid.currentFilters().types.length === 0) return;
    if (this.#cards.getSize() - this.#pageEnd() < this.#grid.getCardsPerPage()) this.#fetchInBackground();
  }

  /**
   * Notes what a filtered fetch says about whether there is more to come.
   * @param {?LabelFetch} result
   */
  #recordFetch(result) {
    if (result === null) {
      if (this.#cards.getSize() === 0) this.#loadError = true;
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
    if (this.#grid.getCurrentPageCards().some((card) => this.#maySettle(card))) {
      if (this.#retried) {
        this.#loadError = true;
      } else {
        this.#retried = true;
        this.#retryTimer = setTimeout(() => {
          this.#retryTimer = null;
          this.#fetchMore();
        }, RapidValidation.#TOP_UP_RETRY_MS);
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
    const cards = this.#cards;
    const before = cards.getSize();
    const have = new Set(cards.getCards());
    this.#grid.collectCurrentCards(filters).getCards().filter((card) => !have.has(card))
      .forEach((card) => cards.push(card));
    const arrivals = cards.getCards().slice(before, this.#pageEnd());

    this.#listChanged();
    if (!this.#isFrozen()) this.#settle();
    // The page was short, so some of these belong on it.
    if (arrivals.length > 0) {
      if (this.#drawn) this.#append(arrivals);
      else this.#grid.render();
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
    const clears = this.#clears;
    this.#appending = Promise.all([this.#appending, ...arrivals.map((card) => card.loadImage())]).then(() => {
      if (clears !== this.#clears || this.#turning) return;
      const page = this.#grid.getCurrentPageCards();
      arrivals.filter((card) => page.includes(card) && !card.getElement().isConnected).forEach((card) => {
        this.#ui.holder.append(card.getElement());
        this.#welcome(card);
      });
    });
    return this.#appending;
  }

  /**
   * Loads and renders the page just turned to, fetching until it is full and a next one is known to exist, the server
   * has no more, or a fetch fails.
   */
  async turnPage() {
    const turn = ++this.#turnCount;
    this.#turning = true;
    clearTimeout(this.#announceTimer); // Whatever it was about to say was about the page being left.
    this.#noteHidPager = false;
    this.#ui.rapidNote.textContent = '';
    if (!this.#grid.isListMode()) {
      const filters = this.#grid.currentFilters();
      const fetchable = filters.types.length > 0;
      let failed = false;
      this.#grid.setCurrentCards(this.#grid.collectCurrentCards(filters));
      while (fetchable && this.#cards.getSize() <= this.#pageEnd() && !this.#serverDry && !failed) {
        failed = await this.#fetchMore() === null;
        if (turn !== this.#turnCount) return;
        this.#grid.setCurrentCards(this.#grid.collectCurrentCards(filters));
      }
    }
    // Settling the page being left can pull every card of this one onto it.
    while (this.#grid.getCurrentPage() > 1 && this.#grid.getCurrentPageCards().length === 0) {
      this.#grid.setPage(this.#grid.getCurrentPage() - 1);
    }
    this.#turning = false;
    this.#updateLastPage();
    this.#renderRemaining();
    this.#grid.render();
  }

  // ── The note, and Undo ──────────────────────────────────────────────

  /**
   * @returns {?('error'|'done')} What the note has to say: that more labels couldn't be fetched, or that the viewer
   *     has voted on everything there was. Null for the rest, an empty result that never held a label included.
   */
  #noteState() {
    if (this.#loadError) return 'error';
    if (this.#cards.getCards().some((card) => this.#isUnfinished(card))) return null;
    const allSeen = this.#grid.isListMode()
      ? this.#listTotal > 0
      : this.#serverDry && this.#grid.currentFilters().types.length > 0;
    return allSeen ? 'done' : null;
  }

  /**
   * Writes the note, or takes it back: undoing the very last vote brings the page and its paging control back.
   * Waits while the expanded view is open or a page is being turned; both bring it up to date afterwards.
   */
  #updateNote() {
    if (this.#turning || this.#isFrozen()) return;
    const ui = this.#ui;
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

  /** Withdraws the offer to undo the last vote, whose card the page has moved on from. */
  forgetLastVote() {
    this.#lastSwap = null;
    this.#lastVoted = null;
    this.#updateUndo();
  }

  /** Offers Undo when there is a swap to take back, or a held vote, which is the last one cast. */
  #updateUndo() {
    this.#ui.rapidUndo.disabled = !this.#lastSwap && !this.#lastVoted?.validationMenu.isHeld();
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
    this.forgetLastVote();
    this.#undoing.add(voted);
    this.#tracker.push('RapidUndoClick', null, { labelId: voted.getLabelId() });

    const el = voted.getElement();
    if (next) {
      this.#cards.setAt(index, voted);
      this.#cards.insertAt(this.#pageEnd(), next);
      this.#grid.getFetchOrder().set(next.getLabelId(), nextOrder);
      // Not attached yet when the swap is still waiting; the swap is called off below.
      if (next.getElement().isConnected) next.getElement().replaceWith(el);
    } else {
      this.#cards.insertAt(index, voted);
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
