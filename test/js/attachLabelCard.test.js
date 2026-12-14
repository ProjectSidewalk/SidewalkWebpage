/**
 * Tests attachLabelCard (frontend/js/common/label-card/attachLabelCard.js, #6125): which notes each kind of card logs.
 */

import { loadModules, mockModule } from './loader.js';
import { makeCard } from './labelCardFixture.js';

mockModule('i18next', () => ({ default: { t: (key) => key } }));

let attachLabelCard;

beforeEach(async () => {
  ({ attachLabelCard } = await loadModules('frontend/js/common/label-card/attachLabelCard.js'));
});

/** @returns {Array<Array>} The rows a card logs when it opens on `trigger`. */
function openRows(card, options = {}) {
  const trigger = document.createElement('button');
  const rows = [];
  attachLabelCard(trigger, card, { ...options, log: (action, notes) => rows.push([action, notes]) });
  trigger.dispatchEvent(new CustomEvent('ps-tooltip:shown', { detail: { via: 'hover' } }));
  return rows;
}

describe('attachLabelCard', () => {
  test('a tag card logs its tag and, when the host gives one, the tag id', () => {
    expect(openRows(makeCard(), { notes: { tagId: 4 } })).toEqual([
      ['LabelCard_Open', { kind: 'tag', labelType: 'CurbRamp', tag: 'narrow', size: 'full', tagId: 4, via: 'hover' }],
    ]);
  });

  test('a reason card logs itself as one, with its reason, not as a label-type card', () => {
    const card = makeCard({ kind: 'validation_reason', tag: null, validation_reason: 'driveway' });
    expect(openRows(card)).toEqual([
      ['LabelCard_Open', { kind: 'reason', labelType: 'CurbRamp', reason: 'driveway', size: 'full', via: 'hover' }],
    ]);
  });

  test('a label-type card logs only its type', () => {
    const card = makeCard({ kind: 'label_type', tag: null });
    expect(openRows(card)).toEqual([
      ['LabelCard_Open', { kind: 'labelType', labelType: 'CurbRamp', size: 'full', via: 'hover' }],
    ]);
  });

  describe('compact cards and the open delay (#6148)', () => {
    /**
     * @param {object} options - attachLabelCard's options.
     * @returns {{trigger: HTMLElement, rows: Array<Array>}} A trigger with the card attached, and the rows it logs.
     */
    const attached = (options) => {
      const trigger = document.createElement('button');
      const rows = [];
      attachLabelCard(trigger, makeCard({ kind: 'label_type', tag: null }), {
        ...options, log: (action, notes) => rows.push([action, notes]),
      });
      return { trigger, rows };
    };

    test('renders the size asked for, and logs it on every row', () => {
      const { trigger, rows } = attached({ size: 'compact' });
      expect(trigger.getAttribute('data-ps-tooltip-html')).toContain('ps-label-card--compact');
      trigger.dispatchEvent(new CustomEvent('ps-tooltip:shown', { detail: { via: 'hover' } }));
      expect(rows[0][1].size).toBe('compact');
    });

    test('hands psTooltip the open delay only when one is given', () => {
      expect(attached({ delayMs: 700 }).trigger.getAttribute('data-ps-tooltip-delay')).toBe('700');
      expect(attached({}).trigger.hasAttribute('data-ps-tooltip-delay')).toBe(false);
    });

    test('logs LabelCard_Expand when the reader opens the compact card\'s disclosure, and nothing on closing it', () => {
      const { trigger, rows } = attached({ size: 'compact' });
      const more = document.createElement('details');
      more.className = 'ps-label-card__more';
      const other = document.createElement('details');
      trigger.dispatchEvent(new CustomEvent('ps-tooltip:toggle', { detail: { details: more, open: true } }));
      trigger.dispatchEvent(new CustomEvent('ps-tooltip:toggle', { detail: { details: more, open: false } }));
      trigger.dispatchEvent(new CustomEvent('ps-tooltip:toggle', { detail: { details: other, open: true } }));
      expect(rows).toEqual([['LabelCard_Expand', { kind: 'labelType', labelType: 'CurbRamp', size: 'compact' }]]);
    });
  });
});
