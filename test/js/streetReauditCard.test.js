/**
 * Tests for the map's street re-audit hover card (frontend/js/ps-map/StreetReauditCard.js, #5258).
 *
 * Four contracts matter. The card must not fetch what it already has, or a pointer sweeping a city's streets fires a
 * request per street it crosses. It must not open for a street the pointer has already left, since its data arrives
 * asynchronously. It must survive the pointer moving *into* it, which is the only way its Explore link can be
 * clicked (WCAG 1.4.13), and Escape must close it. And the label breakdown has to render through the shared
 * icon/type-name helpers rather than reinventing either.
 */

import { loadModules, mockModule } from './loader.js';

mockModule('i18next', () => ({ default: { language: 'en', t: (key) => key } }));

const STREET_ID = 776;

/** A summary shaped exactly as /contribution/street/:id/reauditSummary returns one. */
const SUMMARY = {
  street_edge_id: STREET_ID,
  last_audited_at: '2024-04-19T14:33:13.842Z',
  new_imagery_date: '2024-08-01',
  label_counts: [
    { label_type: 'NoSidewalk', count: 42 },
    { label_type: 'CurbRamp', count: 5 },
  ],
};

describe('the street re-audit hover card', () => {
  /** @returns {HTMLElement|null} The card's content element, if it is open. */
  const card = () => document.querySelector('.street-reaudit');
  /** Lets pending timers and promises settle. */
  const settle = async (ms = 0) => {
    vi.advanceTimersByTime(ms);
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
  };

  let map;
  let popupElement;
  let StreetReauditCard;

  beforeAll(async () => {
    // A Popup stub that renders into the document the way MapLibre does, so :hover and listeners are testable.
    const maplibregl = {
      Popup: class {
        setDOMContent(content) {
          popupElement = document.createElement('div');
          popupElement.className = 'maplibregl-popup';
          popupElement.appendChild(content);
          return this;
        }

        setLngLat() { return this; }

        addTo() { document.body.appendChild(popupElement); return this; }

        getElement() { return popupElement; }

        remove() { popupElement.remove(); }
      },
    };
    mockModule('frontend/js/common/maplibregl.js', () => ({ default: maplibregl }));
    ({ StreetReauditCard } = await loadModules('frontend/js/ps-map/StreetReauditCard.js'));
  });

  beforeEach(() => {
    vi.useFakeTimers();
    document.body.innerHTML = '';
    popupElement = null;
    map = {};
    window.logWebpageActivity = vi.fn();
    window.fetch = vi.fn(async () => ({ ok: true, json: async () => SUMMARY }));
  });

  /**
     * Builds a card and hovers a street on it.
     * @param {object} [opts] - Card options passed through to the constructor.
     * @returns {object} The card.
     */
  const hoverStreet = (opts = {}) => {
    const instance = new StreetReauditCard(map, { mapName: 'labelmap-choropleth', ...opts });
    instance.scheduleFor(STREET_ID, { lng: 1, lat: 2 });
    return instance;
  };

  describe('opening', () => {
    it('waits out the hover delay before asking the server for anything', async () => {
      hoverStreet();

      await settle(200);
      expect(window.fetch).not.toHaveBeenCalled();

      await settle(100);
      expect(window.fetch).toHaveBeenCalledWith(`/contribution/street/${STREET_ID}/reauditSummary`);
      expect(card()).not.toBeNull();
    });

    it('never asks the server about a street the pointer left before the hover delay', async () => {
      const instance = hoverStreet();
      await settle(100);
      instance.cancelScheduled();
      await settle(250);

      expect(window.fetch).not.toHaveBeenCalled();
    });

    it('asks only about the street the pointer settled on, not the one it crossed first', async () => {
      const instance = hoverStreet();
      await settle(100);
      instance.scheduleFor(STREET_ID + 1, { lng: 1, lat: 2 });
      await settle(250);

      expect(window.fetch).toHaveBeenCalledTimes(1);
      expect(window.fetch).toHaveBeenCalledWith(`/contribution/street/${STREET_ID + 1}/reauditSummary`);
    });

    it('knows which street it is open for, so the street click does not stack a second popup', async () => {
      const instance = hoverStreet();
      expect(instance.isShowingFor(STREET_ID)).toBe(false);
      await settle(250);

      expect(instance.isShowingFor(STREET_ID)).toBe(true);
      expect(instance.isShowingFor(STREET_ID + 1)).toBe(false);
      instance.hide();
      expect(instance.isShowingFor(STREET_ID)).toBe(false);
    });

    it('drops a card whose street the pointer already left while the request was in flight', async () => {
      let respond;
      window.fetch = vi.fn(() => new Promise((resolve) => { respond = resolve; }));

      const instance = hoverStreet();
      await settle(250); // The delay elapses and the request goes out, but hangs.
      instance.cancelScheduled();
      respond({ ok: true, json: async () => SUMMARY });
      await settle(0);

      expect(card()).toBeNull();
    });

    it('says nothing at all for a street the server no longer considers stale', async () => {
      window.fetch = vi.fn(async () => ({ ok: false, status: 404 }));

      hoverStreet();
      await settle(250);

      expect(card()).toBeNull();
    });

    it('stays silent when the request fails outright rather than showing an empty card', async () => {
      window.fetch = vi.fn(async () => { throw new Error('offline'); });

      hoverStreet();
      await settle(250);

      expect(card()).toBeNull();
    });
  });

  describe('caching', () => {
    it('fetches a street once however often it is hovered', async () => {
      const instance = hoverStreet();
      await settle(250);
      instance.hide();
      instance.scheduleFor(STREET_ID, { lng: 1, lat: 2 });
      await settle(250);

      expect(window.fetch).toHaveBeenCalledTimes(1);
      expect(card()).not.toBeNull();
    });

    it('does not re-arm for the street already shown, so sliding along one street is one request', async () => {
      const instance = hoverStreet();
      await settle(250);
      instance.scheduleFor(STREET_ID, { lng: 1, lat: 2 });
      instance.scheduleFor(STREET_ID, { lng: 1, lat: 2 });
      await settle(250);

      expect(window.fetch).toHaveBeenCalledTimes(1);
    });

    it('remembers a 404 rather than re-asking about the same street', async () => {
      window.fetch = vi.fn(async () => ({ ok: false, status: 404 }));

      const instance = hoverStreet();
      await settle(250);
      instance.scheduleFor(STREET_ID, { lng: 1, lat: 2 });
      await settle(250);

      expect(window.fetch).toHaveBeenCalledTimes(1);
    });
  });

  describe('dismissal', () => {
    it('survives the pointer moving into it, so its Explore link is reachable', async () => {
      const instance = hoverStreet();
      await settle(250);
      // jsdom has no real hover, so stand in for the pointer being inside the card.
      popupElement.matches = (selector) => selector === ':hover';

      instance.scheduleHide();
      await settle(200);

      expect(card()).not.toBeNull();
    });

    it('closes once the pointer is in neither the street nor the card', async () => {
      const instance = hoverStreet();
      await settle(250);
      popupElement.matches = () => false;

      instance.scheduleHide();
      await settle(200);

      expect(card()).toBeNull();
    });

    it('stays open when the pointer comes back to its street within the hand-off delay', async () => {
      const instance = hoverStreet();
      await settle(250);
      popupElement.matches = () => false;

      instance.scheduleHide();
      await settle(100);
      instance.scheduleFor(STREET_ID, { lng: 1, lat: 2 });
      await settle(200);

      expect(card()).not.toBeNull();
    });

    it('closes when the pointer leaves the card, unless it comes straight back in', async () => {
      hoverStreet();
      await settle(250);
      popupElement.matches = () => false;

      popupElement.dispatchEvent(new Event('mouseleave'));
      popupElement.dispatchEvent(new Event('mouseenter'));
      await settle(200);
      expect(card()).not.toBeNull();

      popupElement.dispatchEvent(new Event('mouseleave'));
      await settle(200);
      expect(card()).toBeNull();
    });

    it('ignores keys other than Escape', async () => {
      hoverStreet();
      await settle(250);

      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter' }));

      expect(card()).not.toBeNull();
    });

    it('closes on Escape (WCAG 1.4.13)', async () => {
      hoverStreet();
      await settle(250);
      expect(card()).not.toBeNull();

      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }));

      expect(card()).toBeNull();
    });
  });

  describe('content', () => {
    it('renders each label type through the shared icon and type-name helpers, most frequent first', async () => {
      hoverStreet();
      await settle(250);

      const types = [...document.querySelectorAll('.street-reaudit__type')].map((el) => el.textContent.trim());
      const icons = [...document.querySelectorAll('.street-reaudit__type img')];
      expect(types).toEqual(['common:no-sidewalk', 'common:curb-ramp']);
      expect(icons.map((i) => i.getAttribute('src'))).toEqual([
        '/assets/images/icons/label_type_icons/NoSidewalk_small.svg',
        '/assets/images/icons/label_type_icons/CurbRamp_small.svg',
      ]);
      // The type name beside it is the accessible text, so the icon must not repeat it.
      expect(icons.every((i) => i.getAttribute('alt') === '')).toBe(true);
      expect([...document.querySelectorAll('.street-reaudit__count')].map((el) => el.textContent))
        .toEqual(['42', '5']);
    });

    it('offers a street with no labels left an explanation rather than an empty table', async () => {
      window.fetch = vi.fn(async () => ({ ok: true, json: async () => ({ ...SUMMARY, label_counts: [] }) }));

      hoverStreet();
      await settle(250);

      expect(document.querySelector('.street-reaudit__labels')).toBeNull();
      expect(document.querySelector('.street-reaudit__empty').textContent.trim())
        .toBe('labelmap:reaudit-card-none');
    });

    it('omits the imagery row when the latest poll cleared the capture date', async () => {
      window.fetch = vi.fn(async () => (
        { ok: true, json: async () => ({ ...SUMMARY, new_imagery_date: null }) }));

      hoverStreet();
      await settle(250);

      expect(document.querySelector('.street-reaudit__facts').textContent)
        .not.toContain('labelmap:reaudit-card-new-imagery');
      expect(card()).not.toBeNull();
    });

    it('links to Explore for the street it describes, and logs the click', async () => {
      hoverStreet();
      await settle(250);

      const link = document.querySelector('.street-reaudit__explore');
      expect(link.getAttribute('href')).toBe(`/explore?streetEdgeId=${STREET_ID}`);

      link.dispatchEvent(new MouseEvent('click', { bubbles: true }));
      expect(window.logWebpageActivity).toHaveBeenCalledWith(
        `Click_module=labelmap-choropleth_action=StreetReauditCardExplore_streetId=${STREET_ID}`
      );
    });

    it('stays quiet on maps that opted out of click logging', async () => {
      hoverStreet({ logClicks: false });
      await settle(250);

      document.querySelector('.street-reaudit__explore')
        .dispatchEvent(new MouseEvent('click', { bubbles: true }));

      expect(window.logWebpageActivity).not.toHaveBeenCalled();
    });
  });
});
