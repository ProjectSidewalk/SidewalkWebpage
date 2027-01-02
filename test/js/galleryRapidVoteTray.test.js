/**
 * Tests the count of votes in Gallery's rapid validation (frontend/js/gallery/cards/RapidVoteTray.js, #6242): the
 * labels behind each count, opening one in the expanded view, and how the panel closes. When a vote is counted is
 * RapidValidation's business, tested in galleryRapidValidation.test.js.
 */
import { loadModules, mockModule } from './loader.js';
import { fakeTracker } from './fakes.js';

mockModule('i18next', () => ({
  default: { language: 'en', t: (key, opts) => (opts ? `${key} ${JSON.stringify(opts)}` : key) },
}));

/**
 * @param {number} id
 * @param {'Agree'|'Disagree'|'Unsure'} vote
 * @param {boolean} [hasPicture]
 * @returns {object} A card stand-in, whose vote can be changed.
 */
function stubCard(id, vote, hasPicture = true) {
  const el = document.createElement('div');
  el.innerHTML = `<div class="gallery-marker-wrapper"></div>
    <img class="static-gallery-image${hasPicture ? '' : ' static-gallery-image--missing'}" id="label_id_${id}"
      src="/${id}.jpg" alt="">`;
  const card = {
    vote,
    getLabelId: () => id,
    getLabelType: () => 'CurbRamp',
    getElement: () => el,
    getProperty: () => card.vote,
  };
  return card;
}

describe('the count of votes in rapid validation', () => {
  let RapidVoteTray;
  let root;
  let tracker;
  let viewOpen;
  let openCards;
  let tray;

  const count = (vote) => root.querySelector(`.rapid-votes__count--${vote}`);
  const panel = () => root.querySelector('.rapid-votes__panel');
  const labels = () => [...panel().querySelectorAll('.rapid-votes__label')];
  const ids = () => labels().map((el) => Number(el.dataset.labelId));
  const escape = () => document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }));
  const logged = (action) => tracker.push.mock.calls.filter(([a]) => a === action).map(([, , notes]) => notes);

  beforeAll(async () => {
    ({ RapidVoteTray } = await loadModules('frontend/js/gallery/cards/RapidVoteTray.js'));
  });

  beforeEach(() => {
    document.body.innerHTML = '<div id="votes"></div><button type="button" id="elsewhere"></button>';
    root = document.getElementById('votes');
    tracker = fakeTracker();
    viewOpen = false;
    openCards = vi.fn();
    tray = new RapidVoteTray(root, tracker, { isOpen: () => viewOpen, openCards });
  });

  it('shows the labels behind a count, newest first, and hides them when pressed again', () => {
    for (const card of [stubCard(1, 'Agree'), stubCard(2, 'Disagree'), stubCard(3, 'Agree', false)]) tray.add(card);
    expect(panel().hidden).toBe(true);

    count('agree').click();
    expect([panel().hidden, count('agree').getAttribute('aria-expanded')]).toEqual([false, 'true']);
    expect(ids()).toEqual([3, 1]);
    expect(labels().map((el) => el.querySelector('img')?.src)).toEqual([undefined, `${window.location.origin}/1.jpg`]);
    expect(panel().querySelector('h2').textContent).toBe('gallery:rapid-votes-agree {"count":2}');
    expect(labels()[0].textContent).toBe('common:curb-ramp');
    expect(document.querySelectorAll('#label_id_1')).toHaveLength(0); // The grid looks a card up by that id.

    count('disagree').click();
    expect(ids()).toEqual([2]);
    count('disagree').click();
    expect(panel().hidden).toBe(true);
    expect(logged('RapidVotesOpen')).toEqual([{ vote: 'Agree', count: 2 }, { vote: 'Disagree', count: 1 }]);
    expect(logged('RapidVotesClose')).toEqual([{ vote: 'Disagree', via: 'count' }]);
  });

  it('has a heading and nothing to pick for a count of none', () => {
    count('unsure').click();
    expect(panel().children).toHaveLength(1);
  });

  it('leaves out a vote on its way until it lands, and for good when it is taken back', () => {
    const [one, two] = [stubCard(1, 'Agree'), stubCard(2, 'Agree')];
    tray.expect(one);
    tray.expect(two);
    count('agree').click();
    expect(ids()).toEqual([]);

    tray.remove(two);
    expect([tray.land(one), tray.land(two)]).toEqual([true, false]);
    expect(ids()).toEqual([1]);
  });

  it('moves a label whose vote was changed, drops one whose vote was cleared, and ignores the rest', () => {
    const [one, two] = [stubCard(1, 'Agree'), stubCard(2, 'Agree')];
    tray.add(one);
    tray.add(two);
    one.vote = 'Unsure';
    two.vote = null;
    [one, two, stubCard(3, 'Agree')].forEach((card) => tray.sync(card));

    count('agree').click();
    expect(ids()).toEqual([]);
    count('unsure').click();
    expect(ids()).toEqual([1]);
  });

  it('opens the label picked among its neighbors, and takes focus back to the last one seen', () => {
    const cards = [1, 2, 3].map((id) => stubCard(id, 'Agree'));
    cards.forEach((card) => tray.add(card));
    count('agree').click();
    labels()[1].focus();
    labels()[1].click();

    expect(openCards).toHaveBeenCalledWith([cards[2], cards[1], cards[0]], 1, expect.any(Function));
    expect(logged('RapidVotesLabelClick')).toEqual([{ labelId: 2, vote: 'Agree' }]);

    const onClose = openCards.mock.lastCall[2];
    onClose(cards[0]);
    expect(document.activeElement).toBe(labels()[2]);
    cards[0].vote = 'Disagree';
    tray.sync(cards[0]);
    onClose(cards[0]);
    expect(document.activeElement).toBe(count('agree'));

    count('agree').click(); // Closed beside the open view.
    document.activeElement.blur();
    onClose(cards[0]);
    expect(document.activeElement).toBe(count('disagree'));
  });

  it('ignores the repeats of a held Enter, which may have closed the view that gave the focus back', () => {
    tray.add(stubCard(1, 'Agree'));
    count('agree').click();
    const press = (el, repeat) => el.dispatchEvent(
      new KeyboardEvent('keydown', { key: 'Enter', repeat, bubbles: true, cancelable: true }));
    [count('agree'), labels()[0]].forEach((el) => {
      expect(press(el, false)).toBe(true);
      expect(press(el, true)).toBe(false); // The press it would have been is cancelled.
    });
  });

  it('puts a label voted on again first', () => {
    const [one, two] = [stubCard(1, 'Agree'), stubCard(2, 'Agree')];
    [one, two, one].forEach((card) => tray.add(card));
    count('agree').click();
    expect(ids()).toEqual([1, 2]);
  });

  it('keeps focus on a label when another vote is counted', () => {
    tray.add(stubCard(1, 'Agree'));
    count('agree').click();
    labels()[0].focus();
    tray.add(stubCard(2, 'Agree'));
    expect(ids()).toEqual([2, 1]);
    expect(document.activeElement).toBe(labels()[1]);
  });

  it('closes on Escape, with focus back on the count, and on a press elsewhere, but not behind the view', () => {
    tray.add(stubCard(1, 'Agree'));
    count('agree').click();
    labels()[0].focus();
    const press = (el) => el.dispatchEvent(new Event('pointerdown', { bubbles: true }));
    viewOpen = true;
    escape();
    press(document.getElementById('elsewhere'));
    expect(panel().hidden).toBe(false);

    viewOpen = false;
    press(labels()[0]);
    expect(panel().hidden).toBe(false);
    escape();
    expect(panel().hidden).toBe(true);
    expect(document.activeElement).toBe(count('agree'));

    count('agree').click();
    press(document.getElementById('elsewhere'));
    expect(panel().hidden).toBe(true);
    expect(logged('RapidVotesClose').map(({ via }) => via)).toEqual(['escape', 'outside']);
  });
});
