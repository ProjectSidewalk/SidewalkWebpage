/**
 * Tests for the Label Map's neighborhood-progress helpers (frontend/js/ps-map/regionProgress.js, #6150): the percent
 * a share is shown as, which neighborhoods still need work and in what order, and the activity a neighborhood's
 * call to action logs.
 */

import { loadModules } from './loader.js';
import { EXPLORED, UP_TO_DATE, region, regionProps } from './support/regionProgressHarness.js';

describe('regionProgress', () => {
  let lib;

  beforeAll(async () => {
    lib = await loadModules('frontend/js/ps-map/regionProgress.js');
  });

  describe('percentOf', () => {
    it('floors, so a neighborhood short of done never reads 100', () => {
      expect(lib.percentOf(0.996)).toBe(99);
      expect(lib.percentOf(0.9999)).toBe(99);
      expect(lib.percentOf(1)).toBe(100);
    });

    it('does not lose a point to floating-point products', () => {
      expect(0.29 * 100).toBeLessThan(29);
      expect(lib.percentOf(0.29)).toBe(29);
      expect(lib.percentOf(0.57)).toBe(57);
    });

    it('clamps and treats a missing share as none', () => {
      expect(lib.percentOf(-0.2)).toBe(0);
      expect(lib.percentOf(1.3)).toBe(100);
      expect(lib.percentOf(undefined)).toBe(0);
      expect(lib.percentOf(NaN)).toBe(0);
    });
  });

  it('calls a share whole exactly when it reads 100%, so the two can never disagree', () => {
    expect(lib.isWhole(1)).toBe(true);
    expect(lib.isWhole(1.02)).toBe(true);
    // One rounding error short of all of it, as a quotient of two sums can be.
    expect(lib.isWhole(1 - Number.EPSILON)).toBe(true);
    expect(lib.isWhole(0.9999)).toBe(false);
    expect(lib.isWhole(undefined)).toBe(false);
  });

  it('knows a neighborhood without streets', () => {
    expect(lib.hasStreets(region(1, 'A', 0.5))).toBe(true);
    expect(lib.hasStreets(region(1, 'A', 1, { total: 0 }))).toBe(false);
  });

  describe('needsWork', () => {
    it('is true while any distance is left under the measure', () => {
      expect(lib.needsWork(region(1, 'A', 0.999), EXPLORED)).toBe(true);
      expect(lib.needsWork(region(1, 'A', 1), EXPLORED)).toBe(false);
    });

    it('is false for a share that reads 100%, which would otherwise be listed as "100%, 25 m left"', () => {
      const all = { ...region(1, 'A', 1), rate: 1 - Number.EPSILON };
      expect(lib.needsWork(all, EXPLORED)).toBe(false);
      expect(lib.remainingMeters(all, EXPLORED)).toBe(0);
      expect(lib.rankRegions([all], EXPLORED)).toEqual([]);
    });

    it('differs by measure where explored streets are outdated', () => {
      const done = region(1, 'A', 1, { outdated: 2000 });
      expect(lib.needsWork(done, EXPLORED)).toBe(false);
      expect(lib.needsWork(done, UP_TO_DATE)).toBe(true);
    });

    it('is false for a neighborhood without streets', () => {
      expect(lib.needsWork(region(1, 'A', 0, { total: 0 }), EXPLORED)).toBe(false);
    });
  });

  it('measures what is left in meters, never below zero', () => {
    expect(lib.remainingMeters(region(1, 'A', 0.64), EXPLORED)).toBeCloseTo(3600);
    expect(lib.remainingMeters(region(1, 'A', 1, { outdated: 2500 }), UP_TO_DATE)).toBeCloseTo(2500);
    expect(lib.remainingMeters({ ...region(1, 'A', 1), rate: 1.02 }, EXPLORED)).toBe(0);
  });

  describe('rankRegions', () => {
    it('lists the furthest from done first and leaves out the done and the streetless', () => {
      expect(lib.rankRegions(regionProps(), EXPLORED).map((p) => p.name)).toEqual(['Argonne Park', 'Cedar Lane']);
    });

    it('re-sorts by the measure in force', () => {
      expect(lib.rankRegions(regionProps(), UP_TO_DATE).map((p) => p.name))
        .toEqual(['Argonne Park', 'Cedar Lane', 'Phelps Park']);
    });

    it('breaks ties by name and leaves its input alone', () => {
      const input = [region(1, 'Zed', 0.5), region(2, 'Alder', 0.5)];
      expect(lib.rankRegions(input, EXPLORED).map((p) => p.name)).toEqual(['Alder', 'Zed']);
      expect(input.map((p) => p.name)).toEqual(['Zed', 'Alder']);
    });
  });

  it('says whether the two measures can differ in this city', () => {
    expect(lib.anyOutdated(regionProps())).toBe(true);
    expect(lib.anyOutdated([region(1, 'A', 0.4), region(2, 'B', 1)])).toBe(false);
  });

  it('buckets the distance left as the older popup always has', () => {
    expect(lib.distanceLeftBucket({ completionRate: 100, dist_remaining_converted: 0 })).toBe('0');
    expect(lib.distanceLeftBucket({ completionRate: 97, dist_remaining_converted: 0.3 })).toBe('<1');
    expect(lib.distanceLeftBucket({ completionRate: 80, dist_remaining_converted: 1.2 })).toBe('1');
    expect(lib.distanceLeftBucket({ completionRate: 20, dist_remaining_converted: 8 })).toBe('>1');
  });

  it('builds the call-to-action activity, with whether a re-audit was due', () => {
    expect(lib.regionCtaActivity('labelmap-choropleth', region(5, 'A', 0.2)))
      .toBe('Click_module=labelmap-choropleth_regionId=5_distanceLeft=>1_needsReaudit=false_target=audit');
    expect(lib.regionCtaActivity('m', region(6, 'B', 1, { outdated: 10 })))
      .toBe('Click_module=m_regionId=6_distanceLeft=0_needsReaudit=true_target=audit');
    const noField = { region_id: 7, completionRate: 100, dist_remaining_converted: 0 };
    expect(lib.regionCtaActivity('m', noField)).toContain('needsReaudit=false');
  });
});
