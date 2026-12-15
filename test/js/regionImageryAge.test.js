/**
 * Tests for the neighborhood card's imagery-age sentence (frontend/js/ps-map/regionImageryAge.js, #6150): which
 * sentence each state gets, and that a neighborhood is asked about once.
 */

import { loadModules, useUtil } from './loader.js';
import { stubI18n, stubImageryAge } from './support/regionProgressHarness.js';

describe('regionImageryAge', () => {
  let age;

  beforeEach(async () => {
    stubI18n();
    useUtil({
      isMetric: () => true,
      longDistanceToString: (km, _precision, withUnit = true) => `${km.toFixed(1)}${withUnit ? ' km' : ''}`,
      distanceToString: (m) => `${m} m`,
    });
    age = await loadModules('frontend/js/ps-map/regionImageryAge.js');
  });

  const behind = (more = {}) => ({
    region_id: 7,
    state: 'behind',
    behind_percent: 28,
    behind_distance_m: 31000,
    explored_year: 2022,
    newest_year: 2026,
    ...more,
  });

  describe('imageryAgeText', () => {
    it('says how much is behind, since when, and how new the imagery now is', () => {
      expect(age.imageryAgeText(behind())).toBe(
        'progress-age-behind percent=28% distance=31.0 km explored=2022 newest=2026',
      );
    });

    it('invites exploring again only when asked to, in a message of its own', () => {
      expect(age.imageryAgeText(behind(), { exploreAgain: true })).toMatch(/^progress-age-behind-explore /);
    });

    it('says a neighborhood explored on the newest imagery is current', () => {
      expect(age.imageryAgeText({ region_id: 7, state: 'current' })).toBe('progress-age-current');
    });

    it('says nothing of a neighborhood nobody has explored, or of an answer missing its years', () => {
      expect(age.imageryAgeText({ region_id: 7, state: 'unexplored' })).toBeNull();
      expect(age.imageryAgeText(behind({ explored_year: undefined }))).toBeNull();
    });
  });

  describe('fetchImageryAge', () => {
    it('asks once per neighborhood, and again after a failure', async () => {
      const fetched = stubImageryAge({ 7: behind() });
      expect(await age.fetchImageryAge(7)).toEqual(behind());
      await age.fetchImageryAge(7);
      expect(fetched).toHaveBeenCalledTimes(1);
      expect(await age.fetchImageryAge(8)).toBeNull();
      await age.fetchImageryAge(8);
      expect(fetched).toHaveBeenCalledTimes(3);
    });
  });
});
