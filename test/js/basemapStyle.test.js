/**
 * frontend/js/ps-map/BasemapStyle.js: the full-page maps' basemap style (#6164).
 *
 * The layers are the real ones Protomaps' package builds, so these check not the layers but what the style asks the
 * browser to fetch (the archives, only fonts and icons the server has) and that every layer got a color.
 */

import { loadModules, mockModule } from './loader.js';

mockModule('frontend/js/ps-map/BasemapArchives.js', () => ({
  BasemapArchives: { sourceUrl: (urls) => `basemap://${urls.join('+')}` },
}));

const { BasemapStyle } = await loadModules('frontend/js/ps-map/BasemapStyle.js');

const BASEMAP = {
  archives: ['/basemap/basemap-1.pmtiles', '/basemap/world-1.pmtiles'],
  glyphsUrl: '/basemap/glyphs/{fontstack}/{range}.pbf',
  spriteUrl: '/basemap/sprites/{flavor}',
};

/** The font folders under public/vendor/basemap-glyphs/. */
const SERVED_FONTS = ['Noto Sans Regular', 'Noto Sans Medium', 'Noto Sans Italic', 'Noto Sans Devanagari Regular v1'];

/**
 * Every string anywhere in a value, however nested.
 * @param {any} value - A style, layer or expression.
 * @returns {string[]} Its strings.
 */
const stringsIn = (value) => {
  if (typeof value === 'string') return [value];
  if (value && typeof value === 'object') return Object.values(value).flatMap(stringsIn);
  return [];
};

describe('BasemapStyle', () => {
  test('draws every layer from one source that reads the archives, most detailed first', () => {
    const style = BasemapStyle.build(BASEMAP, { language: 'en' });
    expect(style.sources).toEqual({
      basemap: { type: 'vector', url: 'basemap:///basemap/basemap-1.pmtiles+/basemap/world-1.pmtiles' },
    });
    const sources = new Set(style.layers.filter((layer) => layer.type !== 'background').map((layer) => layer.source));
    expect([...sources]).toEqual(['basemap']);
    expect(style.layers.length).toBeGreaterThan(40);
  });

  test('points at the server\'s own glyphs and icons, the icons by absolute URL', () => {
    const style = BasemapStyle.build(BASEMAP, { language: 'en' });
    expect(style.glyphs).toBe('/basemap/glyphs/{fontstack}/{range}.pbf');
    expect(style.sprite).toBe('http://localhost/basemap/sprites/light');
  });

  test.each([false, true])('asks only for fonts the server has (dark: %s)', (dark) => {
    const style = BasemapStyle.build(BASEMAP, { language: 'en', dark });
    const fonts = stringsIn(style.layers).filter((text) => text.startsWith('Noto Sans'));
    expect(fonts.length).toBeGreaterThan(0);
    expect(fonts.filter((font) => !SERVED_FONTS.includes(font))).toEqual([]);
  });

  test.each([false, true])('gives every layer its colors (dark: %s)', (dark) => {
    // A color the flavor left out reaches MapLibre as undefined, which it draws as black.
    const style = BasemapStyle.build(BASEMAP, { language: 'en', dark });
    for (const layer of style.layers) {
      for (const [property, value] of Object.entries(layer.paint ?? {})) {
        expect(value, `${layer.id} ${property}`).toBeDefined();
        expect(JSON.stringify(value), `${layer.id} ${property}`).not.toContain('null');
      }
    }
  });

  test('the light map is drawn in grays alone, so the data over it is the only color', () => {
    const style = BasemapStyle.build(BASEMAP, { language: 'en' });
    const colors = stringsIn(style.layers.map((layer) => layer.paint ?? {})).filter((text) => /^(#|rgb)/.test(text));
    expect(colors.length).toBeGreaterThan(20);
    const tinted = colors.filter((color) => {
      const channels = color.startsWith('#')
        ? [1, 3, 5].map((start) => Number.parseInt(color.slice(start, start + 2), 16))
        : color.match(/\d+/g).slice(0, 3).map(Number);
      return new Set(channels).size > 1;
    });
    expect([...new Set(tinted)]).toEqual([]);
  });

  test('a built stylesheet\'s shortened colors give the same map', async () => {
    // The production build writes `#FFFFFF` as `#fff`, and a token is read back as the stylesheet wrote it.
    const longhand = BasemapStyle.build(BASEMAP, { language: 'en' });
    document.documentElement.style.setProperty('--color-neutral-white', '#fff');
    try {
      const fresh = await loadModules('frontend/js/ps-map/BasemapStyle.js');
      const shorthand = fresh.BasemapStyle.build(BASEMAP, { language: 'en' });
      const mixed = (style) => stringsIn(style.layers).filter((text) => text.startsWith('rgb('));
      expect(mixed(shorthand).length).toBeGreaterThan(0);
      expect(mixed(shorthand)).toEqual(mixed(longhand));
    } finally {
      document.documentElement.style.removeProperty('--color-neutral-white');
    }
  });

  test('the dark map\'s water is a gray darker than its land', () => {
    const dark = BasemapStyle.build(BASEMAP, { language: 'en', dark: true });
    const fill = (id) => dark.layers.find((layer) => layer.id === id).paint['fill-color'];
    const channels = (color) => (color.startsWith('#')
      ? [1, 3, 5].map((start) => Number.parseInt(color.slice(start, start + 2), 16))
      : color.match(/\d+/g).slice(0, 3).map(Number));
    const [water, land] = [channels(fill('water')), channels(fill('earth'))];
    expect(new Set(water).size).toBe(1);
    expect(water[0]).toBeLessThan(Math.min(...land));
  });

  test.each([
    ['still loading its tiles', BASEMAP],
    ['with no archive yet', { ...BASEMAP, archives: [] }],
  ])('a dark map %s is the land\'s color', (_state, basemap) => {
    const land = BasemapStyle.build(BASEMAP, { language: 'en', dark: true })
      .layers.find((layer) => layer.id === 'earth').paint['fill-color'];
    const style = BasemapStyle.build(basemap, { language: 'en', dark: true });
    expect(style.layers.find((layer) => layer.id === 'background').paint['background-color']).toBe(land);
  });

  test('the dark flavor has its own colors and icons', () => {
    const light = BasemapStyle.build(BASEMAP, { language: 'en' });
    const dark = BasemapStyle.build(BASEMAP, { language: 'en', dark: true });
    const background = (style) => style.layers.find((layer) => layer.id === 'background').paint['background-color'];
    expect(dark.sprite).toBe('http://localhost/basemap/sprites/dark');
    expect(background(dark)).not.toBe(background(light));
  });

  test.each([
    ['pt-BR', 'name:pt'],
    ['en-US', 'name:en'],
    ['es', 'name:es'],
    ['zh-TW', 'name:zh-Hant'],
    ['zh-CN', 'name:zh-Hans'],
    ['zh', 'name:zh-Hans'],
  ])('names places in the reader\'s language: %s reads %s', (language, key) => {
    const style = BasemapStyle.build(BASEMAP, { language });
    expect(stringsIn(style.layers)).toContain(key);
  });

  test('a city with no archive yet gets a plain background, with the glyphs a page\'s own text layers need', () => {
    const style = BasemapStyle.build({ ...BASEMAP, archives: [] }, { language: 'en' });
    expect(style.sources).toEqual({});
    expect(style.layers.map((layer) => layer.type)).toEqual(['background']);
    expect(style.glyphs).toBe('/basemap/glyphs/{fontstack}/{range}.pbf');
    expect(style.sprite).toBeUndefined();
  });

  test('offers a page\'s own text layers a font the server has', () => {
    expect(BasemapStyle.TEXT_FONT.filter((font) => !SERVED_FONTS.includes(font))).toEqual([]);
    expect(BasemapStyle.TEXT_FONT_MEDIUM.filter((font) => !SERVED_FONTS.includes(font))).toEqual([]);
  });
});
