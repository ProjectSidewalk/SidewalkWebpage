/**
 * Explore's write path end to end (#4777): a fresh user labels a curb ramp in the tutorial, and the server hands back
 * what they gave it. ExploreSubmissionSpec covers the endpoint; this covers the UI that builds the payload.
 *
 * The tutorial gives every new user the same pano and POV, and runs on the Maps stub, so nothing is billed (#5129).
 * The stub draws no pano, but Explore takes clicks on its own layer and projects them through the POV, which the stub
 * keeps. rawLabels omits tutorial labels, so the label is read back from GET /label/id/:id.
 */
const {test, expect, placeTutorialCurbRamp} = require('./fixtures');

test.use({account: 'anonymous'});

test('a curb ramp labeled in the Explore tutorial is saved with its severity and tag', async ({page, context,
  consoleErrors}) => {
  // The label is saved as soon as it's placed; the response maps its temporary id to the saved one.
  const {placed, layer, target, pov} = await placeTutorialCurbRamp(page, context);
  const labelIds = (await (await placed).json()).label_ids;
  expect(labelIds).toHaveLength(1);
  const labelId = labelIds[0].label_id;

  // The rating and tag the tutorial asks for, so it doesn't ask for a redo.
  await page.locator('label[for="explore-severity-radio-2"]').click();
  const tag = page.locator('#context-menu-tag-section .context-menu-tag[data-tag-id="2"]');
  await tag.click();
  await expect(tag).toHaveClass(/tag-pill--active/);

  // Leaving the page saves the later edits, as it does for a real user.
  await page.goto('/');
  let label;
  await expect.poll(async () => {
    const response = await page.request.get(`/label/id/${labelId}`);
    if (!response.ok()) return `HTTP ${response.status()}`;
    label = await response.json();
    return {
      type: label.label_type, severity: label.severity, tags: label.tags, tutorial: label.tutorial, pano: label.pano_id,
    };
  }).toEqual({type: 'CurbRamp', severity: 2, tags: ['points into traffic'], tutorial: true, pano: 'tutorial'});

  // Placement is the part the UI computes, so it's what the backend specs can't vouch for.
  expect({heading: label.heading, pitch: label.pitch, zoom: label.zoom}).toEqual(pov);
  const scale = label.canvas_width / layer.width;
  expect(Math.abs(label.canvas_x - target.x * scale)).toBeLessThan(2);
  expect(Math.abs(label.canvas_y - target.y * scale)).toBeLessThan(2);
  expect(consoleErrors).toEqual([]);
});
