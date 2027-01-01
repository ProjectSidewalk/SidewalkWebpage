/** Entry point for the Continue page a visitor with no account passes on the way to a page that needs one. */
import { ContinuePage } from '../common/ContinuePage.js';

// A bundled file can't be templated, so the view hands over its translated texts on the script tag.
const data = document.getElementById('page-entry').dataset;
new ContinuePage({
  form: /** @type {HTMLFormElement} */ (document.getElementById('continue-form')),
  held: document.getElementById('continue-held'),
  errorBox: document.getElementById('continue-error'),
  messages: { error: data.error, cookies: data.cookiesError },
}).start();
