/**
 * Tests for Gallery's rapid validation (`/gallery?rapidValidation=true`, #6242): the grid holds only labels the viewer
 * can still vote on, and a vote swaps its card for the next one without moving any other.
 *
 * What goes wrong here goes wrong quietly: a label shown twice or never, a second click that takes the vote back, a
 * "you're all caught up" over labels that failed to load. So the cards, their vote buttons and the container are all
 * real, votes are cast by clicking the buttons, and the tests decide when each request and each image is answered,
 * since most of these faults need two things to land in a particular order. Only the expanded view is a stand-in; its
 * half of the mode is in galleryExpandedView.test.js.
 */

import { loadModules, mockModule, useUtil } from './loader.js';
import { fakeTracker, fakePanoOverlays } from './fakes.js';
import { flush } from './support/routeFetch.js';

mockModule('i18next', () => ({ default: { t: (key, opts) => (opts ? `${key} ${JSON.stringify(opts)}` : key) } }));
mockModule('frontend/js/common/BadgeAchievements.js', () => ({ BadgeAchievements: { recordValidation: vi.fn() } }));
fakePanoOverlays();

/** The expanded view, as far as the container is concerned: open or not, and closed on every page turn. */
let view;
mockModule('frontend/js/gallery/expandedview/ExpandedView.js', () => ({
  ExpandedView: { create: async () => view },
}));

/**
 * One entry of POST /label/labels. With no picture URL its image load settles at once.
 * @param {number} labelId
 * @param {object} [overrides] - Fields to change on the label.
 * @param {?string} [picture] - An image URL, whose load the test then has to settle (see `picture`).
 * @returns {object} The entry.
 */
const entry = (labelId, overrides = {}, picture = null) => ({
  label: {
    label_id: labelId, label_type: 'CurbRamp', pano_id: `pano-${labelId}`, region_id: 7, severity: 2,
    canvas_x: 360, canvas_y: 240, canvas_width: 720, canvas_height: 480, correct: null, agree_count: 0,
    disagree_count: 0, unsure_count: 0, user_validation: null, ai_validation: null, tags: [], ai_generated: false,
    comments: [], backup_image_url: null, from_current_user: false, ...overrides,
  },
  cropUrl: null,
  cropMarker: null,
  gsvImageUrl: picture,
});

/** Both ends included. */
const range = (from, to) => Array.from({ length: to - from + 1 }, (_, i) => from + i);

const entries = (from, to) => range(from, to).map((id) => entry(id));

describe('rapid validation', () => {
  let CardContainer;
  let reasonPopover;
  let container;
  let ui;
  let filterState;
  let cardFilter;
  let tracker;
  /** What performance.now() says, so a test can step past the hold on a card that has just arrived. */
  let clock;
  let reducedMotion;
  /** @type {object[]} The bodies POSTed to /label/labels. */
  let labelRequests;
  /** @type {Function[]} Answers for the label requests in flight, oldest first. */
  let labelPending;
  /** @type {object[]} The bodies POSTed to /labelmap/validate. */
  let votes;
  /** @type {Function[]} Answers for the votes in flight, while `holdVotePosts` is on. */
  let votePending;
  let holdVotePosts;
  /** @type {object[]} The bodies POSTed to /labelmap/comment, a picked or typed reason each. */
  let comments;
  /** @type {Function[]} Answers for the comments in flight, while `holdComments` is on. */
  let commentPending;
  let holdComments;

  const ok = { ok: true, status: 200 };
  const failed = { ok: false, status: 500 };

  const idOf = (el) => Number(el.id.replace('gallery_card_', ''));
  const cells = () => [...ui.holder.children];
  /** The label ids on screen, in order; an emptied cell reads as null. */
  const shown = () => cells().map((el) => (el.classList.contains('gallery-card--gone') ? null : idOf(el)));
  const listed = () => container.getCurrentCards().getCards().map((card) => card.getLabelId());
  const cardEl = (id) => container.findCardByLabelId(id).getElement();
  const button = (id, vote = 'agree') => cardEl(id).querySelector(`.gallery-card-${vote}-button`);
  /** Never `disabled`, which would drop the focus of someone waiting on it. */
  const undoOffered = () => !ui.rapidUndo.disabled && ui.rapidUndo.getAttribute('aria-disabled') === 'false';
  const note = () => ui.rapidNote.textContent;
  const status = () => ui.rapidStatus.textContent;
  /** Waits, since the live region is written a moment after it is emptied. */
  const announced = (text) => vi.waitFor(() => expect(status()).toBe(text));
  const countText = () => document.getElementById('gallery-list-count').textContent;
  const loggedNotes = (action) => tracker.push.mock.calls.filter(([a]) => a === action).map(([, , notes]) => notes);
  /** The votes counted so far: agreed, disagreed, unsure. */
  const counts = () => [...ui.rapidVotes.querySelectorAll('strong')].map((el) => Number(el.textContent));
  const pagerShown = () => ui.pageControl.style.display !== 'none';
  const noMatchesShown = () => ui.labelsNotFound.style.display === 'block';
  /** For a test to settle with `.onload()` or `.onerror()`. */
  const flyer = () => document.querySelector('.rapid-flyer');
  const picture = (id) => cardEl(id).querySelector('.static-gallery-image');

  /** Gives a card a picture that has loaded, so that there is a photo to see leave. */
  function showPicture(id) {
    picture(id).classList.remove('static-gallery-image--missing');
    picture(id).src = `/${id}.jpg`;
  }

  /** Answers the oldest label request in flight, or fails it. */
  async function answerLabels(labels, extra = {}) {
    labelPending.shift()(labels === null
      ? failed
      : { ok: true, json: async () => ({ labelsOfType: labels, ...extra }) });
    await flush();
  }

  async function answerVote(response = ok) {
    votePending.shift()(response);
    await flush();
  }

  /** Votes past any hold on the card, and lets what follows settle. */
  async function vote(id, option = 'agree') {
    clock += 1000;
    button(id, option).click();
    await flush();
  }

  /** @param {?object[]} labels - What the opening query is answered with; null fails it. */
  async function open(labels, { labelIds = [], rapid = true, unavailable } = {}) {
    container = await CardContainer.create(ui, {
      initialFilters: {
        regionIds: [], aiValidationOptions: [], labelIds, defaultSource: 'all', rapidValidation: rapid,
      },
      regionNames: {}, panoViewerType: null, viewerAccessToken: null, currUsername: null,
    }, cardFilter, tracker);
    await answerLabels(labels, unavailable ? { unavailableLabelIds: unavailable } : {});
  }

  const openList = (labels, opts = {}) => open(labels, { labelIds: labels.map((l) => l.label.label_id), ...opts });

  async function turn(direction) {
    ui[`${direction}Page`].click();
    await flush();
  }

  beforeAll(async () => {
    window.structuredClone ??= (v) => JSON.parse(JSON.stringify(v)); // Missing from this jsdom.
    ({ CardContainer, reasonPopover } = await loadModules(
      'frontend/js/gallery/cards/CardContainer.js', 'frontend/js/common/ReasonPopover.js',
    ));
  });

  beforeEach(() => {
    reasonPopover().close();
    const popover = document.querySelector('.reason-popover'); // The page's one, which wiping the page would detach.
    document.body.innerHTML = `
      <div id="page-loading"></div>
      <div id="labels-not-found-text"></div>
      <p id="gallery-list-count" data-requested="3"></p>
      <p id="gallery-list-error" hidden></p>
      <details id="gallery-list-unavailable" hidden><summary></summary><ul class="gallery-list-bar__ids"></ul></details>
      <button type="button" id="gallery-rapid-undo" aria-disabled="true"></button>
      <p id="gallery-rapid-note" tabindex="-1"></p>
      <p id="gallery-rapid-status" role="status"></p>
      <div id="image-card-container" class="cards"></div>
      <div class="gallery-expanded-view"></div>
      <div class="page-control">
        <button type="button" id="prev-page"></button><div id="page-number"></div>
        <button type="button" id="next-page"></button>
      </div>
      <div id="gallery-rapid-votes"></div>`;
    document.body.append(popover);
    const byId = (id) => document.getElementById(id);
    ui = {
      holder: byId('image-card-container'), prevPage: byId('prev-page'), pageNumber: byId('page-number'),
      nextPage: byId('next-page'), pageControl: document.querySelector('.page-control'),
      pageLoading: byId('page-loading'), labelsNotFound: byId('labels-not-found-text'),
      expandedView: document.querySelector('.gallery-expanded-view'), rapidUndo: byId('gallery-rapid-undo'),
      rapidNote: byId('gallery-rapid-note'), rapidStatus: byId('gallery-rapid-status'),
      rapidVotes: byId('gallery-rapid-votes'),
    };
    filterState = { types: ['CurbRamp'], sort: 'random', source: 'all', includeLowQuality: false };
    cardFilter = {
      getStatus: () => ({ currentLabelTypes: filterState.types }),
      getAppliedValidationOptions: () => ['correct', 'unsure', 'unvalidated'],
      getAppliedSeverities: () => ['null', '1', '2', '3'],
      getAppliedTagsByType: () => ({}),
      getAppliedTagNames: () => [],
      getSort: () => filterState.sort,
      getSource: () => filterState.source,
      getIncludeLowQuality: () => filterState.includeLowQuality,
      onUpdate: (listener) => { cardFilter.update = listener; },
      onRestart: (listener) => { cardFilter.restart = listener; },
      disable: vi.fn(),
      enable: vi.fn(),
    };
    view = {
      open: false,
      onPageCardsRendered: vi.fn(),
      restoreFromUrl: vi.fn(),
      closeExpandedView: vi.fn(() => { view.open = false; }),
      updateCardIndex: vi.fn(),
    };
    tracker = fakeTracker();
    labelRequests = [];
    labelPending = [];
    votes = [];
    votePending = [];
    holdVotePosts = false;
    comments = [];
    commentPending = [];
    holdComments = false;
    const fetch = (url, { body }) => new Promise((resolve) => {
      if (url === '/label/labels') {
        labelRequests.push(JSON.parse(body));
        labelPending.push(resolve);
      } else if (url === '/labelmap/comment') {
        comments.push(JSON.parse(body));
        if (holdComments) commentPending.push(resolve);
        else resolve(ok);
      } else {
        votes.push(JSON.parse(body));
        if (holdVotePosts) votePending.push(resolve);
        else resolve(ok);
      }
    });
    window.fetch = fetch;
    useUtil({ lazyIdentityFetch: fetch });
    window.scrollTo = vi.fn();
    window.ResizeObserver = class {
      observe() {}
    };
    clock = 1000;
    vi.spyOn(performance, 'now').mockImplementation(() => clock);
    reducedMotion = true;
    Element.prototype.animate = () => {}; // Missing from jsdom.
    window.matchMedia = () => ({ matches: reducedMotion });
    vi.spyOn(console, 'error').mockImplementation(() => {});
  });

  describe('a vote', () => {
    it('swaps its card for the next one and leaves every other card where it is', async () => {
      await open(entries(1, 30));
      const before = cells();

      await vote(4);

      expect(shown()).toEqual([1, 2, 3, 10, 5, 6, 7, 8, 9]);
      cells().forEach((el, i) => {
        if (i !== 3) expect(el).toBe(before[i]);
      });
      expect(container.getCardByIndex(3).getLabelId()).toBe(10);
      expect(votes).toMatchObject([{ label_id: 4, validation_result: 'Agree', undone: false }]);
      await announced('gallery:rapid-next {"labelType":"common:curb-ramp"}');
      expect(loggedNotes('RapidCardReplace')).toEqual([{ labelId: 4, nextLabelId: 10 }]);
    });

    it('leaves the grid alone without the flag', async () => {
      await open(entries(1, 30), { rapid: false });

      await vote(4);

      expect(shown()).toEqual(range(1, 9));
      expect(labelRequests).toHaveLength(1);
      expect(cardEl(4).classList.contains('validate-agree')).toBe(true);
    });

    it('takes a different replacement from another one landing with it', async () => {
      await open(entries(1, 30));
      holdVotePosts = true;
      button(2).click();
      button(5).click();
      votePending.forEach((resolve) => resolve(ok));
      await flush();

      expect(shown()).toEqual([1, 10, 3, 4, 11, 6, 7, 8, 9]);
      expect(new Set(listed()).size).toBe(listed().length);
    });

    it('still lands its replacement when an overlapping vote empties an earlier cell', async () => {
      reducedMotion = false;
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      const settle = () => vi.advanceTimersByTimeAsync(400);
      container = await CardContainer.create(ui, {
        initialFilters: { regionIds: [], aiValidationOptions: [], labelIds: range(1, 13), rapidValidation: true },
        regionNames: {},
      }, cardFilter, tracker);
      labelPending.shift()({ ok: true, json: async () => ({ labelsOfType: entries(1, 13) }) });
      await settle();
      expect(shown()).toEqual(range(1, 12));

      // Card 6 takes the one label left; card 3 then empties its cell, which moves 6's replacement up the list.
      clock += 1000;
      button(6).click();
      await vi.advanceTimersByTimeAsync(10);
      button(3).click();
      await settle();
      expect(shown()).toEqual([1, 2, null, 4, 5, 13, 7, 8, 9, 10, 11, 12]);

      for (const id of [1, 2, 4, 5, 13, 7, 8, 9, 10, 11, 12]) {
        clock += 1000;
        button(id).click();
        await settle();
      }
      expect(note()).toBe('gallery:rapid-done');
    });

    it('is not taken back by a second click while the replacement\'s image loads', async () => {
      await open([...entries(1, 9), entry(10, {}, '/10.jpg'), ...entries(11, 30)]);

      await vote(4);
      expect(shown()[3]).toBe(4); // Still there, voted on, until 10 can be shown.
      await vote(4);

      expect(votes).toHaveLength(1);
      expect(cardEl(4).classList.contains('validate-agree')).toBe(true);
      picture(10).onload();
      await flush();
      expect(shown()[3]).toBe(10);
    });

    it('is not taken back by a second click while more labels are being fetched', async () => {
      await open(entries(1, 9)); // The page's own top-up is still out.
      await vote(4);
      await vote(4);

      expect(votes).toHaveLength(1);
      expect(shown()).toEqual(range(1, 9));
      await answerLabels(entries(10, 27));
      expect(shown()).toEqual([1, 2, 3, 10, 5, 6, 7, 8, 9]);
    });

    it('is ignored on a card that has only just arrived, so a double-click votes once', async () => {
      await open(entries(1, 30));
      await vote(4);
      button(10).click();
      await flush();
      expect(votes).toHaveLength(1);

      clock += 299;
      button(10).click();
      expect(votes).toHaveLength(1);
      clock += 1;
      button(10).click();
      expect(votes).toHaveLength(2);
    });

    it('skips a replacement that was already voted on, by its id', async () => {
      await open(entries(1, 30));
      container.findCardByLabelId(10).updateUserValidation('Agree'); // As the expanded view does for ?labelId=10.
      expect(listed()).not.toContain(10);
      expect(shown()).toEqual(range(1, 9));

      view.open = true; // Frozen, so 11 stays in the list, voted on.
      container.findCardByLabelId(11).updateUserValidation('Agree');
      expect(listed()).toContain(11);
      view.open = false;
      await vote(4);

      expect(shown()[3]).toBe(12);
      expect(listed()).not.toContain(11);
    });

    it('moves focus to the same button on the replacement', async () => {
      await open(entries(1, 30));
      button(4, 'agree').focus();

      await vote(4, 'agree');

      expect(document.activeElement).toBe(button(10, 'agree'));
    });

    it('empties the live region first, so the same words are announced again', async () => {
      const next = 'gallery:rapid-next {"labelType":"common:curb-ramp"}';
      await open(entries(1, 30));
      await vote(4);
      await announced(next);

      await vote(5);
      expect(status()).toBe('');
      await announced(next);
    });

    it('leaves the live region empty long enough to be noticed, and starts that wait over for newer words', async () => {
      await open(entries(1, 30));
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      clock += 1000;
      button(4).click();
      await vi.advanceTimersByTimeAsync(60);
      clock += 1000;
      button(5).click();
      await vi.advanceTimersByTimeAsync(60);
      expect(status()).toBe('');
      await vi.advanceTimersByTimeAsync(40);
      expect(status()).toBe('gallery:rapid-next {"labelType":"common:curb-ramp"}');
    });

    it('is not announced once its page has been left', async () => {
      await open(entries(1, 30));
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      clock += 1000;
      button(4).click();
      await vi.advanceTimersByTimeAsync(20);
      ui.nextPage.click();
      await vi.advanceTimersByTimeAsync(1000);
      expect(shown()).toEqual(range(11, 19));
      expect(status()).toBe('');
    });

    it('starts loading the next cards\' images before their turn', async () => {
      await open([...entries(1, 9), ...range(10, 14).map((id) => entry(id, {}, `/${id}.jpg`)), ...entries(15, 30)]);
      const loading = range(10, 14).map((id) =>
        container.findCardByLabelId(id).getElement().querySelector('.static-gallery-image').hasAttribute('src'));
      expect(loading).toEqual([true, true, true, true, false]);
    });

    it('leaves focus alone when it was elsewhere', async () => {
      await open(entries(1, 30));
      button(1).focus();

      await vote(4);

      expect(document.activeElement).toBe(button(1));
    });

    it('that fails leaves the card in place, ready for another try', async () => {
      await open(entries(1, 30));
      holdVotePosts = true;
      button(4).click();
      await answerVote(failed);
      expect(shown()).toEqual(range(1, 9));

      holdVotePosts = false;
      await vote(4);
      expect(shown()[3]).toBe(10);
    });

    it('keeps the old card up until the new picture is ready, then shows that one at once', async () => {
      reducedMotion = false;
      await open([...entries(1, 9), entry(10, {}, '/10.jpg'), ...entries(11, 30)]);
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      showPicture(4);

      clock += 1000;
      button(4).click();
      await vi.advanceTimersByTimeAsync(0);
      expect(container.getCardByIndex(3).getLabelId()).toBe(10);

      await vi.advanceTimersByTimeAsync(5000);
      expect(shown()[3]).toBe(4); // 10's image is still loading.
      expect(cardEl(4).className).not.toMatch(/gallery-card--(emptied|leaving|gone)/);
      expect(flyer()).toBeNull();
      picture(10).onload();
      await vi.advanceTimersByTimeAsync(0);
      expect(shown()[3]).toBe(10);
      expect(cardEl(10).className).not.toContain('entering'); // Whole from the start, so no white shows through.

      clock += 1000; // 11's image is ready, so it is there at once.
      button(5).click();
      await vi.advanceTimersByTimeAsync(0);
      expect(shown()[4]).toBe(11);
    });

    it('doesn\'t wait for a picture the browser is slow to decode', async () => {
      await open([...entries(1, 9), entry(10, {}, '/10.jpg'), ...entries(11, 30)]);
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      picture(10).decode = () => new Promise(() => {});
      picture(10).onload();

      clock += 1000;
      button(4).click();
      await vi.advanceTimersByTimeAsync(100);
      expect(shown()[3]).toBe(4);
      await vi.advanceTimersByTimeAsync(100);
      expect(shown()[3]).toBe(10);
    });

    it('only swaps the cards for a viewer who asked for less motion', async () => {
      await open(entries(1, 30));
      showPicture(4);
      await vote(4);
      expect(shown()[3]).toBe(10);
      expect(flyer()).toBeNull();
      expect(counts()).toEqual([1, 0, 0]);
    });
  });

  describe('the photo of a voted card', () => {
    const FLIGHT_MS = 430;
    let animated;

    beforeEach(() => {
      reducedMotion = false;
      animated = [];
      Element.prototype.animate = function animate() { animated.push(this); };
    });

    afterEach(() => {
      window.history.replaceState({}, '', '/');
    });

    /** Opens the grid on fake timers, with a picture on the cards named. */
    async function openWithPictures(ids, labels = entries(1, 30), opts = {}) {
      await openList(labels, opts);
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      ids.forEach(showPicture);
    }

    async function castNow(id, option = 'agree') {
      clock += 1000;
      button(id, option).click();
      await vi.advanceTimersByTimeAsync(0);
    }

    it('flies to the count of votes like it, which goes up as it lands', async () => {
      await openWithPictures([4]);

      await castNow(4);
      expect(shown()[3]).toBe(13); // In place already, under the photo setting off.
      expect(flyer().querySelector('img').getAttribute('src')).toBe('/4.jpg');
      expect([flyer().querySelector('img').id, flyer().getAttribute('aria-hidden')]).toEqual(['', 'true']);
      await vi.advanceTimersByTimeAsync(FLIGHT_MS - 1);
      expect(counts()).toEqual([0, 0, 0]);

      await vi.advanceTimersByTimeAsync(1);
      expect(counts()).toEqual([1, 0, 0]);
      expect(flyer()).toBeNull();
      expect(animated.at(-1)).toBe(ui.rapidVotes.querySelector('.rapid-votes__count--agree')); // It bounces.
    });

    it('is counted though the page is drawn again before it has left an empty place', async () => {
      await openWithPictures([2], entries(1, 3));
      picture(2).cloneNode = () => { // The copy, still being decoded as the filters change.
        const copy = document.createElement('img');
        copy.decode = () => new Promise(() => {});
        return copy;
      };
      await castNow(2);
      cardFilter.restart();
      await vi.advanceTimersByTimeAsync(FLIGHT_MS + 200);
      expect(flyer()).toBeNull();
      expect(counts()).toEqual([1, 0, 0]);
    });

    it('isn\'t counted when its vote is undone on the way', async () => {
      await openWithPictures([4]);
      await castNow(4);
      ui.rapidUndo.click();
      await vi.advanceTimersByTimeAsync(FLIGHT_MS + 100);

      expect(shown()[3]).toBe(4);
      expect(counts()).toEqual([0, 0, 0]);
      expect(flyer()).toBeNull();
      expect(animated).not.toContain(ui.rapidVotes.querySelector('.rapid-votes__count--agree')); // No bounce.
    });

    it('leaves an empty frame when no card replaces it, which then fades, and focus moves on at once', async () => {
      await openWithPictures([2], entries(1, 3));
      button(2).focus();

      await castNow(2);
      expect(cardEl(2).classList.contains('gallery-card--emptied')).toBe(true);
      expect(document.activeElement).toBe(button(3));
      await vi.advanceTimersByTimeAsync(FLIGHT_MS + 200);

      expect(shown()).toEqual([1, null, 3]);
      expect(counts()).toEqual([1, 0, 0]);
      ui.rapidUndo.click();
      await vi.advanceTimersByTimeAsync(0);
      expect(cardEl(2).className).not.toMatch(/gallery-card--(emptied|leaving|gone)/);
      expect(counts()).toEqual([0, 0, 0]);
    });

    it('counts a vote whose photo never sets off, its page having been drawn again first', async () => {
      await openWithPictures([4], [...entries(1, 12), entry(13, {}, '/13.jpg'), ...entries(14, 30)]);
      await castNow(4); // 13's image never loads.
      ui.nextPage.click();
      await vi.advanceTimersByTimeAsync(0);
      picture(13).onload();
      await vi.advanceTimersByTimeAsync(0);

      expect(counts()).toEqual([1, 0, 0]);
      expect(flyer()).toBeNull();
    });

    describe('with ?rapidAnimation=button', () => {
      beforeEach(() => {
        window.history.replaceState({}, '', '/gallery?rapidValidation=true&rapidAnimation=button');
        // jsdom draws nothing and decodes nothing.
        vi.spyOn(HTMLImageElement.prototype, 'naturalWidth', 'get').mockReturnValue(720);
        vi.spyOn(HTMLImageElement.prototype, 'naturalHeight', 'get').mockReturnValue(480);
        vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(new Proxy({}, { get: () => () => {} }));
      });

      it('pours into the button pressed, on the card now there, and is counted at once', async () => {
        await openWithPictures([4]);
        await castNow(4, 'unsure');
        reasonPopover().close();
        await vi.advanceTimersByTimeAsync(0);

        expect(shown()[3]).toBe(13);
        expect(flyer()).toBeNull();
        expect(cardEl(13).querySelectorAll('.image-holder > .rapid-exit')).toHaveLength(1);
        expect(animated).toEqual([button(13, 'unsure')]);
        expect(counts()).toEqual([0, 0, 1]);
        await vi.advanceTimersByTimeAsync(600);
        expect(cardEl(13).querySelector('.rapid-exit')).toBeNull();
        expect(button(13, 'unsure').style.visibility).toBe('');
      });

      it('takes nothing with it when that card is voted on before it is over', async () => {
        await openWithPictures([4, 13]);
        await castNow(4);
        await castNow(13);

        expect(shown()[3]).toBe(14);
        expect(cardEl(13).querySelector('.rapid-exit')).toBeNull();
        expect(counts()).toEqual([2, 0, 0]);
      });
    });
  });

  describe('the count of votes', () => {
    it('takes in every vote: on the page, left behind by a page turn, and answered after one', async () => {
      await open(entries(1, 30));
      await vote(1);
      await vote(2, 'disagree');
      reasonPopover().close();
      await flush();
      holdVotePosts = true;
      await vote(3);
      await turn('next');
      await answerVote();

      expect(counts()).toEqual([2, 1, 0]);
    });

    it('takes in a vote that was waiting for a replacement when the filters changed', async () => {
      await open(entries(1, 9)); // The page's own top-up is still out.
      await vote(4);
      expect(counts()).toEqual([0, 0, 0]); // Its card is still there.

      cardFilter.update(); // Rebuilds the list, which leaves it out.
      expect(counts()).toEqual([1, 0, 0]);
      await answerLabels([]); // For the filters before.
      await answerLabels(entries(10, 30));
      expect(shown()).not.toContain(4);
      expect(counts()).toEqual([1, 0, 0]);
    });

    it('takes in votes cast in the expanded view once it closes, and follows one changed or cleared there', async () => {
      await open(entries(1, 30));
      view.open = true;
      const [two, five] = [2, 5].map((id) => container.findCardByLabelId(id));
      two.updateUserValidation('Agree');
      five.updateUserValidation('Agree');
      expect(counts()).toEqual([0, 0, 0]);
      view.open = false;
      container.settleVotedCards();
      await flush();
      expect(counts()).toEqual([2, 0, 0]);

      view.open = true;
      two.updateUserValidation('Unsure');
      five.updateUserValidation(null);
      expect(counts()).toEqual([0, 0, 1]);
    });

    it.each([
      ['order', () => cardFilter.restart()],
      ['label type', () => { filterState.types = ['Obstacle']; cardFilter.update(); }],
    ])('takes in a vote answered after a change of %s dropped its card', async (_what, change) => {
      await open(entries(1, 30));
      holdVotePosts = true;
      await vote(4);
      change();
      await answerVote();
      expect(counts()).toEqual([1, 0, 0]);
    });

    it('takes in a vote changed back and forth on a card the filters have dropped, in its old place', async () => {
      await open(entries(1, 30));
      await vote(4);
      await vote(5);
      const four = container.findCardByLabelId(4);
      filterState.types = ['Obstacle'];
      cardFilter.update();
      view.open = true;
      four.updateUserValidation('Unsure');
      four.updateUserValidation('Agree');
      ui.rapidVotes.querySelector('.rapid-votes__count--agree').click();
      const ids = () => [...ui.rapidVotes.querySelectorAll('.rapid-votes__label')].map((el) => el.dataset.labelId);
      expect(ids()).toEqual(['5', '4']);

      four.updateUserValidation(null);
      expect(counts()).toEqual([1, 0, 0]);
      four.updateUserValidation('Agree');
      expect(ids()).toEqual(['4', '5']); // Voted on again, so the newest.
    });

    it('has one again when its Undo fails after the cards were reloaded', async () => {
      await open(entries(1, 30));
      await vote(4);
      holdVotePosts = true;
      ui.rapidUndo.click();
      cardFilter.restart();
      await answerVote(failed);
      expect(counts()).toEqual([1, 0, 0]);
    });

    it('takes in votes from the expanded view on cards beyond the page, or when it turns the page', async () => {
      await open(entries(1, 30));
      view.open = true;
      [2, 10, 12].forEach((id) => container.findCardByLabelId(id).updateUserValidation('Agree'));
      view.open = false;
      container.settleVotedCards(); // 10 would have replaced 2, and 12 is further on.
      await flush();
      expect(counts()).toEqual([3, 0, 0]);
      expect(shown()[1]).toBe(11);

      view.open = true;
      container.findCardByLabelId(5).updateUserValidation('Disagree');
      container.nextPage();
      expect(counts()).toEqual([3, 1, 0]);
    });

    it('takes in a vote answered while its page is still loading', async () => {
      const slow = range(1, 9).map((id) => entry(id, {}, `/${id}.jpg`));
      await open([...slow, ...entries(10, 30)]);
      container.findCardByLabelId(3).updateUserValidation('Agree');
      expect(counts()).toEqual([1, 0, 0]);
    });

    it('has one again for a vote whose Undo failed', async () => {
      await open(entries(1, 30));
      await vote(4);
      holdVotePosts = true;
      ui.rapidUndo.click();
      expect(counts()).toEqual([0, 0, 0]);
      await answerVote(failed);

      expect(counts()).toEqual([1, 0, 0]);
    });
  });

  describe('paging', () => {
    it.each(['random', 'newest'])('repeats and loses no label after votes, in %s order', async (sort) => {
      filterState.sort = sort;
      await open(entries(1, 30));
      for (const id of [2, 5, 9]) await vote(id);
      const pageOne = shown();
      expect(pageOne).toEqual([1, 10, 3, 4, 11, 6, 7, 8, 12]);

      await turn('next');
      const pageTwo = shown();
      expect(pageTwo).toEqual(range(13, 21));
      await turn('prev');
      expect(shown()).toEqual(pageOne);
      await turn('next');
      expect(shown()).toEqual(pageTwo);
      expect([...listed()].sort((a, b) => a - b)).toEqual(range(1, 30).filter((id) => ![2, 5, 9].includes(id)));
    });

    it.each([['the filtered Gallery', false], ['a review list', true]])(
      'takes out a card whose vote lands after its page was left, in %s', async (_name, list) => {
        await (list ? openList(entries(1, 30)) : open(entries(1, 30)));
        holdVotePosts = true;
        button(4).click();
        await turn('next');
        const pageTwo = cells();

        await answerVote();

        expect(listed()).not.toContain(4);
        cells().forEach((el, i) => expect(el).toBe(pageTwo[i]));
        if (list) expect(countText()).toBe('gallery:rapid-list-remaining {"left":29,"count":30}');
      });

    it('never puts a card on screen whose vote lands while its page is being drawn again', async () => {
      const failing = entry(5, {}, '/5.jpg'); // Fails the first time, so page one has an image to wait for again.
      await open([...entries(1, 4), failing, ...entries(6, 30)]);
      picture(5).onerror();
      await flush();
      holdVotePosts = true;
      clock += 1000;
      button(4).click();
      await turn('next');
      await turn('prev');
      expect(cells()).toEqual([]); // Waiting on 5's image.

      await answerVote();
      picture(5).onload();
      await flush();

      expect(shown()).toEqual([1, 2, 3, 10, 5, 6, 7, 8, 9]);
      expect(cardEl(4).isConnected).toBe(false);
    });

    it('calls off a swap still waiting for its image', async () => {
      await open([...entries(1, 9), entry(10, {}, '/10.jpg'), ...entries(11, 30)]);
      await vote(4);
      const img = picture(10);
      await turn('next');
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      img.onload();
      await vi.advanceTimersByTimeAsync(1000);

      expect(status()).toBe('');
      expect(shown()).toEqual(range(11, 19));
    });

    it('never stops on an empty page that settling the one before it used up', async () => {
      await openList(entries(1, 14));
      view.open = true;
      for (const id of [1, 2, 3]) container.findCardByLabelId(id).updateUserValidation('Agree');

      await turn('next');

      expect(shown()).toHaveLength(11);
      expect(pagerShown()).toBe(true);
      expect(container.getCurrentPage()).toBe(1);
      expect(ui.nextPage.disabled).toBe(true);
    });

    it('turns back exactly one page from a last page voted empty in the expanded view', async () => {
      await openList(entries(1, 26));
      await turn('next');
      await turn('next');
      expect(shown()).toEqual([25, 26]);
      view.open = true;
      for (const id of [25, 26]) container.findCardByLabelId(id).updateUserValidation('Agree');

      await turn('prev');

      expect(container.getCurrentPage()).toBe(2);
      expect(shown()).toEqual(range(13, 24));
    });

    it('draws the page again when a vote from an earlier one leaves nothing to fill its place', async () => {
      await openList(entries(1, 14));
      holdVotePosts = true;
      button(4).click();
      await turn('next');
      expect(shown()).toEqual([13, 14]);

      await answerVote();

      expect(shown()).toEqual([14]); // 13 moved up to page one.
    });

    it('turns back by itself when the last card of the last page is voted on', async () => {
      await openList(entries(1, 13));
      await turn('next');
      await vote(13);

      expect(container.getCurrentPage()).toBe(1);
      expect(shown()).toEqual(range(1, 12));
      expect(note()).toBe('');
    });
  });

  describe('running out', () => {
    it('empties the last cells without moving a card, then says so', async () => {
      await openList(entries(1, 4));
      const before = cells();
      expect(countText()).toBe('gallery:rapid-list-remaining {"left":4,"count":4}');

      button(2).focus();
      await vote(2);
      expect(shown()).toEqual([1, null, 3, 4]);
      expect(cells()).toEqual(before);
      expect(cells()[1].hasAttribute('inert')).toBe(true);
      expect(document.activeElement).toBe(button(3));
      expect(countText()).toBe('gallery:rapid-list-remaining {"left":3,"count":4}');
      expect(note()).toBe('');

      button(4).focus();
      await vote(4);
      expect(document.activeElement).toBe(button(3)); // Nothing after it, so the one before.

      await vote(1);
      await vote(3);
      expect(shown()).toEqual([null, null, null, null]);
      expect(note()).toBe('gallery:rapid-done');
      await announced('gallery:rapid-done');
      expect(document.activeElement).toBe(ui.rapidNote);
      expect(noMatchesShown()).toBe(false);
      expect(pagerShown()).toBe(false);
      expect(loggedNotes('RapidCardReplace').map((n) => n.nextLabelId)).toEqual(Array(4).fill('none'));
    });

    it('leaves out labels already voted on, and the viewer\'s own, from a list', async () => {
      await openList([
        entry(1), entry(2, { user_validation: 'Agree' }), entry(3, { from_current_user: true }), entry(4),
      ]);

      expect(shown()).toEqual([1, 4]);
      expect(countText()).toBe('gallery:rapid-list-remaining {"left":2,"count":4}');
    });

    it('says a list was already finished when nothing on it can be voted on', async () => {
      await openList([entry(1, { user_validation: 'Agree' })]);

      expect(note()).toBe('gallery:rapid-done');
    });

    it('says so for a filtered Gallery the server has nothing for, not "No matches"', async () => {
      await open([]);

      expect(note()).toBe('gallery:rapid-done');
      expect(noMatchesShown()).toBe(false);
    });

    it('says the labels couldn\'t be loaded when the opening query fails', async () => {
      await open(null);

      expect(note()).toBe('gallery:list-error');
      expect(labelRequests).toHaveLength(1);
      expect(noMatchesShown()).toBe(false);
    });

    it('claims nothing when no label type is selected, or the list could not be loaded or served', async () => {
      filterState.types = [];
      await open(entries(1, 30));
      cardFilter.update();
      await flush();
      expect(note()).toBe('');
      expect(noMatchesShown()).toBe(true);
      expect(labelRequests).toHaveLength(1); // No types means every type to the server, so nothing is asked.

      await open([], { labelIds: [1, 2], unavailable: [1, 2] });
      expect(note()).toBe('');

      await open(null, { labelIds: [1, 2] });
      expect(note()).toBe('');
      expect(document.getElementById('gallery-list-error').hidden).toBe(false);
    });
  });

  describe('fetching more', () => {
    it('asks for votable labels only, but never in a review list or without the flag', async () => {
      await open(entries(1, 12));
      expect(labelRequests.map((r) => r.votable_only)).toEqual([true, true]); // The opening query and a top-up.

      labelRequests = [];
      labelPending = [];
      await openList(entries(1, 3));
      await open(entries(1, 12), { rapid: false });
      expect(labelRequests.some((r) => 'votable_only' in r)).toBe(false);
    });

    it('tops up once when less than a page is waiting, and adds what comes to the end', async () => {
      await open(entries(1, 18));
      expect(labelRequests).toHaveLength(1); // A full page is waiting.

      await vote(1);
      await vote(2);
      expect(labelRequests).toHaveLength(2);
      expect(labelRequests[1].loaded_labels).toEqual(range(1, 18));

      await answerLabels(entries(19, 36));
      expect(listed()).toEqual([10, 11, ...range(3, 9), ...range(12, 36)]);
      expect(shown()).toEqual([10, 11, ...range(3, 9)]);
    });

    it('stops asking once the server has nothing more', async () => {
      await open(entries(1, 12));
      await answerLabels([]);
      for (const id of [1, 2, 3]) await vote(id);
      await vote(4);

      expect(labelRequests).toHaveLength(2);
      expect(shown()).toEqual([10, 11, 12, null, 5, 6, 7, 8, 9]);
    });

    it('keeps a voted card on the page until the fetch lands, and opens the way to the next page', async () => {
      await open(entries(1, 9));
      expect(ui.nextPage.disabled).toBe(true);
      await vote(4);
      expect(shown()).toEqual(range(1, 9));

      await answerLabels(entries(10, 27));

      expect(shown()).toEqual([1, 2, 3, 10, 5, 6, 7, 8, 9]);
      expect(ui.nextPage.disabled).toBe(false);
    });

    it('fills out a page that opened short', async () => {
      await open(entries(1, 5));
      await vote(2);
      await answerLabels(entries(6, 20));

      expect(shown()).toEqual([1, 10, 3, 4, 5, 6, 7, 8, 9]);
      expect(listed().slice(0, 9)).toEqual(shown());
    });

    it.each(['old answer first', 'new answer first'])(
      'ignores an answer to a query made under another order, %s', async (order) => {
        await open(entries(1, 12));
        filterState.sort = 'newest';
        cardFilter.restart();
        await flush();
        expect(labelPending).toHaveLength(2);

        const [old, fresh] = labelPending;
        const answers = [
          () => old({ ok: true, json: async () => ({ labelsOfType: entries(100, 117) }) }),
          () => fresh({ ok: true, json: async () => ({ labelsOfType: entries(201, 230) }) }),
        ];
        if (order === 'new answer first') answers.reverse();
        for (const answer of answers) {
          answer();
          await flush();
        }

        expect(listed()).toEqual(range(201, 230));
        expect(shown()).toEqual(range(201, 209));
        expect(container.findCardByLabelId(100)).toBeNull();
        expect(note()).toBe('');
      });

    it('shares the fetch already out when a page is turned, so no label comes twice', async () => {
      await open(entries(1, 12));
      await turn('next');
      expect(labelRequests).toHaveLength(2);
      expect(note()).toBe('');

      await answerLabels(entries(13, 30));

      expect(shown()).toEqual(range(10, 18));
      expect(new Set(listed()).size).toBe(30);
      expect(note()).toBe('');
    });

    it('takes in a fetch that lands before the page is turned', async () => {
      await open(entries(1, 12));
      await answerLabels(entries(13, 30));
      await turn('next');

      expect(shown()).toEqual(range(10, 18));
      expect(labelRequests).toHaveLength(2);
    });

    it('asks for nothing on behalf of a card asking why when the filters change', async () => {
      await open(entries(1, 9));
      await answerLabels(null);
      await vote(4, 'disagree');
      filterState.types = [];
      cardFilter.update();
      await flush();
      expect(labelRequests).toHaveLength(2);
    });

    it('still shares the fetch that is out when one from before a filter change is answered', async () => {
      await open(entries(1, 12));
      cardFilter.update();
      await flush();
      expect(labelRequests).toHaveLength(3);
      await answerLabels(entries(13, 15));
      await vote(4);
      expect(labelRequests).toHaveLength(3);
    });

    it('adds nothing to a page still loading its images, but draws it whole', async () => {
      await open([...entries(1, 9), entry(10, {}, '/10.jpg'), ...entries(11, 12)]);
      holdVotePosts = true;
      await vote(4);
      await answerLabels(null);
      await turn('next');
      await answerLabels(null);
      expect(cells()).toEqual([]); // Waiting on 10's image.
      await answerVote();
      await answerLabels(entries(13, 14));
      picture(10).onload();
      await flush();
      expect(shown()).toEqual(container.getCurrentPageCards().map((card) => card.getLabelId()));
      expect(shown().length).toBeGreaterThan(2);
    });

    it('drops cards on their way to a page that is drawn again', async () => {
      await open(entries(1, 5));
      await answerLabels([entry(6, {}, '/6.jpg')]);
      cardFilter.update();
      await flush();
      await answerLabels([]); // The one from before the change.
      await answerLabels([entry(7, {}, '/7.jpg')]);
      while (labelPending.length) await answerLabels([]);
      picture(6).onload();
      await flush();
      expect(cells()).toEqual([]);
      picture(7).onload();
      await flush();
      expect(shown()).toEqual(range(1, 7));
    });

    it('retries once for cards that are waiting, then says so and leaves them there', async () => {
      await open(entries(1, 2));
      await vote(1);
      await vote(2);
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      labelPending.shift()(failed);
      await vi.advanceTimersByTimeAsync(0);
      expect(note()).toBe('');
      expect(labelRequests).toHaveLength(2);

      await vi.advanceTimersByTimeAsync(2000);
      expect(labelRequests).toHaveLength(3);
      labelPending.shift()(failed);
      await vi.advanceTimersByTimeAsync(10000);

      expect(note()).toBe('gallery:list-error');
      expect(shown()).toEqual([1, 2]);
      expect(labelRequests).toHaveLength(3);
    });
  });

  describe('after a failed fetch and its retry', () => {
    async function failTwice() {
      await open(entries(1, 3));
      await vote(1);
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      labelPending.shift()(failed);
      await vi.advanceTimersByTimeAsync(2000);
      labelPending.shift()(failed);
      await vi.advanceTimersByTimeAsync(0);
      vi.useRealTimers();
      expect(note()).toBe('gallery:list-error');
      expect(labelRequests).toHaveLength(3);
    }

    it('keeps voted cards waiting, and asks again on the next vote', async () => {
      await failTwice();
      await vote(2);

      expect(shown()).toEqual([1, 2, 3]);
      expect(loggedNotes('RapidCardReplace')).toEqual([]);
      expect(labelRequests).toHaveLength(4);

      await answerLabels(entries(4, 30));
      expect(shown()).toEqual([10, 11, 3, 4, 5, 6, 7, 8, 9]);
      expect(note()).toBe('');
    });

    it('keeps them waiting when that fails too, and when the expanded view closes', async () => {
      await failTwice();
      await vote(2);
      await answerLabels(null);
      container.settleVotedCards();
      await answerLabels(null);

      expect(shown()).toEqual([1, 2, 3]);
      expect(note()).toBe('gallery:list-error');
      expect(loggedNotes('RapidCardReplace')).toEqual([]);
      expect(labelRequests).toHaveLength(5); // One for each time something asked, and no more by itself.
    });

    it('calls off the retry when the filters change', async () => {
      await open(entries(1, 2));
      await vote(1);
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      labelPending.shift()(failed);
      await vi.advanceTimersByTimeAsync(0);
      filterState.types = []; // Which the server would read as every type.
      cardFilter.update();
      await vi.advanceTimersByTimeAsync(5000);

      expect(labelRequests).toHaveLength(2);
    });
  });

  it('adds batches of late cards to a short page in the order they came', async () => {
    const pictured = (from, to) => range(from, to).map((id) => entry(id, {}, `/${id}.jpg`));
    await open(entries(1, 3));
    await answerLabels(pictured(4, 5));
    await answerLabels(pictured(6, 30));
    const images = (from, to) => range(from, to).map((id) => (
      container.findCardByLabelId(id).getElement().querySelector('.static-gallery-image')));

    images(6, 9).forEach((img) => img.onload());
    await flush();
    images(4, 5).forEach((img) => img.onload());
    await flush();

    expect(shown()).toEqual(range(1, 9));
  });

  describe('with the expanded view open', () => {
    it('lets the view know when more cards arrive behind it', async () => {
      await open(entries(1, 9));
      view.open = true;
      view.updatePagingArrows = vi.fn(() => expect(container.isLastPage()).toBe(false));
      await answerLabels(entries(10, 27));
      expect(view.updatePagingArrows).toHaveBeenCalled();
    });

    it('replaces a replacement still loading in the same cell, without drawing the page again', async () => {
      await open([...entries(1, 9), entry(10, {}, '/10.jpg'), entry(11, {}, '/11.jpg'), ...entries(12, 30)]);
      view.open = true;
      const before = cells();
      container.findCardByLabelId(9).updateUserValidation('Agree');
      expect(container.settleVotedCards()).toBe(8);
      container.findCardByLabelId(10).updateUserValidation('Agree'); // The next lap reaches it before its image does.
      expect(container.settleVotedCards()).toBe(8);
      await flush();
      expect(cells()).toEqual(before);

      container.findCardByLabelId(10).getElement().querySelector('.static-gallery-image').onload();
      await flush();
      expect(cells()).toEqual(before); // Not 10, which has been voted on.
      container.findCardByLabelId(11).getElement().querySelector('.static-gallery-image').onload();
      await flush();
      expect(shown()).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 11]);
    });

    it('dims the cards again when the page does have to be redrawn behind it', async () => {
      await open(entries(1, 30));
      view.dimArrivals = vi.fn(() => expect(shown()).toHaveLength(9));
      container.render();
      await flush();
      expect(view.dimArrivals).toHaveBeenCalled();
    });

    it('holds the grid still, then replaces every card voted on', async () => {
      await open(entries(1, 30));
      view.open = true;
      for (const id of [7, 3]) container.findCardByLabelId(id).updateUserValidation('Agree');
      await flush();
      expect(shown()).toEqual(range(1, 9));
      expect(listed()).toEqual(range(1, 30));

      view.open = false;
      expect(container.settleVotedCards()).toBe(2);
      await flush();
      expect(shown()).toEqual([1, 2, 10, 4, 5, 6, 11, 8, 9]);
      expect(container.settleVotedCards()).toBe(-1);
      expect(undoOffered()).toBe(false); // Those votes are changed in the view, not undone here.
    });

    describe('and a vote taken back there, answered after it has closed,', () => {
      /** Votes on a card in the view, closes it, and only then lands the clear. */
      async function clearLate(id) {
        const card = container.findCardByLabelId(id);
        view.open = true;
        card.updateUserValidation('Agree');
        view.open = false;
        container.settleVotedCards();
        await flush();
        card.updateUserValidation(null);
        await flush();
      }

      it('puts the card next in line, on a page turn too', async () => {
        await open(entries(1, 30));
        await clearLate(4);
        expect(shown()).toEqual([1, 2, 3, 10, 5, 6, 7, 8, 9]);
        await turn('next');
        expect(shown()).toEqual([4, ...range(11, 18)]);
        await turn('prev');
        await vote(5);
        expect(shown()).toEqual([1, 2, 3, 10, 4, 6, 7, 8, 9]);
        expect(cardEl(4).className).not.toContain('leaving');
      });

      it('shows it whole after its page, where it had left an empty place, has been turned', async () => {
        await openList(entries(1, 24));
        await turn('next');
        const card = container.findCardByLabelId(13);
        await vote(13);
        await turn('prev');
        card.updateUserValidation(null);
        await flush();
        await turn('next');
        expect(shown()[0]).toBe(13);
        expect(cardEl(13).className).not.toContain('gone');
        expect(cardEl(13).hasAttribute('inert')).toBe(false);
      });

      it.each([
        ['while the filters\' fetch is out', false],
        ['while it doesn\'t pass the filters', true],
      ])('shows it whole when it is drawn again, if answered %s', async (_when, hiddenByFilters) => {
        await open(entries(1, 3));
        await answerLabels([]);
        const card = container.findCardByLabelId(2);
        await vote(2);
        expect(shown()).toEqual([1, null, 3]);
        if (hiddenByFilters) filterState.types = ['Obstacle'];
        cardFilter.update();
        await flush();
        if (hiddenByFilters) while (labelPending.length) await answerLabels([]);
        card.updateUserValidation(null);
        if (hiddenByFilters) {
          filterState.types = ['CurbRamp'];
          cardFilter.update();
          await flush();
        }
        while (labelPending.length) await answerLabels([]);
        expect(shown()).toEqual([1, 2, 3]);
        expect(cardEl(2).hasAttribute('inert')).toBe(false);
      });

      it('takes the place of the card voted on after it, whose Undo goes', async () => {
        await open([...entries(1, 9), entry(10, {}, '/10.jpg'), entry(11, {}, '/11.jpg'), ...entries(12, 30)]);
        const card = container.findCardByLabelId(4);
        await vote(4);
        container.findCardByLabelId(10).updateUserValidation('Agree');
        await flush();
        card.updateUserValidation(null);
        await flush();
        expect(shown()).toEqual(range(1, 9));
        expect(undoOffered()).toBe(false);
      });

      it('has the view, open on a later card, count from that card\'s new place', async () => {
        await openList(entries(1, 4));
        const card = container.findCardByLabelId(2);
        await vote(2);
        view.open = true;
        view.followCard = vi.fn();
        card.updateUserValidation(null);
        expect(listed()).toEqual(range(1, 4));
        expect(view.followCard).toHaveBeenCalled();
      });

      it('has the view recount when it comes back after the open card', async () => {
        await openList(entries(1, 13));
        const card = container.findCardByLabelId(1);
        await vote(1);
        expect(ui.nextPage.disabled).toBe(true);
        view.open = true;
        let size;
        view.followCard = () => { size = container.getListSize(); };
        card.updateUserValidation(null);
        expect(size).toBe(13);
        expect(ui.nextPage.disabled).toBe(false);
      });

      it('leaves the other cards voted on in the view until it closes', async () => {
        await open(entries(1, 30));
        view.open = true;
        for (const id of [4, 5]) container.findCardByLabelId(id).updateUserValidation('Agree');
        container.findCardByLabelId(4).updateUserValidation(null);
        await flush();
        expect(shown()).toEqual(range(1, 9));
      });

      it('is the same for one cast on the card behind the view', async () => {
        await open(entries(1, 30));
        view.open = true;
        container.findCardByLabelId(4).updateUserValidation('Agree');
        holdVotePosts = true;
        await vote(4);
        view.open = false;
        container.settleVotedCards();
        await answerVote();
        expect(listed()).toContain(4);
      });

      it('puts it back where it was when nothing replaced it, or the replacement is still loading', async () => {
        await openList(entries(1, 3));
        await clearLate(2);
        expect(shown()).toEqual([1, 2, 3]);
        expect(listed()).toEqual([1, 2, 3]);
        expect(cardEl(2).hasAttribute('inert')).toBe(false);
        await vote(2);
        expect(shown()).toEqual([1, null, 3]);
      });

      it('calls off a replacement that is still loading', async () => {
        await open([...entries(1, 9), entry(10, {}, '/10.jpg'), ...entries(11, 30)]);
        await clearLate(4);
        picture(10).onload();
        await flush();
        expect(shown()).toEqual(range(1, 9));
        expect(listed()).toEqual(range(1, 30));
      });

      it('fills the place left empty on a page, and gives it back to the card Undo returns', async () => {
        await openList(entries(1, 13));
        await turn('next');
        const card = container.findCardByLabelId(13);
        view.open = true;
        card.updateUserValidation('Agree');
        view.open = false;
        container.settleVotedCards();
        await flush();
        await vote(1);
        expect(shown()).toEqual([null, ...range(2, 12)]);
        card.updateUserValidation(null);
        await flush();
        expect(shown()).toEqual([13, ...range(2, 12)]);
        expect(listed()).toEqual(shown());

        await vote(5);
        ui.rapidUndo.click();
        await flush();
        expect(shown()).toEqual([13, ...range(2, 12)]);
      });

      it('keeps the place it filled when the filters are applied again', async () => {
        await open(entries(1, 10));
        await answerLabels([]);
        await turn('next');
        const card = container.findCardByLabelId(10);
        await vote(10);
        await vote(1);
        card.updateUserValidation(null);
        await flush();
        expect(shown()).toEqual([10, ...range(2, 9)]);
        cardFilter.update();
        await flush();
        while (labelPending.length) await answerLabels([]);
        expect(shown()).toEqual([10, ...range(2, 9)]);
      });

      it('never puts more cards on a page than it holds', async () => {
        await openList(entries(1, 13));
        await turn('next');
        const card = container.findCardByLabelId(13);
        await vote(13);
        await turn('prev');
        await vote(1);
        card.updateUserValidation(null);
        await flush();
        ui.rapidUndo.click();
        await flush();
        expect(shown()).toEqual(range(1, 12));
        await vote(2);
        expect(shown()).toEqual([1, 13, ...range(3, 12)]);
      });

      it('leaves it out when it no longer passes the filters', async () => {
        await open(entries(1, 30));
        const card = container.findCardByLabelId(4);
        await vote(4);
        filterState.types = ['Obstacle'];
        cardFilter.update();
        await answerLabels([entry(40, { label_type: 'Obstacle' })]);
        await answerLabels([]);
        card.updateUserValidation(null);
        expect(listed()).toEqual([40]);
      });
    });

    it.each([true, false])('asks nothing over it about a vote that lands once it is open (rapid: %s)', async (rapid) => {
      await open(entries(1, 30), { rapid });
      holdVotePosts = true;
      await vote(4, 'disagree');
      view.open = true;
      await answerVote();

      expect(reasonPopover().isOpen()).toBe(false);
      expect(container.findCardByLabelId(4).getProperty('user_validation')).toBe('Disagree');
      view.open = false;
      container.settleVotedCards();
      await flush();
      expect(shown()[3]).toBe(rapid ? 10 : 4);
    });

    it.each([true, false])('asks about a vote cast beside it only in the usual Gallery (rapid: %s)', async (rapid) => {
      await open(entries(1, 30), { rapid });
      view.open = true;
      await vote(4, 'disagree');
      expect(reasonPopover().isOpen()).toBe(!rapid);
    });

    it('lets a card waiting for its replacement be voted on again once its vote is taken back there', async () => {
      await open(entries(1, 9));
      await vote(4);
      view.open = true;
      container.findCardByLabelId(4).updateUserValidation(null);
      view.open = false;
      container.settleVotedCards();
      await answerLabels(entries(10, 27));
      expect(shown()).toEqual(range(1, 9));

      await vote(4);
      expect(shown()[3]).toBe(10);
    });
  });

  describe('asking why', () => {
    const asking = () => reasonPopover().isOpen();
    const chip = (id) => document.querySelector(`.reason-popover [data-reason-id="${id}"]`);
    const other = () => document.querySelector('.reason-popover .reason-chips__chip--other');
    const field = () => document.querySelector('.reason-popover .reason-chips__other-input');
    const save = () => document.querySelector('.reason-popover .reason-chips__other-save');

    /** A mouse press: the pop-up closes on the pointerdown, before the click lands. */
    async function press(el) {
      clock += 1000;
      el.dispatchEvent(new MouseEvent('pointerdown', { bubbles: true }));
      el.closest('button')?.focus();
      if (!el.disabled) el.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, detail: 1 }));
      await flush();
    }
    async function key(init) {
      const target = document.activeElement;
      target.dispatchEvent(new KeyboardEvent('keydown', { bubbles: true, cancelable: true, ...init }));
      target.dispatchEvent(new KeyboardEvent('keyup', { bubbles: true, ...init }));
      await flush();
    }
    async function type(words) {
      await press(other());
      field().value = words;
      field().dispatchEvent(new Event('input', { bubbles: true }));
    }
    /** Some browsers take focus from a button the moment it is disabled, which jsdom never does. */
    function losesFocusWhenDisabled(el) {
      Object.defineProperty(el, 'disabled', {
        get() { return this.hasAttribute('disabled'); },
        set(disabled) {
          if (disabled) this.blur();
          this.toggleAttribute('disabled', disabled);
        },
      });
    }
    async function answerComment(response = ok) {
      commentPending.shift()(response);
      await flush();
    }
    const left = () => countText().match(/"left":(\d+)/)?.[1];

    it.each(['disagree', 'unsure'])('holds the card in its vote color after a %s, not counted as left', async (option) => {
      await openList(entries(1, 30));
      await press(button(4, option));

      expect(asking()).toBe(true);
      expect(reasonPopover().anchor).toBe(button(4, option));
      expect(shown()).toEqual(range(1, 12));
      expect(cardEl(4).className).toContain(`validate-${option}`);
      expect(left()).toBe('29');
    });

    it('sends the card away as soon as a picked reason is saved', async () => {
      await open(entries(1, 30));
      await press(button(4, 'disagree'));
      holdComments = true;
      await press(chip('driveway'));
      expect(comments).toMatchObject([{ label_id: 4, reason: 'driveway' }]);
      expect(shown()[3]).toBe(4);

      await answerComment();

      expect(asking()).toBe(false);
      expect(shown()[3]).toBe(10);
      expect(document.activeElement).toBe(button(10, 'disagree'));
      expect(loggedNotes('Click_DisagreeReason_Option=driveway')).toEqual([{ labelId: 4 }]);
    });

    it('takes a number key', async () => {
      await open(entries(1, 30));
      await press(button(4, 'disagree'));
      await key({ key: '2', code: 'Digit2' });

      expect(comments).toMatchObject([{ label_id: 4, reason: 'driveway' }]);
      expect(shown()[3]).toBe(10);
      expect(document.activeElement).toBe(button(10, 'disagree'));
    });

    it('saves typed words, and gives back the focus that saving took', async () => {
      await open(entries(1, 30));
      await press(button(4, 'unsure'));
      await type('too dark');
      losesFocusWhenDisabled(save());
      await press(save());

      expect(comments).toMatchObject([{ label_id: 4, comment: 'too dark', reason: null }]);
      expect(shown()[3]).toBe(10);
      expect(document.activeElement).toBe(button(10, 'unsure'));
    });

    it.each([
      ['its close control', () => press(document.querySelector('.reason-popover__close')), 'Click'],
      ['Escape', () => key({ key: 'Escape' }), 'KeyboardShortcut'],
      ['a click elsewhere', () => press(document.body), 'Click'],
      ['a Tab out', () => {
        document.querySelector('.reason-popover__close').focus();
        return key({ key: 'Tab' });
      }, 'KeyboardShortcut'],
    ])('sends the card away without a reason on %s', async (_name, act, prefix) => {
      await open(entries(1, 30));
      await press(button(4, 'disagree'));
      await act();

      expect(asking()).toBe(false);
      expect(shown()[3]).toBe(10);
      expect(comments).toEqual([]);
      expect(loggedNotes(`${prefix}_ReasonMenu_Dismiss`)).toEqual([{ labelId: 4 }]);
    });

    it.each([
      ['a mouse', (el) => press(el), 'Click'],
      ['a key', async (el) => {
        clock += 1000;
        el.focus();
        el.click();
        await flush();
      }, 'KeyboardShortcut'],
    ])('counts a vote on another card by %s as moving on, and takes it the first time', async (_name, act, prefix) => {
      await open(entries(1, 30));
      await press(button(4, 'disagree'));
      await act(button(6, 'agree'));

      expect(votes.map((v) => [v.label_id, v.validation_result])).toEqual([[4, 'Disagree'], [6, 'Agree']]);
      expect(asking()).toBe(false);
      expect(shown()).toEqual([1, 2, 3, 10, 5, 11, 7, 8, 9]);
      expect(loggedNotes(`${prefix}_ReasonMenu_Dismiss`)).toEqual([{ labelId: 4 }]);
      await undoNow();
      expect(votes.at(-1)).toMatchObject({ label_id: 6, undone: true });
    });

    it('asks about the next card once it is voted on', async () => {
      await open(entries(1, 30));
      await press(button(4, 'disagree'));
      await press(button(6, 'unsure'));

      expect(shown()).toEqual([1, 2, 3, 10, 5, 6, 7, 8, 9]);
      expect(reasonPopover().isOpenFor(cardEl(6))).toBe(true);
      expect(loggedNotes('Click_ReasonMenu_Dismiss')).toEqual([{ labelId: 4 }]);
    });

    it('doesn\'t ask about a vote that lands after another card was voted on', async () => {
      await open(entries(1, 30));
      holdVotePosts = true;
      await press(button(4, 'disagree'));
      await press(button(6, 'disagree'));
      await answerVote();
      expect(asking()).toBe(false);
      expect(shown()[3]).toBe(10);

      await answerVote();
      expect(reasonPopover().isOpenFor(cardEl(6))).toBe(true);
    });

    it('never throws typed words away for a vote elsewhere, which then isn\'t asked about', async () => {
      await open(entries(1, 30));
      await press(button(4, 'disagree'));
      await type('a tree');
      await press(button(6, 'disagree'));

      expect(reasonPopover().isOpenFor(cardEl(4))).toBe(true);
      expect(field().value).toBe('a tree');
      expect(shown()).toEqual([1, 2, 3, 4, 5, 10, 7, 8, 9]);
      await press(save());
      expect(comments).toMatchObject([{ label_id: 4, comment: 'a tree' }]);
      expect(shown()).toEqual([1, 2, 3, 11, 5, 10, 7, 8, 9]);
      await undoNow(); // Card 6 was voted on last, though 4 left last.
      expect(votes.at(-1)).toMatchObject({ label_id: 6, undone: true });
    });

    it('stays, with the card, when the reason can\'t be saved', async () => {
      await open(entries(1, 30));
      await press(button(4, 'disagree'));
      holdComments = true;
      await press(chip('driveway'));
      await answerComment(failed);

      expect(asking()).toBe(true);
      expect(shown()[3]).toBe(4);
      holdComments = false;
      await press(chip('driveway'));
      expect(shown()[3]).toBe(10);
    });

    it('keeps the card until a pick being saved is answered, even when dismissed', async () => {
      await open(entries(1, 30));
      await press(button(4, 'disagree'));
      holdComments = true;
      await press(chip('driveway'));
      await key({ key: 'Escape' });
      expect(shown()[3]).toBe(4); // Taking the vote back now could leave the comment behind.

      await answerComment(failed);
      expect(shown()[3]).toBe(10);
    });

    it('asks again for a changed vote, and sends the card away for an Agree', async () => {
      await open(entries(1, 30));
      await press(button(4, 'disagree'));
      await press(button(4, 'unsure'));
      expect(reasonPopover().anchor).toBe(button(4, 'unsure'));
      expect(shown()[3]).toBe(4);

      await press(button(4, 'agree'));
      expect(asking()).toBe(false);
      expect(shown()[3]).toBe(10);
      expect(votes.map((v) => v.validation_result)).toEqual(['Disagree', 'Unsure', 'Agree']);
      expect(loggedNotes('Click_ReasonMenu_Dismiss')).toEqual([]);
    });

    it('asks again about the standing vote when it can\'t be changed', async () => {
      await open(entries(1, 30));
      await press(button(4, 'disagree'));
      holdVotePosts = true;
      await press(button(4, 'agree'));
      expect(shown()[3]).toBe(4);
      await answerVote(failed);

      expect(reasonPopover().anchor).toBe(button(4, 'disagree'));
      await press(document.body);
      expect(shown()[3]).toBe(10);
    });

    it('lets the card go when its vote can\'t be changed after another card was voted on', async () => {
      await open(entries(1, 30));
      await press(button(4, 'disagree'));
      holdVotePosts = true;
      await press(button(4, 'unsure'));
      await press(button(6, 'agree'));
      expect(shown()[3]).toBe(4);
      await answerVote(failed);

      expect(asking()).toBe(false);
      expect(shown()[3]).toBe(10);
    });

    it.each([
      ['answered', () => press(save()), [...range(1, 3), ...range(5, 12), 14]],
      ['undone', () => undoNow(), [14]],
    ])('is not cut short by a late vote from the page before, which leaves once it is %s', async (_name, act, page) => {
      await openList(entries(1, 14));
      holdVotePosts = true;
      await vote(4);
      await turn('next');
      holdVotePosts = false;
      await press(button(13, 'disagree'));
      await type('a tree');
      await answerVote();

      expect(field().value).toBe('a tree');
      expect(shown()).toEqual([13, 14]);
      expect(undoOffered()).toBe(true);
      await act();
      expect(listed()).not.toContain(4);
      expect(shown()).toEqual(page);
    });

    it('brings typed words back when their vote can\'t be changed, though another card was voted on since', async () => {
      await open(entries(1, 30));
      await press(button(4, 'disagree'));
      await type('a tree');
      holdVotePosts = true;
      await press(button(4, 'agree'));
      holdVotePosts = false;
      await press(button(5, 'disagree'));
      await answerVote(failed);

      expect(field().value).toBe('a tree');
      expect(reasonPopover().anchor).toBe(button(4, 'disagree'));
      expect(shown()).toEqual([1, 2, 3, 4, 10, 6, 7, 8, 9]);
      await press(save());
      expect(shown()).toEqual([1, 2, 3, 11, 10, 6, 7, 8, 9]);
    });

    it('keeps the card and its typed words when a Disagree becomes an Unsure', async () => {
      await open(entries(1, 30));
      await press(button(4, 'disagree'));
      await type('a tree');
      holdVotePosts = true;
      await press(button(4, 'unsure'));
      holdVotePosts = false;
      await vote(5);
      expect(shown()).toEqual([1, 2, 3, 4, 10, 6, 7, 8, 9]);
      await answerVote();

      expect(shown()).toEqual([1, 2, 3, 4, 10, 6, 7, 8, 9]);
      expect(reasonPopover().anchor).toBe(button(4, 'unsure'));
      expect(field().value).toBe('a tree');
      await press(save());
      expect(comments).toMatchObject([{ label_id: 4, comment: 'a tree' }]);
      expect(shown()).toEqual([1, 2, 3, 11, 10, 6, 7, 8, 9]);
    });

    it('drops typed words with the vote on Undo, or on a change to Agree', async () => {
      await open(entries(1, 30));
      await press(button(4, 'disagree'));
      await type('a tree');
      await undoNow();
      expect(asking()).toBe(false);
      await press(button(4, 'unsure'));
      expect(field()).toBeNull();
      await type('a tree');
      await press(button(4, 'agree'));
      expect(asking()).toBe(false);
      expect(shown()[3]).toBe(10);
      expect(comments).toEqual([]);
    });

    it('brings typed words back when Undo is refused', async () => {
      await open(entries(1, 9));
      await press(button(4, 'disagree'));
      await type('a tree');
      holdVotePosts = true;
      await undoNow();
      await answerVote(failed);
      expect(field().value).toBe('a tree');
      expect(document.activeElement).toBe(field());
      expect(undoOffered()).toBe(true);
    });

    it('switches Next off when a late vote takes the last page with it', async () => {
      await openList(entries(1, 25));
      holdVotePosts = true;
      await vote(4);
      await turn('next');
      await turn('next');
      await vote(25);
      await turn('prev');
      holdVotePosts = false;
      await press(button(13, 'disagree'));
      holdComments = true;
      await press(chip('driveway'));
      view.open = true;
      await answerVote();
      await answerVote();
      view.open = false;
      container.settleVotedCards();
      expect(listed()).toHaveLength(24);
      expect(ui.nextPage.disabled).toBe(true);
    });

    it('leaves the page when taking its vote back lets a late one pull the card off it', async () => {
      await openList(entries(1, 13));
      holdVotePosts = true;
      await vote(4);
      await turn('next');
      holdVotePosts = false;
      await press(button(13, 'disagree'));
      await answerVote();
      await undoNow();
      expect(shown()).toEqual([1, 2, 3, ...range(5, 13)]);
    });

    it('doesn\'t open the card that comes next when its reason is double-clicked', async () => {
      await open(entries(1, 30));
      await press(button(4, 'disagree'));
      await press(chip('driveway'));
      expect(shown()[3]).toBe(10);
      picture(10).click();
      expect(view.updateCardIndex).not.toHaveBeenCalled();

      clock += 300;
      picture(10).click();
      expect(view.updateCardIndex).toHaveBeenCalledWith(3);
    });

    it('puts focus back in the text field when the words can\'t be saved', async () => {
      await open(entries(1, 30));
      await press(button(4, 'unsure'));
      await type('too dark');
      losesFocusWhenDisabled(save());
      holdComments = true;
      await press(save());
      await answerComment(failed);
      expect(document.activeElement).toBe(field());
    });

    it('moves focus to the next card from a click that took none, unless it has gone elsewhere since', async () => {
      await open(entries(1, 30));
      holdComments = true;
      for (const [id, next, elsewhere] of [[4, 10, false], [5, 11, true]]) {
        await press(button(id, 'unsure'));
        await type('too dark');
        document.activeElement.blur(); // As Safari does for a click on any button.
        save().click();
        if (elsewhere) ui.nextPage.focus();
        await answerComment();
        expect(document.activeElement).toBe(elsewhere ? ui.nextPage : button(next, 'unsure'));
      }
    });

    it('takes no focus for a reason saved while another card\'s is being saved', async () => {
      await open(entries(1, 30));
      holdComments = true;
      await press(button(4, 'disagree'));
      await press(chip('driveway'));
      await press(button(5, 'unsure'));
      await type('too dark');
      losesFocusWhenDisabled(save());
      await press(save());
      await answerComment();
      expect(shown()[3]).toBe(10);
      expect(document.activeElement).toBe(document.body);
      await answerComment(failed);
      expect(document.activeElement).toBe(field());
    });

    it('takes no focus behind the expanded view when its reason is saved', async () => {
      await open(entries(1, 30));
      holdComments = true;
      await press(button(4, 'disagree'));
      await press(chip('driveway'));
      reasonPopover().close();
      document.activeElement.blur();
      view.open = true;
      await answerComment();
      expect(document.activeElement).toBe(document.body);
    });

    it('leaves the grid still when its reason is saved with the expanded view open', async () => {
      await open(entries(1, 30));
      await press(button(4, 'disagree'));
      holdComments = true;
      await press(chip('driveway'));
      reasonPopover().close();
      view.open = true;
      await answerComment();
      expect(shown()).toEqual(range(1, 9));

      view.open = false;
      container.settleVotedCards();
      await flush();
      expect(shown()[3]).toBe(10);
    });

    it('withdraws Undo while the card it lets go waits for a replacement', async () => {
      await open(entries(1, 9));
      await press(button(4, 'disagree'));
      await press(document.body);
      expect(undoOffered()).toBe(false);
    });

    it('turns back from a last page it leaves empty', async () => {
      await openList(entries(1, 13));
      await turn('next');
      await press(button(13, 'disagree'));
      await press(document.body);
      expect(shown()).toEqual(range(1, 12));
    });

    it.each(['update', 'restart'])('replaces nothing on a page about to be redrawn by a filter %s', async (change) => {
      await open(entries(1, 30));
      await press(button(4, 'disagree'));
      cardFilter[change]();
      await flush();
      expect(asking()).toBe(false);
      expect(loggedNotes('RapidCardReplace')).toEqual([]);
    });

    it('goes when the vote is cleared on the card, which stays to be voted on', async () => {
      await openList(entries(1, 30));
      await press(button(4, 'disagree'));
      await press(button(4, 'disagree'));

      expect(votes.at(-1)).toMatchObject({ label_id: 4, undone: true });
      expect(asking()).toBe(false);
      expect(shown()).toEqual(range(1, 12));
      expect(left()).toBe('30');
      expect(undoOffered()).toBe(false);
      await press(button(4, 'agree'));
      expect(shown()[3]).toBe(13);
    });

    it('isn\'t undone by the second click of a double-click', async () => {
      await open(entries(1, 30));
      await press(button(4, 'disagree'));
      clock += 299;
      button(4, 'disagree').click();
      await flush();
      expect(votes).toHaveLength(1);
      expect(asking()).toBe(true);
    });

    it('never happens for a type with no reasons for that vote', async () => {
      await open([entry(1, { label_type: 'Other' }), ...entries(2, 30)]);
      filterState.types = ['CurbRamp', 'Other'];
      cardFilter.update();
      await flush();
      await press(button(1, 'disagree'));
      expect(asking()).toBe(false);
      expect(shown()[0]).toBe(10);
    });

    it.each([
      ['a page turn', () => turn('next'), range(11, 19)],
      ['a filter change', async () => {
        cardFilter.update();
        await flush();
      }, [1, 2, 3, 10, 5, 6, 7, 8, 9]],
      ['the expanded view opening', async () => {
        cardEl(6).querySelector('.static-gallery-image').click();
        await flush();
      }, [1, 2, 3, 10, 5, 6, 7, 8, 9]],
    ])('ends with %s, the vote standing, typed words or not', async (name, act, expected) => {
      await open(entries(1, 30));
      await press(button(4, 'disagree'));
      await type('half a thought');
      await act();

      expect(asking()).toBe(false);
      expect(listed()).not.toContain(4);
      expect(container.findCardByLabelId(4).getProperty('user_validation')).toBe('Disagree');
      expect(shown()).toEqual(expected);
      if (name.startsWith('the expanded')) expect(view.updateCardIndex).toHaveBeenCalledWith(5);
    });

    it('doesn\'t open the expanded view on the card it was about, which is leaving', async () => {
      await open(entries(1, 30));
      await press(button(4, 'disagree'));
      await press(cardEl(4).querySelector('.static-gallery-image'));
      expect(view.updateCardIndex).not.toHaveBeenCalled();
    });

    it('leaves no card behind when its page is left while the reason is being saved', async () => {
      await openList(entries(1, 30));
      await press(button(4, 'disagree'));
      holdComments = true;
      await press(chip('driveway'));
      await turn('next');
      await answerComment();
      await turn('prev');

      expect([...listed()].sort((a, b) => a - b)).toEqual(range(1, 30).filter((id) => id !== 4));
      expect(shown()).not.toContain(4);
      expect(left()).toBe('29');
    });

    it('is not counted as left when the expanded view closes with its reason still being saved', async () => {
      await openList(entries(1, 30));
      await press(button(4, 'disagree'));
      holdComments = true;
      await press(chip('driveway'));
      container.settleVotedCards();
      expect(left()).toBe('29');

      await answerComment();
      expect(shown()[3]).toBe(13);
    });

    it('is not "all caught up" until the last card has been let go', async () => {
      await openList(entries(1, 1));
      await press(button(1, 'disagree'));
      expect(note()).toBe('');
      await press(document.body);
      expect(note()).toBe('gallery:rapid-done');
      expect(shown()).toEqual([null]);
    });

    it('is not "all caught up" while typed words hold a card after the last vote', async () => {
      await openList(entries(1, 2));
      await press(button(1, 'disagree'));
      await type('a tree');
      await press(button(2, 'agree'));
      expect(shown()).toEqual([1, null]);
      expect(note()).toBe('');
    });

    it('loses no card whose vote is being cleared on a page since left', async () => {
      await openList(entries(1, 30));
      await turn('next');
      await press(button(13, 'disagree'));
      holdVotePosts = true;
      await press(button(13, 'disagree'));
      holdVotePosts = false;
      await turn('prev');
      await vote(1);
      await answerVote();
      expect(listed()).toContain(13);
      expect(left()).toBe('29');
    });

    it('is not taken for a card waiting on a failed fetch', async () => {
      await open(entries(1, 9));
      await press(button(4, 'disagree'));
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      labelPending.shift()(failed);
      await vi.advanceTimersByTimeAsync(5000);
      expect(labelRequests).toHaveLength(2);
      expect(note()).toBe('');
    });

    describe('and Undo', () => {
      it('takes back the held vote, by pointer or by keyboard, and keeps the card', async () => {
        await open(entries(1, 30));
        for (const act of [() => press(ui.rapidUndo), undoNow]) {
          await press(button(4, 'disagree'));
          expect(undoOffered()).toBe(true);
          await act();

          expect(votes.at(-1)).toMatchObject({ label_id: 4, validation_result: 'Disagree', undone: true });
          expect(asking()).toBe(false);
          expect(shown()).toEqual(range(1, 9));
          expect(listed()).toEqual(range(1, 30));
          expect(document.activeElement).toBe(button(4, 'disagree'));
          expect(undoOffered()).toBe(false);
          await announced('gallery:rapid-undone');
        }
        expect(loggedNotes('RapidUndoClick')).toEqual([{ labelId: 4 }, { labelId: 4 }]);
      });

      it.each([
        ['a card is waiting', () => open(entries(1, 30)), 4, range(1, 9)],
        ['the fetch for more is still out', () => open(entries(1, 9)), 4, range(1, 9)],
        ['it is the last card of a later page', async () => {
          await openList(entries(1, 13));
          await turn('next');
        }, 13, [13]],
      ])('takes one click of the mouse when %s, words typed or not', async (_name, start, id, page) => {
        await start();
        for (const words of [false, true]) {
          await press(button(id, 'disagree'));
          if (words) await type('half a thought');
          await press(ui.rapidUndo);

          expect(votes.at(-1)).toMatchObject({ label_id: id, undone: true });
          expect(asking()).toBe(false);
          expect(shown()).toEqual(page);
        }
        expect(loggedNotes('Click_ReasonMenu_Dismiss')).toEqual([]);
        expect(loggedNotes('RapidCardReplace')).toEqual([]);
      });

      it('waits while the reason is being saved, and logs nothing, but keeps the focus', async () => {
        await open(entries(1, 30));
        await press(button(4, 'disagree'));
        holdComments = true;
        await press(chip('driveway'));
        ui.rapidUndo.focus();
        await undoNow();

        expect(undoOffered()).toBe(false);
        expect(loggedNotes('RapidUndoClick')).toEqual([]);
        await answerComment();
        expect(document.activeElement).toBe(ui.rapidUndo);
        expect(undoOffered()).toBe(true);
        await undoNow();
        expect(votes.at(-1)).toMatchObject({ label_id: 4, undone: true });
      });

      it('is logged once when pressed twice while the clear is out', async () => {
        await open(entries(1, 30));
        await press(button(4, 'disagree'));
        holdVotePosts = true;
        await undoNow();
        await undoNow();
        await answerVote();

        expect(votes).toHaveLength(2);
        expect(loggedNotes('RapidUndoClick')).toEqual([{ labelId: 4 }]);
      });

      it('moves focus to the button of the vote taken back, and says so', async () => {
        await open(entries(1, 30));
        await press(button(4, 'unsure'));
        ui.rapidUndo.focus();
        await undoNow();
        expect(document.activeElement).toBe(button(4, 'unsure'));
        await announced('gallery:rapid-undone');
      });

      it('takes the reason back with the vote, so it isn\'t marked when asked again', async () => {
        await open(entries(1, 30));
        await press(button(4, 'disagree'));
        await press(chip('driveway'));
        await undoNow();

        expect(shown()).toEqual(range(1, 9));
        expect(container.findCardByLabelId(4).getProperty('comments')).toEqual([]);
        await press(button(4, 'disagree'));
        expect(chip('driveway').getAttribute('aria-pressed')).toBe('false');
      });
    });

    /** Undo by keyboard, so with no pointerdown to close the pop-up first. */
    async function undoNow() {
      ui.rapidUndo.click();
      await flush();
    }
  });

  describe('undo', () => {
    const undo = async () => {
      ui.rapidUndo.click();
      await flush();
    };

    it('puts the card back, its replacement next in line, and clears the vote', async () => {
      await open(entries(1, 30));
      expect(undoOffered()).toBe(false);
      expect(ui.rapidUndo.textContent).toBe('gallery:rapid-undo');
      const el = cardEl(4);
      await vote(4, 'agree');
      expect(undoOffered()).toBe(true);

      holdVotePosts = true;
      let attachedAtPost = null;
      const post = window.fetch;
      useUtil({ lazyIdentityFetch: (...args) => {
        attachedAtPost = el.isConnected;
        return post(...args);
      } });
      ui.rapidUndo.click();
      expect(attachedAtPost).toBe(true);
      expect(cells()[3]).toBe(el);
      expect(document.activeElement).toBe(button(4, 'agree'));
      expect(undoOffered()).toBe(false);
      await answerVote();

      expect(votes.slice(1)).toMatchObject([{ label_id: 4, validation_result: 'Agree', undone: true }]);
      expect(listed()).toEqual(range(1, 30));
      await announced('gallery:rapid-undone');
      expect(loggedNotes('RapidUndoClick')).toEqual([{ labelId: 4 }]);
      holdVotePosts = false;
      await vote(4); // The card takes votes again, and the queue picks up where it was.
      expect(shown()[3]).toBe(10);
      await turn('next');
      await turn('prev');
      expect(shown()).toEqual([1, 2, 3, 10, 5, 6, 7, 8, 9]);
    });

    it('sends the card away again when the clear fails, and offers the undo again', async () => {
      await open(entries(1, 30));
      await vote(4);
      holdVotePosts = true;
      ui.rapidUndo.click();
      await answerVote(failed);

      expect(shown()[3]).toBe(10);
      expect(undoOffered()).toBe(true);
    });

    it('covers the last vote only', async () => {
      await open(entries(1, 30));
      await vote(4);
      await vote(5);
      await undo();
      expect(shown()).toEqual([1, 2, 3, 10, 5, 6, 7, 8, 9]);
      expect(undoOffered()).toBe(false);
    });

    it.each([
      ['a page turn', () => turn('next')],
      ['opening the expanded view', () => container.onExpandedViewOpened()],
      ['a filter change', () => cardFilter.update()],
    ])('is withdrawn by %s', async (_name, act) => {
      await open(entries(1, 30));
      await vote(4);
      expect(undoOffered()).toBe(true);
      await act();
      expect(undoOffered()).toBe(false);
    });

    it('of the very last vote takes back the note and brings the paging control back', async () => {
      await openList(entries(1, 2));
      await vote(1);
      await vote(2);
      expect(note()).toBe('gallery:rapid-done');
      expect(pagerShown()).toBe(false);

      await undo();

      expect(shown()).toEqual([null, 2]);
      expect(cardEl(2).hasAttribute('inert')).toBe(false);
      expect(note()).toBe('');
      expect(pagerShown()).toBe(true);
      expect(countText()).toBe('gallery:rapid-list-remaining {"left":1,"count":2}');
    });

    it('during the fade of a card nothing replaces leaves that card in view', async () => {
      reducedMotion = false;
      await openList(entries(1, 3));
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      clock += 1000;
      button(2).click();
      await vi.advanceTimersByTimeAsync(20);
      ui.rapidUndo.click();
      await vi.advanceTimersByTimeAsync(1000);

      expect(shown()).toEqual([1, 2, 3]);
      expect(cardEl(2).className).not.toMatch(/gallery-card--(leaving|gone)/);
      expect(cardEl(2).hasAttribute('inert')).toBe(false);
    });

    it('before the replacement has loaded keeps the card where it was', async () => {
      await open([...entries(1, 9), entry(10, {}, '/10.jpg'), ...entries(11, 30)]);
      await vote(4);
      await undo();
      picture(10).onload();
      await flush();

      expect(shown()).toEqual(range(1, 9));
      expect(listed()).toEqual(range(1, 30));
    });

    it('leaves the page as it was once turned away from and back', async () => {
      await open(entries(1, 30));
      await vote(4);
      await undo();
      await turn('next');
      expect(shown()).toEqual(range(10, 18));
      await turn('prev');
      expect(shown()).toEqual(range(1, 9));
    });

    it('then two more votes put each replacement in its own cell, whatever loads first', async () => {
      await open([...entries(1, 9), entry(10, {}, '/10.jpg'), entry(11, {}, '/11.jpg'), ...entries(12, 30)]);
      await vote(4);
      await undo();
      await vote(5); // Takes 10, which card 4's called-off swap was waiting for too.
      await vote(4);
      const [ten, eleven] = [10, 11].map((id) => picture(id));

      ten.onload();
      await flush();
      expect(shown()).toEqual([1, 2, 3, 4, 10, 6, 7, 8, 9]);
      eleven.onload();
      await flush();
      expect(shown()).toEqual([1, 2, 3, 11, 10, 6, 7, 8, 9]);
    });

    it('of two votes at once keeps both cards, whichever clear is answered first', async () => {
      await open(entries(1, 30));
      holdVotePosts = true;
      await vote(4);
      await answerVote();
      await undo();
      await vote(5);
      votePending.pop()(ok);
      await flush();
      await undo();
      votePending.pop()(ok); // Card 5's clear, with card 4's still out.
      await flush();

      await turn('next');
      await answerVote();
      await turn('prev');
      expect(shown()).toEqual(range(1, 9));
      expect(listed()).toEqual(range(1, 30));
    });

    it('never hands out as a replacement a card whose clear is still out', async () => {
      await open(entries(1, 30));
      await turn('next');
      await vote(10);
      holdVotePosts = true;
      await undo();
      await turn('prev');
      expect(listed()).toEqual(range(1, 30)); // Still in the list, for all that it is still voted.
      holdVotePosts = false;
      await vote(1);

      expect(shown()).toEqual([11, ...range(2, 9)]);
      await answerVote();
      expect(listed()).toContain(10);
    });

    it('is withdrawn when another waiting card leaves its place empty, which would strand the replacement', async () => {
      await open(entries(1, 9));
      await vote(4);
      await vote(2);
      await answerLabels(entries(10, 10));
      expect(shown()).toEqual([1, 10, 3, 4, 5, 6, 7, 8, 9]);
      expect(undoOffered()).toBe(true);

      await answerLabels([]);
      expect(shown()).toEqual([1, 10, 3, null, 5, 6, 7, 8, 9]);
      expect(undoOffered()).toBe(false);
    });

    it('is still offered for the last vote when every waiting card leaves its place empty', async () => {
      await open(entries(1, 9));
      await vote(4);
      await vote(2);
      await answerLabels([]);
      expect(shown()).toEqual([1, null, 3, null, 5, 6, 7, 8, 9]);

      await undo();
      expect(shown()).toEqual([1, 2, 3, null, 5, 6, 7, 8, 9]);
      expect(listed()).toEqual([1, 2, 3, 5, 6, 7, 8, 9]);
    });

    it('is withdrawn by the next vote, even one that has to wait for its replacement', async () => {
      await open(entries(1, 10));
      await vote(4);
      expect(undoOffered()).toBe(true);
      await vote(5);
      expect(shown()[4]).toBe(5);
      expect(undoOffered()).toBe(false);
    });

    it('is not withdrawn by a vote landing on a card from before the cards were reloaded', async () => {
      await open(entries(1, 30));
      holdVotePosts = true;
      await vote(4);
      cardFilter.restart();
      await answerLabels(entries(101, 130));
      holdVotePosts = false;
      await vote(102);
      expect(undoOffered()).toBe(true);

      await answerVote();
      expect(undoOffered()).toBe(true);
    });

    it('still being sent leaves the card on screen when it is the last to fill an earlier page', async () => {
      await openList(entries(1, 14));
      await turn('next');
      await vote(13);
      holdVotePosts = true;
      await undo();
      const clear = votePending.shift();
      await vote(14);
      await answerVote();
      await turn('prev');
      holdVotePosts = false;
      await vote(5);

      expect(shown()).toEqual([1, 2, 3, 4, 13, 6, 7, 8, 9, 10, 11, 12]);
      clear(ok);
      await flush();
      await vote(13);
      expect(shown()[4]).toBeNull();
    });

    it('is offered once the replacement comes for a vote that had to wait for one', async () => {
      await open(entries(1, 9));
      await vote(4);
      await vote(2);
      await vote(6);
      await vote(2);
      expect(undoOffered()).toBe(false);
      await answerLabels(entries(10, 27));
      expect(shown()).toEqual([1, 10, 3, 11, 5, 12, 7, 8, 9]);

      await undo();
      expect(votes.at(-1)).toMatchObject({ label_id: 6, undone: true });
      expect(shown()).toEqual([1, 10, 3, 11, 5, 6, 7, 8, 9]);
    });

    it('puts the card back in its own place after one before it has left an empty one', async () => {
      await openList(entries(1, 4));
      await vote(1, 'disagree');
      holdComments = true;
      document.querySelector('.reason-popover [data-reason-id="driveway"]').click();
      await vote(2);
      commentPending.shift()(ok);
      await flush();
      await undo();

      expect(shown()).toEqual([null, 2, 3, 4]);
      expect(listed()).toEqual([2, 3, 4]);
    });

    it('draws a card that was voted on before it was ever drawn there', async () => {
      await open(entries(1, 30));
      await turn('next');
      holdVotePosts = true;
      await vote(10);
      await turn('prev');
      holdVotePosts = false;
      reducedMotion = false;
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      clock += 1000;
      button(1).click(); // Starts to fade, for 10 to take its place.
      await vi.advanceTimersByTimeAsync(20);
      votePending.shift()(ok);
      await vi.advanceTimersByTimeAsync(20);
      ui.rapidUndo.click();
      await vi.advanceTimersByTimeAsync(1000);

      expect(shown()).toEqual([10, ...range(2, 9)]);
      expect(listed().slice(0, 9)).toEqual(shown());
    });

    it('stays with a newer vote when an older clear fails, or an older vote lands late', async () => {
      await open(entries(1, 30));
      await vote(4);
      holdVotePosts = true;
      await undo();
      holdVotePosts = false;
      await vote(5);
      await answerVote(failed);
      expect(shown()).toEqual([1, 2, 3, 11, 10, 6, 7, 8, 9]);
      await undo();
      expect(votes.at(-1)).toMatchObject({ label_id: 5, undone: true });
      expect(shown()).toEqual([1, 2, 3, 11, 5, 6, 7, 8, 9]);

      holdVotePosts = true;
      await vote(6);
      holdVotePosts = false;
      await vote(7);
      await answerVote();
      await undo();
      expect(votes.at(-1)).toMatchObject({ label_id: 7, undone: true });
    });

    it('waits for a newer vote still on its way, and is offered again if that is refused', async () => {
      await open(entries(1, 30));
      await vote(2);
      holdVotePosts = true;
      await vote(5);
      expect(undoOffered()).toBe(false);
      await undo();
      expect(votes).toHaveLength(2);

      await answerVote(failed);
      expect(undoOffered()).toBe(true);
      await undo();
      expect(votes.at(-1)).toMatchObject({ label_id: 2, undone: true });
    });

    it('waits for a grid vote on a card that a late vote from the view has already replaced', async () => {
      await open(entries(1, 30));
      holdVotePosts = true;
      await vote(4, 'disagree');
      container.findCardByLabelId(4).updateUserValidation('Agree');
      await flush();
      expect(shown()[3]).toBe(10);
      expect(undoOffered()).toBe(false);
      await answerVote();
      expect(undoOffered()).toBe(true);
    });

    it('survives a page turn while the clear is on its way', async () => {
      await openList(entries(1, 30));
      await vote(4);
      holdVotePosts = true;
      ui.rapidUndo.click();
      await turn('next');
      await answerVote();
      await turn('prev');

      expect(shown()).toEqual(range(1, 12));
      expect(container.findCardByLabelId(4).getProperty('user_validation')).toBeNull();
      expect(countText()).toBe('gallery:rapid-list-remaining {"left":30,"count":30}');
    });
  });
});
