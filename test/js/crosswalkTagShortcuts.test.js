/**
 * The tag buttons and keyboard shortcuts Explore's context menu offers (frontend/js/common/utilitiesSidewalk.js). The
 * menu draws a button for every tag the city's `tag` table holds and throws on one that has no entry here, so the
 * entries have to track the tag names the backend serves. Merging tags (#4082) moves names and keys at once, which is
 * where a button with no name, or a tooltip underlining a letter other than its key, would slip in.
 */

import fs from 'fs';
import path from 'path';
import { loadModules, mockModule, REPO_ROOT } from './loader.js';

// Each entry's `text` then names the audit.json key it reads, which the tooltip checks below look up per locale.
mockModule('i18next', () => ({ default: { t: (key) => key } }));

const { util } = await loadModules('frontend/js/common/utilitiesSidewalk.js', 'frontend/js/common/utilities.js');

/**
 * One locale's file, parsed.
 * @param {string} locale - E.g. "fr".
 * @param {string} file - "common" or "audit".
 * @returns {object} The file's contents.
 */
const readLocale = (locale, file) =>
  JSON.parse(fs.readFileSync(path.join(REPO_ROOT, `public/locales/${locale}/${file}.json`), 'utf8'));

/** The tag names the English locale can label, which every other surface (filters, cards, Validate) looks up. */
const enTagNames = readLocale('en', 'common').tag;

/** The full locales; the en-US and en-NZ overlays only override a few English strings. */
const LOCALES = ['en', 'es', 'nl', 'de', 'fr', 'pt-BR', 'zh-TW'];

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
  // The tooltip shows the entry's string with the shortcut underlined, so every locale must have it and underline
  // the letter the key types.
  test.each(LOCALES)('names every Crosswalk tag in %s, underlining its key', (locale) => {
    const audit = readLocale(locale, 'audit');
    const wrong = Object.entries(tagInfo).flatMap(([tag, info]) => {
      const text = info.text.split('.').reduce((node, part) => node?.[part], audit);
      const underlined = /<tag-underline>(.)<\/tag-underline>/.exec(text ?? '')?.[1];
      return underlined?.toUpperCase() === info.keyChar ? [] : [`${tag}: ${text ?? `no ${info.text}`}`];
    });
    expect(wrong).toEqual([]);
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
