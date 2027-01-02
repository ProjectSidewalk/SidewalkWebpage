/**
 * Tests for the reason pop-up on a Gallery grid card (frontend/js/gallery/validation/ValidationMenu.js, #5475).
 *
 * A Disagree or Unsure cast on the card is followed by "why?", hung off the strip button or thumb that cast it
 * once the server has the vote. A pick posts the reason as the viewer's comment with the card's own imagery fields
 * and records it on the card's payload, so the expanded view opened next shows it; "Other…" opens that expanded
 * view with its comment box, since the grid card has no box of its own. The vote holds while a pick is written.
 *
 * Setup follows galleryValidationMenu.test.js, with a fuller card stub and the fetch the votes and picks go through.
 * The later cases (#5840) cover a card payload missing the optional fields a pick reads, and a pick that reaches
 * the card while its last one is still being written.
 */

import { loadModules, mockModule, useUtil } from './loader.js';
import { fakeTracker } from './fakes.js';

/** Which keys the locale files carry; every one, unless a test takes some away. */
let i18nextExists = () => true;
mockModule('i18next', () => ({ default: { t: (key) => key, exists: (key) => i18nextExists(key) } }));
mockModule('frontend/js/common/BadgeAchievements.js', () => ({ BadgeAchievements: { recordValidation() {} } }));

let ValidationMenu;
let reasonPopover;
let post;
let tracker;

const flush = () => new Promise((resolve) => { setTimeout(resolve, 0); });
const popoverEl = () => document.querySelector('.reason-popover');
const popoverShown = () => !!popoverEl() && !popoverEl().hidden;
const chips = () => [...document.querySelectorAll('.reason-popover .reason-chips__group .reason-chips__chip')];
const other = () => document.querySelector('.reason-popover .reason-chips__chip--other');
const posted = (url) => post.mock.calls.filter(([u]) => u === url).map(([, opts]) => JSON.parse(opts.body));
const events = () => tracker.push.mock.calls.map(([name]) => name);

/**
 * Builds a menu on a card the way Card.js does, with the pieces the menu touches.
 * @param {object} [props] - The card's properties, over a CurbRamp with no vote and no comments.
 * @returns {{menu: ValidationMenu, card: HTMLElement, props: object, thumbs: object}}
 */
function makeMenu(props = {}) {
  const card = document.createElement('div');
  card.className = 'gallery-card';
  const image = document.createElement('div');
  image.className = 'image-holder';
  card.append(image);
  document.body.append(card);
  const state = {
    label_id: 7, label_type: 'CurbRamp', user_validation: null, from_current_user: false, comments: [],
    pano_id: 'pano-7', pov: { heading: 10, pitch: -5, zoom: 1 }, heading: 10, pitch: -5, zoom: 1,
    lat: 47.6, lng: -122.3, camera_lat: 47.61, camera_lng: -122.31, severity: 2, tags: [],
    ...props,
  };
  const thumbs = {
    agreeContainer: document.createElement('div'),
    disagreeContainer: document.createElement('div'),
    setVoteIconFilled: () => {},
    animateVoteChange: vi.fn(),
    updateValCounts: () => {},
  };
  card.append(thumbs.agreeContainer, thumbs.disagreeContainer);
  const refCard = {
    getProperty: (key) => state[key],
    setProperty: (key, value) => { state[key] = value; },
    getLabelType: () => state.label_type,
    getImageSource: () => 'crop',
    getVoteSource: () => null,
    labelIcon: document.createElement('div'), // jsdom lays nothing out; the vote's canvas_x/y read as 0.
    validationInfoDisplay: thumbs,
    updateUserValidation(vote) {
      state.user_validation = vote;
      this.validationMenu.showValidationOnCard(vote);
    },
  };
  const menu = new ValidationMenu(refCard, image, tracker);
  refCard.validationMenu = menu;
  return { menu, card, props: state, thumbs };
}

const button = (card, option) => card.querySelector(`.gallery-card-${option}-button`);
const click = (el) => el.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, detail: 1 }));

beforeEach(async () => {
  i18nextExists = () => true;
  document.body.innerHTML = '';
  tracker = fakeTracker();
  post = vi.fn(async () => ({ ok: true, status: 200, json: async () => ({ username: 'tester', comment_id: 3 }) }));
  useUtil({ lazyIdentityFetch: post });
  ({ ValidationMenu, reasonPopover } = await loadModules(
    'frontend/js/gallery/validation/ValidationMenu.js',
    'frontend/js/common/ReasonPopover.js',
  ));
});

afterEach(() => reasonPopover().close());

describe('the reason pop-up on a Gallery card (#5475)', () => {
  test('a Disagree from the strip opens the reasons hung off that button, once the vote has landed', async () => {
    const { card, thumbs } = makeMenu();
    click(button(card, 'disagree'));
    expect(popoverShown()).toBe(false);
    await flush();

    expect(popoverShown()).toBe(true);
    expect(reasonPopover().anchor).toBe(button(card, 'disagree'));
    expect(reasonPopover().isOpenFor(card)).toBe(true);
    expect(chips().map((c) => c.dataset.reasonId)).toEqual(['wrong-type', 'driveway', 'driveway-transition']);
    expect(thumbs.animateVoteChange).toHaveBeenCalledWith(null, 'Disagree');
  });

  test('Enter on a strip button moves focus into the chips; a pointer press leaves it on the button', async () => {
    const { card } = makeMenu();
    document.body.append(card);
    button(card, 'disagree').focus();
    button(card, 'disagree').dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, detail: 0 }));
    await flush();
    expect(document.querySelector('.reason-popover').contains(document.activeElement)).toBe(true);

    reasonPopover().close();
    button(card, 'unsure').focus();
    click(button(card, 'unsure'));
    await flush();
    expect(document.activeElement).toBe(button(card, 'unsure'));
  });

  test('a Disagree from the thumb hangs off the thumb; an Agree, a clear, and a reasonless type open nothing', async () => {
    const { card, thumbs } = makeMenu();
    thumbs.disagreeContainer.onclick({ currentTarget: thumbs.disagreeContainer });
    await flush();
    expect(reasonPopover().anchor).toBe(thumbs.disagreeContainer);

    thumbs.agreeContainer.onclick({ currentTarget: thumbs.agreeContainer });
    await flush();
    expect(popoverShown()).toBe(false);

    click(button(card, 'agree')); // Clears the Agree.
    await flush();
    expect(posted('/labelmap/validate').at(-1).undone).toBe(true);
    expect(popoverShown()).toBe(false);

    const occlusion = makeMenu({ label_id: 8, label_type: 'Occlusion' });
    click(button(occlusion.card, 'disagree'));
    await flush();
    expect(popoverShown()).toBe(false);
  });

  test('a pick posts the reason with the card\'s imagery fields, records it on the card, and the pop-up leaves', async () => {
    const { card, props } = makeMenu({ comments: [{ comment: 'Fine', mine: false, commenter: 0 }] });
    const shared = props.comments;
    click(button(card, 'disagree'));
    await flush();

    click(chips()[1]);
    expect(events()).toContain('Click_DisagreeReason_Option=driveway');
    // The vote holds while the pick is written.
    expect(button(card, 'agree').disabled).toBe(true);
    expect(card.classList.contains('gallery-card--vote-locked')).toBe(true);
    await flush();

    expect(posted('/labelmap/comment')[0]).toEqual({
      label_id: 7, label_type: 'CurbRamp', comment: 'common:validation-reason.driveway.text', reason: 'driveway',
      pano_id: 'pano-7', heading: 10, pitch: -5, zoom: 1, lat: 47.61, lng: -122.31,
    });
    expect(button(card, 'agree').disabled).toBe(false);
    expect(props.comments).toBe(shared); // In place: the expanded view's card shares this array.
    expect(props.comments.map((c) => [c.comment, c.reason, c.mine, c.validation])).toEqual([
      ['Fine', undefined, false, undefined],
      ['common:validation-reason.driveway.text', 'driveway', true, 'Disagree'],
    ]);
    expect(popoverEl().querySelector('.reason-popover__saved').textContent).not.toBe('');
  });

  test('a pick replaces the viewer\'s earlier comment and marks the one on record when it reopens', async () => {
    const { card, props } = makeMenu({
      user_validation: 'Unsure',
      comments: [{ comment: 'typed words', mine: true, commenter: 2, validation: 'Unsure' }],
    });
    click(button(card, 'disagree')); // Changes the vote: the server drops the old comment, and so does the card.
    await flush();
    expect(chips().every((c) => c.getAttribute('aria-pressed') === 'false')).toBe(true);
    click(chips()[0]);
    await flush();
    expect(props.comments.filter((c) => c.mine)).toHaveLength(1);
    expect(props.comments.find((c) => c.mine).commenter).toBe(2); // Keeps the avatar colour it had.

    reasonPopover().close();
    click(button(card, 'unsure'));
    await flush();
    expect(chips().every((c) => c.getAttribute('aria-pressed') === 'false')).toBe(true); // A new vote, no reason yet.
  });

  test('a reply that lands after the vote moved is not recorded, and a failed save is said', async () => {
    const { card, props, menu } = makeMenu();
    click(button(card, 'disagree'));
    await flush();
    let resolveComment;
    post.mockImplementationOnce(() => new Promise((resolve) => { resolveComment = resolve; }));
    click(chips()[0]);
    // The expanded view changed the vote meanwhile; its relay closes the question here.
    menu.showValidationOnCard('Agree');
    props.user_validation = 'Agree';
    expect(popoverShown()).toBe(false);
    resolveComment({ ok: true, status: 200, json: async () => ({ username: 'tester', comment_id: 4 }) });
    await flush();
    expect(props.comments).toEqual([]);

    click(button(card, 'disagree'));
    await flush();
    post.mockImplementationOnce(async () => ({ ok: false, status: 500, json: async () => ({}) }));
    vi.spyOn(console, 'error').mockImplementation(() => {});
    click(chips()[0]);
    await flush();
    expect(popoverShown()).toBe(true);
    expect(chips()[0].getAttribute('aria-disabled')).toBe('false');
    expect(popoverEl().querySelector('.reason-popover__hint').textContent).toBe('labelmap:comment-save-failed');
    console.error.mockRestore();
  });

  test('"Other…" becomes a field in the pop-up; Save posts the words as a typed comment and records it', async () => {
    const { card, props } = makeMenu({
      comments: [{ comment: 'old words', mine: true, commenter: 1, validation: 'Unsure' }],
      user_validation: 'Unsure',
    });
    click(button(card, 'disagree'));
    await flush();
    click(other());
    expect(popoverShown()).toBe(true);
    expect(events()).toContain('Click_DisagreeReason_Other');
    const input = popoverEl().querySelector('.reason-chips__other-input');
    expect(document.activeElement).toBe(input);
    // The viewer's typed comment rides in, to extend rather than retype (this fake card keeps it across the vote).
    expect(input.value).toBe('old words');

    input.value = '  curb is cracked  ';
    input.dispatchEvent(new Event('input', { bubbles: true }));
    click(popoverEl().querySelector('.reason-chips__other-save'));
    await flush();
    expect(events()).toContain('Click_DisagreeReason_Other_Save');
    expect(posted('/labelmap/comment').at(-1)).toMatchObject({ comment: 'curb is cracked', reason: null });
    expect(props.comments.filter((c) => c.mine).map((c) => [c.comment, c.reason])).toEqual([['curb is cracked', null]]);
    expect(popoverEl().querySelector('.reason-popover__saved').textContent).not.toBe('');
  });

  test('a dismissal is logged; one question at a time across cards', async () => {
    const first = makeMenu({ label_id: 1 });
    const second = makeMenu({ label_id: 2 });
    click(button(first.card, 'disagree'));
    await flush();
    document.body.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
    expect(events()).toContain('KeyboardShortcut_ReasonMenu_Dismiss');
    expect(popoverShown()).toBe(false);

    click(button(first.card, 'unsure'));
    await flush();
    click(button(second.card, 'disagree'));
    await flush();
    expect(reasonPopover().isOpenFor(first.card)).toBe(false);
    expect(reasonPopover().isOpenFor(second.card)).toBe(true);
    expect(first.card.classList.contains('has-reason-popover')).toBe(false);
    // Left without a pick, the first card's question counts as dismissed, as a real click's pointerdown would log.
    expect(events().filter((e) => e.includes('ReasonMenu_Dismiss'))).toHaveLength(2);
  });

  describe('words typed in "Other…" and not saved', () => {
    const field = () => popoverEl().querySelector('.reason-chips__other-input');
    const refused = async () => ({ ok: false, status: 500, json: async () => ({}) });

    /** Casts a vote and types a reason for it. */
    async function typeReason(card, words, vote = 'disagree') {
      click(button(card, vote));
      await flush();
      click(other());
      field().value = words;
      field().dispatchEvent(new Event('input', { bubbles: true }));
    }

    test.each([
      ['changing', 'agree', refused],
      ['clearing', 'disagree', refused],
      ['sending a change of', 'unsure', () => Promise.reject(new Error('offline'))],
    ])('come back, asking about the standing vote, when %s it fails', async (_how, pressed, answer) => {
      vi.spyOn(console, 'error').mockImplementation(() => {});
      const { card } = makeMenu();
      await typeReason(card, 'a tree');
      post.mockImplementationOnce(answer);
      click(button(card, pressed));
      expect(popoverShown()).toBe(false);
      await flush();

      expect(reasonPopover().isOpenFor(card)).toBe(true);
      expect(popoverEl().classList.contains('reason-popover--disagree')).toBe(true);
      expect(reasonPopover().anchor).toBe(button(card, 'disagree'));
      expect(field().value).toBe('a tree');
      expect(document.activeElement).toBe(field());
      expect(reasonPopover().hasUnsavedWords).toBe(true);
      expect(events().filter((e) => e.includes('Reason_Other'))).toHaveLength(1);
      console.error.mockRestore();
    });

    test.each([['disagree', 'unsure'], ['unsure', 'disagree']])('move from a %s to an %s, and are saved as its reason', async (from, to) => {
      const { card } = makeMenu();
      await typeReason(card, 'a tree', from);
      click(button(card, to));
      await flush();

      expect(popoverEl().classList.contains(`reason-popover--${to}`)).toBe(true);
      expect(reasonPopover().anchor).toBe(button(card, to));
      expect(field().value).toBe('a tree');
      expect(document.activeElement).toBe(field());
      expect(reasonPopover().hasUnsavedWords).toBe(true);
      expect(posted('/labelmap/comment')).toHaveLength(0);

      click(popoverEl().querySelector('.reason-chips__other-save'));
      await flush();
      expect(posted('/labelmap/comment')).toMatchObject([{ comment: 'a tree' }]);
      expect(events().at(-1)).toContain(`${to === 'unsure' ? 'Unsure' : 'Disagree'}Reason_Other_Save`);
    });

    test.each(['changed', 'refused'])('leave focus where the person has gone when their vote is %s', async (outcome) => {
      const { card } = makeMenu();
      const elsewhere = document.body.appendChild(document.createElement('input'));
      await typeReason(card, 'a tree');
      if (outcome === 'refused') post.mockImplementationOnce(refused);
      click(button(card, 'unsure'));
      elsewhere.focus();
      await flush();
      expect(field().value).toBe('a tree');
      expect(document.activeElement).toBe(elsewhere);
    });

    test('give way to words typed on another card before the change lands', async () => {
      const { card } = makeMenu();
      const next = makeMenu({ label_id: 8 });
      await typeReason(card, 'a tree');
      let answer;
      post.mockImplementationOnce(() => new Promise((resolve) => { answer = resolve; }));
      click(button(card, 'unsure'));
      await typeReason(next.card, 'a pole');
      answer({ ok: true, status: 200, json: async () => ({}) });
      await flush();
      expect(reasonPopover().isOpenFor(next.card)).toBe(true);
      expect(field().value).toBe('a pole');
    });

    test('come back without taking focus from where the person has gone meanwhile', async () => {
      const { card } = makeMenu();
      const elsewhere = document.body.appendChild(document.createElement('input'));
      const next = makeMenu({ label_id: 8 });
      await typeReason(card, 'a tree');
      let answer;
      post.mockImplementationOnce(() => new Promise((resolve) => { answer = resolve; }));
      click(button(card, 'agree'));
      click(button(next.card, 'disagree')); // Its question gives way to the words.
      await flush();
      elsewhere.focus();
      const lostFocus = vi.fn();
      elsewhere.addEventListener('blur', lostFocus);
      answer(await refused());
      await flush();

      expect(field().value).toBe('a tree');
      expect(document.activeElement).toBe(elsewhere);
      expect(lostFocus).not.toHaveBeenCalled();
    });

    test('do not come back when the card has another vote by the time the change fails', async () => {
      const { card, props } = makeMenu();
      await typeReason(card, 'a tree');
      let answer;
      post.mockImplementationOnce(() => new Promise((resolve) => { answer = resolve; }));
      click(button(card, 'unsure'));
      click(button(card, 'agree'));
      await flush();
      answer(await refused());
      await flush();

      expect(props.user_validation).toBe('Agree');
      expect(popoverShown()).toBe(false);
    });

    test('go once a change to Agree lands, and a failed change with none typed asks nothing', async () => {
      const { card } = makeMenu();
      await typeReason(card, 'a tree');
      click(button(card, 'agree'));
      await flush();
      expect(popoverShown()).toBe(false);

      click(button(card, 'disagree'));
      await flush();
      expect(field()).toBeNull();
      post.mockImplementationOnce(refused);
      click(button(card, 'agree'));
      await flush();
      expect(popoverShown()).toBe(false);
    });

    test('do not come back for a card that has left the page', async () => {
      const { card } = makeMenu();
      const next = makeMenu({ label_id: 8 });
      await typeReason(card, 'a tree');
      let answer;
      post.mockImplementationOnce(() => new Promise((resolve) => { answer = resolve; }));
      click(button(card, 'agree'));
      card.remove();
      click(button(next.card, 'disagree'));
      await flush();
      answer(await refused());
      await flush();
      expect(reasonPopover().isOpenFor(next.card)).toBe(true);
    });

    test('are kept when a vote on another card lands, which is then not asked about', async () => {
      const first = makeMenu({ label_id: 1 });
      const second = makeMenu({ label_id: 2 });
      const gone = makeMenu({ label_id: 3 });
      await typeReason(first.card, 'a tree');
      click(button(second.card, 'disagree'));
      click(button(gone.card, 'disagree'));
      gone.card.remove();
      await flush();

      expect(second.props.user_validation).toBe('Disagree');
      expect(reasonPopover().isOpenFor(first.card)).toBe(true);
      expect(field().value).toBe('a tree');
      expect(events().some((e) => e.includes('ReasonMenu_Dismiss'))).toBe(false);
    });
  });

  test('a vote is refused while a pick is in flight', async () => {
    const { card, menu } = makeMenu();
    click(button(card, 'disagree'));
    await flush();
    post.mockImplementationOnce(() => new Promise(() => {}));
    click(chips()[0]);
    const res = await menu.validateOnClick('validate-agree', false)();
    expect(res).toBeNull();
    expect(posted('/labelmap/validate')).toHaveLength(1);
  });

  test('a vote cast with no event behind it hangs its reasons off the strip\'s button for that vote', async () => {
    const { card, menu } = makeMenu();

    await menu.validateOnClick('validate-unsure', false)();

    expect(popoverShown()).toBe(true);
    expect(reasonPopover().anchor).toBe(button(card, 'unsure'));
  });

  test('a card with no comment list, view or camera spot still posts a pick, from the label\'s own fields', async () => {
    const { card, props } = makeMenu({ comments: undefined, pov: undefined, camera_lat: undefined,
      camera_lng: undefined });
    click(button(card, 'disagree'));
    await flush();

    click(chips()[0]);
    await flush();

    expect(posted('/labelmap/comment')[0]).toMatchObject({
      heading: 10, pitch: -5, zoom: 1, lat: 47.6, lng: -122.3, reason: 'wrong-type',
    });
    expect(props.comments.map((c) => [c.reason, c.mine, c.commenter])).toEqual([['wrong-type', true, 0]]);
  });

  test('a first comment from the viewer takes the next avatar number past everyone else\'s', async () => {
    const { card, props } = makeMenu({
      comments: ['an old plain-text comment', { comment: 'no number', mine: false }, { comment: 'b', commenter: 4 }],
    });
    click(button(card, 'disagree'));
    await flush();

    click(chips()[0]);
    await flush();

    expect(props.comments.find((c) => c.mine).commenter).toBe(5);
    expect(props.comments).toHaveLength(4);
  });

  test('a failed save that lands after the question has gone says nothing, and frees the vote', async () => {
    const { card } = makeMenu();
    click(button(card, 'disagree'));
    await flush();
    let failComment;
    post.mockImplementationOnce(() => new Promise((_resolve, reject) => { failComment = reject; }));
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {});
    click(chips()[0]);

    reasonPopover().close();
    const markFailed = vi.spyOn(reasonPopover(), 'markFailed');
    const error = new Error('offline');
    failComment(error);
    await flush();

    expect(consoleError).toHaveBeenCalledWith(error);
    expect(markFailed).not.toHaveBeenCalled();
    expect(button(card, 'agree').disabled).toBe(false);
  });

  test('a pick or typed reason that reaches the card while the last is still being written is dropped', async () => {
    const open = vi.spyOn(reasonPopover(), 'open');
    const { card } = makeMenu();
    click(button(card, 'disagree'));
    await flush();
    const { onPick, onSubmitOther } = open.mock.calls[0][0];
    post.mockImplementationOnce(() => new Promise(() => {}));
    click(chips()[0]);
    const before = post.mock.calls.length;

    onPick('driveway', false);
    onSubmitOther('typed words', false);

    expect(post.mock.calls.length).toBe(before);
    expect(events().filter((e) => e.includes('Reason_Option') || e.includes('Other_Save')))
      .toEqual(['Click_DisagreeReason_Option=wrong-type']);
  });

  test('a reason id the catalog has no words for posts nothing', async () => {
    const open = vi.spyOn(reasonPopover(), 'open');
    i18nextExists = (key) => !key.includes('not-a-reason');
    const { card } = makeMenu();
    click(button(card, 'disagree'));
    await flush();

    open.mock.calls[0][0].onPick('not-a-reason', false);
    await flush();

    expect(posted('/labelmap/comment')).toEqual([]);
    expect(events()).not.toContain('Click_DisagreeReason_Option=not-a-reason');
  });
});
