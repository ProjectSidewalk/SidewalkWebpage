/**
 * Tests for the Label Map's neighborhood-progress helpers (frontend/js/ps-map/regionProgress.js, #6150): what a
 * neighborhood needs, which ones are listed and in what order, looking one up by name, what its card offers, the
 * zoom handoff, and the activity a neighborhood's call to action logs.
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

  it('reads a neighborhood\'s percent and covered length by either measure, as the backend sent them', () => {
    const cedar = region(1, 'Cedar Lane', 0.64, { outdated: 1400 });
    expect(lib.percentOf(cedar)).toBe(64);
    expect(lib.percentOf(cedar, 'explored')).toBe(64);
    expect(lib.percentOf(cedar, 'current')).toBe(50);
    expect(lib.coveredMeters(cedar)).toBe(6400);
    expect(lib.coveredMeters(cedar, 'current')).toBe(5000);
    // Read, never worked out here: a feed that says otherwise is believed.
    expect(lib.percentOf({ ...cedar, current_imagery_percent: 7 }, 'current')).toBe(7);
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
      // A stub on older imagery, under the backend's tolerance, is no reason to send anyone back.
      expect(lib.needOf(region(1, 'A', 1, { outdated: 4 }))).toBeNull();
    });

    it('is only ever exploring when only current imagery counts: a street on older imagery is a street left', () => {
      expect(lib.needOf(region(1, 'A', 0.64), 'current')).toBe('explore');
      expect(lib.needOf(region(1, 'A', 1, { outdated: 900 }), 'current')).toBe('explore');
      expect(lib.needOf(region(1, 'A', 1), 'current')).toBeNull();
      expect(lib.needOf(region(1, 'A', 1, { outdated: 4 }), 'current')).toBeNull();
      expect(lib.needOf(region(1, 'A', 0, { total: 0 }), 'current')).toBeNull();
    });

    it('takes the backend\'s word for it, and never compares distances itself', () => {
      // 2 m short of 10 km: the backend shows 100% and says nothing is left, so nothing here may say otherwise.
      const sagamore = region(13, 'Sagamore Park', 0.9998);
      expect(sagamore.completed_distance_m).toBeLessThan(sagamore.total_distance_m);
      expect(lib.needOf(sagamore)).toBeNull();
      expect(lib.leftMeters(sagamore)).toBe(0);
      expect(lib.rankRegions([sagamore])).toEqual([]);
      expect(lib.needOf(sagamore, 'current')).toBeNull();
      expect(lib.leftMeters(sagamore, 'current')).toBe(0);
      expect(lib.rankRegions([sagamore], 'current')).toEqual([]);
    });
  });

  it('measures what is left to explore in meters, never below zero', () => {
    expect(lib.leftMeters(region(1, 'A', 0.64))).toBeCloseTo(3600);
    expect(lib.leftMeters(region(1, 'A', 1, { outdated: 2500 }))).toBe(0);
    expect(lib.leftMeters({ ...region(1, 'A', 0.5), completed_distance_m: 12000 })).toBe(0);
    expect(lib.leftMeters(region(1, 'A', 0, { total: 0 }))).toBe(0);
  });

  it('counts streets on older imagery as left when only current imagery counts', () => {
    expect(lib.leftMeters(region(1, 'A', 0.64, { outdated: 1400 }), 'current')).toBeCloseTo(5000);
    expect(lib.leftMeters(region(1, 'A', 1, { outdated: 2500 }), 'current')).toBeCloseTo(2500);
    expect(lib.leftMeters(region(1, 'A', 1), 'current')).toBe(0);
    expect(lib.leftMeters({ ...region(1, 'A', 0.5), current_imagery_distance_m: 12000 }, 'current')).toBe(0);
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

    describe('when only current imagery counts', () => {
      it('ranks every neighborhood with streets off current imagery together, least covered first', () => {
        // Cedar Lane is 50% on current imagery, Phelps Park 50% too with less left; Argonne Park 20%.
        expect(names(lib.rankRegions(regionProps(), 'current')))
          .toEqual(['Argonne Park:explore', 'Cedar Lane:explore', 'Phelps Park:explore']);
      });

      it('moves an explored neighborhood on older imagery ahead of a half-explored one on current imagery', () => {
        const input = [region(1, 'Half', 0.5), region(2, 'Stale', 1, { outdated: 9000 }), region(3, 'Done', 1)];
        expect(names(lib.rankRegions(input))).toEqual(['Half:explore', 'Stale:recheck']);
        expect(names(lib.rankRegions(input, 'current'))).toEqual(['Stale:explore', 'Half:explore']);
      });

      it('breaks a tie in that percent by the distance left by that measure, then by name', () => {
        const input = [
          region(1, 'Zed', 0.5), region(2, 'Alder', 0.5), region(3, 'Big', 1, { total: 40000, outdated: 20000 }),
        ];
        expect(names(lib.rankRegions(input, 'current'))).toEqual(['Big:explore', 'Alder:explore', 'Zed:explore']);
      });
    });
  });

  describe('listRegions', () => {
    it('lists the ranked neighborhoods, then the ones with nothing left by name, and none without streets', () => {
      const listed = lib.listRegions([...regionProps(), region(6, 'Alder', 1), region(7, 'Zenith', 1)]);
      expect(listed.map(({ props, need }) => `${props.name}:${need}`)).toEqual([
        'Argonne Park:explore', 'Cedar Lane:explore', 'Phelps Park:recheck',
        'Alder:null', 'Windsor Park:null', 'Zenith:null',
      ]);
    });

    it('is empty for a city with no neighborhoods', () => {
      expect(lib.listRegions([])).toEqual([]);
    });

    it('counts as done only what is done on current imagery, when only that counts', () => {
      const listed = lib.listRegions([...regionProps(), region(6, 'Alder', 1)], 'current');
      expect(listed.map(({ props, need }) => `${props.name}:${need}`)).toEqual([
        'Argonne Park:explore', 'Cedar Lane:explore', 'Phelps Park:explore', 'Alder:null', 'Windsor Park:null',
      ]);
    });
  });

  describe('findRegions', () => {
    const names = (found) => found.map(({ props }) => props.name);
    const listed = () => lib.listRegions([
      region(1, 'Côte-des-Neiges', 0.2), region(2, 'Cote Saint-Luc', 0.4), region(3, 'Niño Jesús', 0.6),
      region(4, 'Old Port', 1), region(5, 'İstiklal', 0.8),
    ]);

    it('folds case and accents on both sides, so a name can be typed on any keyboard', () => {
      expect(lib.foldName('  CÔTE-des-Neiges ')).toBe('cote-des-neiges');
      expect(lib.foldName('Niño')).toBe('nino');
      expect(lib.foldName(null)).toBe('');
      expect(lib.foldName(undefined)).toBe('');
      expect(names(lib.findRegions(listed(), 'cote'))).toEqual(['Côte-des-Neiges', 'Cote Saint-Luc']);
      expect(names(lib.findRegions(listed(), 'CÔTE'))).toEqual(['Côte-des-Neiges', 'Cote Saint-Luc']);
      expect(names(lib.findRegions(listed(), 'nino'))).toEqual(['Niño Jesús']);
    });

    it('matches anywhere in the name, and keeps the list order', () => {
      expect(names(lib.findRegions(listed(), 'neiges'))).toEqual(['Côte-des-Neiges']);
      expect(names(lib.findRegions(listed(), 'o'))).toEqual(['Côte-des-Neiges', 'Cote Saint-Luc', 'Niño Jesús', 'Old Port']);
    });

    it('finds a neighborhood with nothing left to do, which the ranked list leaves out', () => {
      expect(lib.findRegions(listed(), 'port').map(({ props, need }) => [props.name, need])).toEqual([['Old Port', null]]);
    });

    it('returns everything for an empty or blank search, and nothing for one that matches no name', () => {
      expect(lib.findRegions(listed(), '')).toHaveLength(5);
      expect(lib.findRegions(listed(), '   ')).toHaveLength(5);
      expect(lib.findRegions(listed(), 'zzz')).toEqual([]);
    });
  });

  describe('reportUrl', () => {
    it('is the backend\'s link, when it is a path on this site', () => {
      expect(lib.reportUrl(region(7, 'A', 0.5))).toBe('/report/neighborhood/7');
    });

    it('is nothing without one, or for anything that is not a path on this site', () => {
      expect(lib.reportUrl(region(7, 'A', 0.5, { report: false }))).toBeNull();
      const elsewhere = ['//elsewhere.example/x', '/\\elsewhere.example/x', '/\t/elsewhere.example/x', '/a\\b',
        'https://elsewhere.example/x', 'javascript:alert(1)', '', 7, null];
      for (const bad of elsewhere) {
        expect(lib.reportUrl({ ...region(7, 'A', 0.5), report_url: bad })).toBeNull();
      }
    });
  });

  describe('cardActions', () => {
    /** @returns {Array} Each button as `kind:primary|secondary[:cta]`, then whether the phone's note shows. */
    const actions = (props, options) => {
      const { actions: buttons, mobileNote } = lib.cardActions(props, options);
      return [...buttons.map((action) => [
        action.kind, action.primary ? 'primary' : 'secondary', ...(action.cta ? [action.cta] : []),
      ].join(':')), mobileNote];
    };

    it('fills Explore while streets are left, with the report beside it', () => {
      expect(actions(region(1, 'A', 0.64))).toEqual(['explore:primary:explore', 'report:secondary', false]);
      expect(actions(region(1, 'A', 0.64, { outdated: 900 })))
        .toEqual(['explore:primary:explore', 'report:secondary', false]);
    });

    it('fills the report once every street is explored, and keeps Explore where it was', () => {
      expect(actions(region(3, 'B', 1, { outdated: 5000 })))
        .toEqual(['explore:secondary:reexplore', 'report:primary', false]);
      expect(actions(region(4, 'C', 1))).toEqual(['explore:secondary:anyway', 'report:primary', false]);
    });

    it('offers only Explore where there is no report, filled only while it is what the neighborhood needs', () => {
      expect(actions(region(1, 'A', 0.64, { report: false }))).toEqual(['explore:primary:explore', false]);
      expect(actions(region(3, 'B', 1, { outdated: 5000, report: false }))).toEqual(['explore:secondary:reexplore', false]);
      expect(actions(region(4, 'C', 1, { report: false }))).toEqual(['explore:secondary:anyway', false]);
    });

    it('never offers Explore on a phone: the report is the one button, and a note says where exploring happens', () => {
      expect(actions(region(1, 'A', 0.64), { mobile: true })).toEqual(['report:primary', true]);
      expect(actions(region(4, 'C', 1), { mobile: true })).toEqual(['report:primary', true]);
      expect(actions(region(1, 'A', 0.64, { report: false }), { mobile: true })).toEqual([true]);
    });

    it('offers nothing for a neighborhood without streets', () => {
      expect(actions(region(5, 'D', 1, { total: 0 }))).toEqual([false]);
      expect(actions(region(5, 'D', 1, { total: 0 }), { mobile: true })).toEqual([false]);
    });

    it('fills Explore for an explored neighborhood on older imagery when only current imagery counts', () => {
      const stale = region(3, 'B', 1, { outdated: 5000 });
      // The `cta` logged is what the neighborhood needs with every explored street counted, either way.
      expect(actions(stale, { measure: 'current' })).toEqual(['explore:primary:reexplore', 'report:secondary', false]);
      expect(actions(region(1, 'A', 0.64), { measure: 'current' }))
        .toEqual(['explore:primary:explore', 'report:secondary', false]);
      expect(actions(region(4, 'C', 1), { measure: 'current' }))
        .toEqual(['explore:secondary:anyway', 'report:primary', false]);
      expect(actions(stale, { measure: 'current', mobile: true })).toEqual(['report:primary', true]);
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
