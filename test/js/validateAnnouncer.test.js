/**
 * Tests for ValidateAnnouncer (frontend/js/validate/status/ValidateAnnouncer.js), what Validate says to a screen reader
 * as labels and missions change (#4235): when it speaks, which the gate and the label loads decide, and what it says.
 */

import { loadModules, mockModule, useUtil } from './loader.js';

/** What the faked i18next answers for a key, where the echoed key won't do. */
let translations = {};
mockModule('i18next', () => ({ default: {
  // Echo the key plus any interpolation, so assertions can name what a part was filled with.
  t: (key, opts) => translations[key] ?? (opts ? `${key}|${JSON.stringify(opts)}` : key),
} }));

const { Gate, ValidateAnnouncer } = await loadModules(
  'frontend/js/common/Gate.js', 'frontend/js/validate/status/ValidateAnnouncer.js',
);

const TITLE = /^validate:mission-start-tutorial\.mst-instruction-2\|\{"nLabels":3,/;
const QUESTION = 'validate:top-ui.title.curb-ramp';

/** @returns {string} The announcer's position part for the k-th of three labels. */
const position = (k) => `common:list-position|{"k":${k},"n":3}`;

/** @returns {Record<string, any>} A mission with the properties the announcer reads, settable as `props`. */
function makeMission(props = {}) {
  const all = { labelType: 'CurbRamp', labelsValidated: 3, labelsProgress: 0, ...props };
  return { props: all, getProperty: (key) => all[key] };
}

describe('ValidateAnnouncer', () => {
  let gate;
  let mission;
  let card; // What the label card shows for the label on screen.
  let region;
  let announcer;
  let showLabel;
  let setLoading;
  let redrawCard;

  beforeEach(() => {
    vi.useFakeTimers();
    useUtil();
    translations = {};
    document.body.innerHTML = '<div id="svv-announcer"></div>';
    region = document.getElementById('svv-announcer');
    gate = new Gate();
    mission = makeMission();
    card = { labelType: 'CurbRamp', severity: null, tagNames: [], description: null, aiGenerated: false };

    const labelContainer = {
      onLabelShown: (listener) => { showLabel = () => listener({}); },
      onLoadingChange: (listener) => { setLoading = listener; },
      getCurrentLabel: () => ({}),
    };
    announcer = new ValidateAnnouncer(
      region, gate, labelContainer, { getCurrentMission: () => mission }, {
        describe: () => card,
        onRendered: (listener) => { redrawCard = listener; },
      },
    );
  });

  afterEach(() => {
    vi.useRealTimers();
    document.body.innerHTML = '';
  });

  /** @returns {string[]} The parts the region holds. */
  const spoken = () => [...region.children].map((part) => part.textContent);

  /** Lets a write that was asked for land. */
  const settle = () => vi.advanceTimersByTime(ValidateAnnouncer.DELAY_MS);

  describe('when it speaks', () => {
    test('speaks the label only once the gate opens', () => {
      gate.hold('tutorial');
      showLabel();
      settle();
      expect(spoken()).toEqual([]);

      gate.release('tutorial');
      settle();

      expect(spoken()).toEqual([expect.stringMatching(TITLE), QUESTION, position(1)]);
    });

    // Desktop's first label: nothing holds the gate as it is shown, and the tutorial takes it straight after.
    test('keeps the label when the gate shuts within the delay', () => {
      showLabel();
      gate.hold('tutorial');
      settle();
      expect(spoken()).toEqual([]);

      gate.release('tutorial');
      settle();

      expect(spoken()).toContain(QUESTION);
    });

    test('a gate that opens with no new label to describe says nothing', () => {
      showLabel();
      settle();
      region.replaceChildren();

      gate.hold('sign-in');
      gate.release('sign-in');
      settle();

      expect(spoken()).toEqual([]);
    });

    test('the region stays empty for the delay before either kind of write', () => {
      showLabel();
      vi.advanceTimersByTime(99);
      expect(spoken()).toEqual([]);
      vi.advanceTimersByTime(1);
      expect(spoken()).toContain(QUESTION);

      announcer.say(['Great Job!']);
      vi.advanceTimersByTime(99);
      expect(spoken()).toEqual([]);
      vi.advanceTimersByTime(1);
      expect(spoken()).toEqual(['Great Job!']);
    });

    test('a new load cancels the waiting label and clears the spoken one', () => {
      showLabel();
      setLoading(true);
      settle();
      expect(spoken()).toEqual([]);

      showLabel();
      settle();
      expect(spoken()).toContain(QUESTION);

      setLoading(true);
      expect(spoken()).toEqual([]);
    });

    test('a label a new load passed over is not spoken when the gate next opens', () => {
      gate.hold('loading');
      showLabel();
      setLoading(true);

      gate.release('loading');
      settle();

      expect(spoken()).toEqual([]);
    });

    test('the end of a load neither clears nor cancels', () => {
      showLabel();
      setLoading(false);
      settle();

      expect(spoken()).toContain(QUESTION);
    });

    test('a new load leaves a status alone, pending or written', () => {
      announcer.say(['Great Job!']);
      setLoading(true);
      settle();
      expect(spoken()).toEqual(['Great Job!']);

      setLoading(true);
      expect(spoken()).toEqual(['Great Job!']);
    });

    // The end of a mission: its last label has been spoken, and the next mission's first label loads behind the screen.
    test('a status that replaced a spoken label outlasts the next load', () => {
      showLabel();
      settle();
      gate.hold('mission-complete');
      announcer.say(['Great Job!']);
      settle();

      setLoading(true);

      expect(spoken()).toEqual(['Great Job!']);
    });

    test('only the last of two writes asked for together lands', () => {
      const writes = [];
      const replaceChildren = region.replaceChildren.bind(region);
      region.replaceChildren = (...parts) => {
        if (parts.length > 0) writes.push(parts[0].textContent);
        replaceChildren(...parts);
      };
      const askTwice = (first, second) => {
        writes.length = 0;
        first();
        vi.advanceTimersByTime(50);
        second();
        vi.advanceTimersByTime(200);
        return writes;
      };
      const sayFirst = () => announcer.say(['First']);

      expect(askTwice(sayFirst, () => announcer.say(['Second']))).toEqual(['Second']);
      expect(askTwice(showLabel, sayFirst)).toEqual(['First']);
      // A label's first part is the mission's title, and once that has been said, the question.
      expect(askTwice(sayFirst, showLabel)).toEqual([expect.stringMatching(TITLE)]);
      expect(askTwice(showLabel, showLabel)).toEqual([QUESTION]);
    });

    // Said again, it would only repeat the control that made the edit; left alone, it would contradict the card.
    test('a label edited after it was spoken is taken back, and a card redrawn as it was is not', () => {
      showLabel();
      settle();
      redrawCard();
      expect(spoken()).toContain(QUESTION);

      card = { ...card, labelType: 'Obstacle' };
      redrawCard();

      expect(spoken()).toEqual([]);
    });

    test('a label edited before it is spoken is still spoken, as edited', () => {
      showLabel();
      vi.advanceTimersByTime(50);
      card = { ...card, labelType: 'Obstacle' };
      redrawCard();
      vi.advanceTimersByTime(50);

      expect(spoken()).toContain('common:obstacle');
    });

    test('a card redrawn under a status leaves the status', () => {
      announcer.say(['Great Job!']);
      settle();

      redrawCard();

      expect(spoken()).toEqual(['Great Job!']);
    });

    test('a status is written whatever the gate, and the waiting label after the gate opens', () => {
      gate.hold('mission-complete');
      announcer.say(['Great Job!', 'You validated 3 labels.']);
      expect(spoken()).toEqual([]);
      settle();
      expect(spoken()).toEqual(['Great Job!', 'You validated 3 labels.']);

      showLabel();
      settle();
      expect(spoken()).toEqual(['Great Job!', 'You validated 3 labels.']);

      gate.release('mission-complete');
      // Emptied first, so that text which happens to repeat is still a change.
      expect(spoken()).toEqual([]);
      settle();
      expect(spoken()).toContain(QUESTION);
    });
  });

  describe('what it says', () => {
    /** @returns {string[]} The parts spoken for a label shown now. */
    function announce() {
      showLabel();
      settle();
      return spoken();
    }

    // An undo rolls the mission back only after the label it goes back to is shown.
    test('reads progress when it speaks, not when the label is shown', () => {
      mission.props.labelsProgress = 2;
      showLabel();
      mission.props.labelsProgress = 1;
      settle();

      expect(spoken()).toContain(position(2));
    });

    test('a mission nobody has started is on its first label', () => {
      mission.props.labelsProgress = null;

      expect(announce()).toContain(position(1));
    });

    test('names the mission once', () => {
      const title = expect.stringMatching(TITLE);
      expect(announce()).toContainEqual(title);
      expect(announce()).not.toContainEqual(title);

      mission = makeMission({ labelType: 'Obstacle' });
      card.labelType = 'Obstacle';

      expect(announce()).toEqual([title, 'validate:top-ui.title.obstacle', position(1)]);
      expect(announce()).not.toContainEqual(title);
    });

    test('a mission whose first label was never spoken is still named on the next', () => {
      showLabel();
      setLoading(true);

      expect(announce()).toContainEqual(expect.stringMatching(TITLE));
    });

    test('adds the rating, the AI note, the tags and the description, in that order', () => {
      Object.assign(card, {
        severity: 1, aiGenerated: true, tagNames: ['narrow', 'steep'], description: 'By the <b>bank</b>',
      });

      expect(announce().slice(2)).toEqual([
        position(1), 'common:quality: common:good', 'common:ai-generated-label', 'common:tags: narrow, steep',
        'common:description: By the <b>bank</b>',
      ]);
      expect(region.querySelector('b')).toBeNull(); // The labeler's text stays text.
    });

    test('leaves out what a label does not have', () => {
      card.description = '  ';

      expect(announce()).toEqual([expect.stringMatching(TITLE), QUESTION, position(1)]);
    });

    test('names a picked type that differs from the mission’s', () => {
      Object.assign(card, { labelType: 'Obstacle', severity: 3 });

      expect(announce().slice(1)).toEqual(
        [QUESTION, position(1), 'common:obstacle', 'common:severity: common:high'],
      );
    });

    test('strips the question’s markup, and soft hyphens from everything', () => {
      translations[QUESTION] = 'Ist das eine <b>Trottoir\u00ADabsenkung</b>?';
      card.description = ' Rand\u00ADstein\n';

      const parts = announce();

      expect(parts).toContain('Ist das eine Trottoirabsenkung?');
      expect(parts).toContain('common:description: Randstein');
    });
  });
});
