/**
 * Tells a screen reader what changed on Validate (#4235): each label as it comes up, and the screens that end a
 * mission.
 *
 * A vote moves the tool on by itself while focus stays on the button just pressed, so without this nothing says that
 * there is a new label, what it is, or how far along the mission is. The question on the page can't be the live region:
 * it is the same for every label of a mission, so its text never changes.
 */

import i18next from 'i18next';
import { LabelCardView } from '../../common/LabelCardView.js';
import { util } from '../../common/utilities.js';
import '../../common/utilitiesSidewalk.js';
/** @typedef {import('../../common/Gate.js').Gate} Gate */
/** @typedef {import('../label/LabelCard.js').LabelCard} LabelCard */
/** @typedef {import('../label/LabelContainer.js').LabelContainer} LabelContainer */
/** @typedef {import('../mission/Mission.js').Mission} Mission */
/** @typedef {import('../mission/MissionContainer.js').MissionContainer} MissionContainer */

export class ValidateAnnouncer {
  /**
   * How long the region stays empty before a write, in milliseconds. Emptying it first makes text that repeats a
   * change that is announced. The wait also lets an undo roll the mission back, and page load reveal the tool and
   * create its first mission, all of which follow right behind the label or dead end they belong to.
   */
  static DELAY_MS = 100;

  /** @type {HTMLElement} */
  #region;
  /** @type {Gate} */
  #gate;
  /** @type {LabelContainer} */
  #labelContainer;
  /** @type {MissionContainer} */
  #missionContainer;
  /** @type {LabelCard} */
  #labelCard;

  /** @type {boolean} Whether the label on screen has yet to be announced. */
  #labelWaiting = false;
  /** @type {boolean} Whether the region's text, written or about to be, is a label's rather than a status. */
  #isLabel = false;
  /** @type {string} The label as it was described when it was last spoken, to tell when an edit outdates that. */
  #spokenFacts = '';
  /** @type {ReturnType<typeof setTimeout>|undefined} The one write to come, so that a later one always replaces it. */
  #timer;
  /** @type {?Mission} The mission last named, so that only its first label is introduced with it. */
  #namedMission = null;

  /**
   * @param {HTMLElement} region - The visually hidden live region, outside anything marked busy during a load.
   * @param {Gate} gate - Held while something covers or locks the tool; a label waits for it to open.
   * @param {LabelContainer} labelContainer - Says when a label is on screen and when the next one starts loading.
   * @param {MissionContainer} missionContainer - The mission whose progress places the label.
   * @param {LabelCard} labelCard - Describes the label, so that what is heard is what the card shows.
   */
  constructor(region, gate, labelContainer, missionContainer, labelCard) {
    this.#region = region;
    this.#gate = gate;
    this.#labelContainer = labelContainer;
    this.#missionContainer = missionContainer;
    this.#labelCard = labelCard;

    labelContainer.onLabelShown(() => {
      this.#labelWaiting = true;
      if (!gate.isHeld()) this.#scheduleLabel();
    });
    gate.onChanged((held) => {
      if (!held && this.#labelWaiting) this.#scheduleLabel();
    });
    // A status stays: the next mission's first label starts loading right behind "Great Job!".
    labelContainer.onLoadingChange((loading) => {
      if (!loading) return;
      this.#labelWaiting = false;
      if (this.#isLabel) this.#clear();
    });
    // An edit isn't announced, since the control that made it says so; but the old text would contradict the card.
    labelCard.onRendered(() => {
      if (this.#isLabel && this.#facts() !== this.#spokenFacts) region.replaceChildren();
    });
  }

  /**
   * Announces a screen that has just come up, whatever the gate: that screen is usually what holds it.
   * @param {string[]} parts - The screen's text, as plain text.
   */
  say(parts) {
    this.#clear();
    this.#isLabel = false;
    this.#timer = setTimeout(() => this.#write(parts), ValidateAnnouncer.DELAY_MS);
  }

  /** Announces the label on screen after the delay, unless something covers it by then; it then waits for the gate. */
  #scheduleLabel() {
    this.#clear();
    this.#isLabel = true;
    this.#timer = setTimeout(() => {
      if (this.#gate.isHeld()) return;
      this.#labelWaiting = false;
      this.#spokenFacts = this.#facts();
      this.#write(this.#describeLabel());
    }, ValidateAnnouncer.DELAY_MS);
  }

  /** @returns {string} Everything the card says about the label on screen, in a form that can be compared. */
  #facts() {
    return JSON.stringify(this.#labelCard.describe(this.#labelContainer.getCurrentLabel()));
  }

  /**
   * What to say about the label on screen. What a validator needs every time comes first, so that the next key press
   * cuts off only the details.
   * @returns {string[]} The parts, in the order they are spoken.
   */
  #describeLabel() {
    const mission = /** @type {Mission} */ (this.#missionContainer.getCurrentMission());
    const missionType = mission.getProperty('labelType');
    const missionLength = mission.getProperty('labelsValidated');
    const { labelType, severity, tagNames, description, aiGenerated }
      = this.#labelCard.describe(this.#labelContainer.getCurrentLabel());
    const parts = [];

    if (mission !== this.#namedMission) {
      this.#namedMission = mission;
      parts.push(i18next.t('validate:mission-start-tutorial.mst-instruction-2', {
        nLabels: missionLength, labelType: util.misc.labelTypeName(missionType),
      }));
    }
    parts.push(
      ValidateAnnouncer.#withoutMarkup(i18next.t(`validate:top-ui.title.${util.camelToKebab(missionType)}`)),
      i18next.t('common:list-position', { k: (mission.getProperty('labelsProgress') ?? 0) + 1, n: missionLength }),
    );

    // Expert Validate, back on a label whose type was changed: the rating and tags below are the new type's.
    if (labelType !== missionType) parts.push(util.misc.labelTypeName(labelType));
    const rating = LabelCardView.ratingText(labelType, severity);
    if (rating) parts.push(rating);
    if (aiGenerated) parts.push(i18next.t('common:ai-generated-label'));
    if (tagNames.length > 0) parts.push(`${i18next.t('common:tags')}: ${tagNames.join(', ')}`);
    const text = description?.trim();
    if (text) parts.push(`${i18next.t('common:description')}: ${text}`);
    return parts;
  }

  /**
   * @param {string} html - A translation that carries its own markup.
   * @returns {string} Its text.
   */
  static #withoutMarkup(html) {
    return new DOMParser().parseFromString(html, 'text/html').body.textContent;
  }

  /**
   * @param {string[]} parts - One paragraph each, so that a screen reader pauses between them.
   */
  #write(parts) {
    this.#region.replaceChildren(...parts.map((part) => {
      const paragraph = document.createElement('p');
      // The soft hyphens in German type names are for line breaks, and can break a word up when it is read aloud.
      paragraph.textContent = part.replaceAll('\u00AD', '');
      return paragraph;
    }));
  }

  /** Empties the region and drops the write to come, if any. */
  #clear() {
    clearTimeout(this.#timer);
    this.#region.replaceChildren();
  }
}
