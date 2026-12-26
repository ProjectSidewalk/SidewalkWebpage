/** Stacks and dismisses the admin-managed site banner. */
export class SiteBanner {
  static HEIGHT_VAR = '--site-banner-height';

  #stack;

  /** @param {HTMLElement} stack - The site-banner stack. */
  constructor(stack) {
    this.#stack = stack;
    for (const banner of stack.querySelectorAll('.site-banner')) {
      banner.querySelector('.site-banner-close').addEventListener('click', () => this.#hide(banner));
    }
    this.updateHeight();
    window.addEventListener('load', () => this.updateHeight());
    window.addEventListener('resize', () => this.updateHeight());
  }

  #hide(banner) {
    try {
      window.localStorage.setItem(banner.dataset.storageKey, 'true');
    } catch {
      // localStorage can be unavailable; hiding for this visit still works.
    }
    banner.classList.add('ps-hidden');
    this.updateHeight();
  }

  /** Publishes the visible stack height and refreshes the combined reserved banner offset. */
  updateHeight() {
    const position = window.getComputedStyle(this.#stack).position;
    const height = position === 'fixed' ? this.#stack.offsetHeight : 0;
    document.documentElement.style.setProperty(SiteBanner.HEIGHT_VAR, `${height}px`);
    const testBanner = document.querySelector('.test-server-banner:not(.ps-hidden)');
    const testHeight = testBanner && window.getComputedStyle(testBanner).position === 'fixed'
      ? testBanner.offsetHeight
      : 0;
    document.documentElement.style.setProperty('--test-banner-height',
      `${height + testHeight}px`);
  }
}

const stack = document.querySelector('.site-banner-stack');
if (stack) new SiteBanner(stack);
