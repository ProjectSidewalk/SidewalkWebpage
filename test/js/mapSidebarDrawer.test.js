/**
 * Tests the map filter drawer's open/closed state machine (#4875).
 *
 * The drawer is built at map-ready, before the label feed lands, because below its breakpoint it starts collapsed
 * and the reopen button is then the only route back to the filters — and to the search box nested inside them. So
 * what has to be pinned is that the state machine is complete on its own: the chrome, the accessibility state, and
 * the map padding all follow the drawer, in both directions, including across a breakpoint crossing.
 *
 * jsdom has no layout, so the viewport is a stub the test controls and the sidebar's width is fixed.
 */

import { loadModules } from './loader.js';

const SIDEBAR_WIDTH = 350;

/** Controllable matchMedia: `setNarrow` flips the viewport and notifies listeners the way a real crossing does. */
function installViewport() {
  const listeners = [];
  const mql = {
    matches: false,
    addEventListener: (_type, fn) => listeners.push(fn),
  };
  window.matchMedia = () => mql;
  return {
    setNarrow(narrow) {
      mql.matches = narrow;
      listeners.forEach((fn) => fn(mql));
    },
  };
}

/** A stand-in for the map, recording the padding the drawer asks for. */
function fakeMap() {
  return {
    easeTo: vi.fn(),
    setPadding: vi.fn(),
    /** The drawer merges its left edge into whatever padding the map holds, so the stub has to report one. */
    getPadding() {
      return this.lastPadding() || {left: 0, top: 0, right: 0, bottom: 0};
    },
    /** @returns {?object} The most recent padding requested, by either route, in invocation order. */
    lastPadding() {
      const calls = [
        ...this.easeTo.mock.calls.map((c, i) => ({order: this.easeTo.mock.invocationCallOrder[i], padding: c[0].padding})),
        ...this.setPadding.mock.calls.map((c, i) => ({order: this.setPadding.mock.invocationCallOrder[i], padding: c[0]})),
      ].sort((a, b) => a.order - b.order);
      return calls.length ? calls[calls.length - 1].padding : null;
    },
  };
}

/**
 * Builds the sidebar markup and constructs a drawer over it.
 *
 * @param {object} [options]
 * @param {boolean} [options.narrow=false] Start below the drawer's breakpoint.
 * @param {boolean} [options.startCollapsed=false] Pass the same-named drawer option.
 * @param {boolean} [options.chrome=true] Render the reopen button and resize handle; a page may leave both out.
 * @returns {object} The drawer, its elements, the map stub, the viewport control, and the padding helper's setter.
 */
async function build({narrow = false, startCollapsed = false, chrome = true} = {}) {
  document.body.innerHTML = `
    <div id="map-wrapper">
      <div id="filter-sidebar" class="filter-sidebar ps-invisible" role="complementary">
        <button type="button" id="filter-sidebar-close"></button>
        <section class="filter-sidebar__section"><button type="button">Deselect all</button></section>
      </div>
      ${chrome ? `<div id="filter-sidebar-resize-handle"></div>
      <button type="button" id="filter-sidebar-open" aria-expanded="false"></button>` : ''}
    </div>`;

  const sidebar = document.getElementById('filter-sidebar');
  // jsdom lays nothing out, so the drawer's padding arithmetic needs a width to read.
  Object.defineProperty(sidebar, 'offsetWidth', {value: SIDEBAR_WIDTH, configurable: true});

  const viewport = installViewport();
  viewport.setNarrow(narrow);
  window.logWebpageActivity = vi.fn();

  const { MapSidebarDrawer, setPaddingEdges } = await loadModules(
    'frontend/js/ps-map/mapPadding.js', 'frontend/js/ps-map/MapSidebarDrawer.js');
  const map = fakeMap();
  const drawer = new MapSidebarDrawer(map, sidebar, {startCollapsed});

  return {
    drawer, map, viewport, sidebar, setPaddingEdges,
    openBtn: document.getElementById('filter-sidebar-open'),
    closeBtn: document.getElementById('filter-sidebar-close'),
    handle: document.getElementById('filter-sidebar-resize-handle'),
  };
}

/** @returns {boolean} Whether the drawer is parked off-canvas. */
const isCollapsed = (sidebar) => sidebar.classList.contains('filter-sidebar--hidden');

describe('MapSidebarDrawer', () => {
  describe('initial state', () => {
    it('opens on a wide viewport and pushes the map centre clear of the panel', async () => {
      const {sidebar, map, openBtn, drawer} = await build();

      expect(drawer.isOpen).toBe(true);
      expect(isCollapsed(sidebar)).toBe(false);
      expect(openBtn.style.display).toBe('none');
      expect(map.lastPadding()).toEqual({left: SIDEBAR_WIDTH, top: 0, right: 0, bottom: 0});
    });

    it('starts collapsed below the breakpoint, with the reopen button already usable', async () => {
      const {sidebar, openBtn, drawer} = await build({narrow: true});

      expect(drawer.isOpen).toBe(false);
      expect(isCollapsed(sidebar)).toBe(true);
      expect(openBtn.style.display).toBe('block');
      expect(openBtn.getAttribute('aria-expanded')).toBe('false');
      // The whole point: the button works now, not once the label feed lands.
      openBtn.click();
      expect(drawer.isOpen).toBe(true);
      expect(isCollapsed(sidebar)).toBe(false);
    });

    it('honours startCollapsed on a wide viewport', async () => {
      const {drawer, sidebar} = await build({startCollapsed: true});

      expect(drawer.isOpen).toBe(false);
      expect(isCollapsed(sidebar)).toBe(true);
    });

    it('does not log its own initial state, and does not steal focus on load', async () => {
      await build({narrow: true});

      expect(window.logWebpageActivity).not.toHaveBeenCalled();
      expect(document.activeElement).toBe(document.body);
    });

    it('leaves the camera centred when the drawer covers the map', async () => {
      const {map} = await build({narrow: true});

      expect(map.lastPadding()).toEqual({left: 0, top: 0, right: 0, bottom: 0});
    });
  });

  describe('opening and closing', () => {
    it('keeps the off-canvas panel out of the tab order and the accessibility tree', async () => {
      const {sidebar, closeBtn, openBtn} = await build();

      expect(sidebar.inert).toBe(false);
      expect(sidebar.getAttribute('aria-hidden')).toBe('false');

      closeBtn.click();
      expect(sidebar.inert).toBe(true);
      expect(sidebar.getAttribute('aria-hidden')).toBe('true');
      expect(openBtn.getAttribute('aria-expanded')).toBe('false');

      openBtn.click();
      expect(sidebar.inert).toBe(false);
      expect(openBtn.getAttribute('aria-expanded')).toBe('true');
    });

    it('moves focus to whichever control is now the way back out', async () => {
      const {closeBtn, openBtn} = await build();

      closeBtn.click();
      expect(document.activeElement).toBe(openBtn);

      openBtn.click();
      expect(document.activeElement).toBe(closeBtn);
    });

    it('logs each user-driven change, and nothing for a programmatic one', async () => {
      const {drawer, closeBtn} = await build();

      closeBtn.click();
      expect(window.logWebpageActivity).toHaveBeenCalledWith('Click_module=MapSidebar_Close');

      window.logWebpageActivity.mockClear();
      drawer.open({log: false});
      expect(window.logWebpageActivity).not.toHaveBeenCalled();
    });

    it('closes on Escape while the drawer covers the map', async () => {
      const {drawer, openBtn} = await build({narrow: true});
      openBtn.click();
      expect(drawer.isOpen).toBe(true);

      document.dispatchEvent(new KeyboardEvent('keydown', {key: 'Escape'}));
      expect(drawer.isOpen).toBe(false);
    });

    it('leaves the Escape that closes a showing psTooltip card to the card, and closes on the next (#6230)',
      async () => {
        // psTooltip's own document listener, registered before the drawer's as the page loads it, hides the card
        // before a bubble-phase listener on the document could see it.
        const tip = document.createElement('div');
        const hideTip = (e) => {
          if (e.key === 'Escape') tip.classList.remove('ps-tooltip--visible');
        };
        document.addEventListener('keydown', hideTip);
        try {
          const {drawer, openBtn} = await build({narrow: true});
          tip.className = 'ps-tooltip ps-tooltip--visible';
          document.body.append(tip);
          openBtn.click();

          document.dispatchEvent(new KeyboardEvent('keydown', {key: 'Escape'}));
          expect(tip.classList.contains('ps-tooltip--visible')).toBe(false);
          expect(drawer.isOpen).toBe(true);
          document.dispatchEvent(new KeyboardEvent('keydown', {key: 'Escape'}));
          expect(drawer.isOpen).toBe(false);
        } finally {
          document.removeEventListener('keydown', hideTip);
        }
      });

    it('leaves Escape alone on a wide viewport, where the map is still reachable beside the panel', async () => {
      const {drawer} = await build();

      document.dispatchEvent(new KeyboardEvent('keydown', {key: 'Escape'}));
      expect(drawer.isOpen).toBe(true);
    });

    it('does not animate the camera to padding it already has', async () => {
      const {drawer, map} = await build({narrow: true});
      map.easeTo.mockClear();
      map.setPadding.mockClear();

      // Both states leave a covering drawer's camera unpadded, so neither move is worth half a second.
      drawer.open();
      drawer.close();

      expect(map.easeTo).not.toHaveBeenCalled();
      expect(map.setPadding).not.toHaveBeenCalled();
    });

    it('hides the resize handle whenever the panel is not a resizable column', async () => {
      const {handle, closeBtn} = await build();
      expect(handle.style.display).toBe('');

      closeBtn.click();
      expect(handle.style.display).toBe('none');
    });
  });

  describe('crossing the breakpoint', () => {
    it('collapses a drawer that would otherwise cover the whole map', async () => {
      const {drawer, sidebar, viewport, openBtn} = await build();
      expect(drawer.isOpen).toBe(true);

      viewport.setNarrow(true);

      expect(drawer.isOpen).toBe(false);
      expect(isCollapsed(sidebar)).toBe(true);
      expect(openBtn.style.display).toBe('block');
    });

    it('drops an inline width from a drag session, which would beat the full-width rule', async () => {
      const {sidebar, viewport} = await build();
      sidebar.style.width = '520px';

      viewport.setNarrow(true);

      expect(sidebar.style.width).toBe('');
    });

    it('gives a dragged width back on the way to a wide viewport, not lost to a rotation', async () => {
      const {sidebar, viewport} = await build();
      sidebar.style.width = '520px';

      viewport.setNarrow(true);
      expect(sidebar.style.width).toBe('');

      viewport.setNarrow(false);
      expect(sidebar.style.width).toBe('520px');
    });

    it('re-derives the padding on the way back to a wide viewport', async () => {
      const {map, viewport, openBtn} = await build({narrow: true});
      openBtn.click();
      expect(map.lastPadding()).toEqual({left: 0, top: 0, right: 0, bottom: 0});

      viewport.setNarrow(false);

      expect(map.lastPadding()).toEqual({left: SIDEBAR_WIDTH, top: 0, right: 0, bottom: 0});
    });

    it('reconciles a crossing without logging it or moving focus', async () => {
      const {viewport} = await build();
      window.logWebpageActivity.mockClear();

      viewport.setNarrow(true);

      expect(window.logWebpageActivity).not.toHaveBeenCalled();
      expect(document.activeElement).toBe(document.body);
    });
  });

  describe('a page without the reopen button or resize handle', () => {
    it('still opens, closes, and crosses the breakpoint', async () => {
      const {drawer, sidebar, viewport} = await build({chrome: false});

      drawer.close();
      expect(isCollapsed(sidebar)).toBe(true);
      drawer.open();
      viewport.setNarrow(true);
      viewport.setNarrow(false);
      expect(drawer.isOpen).toBe(false);
    });
  });

  it('keeps a closed drawer closed and the camera unpadded when the viewport narrows', async () => {
    const {drawer, map, viewport} = await build({startCollapsed: true});

    viewport.setNarrow(true);

    expect(drawer.isOpen).toBe(false);
    expect(map.lastPadding()).toEqual({left: 0, top: 0, right: 0, bottom: 0});
  });

  it('tells overlays beside the drawer how wide it is and how much of the map it covers', async () => {
    const {closeBtn, sidebar} = await build();
    const style = sidebar.parentElement.style;

    expect(style.getPropertyValue('--filter-sidebar-width')).toBe(`${SIDEBAR_WIDTH}px`);
    expect(style.getPropertyValue('--map-inset-left')).toBe(`${SIDEBAR_WIDTH}px`);
    closeBtn.click();
    expect(style.getPropertyValue('--map-inset-left')).toBe('0px');
  });

  describe('dragging the resize handle', () => {
    /**
     * Fires a pointer event on the handle at a horizontal position (jsdom puts the sidebar's left edge at 0).
     * @param {HTMLElement} handle The resize handle.
     * @param {string} type The pointer event type.
     * @param {number} [clientX] Where the pointer is.
     */
    const pointer = (handle, type, clientX = 0) =>
      handle.dispatchEvent(new PointerEvent(type, {clientX, cancelable: true, pointerId: 1}));

    it('resizes the panel, moves the handle, and keeps the map centred beside it', async () => {
      const {handle, map, sidebar} = await build();

      pointer(handle, 'pointerdown');
      expect(document.body.classList.contains('filter-sidebar-resizing')).toBe(true);
      pointer(handle, 'pointermove', 450);

      expect(sidebar.style.width).toBe('450px');
      expect(handle.style.left).toBe('450px');
      expect(map.lastPadding()).toEqual({left: 450, top: 0, right: 0, bottom: 0});
      expect(sidebar.parentElement.style.getPropertyValue('--map-inset-left')).toBe('450px');
    });

    it('keeps a dragged width when another overlay later sets its own edge', async () => {
      const {handle, map, setPaddingEdges} = await build();
      pointer(handle, 'pointerdown');
      pointer(handle, 'pointermove', 450);

      // As AccessScore's dock does when it folds.
      setPaddingEdges(map, {bottom: 120}, {animate: false});

      expect(map.lastPadding()).toEqual({left: 450, top: 0, right: 0, bottom: 120});
    });

    it('keeps the panel between its narrowest and widest sizes', async () => {
      const {handle, sidebar} = await build();

      pointer(handle, 'pointerdown');
      pointer(handle, 'pointermove', 100);
      expect(sidebar.style.width).toBe('280px');
      pointer(handle, 'pointermove', 2000);
      expect(sidebar.style.width).toBe('600px');
    });

    it('stops following the pointer once it is released', async () => {
      const {handle, sidebar} = await build();
      const release = vi.spyOn(handle, 'releasePointerCapture');

      pointer(handle, 'pointerdown');
      pointer(handle, 'pointermove', 400);
      pointer(handle, 'pointerup');
      pointer(handle, 'pointermove', 500);

      expect(sidebar.style.width).toBe('400px');
      expect(release).toHaveBeenCalledWith(1);
      expect(document.body.classList.contains('filter-sidebar-resizing')).toBe(false);
    });
  });
});
