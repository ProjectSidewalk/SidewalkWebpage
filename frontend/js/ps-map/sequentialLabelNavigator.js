/** @typedef {import('./psMapUtilities.js').MapLayerTracker} MapLayerTracker */

/**
 * Prev/next navigation over one mapper's labels in the order they were added, for the label popup on the admin's
 * view of a user's dashboard (#6191), where an admin reviews someone's work label by label.
 *
 * The order is `label_id`, the server's insert order for that user's labels in this city: unique (so no tie-break),
 * already in the dashboard's feed, and immune to a wrong clock on the mapper's device. It matches `time_created`
 * order for all but a fraction of a percent of labels.
 *
 * Stateless, unlike the map's nearby tour (nearbyLabelNavigator.js): "next" and "prev" are a fixed sequence, so
 * there is no trail to keep. The dashboard loads its whole feed at once and never refetches, so there is no
 * refresh either; the popup recomputes the arrows on every show, which covers a filter change made while it was
 * closed (it is modal, so none can happen while it is open).
 *
 * @param {{sortedLabels: Record<string, Array<GeoJSON.Feature<GeoJSON.Point>>>}} mapData - The map layer tracker
 *     returned by addLabelsToMap: only its `sortedLabels` (features bucketed by type) is read, once.
 * @param {object} [options] - Navigation options.
 * @param {(labelType: string, feature: GeoJSON.Feature) => boolean} [options.isCandidate] - Called with a label's
 *     type and GeoJSON feature; returns whether the arrows may land on it. The dashboard passes its sidebar filters,
 *     so paging steps only among labels the map shows. Evaluated on each call, so a filter change takes effect at
 *     once. Omit to page over every label.
 * @returns {{next: (labelId: number) => ?number, prev: (labelId: number) => ?number,
 *     hasPrev: (labelId: number) => boolean, hasNext: (labelId: number) => boolean,
 *     position: (labelId: number) => ?{k: number, n: number}}} Navigator whose paging methods take the shown
 *     label's id and return the id to show, or null when there is nowhere to go (at either end, or for a label the
 *     feed doesn't have). A label the filters hide still pages from its own place to its nearest passing neighbours.
 *     `position` is the shown label's 1-based place among the labels that pass the filters, and their count; null
 *     for a label that doesn't pass or isn't in the feed, which has no honest place to report.
 *
 * @example
 * const nav = createSequentialLabelNavigator(mapData, { isCandidate: (t, f) => filter.matchesFilters(t, f) });
 * popup.setNearbyNavigator(nav);
 */
export function createSequentialLabelNavigator(mapData, { isCandidate = () => true } = {}) {
  /** Every label in the feed as `{type, feature}`, in label_id order. */
  const ordered = Object.entries(mapData.sortedLabels)
    .flatMap(([type, features]) => features.map((feature) => ({ type, feature })))
    .sort((a, b) => a.feature.properties.label_id - b.feature.properties.label_id);
  const indexById = new Map(ordered.map(({ feature }, i) => [feature.properties.label_id, i]));

  /**
   * Whether the arrows may land on a label, per the host's filters.
   * @param {number} i - An index into `ordered`.
   * @returns {boolean}
   */
  const passes = (i) => isCandidate(ordered[i].type, ordered[i].feature);

  /**
   * The nearest label after (step 1) or before (step -1) the given one that passes the filters.
   * @param {number} labelId - The label being paged from.
   * @param {1|-1} step - The direction.
   * @returns {?number} Its label id, or null.
   */
  const neighbour = (labelId, step) => {
    const from = indexById.get(labelId);
    if (from === undefined) return null;
    for (let i = from + step; i >= 0 && i < ordered.length; i += step) {
      if (passes(i)) return ordered[i].feature.properties.label_id;
    }
    return null;
  };

  return {
    next: (labelId) => neighbour(labelId, 1),
    prev: (labelId) => neighbour(labelId, -1),
    hasNext: (labelId) => neighbour(labelId, 1) !== null,
    hasPrev: (labelId) => neighbour(labelId, -1) !== null,
    position(labelId) {
      const at = indexById.get(labelId);
      if (at === undefined || !passes(at)) return null;
      let k = 0;
      let n = 0;
      for (let i = 0; i < ordered.length; i++) {
        if (!passes(i)) continue;
        n += 1;
        if (i <= at) k += 1;
      }
      return { k, n };
    },
  };
}
