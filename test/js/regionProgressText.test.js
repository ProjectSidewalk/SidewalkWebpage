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
    stubI18n({
      services: { formatter: { format: (meters, format) => `fmt(${meters.toFixed(0)},${format})` } },
    });
    useUtil({
      isMetric: () => metric,
      longDistanceToString: (km, precision, withUnit = true) => (
        `long(${km.toFixed(3)},${precision}${withUnit ? '' : ',bare'})`),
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
    expect(text.coverageText(cedar)).toBe('progress-explored percent=64%');
    expect(text.coverageText(cedar, 'current')).toBe('progress-explored-current percent=50%');
    expect(text.recheckText(cedar)).toBe('progress-recheck distance=long(1.400,1)');
  });

  describe('barText', () => {
    it('gives a bar its percent and its length out of the whole, the unit named once', () => {
      const cedar = region(1, 'Cedar Lane', 0.64, { outdated: 1400 });
      expect(text.barText(cedar, 'explored'))
        .toBe('progress-bar-value percent=64% covered=long(6.400,1,bare) total=long(10.000,1)');
      expect(text.barText(cedar, 'current'))
        .toBe('progress-bar-value percent=50% covered=long(5.000,1,bare) total=long(10.000,1)');
    });

    it('writes a neighborhood too small for a decimal in the short unit, exactly, both lengths alike', () => {
      const whole = 'distance(style: fine; precision: 0)';
      const bare = 'distance(style: fine; precision: 0; unit: false)';
      expect(text.barText(region(1, 'Stub Row', 0.5, { total: 120 }), 'explored'))
        .toBe(`progress-bar-value percent=50% covered=fmt(60,${bare}) total=fmt(120,${whole})`);
      metric = true;
      expect(text.barText(region(1, 'Stub Row', 0.5, { total: 90 }), 'explored'))
        .toBe(`progress-bar-value percent=50% covered=fmt(45,${bare}) total=fmt(90,${whole})`);
      expect(text.barText(region(1, 'Short Street', 0.5, { total: 100 }), 'explored'))
        .toBe('progress-bar-value percent=50% covered=long(0.050,1,bare) total=long(0.100,1)');
    });

    it('never shows more covered than there is, or less than nothing', () => {
      const over = { ...region(1, 'A', 1), completed_distance_m: 10400, current_imagery_distance_m: -3 };
      expect(text.barText(over, 'explored')).toContain('covered=long(10.000,1,bare) total=long(10.000,1)');
      expect(text.barText(over, 'current')).toContain('covered=long(0.000,1,bare)');
    });
  });

  it('names the neighborhood and how much of it is explored in the tooltip', () => {
    expect(text.tooltipText(region(1, 'Cedar Lane', 0.64)))
      .toBe('progress-tooltip name=Cedar Lane value=progress-explored percent=64%');
  });

  it('says so in the tooltip when only current imagery counts', () => {
    expect(text.tooltipText(region(1, 'Cedar Lane', 0.64, { outdated: 1400 }), 'current'))
      .toBe('progress-tooltip name=Cedar Lane value=progress-explored-current percent=50%');
  });

  it('gives a neighborhood without streets only its name', () => {
    expect(text.tooltipText(region(5, 'The Reservoir', 1, { total: 0 }))).toBe('The Reservoir');
  });

  it('builds an explore row\'s name from the percent and the distance left', () => {
    expect(text.rowName(region(1, 'Cedar Lane', 0.64), 'explore'))
      .toBe('progress-row name=Cedar Lane value=progress-explored percent=64% distance=long(3.600,1)');
  });

  it('builds a row\'s name from the percent and the distance left on current imagery, when only that counts', () => {
    expect(text.rowName(region(1, 'Cedar Lane', 0.64, { outdated: 1400 }), 'explore', 'current'))
      .toBe('progress-row name=Cedar Lane value=progress-explored-current percent=50% distance=long(5.000,1)');
    expect(text.rowName(region(4, 'Windsor Park', 1), null, 'current'))
      .toBe('progress-row-done name=Windsor Park value=progress-explored-current percent=100%');
  });

  it('builds a newer-imagery row\'s name from that distance, with no percent to mislead', () => {
    expect(text.rowName(region(3, 'Phelps Park', 1, { outdated: 5000 }), 'recheck'))
      .toBe('progress-row-recheck name=Phelps Park value=progress-recheck distance=long(5.000,1)');
  });

  it('builds the name of a neighborhood with nothing left, which only a search lists, from its percent', () => {
    expect(text.rowName(region(4, 'Windsor Park', 1), null))
      .toBe(`progress-row-done name=Windsor Park value=${text.coverageText(region(4, 'Windsor Park', 1))}`);
  });
});
