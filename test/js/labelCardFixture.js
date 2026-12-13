/**
 * Test helper: label cards shaped exactly as `GET /v3/api/labelCards` serves them (models.api.LabelCardForApi), so the
 * card module's suites read the same keys the real endpoint writes.
 */

/**
 * @param {object} [overrides] - Fields to replace on the CurbRamp `narrow` card.
 * @returns {object} One API card item.
 */
function makeCard(overrides = {}) {
  return {
    kind: 'tag',
    label_type: 'CurbRamp',
    tag: 'narrow',
    validation_reason: null,
    language: 'en',
    title: 'Narrow',
    headline: 'Too narrow to roll down',
    rule: 'The ramp should be at least 4 feet wide, not counting the sloped sides.',
    standard_links: [{ label: 'PROWAG R304.5.1.1', url: 'https://www.access-board.gov/prowag/technical.html#r304511' }],
    drawing_url: '/assets/images/label-cards/CurbRamp/tag-narrow/drawing.svg',
    drawing_alt: 'Drawing: a curb ramp much narrower than the wheelchair rider beside it',
    photos: [
      {
        url: '/assets/images/label-cards/CurbRamp/tag-narrow/1.webp',
        alt: 'A narrow concrete ramp between two planters.',
        credit: 'Image: Google Street View (Chicago, 2021-06), via Project Sidewalk',
        short_credit: 'Google Street View',
        author: null, license: null, license_url: null,
        source_url: 'https://www.google.com/maps/@?api=1&map_action=pano&pano=abc',
      },
      {
        url: '/assets/images/label-cards/CurbRamp/tag-narrow/2.webp',
        alt: 'A ramp no wider than a stroller.',
        credit: 'Image: Google Street View (Seattle, 2022-08), via Project Sidewalk',
        short_credit: 'Google Street View',
        author: null, license: null, license_url: null,
        source_url: 'https://www.google.com/maps/@?api=1&map_action=pano&pano=def',
      },
      {
        url: '/assets/images/label-cards/CurbRamp/tag-narrow/3.webp',
        alt: 'A wide ramp, the look-alike that is not narrow.',
        credit: 'Photo: Reaperexpress, "Wide ramp", CC BY-SA 4.0, via Wikimedia Commons, cropped',
        short_credit: 'Reaperexpress',
        author: 'Reaperexpress', license: 'CC BY-SA 4.0',
        license_url: 'https://creativecommons.org/licenses/by-sa/4.0/',
        source_url: 'https://commons.wikimedia.org/wiki/File:Wide_ramp.jpg',
      },
    ],
    credits_url: '/labelingGuide/photoCredits#CurbRamp-tag-narrow',
    ...overrides,
  };
}

/**
 * @param {string} labelType
 * @param {object} [overrides]
 * @returns {object} A label-type card for `labelType`.
 */
function makeTypeCard(labelType, overrides = {}) {
  return makeCard({ kind: 'label_type', label_type: labelType, tag: null, title: labelType, ...overrides });
}

export { makeCard, makeTypeCard };
