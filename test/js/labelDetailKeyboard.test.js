/**
 * Tests for the label card's keyboard shortcuts (frontend/js/common/label-detail/LabelDetail.js, #5194).
 *
 * Left/right (and S, #5883) page to the previous/next label and A/Y, D/N, U cast agree, disagree and unsure — on
 * every host the shared card has, which is why the shortcuts live in the controller rather than in one host's key
 * manager.
 *
 * The listener is window-wide (the card is often the frontmost thing on the page with nothing inside it holding
 * focus, and the pano viewers stop arrow keys from propagating past `window` anyway), so the whole of the scope is
 * the ownership rule: the card has to be on screen, and the keypress has to have been aimed at it. Most of what is
 * pinned below is therefore what the card *refuses* — a typed "a" in the comment box, a browser chord, an
 * auto-repeat, focus parked on some other control, a dialog stacked over the card, a host that has hidden it.
 *
 * The other half of that rule is what the card must *keep*, which is where the shortcuts are fragile: focus
 * dropped to the body counts as the card's on a popup host, because paging keeps putting it there (an arrow
 * disables at the end of the run, the comment box disables while the next label's imagery loads, the comment list
 * and the viewer are rebuilt), and a session that stops answering keys after a few labels is the symptom. For the
 * same reason a vote never moves focus into the comment box it opens — by either input path, so that a run
 * through labels can mix the mouse and the keyboard freely (Jon, #5194).
 *
 * The shortcuts press the card's own buttons rather than reaching past them, so a hidden or disabled control means
 * the key does nothing here and is left for the page to handle (the arrows still scroll). The click they fire
 * carries `detail: 0`, the shape a browser gives a button activated with Enter or Space, which is how the handlers
 * keep logging the keyboard apart from the mouse.
 *
 * The pano manager and the card's flourishes (badges, stories, the info popover, the hide toggle) are stand-ins:
 * the real ones want a viewer and page markup, and none is what a shortcut exercises.
 */

import { loadModules, mockModule, useUtil } from './loader.js';
import { mockLabelDetailCollaborators } from './fakes.js';

mockModule('i18next', () => ({ default: { t: (key) => key } }));

/** The pano manager the card is handed; rebuilt per test so a test can settle its setPano() when it likes. */
let panoManager;

mockLabelDetailCollaborators(() => panoManager);

/**
 * Builds the card markup as views/common/labelDetail.scala.html renders it, reduced to the elements
 * #cacheElements() dereferences (several of them unguarded) plus the controls these tests drive.
 *
 * @param {Object} [opts]
 * @param {boolean} [opts.paging=true] - Render the prev/next arrows, which the template emits only for a host that
 *     asked for them (`withPaging`).
 * @param {boolean} [opts.asDialog=false] - Mount the card in a <dialog>, the way LabelPopup's hosts do, rather
 *     than in the <div> Gallery and the share page use.
 * @returns {HTMLElement} The card root, mounted in the document.
 */
function buildCard({ paging = true, asDialog = false } = {}) {
  const tag = asDialog ? 'dialog' : 'div';
  const arrows = paging
    ? `<button type="button" class="label-detail__paging label-detail__paging--prev" aria-label="Previous label"></button>
           <button type="button" class="label-detail__paging label-detail__paging--next" aria-label="Next label"></button>`
    : '';
  document.body.innerHTML = `
      <button type="button" id="outside">Somewhere else on the page</button>
      <${tag} id="card" class="label-detail">
        <header class="label-detail__header">
          <h2 class="label-detail__title">
            <span class="label-type-trigger label-type-trigger--static">
              <img class="label-type-trigger__icon" alt=""><span class="label-type-trigger__name"></span>
            </span>
            <button type="button" class="label-type-trigger label-type-trigger__button" hidden aria-expanded="false">
              <img class="label-type-trigger__icon" alt=""><span class="label-type-trigger__name"></span>
            </button>
          </h2>
          <button type="button" class="label-detail__delete" hidden></button>
          <span class="label-detail__own-badge" role="img" hidden></span>
          <span class="label-detail__edit-status label-detail__edit-status--type" role="status"></span>
        </header>
        <div class="label-type-popover" popover hidden>
          <p class="label-type-popover__hint" hidden></p>
          <div class="label-type-popover__chips"></div>
        </div>

        <div class="label-detail__pano-wrap">
          ${arrows}
          <div class="label-detail__pano"></div>
          <div class="label-detail__deleted-notice" role="status" hidden>
            <span class="label-detail__deleted-notice-text"></span>
            <button type="button" class="label-detail__restore" hidden></button>
          </div>
          <button type="button" class="label-detail__hide-label"></button>
          <div class="label-detail__pano-overlay" role="group">
            <button type="button" class="label-detail__pano-overlay-button label-detail__pano-overlay-button--agree" data-action="validate" data-result="Agree" aria-pressed="false">Agree</button>
            <button type="button" class="label-detail__pano-overlay-button label-detail__pano-overlay-button--disagree" data-action="validate" data-result="Disagree" aria-pressed="false">Disagree</button>
            <button type="button" class="label-detail__pano-overlay-button label-detail__pano-overlay-button--unsure" data-action="validate" data-result="Unsure" aria-pressed="false">Unsure</button>
          </div>
        </div>

        <div class="label-detail__meta-row">
          <div class="label-detail__meta-cell">
            <span><span class="label-detail__labeled-word">Labeled</span>:</span>
            <span class="label-detail__timestamp label-detail__meta-value"></span>
          </div>
          <div class="label-detail__meta-cell">
            <span class="label-detail__image-capture-date label-detail__meta-value"></span>
          </div>
          <span class="label-detail__meta-divider label-detail__meta-divider--views" hidden></span>
          <div class="label-detail__meta-cell label-detail__meta-cell--views" hidden><span class="label-detail__views"></span></div>
          <span class="label-detail__meta-divider label-detail__meta-divider--address" aria-hidden="true" hidden></span>
          <div class="label-detail__meta-cell label-detail__meta-cell--address" hidden>
            <a class="label-detail__address label-detail__meta-value"></a>
          </div>
          <button type="button" class="label-detail__meta-cell label-detail__meta-cell--details">
            <span class="label-detail__info-button-host"></span>
          </button>
        </div>

        <div class="label-detail__columns">
          <section class="label-detail__col label-detail__col--validations">
            <div class="label-detail__vote-display">
              <button type="button" class="label-detail__vote label-detail__vote--agree" aria-pressed="false">
                <span class="label-detail__vote-top">
                  <img alt="" class="label-detail__vote-icon">
                  <span class="label-detail__vote-count">0</span>
                </span>
              </button>
              <button type="button" class="label-detail__vote label-detail__vote--disagree" aria-pressed="false">
                <span class="label-detail__vote-top">
                  <img alt="" class="label-detail__vote-icon">
                  <span class="label-detail__vote-count">0</span>
                </span>
              </button>
              <button type="button" class="label-detail__vote label-detail__vote--unsure" aria-pressed="false">
                <span class="label-detail__vote-top">
                  <img alt="" class="label-detail__vote-icon">
                  <span class="label-detail__vote-count">0</span>
                </span>
              </button>
            </div>
          </section>

          <section class="label-detail__col label-detail__col--severity">
            <div class="label-detail__col-header">
              <h3 class="label-detail__col-title label-detail__severity-title">Severity</h3>
              <span class="label-detail__edit-status" role="status" aria-live="polite"></span>
            </div>
            <div class="label-detail__severity-faces" role="group" aria-label="Severity">
              <button type="button" class="severity-button severity-button--static" data-severity="1" aria-disabled="true" aria-pressed="false" tabindex="-1">
                <img alt="" class="severity-button__icon">
                <span class="severity-button__label">Low</span>
              </button>
              <button type="button" class="severity-button severity-button--static" data-severity="2" aria-disabled="true" aria-pressed="false" tabindex="-1">
                <img alt="" class="severity-button__icon">
                <span class="severity-button__label">Medium</span>
              </button>
              <button type="button" class="severity-button severity-button--static" data-severity="3" aria-disabled="true" aria-pressed="false" tabindex="-1">
                <img alt="" class="severity-button__icon">
                <span class="severity-button__label">High</span>
              </button>
            </div>
          </section>

          <section class="label-detail__col label-detail__col--tags">
            <div class="label-detail__col-header">
              <h3 class="label-detail__col-title label-detail__tags-title">Tags</h3>
              <button type="button" class="label-detail__tags-edit" hidden aria-expanded="false">Edit</button>
              <span class="label-detail__edit-status" role="status" aria-live="polite"></span>
            </div>
            <div class="label-detail__tags"></div>
          </section>
        </div>

        <div class="label-detail__desc-comments">
          <section class="label-detail__description-section">
            <div class="label-detail__description"></div>
          </section>
          <section class="label-detail__comments-section">
            <h3 class="label-detail__col-title label-detail__comments-title" tabindex="-1">
              <span class="label-detail__comments-count" hidden></span>
            </h3>
            <div class="label-detail__comment-row">
              <label class="sr-only" for="label-detail-comment-input">Why?</label>
              <input type="text" id="label-detail-comment-input" class="label-detail__comment-input">
              <button type="button" class="label-detail__comment-submit" data-action="submit-comment">Comment</button>
              <button type="button" class="label-detail__comment-cancel" data-action="cancel-comment-edit" hidden>Cancel</button>
            </div>
            <span class="label-detail__comment-confirmation" role="status" aria-live="polite" hidden></span>
            <div class="label-detail__validator-comments"></div>
          </section>
        </div>

        <section class="label-detail__stories" hidden></section>
        <span class="label-detail__story-status sr-only" role="status" aria-live="polite"></span>

        <!-- The story composer and the photo lightbox are rendered inside the card, so a dialog that takes
             the keyboard from it is a sibling of everything above rather than a stranger elsewhere on the page. -->
        <dialog class="story-composer"><button type="button" id="composer-field">Post</button></dialog>

        <div class="label-detail__footer">
          <a class="label-detail__explore-link" hidden></a>
          <a class="label-detail__labelmap-link" hidden></a>
          <div class="label-detail__share"><button type="button" class="label-detail__share-trigger"></button></div>
        </div>
      </${tag}>`;
  return document.getElementById('card');
}

/** A deferred promise, so a test decides when this label's imagery resolves. */
function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

/**
 * Label metadata in the shape `/label/id/:id` serves.
 *
 * @param {Object} [overrides] - Fields to change.
 * @returns {Object}
 */
function meta(overrides = {}) {
  return {
    label_id: 42,
    label_type: 'Obstacle',
    severity: 2,
    tags: [],
    can_edit: false,
    from_current_user: false,
    description: '',
    pano_id: 'pano-1',
    lat: 47.61,
    lng: -122.33,
    camera_lat: 47.615,
    camera_lng: -122.335,
    heading: 250.5,
    pitch: -12,
    zoom: 2,
    canvas_x: 100,
    canvas_y: 200,
    street_edge_id: 7,
    region_id: 3,
    timestamp: '2026-08-01T12:00:00Z',
    image_capture_date: '2025-06-01',
    num_agree: 0,
    num_disagree: 0,
    num_unsure: 0,
    user_validation: null,
    ai_validation: null,
    comments: [],
    ...overrides,
  };
}

describe('the label card\'s keyboard shortcuts (#5194)', () => {
  let LabelDetail;
  let card;
  let setPano;
  /** Every POST the card makes: validations go through util.lazyIdentityFetch, not window.fetch. */
  let post;
  /** Answers opts.isOpen, so a test can put the card's host into its hidden state. */
  let hostOpen;

  /** Drains the microtask queue that the card's promise chains spread work across. */
  const flush = () => new Promise((resolve) => { setTimeout(resolve, 0); });

  const q = (sel) => card.querySelector(sel);
  const overlayButton = (result) => q(`.label-detail__pano-overlay-button--${result}`);
  const prevArrow = () => q('.label-detail__paging--prev');
  const nextArrow = () => q('.label-detail__paging--next');

  /** The bodies of the validations posted so far, newest last. */
  const validations = () => post.mock.calls
    .filter(([url]) => url === '/labelmap/validate')
    .map(([, opts]) => JSON.parse(opts.body));

  /**
     * Presses a key the way a browser routes one: at whatever currently has focus, bubbling up to `window`.
     *
     * @param {string} code - The physical key, e.g. 'KeyA' or 'ArrowRight'.
     * @param {Object} [init] - Extra KeyboardEvent fields (modifiers, `repeat`).
     * @returns {KeyboardEvent} The dispatched event, for asserting on defaultPrevented.
     */
  function press(code, init = {}) {
    const event = new KeyboardEvent('keydown', { code, bubbles: true, cancelable: true, ...init });
    (document.activeElement || document.body).dispatchEvent(event);
    return event;
  }

  /** Builds the markup and mounts a card on it. Any previous card is detached by the rebuild. */
  async function mount({ paging = true, asDialog = false, hosted = false } = {}) {
    card = buildCard({ paging, asDialog });
    card.detail = await LabelDetail.create(card, {
      admin: false,
      viewerType: 'Default',
      currUsername: 'tester',
      panoOverlaySource: 'test',
      // Only a host that shows and hides an inline panel passes this; a <dialog> host answers for itself.
      isOpen: hosted ? () => hostOpen : undefined,
    });
    return card;
  }

  /** Shows a label and settles its imagery, which is what unlocks the card's controls. */
  async function showLabel(overrides) {
    setPano = deferred();
    panoManager.setPano.mockImplementation(() => setPano.promise);
    const payload = meta(overrides);
    await card.detail.showLabel(payload, 'TestSource');
    setPano.resolve(true);
    await setPano.promise;
    await flush();
    return payload;
  }

  beforeEach(async () => {
    hostOpen = true;

    post = vi.fn(async () => ({ ok: true, status: 200, json: async () => ({}) }));

    window.logWebpageActivity = vi.fn();
    useUtil({ lazyIdentityFetch: post });

    setPano = deferred();
    panoManager = {
      clearLabels: vi.fn(),
      setLabel: vi.fn(),
      setLabelsHidden: vi.fn(),
      setPano: vi.fn(() => setPano.promise),
      activeViewerName: 'Default',
      panoViewer: {
        currPanoData: null,
        getPanoId: () => 'pano-1',
        getPosition: () => ({ lat: 47.61, lng: -122.33 }),
        getViewerType: () => 'gsv',
      },
      getPov: () => ({ heading: 250.5, pitch: -12, zoom: 2 }),
      getOriginalPosition: () => ({ heading: 250.5, pitch: -12 }),
      // Measured when a vote is submitted; jsdom lays nothing out.
      svHolder: Object.defineProperties(document.createElement('div'), {
        clientWidth: { value: 720 }, clientHeight: { value: 480 },
      }),
      label: { labelId: 42, label_type: 'Obstacle' },
    };

    window.fetch = vi.fn(async () => ({ ok: true, status: 200, json: async () => ({}) }));

    ({ LabelDetail } = await loadModules('frontend/js/common/label-detail/LabelDetail.js'));

    await mount();
  });

  describe('the vote keys', () => {
    test.each([
      ['KeyA', 'Agree'],
      ['KeyY', 'Agree'],
      ['KeyD', 'Disagree'],
      ['KeyN', 'Disagree'],
      ['KeyU', 'Unsure'],
    ])('%s casts %s', async (code, result) => {
      // A/Y and D/N are the pairs Validate offers for the same two verdicts, kept here so the muscle memory
      // built up in that tool carries over to the card.
      await showLabel();

      press(code);
      await flush();

      expect(validations().map((v) => v.validation_result)).toEqual([result]);
    });

    test('a key a page script sends to the document itself, with no element behind it, still votes', async () => {
      await showLabel();

      document.dispatchEvent(new KeyboardEvent('keydown', { code: 'KeyA', bubbles: true, cancelable: true }));
      await flush();

      expect(validations().map((v) => v.validation_result)).toEqual(['Agree']);
    });

    test('the key drives the card\'s own button, as a click a pointer did not make', async () => {
      // Going through the button rather than around it is what keeps one code path per action — the host's
      // handler and every disabled guard already on the control — and `detail: 0` is what still lets that
      // handler count the keyboard apart from the mouse.
      await showLabel();
      const clicks = [];
      overlayButton('agree').addEventListener('click', (e) => clicks.push(e.detail));

      press('KeyA');
      await flush();

      expect(clicks).toEqual([0]);
    });

    test('pressing the vote you already cast clears it, logged as a shortcut rather than a click', async () => {
      // Clearing a vote deletes its row, so this event is the only record it happened (#4653) — and the two
      // input paths have to stay countable apart (docs/logged-events.md).
      await showLabel({ user_validation: 'Agree', num_agree: 1 });

      press('KeyA');
      await flush();

      expect(validations()[0].undone).toBe(true);
      expect(window.logWebpageActivity).toHaveBeenCalledWith(
        'KeyboardShortcut_module=LabelDetail_action=ClearVote_result=Agree_labelId=42',
      );
    });

    test('a card that cannot be validated ignores them', async () => {
      // Your own label is never yours to validate (#5047): the overlay buttons are disabled, and the
      // shortcut is the same control, so it is disabled too.
      await showLabel({ from_current_user: true });

      press('KeyA');
      await flush();

      expect(validations()).toEqual([]);
    });
  });

  describe('the paging keys', () => {
    test.each([
      ['ArrowLeft', 'prev'],
      ['ArrowRight', 'next'],
      ['KeyS', 'next'],
    ])('%s presses the card\'s %s arrow', async (code, which) => {
      // S sits between A and D, so a run of labels needs only the left hand, as on Validate (#5883).
      await showLabel();
      const clicked = vi.fn();
      (which === 'prev' ? prevArrow() : nextArrow()).addEventListener('click', clicked);

      press(code);

      expect(clicked).toHaveBeenCalledTimes(1);
      expect(clicked.mock.calls[0][0].detail).toBe(0);
    });

    test('letters go by what is printed on the key, as on Validate (#5618)', async () => {
      // On Colemak the printed S sits where QWERTY has D, and the printed R where QWERTY has S.
      await showLabel();
      const next = vi.fn();
      nextArrow().addEventListener('click', next);

      press('KeyD', { key: 's' });
      press('KeyS', { key: 'r' });
      await flush();

      expect(next).toHaveBeenCalledTimes(1);
      expect(validations()).toEqual([]);
    });

    test.each(['ArrowRight', 'KeyS'])('%s leaves a disabled next arrow alone, for the page to use', async (code) => {
      // Nothing to page to, so nothing to swallow: the arrow keys have to keep scrolling the host page.
      await showLabel();
      nextArrow().setAttribute('aria-disabled', 'true'); // How the hosts switch the arrows off (#5135).
      const next = vi.fn();
      nextArrow().addEventListener('click', next);

      const event = press(code);

      expect(next).not.toHaveBeenCalled();
      expect(event.defaultPrevented).toBe(false);
    });

    test.each(['ArrowRight', 'KeyS'])('%s leaves an arrow hidden until its navigator arrives', async (code) => {
      // LabelPopup hides both arrows until the host hands it a navigator, which on LabelMap arrives only
      // once the viewport's labels have loaded (#5068).
      await showLabel();
      nextArrow().hidden = true;
      const next = vi.fn();
      nextArrow().addEventListener('click', next);

      const event = press(code);

      expect(next).not.toHaveBeenCalled();
      expect(event.defaultPrevented).toBe(false);
    });

    test.each(['ArrowRight', 'KeyS'])('%s does nothing on a host with no arrows at all', async (code) => {
      // The dashboard's popup and the share page render the card without paging.
      await mount({ paging: false });
      await showLabel();

      const event = press(code);

      expect(event.defaultPrevented).toBe(false);
    });

    test('S waits while "Other…" holds words not yet saved, which paging would throw out', async () => {
      await showLabel();
      const next = vi.fn();
      nextArrow().addEventListener('click', next);
      press('KeyD');
      await flush();
      const other = document.querySelector('.reason-popover .reason-chips__chip--other');
      other.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, detail: 0 }));
      const field = document.querySelector('.reason-popover .reason-chips__other-input');
      field.value = 'blocked by a bin';
      field.dispatchEvent(new Event('input', { bubbles: true }));
      document.querySelector('.reason-popover .reason-chips__other-save').focus();

      press('KeyS');
      expect(next).not.toHaveBeenCalled();

      field.value = '';
      field.dispatchEvent(new Event('input', { bubbles: true }));
      press('KeyS');
      expect(next).toHaveBeenCalledTimes(1);
    });
  });

  describe('what the card refuses to claim', () => {
    test('a key typed into the comment box', async () => {
      // The comment box is inside the card, so "a" has to stay an "a" and the arrows have to move the caret.
      await showLabel({ user_validation: 'Agree', num_agree: 1 });
      const prev = vi.fn();
      prevArrow().addEventListener('click', prev);
      q('.label-detail__comment-input').focus();

      press('KeyA');
      const arrow = press('ArrowLeft');
      await flush();

      expect(validations()).toEqual([]);
      expect(prev).not.toHaveBeenCalled();
      expect(arrow.defaultPrevented).toBe(false);
    });

    test.each([
      ['ctrlKey'],
      ['metaKey'],
      ['altKey'],
    ])('a chord held with %s, which belongs to the browser', async (modifier) => {
      await showLabel();

      press('KeyA', { [modifier]: true });
      await flush();

      expect(validations()).toEqual([]);
    });

    test('an auto-repeat from a held key', async () => {
      // Holding an arrow down would otherwise page through labels at the OS repeat rate, each step firing a
      // fresh imagery load.
      await showLabel();
      const next = vi.fn();
      nextArrow().addEventListener('click', next);

      press('ArrowRight', { repeat: true });

      expect(next).not.toHaveBeenCalled();
    });

    test('a key pressed with focus parked on some other control', async () => {
      await showLabel();
      document.getElementById('outside').focus();

      press('KeyA');
      await flush();

      expect(validations()).toEqual([]);
    });

    test('a key pressed inside a dialog stacked over the card', async () => {
      // The story composer and its photo lightbox are rendered inside the card's markup, so being inside
      // the card doesn't settle who owns the key.
      await showLabel();
      const composer = q('.story-composer');
      composer.setAttribute('open', ''); // jsdom has no modal dialog implementation.
      document.getElementById('composer-field').focus();

      press('KeyA');
      await flush();

      expect(validations()).toEqual([]);
    });

    test('a key pressed while the host has hidden the card', async () => {
      // Gallery's expanded view hides its panel with CSS rather than closing a <dialog>, so it answers
      // for itself through opts.isOpen — otherwise a stray "a" would vote on the last label it showed.
      await mount({ hosted: true });
      await showLabel();
      hostOpen = false;

      press('KeyA');
      await flush();

      expect(validations()).toEqual([]);
    });

    test('a key pressed at a <dialog> host that is closed', async () => {
      // LabelPopup's hosts leave the card in the document between openings; a closed dialog owns nothing.
      await mount({ asDialog: true });
      await showLabel();

      press('KeyA');
      await flush();

      expect(validations()).toEqual([]);
    });

    test('a key pressed at a card the host has taken out of the document', async () => {
      await showLabel();
      const detached = card;
      detached.remove();

      press('KeyA');
      await flush();

      expect(validations()).toEqual([]);
    });
  });

  describe('a <dialog> host', () => {
    test('takes the keys once it is open', async () => {
      await mount({ asDialog: true });
      card.setAttribute('open', ''); // What showModal() sets; jsdom implements neither.
      await showLabel();
      // A modal dialog always holds focus, so this is the state the shortcuts actually run in.
      overlayButton('agree').focus();

      press('KeyU');
      await flush();

      expect(validations().map((v) => v.validation_result)).toEqual(['Unsure']);
    });
  });

  describe('the vote pop (#5475)', () => {
    // Every vote gets it, pointer or keyboard, cast or cleared, as a Gallery card's does. jsdom has no Web
    // Animations API, so a spy stands in for `animate` on every element and the calls say which tallies moved.
    let animate;
    beforeEach(() => {
      animate = vi.fn();
      HTMLElement.prototype.animate = animate;
    });
    afterEach(() => {
      delete HTMLElement.prototype.animate;
    });
    const movedElements = () => animate.mock.instances;

    test.each([
      ['a click', () => overlayButton('unsure').dispatchEvent(
        new MouseEvent('click', { bubbles: true, cancelable: true, detail: 1 })
      )],
      ['a shortcut', () => press('KeyU')],
    ])('%s pops the icon it gained and moves the counts it changed', async (_how, vote) => {
      await showLabel({ user_validation: 'Agree', num_agree: 1 });

      vote();
      await flush();

      // The unsure hand and its count rise; the agree count it took the vote from dips.
      expect(movedElements()).toEqual([
        q('.label-detail__vote--unsure .label-detail__vote-icon'),
        q('.label-detail__vote--unsure .label-detail__vote-count'),
        q('.label-detail__vote--agree .label-detail__vote-count'),
      ]);
    });

    test('clearing a vote dips its count and pops nothing', async () => {
      await showLabel({ user_validation: 'Agree', num_agree: 1 });

      press('KeyA');
      await flush();

      expect(validations()[0].undone).toBe(true);
      expect(movedElements()).toEqual([q('.label-detail__vote--agree .label-detail__vote-count')]);
    });

    test('paging away cancels a pop still running, so it cannot report a vote on the next label', async () => {
      // The icon and count elements are cached once and reused for every label the card shows.
      await showLabel({ label_id: 100 });
      press('KeyA');
      await flush();
      const cancel = vi.fn();
      const icon = q('.label-detail__vote--agree .label-detail__vote-icon');
      const count = q('.label-detail__vote--agree .label-detail__vote-count');
      icon.getAnimations = () => [{ cancel }];
      count.getAnimations = () => [{ cancel }];

      await showLabel({ label_id: 101 });

      expect(cancel).toHaveBeenCalledTimes(2);
    });

    test('a vote the server refused moves nothing', async () => {
      await showLabel();
      post.mockImplementation(async () => ({ ok: false, status: 500, json: async () => ({}) }));
      vi.spyOn(console, 'error').mockImplementation(() => {});

      press('KeyA');
      await flush();

      expect(animate).not.toHaveBeenCalled();
      console.error.mockRestore();
    });
  });

  describe('keeping the keyboard while paging', () => {
    /**
         * Leaves the DOM in the state a browser produces when the focused control stops being focusable under the
         * reader: the control disabled, and focus fallen back to the body.
         *
         * jsdom runs no focus fixup — disabling the active element leaves it active — so the fallback is spelled
         * out here, and it has to happen while the element is still focusable, hence blur before disable.
         *
         * @param {HTMLElement} el - The control that goes away under the reader.
         */
    function dropFocusToBody(el) {
      el.focus();
      el.blur();
      el.disabled = true;
    }

    test('focus dropped to the body under an open popup still belongs to the card', async () => {
      // The comment Save disables while the next label's imagery loads, dropping focus to the body. The popup is
      // modal, so the keys still belong to the card.
      await mount({ asDialog: true });
      card.setAttribute('open', '');
      await showLabel();
      dropFocusToBody(q('.label-detail__comment-submit'));
      expect(document.activeElement).toBe(document.body);

      press('KeyA');
      await flush();

      expect(validations().map((v) => v.validation_result)).toEqual(['Agree']);
    });

    test('...but not while a dialog is stacked over it', async () => {
      // Same focusless state, with the story composer up: it owns the keyboard until it closes, and with no
      // focused node to read the layering off, the open dialog itself is the answer.
      await mount({ asDialog: true });
      card.setAttribute('open', '');
      await showLabel();
      q('.story-composer').setAttribute('open', ''); // jsdom has no modal dialog implementation.
      dropFocusToBody(q('.label-detail__comment-submit'));

      press('KeyA');
      await flush();

      expect(validations()).toEqual([]);
    });

    test('a shortcut vote leaves focus alone rather than opening the comment box under it', async () => {
      // The box still opens with its prompt; what it must not do is take focus, which would turn the next
      // A/D/U or arrow into a typed character and end the paging run.
      await showLabel({ user_validation: null });

      press('KeyA');
      await flush();

      expect(q('.label-detail__comment-row').classList.contains('is-open')).toBe(true);
      expect(document.activeElement).not.toBe(q('.label-detail__comment-input'));

      // And the run continues: the next key still reaches the card.
      const next = vi.fn();
      nextArrow().addEventListener('click', next);
      press('ArrowRight');
      expect(next).toHaveBeenCalledTimes(1);
    });

    test('nor does a pointer vote, so the two input paths stay interchangeable', async () => {
      // A run through labels is often mouse and keyboard together, and a box that swallows focus on one of
      // those paths and not the other makes which keys work depend on how the last vote was cast.
      await showLabel({ user_validation: null });

      overlayButton('agree').dispatchEvent(
        new MouseEvent('click', { bubbles: true, cancelable: true, detail: 1 })
      );
      await flush();

      expect(q('.label-detail__comment-row').classList.contains('is-open')).toBe(true);
      expect(document.activeElement).not.toBe(q('.label-detail__comment-input'));
    });
  });

  describe('claiming a key', () => {
    test('stops it, so nothing further down the page acts on it as well', async () => {
      await showLabel();
      const downstream = vi.fn();
      document.addEventListener('keydown', downstream);

      const event = press('KeyA');
      await flush();

      expect(event.defaultPrevented).toBe(true);
      expect(downstream).not.toHaveBeenCalled();
      document.removeEventListener('keydown', downstream);
    });

    test('a key the card has no use for passes straight through', async () => {
      await showLabel();
      const downstream = vi.fn();
      document.addEventListener('keydown', downstream);

      const event = press('KeyK');

      expect(event.defaultPrevented).toBe(false);
      expect(downstream).toHaveBeenCalledTimes(1);
      document.removeEventListener('keydown', downstream);
    });
  });
});
