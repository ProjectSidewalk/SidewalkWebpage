/**
 * The card shown over the label being validated: its type, rating, tags, and description.
 *
 * This is the same component as Explore's hover card — one Twirl template (views/components/labelCard.scala.html),
 * one stylesheet pair in frontend/css/components/, and one populator (js/common/LabelCardView.js), which this feeds
 * from Validate's own Label object (#4726/#4730). It replaced a parallel implementation that painted white text
 * straight onto the raw label color, which failed WCAG AA for every label type (1.68:1 to 2.75:1); the label color
 * now lives in the type icon and the surface is white.
 *
 * A validator judges a label rather than changing it, so there is no Delete or Edit here and the card is not itself
 * a click target the way Explore's is. The exception is Expert Validate's type dropdown in the header, whose pick
 * goes to the menu as though it came from the menu's own picker (#5409). LabelVisibilityControl owns showing,
 * hiding, and anchoring the card, and hosts the Hide-label toggle.
 *
 * For an AI-generated label the card also carries the "AI can make mistakes" disclaimer (#5359). It is here rather
 * than in a tooltip on the marker's AI badge because hovering the marker is what opens this card, and a badge tooltip
 * would open on top of it.
 */

import i18next from 'i18next';
import { LabelCardView } from '../../common/LabelCardView.js';
import { LabelTypeDropdown } from '../../common/LabelTypePicker.js';
import { ShareWidget } from '../../common/share/ShareWidget.js';
import { util } from '../../common/utilities.js';
import '../../common/utilitiesSidewalk.js';
/** @typedef {import('./Label.js').Label} Label */
/** @typedef {import('./LabelContainer.js').LabelContainer} LabelContainer */
/** @typedef {import('./LabelVisibilityControl.js').LabelVisibilityControl} LabelVisibilityControl */
/** @typedef {import('../Tracker.js').Tracker} Tracker */

export class LabelCard {
  #card;
  #view;
  /** @type {ShareWidget} */
  #shareWidget;
  /** @type {?string} The rendered label's type, for the share click's analytics note. */
  #labelType = null;
  /** @type {?LabelTypeDropdown} Expert Validate only (#5409). */
  #typeDropdown = null;
  /** @type {LabelContainer} */
  #labelContainer;
  /** @type {LabelVisibilityControl} */
  #labelVisibilityControl;
  /** @type {Tracker} */
  #tracker;
  /** @type {(labelType: string) => void} Registered by the verdict menu (onTypePicked), which is built after. */
  #onTypePicked;
  /** @type {Array<() => void>} Run each time the card is redrawn: for a new label, or an edit to this one. */
  #renderedListeners = [];

  /**
   * @param {HTMLElement} card - The card element, holding the shared template's markup.
   * @param {LabelContainer} labelContainer - Whose current label the card describes, re-rendered as each is shown.
   * @param {LabelVisibilityControl} labelVisibilityControl - Owns showing and anchoring the card; told when an edit
   *     resizes it and when one of its popovers closes.
   * @param {Tracker} tracker - Logs the share and type-menu clicks.
   */
  constructor(card, labelContainer, labelVisibilityControl, tracker) {
    this.#card = card;
    this.#labelContainer = labelContainer;
    this.#labelVisibilityControl = labelVisibilityControl;
    this.#tracker = tracker;
    // No descriptionMaxLength: the description shows in full rather than truncated the way Explore's card does it.
    // Explore can afford to cut the text because clicking the label reopens the same description in an editable
    // field; here the card is the only place it appears, and it is often what tells a validator what the labeler
    // meant.
    this.#view = new LabelCardView(this.#card);

    // Built once and re-pointed at each label in render(), the way LabelDetail does it. Every label Validate serves
    // came from the back end, so its id is always real and the button is never in a state where it can't work.
    const trigger = /** @type {HTMLButtonElement} */ (document.getElementById('label-card-share'));
    this.#shareWidget = new ShareWidget(trigger, {
      // The card is anchored to the label's marker, which can sit anywhere in the pano.
      fitToViewport: true,
      onDismiss: () => labelVisibilityControl.handlePopoverDismissed(),
    });
    trigger.addEventListener('click', () => {
      // Only the opening click, and carrying the label type so the note matches Explore's.
      if (this.#shareWidget.isOpen()) return;
      tracker.push('Click_LabelCardShare', { labelType: this.#labelType });
    });

    const typePopover = this.#card.querySelector('.label-type-popover');
    if (typePopover) {
      this.#typeDropdown = new LabelTypeDropdown(this.#card.querySelector('.label-hover-card__type-dropdown'),
        /** @type {HTMLElement} */ (typePopover), {
          onOpen: () => this.#prepareTypePicker(),
          onPick: (labelType) => this.#onTypePicked(labelType),
          onClose: () => labelVisibilityControl.handlePopoverDismissed(),
        });
      this.#typeDropdown.setEditable(true);
    }

    labelContainer.onLabelReady((label) => this.render(label));
  }

  /**
   * Registers what acts on a type picked from the card's dropdown (#5409).
   * @param {(labelType: string) => void} listener
   */
  onTypePicked(listener) {
    this.#onTypePicked = listener;
  }

  /**
   * Registers what follows the card's text, told after each redraw.
   * @param {() => void} listener
   */
  onRendered(listener) {
    this.#renderedListeners.push(listener);
  }

  /** @returns {boolean} Whether the picker may open; if so it has been logged and drawn for the current label. */
  #prepareTypePicker() {
    if (this.#labelContainer.dropInputWhileLoading('LabelType')) return false;
    const label = this.#labelContainer.getCurrentLabel();
    const ownType = label.getProperty('oldLabelType');
    const picked = label.getProperty('newLabelType');
    this.#tracker.push('Click_LabelCardTypeMenu', { labelType: ownType });
    this.#typeDropdown.picker.render({ current: ownType, selected: picked === ownType ? null : picked });
    return true;
  }

  /**
   * The card's hide timer waits on this, since taking the card down would take an open popover with it, mid-choice.
   * @returns {boolean} Whether the share popover or the type dropdown is open.
   */
  isPopoverOpen() {
    return this.#shareWidget.isOpen() || Boolean(this.#typeDropdown?.isOpen());
  }

  /**
   * Closes the card's popovers, for when something takes the card away outright — the H key, a pan, the next label.
   * Each popover lives inside the card, so one left open would be invisible but still open, and the hide timer that
   * waits on isPopoverOpen() would never fire again.
   */
  closePopovers() {
    this.#shareWidget.close();
    this.#typeDropdown?.setOpen(false);
  }

  /**
   * Closes the type dropdown and puts focus back on its button, for an Escape pressed inside it.
   * @returns {boolean} Whether it was open, so the caller knows whether the Escape is spent.
   */
  closeTypeDropdown() {
    if (!this.#typeDropdown?.isOpen()) return false;
    this.#typeDropdown.setOpen(false);
    this.#typeDropdown.button.focus();
    return true;
  }

  /**
   * What the card says about a label, also what a screen reader is told of it (ValidateAnnouncer).
   *
   * @param {Label} label - The label to describe.
   * @returns {{labelType: string, severity: ?number, tagNames: string[], description: ?string, aiGenerated: boolean}}
   *     Display-ready facts, the tags by their localized names.
   */
  describe(label) {
    // Where these can be edited, the card shows what Submit would save rather than what the labeler filed — the
    // same values the menu's editors read, which an Undo puts back (#5409).
    const editable = Boolean(this.#typeDropdown);
    const tags = (editable ? label.getProperty('newTags') : label.getAuditProperty('tags')) ?? [];
    return {
      labelType: editable ? label.getProperty('newLabelType') : label.getAuditProperty('labelType'),
      severity: editable ? label.getProperty('newSeverity') : label.getAuditProperty('severity'),
      // Tags arrive as raw back-end strings; the card shows their localized names.
      tagNames: tags.map((tag) => i18next.t(`common:tag.${tag.replace(/:/g, '-')}`)),
      description: label.getAuditProperty('description'),
      aiGenerated: Boolean(label.getAuditProperty('aiGenerated')),
    };
  }

  /**
   * Fills the card in for the given label. Called once per label, when it is rendered onto the pano.
   *
   * @param {Label} label - The label whose information the card should show.
   */
  render(label) {
    const facts = this.describe(label);
    this.#labelType = label.getAuditProperty('labelType');

    this.#view.render(facts);
    this.#typeDropdown?.setType(facts.labelType);

    // An edit changes the card's size, and it is anchored to the marker by that size.
    this.#labelVisibilityControl.reanchorLabelCard();

    // Point the share control at this label's public permalink (#456). /label/:id renders the spotlight page and
    // serves the og:image that crawlers embed in the share card. Named by the type the label still has, since
    // that's what the link opens.
    const sharedType = label.getAuditProperty('labelType');
    const typeName = util.misc.labelTypeName(sharedType);
    const shareText = i18next.t('common:share.text', { labelType: typeName });
    this.#shareWidget.setTarget({
      url: `${window.location.origin}/label/${label.getAuditProperty('labelId')}`,
      title: shareText,
      text: shareText,
    });
    for (const listener of this.#renderedListeners) listener();
  }
}
