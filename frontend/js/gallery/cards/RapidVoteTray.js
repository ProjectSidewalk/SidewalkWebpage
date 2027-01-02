/**
 * The votes cast since the page opened in rapid validation (#6242), counted by answer at the bottom of the window.
 * Pressing a count shows its labels, and picking one of those opens its expanded view, where the vote can be changed.
 * RapidValidation says when a vote is counted. Nothing is kept past the page.
 */

import i18next from 'i18next';
import { util } from '../../common/utilities.js';
import '../../common/utilitiesSidewalk.js';
/** @typedef {import('./Card.js').Card} Card */
/** @typedef {import('../data/Tracker.js').Tracker} Tracker */
/** @typedef {'Agree'|'Disagree'|'Unsure'} Vote */

/**
 * Opens the expanded view on cards already voted on.
 * @callback OpenCards
 * @param {Card[]} cards
 * @param {number} at - The index of the one to open.
 * @param {(last: Card) => void} onClose - Gets the card the view was on when it closed.
 * @returns {void}
 */

/** @type {Array<{vote: Vote, glyph: string}>} */
const ANSWERS = [
  { vote: 'Agree', glyph: '✓' },
  { vote: 'Disagree', glyph: '✗' },
  { vote: 'Unsure', glyph: '?' },
];

export class RapidVoteTray {
  /** @type {Map<Card, Vote>} In the order the votes were counted. */
  #votes = new Map();

  /** @type {Set<Card>} Cards whose photo is still on its way here, which aren't shown as counted until it lands. */
  #arriving = new Set();

  #tracker;
  #panel;

  /** @type {Map<Vote, HTMLButtonElement>} */
  #buttons = new Map();

  /** @type {?Vote} The answer whose labels are showing. */
  #shown = null;

  #openCards;

  /**
   * @param {HTMLElement} root - The empty element to fill.
   * @param {Tracker} tracker
   * @param {object} view - The expanded view, which isn't built yet.
   * @param {() => boolean} view.isOpen
   * @param {OpenCards} view.openCards
   */
  constructor(root, tracker, { isOpen, openCards }) {
    this.#tracker = tracker;
    this.#openCards = openCards;

    this.#panel = document.createElement('div');
    this.#panel.className = 'rapid-votes__panel';
    this.#panel.id = 'gallery-rapid-votes-panel';
    const bar = document.createElement('div');
    bar.className = 'rapid-votes__bar';
    bar.append(...ANSWERS.map(({ vote, glyph }) => this.#buildCount(vote, glyph)));
    root.setAttribute('role', 'group');
    root.setAttribute('aria-label', i18next.t('gallery:rapid-votes'));
    root.append(bar, this.#panel); // The counts first, so Tab goes from them to the labels; CSS puts them below.
    root.addEventListener('keydown', (e) => {
      // One held on the expanded view's close button, which hands focus back here, would press what it lands on.
      if (e.key === 'Enter' && e.repeat) e.preventDefault();
    });

    document.addEventListener('pointerdown', (e) => {
      // The expanded view opens over the panel, which is still there to pick another label from once that closes.
      if (this.#shown && !isOpen() && !root.contains(/** @type {Node} */ (e.target))) this.#close('outside');
    });
    document.addEventListener('keydown', (e) => {
      if (e.key !== 'Escape' || !this.#shown || isOpen()) return;
      if (root.contains(document.activeElement)) this.#buttons.get(this.#shown).focus();
      this.#close('escape');
    });
    this.#draw();
  }

  /**
   * @param {Vote} vote
   * @param {string} glyph
   * @returns {HTMLButtonElement}
   */
  #buildCount(vote, glyph) {
    const button = document.createElement('button');
    button.type = 'button';
    button.className = `rapid-votes__count rapid-votes__count--${vote.toLowerCase()}`;
    button.setAttribute('aria-controls', this.#panel.id);
    button.innerHTML = `<span aria-hidden="true">${glyph}</span>
      <span class="rapid-votes__answer">${util.escapeHTML(i18next.t(`common:${vote.toLowerCase()}`))}</span>
      <strong></strong>`;
    button.addEventListener('click', () => {
      if (this.#shown === vote) {
        this.#close('count');
        return;
      }
      this.#shown = vote;
      this.#draw();
      this.#tracker.push('RapidVotesOpen', null, { vote, count: this.#counted(vote).length });
    });
    this.#buttons.set(vote, button);
    return button;
  }

  /** @param {'count'|'outside'|'escape'} via */
  #close(via) {
    this.#tracker.push('RapidVotesClose', null, { vote: this.#shown, via });
    this.#shown = null;
    this.#draw();
  }

  /**
   * @param {Vote} vote
   * @returns {HTMLElement} Its count, for a photo to fly to.
   */
  countOf(vote) {
    return this.#buttons.get(vote);
  }

  /**
   * Takes in a vote whose photo is about to come here. It shows once `land` is called.
   * @param {Card} card
   */
  expect(card) {
    this.#votes.delete(card); // So a label voted on again is the newest.
    this.#votes.set(card, card.getProperty('user_validation'));
    this.#arriving.add(card);
    this.#draw(); // It may have been showing for an earlier vote.
  }

  /**
   * Shows a vote taken in before.
   * @param {Card} card
   * @returns {boolean} False when it was taken back on the way.
   */
  land(card) {
    if (!this.#arriving.delete(card)) return false;
    this.#draw();
    return true;
  }

  /**
   * Counts a vote at once, with no photo to wait for.
   * @param {Card} card
   */
  add(card) {
    this.expect(card);
    this.land(card);
  }

  /**
   * @param {Card} card
   * @returns {boolean} Whether it has a vote here, one on its way included.
   */
  has(card) {
    return this.#votes.has(card);
  }

  /** @param {Card} card - Its vote is being taken back. */
  remove(card) {
    this.#arriving.delete(card);
    if (this.#votes.delete(card)) this.#draw();
  }

  /** @param {Card} card - Its vote may have changed since it was counted, as it can in the expanded view. */
  sync(card) {
    if (!this.#votes.has(card)) return;
    const vote = card.getProperty('user_validation');
    if (!vote) {
      this.remove(card);
      return;
    }
    this.#votes.set(card, vote);
    this.#draw();
  }

  /**
   * @param {Vote} vote
   * @returns {Card[]} The cards counted under it, newest first.
   */
  #counted(vote) {
    return [...this.#votes].filter(([card, v]) => v === vote && !this.#arriving.has(card)).map(([card]) => card)
      .reverse();
  }

  #draw() {
    for (const [vote, button] of this.#buttons) {
      button.querySelector('strong').textContent = this.#counted(vote).length.toLocaleString(i18next.language);
      button.setAttribute('aria-expanded', String(this.#shown === vote));
    }
    this.#panel.hidden = !this.#shown;
    if (this.#shown) this.#drawPanel(this.#shown);
    else this.#panel.replaceChildren();
  }

  /** @param {Vote} vote */
  #drawPanel(vote) {
    const cards = this.#counted(vote);
    const focusedId = /** @type {?HTMLElement} */ (document.activeElement?.closest('.rapid-votes__label'))
      ?.dataset.labelId;

    const heading = document.createElement('h2');
    heading.className = 'rapid-votes__heading';
    heading.textContent = i18next.t(`gallery:rapid-votes-${vote.toLowerCase()}`, { count: cards.length });
    this.#panel.replaceChildren(heading);
    if (cards.length > 0) {
      const hint = document.createElement('p');
      hint.className = 'rapid-votes__hint';
      hint.textContent = i18next.t('gallery:rapid-votes-hint');
      const list = document.createElement('ul');
      list.className = 'rapid-votes__labels';
      list.append(...cards.map((card, i) => {
        const item = document.createElement('li');
        item.append(this.#buildLabel(card, () => {
          this.#tracker.push('RapidVotesLabelClick', null, { labelId: card.getLabelId(), vote });
          this.#openCards(cards, i, (last) => this.#focusLabel(last));
        }));
        return item;
      }));
      this.#panel.append(hint, list);
    }
    if (focusedId) this.#panel.querySelector(`[data-label-id="${focusedId}"]`)?.focus();
  }

  /**
   * @param {Card} card
   * @param {() => void} onPick
   * @returns {HTMLButtonElement} Its photo with its marker, over its label type.
   */
  #buildLabel(card, onPick) {
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'rapid-votes__label';
    button.dataset.labelId = String(card.getLabelId());
    const photo = document.createElement('span');
    photo.className = 'rapid-votes__photo';
    const el = card.getElement();
    const picture = /** @type {?HTMLImageElement} */ (
      el.querySelector('.static-gallery-image:not(.static-gallery-image--missing)'));
    if (picture) {
      const img = document.createElement('img');
      img.src = picture.src;
      img.alt = '';
      photo.append(img);
      const marker = el.querySelector('.gallery-marker-wrapper');
      if (marker) photo.append(marker.cloneNode(true));
    }
    button.append(photo, util.misc.labelTypeName(card.getLabelType()));
    button.addEventListener('click', onPick);
    return button;
  }

  /**
   * Puts focus back where the expanded view was opened from, now that it has closed.
   * @param {Card} card - The one it was on, which a changed vote may have moved to another count.
   */
  #focusLabel(card) {
    const label = /** @type {?HTMLElement} */ (this.#panel.querySelector(`[data-label-id="${card.getLabelId()}"]`));
    // The panel may have been closed beside the open view.
    (label ?? this.#buttons.get(this.#shown ?? this.#votes.get(card) ?? 'Agree')).focus();
  }
}
