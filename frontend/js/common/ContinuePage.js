/**
 * The Continue page (#6145): asks the server for an anonymous account once a person has acted, then goes on to the
 * page the visitor wanted. A crawler never acts, so it gets no account.
 */
import { whenFirstInputLands } from './personInput.js';

export class ContinuePage {
  /** @type {HTMLFormElement} */
  #form;

  /** @type {HTMLButtonElement} */
  #button;

  /** @type {HTMLElement} */
  #held;

  /** @type {HTMLElement} */
  #errorBox;

  /** @type {{error: string, cookies: string}} */
  #messages;

  /** @type {(url: string) => void} */
  #navigate;

  // Whether a request for the account is out, so a press during it doesn't ask for a second one.
  #asking = false;

  /**
   * @param {object} page
   * @param {HTMLFormElement} page.form - The form whose button asks for the account; it carries the CSRF token.
   * @param {HTMLElement} page.held - The text and the form, which the stylesheet holds back for a moment.
   * @param {HTMLElement} page.errorBox - The alert, hidden until something goes wrong.
   * @param {{error: string, cookies: string}} page.messages - The translated error texts.
   * @param {(url: string) => void} [page.navigate] - Goes to the next page. It takes this page's place in the
   *     tab's history, so Back doesn't land here.
   */
  constructor({ form, held, errorBox, messages, navigate = (url) => window.location.replace(url) }) {
    this.#form = form;
    this.#button = form.querySelector('button');
    this.#held = held;
    this.#errorBox = errorBox;
    this.#messages = messages;
    this.#navigate = navigate;
  }

  /** Asks for the account at the person's first input, or when they press the button. */
  start() {
    this.#form.addEventListener('submit', (event) => {
      event.preventDefault();
      this.#makeAccount();
    });
    // Making another account on every input would loop, so the visitor is told and only the button tries again.
    if (ContinuePage.#cookieWasDropped()) this.#showError(this.#messages.cookies);
    else whenFirstInputLands().then(() => this.#makeAccount());
  }

  /**
   * @returns {boolean} Whether the browser came here from this same page, which only happens when an account was
   *     just made and the browser didn't keep its cookie.
   */
  static #cookieWasDropped() {
    if (!document.referrer) return false;
    const referrer = new URL(document.referrer);
    return referrer.origin === window.location.origin && referrer.pathname === window.location.pathname;
  }

  /**
   * Shows what went wrong, with the button there to try again.
   * @param {string} message - The translated message.
   */
  #showError(message) {
    this.#errorBox.querySelector('p').textContent = message;
    this.#errorBox.hidden = false;
    this.#held.classList.remove('au-held');
  }

  /** Asks for the account, then goes on to the page the visitor wanted. */
  async #makeAccount() {
    if (this.#asking) return;
    this.#asking = true;
    this.#errorBox.hidden = true;
    this.#button.classList.add('is-loading');
    let message = this.#messages.error;
    try {
      const token = /** @type {HTMLInputElement} */ (this.#form.elements.namedItem('csrfToken')).value;
      // Posted to this page's own address, which carries where the visitor was going.
      const response = await fetch(window.location.href, {
        method: 'POST',
        headers: {
          'Csrf-Token': token,
          'X-Requested-With': 'XMLHttpRequest',
          // Logged by the server: how long this page was open shows whether people notice the stop.
          'X-Waited-Ms': String(Math.round(performance.now())),
        },
      });
      if (response.ok) {
        const { next } = await response.json();
        this.#navigate(`${next}${window.location.hash}`);
        return;
      }
      // Being asked too often is the one refusal whose own text is worth showing; it is already translated.
      if (response.status === 429) message = await response.text();
    } catch {
      // The request never got an answer; the general message covers it.
    }
    this.#showError(message);
    this.#button.classList.remove('is-loading');
    this.#asking = false;
  }
}
