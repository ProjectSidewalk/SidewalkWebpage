/**
 * Tests for the AccessScore sidebar's "Color by grade" option (#6151): which units offer it, and what it reports. The
 * two panels the sidebar composes have suites of their own and are stubbed out here.
 */

import { loadModules, mockModule } from './loader.js';

mockModule('i18next', () => ({ default: { language: 'en', exists: () => true, t: (key) => key } }));
mockModule('frontend/js/access-score/AccessScoreSlopePanel.js', () => ({
  AccessScoreSlopePanel: class { setState() {} },
}));
mockModule('frontend/js/access-score/AccessScoreWeightsPanel.js', () => ({
  AccessScoreWeightsPanel: class {
    onChange() {}
    setWeights() {}
  },
}));

const CONFIG = { grade: { sources: [{ dem_source: 'dem' }], map_class_breaks: [0.05] }, place_categories: [] };
const BREAKS = [0.05, 0.15];

describe('AccessScoreSidebar, the grade option', () => {
  let AccessScoreSidebar;
  let changes;

  beforeAll(async () => {
    ({ AccessScoreSidebar } = await loadModules('frontend/js/access-score/AccessScoreSidebar.js'));
  });

  function mount({ unit = 'streets', config = CONFIG, regionGradeBreaks = BREAKS } = {}) {
    document.body.innerHTML = `
      <div id="filter-sidebar">
        <input type="radio" name="acs-unit" value="streets"><input type="radio" name="acs-unit" value="regions">
        <div id="acs-place-categories"></div><button id="acs-places-toggle-all"></button>
        <button id="acs-places-toggle"></button><span id="acs-places-summary"></span>
        <input type="checkbox" id="acs-show-clusters">
        <div id="acs-street-options"><input type="checkbox" id="acs-show-unaudited"></div>
        <div id="acs-grade-option" hidden><input type="checkbox" id="acs-show-grade"></div>
      </div>`;
    changes = [];
    const sidebar = new AccessScoreSidebar(document.getElementById('filter-sidebar'), config, () => null,
      { regionGradeBreaks });
    sidebar.setState({ unit, weights: {}, showUnaudited: true, showGrade: false, showClusters: true, slope: null,
      placeCategories: [] });
    sidebar.onChange((partial, meta) => changes.push({ partial, meta }));
  }

  const optionHidden = () => document.getElementById('acs-grade-option').hidden;
  const pick = (unit) => /** @type {HTMLElement} */ (document.querySelector(`[value="${unit}"]`)).click();

  test('is offered in both units of a city with grades, and reports the unit it was set in', () => {
    mount();
    expect(optionHidden()).toBe(false);
    document.getElementById('acs-show-grade').click();
    expect(changes.at(-1)).toEqual({
      partial: { showGrade: true }, meta: { kind: 'ShowGrade', value: 'true_unit=streets', final: true },
    });
    pick('regions');
    expect(optionHidden()).toBe(false);
    document.getElementById('acs-show-grade').click();
    expect(changes.at(-1).meta.value).toBe('false_unit=regions');
  });

  test.each([[null], [[]]])('steps aside in neighborhoods with classes %j, and returns with streets', (breaks) => {
    mount({ unit: 'regions', regionGradeBreaks: breaks });
    expect(optionHidden()).toBe(true);
    pick('streets');
    expect(optionHidden()).toBe(false);
    pick('regions');
    expect(optionHidden()).toBe(true);
  });

  test('is never offered in a city with no elevation source', () => {
    mount({ config: { ...CONFIG, grade: { sources: [], map_class_breaks: [0.05] } }, regionGradeBreaks: null });
    expect(optionHidden()).toBe(true);
  });
});
