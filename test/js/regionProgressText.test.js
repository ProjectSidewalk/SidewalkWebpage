/**
 * Tests for the Label Map's progress wording (frontend/js/ps-map/regionProgressText.js, #6150): the percent and
 * distance formats, and the tooltip, value and row sentences built from them.
 */

import { loadModules, useUtil } from './loader.js';
import { EXPLORED, UP_TO_DATE, region, stubI18n } from './support/regionProgressHarness.js';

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

  it('writes a floored whole percent in the page language', () => {
    expect(text.percentText(0.64)).toBe('64%');
    expect(text.percentText(0.996)).toBe('99%');
    expect(text.percentText(1)).toBe('100%');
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

  it('says a value under either measure', () => {
    const cedar = region(1, 'Cedar Lane', 0.64, { outdated: 1400 });
    expect(text.valueText(cedar, EXPLORED)).toBe('progress-value-explored percent=64%');
    expect(text.valueText(cedar, UP_TO_DATE)).toBe('progress-value-uptodate percent=50%');
  });

  it('names the neighborhood and its value in the tooltip', () => {
    expect(text.tooltipText(region(1, 'Cedar Lane', 0.64), EXPLORED))
      .toBe('progress-tooltip name=Cedar Lane value=progress-value-explored percent=64%');
  });

  it('gives a neighborhood without streets only its name', () => {
    expect(text.tooltipText(region(5, 'The Reservoir', 1, { total: 0 }), EXPLORED)).toBe('The Reservoir');
  });

  it('builds a row name from the value and the distance left under the measure', () => {
    expect(text.rowName(region(1, 'Cedar Lane', 0.64), EXPLORED))
      .toBe('progress-row name=Cedar Lane value=progress-value-explored percent=64% distance=long(3.600,1)');
  });
});
