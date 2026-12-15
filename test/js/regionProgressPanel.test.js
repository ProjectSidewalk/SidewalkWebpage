/**
 * Tests for the Progress view's sidebar panel (frontend/js/ps-map/RegionProgressPanel.js, #6150): the list of
 * neighborhoods that need help, the "Show progress for" choice over it, "Show all" and the box that then scrolls, the
 * "Find a neighborhood" field of a big city, and what it reports to its host.
 */

import { loadModules, useUtil } from './loader.js';
import { region, regionProps, sidebarHtml, stubI18n } from './support/regionProgressHarness.js';

describe('RegionProgressPanel', () => {
  let RegionProgressPanel;
  let calls;

  beforeEach(async () => {
    stubI18n();
    useUtil({ isMetric: () => true, longDistanceToString: (km) => `${km.toFixed(1)} km`, distanceToString: (m) => `${m} m` });
    ({ RegionProgressPanel } = await loadModules('frontend/js/ps-map/RegionProgressPanel.js'));
    document.body.innerHTML = sidebarHtml({ view: 'progress' });
    calls = { select: [], hover: [], showAll: [], announce: [], measure: [] };
  });

  /**
   * Builds the panel over the fixture markup.
   * @param {object} [options] - Overrides for the constructor's options.
   * @returns {object} The panel.
   */
  function build(options = {}) {
    return new RegionProgressPanel(document.querySelector('.ps-region-progress'), {
      regions: regionProps(),
      onSelect: (id, how) => calls.select.push([id, how]),
      onHover: (id) => calls.hover.push(id),
      onShowAll: (expanded) => calls.showAll.push(expanded),
      announce: (message) => calls.announce.push(message),
      onMeasure: (measure) => calls.measure.push(measure),
      ...options,
    });
  }

  const rows = () => [...document.querySelectorAll('.ps-region-progress__row')];
  const names = () => rows().map((row) => row.querySelector('.ps-region-progress__name').textContent);
  const more = () => document.querySelector('.ps-region-progress__more');
  const note = () => document.querySelector('.ps-region-progress__note').textContent;
  const seeCurrent = () => document.querySelector('.ps-region-progress__see-current');
  /** Twelve neighborhoods, each a little further along than the last. */
  const many = () => Array.from({ length: 12 }, (_, i) => region(i + 1, `Area ${String(i).padStart(2, '0')}`, i / 20));

  it('lists what is left to explore, least explored first, every row the same kind', () => {
    build();
    // Phelps Park is explored, half of it on older imagery: not this measure's business.
    expect(names()).toEqual(['Argonne Park', 'Cedar Lane']);
    expect(rows().every((row) => row.querySelector('.ps-region-progress__track'))).toBe(true);
    expect(note()).toBe('progress-pick');
    expect(seeCurrent().hidden).toBe(true);
  });

  describe('"Show progress for"', () => {
    const group = () => document.querySelector('.ps-region-progress > fieldset');
    const radios = () => [...group().querySelectorAll('input[type="radio"]')];
    const labelOf = (radio) => group().querySelector(`label[for="${radio.id}"]`);

    it('is a named group of two radios at the top of the panel, all explored streets chosen', () => {
      build();
      expect(group()).toBe(document.querySelector('.ps-region-progress').firstElementChild);
      expect(group().querySelector('legend').textContent).toBe('progress-measure-legend');
      expect(radios().map((radio) => [radio.value, radio.checked, labelOf(radio).textContent])).toEqual([
        ['explored', true, 'progress-measure-explored'], ['current', false, 'progress-measure-current'],
      ]);
      // One name, so they are one group to the arrow keys and to a screen reader.
      expect(new Set(radios().map((radio) => radio.name)).size).toBe(1);
    });

    it('explains each option beside it, outside the label it would otherwise choose', () => {
      build();
      const info = [...group().querySelectorAll('.info-button')];
      expect(info.map((button) => button.parentElement)).toEqual(radios().map((radio) => radio.parentElement));
      expect(info.map((button) => button.getAttribute('data-ps-tooltip')))
        .toEqual(['progress-explored-info', 'progress-current-info']);
      for (const button of info) {
        expect(button.closest('label')).toBeNull();
        expect(button.getAttribute('data-ps-tooltip-placement')).toBe('right');
        button.click();
      }
      expect(calls.measure).toEqual([]);
    });

    it('tells its host what was chosen, and leaves the list for the host to recount', () => {
      build();
      radios()[1].click();
      expect(calls.measure).toEqual(['current']);
      expect(names()).toEqual(['Argonne Park', 'Cedar Lane']);
      radios()[0].click();
      expect(calls.measure).toEqual(['current', 'explored']);
    });

    it('shows the measure it is given, at the start and after', () => {
      const panel = build({ measure: 'current' });
      expect(radios().map((radio) => radio.checked)).toEqual([false, true]);
      panel.setMeasure('explored');
      expect(radios().map((radio) => radio.checked)).toEqual([true, false]);
      panel.setMeasure('current');
      expect(radios().map((radio) => radio.checked)).toEqual([false, true]);
      expect(calls.measure).toEqual([]);
    });
  });

  it('gives a neighborhood to explore a bar, a percent and a full accessible name', () => {
    build();
    const cedar = rows()[1];
    expect(cedar.querySelector('.ps-region-progress__fill').style.width).toBe('64%');
    expect(cedar.querySelector('.ps-region-progress__percent').textContent).toBe('64%');
    expect(cedar.querySelector('.ps-region-progress__track').getAttribute('aria-hidden')).toBe('true');
    expect(cedar.getAttribute('aria-label'))
      .toBe('progress-row name=Cedar Lane value=progress-explored percent=64% distance=3.6 km');
  });

  it('writes a name as text, whatever it holds', () => {
    build({ regions: [region(9, '<img src=x onerror=alert(1)>', 0.1)] });
    expect(document.querySelector('.ps-region-progress__list img')).toBeNull();
    expect(names()).toEqual(['<img src=x onerror=alert(1)>']);
  });

  describe('where every neighborhood is explored, some of it on older imagery', () => {
    const explored = () => [region(1, 'A', 1, { outdated: 100 }), region(2, 'B', 1)];
    const radio = (measure) => document.querySelector(`input[name="labelmap-progress-measure"][value="${measure}"]`);

    it('lists nothing and says so, with a way to where newer imagery is waiting', () => {
      build({ regions: explored() });
      expect(rows()).toHaveLength(0);
      expect(note()).toBe('progress-none');
      expect(seeCurrent().hidden).toBe(false);
      expect(seeCurrent().textContent).toBe('progress-see-current');
      expect(seeCurrent().type).toBe('button');
      // Right under the news it follows from.
      expect(seeCurrent().previousElementSibling).toBe(document.querySelector('.ps-region-progress__note'));
    });

    it('chooses "Streets on current imagery" as the radio would, and leaves focus on that radio', () => {
      // The host answers as LabelMapViews does: it hands the choice back to the panel.
      let panel = null;
      panel = build({ regions: explored(), onMeasure: (measure) => { calls.measure.push(measure); panel.setMeasure(measure); } });
      seeCurrent().click();
      expect(calls.measure).toEqual(['current']);
      expect(radio('current').checked).toBe(true);
      expect(document.activeElement).toBe(radio('current'));
      expect(names()).toEqual(['A']);
      expect(note()).toBe('progress-pick-current');
      expect(seeCurrent().hidden).toBe(true);
      panel.setMeasure('explored');
      expect(seeCurrent().hidden).toBe(false);
    });

    it('offers no such way where nothing is on older imagery either', () => {
      build({ regions: [region(1, 'A', 1), region(2, 'B', 1, { outdated: 4 })] });
      expect(note()).toBe('progress-none');
      expect(seeCurrent().hidden).toBe(true);
    });
  });

  it('says so when nothing is left to do', () => {
    build({ regions: [region(1, 'A', 1), region(2, 'B', 1), region(3, 'C', 0, { total: 0 })] });
    expect(rows()).toHaveLength(0);
    expect(document.querySelector('.ps-region-progress__list').hidden).toBe(true);
    expect(note()).toBe('progress-none');
    expect(more().hidden).toBe(true);
  });

  describe('when only current imagery counts', () => {
    const percents = () => rows().map((row) => row.querySelector('.ps-region-progress__percent')?.textContent);

    it('re-ranks by the percent on current imagery, every row a bar', () => {
      const panel = build({ regions: [region(1, 'Half', 0.5), region(2, 'Stale', 1, { outdated: 9000 }), region(3, 'Done', 1)] });
      expect(names()).toEqual(['Half']);
      panel.setMeasure('current');
      expect(names()).toEqual(['Stale', 'Half']);
      expect(percents()).toEqual(['10%', '50%']);
      expect(rows()[0].querySelector('.ps-region-progress__fill').style.width).toBe('10%');
      expect(rows()[0].getAttribute('aria-label'))
        .toBe('progress-row name=Stale value=progress-explored-current percent=10% distance=9.0 km');
      expect(note()).toBe('progress-pick-current');
    });

    it('keeps the heading, and invites by the newest imagery, which is true of an unexplored street too', () => {
      const panel = build();
      const heading = () => document.querySelector('#labelmap-progress-heading').textContent;
      const before = heading();
      panel.setMeasure('current');
      expect(heading()).toBe(before);
      expect(note()).toBe('progress-pick-current');
      panel.setMeasure('explored');
      expect(note()).toBe('progress-pick');
    });

    it('goes back to counting every explored street when asked', () => {
      const panel = build();
      const before = [names(), rows().map((row) => row.getAttribute('aria-label'))];
      panel.setMeasure('current');
      expect(names()).toEqual(['Argonne Park', 'Cedar Lane', 'Phelps Park']);
      expect(percents()).toEqual(['20%', '50%', '50%']);
      panel.setMeasure('explored');
      expect([names(), rows().map((row) => row.getAttribute('aria-label'))]).toEqual(before);
    });

    it('can start that way', () => {
      build({ measure: 'current' });
      expect(percents()).toEqual(['20%', '50%', '50%']);
    });

    it('drops a neighborhood that is done by that measure, and says so when all of them are', () => {
      const panel = build({ regions: [region(1, 'A', 1), region(2, 'B', 1, { outdated: 4 })] });
      panel.setMeasure('current');
      expect(rows()).toHaveLength(0);
      expect(note()).toBe('progress-none-current');
      panel.setMeasure('explored');
      expect(note()).toBe('progress-none');
    });

    it('keeps the list as open, as selected and as searched as it was, back at its top', () => {
      const panel = build({ regions: [...many(), region(40, 'Stale', 1, { outdated: 9900 })] });
      more().click();
      panel.setSelected(40);
      const list = document.querySelector('.ps-region-progress__list');
      list.scrollTop = 120;
      panel.setMeasure('current');
      expect(more().getAttribute('aria-expanded')).toBe('true');
      expect(rows()).toHaveLength(13);
      expect(names().slice(0, 2)).toEqual(['Area 00', 'Stale']);
      expect(rows()[1].getAttribute('aria-current')).toBe('true');
      expect(list.scrollTop).toBe(0);
      // A search in progress is still the search, recounted.
      const input = document.querySelector('.ps-region-progress__find-input');
      input.value = 'stale';
      input.dispatchEvent(new Event('input', { bubbles: true }));
      expect(names()).toEqual(['Stale']);
      panel.setMeasure('explored');
      expect(input.value).toBe('stale');
      expect(names()).toEqual(['Stale']);
      panel.setMeasure('current');
      expect(names()).toEqual(['Stale']);
      expect(percents()).toEqual(['1%']);
    });

    it('re-renders nothing for the measure it already has', () => {
      const panel = build();
      const first = rows()[0];
      panel.setMeasure('explored');
      expect(rows()[0]).toBe(first);
    });

    it('lists what a search finds with its percent by that measure', () => {
      const regions = [...Array.from({ length: 16 }, (_, i) => region(i + 1, `Area ${i}`, 0.5)),
        region(30, 'Elm Hill', 1, { outdated: 2500 })];
      const panel = build({ regions });
      panel.setMeasure('current');
      const input = document.querySelector('.ps-region-progress__find-input');
      input.value = 'elm';
      input.dispatchEvent(new Event('input', { bubbles: true }));
      expect(names()).toEqual(['Elm Hill']);
      expect(percents()).toEqual(['75%']);
    });
  });

  describe('with more neighborhoods than fit', () => {
    it('shows five and a way to the rest', () => {
      build({ regions: many() });
      expect(rows()).toHaveLength(5);
      expect(more().hidden).toBe(false);
      expect(more().getAttribute('aria-expanded')).toBe('false');
      expect(more().textContent).toBe('progress-show-all total=12');
    });

    it('expands to all of them, says so, and collapses again', () => {
      build({ regions: many() });
      more().click();
      expect(rows()).toHaveLength(12);
      expect(more().getAttribute('aria-expanded')).toBe('true');
      expect(more().textContent).toBe('progress-show-fewer');
      expect(calls.showAll).toEqual([true]);
      expect(calls.announce).toEqual(['progress-showing-all count=12']);
      // Focus lands on the first row that was not there before, not below all of them.
      expect(document.activeElement).toBe(rows()[5]);
      more().click();
      expect(rows()).toHaveLength(5);
      expect(calls.showAll).toEqual([true, false]);
      // Cleared, so that expanding again changes the status region and is said again.
      expect(calls.announce).toEqual(['progress-showing-all count=12', '']);
      more().click();
      expect(calls.announce.at(-1)).toBe('progress-showing-all count=12');
    });

    it('keeps the selected row marked through expanding and collapsing', () => {
      const panel = build({ regions: many() });
      panel.setSelected(1);
      more().click();
      expect(rows()[0].getAttribute('aria-current')).toBe('true');
      more().click();
      expect(rows()[0].getAttribute('aria-current')).toBe('true');
    });
  });

  describe('selecting', () => {
    it('reports a pointer click on a row', () => {
      build();
      rows()[0].querySelector('.ps-region-progress__name').dispatchEvent(new MouseEvent('click', { bubbles: true, detail: 1 }));
      expect(calls.select).toEqual([[2, { keyboard: false }]]);
    });

    it('tells a keyboard activation apart, so the map can skip the flight', () => {
      build();
      rows()[1].dispatchEvent(new MouseEvent('click', { bubbles: true, detail: 0 }));
      expect(calls.select).toEqual([[1, { keyboard: true }]]);
    });

    it('ignores a click between rows', () => {
      build();
      document.querySelector('.ps-region-progress__list').click();
      expect(calls.select).toEqual([]);
    });

    it('marks the selected row', () => {
      const panel = build();
      panel.setSelected(1);
      expect(rows().map((row) => row.getAttribute('aria-current'))).toEqual([null, 'true']);
      panel.setSelected(null);
      expect(rows().every((row) => !row.hasAttribute('aria-current'))).toBe(true);
    });

    it('sends focus back to a row, and says when there is none', () => {
      const panel = build();
      expect(panel.focusRow(1)).toBe(true);
      expect(document.activeElement).toBe(rows()[1]);
      expect(panel.focusRow(4)).toBe(false);
    });

    it('says focus did not land on a row that is listed but not on screen', () => {
      const panel = build();
      // What a row in a `display: none` section does with focus(): nothing.
      rows()[1].focus = () => {};
      expect(panel.focusRow(1)).toBe(false);
    });
  });

  describe('hovering', () => {
    it('reports the row under the pointer or focus, and when either leaves the list', () => {
      build();
      const list = document.querySelector('.ps-region-progress__list');
      rows()[0].dispatchEvent(new MouseEvent('mouseover', { bubbles: true }));
      list.dispatchEvent(new MouseEvent('mouseover', { bubbles: true }));
      list.dispatchEvent(new MouseEvent('mouseleave'));
      rows()[1].dispatchEvent(new FocusEvent('focusin', { bubbles: true }));
      rows()[1].dispatchEvent(new FocusEvent('focusout', { bubbles: true }));
      expect(calls.hover).toEqual([2, null, null, 1, null]);
    });

    it('marks the row of the neighborhood the pointer is on in the map', () => {
      const panel = build();
      panel.setHovered(1);
      expect(rows().map((row) => row.classList.contains('ps-region-progress__row--hover'))).toEqual([false, true]);
      panel.setHovered(null);
      expect(document.querySelector('.ps-region-progress__row--hover')).toBeNull();
    });
  });

  describe('the box that scrolls', () => {
    const list = () => document.querySelector('.ps-region-progress__list');
    /**
     * Gives the list a size and a scroll height, which jsdom, having no layout, leaves at zero.
     * @param {number} client - Its visible height.
     * @param {number} scroll - The height of its rows.
     */
    const size = (client, scroll) => {
      Object.defineProperty(list(), 'clientHeight', { configurable: true, value: client });
      Object.defineProperty(list(), 'scrollHeight', { configurable: true, value: scroll });
    };
    const fades = () => [list().hasAttribute('data-more-above'), list().hasAttribute('data-more-below')];

    it('holds the rows only once there are more than the first few', () => {
      build({ regions: many() });
      expect(list().classList.contains('ps-region-progress__list--scroll')).toBe(false);
      more().click();
      expect(list().classList.contains('ps-region-progress__list--scroll')).toBe(true);
      more().click();
      expect(list().classList.contains('ps-region-progress__list--scroll')).toBe(false);
    });

    it('says which edges have rows beyond them, as the reader scrolls', () => {
      build({ regions: many() });
      expect(fades()).toEqual([false, false]);
      size(320, 1000);
      more().click();
      expect(fades()).toEqual([false, true]);
      list().scrollTop = 300;
      list().dispatchEvent(new Event('scroll'));
      expect(fades()).toEqual([true, true]);
      list().scrollTop = 680;
      list().dispatchEvent(new Event('scroll'));
      expect(fades()).toEqual([true, false]);
    });

    it('scrolls itself, and nothing else, to show the selected row', () => {
      const panel = build({ regions: many() });
      more().click();
      // jsdom has no scrollIntoView; one is planted to show that the panel never reaches for it.
      const into = vi.fn();
      Element.prototype.scrollIntoView = into;
      try {
        list().getBoundingClientRect = () => ({ top: 100, bottom: 420 });
        // Below the box by 60px, then above it by 40px, then inside it; each time a row's height (32px) further,
        // so the row clears the fade at that edge.
        rows()[9].getBoundingClientRect = () => ({ top: 448, bottom: 480 });
        rows()[1].getBoundingClientRect = () => ({ top: 60, bottom: 92 });
        rows()[4].getBoundingClientRect = () => ({ top: 200, bottom: 232 });
        list().scrollTop = 100;
        panel.setSelected(10);
        expect(list().scrollTop).toBe(192);
        panel.setSelected(2);
        expect(list().scrollTop).toBe(120);
        panel.setSelected(5);
        expect(list().scrollTop).toBe(120);
        // In view but under a fade, at the bottom and then at the top: scrolled just clear of it.
        rows()[6].getBoundingClientRect = () => ({ top: 380, bottom: 412 });
        rows()[2].getBoundingClientRect = () => ({ top: 110, bottom: 142 });
        panel.setSelected(7);
        expect(list().scrollTop).toBe(144);
        panel.setSelected(3);
        expect(list().scrollTop).toBe(122);
        // Never past the top, where there is nothing above to fade.
        list().scrollTop = 10;
        panel.setSelected(3);
        expect(list().scrollTop).toBe(0);
        expect(into).not.toHaveBeenCalled();
      } finally {
        delete Element.prototype.scrollIntoView;
      }
    });

    describe('from the keyboard', () => {
      const press = (target, key) => {
        const event = new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true });
        target.dispatchEvent(event);
        return event.defaultPrevented;
      };

      it('walks the rows with the arrows and jumps to either end with Home and End', () => {
        build({ regions: many() });
        more().click();
        rows()[2].focus();
        expect(press(rows()[2], 'ArrowDown')).toBe(true);
        expect(document.activeElement).toBe(rows()[3]);
        expect(press(rows()[3], 'ArrowUp')).toBe(true);
        expect(document.activeElement).toBe(rows()[2]);
        expect(press(rows()[2], 'End')).toBe(true);
        expect(document.activeElement).toBe(rows()[11]);
        expect(press(rows()[11], 'Home')).toBe(true);
        expect(document.activeElement).toBe(rows()[0]);
      });

      it('stays put at either end, without handing the arrow to the browser to scroll with', () => {
        build({ regions: many() });
        more().click();
        rows()[11].focus();
        expect(press(rows()[11], 'ArrowDown')).toBe(true);
        expect(document.activeElement).toBe(rows()[11]);
        // No field to go up to in a city this small.
        rows()[0].focus();
        expect(press(rows()[0], 'ArrowUp')).toBe(true);
        expect(document.activeElement).toBe(rows()[0]);
      });

      it('leaves the keys to the browser when a modifier is held', () => {
        build({ regions: many() });
        more().click();
        rows()[2].focus();
        for (const modifier of ['altKey', 'ctrlKey', 'metaKey', 'shiftKey']) {
          const event = new KeyboardEvent('keydown', { key: 'Home', bubbles: true, cancelable: true, [modifier]: true });
          rows()[2].dispatchEvent(event);
          expect(event.defaultPrevented).toBe(false);
        }
        expect(document.activeElement).toBe(rows()[2]);
      });

      it('leaves every other key alone, and a key pressed between rows', () => {
        build({ regions: many() });
        expect(press(rows()[0], 'Tab')).toBe(false);
        expect(press(rows()[0], 'a')).toBe(false);
        expect(press(rows()[0], 'toString')).toBe(false);
        expect(press(list(), 'ArrowDown')).toBe(false);
      });
    });
  });

  describe('finding a neighborhood by name', () => {
    /** Twenty neighborhoods: sixteen to explore, four explored, two of those with streets on older imagery. */
    const city = () => [
      ...Array.from({ length: 16 }, (_, i) => region(i + 1, `${i % 2 ? 'Côte' : 'Elm'} ${String(i).padStart(2, '0')}`, i / 20)),
      region(17, 'Côte Vieille', 1, { outdated: 900 }), region(18, 'Harbor', 1, { outdated: 300 }),
      region(19, 'Côte Finie', 1), region(20, 'Zenith', 1),
    ];
    const find = () => document.querySelector('.ps-region-progress__find');
    const input = () => document.querySelector('.ps-region-progress__find-input');
    const clear = () => document.querySelector('.ps-region-progress__find-clear');
    const empty = () => document.querySelector('.ps-region-progress__empty');
    const list = () => document.querySelector('.ps-region-progress__list');
    const type = (value) => {
      input().value = value;
      input().dispatchEvent(new Event('input', { bubbles: true }));
    };
    const press = (target, key) => {
      const event = new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true });
      target.dispatchEvent(event);
      return event;
    };

    beforeEach(() => {
      vi.useFakeTimers();
    });

    afterEach(() => {
      vi.useRealTimers();
    });

    it('is offered only in a city with more neighborhoods than a reader can scan', () => {
      build({ regions: many() });
      expect(find().hidden).toBe(true);
      document.body.innerHTML = sidebarHtml({ view: 'progress' });
      build({ regions: city().slice(0, 15) });
      expect(find().hidden).toBe(true);
      document.body.innerHTML = sidebarHtml({ view: 'progress' });
      build({ regions: city() });
      expect(find().hidden).toBe(false);
      expect(clear().hidden).toBe(true);
      expect(empty().hidden).toBe(true);
    });

    it('counts a neighborhood with nothing left toward that, since it can be looked up too', () => {
      build({ regions: [...many(), region(21, 'P', 1), region(22, 'Q', 1), region(23, 'R', 1), region(24, 'S', 1)] });
      expect(find().hidden).toBe(false);
      expect(more().textContent).toBe('progress-show-all total=12');
    });

    it('lists the matches while collapsed, whatever their accents or case, in the box that scrolls', () => {
      build({ regions: city() });
      type('cote');
      expect(names()).toEqual([
        'Côte 01', 'Côte 03', 'Côte 05', 'Côte 07', 'Côte 09', 'Côte 11', 'Côte 13', 'Côte 15', 'Côte Finie',
        'Côte Vieille',
      ]);
      expect(list().classList.contains('ps-region-progress__list--scroll')).toBe(true);
      expect(more().hidden).toBe(true);
      expect(clear().hidden).toBe(false);
      type('CÔTE V');
      expect(names()).toEqual(['Côte Vieille']);
    });

    it('lists a neighborhood with nothing left as a full bar at 100%, named as explored', () => {
      build({ regions: city() });
      type('finie');
      const row = rows()[0];
      expect(row.querySelector('.ps-region-progress__fill').style.width).toBe('100%');
      expect(row.querySelector('.ps-region-progress__percent').textContent).toBe('100%');
      expect(row.getAttribute('aria-label')).toBe('progress-row-done name=Côte Finie value=progress-explored percent=100%');
      row.click();
      expect(calls.select).toEqual([[19, { keyboard: true }]]);
    });

    it('says when no neighborhood matches, in place of the list', () => {
      build({ regions: city() });
      type('zzz');
      expect(rows()).toHaveLength(0);
      expect(list().hidden).toBe(true);
      expect(empty().hidden).toBe(false);
      // The line under the heading still speaks of the city, not of the search.
      expect(note()).toBe('progress-pick');
    });

    it('goes back to the list as it was, collapsed or expanded, when the search is emptied', () => {
      build({ regions: city() });
      type('elm');
      type('');
      expect(rows()).toHaveLength(5);
      expect(more().hidden).toBe(false);
      expect(list().classList.contains('ps-region-progress__list--scroll')).toBe(false);
      more().click();
      type('elm');
      type('   ');
      expect(rows()).toHaveLength(16);
      expect(more().getAttribute('aria-expanded')).toBe('true');
    });

    it('starts each new set of matches at its top', () => {
      build({ regions: city() });
      type('c');
      list().scrollTop = 140;
      type('co');
      expect(list().scrollTop).toBe(0);
    });

    it('keeps the selected neighborhood marked through searches that still list it', () => {
      const panel = build({ regions: city() });
      type('cote');
      panel.setSelected(19);
      type('finie');
      expect(rows().map((row) => row.getAttribute('aria-current'))).toEqual(['true']);
      type('elm');
      expect(rows().some((row) => row.hasAttribute('aria-current'))).toBe(false);
      type('');
      more().click();
      panel.setSelected(2);
      expect(rows()[1].getAttribute('aria-current')).toBe('true');
    });

    it('empties with its clear button, and puts focus back in the field', () => {
      build({ regions: city() });
      type('cote');
      clear().click();
      expect(input().value).toBe('');
      expect(clear().hidden).toBe(true);
      expect(rows()).toHaveLength(5);
      expect(document.activeElement).toBe(input());
    });

    it('empties with Escape, and keeps that press from closing anything else', () => {
      build({ regions: city() });
      const outer = vi.fn();
      document.addEventListener('keydown', outer);
      type('cote');
      const first = press(input(), 'Escape');
      expect(first.defaultPrevented).toBe(true);
      expect(input().value).toBe('');
      expect(rows()).toHaveLength(5);
      expect(outer).not.toHaveBeenCalled();
      // With nothing to empty, Escape is the page's again.
      const second = press(input(), 'Escape');
      expect(second.defaultPrevented).toBe(false);
      expect(outer).toHaveBeenCalledTimes(1);
      document.removeEventListener('keydown', outer);
    });

    it('leaves the field\'s keys alone while an input method is composing, or a modifier is held', () => {
      build({ regions: city() });
      type('cote');
      input().focus();
      for (const init of [{ key: 'ArrowDown', isComposing: true }, { key: 'Escape', isComposing: true },
        { key: 'ArrowDown', shiftKey: true }, { key: 'Escape', altKey: true }]) {
        const event = new KeyboardEvent('keydown', { bubbles: true, cancelable: true, ...init });
        input().dispatchEvent(event);
        expect(event.defaultPrevented).toBe(false);
      }
      expect(input().value).toBe('cote');
      expect(document.activeElement).toBe(input());
    });

    it('marks the fades again when the list changes size, as it does when its view comes back', () => {
      const observed = [];
      const had = Object.getOwnPropertyDescriptor(globalThis, 'ResizeObserver');
      globalThis.ResizeObserver = class {
        constructor(callback) { this.callback = callback; }

        observe(target) { observed.push([this.callback, target]); }
      };
      try {
        document.body.innerHTML = sidebarHtml({ view: 'progress' });
        build({ regions: city() });
        more().click();
        Object.defineProperty(list(), 'clientHeight', { configurable: true, value: 320 });
        Object.defineProperty(list(), 'scrollHeight', { configurable: true, value: 576 });
        expect(list().hasAttribute('data-more-below')).toBe(false);
        expect(observed.map(([, target]) => target)).toEqual([list()]);
        observed[0][0]();
        expect(list().hasAttribute('data-more-below')).toBe(true);
      } finally {
        delete globalThis.ResizeObserver;
        if (had) Object.defineProperty(globalThis, 'ResizeObserver', had);
      }
    });

    it('steps from the field down into the rows and back up', () => {
      build({ regions: city() });
      type('cote');
      input().focus();
      expect(press(input(), 'ArrowDown').defaultPrevented).toBe(true);
      expect(document.activeElement).toBe(rows()[0]);
      expect(press(rows()[0], 'ArrowUp').defaultPrevented).toBe(true);
      expect(document.activeElement).toBe(input());
      // Other keys are the field's own, and there is nowhere to step to with no match.
      expect(press(input(), 'ArrowUp').defaultPrevented).toBe(false);
      type('zzz');
      expect(press(input(), 'ArrowDown').defaultPrevented).toBe(false);
      expect(document.activeElement).toBe(input());
    });

    it('tells a screen reader how many match once the typing stops, and not at every letter', () => {
      build({ regions: city() });
      type('c');
      vi.advanceTimersByTime(200);
      type('co');
      vi.advanceTimersByTime(200);
      type('cote');
      expect(calls.announce).toEqual([]);
      vi.advanceTimersByTime(RegionProgressPanel.ANNOUNCE_AFTER_MS);
      expect(calls.announce).toEqual(['progress-find-count count=10']);
      type('zzz');
      vi.advanceTimersByTime(RegionProgressPanel.ANNOUNCE_AFTER_MS);
      expect(calls.announce.at(-1)).toBe('progress-find-none');
    });

    it('says nothing for a search emptied before it was announced, and clears what was said', () => {
      build({ regions: city() });
      type('cote');
      type('');
      vi.advanceTimersByTime(RegionProgressPanel.ANNOUNCE_AFTER_MS * 2);
      expect(calls.announce).toEqual(['']);
    });

    it('reports a search once, when it starts, and again only after the field was emptied', () => {
      const found = vi.fn();
      build({ regions: city(), onFind: found });
      type('c');
      type('co');
      type('zzz');
      expect(found).toHaveBeenCalledTimes(1);
      type('');
      type('  ');
      expect(found).toHaveBeenCalledTimes(1);
      type('elm');
      expect(found).toHaveBeenCalledTimes(2);
      expect(found).toHaveBeenLastCalledWith();
    });
  });

  it('works without the optional callbacks', () => {
    document.body.innerHTML = sidebarHtml({ view: 'progress' });
    new RegionProgressPanel(document.querySelector('.ps-region-progress'), {
      regions: many(), onSelect: () => {}, onHover: () => {},
    });
    expect(() => more().click()).not.toThrow();
    const input = document.querySelector('.ps-region-progress__find-input');
    input.value = 'area';
    expect(() => input.dispatchEvent(new Event('input'))).not.toThrow();
  });
});
