/**
 * Tests the shared unsaved-changes guard (frontend/js/common/UnsavedChangesGuard.js) that the Settings form arms so
 * edits aren't dropped on the way out of the page (#5226).
 *
 * What matters is that the guard reads a click correctly before it cancels one: a middle-click, a Ctrl-click, a
 * download link, and a jump to an anchor on this same page all leave the page in place, so holding those up would
 * prompt a user who was never leaving. The other half is that the destination survives the prompt — a "save and
 * leave" has to end up where the user clicked.
 *
 * The guard takes its `window` and `document` as options: jsdom's real `window.location` can be neither replaced nor
 * spied on, and where the guard navigates is most of what there is to assert, while `document` has to be fresh per
 * test because a guard's click listener lives for the life of the page and an earlier test's would answer this
 * one's clicks. ConfirmDialog is stubbed too — jsdom has no <dialog>, and the button the user picks is what these
 * tests vary anyway.
 */

import { loadModules, mockModule } from './loader.js';

mockModule('i18next', () => ({ default: { t: (key) => key } }));

/** The ConfirmDialog the guard under test asks; each `setUp` builds one that answers with that test's choice. */
let confirmDialog;
mockModule('frontend/js/common/ConfirmDialog.js', () => ({ ConfirmDialog: confirmDialog }));

const PAGE_URL = 'http://localhost/dashboard/settings';
const OTHER_PAGE = 'http://localhost/dashboard';

/**
 * Stands up a page with one link, one form that leaves the page, and a guard watching for unsaved edits.
 * @param {Object} opts
 * @param {string} opts.choice - The button the user picks in the prompt ('save', 'discard', or 'stay').
 * @param {string} [opts.href] - The link's href.
 * @param {string} [opts.attrs] - Extra attributes on the link (target, download, …).
 * @param {string} [opts.formAttrs] - Extra attributes on the form (method, target).
 * @param {boolean} [opts.saveOk=true] - Whether the simulated save succeeds.
 * @param {boolean} [opts.dirty=true] - Whether the watched form has unsaved edits.
 * @returns {Object} The link, the form's button, the guard, what was recorded, and the window's beforeunload handler.
 */
async function setUp({
  choice = 'stay', href = OTHER_PAGE, attrs = '', formAttrs = 'method="post"', saveOk = true, dirty = true,
} = {}) {
  const record = { prompts: [], navigations: [], logs: [], saves: 0, sent: [] };
  let beforeUnload = null;
  const fakeWindow = {
    addEventListener: (type, handler) => {
      if (type === 'beforeunload') beforeUnload = handler;
    },
    location: {
      href: PAGE_URL,
      origin: 'http://localhost',
      pathname: '/dashboard/settings',
      search: '',
      assign: (url) => record.navigations.push(url),
    },
  };
  confirmDialog = {
    choose: (opts) => {
      record.prompts.push(opts);
      return Promise.resolve(choice);
    },
  };
  const doc = document.implementation.createHTMLDocument();
  const { UnsavedChangesGuard } = await loadModules('frontend/js/common/UnsavedChangesGuard.js');

  doc.body.innerHTML = `<a id="link" href="${href}" ${attrs}>go</a>
    <form id="form" action="/changeLanguage" ${formAttrs}></form>
    <button id="button" type="submit" form="form" name="language" value="es">Español</button>`;
  // jsdom can't send a form; what the guard sends, and with which button, is what there is to assert.
  doc.getElementById('form').requestSubmit = (submitter) => record.sent.push(submitter);
  const guard = new UnsavedChangesGuard({
    win: fakeWindow,
    doc,
    isDirty: () => dirty,
    save: () => {
      record.saves += 1;
      return Promise.resolve(saveOk);
    },
    onChoice: (choice) => record.logs.push(`Click_module=UnsavedSettings_choice=${choice}`),
  });
  return { link: doc.getElementById('link'), button: doc.getElementById('button'), record, beforeUnload, guard };
}

/**
 * Dispatches a click the guard will see, and lets its async handler run to completion.
 * @param {HTMLElement} el - What to click.
 * @param {Object} [init] - MouseEvent fields (button, ctrlKey, …).
 * @returns {Promise<boolean>} Whether the click's default action survived, i.e. the browser would have navigated.
 */
async function click(el, init = {}) {
  const event = new MouseEvent('click', { bubbles: true, cancelable: true, button: 0, ...init });
  el.dispatchEvent(event);
  await new Promise((resolve) => setTimeout(resolve, 0));
  return !event.defaultPrevented;
}

/**
 * Submits the page's form from its button, and lets the guard's async handler run to completion.
 * @param {HTMLButtonElement} button - The button pressed.
 * @param {boolean} [handledByPage=false] - Whether the page's own handler sends the form itself, cancelling it.
 * @returns {Promise<boolean>} Whether the submit's default action survived, i.e. the browser would have sent it.
 */
async function submit(button, handledByPage = false) {
  const event = new Event('submit', { bubbles: true, cancelable: true });
  Object.defineProperty(event, 'submitter', { value: button });
  if (handledByPage) button.form.addEventListener('submit', (e) => e.preventDefault());
  button.form.dispatchEvent(event);
  await new Promise((resolve) => setTimeout(resolve, 0));
  return !event.defaultPrevented;
}

describe('UnsavedChangesGuard', () => {
  it('saves and then follows the link the user clicked', async () => {
    const { link, record } = await setUp({ choice: 'save' });

    expect(await click(link)).toBe(false); // The click itself is cancelled...
    expect(record.saves).toBe(1);
    expect(record.navigations).toEqual([OTHER_PAGE]); // ...and replayed once the save lands.
  });

  it('follows the link without saving when the user discards', async () => {
    const { link, record } = await setUp({ choice: 'discard' });

    await click(link);
    expect(record.saves).toBe(0);
    expect(record.navigations).toEqual([OTHER_PAGE]);
  });

  it('stays put when the user cancels', async () => {
    const { link, record } = await setUp({ choice: 'stay' });

    await click(link);
    expect(record.navigations).toEqual([]);
  });

  it('stays put when a save the user asked for fails, so the error is in front of them', async () => {
    const { link, record } = await setUp({ choice: 'save', saveOk: false });

    await click(link);
    expect(record.saves).toBe(1);
    expect(record.navigations).toEqual([]);
  });

  it('logs which way the user answered', async () => {
    const { link, record } = await setUp({ choice: 'discard' });

    await click(link);
    expect(record.logs).toEqual(['Click_module=UnsavedSettings_choice=discard']);
  });

  it.each([
    ['a modified click that opens a new tab', {}, { ctrlKey: true }],
    ['a middle click', {}, { button: 1 }],
    ['a link that opens in a new tab', { attrs: 'target="_blank"' }, {}],
    ['a download link', { attrs: 'download' }, {}],
    ['a jump to an anchor on this page', { href: '/dashboard/settings#privacy' }, {}],
    ['a mailto: link', { href: 'mailto:someone@example.test' }, {}],
  ])('leaves %s alone', async (_label, linkOpts, clickOpts) => {
    const { link, record } = await setUp(linkOpts);

    expect(await click(link, clickOpts)).toBe(true);
    expect(record.prompts).toHaveLength(0);
  });

  it('saves and then sends a form that leaves the page, with the button that was pressed', async () => {
    const { button, record } = await setUp({ choice: 'save' });

    expect(await submit(button)).toBe(false); // The submit itself is cancelled...
    expect(record.saves).toBe(1);
    expect(record.sent).toEqual([button]); // ...and sent again once the save lands, with the language it carried.
    expect(await submit(button)).toBe(true); // That second submit is the guard's own, so it goes through.
    expect(record.prompts).toHaveLength(1);
  });

  it('keeps the form from leaving when the user cancels', async () => {
    const { button, record } = await setUp({ choice: 'stay' });

    expect(await submit(button)).toBe(false);
    expect(record.sent).toEqual([]);
    expect(record.logs).toEqual(['Click_module=UnsavedSettings_choice=stay']);
  });

  it.each([
    ['a form the page sends itself', {}, true],
    ['a dialog\'s own form', { formAttrs: 'method="dialog"' }, false],
    ['a form that opens in a new tab', { formAttrs: 'method="post" target="_blank"' }, false],
    ['any form when nothing is unsaved', { dirty: false }, false],
  ])('leaves %s alone', async (_label, opts, handledByPage) => {
    const { button, record } = await setUp(opts);

    await submit(button, handledByPage);
    expect(record.prompts).toHaveLength(0);
    expect(record.sent).toEqual([]);
  });

  it('does not prompt when there is nothing unsaved', async () => {
    const { link, record } = await setUp({ dirty: false });

    expect(await click(link)).toBe(true);
    expect(record.prompts).toHaveLength(0);
  });

  it('lets a page that navigates on its own leave at once when nothing is unsaved', async () => {
    const { guard, record } = await setUp({ dirty: false });

    expect(await guard.allowLeave()).toBe(true);
    expect(record.prompts).toHaveLength(0);
  });

  it('warns on a refresh or a tab close only while there are unsaved edits', async () => {
    const dirtyEvent = { preventDefault: vi.fn() };
    (await setUp()).beforeUnload(dirtyEvent);
    expect(dirtyEvent.preventDefault).toHaveBeenCalled();

    const cleanEvent = { preventDefault: vi.fn() };
    (await setUp({ dirty: false })).beforeUnload(cleanEvent);
    expect(cleanEvent.preventDefault).not.toHaveBeenCalled();
  });

  it('does not warn again while it is doing the navigating itself', async () => {
    const { link, beforeUnload } = await setUp({ choice: 'discard' });
    await click(link);

    const event = { preventDefault: vi.fn() };
    beforeUnload(event);
    expect(event.preventDefault).not.toHaveBeenCalled();
  });
});
