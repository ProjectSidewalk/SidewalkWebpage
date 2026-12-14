/**
 * Tests for the Label Map's progress wording (frontend/js/ps-map/regionProgressText.js, #6150): the percent and
 * distance formats, and the tooltip, value and row sentences built from them.
 */

import { loadModules, useUtil } from './loader.js';
import { region, stubI18n } from './support/regionProgressHarness.js';

describe('regionProgressText', () => {
  let text;
  let metric;

  beforeEach(async () => {
    metric = false;
    stubI18n();
    useUtil({
      isMetric: () => metric,
      longDistanceToString: (km, precision) => `long(${km.toFixed(3)},${precision})`,
      distanceToString: (meters) => `short(${meters.toFixed(2)})`,
    });
    text = await loadModules('frontend/js/ps-map/regionProgressText.js');
  });

  it('writes the backend\'s whole percent in the page language, and rounds nothing itself', () => {
    expect(text.percentText(64)).toBe('64%');
    expect(text.percentText(100)).toBe('100%');
    expect(text.percentText(0)).toBe('0%');
    expect(text.percentText(undefined)).toBe('0%');
  });

  describe('distanceText', () => {
    it('uses the long unit with one decimal from a tenth of it up', () => {
      expect(text.distanceText(3600)).toBe('long(3.600,1)');
      metric = true;
      expect(text.distanceText(100)).toBe('long(0.100,1)');
    });

    it('uses the short unit below that', () => {
      expect(text.distanceText(120)).toBe('short(120.00)');
      metric = true;
      expect(text.distanceText(60)).toBe('short(60.00)');
    });

    it('never rounds a distance worth mentioning down to nothing', () => {
      expect(text.distanceText(2)).toBe('short(7.62)');
      metric = true;
      expect(text.distanceText(2)).toBe('short(25.00)');
    });
  });

  it('says how much is explored, and how much has newer imagery', () => {
    const cedar = region(1, 'Cedar Lane', 0.64, { outdated: 1400 });
    expect(text.exploredText(cedar)).toBe('progress-explored percent=64%');
    expect(text.recheckText(cedar)).toBe('progress-recheck distance=long(1.400,1)');
  });

  it('names the neighborhood and how much of it is explored in the tooltip', () => {
    expect(text.tooltipText(region(1, 'Cedar Lane', 0.64)))
      .toBe('progress-tooltip name=Cedar Lane value=progress-explored percent=64%');
  });

  it('gives a neighborhood without streets only its name', () => {
    expect(text.tooltipText(region(5, 'The Reservoir', 1, { total: 0 }))).toBe('The Reservoir');
  });

  it('builds an explore row\'s name from the percent and the distance left', () => {
    expect(text.rowName(region(1, 'Cedar Lane', 0.64), 'explore'))
      .toBe('progress-row name=Cedar Lane value=progress-explored percent=64% distance=long(3.600,1)');
  });

  it('gives the card\'s key a line per part of the streets that is not empty, in the bar\'s order', () => {
    expect(text.streetKey(region(1, 'Cedar Lane', 0.64, { outdated: 1400 }))).toEqual([
      { part: 'current', text: 'progress-key-current distance=long(5.000,1)' },
      { part: 'newer', text: 'progress-key-newer distance=long(1.400,1)' },
      { part: 'left', text: 'progress-left distance=long(3.600,1)' },
    ]);
    expect(text.streetKey(region(3, 'Phelps Park', 1, { outdated: 10000 })).map((row) => row.part)).toEqual(['newer']);
    expect(text.streetKey(region(2, 'Argonne Park', 0)).map((row) => row.part)).toEqual(['left']);
    expect(text.streetKey(region(5, 'The Reservoir', 1, { total: 0 }))).toEqual([]);
  });

  it('builds a newer-imagery row\'s name from that distance, with no percent to mislead', () => {
    expect(text.rowName(region(3, 'Phelps Park', 1, { outdated: 5000 }), 'recheck'))
      .toBe('progress-row-recheck name=Phelps Park value=progress-recheck distance=long(5.000,1)');
  });

  it('builds the name of a neighborhood with nothing left, which only a search lists, from its percent', () => {
    expect(text.rowName(region(4, 'Windsor Park', 1), null))
      .toBe(`progress-row-done name=Windsor Park value=${text.exploredText(region(4, 'Windsor Park', 1))}`);
  });
});
