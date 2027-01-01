/**
 * The context menu builds a button per tag of the label's type (frontend/js/explore/canvas/ContextMenu.js), so
 * every tag shows however long a city's list is.
 */

import { loadModules, mockModule, useUtil } from './loader.js';
import { makeContextMenuUi } from './contextMenuUiStub.js';
import { fakeGate, fakeTracker } from './fakes.js';
import { makeCard } from './labelCardFixture.js';

mockModule('i18next', () => ({ default: { t: (key, opts) => (opts?.key ? `${key}:${opts.key}` : key) } }));

/**
 * @param {string} labelType
 * @returns {object} A label with just the methods ContextMenu.show() calls.
 */
function makeLabel(labelType) {
  const props = { labelType, severity: null, description: '', tagIds: [], temporaryLabelId: 7, auditTaskId: 3 };
  return {
    getLabelType: () => labelType,
    getCanvasXY: () => ({ x: 100, y: 100 }),
    getProperty: (key) => props[key],
    getProperties: () => props,
    isDeleted: () => false,
    edit: (changes) => { Object.assign(props, changes); },
  };
}

/**
 * @param {Array<object>} cards - The cards the store holds.
 * @returns {object} A stand-in for common/label-card/LabelCardStore, already loaded.
 */
function fakeLabelCards(cards) {
  return {
    loaded: Promise.resolve(),
    tagCard: (labelType, tag) => cards.find((c) => c.label_type === labelType && c.tag === tag) ?? null,
    labelTypeCard: () => null,
  };
}

describe('ContextMenu tag buttons', () => {
  let menu;
  let ui;
  let tracker;
  let getImage;

  beforeEach(async () => {
    // Never resolves, so the tag tooltips (which need real images) are never built.
    getImage = vi.fn(() => new Promise(() => {}));
    useUtil({ getImage });

    const { ContextMenu } = await loadModules('frontend/js/explore/canvas/ContextMenu.js');
    ui = makeContextMenuUi();
    tracker = fakeTracker();
    menu = new ContextMenu(ui, { isOnboarding: false }, { iconRadius: 17 },
      { canDelete: () => true, getAllLabels: () => [] },
      { switching: fakeGate() }, { onMoveStarted: vi.fn() },
      { ratingClicked: vi.fn() }, { ensureLabelSaved: vi.fn() }, tracker,
      fakeLabelCards([makeCard({ tag: 'narrow' })]));
    menu.labelTags = [
      ...[1, 2, 3].map((id) => ({ tag_id: id, label_type: 'Obstacle', tag: 'trash/recycling can' })),
      { tag_id: 4, label_type: 'CurbRamp', tag: 'narrow' },
    ];
  });

  afterEach(() => menu.hide());

  test('a label gets one button per tag of its type, each toggling its tag', () => {
    menu.show(makeLabel('Obstacle'));

    const buttons = Array.from(ui.tagHolder.querySelectorAll('button'));
    expect(buttons.map((b) => b.dataset.tagId)).toEqual(['1', '2', '3']);

    buttons[2].click();
    expect(menu.getTargetLabel().getProperty('tagIds')).toEqual([3]);
    expect(buttons[2].classList.contains('tag-pill--active')).toBe(true);
  });

  test('writes each edit through label.edit(), which is what files the label for the next submission', () => {
    const label = makeLabel('Obstacle');
    const edit = vi.spyOn(label, 'edit');
    menu.show(label);

    ui.tagHolder.querySelector('button').click();
    expect(edit).toHaveBeenLastCalledWith({ tagIds: [1] });

    ui.radioButtons[1].checked = true;
    ui.radioButtons[1].dispatchEvent(new Event('change'));
    expect(edit).toHaveBeenLastCalledWith({ severity: Number(ui.radioButtons[1].value) });

    ui.textBox.value = 'a bin';
    ui.textBox.dispatchEvent(new Event('change'));
    expect(edit).toHaveBeenLastCalledWith({ description: 'a bin' });
  });

  test('opening a label of another type rebuilds the row for that type', () => {
    menu.show(makeLabel('Obstacle'));
    menu.hide();
    menu.show(makeLabel('CurbRamp'));

    const buttons = Array.from(ui.tagHolder.querySelectorAll('button'));
    expect(buttons.map((b) => b.dataset.tagId)).toEqual(['4']);
  });

  describe('label cards (#6125)', () => {
    /** @returns {HTMLButtonElement} The CurbRamp `narrow` tag button of an open CurbRamp label. */
    const narrowButton = () => ui.tagHolder.querySelector('[data-tag-id="4"]');

    test('a tag with a card gets the card as its hover, right beside the tag, key in its header', () => {
      menu.show(makeLabel('CurbRamp'));
      const button = narrowButton();

      expect(button.hasAttribute('data-ps-tooltip-interactive')).toBe(true);
      expect(button.getAttribute('data-ps-tooltip-placement')).toBe('right');
      expect(button.hasAttribute('data-ps-tooltip-dock')).toBe(false);
      expect(button.getAttribute('data-ps-tooltip-placement')).toBe('right');
      const html = document.createElement('div');
      html.innerHTML = button.getAttribute('data-ps-tooltip-html');
      expect(html.querySelector('.ps-label-card__title').textContent).toBe('Narrow');
      // The letter underlined in the tag's name, which is what the K shortcut rows key on (KeyboardManager).
      expect(html.querySelector('.ps-label-card__key').textContent).toContain('A');
      // The screenshot is never fetched for a tag that has a card.
      expect(getImage).not.toHaveBeenCalledWith(expect.stringContaining('images/examples/tags/4.png'));
    });

    test('a tag without a card keeps today\'s screenshot hover', () => {
      menu.show(makeLabel('Obstacle'));
      const button = ui.tagHolder.querySelector('[data-tag-id="1"]');

      expect(button.hasAttribute('data-ps-tooltip-interactive')).toBe(false);
      expect(getImage).toHaveBeenCalledWith(expect.stringContaining('images/examples/tags/1.png'));
    });

    test('with no card store at all, every tag keeps its screenshot hover', async () => {
      const { ContextMenu } = await loadModules('frontend/js/explore/canvas/ContextMenu.js');
      const bare = new ContextMenu(ui, { isOnboarding: false }, { iconRadius: 17 },
        { canDelete: () => true, getAllLabels: () => [] }, { switching: fakeGate() }, { onMoveStarted: vi.fn() },
        { ratingClicked: vi.fn() }, { ensureLabelSaved: vi.fn() }, fakeTracker());
      bare.labelTags = menu.labelTags;
      bare.show(makeLabel('CurbRamp'));

      expect(narrowButton().hasAttribute('data-ps-tooltip-interactive')).toBe(false);
      bare.hide();
    });

    test('logs the card opening, closing and a link click, filed under the label being edited', () => {
      const label = makeLabel('CurbRamp');
      menu.show(label);
      const button = narrowButton();
      const link = document.createElement('a');
      link.dataset.labelCardLink = 'standard';
      button.dispatchEvent(new CustomEvent('ps-tooltip:shown', { detail: { via: 'hover' } }));
      button.dispatchEvent(new CustomEvent('ps-tooltip:link', { detail: { link } }));
      button.dispatchEvent(new CustomEvent('ps-tooltip:hidden', { detail: { via: 'escape', durationMs: 1234 } }));

      const notes = { kind: 'tag', labelType: 'CurbRamp', tag: 'narrow', size: 'compact', tagId: 4 };
      const cardRows = tracker.push.mock.calls.filter(([action]) => action.startsWith('LabelCard_'));
      expect(cardRows).toEqual([
        ['LabelCard_Open', { ...notes, via: 'hover' }, label],
        ['LabelCard_LinkClick', { ...notes, link: 'standard' }, label],
        ['LabelCard_Close', { ...notes, via: 'escape', durationMs: 1234 }, label],
      ]);
    });

    test('closing the menu closes its card first, so the card\'s close row is filed before the menu\'s', () => {
      const order = [];
      const onHide = (e) => order.push(['ps-tooltip:hide', e.target]);
      // On the page the event bubbles to psTooltip's document listener; the stub menu isn't in the document.
      ui.holder.addEventListener('ps-tooltip:hide', onHide);
      tracker.push.mockImplementation((action) => order.push([action]));
      try {
        menu.show(makeLabel('CurbRamp'));
        order.length = 0;
        menu.hide();
      } finally {
        ui.holder.removeEventListener('ps-tooltip:hide', onHide);
      }
      const hideAt = order.findIndex(([what]) => what === 'ps-tooltip:hide');
      expect(hideAt).toBeGreaterThanOrEqual(0);
      expect(order[hideAt][1].contains(narrowButton())).toBe(true);
      expect(hideAt).toBeLessThan(order.findIndex(([what]) => what === 'ContextMenu_Close'));
    });

    test('cards that arrive while the menu is open go onto its tags, and a late screenshot never replaces one',
      async () => {
        // One picture per call (the tag's, then the severity examples), so the tag's own can be resolved.
        const pictures = new Map();
        getImage.mockImplementation((url) => new Promise((resolve) => { pictures.set(url, resolve); }));
        let release;
        const cards = [makeCard({ tag: 'narrow' })];
        const store = {
          loaded: new Promise((resolve) => { release = resolve; }),
          ready: false,
          tagCard(labelType, tag) {
            return this.ready ? cards.find((c) => c.label_type === labelType && c.tag === tag) ?? null : null;
          },
          labelTypeCard: () => null,
        };
        const { ContextMenu } = await loadModules('frontend/js/explore/canvas/ContextMenu.js');
        const early = new ContextMenu(ui, { isOnboarding: false }, { iconRadius: 17 },
          { canDelete: () => true, getAllLabels: () => [] }, { switching: fakeGate() }, { onMoveStarted: vi.fn() },
          { ratingClicked: vi.fn() }, { ensureLabelSaved: vi.fn() }, fakeTracker(), store);
        early.labelTags = menu.labelTags;
        early.show(makeLabel('CurbRamp'));
        expect(narrowButton().hasAttribute('data-ps-tooltip-interactive')).toBe(false);

        store.ready = true;
        release();
        await new Promise((resolve) => setTimeout(resolve, 0));
        expect(narrowButton().hasAttribute('data-ps-tooltip-interactive')).toBe(true);

        const tagPicture = [...pictures.keys()].find((url) => url.includes('images/examples/tags/4.png'));
        pictures.get(tagPicture)(tagPicture);
        await new Promise((resolve) => setTimeout(resolve, 0));
        expect(narrowButton().getAttribute('data-ps-tooltip-html')).toContain('ps-label-card');
        early.hide();
      });

    test('cards that arrive after the menu closed wait for the next menu', async () => {
      let release;
      let ready = false;
      const store = {
        loaded: new Promise((resolve) => { release = resolve; }),
        tagCard: (labelType, tag) => (ready && tag === 'narrow' ? makeCard({ tag }) : null),
        labelTypeCard: () => null,
      };
      const { ContextMenu } = await loadModules('frontend/js/explore/canvas/ContextMenu.js');
      const early = new ContextMenu(ui, { isOnboarding: false }, { iconRadius: 17 },
        { canDelete: () => true, getAllLabels: () => [] }, { switching: fakeGate() }, { onMoveStarted: vi.fn() },
        { ratingClicked: vi.fn() }, { ensureLabelSaved: vi.fn() }, fakeTracker(), store);
      early.labelTags = menu.labelTags;
      early.show(makeLabel('CurbRamp'));
      early.hide();
      ready = true;
      release();
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(narrowButton().hasAttribute('data-ps-tooltip-interactive')).toBe(false);
    });

    test('with psTooltip on the page, the card\'s close row is filed before the menu\'s (#6148 review 2)', async () => {
      // Load the real psTooltip, keeping its listeners so they can be taken off afterwards.
      const added = [];
      const original = EventTarget.prototype.addEventListener;
      EventTarget.prototype.addEventListener = function (...args) {
        added.push([this, args]);
        return original.apply(this, args);
      };
      let ContextMenu;
      try {
        // One registry, so the menu and psTooltip share the page's util, as they do on the page.
        ({ ContextMenu } = await loadModules('frontend/js/common/psTooltip.js', 'frontend/js/explore/canvas/ContextMenu.js'));
      } finally {
        EventTarget.prototype.addEventListener = original;
      }
      menu.hide();
      tracker = fakeTracker();
      menu = new ContextMenu(ui, { isOnboarding: false }, { iconRadius: 17 },
        { canDelete: () => true, getAllLabels: () => [] }, { switching: fakeGate() }, { onMoveStarted: vi.fn() },
        { ratingClicked: vi.fn() }, { ensureLabelSaved: vi.fn() }, tracker, fakeLabelCards([makeCard({ tag: 'narrow' })]));
      menu.labelTags = [{ tag_id: 4, label_type: 'CurbRamp', tag: 'narrow' }];
      document.body.append(ui.holder);
      try {
        const label = makeLabel('CurbRamp');
        menu.show(label);
        narrowButton().focus(); // Opens the card at once.
        menu.hide();
        const rows = tracker.push.mock.calls.map(([action, notes]) => (action.startsWith('LabelCard_')
          ? `${action}:${notes.via}` : action));
        expect(rows).toContain('LabelCard_Open:focus');
        expect(rows.indexOf('LabelCard_Close:closed')).toBeGreaterThanOrEqual(0);
        expect(rows.indexOf('LabelCard_Close:closed')).toBeLessThan(rows.indexOf('ContextMenu_Close'));
      } finally {
        added.forEach(([target, args]) => target.removeEventListener(...args));
        ui.holder.remove();
        document.getElementById('ps-tooltip')?.remove();
      }
    });

    test('a press inside an open card is not a click outside the menu', () => {
      menu.show(makeLabel('CurbRamp'));
      const card = document.createElement('div');
      card.className = 'ps-tooltip';
      card.innerHTML = '<a href="https://example.org">PROWAG</a>';
      document.body.append(card);
      card.querySelector('a').dispatchEvent(new MouseEvent('mousedown', { bubbles: true }));

      expect(menu.isOpen()).toBe(true);
      card.remove();
    });
  });
});
