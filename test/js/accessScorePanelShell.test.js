/**
 * Tests for AccessScorePanelShell (frontend/js/access-score/AccessScorePanelShell.js, #6152): the AccessScore panel's
 * frame. It shows and hides the panel, pads the map's right edge by its width and publishes that width, takes no
 * padding on a narrow window, lets the view spend Escape before it closes, never closes on the Escape a showing
 * psTooltip card takes, logs the open only from closed, and releases a view once when another claims it. Its "i"
 * buttons (#6230) are named "More information" and carry their explanation as a pinnable psTooltip card, which
 * psTooltip ties to the button as its description.
 */

import {loadModules, mockModule} from './loader.js';

/** The panel's markup, with the ids the shell reads (mirrors app/views/apps/accessScore.scala.html). */
const PANEL_HTML = `
  <div id="acs-map-holder">
    <aside id="acs-panel" class="acs-panel" aria-labelledby="acs-panel-title" hidden>
      <div class="acs-panel__head">
        <p class="acs-panel__eyebrow" id="acs-panel-eyebrow" hidden></p>
        <h2 class="acs-panel__title" id="acs-panel-title" tabindex="-1"></h2>
        <p class="acs-panel__meta" id="acs-panel-meta"></p>
        <div class="acs-panel__actions" id="acs-panel-actions"></div>
        <button type="button" id="acs-panel-close" class="acs-panel__close" aria-label="Close"></button>
      </div>
      <p class="sr-only" id="acs-panel-status" role="status"></p>
      <div class="acs-panel__body" id="acs-panel-body"></div>
    </aside>
  </div>`;

describe('AccessScorePanelShell', () => {
  let AccessScorePanelShell;
  let root;
  let map;
  let canvas;
  let onClose;
  let log;
  let originalMatchMedia;

  beforeAll(async () => {
    // Echoes the key, so the "i" button's name shows which string it is.
    mockModule('i18next', () => ({default: {t: (key) => key}}));
    ({AccessScorePanelShell} = await loadModules('frontend/js/access-score/AccessScorePanelShell.js'));
  });

  beforeEach(() => {
    originalMatchMedia = window.matchMedia;
    document.body.innerHTML = PANEL_HTML;
    root = document.getElementById('acs-panel');
    // jsdom lays nothing out; the shell reads the panel's width for the map's padding.
    Object.defineProperty(root, 'offsetWidth', {value: 400, configurable: true});
    // The map's canvas is focusable, as MapLibre's is: where focus goes when the panel closes under it.
    canvas = document.createElement('div');
    canvas.tabIndex = 0;
    document.body.appendChild(canvas);
    map = {
      getPadding: () => ({left: 0, top: 0, right: 0, bottom: 0}),
      easeTo: vi.fn(),
      getContainer: () => ({clientWidth: 1000}),
      project: vi.fn(() => ({x: 100, y: 100})),
      getCanvas: () => canvas,
    };
    onClose = vi.fn();
    log = vi.fn();
  });

  afterEach(() => {
    window.matchMedia = originalMatchMedia;
  });

  const makeShell = () => new AccessScorePanelShell(root, {map, onClose, log});
  const holderVar = (name) => document.getElementById('acs-map-holder').style.getPropertyValue(name);
  const escape = () => root.dispatchEvent(new KeyboardEvent('keydown', {key: 'Escape', bubbles: true}));
  const view = (extra = {}) => ({release: vi.fn(), ...extra});

  test('starts hidden and inert; show pads the map, publishes the width, focuses the title and logs the open', () => {
    const shell = makeShell();
    expect(root.hidden).toBe(true);
    expect(root.inert).toBe(true);
    expect(shell.open).toBe(false);

    shell.claim(view());
    shell.show();
    expect(shell.open).toBe(true);
    expect(root.getAttribute('aria-hidden')).toBe('false');
    expect(map.easeTo).toHaveBeenCalledWith(expect.objectContaining({padding: expect.objectContaining({right: 400})}));
    expect(holderVar('--acs-panel-width')).toBe('400px');
    expect(holderVar('--map-inset-right')).toBe('400px');
    expect(document.activeElement).toBe(document.getElementById('acs-panel-title'));
    expect(log).toHaveBeenCalledWith('Panel', 'open');
  });

  test('a show with focus false leaves focus inside the open panel where it is, but an opening still takes it', () => {
    const shell = makeShell();
    const control = document.createElement('button');
    shell.els.body.appendChild(control);
    shell.claim(view());
    shell.show({focus: false});
    // From closed there is nothing inside to keep focus on: the title takes it.
    expect(document.activeElement).toBe(shell.els.title);
    control.focus();
    shell.show({focus: false});
    expect(document.activeElement).toBe(control);
    shell.show();
    expect(document.activeElement).toBe(shell.els.title);
  });

  test('a selection a link carried in moves no focus and logs nothing', () => {
    const shell = makeShell();
    shell.claim(view());
    shell.show({fromUrl: true});
    expect(shell.open).toBe(true);
    expect(document.activeElement).not.toBe(document.getElementById('acs-panel-title'));
    expect(log).not.toHaveBeenCalled();
  });

  test('on a narrow window the panel covers the map and takes no padding, but still publishes its width', () => {
    window.matchMedia = vi.fn((query) => ({matches: query === AccessScorePanelShell.NARROW_QUERY,
      addEventListener: vi.fn()}));
    const shell = makeShell();
    shell.claim(view());
    shell.show();
    expect(holderVar('--acs-panel-width')).toBe('400px');
    expect(holderVar('--map-inset-right')).toBe('0px');
    expect(map.easeTo).not.toHaveBeenCalled();
  });

  test('a point the panel would cover is brought into the part of the map left visible', () => {
    map.project.mockReturnValue({x: 800, y: 100});
    const shell = makeShell();
    shell.claim(view());
    const reveal = {lng: -74, lat: 40.8};
    shell.show({reveal});
    expect(map.easeTo).toHaveBeenCalledWith(expect.objectContaining({center: reveal}));
  });

  test('Escape goes to the view first; only an Escape the view does not spend closes the panel', () => {
    const shell = makeShell();
    let spend = true;
    shell.claim(view({onEscape: () => spend}));
    shell.show();
    escape();
    expect(onClose).not.toHaveBeenCalled();
    spend = false;
    escape();
    expect(onClose).toHaveBeenCalledWith('escape');
    expect(log).toHaveBeenCalledWith('PanelClose', 'escape');
    document.getElementById('acs-panel-close').click();
    expect(onClose).toHaveBeenCalledWith('button');
    expect(log).toHaveBeenCalledWith('PanelClose', 'button');
  });

  test('a reader close while hidden is nothing', () => {
    makeShell();
    escape();
    document.getElementById('acs-panel-close').click();
    expect(onClose).not.toHaveBeenCalled();
    expect(log).not.toHaveBeenCalled();
  });

  test('another view claiming the shell releases the first once, keeps the padding and logs no second open', () => {
    const shell = makeShell();
    const first = view();
    const second = view();
    shell.claim(first);
    shell.show();
    map.easeTo.mockClear();
    log.mockClear();

    shell.claim(first);
    expect(first.release).not.toHaveBeenCalled();
    shell.claim(second);
    shell.show();
    expect(first.release).toHaveBeenCalledTimes(1);
    expect(second.release).not.toHaveBeenCalled();
    expect(shell.view).toBe(second);
    expect(shell.open).toBe(true);
    expect(map.easeTo).not.toHaveBeenCalled();
    expect(log).not.toHaveBeenCalledWith('Panel', 'open');
  });

  test('a claim by another view, and a close, put back the head a view filled: eyebrow, status and kind', () => {
    const shell = makeShell();
    /** What the neighborhood view writes into the head's optional parts. */
    const fillHead = () => {
      shell.els.eyebrow.textContent = 'Neighborhood';
      shell.els.eyebrow.hidden = false;
      shell.els.status.textContent = 'Best: score 67.9';
      root.dataset.acsKind = 'region';
    };
    const head = () => [shell.els.eyebrow.textContent, shell.els.eyebrow.hidden, shell.els.status.textContent,
      root.dataset.acsKind];
    const cleared = ['', true, '', undefined];
    shell.claim(view());
    fillHead();
    shell.show();
    shell.claim(view());
    expect(head()).toEqual(cleared);
    fillHead();
    shell.close();
    expect(head()).toEqual(cleared);
  });

  test('close releases the view, empties the panel, gives back the right edge and returns focus to the map', () => {
    const shell = makeShell();
    const only = view();
    shell.claim(only);
    shell.els.body.innerHTML = '<p>body</p>';
    shell.els.actions.innerHTML = '<a>hop</a>';
    shell.show();
    map.easeTo.mockClear();

    shell.close();
    expect(only.release).toHaveBeenCalledTimes(1);
    expect(shell.view).toBeNull();
    expect(root.hidden).toBe(true);
    expect(root.inert).toBe(true);
    expect(shell.els.body.innerHTML).toBe('');
    expect(shell.els.actions.innerHTML).toBe('');
    expect(map.easeTo).toHaveBeenCalledWith(expect.objectContaining({padding: expect.objectContaining({right: 0})}));
    expect(holderVar('--acs-panel-width')).toBe('0px');
    expect(holderVar('--map-inset-right')).toBe('0px');
    expect(document.activeElement).toBe(canvas);

    // Closing again is nothing: no second release.
    shell.close();
    expect(only.release).toHaveBeenCalledTimes(1);
  });

  test('close returns focus to the opener, else each fallback in turn, else the map (#6152)', () => {
    const opener = document.createElement('button');
    const row = document.createElement('button');
    const toggle = document.createElement('button');
    document.body.append(opener, row, toggle);
    let fallbacks = [row, toggle];
    const shell = new AccessScorePanelShell(root, {map, onClose, log, focusFallbacks: () => fallbacks});
    const openFrom = (el) => {
      el.focus();
      shell.claim(view());
      shell.show();
      expect(document.activeElement).toBe(document.getElementById('acs-panel-title'));
    };

    openFrom(opener);
    // A change of view while open keeps the first opener.
    shell.claim(view());
    shell.show();
    shell.close();
    expect(document.activeElement).toBe(opener);

    // The opener gone: the first fallback.
    openFrom(opener);
    opener.remove();
    shell.close();
    expect(document.activeElement).toBe(row);

    // The opener inside something inert (a folded dock): focus would land nowhere a reader can reach.
    const inert = document.createElement('div');
    inert.inert = true;
    inert.setAttribute('inert', '');
    document.body.appendChild(inert);
    inert.appendChild(opener);
    openFrom(opener);
    shell.close();
    expect(document.activeElement).toBe(row);
    inert.remove();

    // The opener and the row both hidden: the next fallback.
    document.body.appendChild(opener);
    openFrom(opener);
    opener.hidden = true;
    row.hidden = true;
    shell.close();
    expect(document.activeElement).toBe(toggle);

    // Nothing left: the map.
    toggle.focus();
    shell.claim(view());
    shell.show();
    toggle.remove();
    fallbacks = [null];
    shell.close();
    expect(document.activeElement).toBe(canvas);

    // A link's selection had no opener, and a close with focus outside the panel moves nothing.
    row.hidden = false;
    fallbacks = [row];
    shell.claim(view());
    shell.show({fromUrl: true});
    shell.els.title.focus();
    shell.close();
    expect(document.activeElement).toBe(row);
    shell.claim(view());
    shell.show();
    canvas.focus();
    shell.close();
    expect(document.activeElement).toBe(canvas);
  });

  test('Escape with an explanation showing never closes the panel, but still reaches the view (#6230)', () => {
    let spend = true;
    const onEscape = vi.fn(() => spend);
    const shell = makeShell();
    shell.claim(view({onEscape}));
    shell.show();
    // psTooltip's card, as it is while showing: the guard reads the page, not psTooltip's state.
    const tip = document.createElement('div');
    tip.className = 'ps-tooltip ps-tooltip--visible';
    document.body.append(tip);
    // A crossing's dot carries both a psTooltip hint and the street panel's crossing card, so one press closes both.
    escape();
    expect(onEscape).toHaveBeenCalledTimes(1);
    expect(onClose).not.toHaveBeenCalled();
    // With nothing of the view's to close, the press is the card's alone and the panel stays.
    spend = false;
    escape();
    expect(onClose).not.toHaveBeenCalled();
    // Once the card is gone, the next Escape is the panel's again.
    tip.remove();
    escape();
    expect(onClose).toHaveBeenCalledWith('escape');
  });

  test('the "i" is named "More information", and its explanation goes only into the card, escaped', () => {
    const holder = document.createElement('div');
    // The quote would end the attribute early if the text went in unescaped.
    const help = 'Scores "blocks" <b>and</b> & crossings';
    holder.innerHTML = AccessScorePanelShell.infoHtml(help);
    const button = holder.querySelector('.acs-info');
    expect(button.getAttribute('aria-label')).toBe('common:more-information');
    expect(button.getAttribute('data-ps-tooltip')).toBe(help);
    expect(button.querySelector('b')).toBeNull();
  });

  test('the "i" is a psTooltip trigger that pins, so a tap, a click or Enter reaches the explanation', () => {
    const holder = document.createElement('div');
    holder.innerHTML = AccessScorePanelShell.infoHtml('Why');
    const button = holder.querySelector('.acs-info');
    // A pinnable trigger can't be a native button: its own click action would fight the pin (psTooltip.js).
    expect(button.tagName).toBe('SPAN');
    expect(button.getAttribute('role')).toBe('button');
    expect(button.getAttribute('tabindex')).toBe('0');
    expect(button.getAttribute('aria-haspopup')).toBe('dialog');
    // psTooltip keeps it in step once pinned; before then it has to say closed.
    expect(button.getAttribute('aria-expanded')).toBe('false');
    expect(button.hasAttribute('data-ps-tooltip-pinnable')).toBe(true);
  });
});

describe('AccessScorePanelShell.infoHtml with psTooltip', () => {
  let AccessScorePanelShell;
  let unload;

  beforeEach(async () => {
    mockModule('i18next', () => ({default: {t: (key) => key}}));
    // psTooltip wires its listeners on the document at load; record them so each test can take its set back off.
    const added = [];
    // Set before the load, so a load that throws still leaves afterEach a teardown for what it did add.
    unload = () => added.forEach(([target, args]) => target.removeEventListener(...args));
    const original = EventTarget.prototype.addEventListener;
    EventTarget.prototype.addEventListener = function (...args) {
      added.push([this, args]);
      return original.apply(this, args);
    };
    try {
      ({AccessScorePanelShell} = await loadModules('frontend/js/common/psTooltip.js',
        'frontend/js/access-score/AccessScorePanelShell.js'));
    } finally {
      EventTarget.prototype.addEventListener = original;
    }
    document.body.innerHTML = '';
  });

  afterEach(() => {
    document.dispatchEvent(new KeyboardEvent('keydown', {key: 'Escape', bubbles: true}));
    unload();
    document.body.innerHTML = '';
  });

  test('focus shows the explanation as the button\'s description, not as its name', () => {
    document.body.innerHTML = AccessScorePanelShell.infoHtml('Scores blocks and crossings');
    const button = document.querySelector('.acs-info');
    button.dispatchEvent(new FocusEvent('focusin', {bubbles: true}));
    const described = button.getAttribute('aria-describedby');
    expect(described).toBe('ps-tooltip');
    expect(document.getElementById(described).textContent).toBe('Scores blocks and crossings');
    expect(button.getAttribute('aria-label')).toBe('common:more-information');
  });
});
