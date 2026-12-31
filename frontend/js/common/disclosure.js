import '../../css/components/ps-disclosure.css';

/**
 * The accordion mechanics every `.ps-disclosure` fold shares: the heading button's state, the body it folds, and the
 * chevron's direction. The markup is a heading holding
 * `<button class="ps-disclosure" aria-expanded aria-controls><img class="ps-disclosure__chevron" data-up-src
 * data-down-src>…</button>`, as `views/common/accessScoreWeights.scala.html` and
 * `views/common/filterSidebar.scala.html` render it.
 *
 * Usage: `setFold(toggle, body, toggle.getAttribute('aria-expanded') !== 'true')` flips a fold.
 *
 * @param {HTMLElement} toggle - The heading's button, carrying the chevron's two sources.
 * @param {HTMLElement} body - What it folds.
 * @param {boolean} open - Whether the body should end up showing.
 * @returns {boolean} The state now in force.
 */
export function setFold(toggle, body, open) {
  toggle.setAttribute('aria-expanded', String(open));
  body.hidden = !open;
  const chevron = toggle.querySelector('img');
  chevron.src = open ? chevron.dataset.upSrc : chevron.dataset.downSrc;
  return open;
}
