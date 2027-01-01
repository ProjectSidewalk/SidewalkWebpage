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
 * A vote that took its card off the page, with what putting the card back needs.
 * @typedef {object} RapidSwap
 * @property {Card} voted - The card that left.
 * @property {'Agree'|'Disagree'|'Unsure'} vote - The vote cast on it.
 * @property {HTMLElement} cell - What stood in its place: its own element, or that of the card it was still replacing.
 * @property {?Card} next - The card that replaced it; null when there was none and its place was left empty.
 * @property {number} [nextOrder] - Where `next` came in the fetch order.
 */

import i18next from 'i18next';
import { util } from '../../common/utilities.js';
import { closeReasonPopover } from '../../common/ReasonPopover.js';
import '../../common/utilitiesSidewalk.js';
import { RapidVoteTray } from './RapidVoteTray.js';
import { bounce, flyTo, pourInto } from './rapidExits.js';
/** @typedef {import('./Card.js').Card} Card */
/** @typedef {import('./CardBucket.js').CardBucket} CardBucket */
/** @typedef {import('./CardContainer.js').CardContainer} CardContainer */
/** @typedef {import('./CardContainer.js').CardContainerUi} CardContainerUi */
/** @typedef {import('./CardContainer.js').CardFilters} CardFilters */
/** @typedef {import('./CardContainer.js').LabelFetch} LabelFetch */
/** @typedef {import('../data/Tracker.js').Tracker} Tracker */
/** @typedef {import('./rapidExits.js').OldPhoto} OldPhoto */

export class RapidValidation {
  // The lengths of gallery-card.css's `gallery-card-leave` and `gallery-card-enter` animations. Only a fallback, for a
  // browser that never reports the end of one.
  static #EXIT_MS = 100;

  static #ENTER_MS = 140;

  static #ANIMATION_SLACK_MS = 50;

  // A hidden tab may not decode a picture until it is shown again, and a vote shouldn't wait for that.
  static #MAX_DECODE_MS = 150;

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

  // The server has no more labels for the current filters.
  #serverDry = false;

  // Fetching more labels has failed, and is not being retried.
  #loadError = false;

  /** @type {?ReturnType<typeof setTimeout>} The one retry of a failed fetch that voted cards are waiting on. */
  #retryTimer = null;

  #retried = false;

  // From a page turn until its render. The list may change meanwhile, but nothing is drawn: the render draws it all.
  #turning = false;

  // Counts page turns, so one waiting for a fetch gives way to a newer one.
  #turnCount = 0;

  // The page's cards are on screen, rather than still loading for a render.
  #drawn = false;

  // Counts the times the grid was emptied, so cards waiting to be added to the page that was there are not.
  #clears = 0;

  // The done note hid the paging control, so clearing the note has to show it again.
  #noteHidPager = false;

  /** @type {?RapidSwap} The vote "Undo last vote" would take back. */
  #lastSwap = null;

  /** @type {?Card} The card last voted on in the grid, whose swap Undo is offered for once it happens. */
  #lastVoted = null;

  /** @type {Set<Card>} Cards whose vote Undo is clearing: voted until the server answers, but not to be taken away. */
  #undoing = new Set();

  /** @type {Map<HTMLElement, RapidSwap>} The swaps still to be drawn, and the places left empty, by their cell. */
  #swaps = new Map();

  /** @type {Promise<void>} Resolves once the batches of cards being added to the end of the page are on it. */
  #appending = Promise.resolve();

  /** The votes cast so far, which their photos fly to. */
  #tray;

  // `?rapidAnimation=button`: a photo pours into the button pressed instead. Nothing on the page offers it.
  #poursIntoButton = new URLSearchParams(window.location.search).get('rapidAnimation') === 'button';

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
    ui.rapidUndo.dataset.reasonControl = ''; // Else pressing it would dismiss the question, and let the card go.
    ui.rapidUndo.addEventListener('click', () => this.#undoLastVote());
    this.#tray = new RapidVoteTray(ui.rapidVotes, tracker, {
      isOpen: () => this.#isFrozen(),
      openCards: (cards, at, onClose) => grid.getExpandedView()?.openReviewed(cards, at, onClose),
    });
  }

  get #cards() {
    return this.#grid.getCurrentCards();
  }

  /**
   * Takes in the opening query's result, once its cards are in the list.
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
   * @returns {boolean} Whether the card is voted on and ready to leave: its vote is neither being cleared nor held.
   */
  #maySettle(card) {
    return RapidValidation.#isVoted(card) && !this.#undoing.has(card) && !card.validationMenu.isHeld();
  }

  /** @returns {boolean} Whether the expanded view is open, over a grid that therefore holds still. */
  #isFrozen() {
    return this.#grid.getExpandedView()?.open === true;
  }

  /** @returns {boolean} Whether a vote on this page is held for its reason. */
  #isAsking() {
    return this.#grid.getCurrentPageCards().some((card) => card.validationMenu.isHeld());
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
   * Replaces a card as soon as its vote lands. Not while the expanded view is open: closing the view settles whatever
   * was voted on in it, an admin's delete included, since that files a Disagree.
   * @param {Card} card
   */
  onUserValidationChange(card) {
    this.#tray.sync(card);
    if (!RapidValidation.#isVoted(card)) {
      // A card waiting for its replacement can still be opened, and its vote taken back there.
      card.validationMenu.unretire();
      if (card === this.#lastVoted) this.forgetLastVote();
      this.#rejoin(card);
      this.#renderRemaining();
      this.onVoteReleased(); // A question on this card may be what another was waiting for.
      return;
    }
    if (this.#countIfUnlisted(card) || this.#isFrozen()) return;
    this.#settleGridVote(card);
  }

  /**
   * Counts a vote whose card can't settle, as a change of filters or order took it out of the list: one answered after
   * that, or cast while looking back through the votes.
   * @param {Card} card - Voted on.
   * @returns {boolean} Whether the card is out of the list.
   */
  #countIfUnlisted(card) {
    if (this.#cards.indexOf(card) >= 0) return false;
    if (!this.#tray.has(card)) this.#tray.add(card);
    return true;
  }

  /**
   * Replaces a card whose vote was held for its reason, or is no more. If another vote was cast meanwhile, Undo stays
   * with that one.
   */
  onVoteReleased() {
    if (this.#isFrozen()) return;
    this.#settle(); // Every one, since the question may be what another was waiting for.
    this.updateUndo();
    this.#leaveEmptyPage();
  }

  /**
   * Settles a vote cast in the grid, and makes it the one Undo is for unless a later one has been answered already. One
   * held for its reason settles when it is let go.
   * @param {Card} card
   */
  #settleGridVote(card) {
    const order = card.validationMenu.castOrder();
    // Undoing the later vote would need this card, if it came in for that one before its own vote was answered.
    if (!(this.#lastVoted?.validationMenu.castOrder() > order) || card === this.#lastSwap?.next) {
      this.forgetLastVote();
      this.#lastVoted = card;
    }
    this.#settleCard(card);
    this.updateUndo();
    this.#renderRemaining();
    this.#leaveEmptyPage();
  }

  /**
   * Takes a voted card out of the list and, when it is on the page, off the screen: the next card takes its place, or
   * its cell is left empty once there are none. While more may still come from the server it stays and waits, a failed
   * fetch included: that says nothing about whether there is more, so the next vote asks again. It also waits when
   * leaving would redraw the page under a question being answered.
   *
   * The list changes before this returns, so two votes landing together take different replacements. Only the drawing
   * waits, for the image and the animation.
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
      this.#tray.add(voted);
      this.#listChanged();
      return -1;
    }

    const next = this.#takeNext();
    if (!next && this.#moreMayCome()) {
      if (!this.#turning) this.#fetchInBackground(); // The page turned to fetches what it needs itself.
      this.#listChanged();
      return -1;
    }
    // From an earlier page and with nothing to fill its place, it would move every card on this one up.
    const onPage = index >= end - this.#grid.getCardsPerPage();
    if (!next && !onPage && !this.#turning && this.#isAsking()) {
      this.#listChanged(); // Looking for a replacement may have dropped voted cards.
      return -1;
    }

    const order = this.#grid.getFetchOrder();
    const nextOrder = next ? order.get(next.getLabelId()) : undefined;
    if (next) {
      cards.setAt(index, next);
      // A page turn rebuilds the filtered list in fetch order, so the replacement takes the voted card's place in that.
      order.set(next.getLabelId(), order.get(voted.getLabelId()));
    } else {
      cards.removeAt(index);
      // Undo puts a replacement back just past the page's last place. With the page now one card short, that spot is on
      // the page, but nothing would draw the card there. So an earlier vote can no longer be undone.
      if (this.#lastSwap?.next) this.forgetLastVote();
    }
    this.#listChanged();

    this.#tray.expect(voted);
    if (this.#turning) this.#tray.land(voted);
    else this.#drawSettled(voted, next, { nextOrder, onPage });
    return next && onPage ? index : -1;
  }

  /**
   * Draws what #settleCard did to the list.
   * @param {Card} voted
   * @param {?Card} next - Its replacement, if there was one.
   * @param {object} settled
   * @param {number|undefined} settled.nextOrder - Where `next` came in the fetch order.
   * @param {boolean} settled.onPage - Whether the voted card was on the current page.
   */
  #drawSettled(voted, next, { nextOrder, onPage }) {
    if (!onPage) {
      this.#tray.land(voted);
      // The vote landed after its page was left. With no replacement, every later card moved up, this page's included.
      if (!next) this.#grid.render();
      return;
    }
    this.#tracker.push('RapidCardReplace', null, {
      labelId: voted.getLabelId(), nextLabelId: next?.getLabelId() ?? 'none',
    });
    const cell = this.#cellOf(voted);
    if (!cell) {
      this.#tray.land(voted);
      // The page is still loading its images, for a list that had the voted card in it.
      this.#grid.render();
      return;
    }
    const swap = { voted, vote: voted.getProperty('user_validation'), cell, next, nextOrder };
    // Here rather than at the click, so a vote whose card had to wait for a fetch can be undone too.
    if (voted === this.#lastVoted && !this.#isFrozen()) {
      this.#lastSwap = swap;
      this.updateUndo();
    }
    this.#swaps.set(cell, swap);
    if (next) this.#swapIn(swap);
    else this.#leaveHole(swap);
  }

  /**
   * @param {Card} card
   * @returns {?HTMLElement} What stands in the card's cell: its own element, or that of the card it is replacing until
   *     its image is ready. Null when it isn't on the page at all.
   */
  #cellOf(card) {
    if (card.getElement().isConnected) return card.getElement();
    for (const [cell, swap] of this.#swaps) if (swap.next === card) return cell;
    return null;
  }

  /**
   * Puts a card back in the place a swap took from it, and the card that took it, if any, at the head of the queue.
   * Its place is read off the page and the list as they are now: other cards may have left since.
   * @param {RapidSwap} swap
   * @param {Card} card
   */
  #putBack(swap, card) {
    const cards = this.#cards;
    const { next, nextOrder } = swap;
    const cell = next ? this.#cellOf(next) : swap.cell;
    const index = next ? cards.indexOf(next) : this.#indexOfCell(cell);
    this.#swaps.delete(cell);
    if (next) cards.setAt(index, card);
    else cards.insertAt(index, card);

    RapidValidation.#unfade(cell);
    if (cell !== card.getElement()) cell.replaceWith(card.getElement());
    card.afterAttach();
    if (next) this.#queueFirst(next, nextOrder);
  }

  /**
   * Every element is made whole as it goes off the page, since its card is shown again if its vote is taken back.
   * @param {HTMLElement} el - The element of a card that had left its place, or was leaving it.
   */
  static #unfade(el) {
    el.classList.remove('gallery-card--leaving', 'gallery-card--gone', 'gallery-card--emptied');
    el.querySelector('.rapid-exit')?.remove();
    el.toggleAttribute('inert', false);
  }

  /**
   * @param {HTMLElement} cell - A place left empty on the page.
   * @returns {number} Where a card standing there belongs in the list.
   */
  #indexOfCell(cell) {
    const cells = [...this.#ui.holder.children];
    const filled = cells.slice(0, cells.indexOf(cell)).filter((el) => this.#swaps.get(el)?.next !== null);
    return this.#pageEnd() - this.#grid.getCardsPerPage() + filled.length;
  }

  /**
   * Makes a card the next to come onto the page, or puts it there now if the page has room: in a place left empty if
   * there is one, because added after it the card would be one too many once Undo filled that place.
   * @param {Card} card
   * @param {number} [order] - Where it comes in the fetch order; just ahead of the cards waiting when not given.
   */
  #queueFirst(card, order) {
    const cards = this.#cards;
    const orders = this.#grid.getFetchOrder();
    const at = Math.min(this.#pageEnd(), cards.getSize());
    const orderAt = (index) => orders.get(cards.getCardByIndex(index)?.getLabelId());
    const before = orderAt(at - 1) ?? 0;
    const nextOrder = order ?? (before + (orderAt(at) ?? before + 1)) / 2;
    const hole = [...this.#swaps.values()].find((swap) => swap.next === null);
    if (hole) {
      cards.insertAt(this.#indexOfCell(hole.cell), card);
      orders.set(card.getLabelId(), orders.get(hole.voted.getLabelId()));
      const swap = { ...hole, next: card, nextOrder };
      if (hole === this.#lastSwap) this.#lastSwap = swap;
      this.#swaps.set(hole.cell, swap);
      this.#swapIn(swap);
      return;
    }
    orders.set(card.getLabelId(), nextOrder);
    cards.insertAt(at, card);
    if (at < this.#pageEnd()) this.#showArrivals([card]);
  }

  /**
   * Gives a card a place in the list again when its vote is taken back after it has left: a clear sent from the
   * expanded view, or from the grid behind it, can be answered once closing the view has replaced the card.
   * @param {Card} card - No longer voted on.
   */
  #rejoin(card) {
    if (this.#turning || !this.#isInPlay(card) || this.#cards.indexOf(card) >= 0) return;
    const grid = this.#grid;
    if (!grid.isListMode() && grid.collectCurrentCards(grid.currentFilters()).indexOf(card) < 0) return;

    // Its element may still be on screen, waiting to be replaced or in an empty place, so it can only go back there.
    const swap = this.#swaps.get(card.getElement()) ?? [...this.#swaps.values()].find(({ voted }) => voted === card);
    if (swap) {
      if (swap === this.#lastSwap) this.forgetLastVote();
      this.#putBack(swap, card);
    } else {
      this.#queueFirst(card);
    }
    this.#listChanged();
    grid.getExpandedView()?.followCard?.();
  }

  /**
   * Takes the next card to vote on out of the list, dropping voted ones before it (a label opened by id can be voted on
   * before its turn). A card whose vote is being cleared is used only when no other is left. It can't be passed over
   * then: the list would close up around it and count it as on the page, where nothing draws it.
   * @returns {?Card} Null when no such card is loaded.
   */
  #takeNext() {
    const cards = this.#cards;
    let index = this.#pageEnd();
    let lastResort = -1;
    while (index < cards.getSize()) {
      const card = cards.getCardByIndex(index);
      if (this.#undoing.has(card)) {
        if (lastResort < 0) lastResort = index;
        index += 1;
      } else if (RapidValidation.#isVoted(card)) {
        this.#tray.add(cards.removeAt(index));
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
    this.#renderRemaining(); // A vote held while its reason is saved doesn't settle, but is no longer left to cast.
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
    // The turn rebuilds a filtered list without them, those still waiting for a replacement included.
    this.#cards.getCards().filter((card) => this.#maySettle(card)).forEach((card) => this.#tray.add(card));
  }

  /** Turns back a page when settling has emptied the current one. */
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

  #updateLastPage() {
    this.#grid.setLastPage(this.#cards.getSize() <= this.#pageEnd());
    this.#grid.getExpandedView()?.updatePagingArrows?.();
  }

  /** Loads the images of the first few cards beyond the page, so a replacement can show at once. */
  #preloadAhead() {
    const end = this.#pageEnd();
    this.#cards.getCards().slice(end, end + RapidValidation.#PRELOAD_AHEAD).forEach((card) => card.loadImage());
  }

  /** @param {boolean} hasCards - Whether the page just rendered has any cards on it. */
  onRendered(hasCards) {
    this.#drawn = hasCards;
    this.#updateNote();
    this.#preloadAhead();
    this.#topUpIfLow();
  }

  /** Drops whatever was still to be drawn on the page just emptied. */
  onGridCleared() {
    this.#drawn = false;
    for (const cell of this.#swaps.keys()) RapidValidation.#unfade(cell);
    this.#swaps.clear();
    this.#appending = Promise.resolve();
    this.#clears += 1;
    this.forgetLastVote();
  }

  // ── Drawing ─────────────────────────────────────────────────────────

  /**
   * Puts the replacement in a voted card's place once its picture can be painted. The old photo leaves from on top of
   * it, so the page's white never shows between them. If another swap, an Undo or a redraw gets to that place first,
   * #swaps no longer holds this swap and it is dropped.
   * @param {RapidSwap} swap - Its vote's button takes the focus on the replacement.
   */
  async #swapIn(swap) {
    const { voted, cell, next, vote } = swap;
    const wasEmpty = cell.matches('.gallery-card--emptied, .gallery-card--leaving, .gallery-card--gone');
    const oldPhoto = wasEmpty ? null : this.#copyPhoto(cell);
    await Promise.all([
      next.loadImage().then(() => RapidValidation.#decoded(RapidValidation.#pictureOf(next.getElement()))),
      RapidValidation.#decoded(oldPhoto?.picture),
    ]);
    if (this.#swaps.get(cell) !== swap) {
      this.#tray.land(voted);
      return;
    }
    this.#swaps.delete(cell);

    const hadFocus = cell.contains(document.activeElement);
    cell.replaceWith(next.getElement());
    RapidValidation.#unfade(cell);
    if (wasEmpty) this.#welcome(next);
    else this.#attached(next);
    this.#playExit(oldPhoto, next.getElement(), swap);
    next.validationMenu.holdVotes(RapidValidation.#ENTER_GUARD_MS);
    if (hadFocus) next.validationMenu.focusOption(vote);
    this.#announce(i18next.t('gallery:rapid-next', { labelType: util.misc.labelTypeName(next.getLabelType()) }));
  }

  /**
   * Takes a voted card away with nothing left to replace it: its photo leaves, then the rest of it fades. It keeps its
   * size, so the cards after it stay put.
   * @param {RapidSwap} swap
   */
  async #leaveHole(swap) {
    const { voted, cell } = swap;
    const photo = this.#copyPhoto(cell);
    await RapidValidation.#decoded(photo?.picture);
    if (this.#swaps.get(cell) !== swap) {
      this.#tray.land(voted);
      return;
    }
    if (cell.contains(document.activeElement)) this.#focusNear(cell); // Now, as hiding its buttons would drop it.
    const played = this.#playExit(photo, cell, swap);
    if (photo) cell.classList.add('gallery-card--emptied');
    await played;
    if (this.#swaps.get(cell) !== swap) return;
    await this.#exit(cell);
    if (this.#swaps.get(cell) !== swap) return;

    if (cell.contains(document.activeElement)) this.#focusNear(cell); // Tab may have come back to it meanwhile.
    cell.classList.replace('gallery-card--leaving', 'gallery-card--gone');
    cell.toggleAttribute('inert', true);
  }

  /**
   * Plays a voted card's photo leaving, and shows its vote as counted: once the photo gets there when it flies to the
   * count, else at once.
   * @param {?OldPhoto} photo - Null when there is none to play.
   * @param {HTMLElement} cardEl - The card it plays over: its replacement, or its own when it has none.
   * @param {RapidSwap} swap
   * @returns {Promise<void>} Resolves when it is over.
   */
  async #playExit(photo, cardEl, { voted, vote }) {
    const holder = /** @type {HTMLElement} */ (cardEl.querySelector('.image-holder'));
    if (photo && !this.#poursIntoButton) {
      const count = this.#tray.countOf(vote);
      await flyTo(photo, holder, count);
      if (this.#tray.land(voted)) bounce(count);
      return;
    }
    this.#tray.land(voted);
    if (!photo) return;
    await pourInto(photo, holder, cardEl.querySelector(`.gallery-card-${vote.toLowerCase()}-button`));
  }

  /**
   * @param {HTMLElement} el - A card's element.
   * @returns {?HTMLImageElement} Its picture, unless that failed to load.
   */
  static #pictureOf(el) {
    return el.querySelector('.static-gallery-image:not(.static-gallery-image--missing)');
  }

  /**
   * @param {HTMLElement} el - A card's element.
   * @returns {?OldPhoto} A copy of its photo for #playExit. The card keeps its own, for an Undo. Null when
   *     there is no picture, or for a viewer who asked for less motion.
   */
  #copyPhoto(el) {
    const picture = /** @type {?HTMLImageElement} */ (RapidValidation.#pictureOf(el)?.cloneNode() ?? null);
    if (!picture || RapidValidation.#wantsLessMotion()) return null;
    picture.removeAttribute('id'); // The grid opens a card by its picture's id.
    picture.alt = '';
    const marker = this.#poursIntoButton ? el.querySelector('.gallery-marker-wrapper')?.cloneNode(true) : null;
    return { picture, marker: /** @type {?HTMLElement} */ (marker ?? null) };
  }

  /**
   * @param {HTMLImageElement} [img]
   * @returns {Promise<void>} Resolves once it can be painted without a blank frame first.
   */
  static async #decoded(img) {
    if (!img?.decode) return;
    await Promise.race([
      img.decode().catch(() => {}), // One that failed to load has nothing to wait for.
      new Promise((resolve) => {
        setTimeout(resolve, this.#MAX_DECODE_MS);
      }),
    ]);
  }

  /** @returns {boolean} */
  static #wantsLessMotion() {
    return window.matchMedia?.('(prefers-reduced-motion: reduce)').matches === true;
  }

  /** @param {Card} card - A card just attached to a page already on screen. */
  #attached(card) {
    card.afterAttach();
    this.#grid.getExpandedView()?.dimArrivals?.();
  }

  /**
   * Fades in a card that was just attached where there was none to see.
   * @param {Card} card
   */
  #welcome(card) {
    this.#attached(card);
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
    if (RapidValidation.#wantsLessMotion()) return Promise.resolve();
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

  /** Forgets what was known about, and being fetched for, the previous filters and order. */
  onFiltersChanged() {
    this.#inFlight = null;
    this.#serverDry = false;
    this.#loadError = false;
    this.#retried = false;
    this.#cancelRetry();
  }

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
      if (this.#inFlight === request) { // Otherwise the filters changed meanwhile.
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
    // Voted cards are waiting on the page for this. Try once more, then say so and leave them there.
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
    // Some of the new cards belong on a page that was short.
    if (arrivals.length > 0) this.#showArrivals(arrivals);
    this.#leaveEmptyPage();
  }

  /** @param {Card[]} arrivals - Cards just added to the end of a page that had room for them. */
  #showArrivals(arrivals) {
    if (this.#drawn) this.#append(arrivals);
    else this.#grid.render();
  }

  /**
   * Adds cards to the end of a page on screen, once their images are ready. Batches go on in the order they came, or an
   * earlier one landing late would push a later one's cards along.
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
    clearTimeout(this.#announceTimer); // It was about the page being left.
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
    this.updateUndo();
  }

  /**
   * Offers Undo when there is a swap to take back or a held vote, and its card isn't locked. Not while a newer vote is
   * on its way, since "last" means that one. Switched off by `aria-disabled`, so that someone waiting on it keeps the
   * focus.
   */
  updateUndo() {
    const menu = this.#lastVoted?.validationMenu;
    const newerOnItsWay = this.#cards.getCards().some(({ validationMenu: other }) => other.isLocked()
      && other.castOrder() > menu?.castOrder());
    const offered = !newerOnItsWay && menu?.isLocked() === false && (this.#lastSwap !== null || menu.isHeld());
    this.#ui.rapidUndo.setAttribute('aria-disabled', String(!offered));
  }

  /** Clears the last vote while it is held for its reason. The card never left, so there is nothing to put back. */
  async #undoHeldVote() {
    const card = this.#lastVoted;
    this.#tracker.push('RapidUndoClick', null, { labelId: card.getLabelId() });
    card.validationMenu.focusOption(card.getProperty('user_validation'));
    const res = await card.validationMenu.clearVote();
    if (res?.ok) this.#announce(i18next.t('gallery:rapid-undone'));
  }

  /**
   * Puts the last voted card back and clears its vote. The card goes back first because clearing a vote measures it.
   * If the clear fails, the card leaves again.
   */
  async #undoLastVote() {
    if (this.#ui.rapidUndo.getAttribute('aria-disabled') === 'true') return;
    if (!this.#lastSwap) {
      await this.#undoHeldVote();
      return;
    }
    const swap = this.#lastSwap;
    const { voted, vote } = swap;
    this.forgetLastVote();
    this.#undoing.add(voted);
    this.#tracker.push('RapidUndoClick', null, { labelId: voted.getLabelId() });

    this.#tray.remove(voted);
    this.#putBack(swap, voted);
    voted.validationMenu.unretire();
    voted.validationMenu.focusOption(vote);
    this.#listChanged();

    const res = await voted.validationMenu.clearVote();
    this.#undoing.delete(voted);
    if (res?.ok) {
      this.#announce(i18next.t('gallery:rapid-undone'));
      this.#listChanged();
    } else if (!this.#countIfUnlisted(voted) && !this.#isFrozen()) {
      this.#settleGridVote(voted);
    }
  }
}
