/**
 * The /v3/api-docs/dataset preview (#5055): the highlights of /v3/api/dataset as a two-column table. Pins the field
 * names the renderer reads, so a rename in the API fails here and not silently in the browser.
 */

import { loadModules } from './loader.js';

const DATASET = {
  city_name: 'Seattle',
  state_name: 'WA',
  country_name: 'USA',
  launch_date: '2019-03-12',
  imagery_sources: { gsv: 261845, mapillary: 12 },
  taxonomy_version: '3',
  labeling_protocol_version: '2',
  clustering: { code_version: '4' },
  record_counts: { labels: 261857, human_labels: 261857, ai_labels: 0, validations: 439478,
    human_validations: 252275, ai_validations: 187203, label_edits: 3082, label_clusters: 127902, streets: 16329,
    regions: 91 },
  // The first label's time is still the evening of March 4 in the tests' own time zone.
  temporal_coverage: { first_label: '2019-03-05T02:03:30.272Z', last_label: '2026-11-20T21:05:26.247Z',
    first_image_capture: '2007-08', last_image_capture: '2025-10' },
  contributors: { labelers: { human: 2811, ai: 0 }, validators: { human: 1930, ai: 1 } },
  license: { name: 'CC0 1.0' },
};

/**
 * @param {number} year
 * @param {number} month - 1 to 12.
 * @param {number} [day] - Left out for a date known only to the month.
 * @returns {string} "Mar 5, 2019", or "Aug 2007" without a day, in this machine's language.
 */
function written(year, month, day) {
  return new Date(Date.UTC(year, month - 1, day ?? 1)).toLocaleDateString(undefined,
    { ...(day ? { day: 'numeric' } : {}), month: 'short', year: 'numeric', timeZone: 'UTC' });
}

/**
 * Renders the preview from a stubbed API answer.
 * @param {object} response - What the fetch resolves with: `ok`, `status`, and the JSON body.
 * @returns {Promise<Record<string, string>>} Each row's value by its name.
 */
async function renderPreview(response = { ok: true, status: 200, body: DATASET }) {
  document.body.innerHTML = '<div id="dataset-preview"></div>';
  vi.stubGlobal('fetch', vi.fn(() => Promise.resolve({ ...response, json: () => Promise.resolve(response.body) })));
  const { DatasetPreview } = await loadModules('frontend/js/api-docs/datasetPreview.js');
  await DatasetPreview.setup({ maxWidth: 800 }).init();
  return Object.fromEntries([...document.querySelectorAll('#dataset-preview tbody tr')]
    .map((row) => [row.querySelector('th').textContent, row.querySelector('td').textContent]));
}

describe('DatasetPreview', () => {
  test('asks the Dataset API, tagged as the docs page', async () => {
    await renderPreview();
    expect(fetch).toHaveBeenCalledWith('/v3/api/dataset?utm_source=apiDocs');
  });

  test('shows the city, its counts and its versions', async () => {
    const rows = await renderPreview();
    expect(rows).toMatchObject({
      City: 'Seattle, WA, USA',
      Launched: written(2019, 3, 12),
      Labels: (261857).toLocaleString(),
      'Label edits': (3082).toLocaleString(),
      'Label clusters': (127902).toLocaleString(),
      Streets: (16329).toLocaleString(),
      Regions: '91',
      'Taxonomy version': '3',
      'Labeling protocol version': '2',
      'Clustering version': '4',
      License: 'CC0 1.0',
    });
  });

  test('writes each span of dates by day or month, as the API gives them', async () => {
    const rows = await renderPreview();
    expect(rows['Labels placed']).toBe(`${written(2019, 3, 5)} – ${written(2026, 11, 20)}`);
    expect(rows['Imagery captured']).toBe(`${written(2007, 8)} – ${written(2025, 10)}`);
  });

  test("names AI's part of a count only where there is some", async () => {
    const rows = await renderPreview();
    expect(rows.Labels).toBe((261857).toLocaleString());
    expect(rows.Validations).toBe(`${(439478).toLocaleString()} (${(187203).toLocaleString()} by AI)`);
  });

  test('names the AI accounts only where there are some', async () => {
    const rows = await renderPreview();
    expect(rows.Labelers).toBe(`${(2811).toLocaleString()} people`);
    expect(rows.Validators).toBe(`${(1930).toLocaleString()} people and 1 AI`);
  });

  test('writes a count of one in the singular', async () => {
    const rows = await renderPreview({ ok: true, status: 200, body: { ...DATASET, imagery_sources: { gsv: 1 },
      contributors: { labelers: { human: 1, ai: 0 }, validators: { human: 1, ai: 1 } } } });
    expect(rows.Labelers).toBe('1 person');
    expect(rows.Validators).toBe('1 person and 1 AI');
    expect(rows['Imagery sources']).toBe('gsv (1 label)');
  });

  test('lists every imagery source with its labels', async () => {
    const rows = await renderPreview();
    expect(rows['Imagery sources']).toBe(`gsv (${(261845).toLocaleString()} labels), mapillary (12 labels)`);
  });

  test('leaves the state out of the city name where there is none', async () => {
    const rows = await renderPreview({ ok: true, status: 200,
      body: { ...DATASET, city_name: 'Zurich', state_name: null, country_name: 'Switzerland' } });
    expect(rows.City).toBe('Zurich, Switzerland');
  });

  test('shows dashes for a city with no labels yet', async () => {
    const empty = { ...DATASET, imagery_sources: {},
      temporal_coverage: { first_label: null, last_label: null, first_image_capture: null, last_image_capture: null } };
    const rows = await renderPreview({ ok: true, status: 200, body: empty });
    expect(rows['Labels placed']).toBe('—');
    expect(rows['Imagery captured']).toBe('—');
    expect(rows['Imagery sources']).toBe('—');
  });

  test('sizes the container and wraps the table in a named scroll region', async () => {
    await renderPreview();
    expect(document.getElementById('dataset-preview').style.maxWidth).toBe('800px');
    expect(document.querySelector('.ps-table-wrapper').getAttribute('aria-label')).toBe('Dataset description');
  });

  test('says so when the API fails', async () => {
    await renderPreview({ ok: false, status: 503, body: {} });
    expect(document.querySelector('#dataset-preview [role="alert"]').textContent)
      .toBe('Failed to load the dataset description: HTTP error! Status: 503');
  });

  test('rejects when its container is missing', async () => {
    document.body.innerHTML = '';
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const { DatasetPreview } = await loadModules('frontend/js/api-docs/datasetPreview.js');
    await expect(DatasetPreview.init()).rejects.toThrow('Container element not found');
  });
});
