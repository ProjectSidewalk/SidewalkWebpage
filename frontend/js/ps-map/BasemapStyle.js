/**
 * The full-page maps' basemap: a MapLibre style over our own copies of the Protomaps tiles (#6164).
 *
 * The layers are Protomaps' own, from the package it publishes for the tile schema BasemapService cuts
 * (`SchemaMajorVersion`); only the colors are chosen here. Light is grays from the main.css tokens, so the streets,
 * regions and labels drawn over the map are the only color on it. Dark is Protomaps' dark flavor with darker water.
 */

import { layers, namedFlavor } from '@protomaps/basemaps';
import { MinimapStyle } from '../explore/navigation/MinimapStyle.js';
import { BasemapArchives } from './BasemapArchives.js';

/**
 * @typedef {object} Basemap - What /cityMapParams gives a map to draw from.
 * @property {string[]} archives - The tile archives' URLs, most detailed first; empty before a city's first build.
 * @property {string} glyphsUrl - The URL pattern MapLibre fetches label glyphs from.
 * @property {string} spriteUrl - The map icons' URL, with `{flavor}` where the flavor's name goes.
 */

export class BasemapStyle {
  /** Id of the vector source every basemap layer draws from. */
  static SOURCE_ID = 'basemap';

  /**
   * The `text-font` for a page's own text layers. It has to be a font the server has: Regular and Medium are the
   * weights it does (#6180); see docs/upgrading-libraries.md → basemap-glyphs.
   */
  static TEXT_FONT = ['Noto Sans Regular'];

  /** The heavier `text-font` for a page's own text layers, for what a label stresses (#6180). */
  static TEXT_FONT_MEDIUM = ['Noto Sans Medium'];

  /**
   * The tiles' name for a UI language: names are keyed by bare language, except Chinese, which comes by script.
   * @param {string} language - A BCP 47 tag ('pt-BR').
   * @returns {string} The language as the tiles key it ('pt').
   */
  static #tileLanguage(language) {
    const [base, ...rest] = language.split('-');
    if (base !== 'zh') return base;
    // Taiwan, Hong Kong and Macau read traditional characters.
    return rest.some((part) => ['TW', 'HK', 'MO', 'Hant'].includes(part)) ? 'zh-Hant' : 'zh-Hans';
  }

  /**
   * The gray halfway between two tokens. The neutral ramp's steps are further apart than the quiet differences a
   * basemap is drawn in (land against a park, a road against land).
   * @param {string} a - A token's hex color: `#rrggbb`, or the `#rgb` a built stylesheet shortens `#ffffff` to.
   * @param {string} b - Another's.
   * @returns {string} The color between them.
   */
  static #between(a, b) {
    const channels = (hex) => {
      const digits = hex.trim().replace('#', '');
      const pairs = digits.length === 3 ? [...digits].map((digit) => digit + digit) : digits.match(/../g);
      return pairs.map((pair) => Number.parseInt(pair, 16));
    };
    const [first, second] = [channels(a), channels(b)];
    return `rgb(${first.map((value, i) => Math.round((value + second[i]) / 2)).join(', ')})`;
  }

  /**
   * The light flavor's colors, read from the tokens when a style is built, after main.css has loaded.
   * @returns {import('@protomaps/basemaps').Flavor} Every color the layers ask for.
   */
  static #lightFlavor() {
    const token = MinimapStyle.token;
    const between = BasemapStyle.#between;
    const white = token('--color-neutral-white', '#FFFFFF');
    const gray100 = token('--color-neutral-100', '#F0F0F0');
    const gray200 = token('--color-neutral-200', '#E1E1E1');
    const gray300 = token('--color-neutral-300', '#D1D1D1');
    const land = between(white, gray100);
    const area = gray100;
    const built = between(gray100, gray200);
    const water = between(gray200, gray300);
    const name = token('--color-neutral-700', '#6B6B6B');
    const faintName = token('--color-neutral-600', '#8F8F8F');
    return {
      background: land,
      earth: land,
      water,
      park_a: area, park_b: area, wood_a: area, wood_b: area, scrub_a: area, scrub_b: area, zoo: area,
      hospital: area, industrial: area, school: area, military: area, aerodrome: area,
      pedestrian: area, glacier: white, sand: area, beach: area,
      runway: built, pier: built, buildings: built,

      // A road is white, barely lighter than the land, with an edge a shade darker: enough to read a street grid up
      // close, and next to nothing from across the city, where the data is what should show.
      other: white, minor_service: white, minor_a: white, minor_b: white, link: white, major: white, highway: white,
      minor_service_casing: area, minor_casing: area, link_casing: gray200,
      major_casing_late: gray200, highway_casing_late: gray200,
      major_casing_early: gray200, highway_casing_early: gray200,
      bridges_other: white, bridges_minor: white, bridges_link: white, bridges_major: white, bridges_highway: white,
      bridges_other_casing: area, bridges_minor_casing: area, bridges_link_casing: gray200,
      bridges_major_casing: gray200, bridges_highway_casing: gray200,
      tunnel_other: area, tunnel_minor: area, tunnel_link: area, tunnel_major: area, tunnel_highway: area,
      tunnel_other_casing: gray200, tunnel_minor_casing: gray200, tunnel_link_casing: gray200,
      tunnel_major_casing: gray200, tunnel_highway_casing: gray200,
      railway: gray300,
      boundaries: faintName,

      roads_label_minor: name, roads_label_minor_halo: white,
      roads_label_major: name, roads_label_major_halo: white,
      ocean_label: name,
      subplace_label: name, subplace_label_halo: white,
      city_label: name, city_label_halo: white,
      state_label: faintName, state_label_halo: white,
      country_label: name,
      address_label: faintName, address_label_halo: white,
    };
  }

  /**
   * Protomaps' dark flavor with the water darker than the land, which is where the data is. The land's color is
   * also what shows before the tiles arrive, so water doesn't start out lighter than the land and then flip.
   * @returns {import('@protomaps/basemaps').Flavor} Every color the layers ask for.
   */
  static #darkFlavor() {
    const token = MinimapStyle.token;
    const dark = namedFlavor('dark');
    const water = BasemapStyle.#between(
      token('--color-neutral-900', '#242424'), token('--color-neutral-black', '#000000'));
    return { ...dark, background: dark.earth, water };
  }

  /**
   * @param {Basemap} basemap - The tiles, glyphs and icons to draw from.
   * @param {object} options
   * @param {string} options.language - The UI language; place names show in it where the tiles have them.
   * @param {boolean} [options.dark=false] - The dark flavor, for a page with a dark theme.
   * @returns {maplibregl.StyleSpecification} A MapLibre style.
   */
  static build(basemap, { language, dark = false }) {
    const flavorName = dark ? 'dark' : 'light';
    const colors = dark ? BasemapStyle.#darkFlavor() : BasemapStyle.#lightFlavor();
    const flavor = { ...colors, bold: BasemapStyle.TEXT_FONT[0] };
    if (basemap.archives.length === 0) {
      const background = { id: 'background', type: 'background', paint: { 'background-color': flavor.background } };
      // The glyphs stay: a page's own text layers need them whether or not there are tiles under them.
      return /** @type {maplibregl.StyleSpecification} */ (
        { version: 8, glyphs: basemap.glyphsUrl, sources: {}, layers: [background] });
    }
    return {
      version: 8,
      glyphs: basemap.glyphsUrl,
      // MapLibre only takes an absolute sprite URL.
      sprite: new URL(basemap.spriteUrl.replace('{flavor}', flavorName), window.location.href).href,
      sources: {
        [BasemapStyle.SOURCE_ID]: { type: 'vector', url: BasemapArchives.sourceUrl(basemap.archives) },
      },
      layers: layers(BasemapStyle.SOURCE_ID, flavor, { lang: BasemapStyle.#tileLanguage(language) }),
    };
  }
}
