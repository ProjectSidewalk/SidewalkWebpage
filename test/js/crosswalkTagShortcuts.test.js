/**
 * The tag buttons and keyboard shortcuts Explore's context menu offers (frontend/js/common/utilitiesSidewalk.js). The
 * menu draws a button for every tag the city's `tag` table holds and throws on one that has no entry here, so the
 * entries have to track the tag names the backend serves. Crosswalk's `broken surface`, `uneven surface` and `bumpy`
 * became one tag, `bumpy/cracked surface` (#4082), on `R`, the key `broken surface` had.
 */

import fs from 'fs';
import path from 'path';
import { loadModules, REPO_ROOT } from './loader.js';

const { util } = await loadModules('frontend/js/common/utilitiesSidewalk.js', 'frontend/js/common/utilities.js');

/** The tag names the English locale can label, which every other surface (filters, cards, Validate) looks up. */
const enTagNames = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'public/locales/en/common.json'), 'utf8')).tag;

describe('Crosswalk tag shortcuts', () => {
  const tagInfo = util.misc.getLabelDescriptions('Crosswalk').tagInfo;

  test('offers the merged surface tag on R and none of the three tags it replaced (#4082)', () => {
    expect(tagInfo['bumpy/cracked surface']?.keyChar).toBe('R');
    for (const oldName of ['broken surface', 'uneven surface', 'bumpy']) {
      expect(tagInfo).not.toHaveProperty([oldName]);
    }
  });

  // The label-type keys fire while the menu is open, so a tag on one of them could never be picked by key.
  test('gives every Crosswalk tag its own key, none of them a label type\'s', () => {
    const keys = Object.values(tagInfo).map((info) => info.keyChar);
    expect(new Set(keys).size).toBe(keys.length);
    const labelTypeKeys = util.misc.VALID_LABEL_TYPES_WITHOUT_OTHER
      .map((labelType) => util.misc.getLabelDescriptions(labelType)?.keyChar)
      .filter(Boolean);
    expect(keys.filter((key) => labelTypeKeys.includes(key))).toEqual([]);
  });

  test('keeps SurfaceProblem\'s own bumpy tag', () => {
    expect(util.misc.getLabelDescriptions('SurfaceProblem').tagInfo).toHaveProperty(['bumpy']);
  });
});

describe('tag names', () => {
  // i18next reads a colon as its namespace separator, so the surfaces look a tag up with each colon as a dash.
  test('every tag with a shortcut has an English name for the other tag surfaces', () => {
    const missing = util.misc.VALID_LABEL_TYPES
      .flatMap((labelType) => Object.keys(util.misc.getLabelDescriptions(labelType)?.tagInfo ?? {}))
      .filter((tag) => !(tag.replace(/:/g, '-') in enTagNames));
    expect(missing).toEqual([]);
  });
});
