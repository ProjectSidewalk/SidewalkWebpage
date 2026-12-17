/**
 * The Continue page (#6145): asks the server for an anonymous account once a person has acted, then goes on to the
 * page the visitor wanted. A crawler never acts, so it gets no account.
 */
import { rememberPersonActed, whenFirstInputLands } from './personInput.js';

// Left in the tab when an account is made. Found on this page again, it means the account's cookie wasn't kept.
const ACCOUNT_MADE_KEY = 'sidewalk_account_made';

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

  // Whether the missing cookies have been logged, so each press of the button doesn't log them again.
  #loggedNoCookies = false;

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
    if (ContinuePage.#accountWasLost()) {
      this.#showNoCookies();
      return;
    }
    whenFirstInputLands().then((input) => {
      if (!this.#choseSomethingElse(input)) this.#makeAccount();
    });
  }

  /**
   * @returns {boolean} Whether this tab was given an account and is back here without it, which only happens when
   *     the browser didn't keep the account's cookie.
   */
  static #accountWasLost() {
    try {
      const made = window.sessionStorage.getItem(ACCOUNT_MADE_KEY) !== null;
      window.sessionStorage.removeItem(ACCOUNT_MADE_KEY);
      return made;
    } catch {
      return false;
    }
  }

  /**
   * @param {Event} [input] - The person's first input; none if it came on an earlier page.
   * @returns {boolean} Whether it was a press on a link or button other than this page's own, such as the navbar's
   *     "Sign in". Going on to the page they first asked for would take them away from what they just chose.
   */
  #choseSomethingElse(input) {
    if (!input || input.type === 'pointermove' || !(input.target instanceof Element)) return false;
    const control = input.target.closest('a, button, input, select, summary');
    return control !== null && !this.#form.contains(control);
  }

  /** Says cookies are needed. Logged, so we can tell how many visitors this turns away. */
  #showNoCookies() {
    this.#showError(this.#messages.cookies);
    if (this.#loggedNoCookies) return;
    this.#loggedNoCookies = true;
    window.logWebpageActivity?.('AnonSignUp_CookiesNotKept');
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
    // A browser that keeps no cookies couldn't keep the account either, so none is made for it.
    if (!rememberPersonActed()) {
      this.#showNoCookies();
      return;
    }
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
        try {
          window.sessionStorage.setItem(ACCOUNT_MADE_KEY, '1');
        } catch {
          // No tab storage here: a browser that then drops the account's cookie isn't told why it is back.
        }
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
