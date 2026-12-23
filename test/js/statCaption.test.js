/**
 * The short counts in AI captions (#6092). `test/models/utils/CompactCountSpec.scala` holds the server's half to the
 * same table, so a caption reads the same whichever side filled it in.
 */

import { describe, expect, test } from 'vitest';
import { compactCount, peopleCount, showAiCaptions } from '../../frontend/js/common/statCaption.js';

const written = (lang, ...counts) => counts.map((count) => compactCount(count, lang));

describe('compactCount', () => {
  test('English shortens from a thousand up, with a decimal only after a single digit', () => {
    expect(written('en', 14, 942, 2907, 9418, 9960, 12962, 123421, 1234567))
      .toEqual(['14', '942', '2.9K', '9.4K', '10K', '13K', '123K', '1.2M']);
  });

  test('a count that rounds up to the next unit is written in that unit', () => {
    expect(written('en', 999499, 999500)).toEqual(['999K', '1M']);
  });

  test('a count exactly halfway rounds up', () => {
    expect(written('en', 1150, 1450, 9949, 9950, 12500, 1150000))
      .toEqual(['1.2K', '1.5K', '9.9K', '10K', '13K', '1.2M']);
    expect(written('zh-TW', 11500)).toEqual(['1.2萬']);
    expect(written('de', 1150000)).toEqual(['1,2 Mio.']);
    expect(written('es', 1150)).toEqual(['1,2 mil']);
  });

  test('each language uses its own units and separators', () => {
    expect(written('de', 2907, 123421, 1234567)).toEqual(['2.907', '123.421', '1,2 Mio.']);
    expect(written('es', 123421)).toEqual(['123 mil']);
    expect(written('fr', 123421)).toEqual(['123 k']);
    expect(written('nl', 123421)).toEqual(['123K']);
    expect(written('pt-BR', 123421)).toEqual(['123 mil']);
    expect(written('zh-TW', 2907, 12962, 123421)).toEqual(['2,907', '1.3萬', '12萬']);
  });
});

describe('showAiCaptions', () => {
  test('shows a share with a count, in the page\'s language, and hides one without', () => {
    document.documentElement.lang = 'es';
    document.body.innerHTML = `
      <span data-ai-stat="labels" hidden>+<span data-ai-count>0</span> por IA</span>
      <span data-ai-stat="validations">+<span data-ai-count>5</span> por IA</span>`;

    showAiCaptions(document, { labels: 123421, validations: 0 });

    const [labels, validations] = /** @type {HTMLElement[]} */ ([...document.querySelectorAll('[data-ai-stat]')]);
    expect(labels.hidden).toBe(false);
    expect(labels.textContent).toBe('+123 mil por IA');
    expect(validations.hidden).toBe(true);
  });
});

describe('peopleCount', () => {
  test('takes AI\'s part off the total, treating a missing part as none', () => {
    expect(peopleCount(100, 30)).toBe(70);
    expect(peopleCount(100, undefined)).toBe(100);
    expect(peopleCount(undefined, undefined)).toBe(0);
  });
});
