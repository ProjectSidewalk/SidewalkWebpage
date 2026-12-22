/** @typedef {import('./Card.js').Card} Card */

/**
 * A Card Bucket to store Cards of a certain label type.
 */

export class CardBucket {
  #bucket;

  /**
   * @param {Card[]} [inputCards] - List of Cards in order received from database.
   */
  constructor(inputCards) {
    this.#bucket = inputCards || [];
  }

  /**
   * Add a Card to bucket.
   *
   * @param {Card} card - Card to add.
   */
  push(card) {
    this.#bucket.push(card);
  }

  /**
   * Filters cards upon a non-empty array of tags.
   *
   * @param {*} tags - Tags to filter upon.
   */
  filterOnTags(tags) {
    if (tags !== undefined && tags.length > 0) {
      const tagSet = new Set(tags);
      this.#bucket = this.#bucket.filter((card) => card.getProperty('tags').some((tag) => tagSet.has(tag)));
    }
  }

  /**
   * Filters cards upon a non-empty array of severities.
   *
   * @param {*} severities - Severities to filter upon.
   */
  filterOnSeverities(severities) {
    if (severities !== undefined && severities.length > 0) {
      const severitySet = new Set(severities);
      this.#bucket = this.#bucket.filter((card) => {
        const sev = card.getProperty('severity');
        return severitySet.has(sev === null || sev === undefined ? 'null' : String(sev));
      });
    }
  }

  /**
   * Filters cards upon an array of validation options.
   *
   * @param {*} validationOptions - Validation Options to filter upon.
   */
  filterOnValidationOptions(validationOptions) {
    const validationOptionsSet = new Set(validationOptions);
    this.#bucket = this.#bucket.filter((card) => validationOptionsSet.has(card.getProperty('correctness')));
  }

  /**
   * Return all Cards in bucket.
   */
  getCards() {
    return this.#bucket;
  }

  /**
   * Return how many Cards are in bucket.
   */
  getSize() {
    return this.#bucket.length;
  }

  /**
   * Return a copy of this CardBucket. This is not a deepcopy (the cards themselves are not copied).
   */
  copy() {
    return new CardBucket([...this.#bucket]);
  }

  /**
   * @param {number} index - A position in the bucket.
   * @returns {Card|undefined} The card at that position, if there is one.
   */
  getCardByIndex(index) {
    return this.#bucket[index];
  }

  /**
   * @param {Card} card - The card to look for.
   * @returns {number} Its position in the bucket, or -1 if it isn't there.
   */
  indexOf(card) {
    return this.#bucket.indexOf(card);
  }

  /**
   * @param {number} index - The position to empty; the cards after it move up one.
   * @returns {Card|undefined} The card that was there.
   */
  removeAt(index) {
    return this.#bucket.splice(index, 1)[0];
  }

  /**
   * Puts a card in a position, replacing the one there. No other card moves.
   * @param {number} index
   * @param {Card} card
   */
  setAt(index, card) {
    this.#bucket[index] = card;
  }

  /**
   * Puts a card in at a position; the cards from there on move down one.
   * @param {number} index
   * @param {Card} card
   */
  insertAt(index, card) {
    this.#bucket.splice(index, 0, card);
  }

  /**
   * @param {string} imageId - The id on a card's image element (Card.getImageId()).
   * @returns {number} The position of the card showing that image, or -1 if none does.
   */
  findCardIndexByImageId(imageId) {
    return this.#bucket.findIndex((card) => card.getImageId() === imageId);
  }
}
