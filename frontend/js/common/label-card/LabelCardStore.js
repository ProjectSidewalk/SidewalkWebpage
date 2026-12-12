/**
 * One page's label cards (#6125): fetches `GET /v3/api/labelCards` once, indexes the cards, and answers which card, if
 * any, a label type, tag or Validate reason shows.
 *
 * Cards are written in English first, so a card shows only when its language matches the page's on the primary
 * subtag (`en-US` and `en-NZ` pages show `en` cards). On a page in any other language no card could show, so the
 * store never fetches, and every host keeps the hover it had before cards existed. Which languages have cards is the
 * backend's to say (`LabelCardCatalog.Language`, passed in by the page), not a list kept here.
 *
 * A failed fetch leaves the index empty; nothing throws, and hosts again keep their old hovers.
 *
 * @example
 * const labelCards = new LabelCardStore({ pageLanguage: 'en-US', cardLanguages: ['en'] });
 * labelCards.loadWhenIdle();
 * labelCards.loaded.then(() => labelCards.tagCard('CurbRamp', 'narrow'));
 */

/** @typedef {import('./labelCardHtml.js').LabelCard} LabelCard */

const ENDPOINT = '/v3/api/labelCards';

/**
 * @param {?string} language - A BCP 47 tag, e.g. `en-NZ`.
 * @returns {string} Its primary subtag, lowercased: `en`.
 */
const primarySubtag = (language) => String(language ?? '').split('-')[0].toLowerCase();

export class LabelCardStore {
  #pageLanguage;
  #cardLanguages;
  #fetch;
  /** @type {Map<string, LabelCard>} Cards by `kind|labelType|tag or reason`. */
  #index = new Map();
  /** @type {?Promise<void>} */
  #loading = null;
  /** @type {() => void} */
  #settle;

  /**
   * Settles once `load` has finished, cards or not, so a host that built its controls earlier can add the cards to
   * them. Never settles when nothing asks the store to load.
   * @type {Promise<void>}
   */
  loaded;

  /**
   * @param {object} options
   * @param {string} options.pageLanguage - The page's language, e.g. `en-US`.
   * @param {string[]} options.cardLanguages - The languages cards are written in, from the backend.
   * @param {typeof window.fetch} [options.fetch] - Stand-in for `window.fetch`, for tests.
   */
  constructor({ pageLanguage, cardLanguages, fetch = (...args) => window.fetch(...args) }) {
    this.#pageLanguage = primarySubtag(pageLanguage);
    this.#cardLanguages = new Set((cardLanguages ?? []).map(primarySubtag));
    this.#fetch = fetch;
    this.loaded = new Promise((resolve) => {
      this.#settle = resolve;
    });
  }

  /** @returns {boolean} Whether any card could show on this page, i.e. cards exist in the page's language. */
  canShowCards() {
    return this.#cardLanguages.has(this.#pageLanguage);
  }

  /**
   * Fetches the cards, once; later calls share the first one's promise. Does nothing on a page no card could show on.
   * @returns {Promise<void>} Settles when the cards are in (or known not to be coming); never rejects.
   */
  load() {
    this.#loading ??= this.#fetchCards().finally(() => this.#settle());
    return this.#loading;
  }

  /**
   * Loads once the browser is idle, so fetching cards never competes with starting the tool.
   * @returns {Promise<void>} As `load`.
   */
  loadWhenIdle() {
    return new Promise((resolve) => {
      // Safari has no requestIdleCallback; a zero timeout still waits for the current task to finish.
      const whenIdle = typeof window.requestIdleCallback === 'function'
        ? (cb) => window.requestIdleCallback(cb, { timeout: 5000 })
        : (cb) => window.setTimeout(cb, 0);
      whenIdle(() => resolve(this.load()));
    });
  }

  /**
   * @param {string} labelType - E.g. `CurbRamp`.
   * @returns {?LabelCard} The label type's card, or null when it has none this page can show.
   */
  labelTypeCard(labelType) {
    return this.#lookup('label_type', labelType, '');
  }

  /**
   * @param {string} labelType - E.g. `CurbRamp`.
   * @param {string} tag - The tag's name as `/label/tags` spells it, e.g. `narrow`.
   * @returns {?LabelCard} The tag's card, or null when it has none this page can show.
   */
  tagCard(labelType, tag) {
    return this.#lookup('tag', labelType, tag);
  }

  /**
   * @param {string} labelType - E.g. `CurbRamp`.
   * @param {string} reason - A Validate reason id, e.g. `driveway`.
   * @returns {?LabelCard} The reason's card, or null when it has none this page can show.
   */
  reasonCard(labelType, reason) {
    return this.#lookup('validation_reason', labelType, reason);
  }

  /** @returns {Promise<void>} Fills the index from the endpoint; logs and leaves it empty on any failure. */
  async #fetchCards() {
    if (!this.canShowCards()) return;
    try {
      const response = await this.#fetch(ENDPOINT);
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      /** @type {{label_cards: LabelCard[]}} */
      const { label_cards: cards } = await response.json();
      for (const card of cards) {
        const name = card.tag ?? card.validation_reason ?? '';
        this.#index.set(LabelCardStore.#key(card.kind, card.label_type, name), card);
      }
    } catch (err) {
      console.warn('Label cards could not be loaded; hovers stay as they were.', err);
      this.#index.clear();
    }
  }

  /**
   * @param {string} kind
   * @param {string} labelType
   * @param {string} name - The tag or reason, or '' for a label type.
   * @returns {?LabelCard} The card, if there is one in the page's language.
   */
  #lookup(kind, labelType, name) {
    const card = this.#index.get(LabelCardStore.#key(kind, labelType, name)) ?? null;
    return card !== null && primarySubtag(card.language) === this.#pageLanguage ? card : null;
  }

  /**
   * @param {string} kind
   * @param {string} labelType
   * @param {string} name
   * @returns {string} The index key.
   */
  static #key(kind, labelType, name) {
    return `${kind}|${labelType}|${name}`;
  }
}
