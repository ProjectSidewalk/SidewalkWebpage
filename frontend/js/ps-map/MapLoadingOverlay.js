import i18next from 'i18next';

/**
 * Load-state overlay for the label maps: the animated loading icon with a live elapsed-time counter while the
 * label feed streams in, and a retryable error card when it fails.
 *
 * The map itself is ready in about a second, but the feed can be tens of megabytes (Seattle is ~87 MB), during
 * which the sidebar sits greyed with no cue that work is happening. Elapsed time rather than a progress bar:
 * the response is gzipped, so Content-Length is the compressed size, and the label count isn't known until the
 * payload has fully parsed — neither yields an honest percentage.
 *
 * The error state is driven by the caller's error handling, not by anything observed here. The feed is a
 * chunked 200, so a stream that dies mid-flight arrives as a truncated body under a success status and only
 * surfaces when the JSON parse throws (#3932).
 *
 * A status line under the counter carries what a page knows about the wait that the clock doesn't — the
 * AccessScore tool's "scores aren't ready yet, retrying in N s" when the server has said so (#5418). It lives inside
 * the `aria-live` region, so a screen reader hears each update without the page re-announcing the whole card.
 *
 * Markup comes from the shared `common.mapLoadingOverlay` Twirl partial, so /labelMap, /admin/label-map and
 * /accessScore present the same thing.
 */
export class MapLoadingOverlay {
  #root;
  #loadingCard;
  #errorCard;
  #elapsedEl;
  #statusEl;
  #retryButton;
  #timer = null;
  #failed = false;

  /**
   * @param {object} [options]
   * @param {Function} [options.onRetry] - Invoked when retry is pressed — with viewport label loading, this is
   *     where the page re-issues the feed request (ViewportLabelLoader.refetch). Defaults to reloading the page.
   */
  constructor({ onRetry } = {}) {
    this.#root = document.getElementById('labelmap-loading');
    if (!this.#root) return; // Page didn't include the partial; every method below then no-ops.
    this.#loadingCard = document.getElementById('labelmap-loading-card');
    this.#errorCard = document.getElementById('labelmap-error-card');
    this.#elapsedEl = document.getElementById('labelmap-loading-elapsed');
    this.#statusEl = document.getElementById('labelmap-loading-status');
    this.#retryButton = document.getElementById('labelmap-retry');
    this.#retryButton.addEventListener('click', () => {
      // A retry is a fresh attempt: clear the failure latch and put the loading icon back up for immediate feedback.
      this.#failed = false;
      this.show();
      if (onRetry) onRetry();
      else window.location.reload();
    });
  }

  /** @returns {boolean} Whether the overlay (loading icon or error card) is currently covering the map. */
  isVisible() {
    return this.#root ? !this.#root.hidden : false;
  }

  /**
   * Shows the loading icon card and starts the elapsed-time counter.
   *
   * No-ops once the load has failed. The two callers race: this one fires from the map's `load` event, while
   * `showError` fires from the data promise, and a feed that fails fast loses that race — without the guard a
   * late `show()` would replace the error card with a loading icon that never stops.
   */
  show() {
    if (!this.#root || this.#failed) return;
    const start = performance.now();
    const renderElapsed = () => {
      const seconds = ((performance.now() - start) / 1000).toFixed(1);
      this.#elapsedEl.textContent = i18next.t('labelmap:loading-elapsed', { seconds });
    };
    renderElapsed();
    this.#loadingCard.hidden = false;
    this.#errorCard.hidden = true;
    this.#root.setAttribute('aria-busy', 'true');
    this.#root.hidden = false;
    this.#stopTimer(); // Guard against a second show() leaving the first interval running.
    this.#timer = setInterval(renderElapsed, 100);
  }

  /** Hides the overlay entirely. Call once the map's data has rendered. */
  hide() {
    if (!this.#root) return;
    this.#stopTimer();
    this.setStatus('');
    this.#root.hidden = true;
  }

  /**
   * Sets, or with an empty string clears, the status line under the elapsed time. Independent of `show()`, which
   * the map's `load` event fires: a feed can report its wait before or after the map is ready, and neither order
   * may lose the message.
   *
   * @param {string} text - What to say about the wait; empty hides the line.
   */
  setStatus(text) {
    if (!this.#statusEl) return;
    this.#statusEl.textContent = text;
    this.#statusEl.hidden = !text;
  }

  /**
   * Swaps the loading icon for the error card, keeping the overlay up so the failure is visible rather than leaving
   * a silently empty map. Focus moves to retry so keyboard users land on the only available action.
   */
  showError() {
    if (!this.#root) return;
    this.#failed = true;
    this.#stopTimer();
    this.setStatus('');
    this.#loadingCard.hidden = true;
    this.#errorCard.hidden = false;
    this.#root.setAttribute('aria-busy', 'false');
    this.#root.hidden = false;
    this.#retryButton.focus();
  }

  #stopTimer() {
    if (this.#timer) {
      clearInterval(this.#timer);
      this.#timer = null;
    }
  }
}
