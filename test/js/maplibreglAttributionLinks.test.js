/**
 * The map credit links set up by frontend/js/common/maplibregl.js open in a new tab, so following one doesn't throw
 * away a filtered map (#5856). MapLibre rebuilds its attribution as sources change, so the module sets the target as
 * each link is clicked; this runs the real module against the real maplibre-gl build. (#6164)
 */

import { loadModules } from './loader.js';

await loadModules('frontend/js/common/maplibregl.js');

beforeEach(() => {
  document.body.innerHTML = `
    <div class="maplibregl-ctrl-attrib">
      <a href="https://www.openstreetmap.org/copyright">© OpenStreetMap</a>
    </div>
    <a id="elsewhere" href="/explore">Start exploring</a>`;
});

/**
 * Clicks an element the way a reader does, without letting jsdom try to navigate.
 * @param {EventTarget} target - What is clicked.
 */
const click = (target) => {
  const event = new MouseEvent('click', { bubbles: true, cancelable: true });
  // Cancelled at the window, after the module's document listener has seen it.
  window.addEventListener('click', (e) => e.preventDefault(), { once: true });
  target.dispatchEvent(event);
};

describe('map credit links', () => {
  test('open in a new tab', () => {
    const credit = document.querySelector('.maplibregl-ctrl-attrib a');
    click(credit);
    expect(credit.target).toBe('_blank');
  });

  test('leave every other link on the page alone', () => {
    const link = document.getElementById('elsewhere');
    click(link);
    expect(link.target).toBe('');
  });

  test('ignore a click that lands on no element', () => {
    expect(() => click(document)).not.toThrow();
  });
});
