/**
 * Tests for the shared label card's markup (frontend/js/common/label-card/labelCardHtml.js, #6125).
 *
 * The card is written into a psTooltip `data-ps-tooltip-html` attribute, so every test renders it the way psTooltip
 * does, through `util.sanitizeHtml`: what is asserted here is what a labeler gets, and a part the sanitizer would strip
 * (a `<button>`, say) fails here rather than vanishing silently on the page.
 */

import { loadModules, mockModule } from './loader.js';
import { makeCard } from './labelCardFixture.js';

// Keys come back as `key|{options}`, so a test can see both which string was asked for and what went into it.
mockModule('i18next', () => ({
  default: {
    t: (key, opts) => {
      globalThis.labelCardTCalls?.push([key, opts]);
      const values = { ...opts };
      delete values.interpolation;
      return Object.keys(values).length ? `${key}|${JSON.stringify(values)}` : key;
    },
  },
}));

let labelCardHtml;
let util;

beforeEach(async () => {
  ({ labelCardHtml, util } = await loadModules('frontend/js/common/label-card/labelCardHtml.js',
    'frontend/js/common/utilities.js'));
});

/**
 * @param {object} card - An API card.
 * @param {object} [options] - labelCardHtml's options.
 * @returns {HTMLElement} The card, rendered the way psTooltip renders it.
 */
function render(card, options) {
  const host = document.createElement('div');
  host.replaceChildren(util.sanitizeHtml(labelCardHtml(card, options)));
  return host;
}

describe('labelCardHtml', () => {
  test('lays the card out as settled: title, drawing, three photos, headline, rule, standard links', () => {
    const card = render(makeCard());
    expect(card.querySelector('.ps-label-card__title').textContent).toBe('Narrow');
    expect(card.querySelector('.ps-label-card__drawing img').getAttribute('src'))
      .toBe('/assets/images/label-cards/CurbRamp/tag-narrow/drawing.svg');
    expect([...card.querySelectorAll('.ps-label-card__photos img')].map((img) => img.getAttribute('src'))).toEqual([
      '/assets/images/label-cards/CurbRamp/tag-narrow/1.webp',
      '/assets/images/label-cards/CurbRamp/tag-narrow/2.webp',
      '/assets/images/label-cards/CurbRamp/tag-narrow/3.webp',
    ]);
    expect(card.querySelector('.ps-label-card__headline').textContent).toBe('Too narrow to roll down');
    expect(card.querySelector('.ps-label-card__rule').textContent).toContain('at least 4 feet wide');
    const link = card.querySelector('.ps-label-card__standards a');
    expect(link.getAttribute('href')).toBe('https://www.access-board.gov/prowag/technical.html#r304511');
    expect(link.textContent).toContain('PROWAG R304.5.1.1');
  });

  test('marks the text with the card\'s language, which can differ from the page\'s', () => {
    expect(render(makeCard()).querySelector('.ps-label-card').getAttribute('lang')).toBe('en');
  });

  test('escapes every field, so card text can never become markup', () => {
    const evil = '<img src=x onerror="window.pwned=1">"\'&';
    const card = render(makeCard({
      title: evil,
      headline: evil,
      rule: evil,
      drawing_alt: evil,
      standard_links: [{ label: evil, url: 'https://example.org/?q=" onmouseover="window.pwned=1' }],
      photos: makeCard().photos.map((p) => ({ ...p, alt: evil, short_credit: evil })),
    }));
    expect(card.querySelector('.ps-label-card__title').textContent).toBe(evil);
    expect(card.querySelector('.ps-label-card__headline').textContent).toBe(evil);
    expect(card.querySelector('.ps-label-card__rule').textContent).toBe(evil);
    expect(card.querySelector('.ps-label-card__drawing img').getAttribute('alt')).toBe(evil);
    expect(card.querySelector('.ps-label-card__standards a').textContent).toContain(evil);
    expect(card.querySelector('.ps-label-card__standards a').getAttribute('href'))
      .toBe('https://example.org/?q=" onmouseover="window.pwned=1');
    expect(card.querySelector('[onmouseover]')).toBeNull();
    for (const img of card.querySelectorAll('.ps-label-card__photos img')) expect(img.getAttribute('alt')).toBe(evil);
    expect(card.querySelector('.ps-label-card__credit').textContent).toContain(evil);
    // Only the images the card means to draw: one drawing, three photos.
    expect(card.querySelectorAll('img')).toHaveLength(4);
    expect(card.querySelector('script')).toBeNull();
    expect(window.pwned).toBeUndefined();
  });

  test('links only to http(s) addresses; any other scheme is dropped, text kept', () => {
    const card = render(makeCard({ standard_links: [{ label: 'Bad', url: 'javascript:alert(1)' }] }));
    expect(card.querySelector('.ps-label-card__standards a')).toBeNull();
    expect(card.querySelector('.ps-label-card__standards').textContent).toContain('Bad');
  });

  test('gives every image its alt text', () => {
    const card = render(makeCard());
    for (const img of card.querySelectorAll('img')) expect(img.getAttribute('alt')).toBeTruthy();
  });

  test('loads its images only when shown, and holds their boxes so the card does not jump', () => {
    const card = render(makeCard());
    for (const img of card.querySelectorAll('img')) {
      expect(img.getAttribute('width')).toBeTruthy();
      expect(img.getAttribute('height')).toBeTruthy();
    }
  });

  test('every link opens in a new tab, without a handle back to the tool, and says so', () => {
    const card = render(makeCard());
    const links = [...card.querySelectorAll('a')];
    expect(links.length).toBeGreaterThan(0);
    for (const a of links) {
      expect(a.getAttribute('target')).toBe('_blank');
      expect(a.relList.contains('noopener')).toBe(true);
      expect(a.querySelector('.sr-only')?.textContent ?? a.getAttribute('aria-label'))
        .toContain('common:label-card.new-tab');
    }
  });

  test('tags each link with what it leads to, for logging', () => {
    const card = render(makeCard());
    expect(card.querySelector('.ps-label-card__standards a').dataset.labelCardLink).toBe('standard');
    expect(card.querySelector('.ps-label-card__credit a').dataset.labelCardLink).toBe('credits');
  });

  test('a card with no photos has no photo row and no credit line', () => {
    const card = render(makeCard({ photos: [] }));
    expect(card.querySelector('.ps-label-card__photos')).toBeNull();
    expect(card.querySelector('.ps-label-card__credit')).toBeNull();
    expect(card.querySelector('.ps-label-card__drawing img')).not.toBeNull();
  });

  test('shows the shortcut key only when the host gives one', () => {
    expect(render(makeCard()).querySelector('.ps-label-card__key')).toBeNull();
    const key = render(makeCard(), { keyChar: 'N' }).querySelector('.ps-label-card__key');
    expect(key.textContent).toBe('common:label-card.press-to-add|{"key":"N"}');
  });

  test('leaves the standard links out when the host turns them off', () => {
    const card = render(makeCard(), { showStandards: false });
    expect(card.querySelector('.ps-label-card__standards')).toBeNull();
    expect(card.querySelector('.ps-label-card__rule')).not.toBeNull();
  });

  test('a card citing no standard has no links row', () => {
    expect(render(makeCard({ standard_links: [] })).querySelector('.ps-label-card__standards')).toBeNull();
  });

  describe('photo credits (#6148)', () => {
    test('one small line in the footer names the photos\' credits, photographers first, then links the full ones', () => {
      const credit = render(makeCard()).querySelector('.ps-label-card__foot .ps-label-card__credit');
      expect(credit.textContent.replace(/\s+/g, ' ').trim()).toBe(
        'common:label-card.photos Reaperexpress, Google Street View · common:label-card.credits',
      );
      const links = [...credit.querySelectorAll('a')];
      expect(links).toHaveLength(1);
      expect(links[0].getAttribute('href')).toBe('/labelingGuide/photoCredits#CurbRamp-tag-narrow');
      expect(links[0].getAttribute('aria-label'))
        .toBe('common:label-card.credits-label common:label-card.new-tab');
    });

    test('an all-Street-View card names Google once', () => {
      const photos = makeCard().photos.slice(0, 2);
      const credit = render(makeCard({ photos: [...photos, photos[0]] })).querySelector('.ps-label-card__credit');
      expect(credit.textContent).toContain('common:label-card.photos Google Street View ·');
    });

    test('shares the footer row with the standards, after them', () => {
      const foot = render(makeCard()).querySelector('.ps-label-card__foot');
      expect([...foot.children].map((el) => el.className))
        .toEqual(['ps-label-card__standards', 'ps-label-card__credit']);
    });

    test('names the photos without a link when the card has no credits page to link to', () => {
      const credit = render(makeCard({ credits_url: 'javascript:alert(1)' })).querySelector('.ps-label-card__credit');
      expect(credit.querySelector('a')).toBeNull();
      expect(credit.textContent).toContain('Reaperexpress');
    });

    test('no longer lists per-photo sources or a Credits disclosure on the card', () => {
      const card = render(makeCard());
      expect(card.querySelector('.ps-label-card__sources, .ps-label-card__credits, details')).toBeNull();
    });
  });

  describe('compact size (#6148)', () => {
    test('says only "Press S", so the title keeps its line', () => {
      const key = render(makeCard(), { keyChar: 'S', size: 'compact' }).querySelector('.ps-label-card__key');
      expect(key.textContent).toBe('common:label-card.press-key|{"key":"S"}');
    });

    const compact = (overrides) => render(makeCard(overrides), { keyChar: 'N', size: 'compact' });

    test('shows title, key, drawing and headline; the rule, photos and footer wait in a closed disclosure', () => {
      const card = compact();
      expect(card.querySelector('.ps-label-card').classList.contains('ps-label-card--compact')).toBe(true);
      expect(card.querySelector('.ps-label-card__key')).not.toBeNull();
      expect(card.querySelector('.ps-label-card__drawing img')).not.toBeNull();
      expect(card.querySelector('.ps-label-card__headline').closest('details')).toBeNull();
      const more = card.querySelector('details.ps-label-card__more');
      expect(more.hasAttribute('open')).toBe(false);
      expect(more.querySelector(':scope > summary').textContent).toBe('common:label-card.more');
      for (const part of ['__rule', '__photos', '__foot', '__credit']) {
        expect(card.querySelector(`.ps-label-card${part}`).closest('details')).toBe(more);
      }
    });

    test('its photos wait to load until the disclosure shows them', () => {
      const photos = [...compact().querySelectorAll('.ps-label-card__photos img')];
      expect(photos).toHaveLength(3);
      for (const img of photos) expect(img.getAttribute('loading')).toBe('lazy');
      // The full card shows its photos at once, so they load at once.
      for (const img of render(makeCard()).querySelectorAll('img')) expect(img.hasAttribute('loading')).toBe(false);
    });

    test('a card with no photos offers just the rule', () => {
      expect(compact({ photos: [] }).querySelector('summary').textContent).toBe('common:label-card.more-rule');
    });

    test('still describes its trigger by headline, rule and hint', () => {
      const described = [...compact().querySelectorAll('[data-ps-tooltip-describe]')];
      expect(described.map((el) => el.className)).toEqual([
        'ps-label-card__headline', 'ps-label-card__rule', 'ps-label-card__hint',
      ]);
    });

    test('widens to the full card when opened, so the photos and rule get the full width', async () => {
      const { readFileSync } = await import('node:fs');
      const css = readFileSync('frontend/css/components/label-card.css', 'utf8').replace(/\s+/g, ' ');
      expect(css).toContain('.ps-label-card--compact { width: calc(240px * var(--ui-scale, 1));');
      expect(css).toContain('.ps-label-card--compact:has(.ps-label-card__more[open]) { width: calc(380px');
    });
  });

  describe('what a screen reader is told', () => {
    test('the headline and rule are the description; the title names a pinned card', () => {
      const card = render(makeCard());
      const described = [...card.querySelectorAll('[data-ps-tooltip-describe]')];
      expect(described.map((el) => el.className)).toEqual([
        'ps-label-card__headline', 'ps-label-card__rule', 'ps-label-card__hint',
      ]);
      expect(card.querySelector('[data-ps-tooltip-title]').textContent).toBe('Narrow');
    });

    test('carries the Alt+Up hint for reaching the links from the keyboard', () => {
      expect(render(makeCard()).querySelector('.ps-label-card__hint').textContent)
        .toBe('common:label-card.keyboard-hint');
    });
  });

  describe('review round 1 (#6148)', () => {
    /** @returns {DocumentFragment} The raw markup, parsed without the sanitizer, so escaping alone is tested. */
    const raw = (card, options) => {
      const t = document.createElement('template');
      t.innerHTML = labelCardHtml(card, options);
      return t.content;
    };

    test('escapes the language, every image address and its alt even before the sanitizer', () => {
      const evil = '" onerror="window.pwned=1';
      const card = raw(makeCard({
        language: evil, drawing_url: `/d.svg${evil}`, drawing_alt: evil,
        photos: makeCard().photos.map((p) => ({ ...p, url: `/p.webp${evil}`, alt: evil })),
      }));
      expect(card.querySelector('[onerror]')).toBeNull();
      expect(card.querySelector('.ps-label-card').getAttribute('lang')).toBe(evil);
      expect(card.querySelector('.ps-label-card__drawing img').getAttribute('src')).toBe(`/d.svg${evil}`);
    });

    test('asks i18next to escape the shortcut key it puts into the header', () => {
      globalThis.labelCardTCalls = [];
      try {
        labelCardHtml(makeCard(), { keyChar: '<b>' });
        const call = globalThis.labelCardTCalls.find(([key]) => key === 'common:label-card.press-to-add');
        expect(call[1]).toMatchObject({ key: '<b>', interpolation: { escapeValue: true } });
      } finally {
        delete globalThis.labelCardTCalls;
      }
    });

    test('a card without a drawing has no empty drawing box', () => {
      const card = render(makeCard({ drawing_url: null, drawing_alt: null }));
      expect(card.querySelector('.ps-label-card__drawing')).toBeNull();
      expect(card.querySelector('img[src=""]')).toBeNull();
    });

    test('links send no referrer to the sites they open', () => {
      const card = raw(makeCard());
      for (const a of card.querySelectorAll('a')) expect(a.getAttribute('rel')).toBe('noopener noreferrer');
    });

    test('the keyboard hint goes once focus is in the card, which says it on the Mac too', async () => {
      const card = render(makeCard());
      expect(card.querySelector('.ps-label-card__hint').textContent).toBe('common:label-card.keyboard-hint');
      // jsdom applies no stylesheet, so the rule and the copy are checked where they live.
      const { readFileSync } = await import('node:fs');
      const css = readFileSync('frontend/css/components/label-card.css', 'utf8').replace(/\s+/g, ' ');
      expect(css).toContain('.ps-tooltip--pinned .ps-label-card__hint { display: none; }');
      const en = JSON.parse(readFileSync('public/locales/en/common.json', 'utf8'));
      expect(en['label-card']['keyboard-hint']).toMatch(/Alt\+↑.*Option\+↑/);
    });
  });

  test('a label-type card gets the type\'s colour dot, from util.misc', async () => {
    const card = render(makeCard({ kind: 'label_type', tag: null, title: 'Curb Ramp' }));
    const dot = card.querySelector('.ps-label-card__dot');
    expect(dot.getAttribute('aria-hidden')).toBe('true');
    const probe = document.createElement('div');
    probe.style.backgroundColor = util.misc.getLabelColors('CurbRamp');
    expect(dot.style.backgroundColor).toBe(probe.style.backgroundColor);
  });
});
