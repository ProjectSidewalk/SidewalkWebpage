/**
 * Tests for the Label Map's neighborhood-progress helpers (frontend/js/ps-map/regionProgress.js, #6150): what a
 * neighborhood needs, which ones are listed and in what order, the zoom handoff, and the activity a neighborhood's
 * call to action logs.
 */

import { loadModules } from './loader.js';
import { region, regionProps } from './support/regionProgressHarness.js';

describe('regionProgress', () => {
  let lib;

  beforeAll(async () => {
    lib = await loadModules('frontend/js/ps-map/regionProgress.js');
  });

  it('says how far along the zoom handoff from shading to streets a zoom is', () => {
    const { from, to } = lib.HANDOFF_ZOOM;
    expect(from).toBeLessThan(to);
    expect(lib.handoffAt(from - 3)).toBe(0);
    expect(lib.handoffAt(from)).toBe(0);
    expect(lib.handoffAt((from + to) / 2)).toBeCloseTo(0.5);
    expect(lib.handoffAt(to)).toBe(1);
    expect(lib.handoffAt(to + 4)).toBe(1);
  });

  it('knows a neighborhood without streets', () => {
    expect(lib.hasStreets(region(1, 'A', 0.5))).toBe(true);
    expect(lib.hasStreets(region(1, 'A', 1, { total: 0 }))).toBe(false);
  });

  it('knows a neighborhood with streets on older imagery', () => {
    expect(lib.hasOlderImagery(region(1, 'A', 1, { outdated: 30 }))).toBe(true);
    expect(lib.hasOlderImagery(region(1, 'A', 1))).toBe(false);
  });

  describe('needOf', () => {
    it('is exploring while the backend says streets are left, whatever else is true', () => {
      expect(lib.needOf(region(1, 'A', 0.64))).toBe('explore');
      expect(lib.needOf(region(1, 'A', 0.64, { outdated: 900 }))).toBe('explore');
    });

    it('is a re-check for an explored neighborhood with streets on older imagery', () => {
      expect(lib.needOf(region(1, 'A', 1, { outdated: 900 }))).toBe('recheck');
    });

    it('is nothing for a neighborhood that is done, or has no streets', () => {
      expect(lib.needOf(region(1, 'A', 1))).toBeNull();
      expect(lib.needOf(region(1, 'A', 0, { total: 0, outdated: 5 }))).toBeNull();
    });

    it('takes the backend\'s word for it, and never compares distances itself', () => {
      // 2 m short of 10 km: the backend shows 100% and says nothing is left, so nothing here may say otherwise.
      const sagamore = region(13, 'Sagamore Park', 0.9998);
      expect(sagamore.completed_distance_m).toBeLessThan(sagamore.total_distance_m);
      expect(lib.needOf(sagamore)).toBeNull();
      expect(lib.unexploredMeters(sagamore)).toBe(0);
      expect(lib.rankRegions([sagamore])).toEqual([]);
    });
  });

  it('measures what is left to explore in meters, never below zero', () => {
    expect(lib.unexploredMeters(region(1, 'A', 0.64))).toBeCloseTo(3600);
    expect(lib.unexploredMeters(region(1, 'A', 1, { outdated: 2500 }))).toBe(0);
    expect(lib.unexploredMeters({ ...region(1, 'A', 0.5), completed_distance_m: 12000 })).toBe(0);
    expect(lib.unexploredMeters(region(1, 'A', 0, { total: 0 }))).toBe(0);
  });

  describe('rankRegions', () => {
    const names = (ranked) => ranked.map(({ props, need }) => `${props.name}:${need}`);

    it('lists what is left to explore first, least explored first, then what is worth a re-check', () => {
      expect(names(lib.rankRegions(regionProps())))
        .toEqual(['Argonne Park:explore', 'Cedar Lane:explore', 'Phelps Park:recheck']);
    });

    it('puts the neighborhood with the most to re-check first among the explored', () => {
      const input = [region(1, 'Small', 1, { outdated: 200 }), region(2, 'Large', 1, { outdated: 7000 })];
      expect(names(lib.rankRegions(input))).toEqual(['Large:recheck', 'Small:recheck']);
    });

    it('breaks a tie in the percent by the distance left, then by name, and leaves its input alone', () => {
      const input = [
        region(1, 'Zed', 0.5), region(2, 'Alder', 0.5), region(3, 'Big', 0.5, { total: 40000 }),
        region(4, 'Yew', 1, { outdated: 80 }), region(5, 'Birch', 1, { outdated: 80 }),
      ];
      expect(names(lib.rankRegions(input)))
        .toEqual(['Big:explore', 'Alder:explore', 'Zed:explore', 'Birch:recheck', 'Yew:recheck']);
      expect(input.map((p) => p.name)).toEqual(['Zed', 'Alder', 'Big', 'Yew', 'Birch']);
    });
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
