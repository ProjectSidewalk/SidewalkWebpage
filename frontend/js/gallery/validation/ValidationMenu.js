/**
 * A Validation Menu appended to a small Gallery Card for validation purposes.
 */

import i18next from 'i18next';
import { BadgeAchievements } from '../../common/BadgeAchievements.js';
import { ReasonChips } from '../../common/ReasonChips.js';
import { reasonPopover } from '../../common/ReasonPopover.js';
import { util } from '../../common/utilities.js';
import { validationReasons } from '../../common/validationReasons.js';
/** @typedef {import('../cards/Card.js').Card} Card */
/** @typedef {import('../displays/ValidationInfoDisplay.js').ValidationInfoDisplay} ValidationInfoDisplay */
/** @typedef {import('../data/Tracker.js').Tracker} Tracker */

export class ValidationMenu {
  static #classToValidationOption = {
    'validate-agree': 'Agree',
    'validate-disagree': 'Disagree',
    'validate-unsure': 'Unsure',
  };

  static #validationOptionToClass = {
    Agree: 'validate-agree',
    Disagree: 'validate-disagree',
    Unsure: 'validate-unsure',
  };

  // Rapid validation (#6242): how long a card that has just asked why ignores its buttons, so that the second click of
  // a double-click doesn't clear the vote.
  static #DOUBLE_CLICK_MS = 300;

  // Rapid validation: counts the votes cast, because they can be answered in another order.
  static #casts = 0;

  #refCard;
  #gsvImage;
  #tracker;
  #currSelected = null;
  #overlay;
  #validationButtons = undefined;
  #galleryCard;
  // A reason pick in flight holds the vote it explains: see #setVoteControlsLocked (#5475).
  #voteLocked = false;
  // Rapid validation (#6242): the card is leaving the grid, or waiting to, so its buttons take no more clicks.
  #retired = false;
  // Rapid validation: see castOrder.
  #castOrder = 0;
  // Rapid validation: when the card starts taking votes, on performance.now()'s clock. See holdVotes.
  #heldUntil = 0;
  // Rapid validation: see isHeld.
  #held = false;

  /**
   * @param {Card} referenceCard - The Card this menu belongs to.
   * @param {HTMLElement} gsvImage - The image holder to append the validation menu to.
   * @param {Tracker} tracker - Logs the vote.
   */
  constructor(referenceCard, gsvImage, tracker) {
    this.#refCard = referenceCard;
    this.#gsvImage = gsvImage;
    this.#tracker = tracker;

    const cardOverlayHTML = `
      <div class="gallery-validation-button-holder">
        ${['agree', 'disagree', 'unsure'].map((option) => `
          <button class="validation-button gallery-card-${option}-button" aria-pressed="false">
            ${i18next.t(`common:${option}`)}
          </button>`).join('')}
      </div>`;
    const template = document.createElement('template');
    template.innerHTML = cardOverlayHTML;
    this.#overlay = template.content.firstElementChild;
    this.#galleryCard = gsvImage.parentElement;

    this.#init();
  }

  /**
   * Adds onClick functions for the validation buttons. Read-only for labels contributed by the current user.
   */
  #init() {
    const refCard = this.#refCard;
    this.#validationButtons = {
      'validate-agree': this.#overlay.querySelector('.gallery-card-agree-button'),
      'validate-disagree': this.#overlay.querySelector('.gallery-card-disagree-button'),
      'validate-unsure': this.#overlay.querySelector('.gallery-card-unsure-button'),
    };

    // If the signed-in user had already validated this label before loading the page, style the card.
    const userValidation = refCard.getProperty('user_validation');
    if (userValidation) {
      this.showValidationOnCard(userValidation);
    }

    const readonly = !!refCard.getProperty('from_current_user');
    if (readonly) {
      const tip = i18next.t('labelmap:own-label-disabled');
      this.#galleryCard.classList.add('gallery-card--readonly');

      // Disable validation buttons; skip attaching click handlers. The reason rides their holder rather than each
      // button, since a disabled button swallows the hover that would open a tooltip on it.
      for (const button of Object.values(this.#validationButtons)) button.disabled = true;
      this.#overlay.setAttribute('data-ps-tooltip', tip);

      // Same reason on the thumbs, in place of the vote text they'd otherwise carry.
      refCard.validationInfoDisplay.setLockReason(tip);
    } else {
      // Add onClick functions for the validation buttons.
      for (const [valKey, button] of Object.entries(this.#validationButtons)) {
        button.addEventListener('click', this.validateOnClick(valKey, false));
        // Tells the open reason pop-up that a press here is a re-vote for it to follow, not a click outside (#5475).
        button.dataset.reasonAnchor = '';
        // Focus moves to the replacement's button (#6242), so a key still held down would vote on that card too.
        if (this.#isRapid()) {
          button.addEventListener('keydown', (e) => {
            if (e.repeat) e.preventDefault();
          });
        }
      }

      this.#addValidationInfoOnClicks(refCard.validationInfoDisplay);
    }
    this.#gsvImage.append(this.#overlay);
  }

  /**
   * Add onClick functions for the thumbs up/down buttons.
   * @param {ValidationInfoDisplay} valInfoDisplay
   */
  #addValidationInfoOnClicks(valInfoDisplay) {
    valInfoDisplay.agreeContainer.onclick = this.validateOnClick('validate-agree', true);
    valInfoDisplay.disagreeContainer.onclick = this.validateOnClick('validate-disagree', true);
    valInfoDisplay.agreeContainer.dataset.reasonAnchor = '';
    valInfoDisplay.disagreeContainer.dataset.reasonAnchor = '';
    // Focusable from script only, so the pop-up can hand focus back to the thumb it hangs off after a pick.
    valInfoDisplay.agreeContainer.tabIndex = -1;
    valInfoDisplay.disagreeContainer.tabIndex = -1;

    // Hover preview: swap the thumb icon to its filled variant to hint that it's clickable.
    const addHoverSwap = (container, action) => {
      container.addEventListener('mouseenter', () => {
        if (this.#currSelected === ValidationMenu.#validationOptionToClass[action]) return;
        valInfoDisplay.setVoteIconFilled(action, true);
      });
      container.addEventListener('mouseleave', () => valInfoDisplay.setVoteIconFilled(action, false));
    };
    addHoverSwap(valInfoDisplay.agreeContainer, 'Agree');
    addHoverSwap(valInfoDisplay.disagreeContainer, 'Disagree');
  }

  /**
   * OnClick function for the validation buttons and thumbs; Enter or Space on a focused strip button fires it too.
   *
   * The buttons are toggles: clicking the option already selected clears the vote (#4653), matching the label detail
   * card that opens from this same card.
   *
   * @param {string} newValKey
   * @param {boolean} thumbsClick - Whether the validation came from clicking the thumb icons.
   * @returns {(e?: Event) => Promise<?Response>} A function returning a Promise that resolves once the validation
   *     has been submitted, with the server's response, or null if the request never completed or was refused
   *     because a reason pick is still being written (#5475) or, in rapid validation, because the card already has a
   *     vote in flight, is leaving, or only just arrived (#6242).
   */
  validateOnClick(newValKey, thumbsClick) {
    return async (e) => {
      if (this.#voteLocked) return null;
      const rapid = this.#isRapid();
      if (rapid && (this.#retired || this.isHoldingVotes())) return null;
      const undone = this.#currSelected === newValKey;
      const viewWasOpen = this.#refCard.isBehindView?.() === true;
      const validationOption = ValidationMenu.#classToValidationOption[newValKey];
      // The reason pop-up hangs off the control that cast the vote (#5475): the strip button, or the thumb's holder.
      const anchor = e?.currentTarget instanceof HTMLElement ? e.currentTarget : null;
      // Enter or Space on a strip button is a click with no pointer behind it; focus then belongs in the chips.
      const viaKeyboard = e instanceof MouseEvent && e.detail === 0;
      // #validateLabel has to run first: it reads the card's *previous* user_validation to set `redone` and to decide
      // whether this is a new validation worth a badge check.
      if (rapid) {
        this.#castOrder = ++ValidationMenu.#casts;
        reasonPopover().leaveFor(this.#galleryCard);
        this.#setVotePending(newValKey, true);
      }
      // Whatever the pop-up was asking about is about to change under it; it comes back once the vote is answered, with
      // any words typed and not saved, unless the vote is now an Agree or none.
      let draft = null;
      if (reasonPopover().isOpenFor(this.#galleryCard)) {
        draft = reasonPopover().unsavedWords;
        reasonPopover().close();
      }
      const previous = this.#refCard.getProperty('user_validation') ?? null;
      const hasDraft = draft !== null;
      let landed = false;
      try {
        const res = await this.#validateLabel(validationOption, thumbsClick, undone);
        // Restyle the card only once the server has taken the vote. Updating it up front would leave the card showing
        // a vote — or a cleared vote — that the backend never recorded, whenever the request fails.
        if (res.ok) {
          landed = true;
          const current = undone ? null : validationOption;
          const asks = !undone && this.#reasonedVote(validationOption) && this.#mayAsk({ viewWasOpen, hasDraft });
          this.#held = rapid && asks; // Before the card hears of the vote, which would otherwise send it on its way.
          this.#refCard.updateUserValidation(current);
          this.#refCard.validationInfoDisplay.animateVoteChange(previous, current);
          // Now that the vote is on record, ask why (#5475). After the POST rather than before it: a changed vote
          // archives a canned reason it doesn't offer, so a pick racing the vote could be archived by it.
          if (asks) {
            this.#openReasons(validationOption, anchor, viaKeyboard, draft);
            if (rapid) this.holdVotes(ValidationMenu.#DOUBLE_CLICK_MS);
          }
        }
        return res;
      } catch (err) {
        console.error(err); // Network failure: leave the card showing what the server still holds.
        return null;
      } finally {
        if (rapid) this.#setVotePending(newValKey, false);
        // The change failed, so the old vote still stands and is still asked about, from its own button.
        const asksAgain = !landed && (this.#held || hasDraft) && this.#galleryCard.isConnected
          && (this.#refCard.getProperty('user_validation') ?? null) === previous;
        if (asksAgain && this.#mayAsk({ viewWasOpen, hasDraft })) this.#openReasons(previous, null, viaKeyboard, draft);
        this.#releaseIfDone();
      }
    };
  }

  /**
   * Whether the vote is held: its reason is being asked for or saved, or it is being changed meanwhile. In rapid
   * validation (#6242) this is the one thing that keeps a voted card in the grid; Card.releaseVote says when it ends.
   * @returns {boolean}
   */
  isHeld() {
    return this.#held;
  }

  /** @returns {number} When the card's latest vote was cast (or taken back) in the grid, next to the other cards'. */
  castOrder() {
    return this.#castOrder;
  }

  /**
   * @param {object} vote
   * @param {boolean} vote.viewWasOpen - Whether the expanded view was open beside the card when the vote was cast.
   * @param {boolean} [vote.hasDraft=false] - Asking brings back words typed on this card, worth going back for.
   * @returns {boolean} Whether to ask about a vote that has just landed: not over the expanded view, if that has opened
   *     meanwhile. In rapid validation, not beside it at all, as the grid holds still, nor once the person has gone on
   *     to another card or page, nor while the pop-up holds words typed about another card, which would be lost.
   */
  #mayAsk({ viewWasOpen, hasDraft = false }) {
    const rapid = this.#isRapid();
    if (this.#refCard.isBehindView?.() && (rapid || !viewWasOpen)) return false;
    if (!rapid) return true;
    return (hasDraft || this.#castOrder === ValidationMenu.#casts)
      && this.#galleryCard.isConnected && !reasonPopover().hasUnsavedWords;
  }

  /**
   * Lets a held vote go once the pop-up has left this card. Not while a vote or reason is still being sent: with the
   * card gone, Undo could clear the vote before the reason arrived, which would leave a comment with no vote.
   */
  #releaseIfDone() {
    if (!this.#held || this.#voteLocked || reasonPopover().isOpenFor(this.#galleryCard)) return;
    this.#held = false;
    this.#refCard.releaseVote();
  }

  /** @returns {boolean} Whether a vote or its reason is being sent, so that the vote can't be changed. */
  isLocked() {
    return this.#voteLocked;
  }

  #setLocked(locked) {
    this.#voteLocked = locked;
    if (this.#isRapid()) this.#refCard.noteVoteLock();
  }

  /** @returns {boolean} Whether this card is in a rapid validation grid; report cards and stand-ins never are. */
  #isRapid() {
    return this.#refCard.isRapid?.() === true;
  }

  /**
   * Marks a rapid vote as sent, and refuses another on this card until it is answered. The buttons are never
   * `disabled`: that would drop the focus the replacement card takes over.
   * @param {string} valKey - The option voted for.
   * @param {boolean} pending
   */
  #setVotePending(valKey, pending) {
    this.#setLocked(pending);
    this.#galleryCard.classList.toggle('gallery-card--vote-pending', pending);
    this.#validationButtons[valKey].classList.toggle('is-pending', pending);
  }

  /** Stops this card taking votes, now that it is leaving the grid or waiting for its replacement (#6242). */
  retire() {
    this.#retired = true;
  }

  unretire() {
    this.#retired = false;
  }

  /**
   * Ignores votes for a moment, so a second click aimed at the card that was here doesn't vote on this one (#6242).
   * @param {number} ms
   */
  holdVotes(ms) {
    this.#heldUntil = performance.now() + ms;
  }

  /** @returns {boolean} Whether a click on the card may still be meant for what was there a moment ago. */
  isHoldingVotes() {
    return performance.now() < this.#heldUntil;
  }

  /**
   * Moves focus to one of the vote buttons.
   * @param {?('Agree'|'Disagree'|'Unsure')} [vote] - Whose button; the first one's when not given.
   */
  focusOption(vote = null) {
    const button = this.#validationButtons[ValidationMenu.#validationOptionToClass[vote] ?? 'validate-agree'];
    // The page must not move under the pointer.
    button.focus({ preventScroll: true });
  }

  /**
   * Takes back the vote the card shows, as clicking its selected button does.
   * @returns {Promise<?Response>} The server's answer; null when there is no vote or the request never completed.
   */
  clearVote() {
    this.#heldUntil = 0; // This is Undo, not a stray second click.
    return this.#currSelected ? this.validateOnClick(this.#currSelected, false)() : Promise.resolve(null);
  }

  /**
   * Adds the visual effects of validation to the small card (opaque button and fill color below image).
   * @param {?('Agree'|'Disagree'|'Unsure')} validationOption - The user's vote, or null once they've cleared it
   *     (#4653), which leaves the card with no option selected.
   */
  showValidationOnCard(validationOption) {
    const validationClass = ValidationMenu.#validationOptionToClass[validationOption] ?? null;

    // A vote that changed elsewhere (the expanded view) leaves a question up here about a vote that is gone.
    if (this.#currSelected !== validationClass && reasonPopover().isOpenFor(this.#galleryCard)) {
      reasonPopover().close();
    }

    // Remove the visual effects from the older validation.
    if (this.#currSelected && this.#currSelected !== validationClass) {
      this.#validationButtons[this.#currSelected].classList.remove('is-selected');
      this.#validationButtons[this.#currSelected].setAttribute('aria-pressed', 'false');
      this.#galleryCard.classList.remove(this.#currSelected);
    }
    this.#currSelected = validationClass;

    // Add the visual effects from the new validation.
    if (validationClass) {
      this.#galleryCard.classList.add(validationClass);
      this.#validationButtons[validationClass].classList.add('is-selected');
      this.#validationButtons[validationClass].setAttribute('aria-pressed', 'true');
    }

    // Reset thumb icons to outline state so that they don't blend into the background after validation.
    const valInfo = this.#refCard.validationInfoDisplay;
    valInfo.setVoteIconFilled('Agree', false);
    valInfo.setVoteIconFilled('Disagree', false);
  }

  /**
   * Consolidate data on the validation and submit as a POST request.
   * @param {string} action - Validation result — the vote being cast, or the one being cleared when `undone`.
   * @param {boolean} thumbsClick - Whether the validation came from clicking the thumb icons.
   * @param {boolean} undone - Clear the user's existing `action` vote rather than cast one (#4653).
   * @returns {Promise<Response>} Resolves with the server's response once the validation has been submitted.
   */
  #validateLabel(action, thumbsClick, undone) {
    const refCard = this.#refCard;
    let actionStr;
    let sourceStr;
    if (thumbsClick) {
      actionStr = 'Validate_ThumbsMenuClick';
      sourceStr = 'GalleryThumbs';
    } else {
      actionStr = 'Validate_MenuClick';
      sourceStr = 'GalleryImage';
    }
    // A cleared vote leaves no label_validation row behind, so the event name is where it's recorded at all.
    actionStr += undone ? `Clear${action}` : action;
    this.#tracker.push(
      actionStr, { panoId: refCard.getProperty('pano_id') },
      { labelId: refCard.getProperty('label_id'), ...(this.#isRapid() && { rapid: true }) },
    );

    const validationTimestamp = new Date();
    const labelIcon = refCard.labelIcon;
    const data = {
      label_id: refCard.getProperty('label_id'),
      label_type: refCard.getProperty('label_type'),
      validation_result: action,
      severity: refCard.getProperty('severity'),
      tags: refCard.getProperty('tags'),
      canvas_height: this.#gsvImage.offsetHeight,
      canvas_width: this.#gsvImage.offsetWidth,
      heading: refCard.getProperty('heading'),
      pitch: refCard.getProperty('pitch'),
      zoom: refCard.getProperty('zoom'),
      canvas_x: Math.round(labelIcon.offsetLeft + labelIcon.getBoundingClientRect().width / 2),
      canvas_y: Math.round(labelIcon.offsetTop + labelIcon.getBoundingClientRect().height / 2),
      start_timestamp: validationTimestamp,
      end_timestamp: validationTimestamp,
      source: refCard.getVoteSource() ?? sourceStr,
      undone,
      redone: !undone && refCard.getProperty('user_validation') !== null,
      viewer_type: refCard.getImageSource() === 'crop' ? 'StaticCrop' : 'StaticApi',
    };

    const isNewValidation = !undone && refCard.getProperty('user_validation') === null;
    // A first-time visitor browses Gallery with no session (#4643), so a card vote can be their first-ever
    // write: lazyIdentityFetch mints the anonymous session on an auth-shaped failure and retries once (#4442).
    return util.lazyIdentityFetch('/labelmap/validate', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(data),
    }).then((res) => {
      if (res.ok && isNewValidation) BadgeAchievements.recordValidation();
      return res;
    });
  }

  // ───────────────────────────────────────────────────────────────────
  // One-tap reasons (#5475)
  // ───────────────────────────────────────────────────────────────────

  /**
   * @param {string} vote - 'Disagree' or 'Unsure'.
   * @returns {boolean} Whether this label's type offers canned reasons for the vote.
   */
  #reasonedVote(vote) {
    return validationReasons.hasReasons(this.#refCard.getLabelType(), vote);
  }

  /**
   * The signed-in user's own comment on this label, as the card payload carries it, or null.
   * @returns {?Record<string, any>}
   */
  #ownComment() {
    const comments = this.#refCard.getProperty('comments');
    return (Array.isArray(comments) ? comments : []).find((c) => c && typeof c === 'object' && c.mine) ?? null;
  }

  /**
   * Opens the reason pop-up for a vote that just landed, hung off the control that cast it, with the reason the
   * user's own comment already records marked, and their typed one ready in "Other…". A type with no canned reasons
   * opens nothing: the expanded view's box is the way to say why there.
   *
   * @param {'Disagree'|'Unsure'} vote
   * @param {?HTMLElement} anchor - The control that cast the vote; the strip's button for it when unknown.
   * @param {boolean} viaKeyboard - The vote came from the keyboard, so focus moves into the chips.
   * @param {?string} [draft] - Unsaved words to bring back into "Other…".
   */
  #openReasons(vote, anchor, viaKeyboard, draft = null) {
    const own = this.#ownComment();
    let selected = null;
    if (own) selected = typeof own.reason === 'string' ? own.reason : ReasonChips.OTHER;
    const otherText = own && typeof own.reason !== 'string' && typeof own.comment === 'string' ? own.comment : '';
    reasonPopover().open({
      anchor: anchor ?? this.#validationButtons[ValidationMenu.#validationOptionToClass[vote]],
      host: this.#galleryCard,
      labelType: this.#refCard.getLabelType(),
      vote,
      selected,
      otherText,
      draft,
      viaKeyboard,
      onPick: (id, kb) => this.#pickReason(vote, id, kb),
      onOther: (kb) => this.#log(`${vote}Reason_Other`, kb),
      onSubmitOther: (text, kb) => {
        if (this.#voteLocked) return;
        this.#log(`${vote}Reason_Other_Save`, kb);
        this.#saveReason(vote, text, null);
      },
      onDismiss: (via, kb) => this.#log('ReasonMenu_Dismiss', kb),
      onClose: () => this.#releaseIfDone(),
    });
  }

  /**
   * @param {'Disagree'|'Unsure'} vote - The vote the reason explains.
   * @param {string} id - The reason id, from the catalog.
   * @param {boolean} viaKeyboard - Picked with a number key (or Enter/Space on the chip) rather than a pointer.
   */
  #pickReason(vote, id, viaKeyboard) {
    const text = validationReasons.text(id);
    if (!text || this.#voteLocked) return;
    this.#log(`${vote}Reason_Option=${id}`, viaKeyboard);
    this.#saveReason(vote, text, id);
  }

  /**
   * Posts the answer as the user's comment on the label, the way the label card's comment box does, and mirrors it
   * onto the card's payload so the expanded view opened next shows it.
   *
   * @param {'Disagree'|'Unsure'} vote - The vote the reason explains.
   * @param {string} text - The reason's text in the reader's language, or the words typed into "Other…".
   * @param {?string} reason - The reason id, or null for typed words.
   */
  async #saveReason(vote, text, reason) {
    const refCard = this.#refCard;
    const pov = refCard.getProperty('pov') ?? {};
    const data = {
      label_id: refCard.getProperty('label_id'),
      label_type: refCard.getLabelType(),
      comment: text,
      reason,
      pano_id: refCard.getProperty('pano_id'),
      heading: pov.heading ?? refCard.getProperty('heading'),
      pitch: pov.pitch ?? refCard.getProperty('pitch'),
      zoom: pov.zoom ?? refCard.getProperty('zoom'),
      lat: refCard.getProperty('camera_lat') ?? refCard.getProperty('lat'),
      lng: refCard.getProperty('camera_lng') ?? refCard.getProperty('lng'),
    };
    const popover = reasonPopover();
    const rapid = this.#isRapid();
    // The vote must hold while its reason is written, or the server's delete-on-vote-change races the pick.
    this.#setVoteControlsLocked(true);
    const stillAsking = () => popover.isOpenFor(this.#galleryCard) && refCard.getProperty('user_validation') === vote;
    try {
      const res = await util.lazyIdentityFetch('/labelmap/comment', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(data),
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      // The server replaced the comment whether or not the pop-up is still up, so the card records it either way,
      // unless the vote moved meanwhile, in which case the server archived it again and the card must not show it.
      if (refCard.getProperty('user_validation') === vote) this.#recordOwnComment(text, reason, vote);
      if (stillAsking()) {
        popover.markSaved(reason ?? ReasonChips.OTHER);
        // The card leaves when the pop-up closes, so it must not wait out "Reason saved" (#6242).
        if (rapid) popover.close();
      }
    } catch (err) {
      console.error(err);
      if (stillAsking()) popover.markFailed();
    } finally {
      this.#setVoteControlsLocked(false);
      // Focus that went nowhere (Save is disabled while it saves, and Safari never focuses a clicked button) goes to
      // the vote, and on to the replacement with it. Not while the pop-up is up, for this card or another: it is there
      // that a failed save puts it, and Enter on a vote button would vote.
      const adrift = document.activeElement === document.body && !refCard.isBehindView?.();
      if (rapid && adrift && !popover.isOpen()) this.focusOption(vote);
      this.#releaseIfDone();
    }
  }

  /**
   * Holds the vote controls while a reason pick is in flight (#5475). The pop-up's own chips lock with it. In rapid
   * validation the buttons are not `disabled`, which would drop the focus the replacement card takes over (#6242).
   * @param {boolean} locked
   */
  #setVoteControlsLocked(locked) {
    this.#setLocked(locked);
    if (!this.#isRapid()) {
      for (const button of Object.values(this.#validationButtons)) button.disabled = locked;
    }
    this.#galleryCard.classList.toggle('gallery-card--vote-locked', locked);
    if (reasonPopover().isOpenFor(this.#galleryCard)) reasonPopover().setBusy(locked);
  }

  /**
   * Mirrors the server's replace-my-comment onto the card's payload, in place, since the expanded view's label card
   * shares the very array: the expanded view opened next shows the comment and marks the chip, and reopening the
   * pop-up marks it too.
   *
   * @param {string} text - The comment, as posted.
   * @param {?string} reason - The reason id, or null for a typed reason.
   * @param {string} vote - The vote it explains.
   */
  #recordOwnComment(text, reason, vote) {
    const existing = this.#refCard.getProperty('comments');
    const comments = Array.isArray(existing) ? existing : [];
    const own = this.#ownComment();
    const commenter = own?.commenter
      ?? comments.reduce((max, c) => Math.max(max, (c && c.commenter) ?? -1), -1) + 1;
    for (let i = comments.length - 1; i >= 0; i -= 1) {
      const c = comments[i];
      if (c && typeof c === 'object' && c.mine) comments.splice(i, 1);
    }
    comments.push({ comment: text, reason, mine: true, time_created: new Date().toISOString(), commenter,
      validation: vote });
    this.#refCard.setProperty('comments', comments);
  }

  /**
   * @param {string} action - The event, after its `Click_` / `KeyboardShortcut_` prefix.
   * @param {boolean} [viaKeyboard=false]
   */
  #log(action, viaKeyboard = false) {
    const refCard = this.#refCard;
    this.#tracker.push(
      `${viaKeyboard ? 'KeyboardShortcut' : 'Click'}_${action}`,
      { panoId: refCard.getProperty('pano_id') },
      { labelId: refCard.getProperty('label_id') },
    );
  }
}
