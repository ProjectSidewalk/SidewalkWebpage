/**
 * Tests that PopupPanoManager holds a label's live imagery until a person has done something on the page
 * (frontend/js/common/label-detail/PopupPanoManager.js, #6161).
 *
 * A label opened straight from a link (`/label/<id>`, `?labelId=`) would otherwise build its panorama as the page
 * loads, billing one per link to a crawler that only loads pages. Until the first real input the card shows the
 * label's saved crop, or a "Show imagery" button when there is no crop, and builds nothing.
 */

import { loadModules, mockModule, useUtil } from './loader.js';
import { fakePanoOverlays, fakePersonInput } from './fakes.js';

mockModule('i18next', () => ({ default: { t: (k) => k } }));

const POV = { heading: 10, pitch: 0, zoom: 1 };
const CROP = '/crops/1.jpg';

/** A stand-in for a GSV/Mapillary viewer that loads any pano at once. */
function fakeViewer() {
  return {
    setPano: vi.fn(() => Promise.resolve()),
    addListener: vi.fn(),
    getPanoId: () => 'pano-1',
    getViewerType: () => 'gsv',
    resize: vi.fn(),
    setPov: vi.fn(),
    getPov: () => ({ ...POV }),
  };
}

describe('PopupPanoManager waits for a person before building live imagery', () => {
  let PopupPanoManager;
  let viewerType;
  let person;
  let attribution;
  let logo;
  let svHolder;
  let loadingEl;

  beforeEach(async () => {
    vi.useFakeTimers();
    document.body.innerHTML = `
      <div class="label-detail__pano-wrap">
        <div id="sv-holder" class="label-detail__pano"></div>
        <div class="label-detail__pano-loading" hidden></div>
      </div>
      <div id="button-holder"></div>`;
    svHolder = document.getElementById('sv-holder');
    loadingEl = document.querySelector('.label-detail__pano-loading');
    // jsdom gives every element a 0x0 rect, which is what a card closed by its host measures.
    svHolder.getBoundingClientRect = () => ({ width: 720, height: 480, top: 0, left: 0, right: 720, bottom: 480 });

    mockModule('panzoom', () => ({ default: () => ({
      on: vi.fn(), zoomAbs: vi.fn(), moveTo: vi.fn(), getTransform: () => ({ x: 0, y: 0, scale: 1 }),
    }) }));
    useUtil({ afterLoadIdle: () => {} });
    ({ attribution, logo } = fakePanoOverlays());
    person = fakePersonInput(false);
    // No self-hosted backup for any pano, so a failed live attempt lands on the crop.
    window.fetch = vi.fn(() => Promise.resolve({ ok: false }));
    vi.spyOn(console, 'error').mockImplementation(() => {});

    viewerType = { create: vi.fn(() => Promise.resolve(fakeViewer())), preloadLibrary: vi.fn() };

    ({ PopupPanoManager } = await loadModules('frontend/js/common/label-detail/PopupPanoManager.js'));
  });

  /**
   * Builds a manager the way LabelDetail does, which hands over the label before any imagery is asked for.
   * @returns {Promise<object>} The manager.
   */
  async function createManager() {
    const manager = await PopupPanoManager.create(svHolder, document.getElementById('button-holder'), false,
      viewerType, 'token');
    manager.setLabel({
      labelId: 1, label_type: 'CurbRamp', canvasX: 360, canvasY: 240, originalCanvasWidth: 720,
      originalCanvasHeight: 480, pov: POV, streetEdgeId: 5, aiGenerated: false, cropMarker: null,
    });
    return manager;
  }

  /** Drains the microtask queue. The viewer build alone is several awaits deep before setPano() is reached. */
  const flush = async () => {
    for (let i = 0; i < 20; i += 1) await Promise.resolve();
  };

  /** The person's first input, and the manager's reaction to it. */
  const act = async () => {
    person.act();
    await flush();
  };

  /** Drains microtasks, then the manager's fixed 250ms reveal delay, then microtasks again. */
  const settle = async () => {
    await flush();
    vi.advanceTimersByTime(300);
    await flush();
  };

  const fallback = () => svHolder.querySelector('#pano-fallback-container');
  const panoCanvas = () => svHolder.querySelector('#pano');
  const waitingPanel = () => svHolder.querySelector('#pano-waiting');
  const showImagery = () => waitingPanel().querySelector('button');

  test('before any input the crop is shown, with its marker and credit, and no viewer is built', async () => {
    const manager = await createManager();
    const credit = { text: 'Google' };

    let settled = false;
    manager.setPano('pano-1', POV, CROP, false, null, credit).then(() => {
      settled = true;
    });
    await settle();

    expect(viewerType.create).not.toHaveBeenCalled();
    expect(settled).toBe(false);
    expect(svHolder.querySelector('#pano-fallback-image').getAttribute('src')).toBe(CROP);
    expect(fallback().style.display).toBe('block');
    expect(svHolder.querySelector('#pano-fallback-marker').style.display).toBe('block');
    expect(attribution.show).toHaveBeenCalledWith(credit);
    // No live viewer is up to brand the imagery, so the provider's logo is ours to show.
    expect(logo.showSourceLogo).toHaveBeenCalled();
    expect(svHolder.style.visibility).toBe('visible');
    expect(loadingEl.hidden).toBe(true);
    // The viewer is built under the crop, so its canvas keeps its layout and only stops painting.
    expect(panoCanvas().style.display).toBe('block');
    expect(panoCanvas().style.visibility).toBe('hidden');
    expect(manager.activeViewerName).toBe('StaticCrop');
  });

  test('the first input builds the viewer and swaps the crop for the live pano', async () => {
    const manager = await createManager();
    const load = manager.setPano('pano-1', POV, CROP);
    await settle();

    await act();
    // Still the crop while the pano loads under it.
    expect(viewerType.create).toHaveBeenCalledTimes(1);
    expect(fallback().style.display).toBe('block');

    await settle();
    await expect(load).resolves.toBe(true);
    expect(manager.activeViewerName).toBe('Default');
    expect(fallback().style.display).toBe('none');
    expect(fallback().style.position).toBe('relative');
    expect(panoCanvas().style.visibility).toBe('');
    expect(attribution.hide).toHaveBeenCalled();
    expect(svHolder.style.visibility).toBe('visible');
  });

  test('the live viewer takes its own branding back from the crop', async () => {
    const manager = await createManager();
    const load = manager.setPano('pano-1', POV, CROP);
    await settle();
    logo.showPrimaryLogo.mockClear();

    await act();
    await settle();
    await load;
    expect(logo.showPrimaryLogo).toHaveBeenCalled();
  });

  test('a label with no crop shows a "Show imagery" button, not a loading notice for nothing', async () => {
    const manager = await createManager();
    manager.setPano('pano-1', POV, null);
    await settle();

    expect(viewerType.create).not.toHaveBeenCalled();
    expect(waitingPanel().style.display).toBe('flex');
    expect(showImagery().textContent.trim()).toBe('common:show-imagery');
    expect(loadingEl.hidden).toBe(true);
    expect(svHolder.style.visibility).toBe('visible');
    // No imagery is on screen for a provider's logo to credit.
    expect(logo.hide).toHaveBeenCalled();
  });

  test('the first input swaps the button for the loading notice, then the pano', async () => {
    const manager = await createManager();
    const load = manager.setPano('pano-1', POV, null);
    await settle();

    await act();
    expect(waitingPanel().style.display).toBe('none');
    expect(loadingEl.hidden).toBe(false);
    expect(svHolder.style.visibility).toBe('hidden');

    await settle();
    await expect(load).resolves.toBe(true);
    expect(viewerType.create).toHaveBeenCalledTimes(1);
    expect(manager.activeViewerName).toBe('Default');
    expect(loadingEl.hidden).toBe(true);
    expect(panoCanvas().style.visibility).toBe('');
  });

  test.each([
    ['a pointer press', () => new Event('pointerdown'), false],
    ['Enter', () => new KeyboardEvent('keydown', { key: 'Enter' }), true],
    ['a screen reader\'s click', () => new MouseEvent('click'), true],
  ])('%s on "Show imagery" is reported once, however many events it arrives as', async (_name, event, viaKeyboard) => {
    const manager = await createManager();
    manager.onShowImageryPress = vi.fn();
    manager.setPano('pano-1', POV, null);
    await settle();

    showImagery().dispatchEvent(event());
    showImagery().dispatchEvent(new MouseEvent('click'));

    expect(manager.onShowImageryPress).toHaveBeenCalledTimes(1);
    expect(manager.onShowImageryPress).toHaveBeenCalledWith(viaKeyboard);
  });

  test('a key that isn\'t a press of the button is not reported as one', async () => {
    const manager = await createManager();
    manager.onShowImageryPress = vi.fn();
    manager.setPano('pano-1', POV, null);
    await settle();

    showImagery().dispatchEvent(new KeyboardEvent('keydown', { key: 'Tab' }));

    expect(manager.onShowImageryPress).not.toHaveBeenCalled();
  });

  test('a crop that won\'t load before anyone has acted gives way to the button', async () => {
    const manager = await createManager();
    manager.onFallbackLost = vi.fn();
    manager.setPano('pano-1', POV, CROP);
    await settle();

    // Its re-sign finds no crop either (the suite's fetch answers not-ok), so it is given up.
    svHolder.querySelector('#pano-fallback-image').dispatchEvent(new Event('error'));
    await settle();

    expect(fallback().style.display).toBe('none');
    expect(waitingPanel().style.display).toBe('flex');
    expect(loadingEl.hidden).toBe(true);
    // The label's imagery is still coming, so the host has nothing to lock.
    expect(manager.onFallbackLost).not.toHaveBeenCalled();
    expect(viewerType.create).not.toHaveBeenCalled();
  });

  test('warmUp() builds nothing, and returns at once, until a person has acted', async () => {
    const manager = await createManager();

    await expect(manager.warmUp(3000)).resolves.toBeUndefined();
    expect(viewerType.create).not.toHaveBeenCalled();

    person.act();
    await manager.warmUp();
    expect(viewerType.create).toHaveBeenCalledTimes(1);
  });

  test('an expired label never waited on a person, since its imagery is our own copy', async () => {
    const manager = await createManager();

    await expect(manager.setPano('pano-1', POV, CROP, true)).resolves.toBe(true);
    expect(viewerType.create).not.toHaveBeenCalled();
    expect(manager.activeViewerName).toBe('StaticCrop');
    expect(fallback().style.position).toBe('relative');
  });

  test('a label that replaces a waiting one takes over, and the first one never builds', async () => {
    const manager = await createManager();
    const first = manager.setPano('pano-1', POV, CROP);
    await settle();

    const second = manager.setPano('pano-2', POV, null, true);
    await expect(second).resolves.toBe(false);
    expect(panoCanvas().style.visibility).toBe('');
    expect(waitingPanel().style.display).toBe('none');

    await act();
    await settle();
    await expect(first).resolves.toBe(false);
    expect(viewerType.create).not.toHaveBeenCalled();
  });

  test('a crop that fails after the live pano replaced it leaves the pano alone', async () => {
    const manager = await createManager();
    manager.onFallbackLost = vi.fn();
    const load = manager.setPano('pano-1', POV, CROP);
    await settle();
    await act();
    await settle();
    await load;
    attribution.hide.mockClear();
    logo.showPrimaryLogo.mockClear();

    svHolder.querySelector('#pano-fallback-image').dispatchEvent(new Event('error'));
    await settle();

    expect(panoCanvas().style.display).toBe('block');
    expect(svHolder.querySelector('#pano-not-avail').style.display).not.toBe('flex');
    expect(manager.activeViewerName).toBe('Default');
    expect(manager.onFallbackLost).not.toHaveBeenCalled();
    // The viewer on screen owns the credit and the logo now.
    expect(attribution.hide).not.toHaveBeenCalled();
    expect(logo.showPrimaryLogo).not.toHaveBeenCalled();
  });

  test.each([
    ['flagged closed by its host', () => { svHolder.dataset.closedDuringLoad = 'true'; }],
    ['gone from the layout', () => { svHolder.getBoundingClientRect = () => ({ width: 0, height: 0 }); }],
    // A dialog fades out with its layout intact, and its close event comes after the input has landed.
    ['in a dialog that has just closed', () => {
      const dialog = document.createElement('dialog');
      document.body.append(dialog);
      dialog.append(svHolder.parentElement);
    }],
  ])('a card %s when the first input lands builds nothing', async (_name, close) => {
    const manager = await createManager();
    const load = manager.setPano('pano-1', POV, CROP);
    await settle();

    // The input that ends the wait can be the one that closes the card (Esc on the LabelMap popup).
    close();
    await act();
    await settle();

    await expect(load).resolves.toBe(false);
    expect(viewerType.create).not.toHaveBeenCalled();
  });

  test('pressing "Show imagery" keeps keyboard focus in the pano area, on the loading notice then the pano', async () => {
    const manager = await createManager();
    const load = manager.setPano('pano-1', POV, null);
    await settle();
    showImagery().focus();
    expect(document.activeElement).toBe(showImagery());

    await act();
    // The button is gone, so focus goes to what says the press worked rather than back to the top of the page.
    expect(document.activeElement).toBe(loadingEl);

    await settle();
    await load;
    expect(document.activeElement).toBe(svHolder.parentElement);
  });

  test('focus is left alone when the person was somewhere else on the page', async () => {
    const manager = await createManager();
    const load = manager.setPano('pano-1', POV, null);
    await settle();

    await act();
    await settle();
    await load;
    expect(document.activeElement).toBe(document.body);
  });

  test('when the live pano then fails, the crop stays as the ordinary fallback', async () => {
    viewerType.create.mockImplementation(() => Promise.reject(new Error('quota')));
    const manager = await createManager();
    const load = manager.setPano('pano-1', POV, CROP);
    await settle();

    await act();
    await settle();
    await expect(load).resolves.toBe(true);
    expect(manager.activeViewerName).toBe('StaticCrop');
    expect(fallback().style.display).toBe('block');
    expect(fallback().style.position).toBe('relative');
    expect(panoCanvas().style.display).toBe('none');
  });
});
