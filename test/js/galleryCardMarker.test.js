/**
 * Tests for where a Gallery card draws its label marker (frontend/js/gallery/cards/Card.js, issue #2660).
 *
 * A card's image is one of three things, and the label is in a different place in each: a crop the nightly job cut
 * around the label from the pano (label wherever `label_crop` says, usually the centre), the browser's snapshot of the
 * Explore canvas (label at the canvas fraction), or the Street View still the card falls back to when the crop fails
 * to load (the 720x480 Explore frame again, so the canvas fraction). The card is handed the crop's marker with the
 * crop; these pin that it uses it for the crop, and only for the crop.
 */

import { loadModules, mockModule } from './loader.js';

mockModule('i18next', () => ({ default: { t: (key) => key, language: 'en' } }));

/** What the source-logo and licence-line stubs were last told: the card owes a credit on a crop and nothing else. */
const credit = { logo: null, attribution: null };

// Collaborators the constructor builds but this test doesn't exercise.
mockModule('frontend/js/gallery/displays/SeverityDisplay.js', () => ({ SeverityDisplay: class {} }));
mockModule('frontend/js/gallery/displays/ValidationInfoDisplay.js', () => ({ ValidationInfoDisplay: class {} }));
mockModule('frontend/js/gallery/validation/ValidationMenu.js', () => ({ ValidationMenu: class {} }));
mockModule('frontend/js/gallery/displays/TagDisplay.js', () => ({ TagDisplay: class {} }));
mockModule('frontend/js/common/pano-viewer/PanoViewerLogo.js', () => ({
  createPanoViewerLogo: () => ({
    showSourceLogo: () => { credit.logo = 'shown'; },
    hide: () => { credit.logo = 'hidden'; },
  }),
}));
mockModule('frontend/js/common/pano-viewer/PanoAttribution.js', () => ({
  createPanoAttribution: () => ({
    show: () => { credit.attribution = 'shown'; },
    hide: () => { credit.attribution = 'hidden'; },
  }),
}));

/** One label payload, shaped like an entry from POST /label/labels; the click sits at 1/4, 3/4 of the canvas. */
function label(overrides = {}) {
  return {
    label_id: 1, label_type: 'CurbRamp', region_id: 7, severity: 2, canvas_x: 180, canvas_y: 360,
    agree_count: 1, disagree_count: 0, unsure_count: 0, tags: [], ai_generated: false, ...overrides,
  };
}

describe('a Gallery card\'s label marker', () => {
  /** @returns {HTMLElement} The wrapper positioned over the image. */
  const markerWrapper = () => document.querySelector('.gallery-marker-wrapper');
  let Card;
  // Collaborators the card takes but this test never exercises.
  const tracker = { push: () => {} };
  const cardFilter = { getAppliedTagNames: () => [] };

  /** @returns {?string} The placeholder's line, or null when the frame has none. */
  const placeholderText = () => document.querySelector('.gallery-image-placeholder span')?.textContent ?? null;

  /** The fractions the wrapper hands the stylesheet, as percentages. */
  function markerPercents() {
    const pct = (name) => 100 * Number(markerWrapper().style.getPropertyValue(name));
    return { left: pct('--gallery-marker-x'), top: pct('--gallery-marker-y') };
  }

  /**
     * Renders a card into the document.
     * @param {?string} cropUrl The crop image URL, or null for a card with no crop.
     * @param {?{x: number, y: number}} cropMarker Where the label is in the crop, or null.
     * @param {?string} gsvImageUrl The Street View still's URL, or null for non-GSV imagery.
     * @param {object} [labelOverrides] Fields to change on the label payload.
     * @returns {Card} The card under test.
     */
  function renderCard(cropUrl, cropMarker, gsvImageUrl = 'https://maps.example/still.jpg', labelOverrides = {}) {
    document.body.innerHTML = '<div id="cards"></div>';
    const card = new Card({ label: label(labelOverrides), cropUrl, gsvImageUrl, cropMarker }, {}, tracker, cardFilter);
    card.render(document.getElementById('cards'));
    return card;
  }

  beforeAll(async () => {
    ({ Card } = await loadModules('frontend/js/gallery/cards/Card.js'));
  });

  beforeEach(() => {
    credit.logo = null;
    credit.attribution = null;
  });

  it('draws the marker where the crop says its label is', () => {
    renderCard('/cropImage/CurbRamp/1', { x: 0.5, y: 0.62 });

    expect(markerPercents()).toEqual({ left: 50, top: 62 });
  });

  it('falls back to the canvas fraction for a crop nothing has recorded yet', () => {
    renderCard('/cropImage/CurbRamp/1', null);

    expect(markerPercents()).toEqual({ left: 25, top: 75 });
  });

  it('uses the canvas fraction on the Street View still, which reproduces the Explore frame', () => {
    renderCard(null, null);

    expect(markerPercents()).toEqual({ left: 25, top: 75 });
  });

  // A crop is our own cut of the panorama, so it owes a credit; the still arrives with Google's logo and © baked in.
  it('credits a crop but leaves the still to Google', () => {
    renderCard('/cropImage/CurbRamp/1', { x: 0.5, y: 0.62 });
    expect(credit).toEqual({ logo: 'shown', attribution: 'shown' });

    renderCard(null, null);
    expect(credit).toEqual({ logo: 'hidden', attribution: 'hidden' });
  });

  it('moves the marker to the canvas fraction when the crop fails and the still takes its place', async () => {
    const card = renderCard('/cropImage/CurbRamp/1', { x: 0.5, y: 0.62 });
    expect(markerPercents()).toEqual({ left: 50, top: 62 });

    const loaded = card.loadImage();
    const img = document.querySelector('.static-gallery-image');
    img.onerror(); // The crop 404s; the card retries with the still.
    img.onload();
    await expect(loaded).resolves.toBe(true);

    expect(card.getStatus().imageSource).toBe('api');
    expect(markerPercents()).toEqual({ left: 25, top: 75 });
    expect(credit).toEqual({ logo: 'hidden', attribution: 'hidden' }); // The still brands itself.
  });

  // A rapid validation card is preloaded, then asked for again when its turn comes (#6242).
  it('answers every caller waiting on one load in rapid validation, then loads afresh after a failure', async () => {
    const still = 'https://maps.example/still.jpg';
    const card = new Card({ label: label(), cropUrl: null, gsvImageUrl: still }, {}, tracker, cardFilter,
      { rapid: true });
    document.body.replaceChildren(card.getElement());
    const img = document.querySelector('.static-gallery-image');

    const first = card.loadImage();
    const second = card.loadImage();
    img.onerror();
    await expect(Promise.all([first, second])).resolves.toEqual([false, false]);

    const third = card.loadImage();
    img.onload();
    await expect(third).resolves.toBe(true);
  });

  // With `return_error_code` on the still (#5327) an expired pano 404s instead of answering with a grey "no
  // imagery" card, so a card that has lost its crop as well has nothing to show and no place to point.
  it('hides the image and the marker when neither the crop nor the still loads', async () => {
    const card = renderCard('/cropImage/CurbRamp/1', { x: 0.5, y: 0.62 });

    const loaded = card.loadImage();
    const img = document.querySelector('.static-gallery-image');
    img.onerror(); // The crop 404s; the card retries with the still.
    img.onerror(); // The still 404s too.
    await expect(loaded).resolves.toBe(false);

    expect(img.classList.contains('static-gallery-image--missing')).toBe(true);
    expect(img.getAttribute('aria-hidden')).toBe('true'); // Its alt would describe a picture that isn't there.
    expect(markerWrapper().classList.contains('gallery-marker-wrapper--missing')).toBe(true);
    expect(credit).toEqual({ logo: 'hidden', attribution: 'hidden' }); // Nothing is owed on no image.
    expect(placeholderText()).toBe('common:mini-card.image-unavailable');
  });

  // The container loads every card again on each page and filter render, so a transient failure (a crop 502 during
  // a deploy, a Static API 5xx) must not blank the card for the rest of the visit.
  it('shows the image again when a retry after a total failure loads the crop', async () => {
    const card = renderCard('/cropImage/CurbRamp/1', { x: 0.5, y: 0.62 });
    const img = document.querySelector('.static-gallery-image');
    const failed = card.loadImage();
    img.onerror();
    img.onerror();
    await expect(failed).resolves.toBe(false);
    expect(card.getStatus().imageSource).toBe('api');

    const retried = card.loadImage();
    img.onload();
    await expect(retried).resolves.toBe(true);

    expect(img.classList.contains('static-gallery-image--missing')).toBe(false);
    expect(img.hasAttribute('aria-hidden')).toBe(false);
    expect(markerWrapper().classList.contains('gallery-marker-wrapper--missing')).toBe(false);
    expect(placeholderText()).toBeNull();
    // The retry starts over from the crop, so the marker and the credit are the crop's again.
    expect(card.getStatus().imageSource).toBe('crop');
    expect(markerPercents()).toEqual({ left: 50, top: 62 });
    expect(credit).toEqual({ logo: 'shown', attribution: 'shown' });
  });

  it('hides them on the first failure for non-GSV imagery, whose crop is the only source', async () => {
    const card = renderCard('/cropImage/CurbRamp/1', { x: 0.5, y: 0.62 }, null);

    const loaded = card.loadImage();
    const img = document.querySelector('.static-gallery-image');
    img.onerror();
    await expect(loaded).resolves.toBe(false);

    expect(img.classList.contains('static-gallery-image--missing')).toBe(true);
    expect(markerWrapper().classList.contains('gallery-marker-wrapper--missing')).toBe(true);
    expect(credit).toEqual({ logo: 'hidden', attribution: 'hidden' });
  });

  it('hides them without a request when there is no source at all (non-GSV imagery, no crop yet)', async () => {
    const card = renderCard(null, null, null, { backup_image_url: '/backupImage/pano1' });

    const loaded = card.loadImage();
    const img = document.querySelector('.static-gallery-image');
    await expect(loaded).resolves.toBe(false);

    expect(img.getAttribute('src')).toBeNull();
    expect(img.classList.contains('static-gallery-image--missing')).toBe(true);
    expect(markerWrapper().classList.contains('gallery-marker-wrapper--missing')).toBe(true);
    expect(credit).toEqual({ logo: 'hidden', attribution: 'hidden' });
    // The nightly job will cut it, so this frame says the picture is on its way rather than gone (#5757).
    expect(placeholderText()).toBe('common:mini-card.image-coming');
  });

  it('promises no crop when there is no saved pano to cut one from', async () => {
    const card = renderCard(null, null, null, { backup_image_url: null });
    await card.loadImage();
    expect(placeholderText()).toBe('common:mini-card.image-unavailable');
  });

  it('keeps one placeholder across repeated failed loads, with the icon following a type change', async () => {
    const card = renderCard(null, null);
    const img = document.querySelector('.static-gallery-image');
    for (let i = 0; i < 2; i++) {
      const loaded = card.loadImage();
      img.onerror(); // The still 404s.
      await loaded;
    }
    expect(document.querySelectorAll('.gallery-image-placeholder')).toHaveLength(1);

    card.updateLabelType('Obstacle');
    expect(document.querySelector('.gallery-image-placeholder img').getAttribute('src')).toContain('Obstacle');
  });

  it('leaves the image and marker visible once a source loads', async () => {
    const card = renderCard('/cropImage/CurbRamp/1', { x: 0.5, y: 0.62 });

    const loaded = card.loadImage();
    const img = document.querySelector('.static-gallery-image');
    img.onload();
    await expect(loaded).resolves.toBe(true);

    expect(img.classList.contains('static-gallery-image--missing')).toBe(false);
    expect(markerWrapper().classList.contains('gallery-marker-wrapper--missing')).toBe(false);
    expect(credit).toEqual({ logo: 'shown', attribution: 'shown' });
    expect(placeholderText()).toBeNull();
  });

  it('hands the crop marker on to whoever opens the label', () => {
    const marker = { x: 0.5, y: 0.62 };
    expect(renderCard('/cropImage/CurbRamp/1', marker).getCropMarker()).toBe(marker);
    expect(renderCard('/cropImage/CurbRamp/1', null).getCropMarker()).toBeNull();
  });

  describe('a signed crop that expired while the page was open (#5861)', () => {
    const signed = (exp) => `/cropImage/CurbRamp/1?exp=${exp}&sig=c${exp}`;
    const flush = async () => {
      for (let i = 0; i < 10; i++) await Promise.resolve();
    };
    afterEach(() => vi.unstubAllGlobals());

    it('is re-signed once and loaded, and the expanded view gets the fresh URL', async () => {
      const fetchMock = vi.fn(async () => ({ ok: true, json: async () => ({ image_url: signed(2) }) }));
      vi.stubGlobal('fetch', fetchMock);
      const card = renderCard(signed(1), { x: 0.5, y: 0.62 });

      const loaded = card.loadImage();
      const img = document.querySelector('.static-gallery-image');
      img.onerror(); // The old signature 403s.
      await flush();
      expect(fetchMock).toHaveBeenCalledWith('/cropImage/CurbRamp/1/metadata', expect.anything());
      expect(img.getAttribute('src')).toBe(signed(2));
      img.onload();
      await expect(loaded).resolves.toBe(true);

      expect(card.getStatus().imageSource).toBe('crop');
      expect(card.getCropUrl()).toBe(signed(2));
    });

    it('falls back to the still when the crop cannot be re-signed', async () => {
      vi.stubGlobal('fetch', vi.fn(async () => ({ ok: false, status: 404 })));
      const card = renderCard(signed(1), { x: 0.5, y: 0.62 });

      card.loadImage();
      const img = document.querySelector('.static-gallery-image');
      img.onerror();
      await flush();

      expect(img.getAttribute('src')).toBe('https://maps.example/still.jpg');
      expect(card.getStatus().imageSource).toBe('api');
    });

    it('re-signs a report card\'s thumbnail to a thumbnail, not the full crop', async () => {
      const thumb = (exp) => `/cropImage/CurbRamp/1/thumbnail?exp=${exp}&sig=t${exp}`;
      vi.stubGlobal('fetch', vi.fn(async () => ({
        ok: true, json: async () => ({ image_url: signed(2), thumbnail_url: thumb(2) }),
      })));
      const card = renderCard(thumb(1), { x: 0.5, y: 0.62 }, null);

      card.loadImage();
      const img = document.querySelector('.static-gallery-image');
      img.onerror();
      await flush();

      expect(img.getAttribute('src')).toBe(thumb(2));
    });

    it('drops a re-sign that answers after a newer load took the image over', async () => {
      let answer;
      vi.stubGlobal('fetch', vi.fn(() => new Promise((resolve) => { answer = resolve; })));
      const card = renderCard(signed(1), { x: 0.5, y: 0.62 });
      card.loadImage();
      const img = document.querySelector('.static-gallery-image');
      img.onerror();
      card.loadImage(); // A page render asks again while the first re-sign is out.

      answer({ ok: true, json: async () => ({ image_url: signed(2) }) });
      await flush();

      expect(img.getAttribute('src')).toBe(signed(1));
      expect(card.getStatus().imageSource).toBe('crop');
    });
  });
});
