/**
 * What the AccessScore tool says about one neighborhood (#6152): its state, its place among the others, and what
 * drives its score, grade included. The hover card and the neighborhood panel both read it. Pure: it reads the
 * model and returns data, so the wording stays in AccessScoreRegionCard.js and every rule here is testable alone.
 */

/** @typedef {import('./AccessScoreModel.js').AccessScoreModel} AccessScoreModel */
/** @typedef {import('./AccessScoreModel.js').AccessScoreRegionGrade} AccessScoreRegionGrade */

/**
 * The key a driver row carries for grade, beside the label types' own names. Not a label type, so it can't collide.
 * @type {string}
 */
export const GRADE_DRIVER = 'grade';

/**
 * Below this, in logits per street, a neighborhood's difference from the typical one is noise, not a standout.
 * @type {number}
 */
const STANDOUT_FLOOR = 0.1;

/**
 * One term behind a neighborhood's score.
 * @typedef {object} AccessScoreRegionDriver
 * @property {string} key - A label type, or `GRADE_DRIVER`.
 * @property {number} value - Its mean signed term per explored street: negative lowers the score.
 * @property {?number} typical - The median of the same term across scored neighborhoods; null when this one is not
 *   scored, since a comparison on too little data would mislead.
 */

/**
 * A neighbor in the rank order.
 * @typedef {object} AccessScoreRegionNeighbor
 * @property {number} regionId
 * @property {string} name
 * @property {number} rank - 1-based, best first.
 * @property {number} score - 0 to 1, which the rank step buttons show: a reader compares scores, not places.
 */

/**
 * Everything a card or panel says about a neighborhood.
 * @typedef {object} AccessScoreRegionProfileData
 * @property {number} regionId
 * @property {string} name
 * @property {'scored'|'unscored'|'noScore'|'unexplored'} state - `unscored`: under the completion floor, so more
 *   exploring would score it. `noScore`: past the floor yet without a score (its streets lie outside the scores),
 *   which more exploring would not change, the City Report's rule. `unexplored`: nothing explored at all.
 * @property {?number} score - In [0, 1] when scored, else null.
 * @property {number} percent - The share explored, as the rounded percent the floor test uses.
 * @property {number} floorPercent - The completion floor, as a rounded percent.
 * @property {boolean} single - True in a city mapped as one neighborhood, which has nothing to rank it against.
 * @property {?number} rank - 1-based, best first; null unless scored, and in a single-neighborhood city.
 * @property {number} count - How many neighborhoods are scored.
 * @property {?number} median - The median of the scored neighborhoods' scores; null with none.
 * @property {number[]} scores - Every scored neighborhood's score, ascending, for the strip.
 * @property {?AccessScoreRegionNeighbor} better - The next higher in rank, or null at the top or unless scored.
 * @property {?AccessScoreRegionNeighbor} worse - The next lower in rank, or null at the bottom or unless scored.
 * @property {AccessScoreRegionDriver[]} drivers - Every nonzero term, largest effect first.
 * @property {?AccessScoreRegionDriver} lowers - The driver that lowers the score most, or null with none.
 * @property {?AccessScoreRegionDriver} raises - The driver that raises it most, or null with none.
 * @property {?{key: string, better: boolean}} standout - The driver furthest from the typical neighborhood's, when
 *   it is far enough to mean something; null unless scored.
 * @property {number} streetCount - All of its streets.
 * @property {number} exploredStreetCount
 * @property {number} totalLengthM
 * @property {?AccessScoreRegionGrade} grade - How steep it is (#6151), or null with no grade data.
 */

/**
 * The neighborhood's profile under the model's current state.
 *
 * @example
 * const p = regionProfile(model, 13);
 * if (p.state === 'scored') console.log(`${p.name}: rank ${p.rank} of ${p.count}`);
 *
 * @param {AccessScoreModel} model - The tool's model, recomputed.
 * @param {number} regionId - The neighborhood's id.
 * @returns {?AccessScoreRegionProfileData} The profile, or null for an unknown id.
 */
export function regionProfile(model, regionId) {
  const r = model.explainRegion(regionId);
  if (!r) return null;
  const ranked = model.rankedRegions();
  const single = model.regionStats.length === 1;
  const percent = Math.round(r.completion * 100);
  const state = stateOf(r, percent);
  const scored = state === 'scored';
  const at = scored && !single ? ranked.findIndex((x) => x.regionId === regionId) : -1;
  const neighbor = (k) => (k >= 0 && k < ranked.length
    ? { regionId: ranked[k].regionId, name: ranked[k].name, rank: k + 1, score: ranked[k].score }
    : null);

  const contributions = model.regionContributions(regionId);
  const typical = scored ? model.typicalRegionContributions() : null;
  const drivers = driversOf(contributions, typical);
  const pick = (sign) => drivers.find((d) => Math.sign(d.value) === sign) ?? null;

  return {
    regionId,
    name: r.name,
    state,
    score: scored ? r.score : null,
    percent,
    floorPercent: Math.round(model.minCompletion * 100),
    single,
    rank: at >= 0 ? at + 1 : null,
    count: ranked.length,
    median: model.medianRegionScore(),
    scores: ranked.map((x) => x.score).reverse(),
    better: at >= 0 ? neighbor(at - 1) : null,
    worse: at >= 0 ? neighbor(at + 1) : null,
    drivers,
    lowers: pick(-1),
    raises: pick(1),
    standout: scored ? standoutOf(drivers) : null,
    streetCount: r.streetCount,
    exploredStreetCount: r.auditedStreetCount,
    totalLengthM: r.totalLengthM,
    grade: model.explainRegionGrade(regionId),
  };
}

/**
 * Which of the four states a neighborhood is in.
 * @param {import('./AccessScoreModel.js').AccessScoreRegionStats} r - Its roll-up.
 * @param {number} percent - Its share explored, rounded as the floor test rounds it.
 * @returns {AccessScoreRegionProfileData['state']}
 */
function stateOf(r, percent) {
  if (r.score !== null && !r.belowFloor) return 'scored';
  if (r.score === null && percent === 0) return 'unexplored';
  return r.belowFloor ? 'unscored' : 'noScore';
}

/**
 * The nonzero terms, largest effect first. A tie keeps the model's type order, then grade, so the order is stable
 * under a slider drag.
 * @param {?import('./AccessScoreModel.js').AccessScoreContributions} c - The neighborhood's contributions.
 * @param {?import('./AccessScoreModel.js').AccessScoreTypicalContributions} typical - The medians, or null.
 * @returns {AccessScoreRegionDriver[]}
 */
function driversOf(c, typical) {
  if (!c || c.streets === 0) return [];
  const rows = Object.entries(c.means).map(([key, value]) => ({ key, value, typical: typical?.means[key] ?? null }));
  rows.push({ key: GRADE_DRIVER, value: c.gradeMean, typical: typical?.gradeMean ?? null });
  return rows.filter((d) => d.value !== 0)
    .map((d, i) => ({ d, i }))
    .sort((a, b) => Math.abs(b.d.value) - Math.abs(a.d.value) || a.i - b.i)
    .map(({ d }) => d);
}

/**
 * The driver furthest from the typical neighborhood's, if noticeably so.
 * @param {AccessScoreRegionDriver[]} drivers - With their typical values.
 * @returns {?{key: string, better: boolean}} `better` when this neighborhood's term is the higher one, which is
 *   good news whether the type helps (it helps more) or hurts (it costs less).
 */
function standoutOf(drivers) {
  let best = STANDOUT_FLOOR;
  let out = null;
  for (const d of drivers) {
    if (d.typical === null) continue;
    const diff = d.value - d.typical;
    if (Math.abs(diff) > best) {
      best = Math.abs(diff);
      out = { key: d.key, better: diff > 0 };
    }
  }
  return out;
}
