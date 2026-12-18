/**
 * The engine's constants as `/v3/api/accessScoreConfig` publishes them — the keys the tool reads; the response
 * carries more (`tag_adjustments`, `preset_order`, …) that only the API docs show.
 * @typedef {object} AccessScoreConfig
 * @property {string[]} scored_types - The scored label types, in the engine's order.
 * @property {string[]} intersection_types - The corner types an intersection is scored from.
 * @property {string[]} severity_buckets - The rating buckets ('1', '2', '3', 'null'), in the engine's order.
 * @property {Record<string, {base_weight: number, scoring: string, length_normalized: boolean}>} type_weights - Per
 *     scored type: its signed default weight, its scoring mode (`presence_only`, `positive_quality`,
 *     `negative_severity`, `street_condition`) and whether its term is a per-length density.
 * @property {Record<string, number>} quality_multiplier - Per bucket, for a `positive_quality` type.
 * @property {Record<string, number>} severity_multiplier - Per bucket, for a `negative_severity` type.
 * @property {number} street_condition_saturation_count - Clusters at which a `street_condition` type's term is full.
 * @property {number} [min_region_completion] - The share of a region's streets that must be explored before its
 *     score is shown (#5215); optional so a config from before it hatches nothing rather than by a number this file
 *     invents.
 * @property {{per_meters: number, min_length_meters: number}} [length_normalization] - Optional because the model
 *     scores without it (nothing scaled by length), which the parity tests rely on.
 * @property {Record<string, Record<string, number>>} presets - Weight magnitude per type, by preset id; `default`
 *     holds the engine's own weights, the ones every reset returns to.
 * @property {?string} clusters_updated_at - When the clusters were last rebuilt (ISO 8601), or null for never.
 * @property {string[]} place_categories - The place categories the map can show (#5311), in display order.
 * @property {number} [tag_active_threshold] - The share of a cluster's labels a tag must be on to adjust its score
 *     (#5748); optional so a config from before it is read with the engine's documented default.
 * @property {Array<{label_type: string, tag: string, delta: number}>} [tag_adjustments] - Every tag adjustment the
 *     engine applies, for scoring one cluster on its own (#5748); optional so a config from before it scores a
 *     cluster's tags as nothing rather than failing.
 * @property {AccessScoreSlopeConfig} [grade_scoring] - How grade enters a segment's score (#5223): the engine's default
 *     settings and what a control may offer. Optional so a config from before it scores exactly as it always did.
 * @property {AccessScoreGradientConfig} [grade] - How to read and credit the streets' grade fields (#5223);
 *     optional so a config from before it draws no grade layer rather than one classed at numbers this file invents.
 */

import { AccessScoreGradeRamp } from '../common/AccessScoreGradeRamp.js';

/**
 * The slope half of the config: the two ADA / PROWAG limits, the grades the map is classed at, and the credit for
 * each elevation model the city's streets were sampled from. Grades are fractions (0.05 is 5%).
 * @typedef {object} AccessScoreGradientConfig
 * @property {number} walking_surface_limit - 1:20, the running-slope limit for a walking surface.
 * @property {number} ramp_limit - 1:12, the running-slope limit for a ramp.
 * @property {number[]} map_class_breaks - Ascending grades dividing the map's slope classes.
 * @property {number[]} [region_steep_share_class_breaks] - Ascending shares of street length (0.05 is 5% of it)
 *     dividing the neighborhoods' classes (#6151); optional, with the floor below, so a config from before them leaves
 *     neighborhoods colored by score.
 * @property {number} [region_min_grade_coverage] - The share of a neighborhood's street length that must be measured
 *     before its steep share is shown.
 * @property {Array<{dem_source: string, title: string, credit: string, licence: string, url: ?string,
 *     street_count: number, confidence: string}>} sources - The city's elevation models, most streets first, each
 *     with the `grade_confidence` of its streets; empty where none is sampled.
 * @property {boolean} approximate - Whether the city's grades are approximate as a whole (the backend's rule).
 */

/**
 * The slope half of the scoring config, in the API's names: the engine's default settings, and what a control may
 * offer beside them.
 * @typedef {object} AccessScoreSlopeConfig
 * @property {{weight: number, statistic: string, low_threshold: number, high_threshold: number,
 *     barrier_enabled: boolean, barrier_threshold: number, include_approximate: boolean}} defaults - The engine's own
 *     settings, the ones every reset returns to.
 * @property {string[]} statistics - The statistic ids a reader may choose between, in display order.
 * @property {{min: number, max: number}} weight_range - The weights a control may set.
 * @property {{min: number, max: number}} threshold_range - The grades a threshold may be set between.
 */

/**
 * How slope enters a segment's score under the current state: the mirror of the engine's `SlopeSettings`. Grades are
 * fractions (0.05 is 5%).
 * @typedef {object} AccessScoreSlopeSettings
 * @property {number} weight - Magnitude of the term at full strength; the term only ever lowers a score.
 * @property {string} statistic - 'mean_grade', 'max_grade' or 'meters_over_limit'.
 * @property {number} lowThreshold - The grade at or under which slope costs nothing (mean and max grade only).
 * @property {number} highThreshold - The grade at or over which the term is at full strength.
 * @property {boolean} barrierEnabled - Whether a street steeper than `barrierThreshold` scores 0 outright.
 * @property {number} barrierThreshold - The steepest-stretch grade over which a street is a barrier.
 * @property {boolean} includeApproximate - Whether an approximate grade takes part at all: one from a coarse
 *     elevation model (`low` confidence), or a straight line drawn where the sampler distrusted the profile it read
 *     (`suspect` quality). Either is an end-to-end line that says nothing of the pitches along the street.
 */

/**
 * A street's slope as the API reports it, from `explainStreet` (#5223). It comes from an elevation model, not from
 * labels, so an unaudited street has one too. Every number is null on a street with no usable profile (a bridge, a
 * tunnel, a gap in the model), which `quality` names.
 * @typedef {object} AccessScoreStreetGradient
 * @property {?number} meanGrade - Mean absolute grade over 10 m baselines.
 * @property {?number} maxGrade - Steepest grade over a 30 m baseline.
 * @property {?number} netGrade - End-to-end grade, signed in the street's digitized direction.
 * @property {?number} climbM - Summed rise in meters, in the digitized direction.
 * @property {?number} descentM - Summed fall in meters.
 * @property {?number} metersOver5pct - Meters steeper than the walking-surface limit.
 * @property {?number} metersOver8pct - Meters steeper than the ramp limit.
 * @property {string} confidence - 'high', 'medium' or 'low', from the elevation model's grid size.
 * @property {string} quality - 'measured', 'structure', 'suspect' or 'no_data'.
 * @property {string} demSource - The elevation model's name, which `grade.sources` credits.
 */

/**
 * Which features the tool scores and draws: streets, or the regions rolled up from them.
 * @typedef {'streets'|'regions'} AccessScoreUnit
 */

/**
 * The tool's state: what the sidebar sets and every view reads.
 * @typedef {object} AccessScoreState
 * @property {AccessScoreUnit} unit
 * @property {?Record<string, number>} weights - Weight magnitude per scored type. Null only in `DEFAULT_STATE`,
 *     meaning the engine's defaults; the model fills it in at construction.
 * @property {boolean} showUnaudited - Whether unaudited streets are drawn faintly rather than left off the map.
 * @property {boolean} showClusters - Whether the cluster evidence layer is drawn.
 * @property {boolean} showGrade - Whether the active unit is colored by grade instead of by score (#5223, #6151).
 * @property {?AccessScoreSlopeSettings} slope - How slope enters the score. Null only in `DEFAULT_STATE`, meaning
 *     the engine's defaults; the model fills it in at construction, as it does `weights`.
 * @property {?string[]} placeCategories - The place categories drawn: null for every one the config lists, an
 *     empty list for none (#5311).
 */

/**
 * One scored type's part of a street's or an intersection's score.
 * @typedef {object} AccessScoreTerm
 * @property {number} clusterCount - Clusters of the type on the street (or at the crossing).
 * @property {Record<string, number>} buckets - Those clusters per rating bucket.
 * @property {number} units - The rating-weighted cluster count the weight applies to.
 * @property {number} weight - The signed weight under the current state.
 * @property {number} weighted - `weight × units`.
 * @property {number} tagAdjustment - The tag-based delta the engine adds.
 * @property {number} lengthFactor - The per-length scaling for a length-normalized type; 1 otherwise.
 * @property {number} term - `(weighted + tagAdjustment) × lengthFactor`, the type's whole contribution.
 */

/**
 * How a street's score comes about under the current state, from `explainStreet`.
 * @typedef {object} AccessScoreStreetExplanation
 * @property {number} streetId
 * @property {?string} name - The street's OSM name, or null for an unnamed way.
 * @property {number} regionId
 * @property {number} lengthM
 * @property {boolean} audited
 * @property {?number} score - The headline (the mean of the segment and its scored end crossings); null unaudited.
 * @property {?number} segmentScore - The block's own score; null when unaudited.
 * @property {?{id: number, score: ?number}} startIntersection - The crossing at the start, its `score` null where
 *     the crossing is unscored; null where the street has no crossing at that end.
 * @property {?{id: number, score: ?number}} endIntersection - Likewise at the end.
 * @property {number} preSigmoid - The sum of the segment's terms, the slope term included.
 * @property {number} slopeUnits - How much of the slope weight the street takes, in [0, 1].
 * @property {number} slopeTerm - What slope adds to `preSigmoid`: never positive, 0 at a zero weight.
 * @property {boolean} barrier - Whether the slope settings score the street 0 outright.
 * @property {Record<string, AccessScoreTerm>} terms - The segment's term per scored type.
 * @property {?AccessScoreStreetGradient} gradient - The street's slope, or null where it has not been sampled.
 */

/**
 * How an intersection's score comes about under the current state, from `explainIntersection`.
 * @typedef {object} AccessScoreIntersectionExplanation
 * @property {number} intersectionId
 * @property {number} regionId
 * @property {boolean} gradeSeparated
 * @property {boolean} audited
 * @property {?number} score - Null when grade-separated or unaudited.
 * @property {number} preSigmoid - The sum of the corner terms.
 * @property {Record<string, AccessScoreTerm>} terms - The corner types only, each with `lengthFactor` 1.
 */

/**
 * One region's roll-up under the current state, from `regionStats` and `explainRegion`.
 * @typedef {object} AccessScoreRegionStats
 * @property {number} regionId
 * @property {string} name
 * @property {number} completion - The share of the region's street network audited, in [0, 1].
 * @property {?number} score - The street-length-weighted mean of its audited streets' scores; null with none.
 * @property {boolean} belowFloor - True when `completion` is under the floor, so the score is withheld.
 * @property {number} streetCount
 * @property {number} auditedStreetCount
 * @property {number} totalLengthM
 * @property {number} auditedLengthM
 */

/**
 * How steep a neighborhood's streets are, from `explainRegionGrade` (#6151): a fact about the land, so no weight and
 * no audit moves it. "Graded" length is that of the streets whose length over the limits was measured, which leaves
 * out bridges, gaps in the elevation model, and every street of a coarse one.
 * @typedef {object} AccessScoreRegionGrade
 * @property {number} lengthM - All of its street length, audited or not.
 * @property {number} gradedLengthM - The part of it that is graded.
 * @property {number} coverage - `gradedLengthM` over `lengthM`; 0 with no streets.
 * @property {?number} over5Share - The share of graded length steeper than the walking-surface limit; null with none.
 * @property {?number} over8Share - The share of graded length steeper than the ramp limit; null with none.
 * @property {?number} steepestGrade - The steepest stretch of any graded street, as a fraction; null with none.
 * @property {?number} steepestStreetId - The street that stretch is on, so the panel can open it; null with none.
 * @property {boolean} sufficient - Whether `coverage` reaches the configured floor, so the share stands for the place.
 */

/**
 * What drives the scores in a scope, from `contributions` and `regionContributions`.
 * @typedef {object} AccessScoreContributions
 * @property {Record<string, number>} means - Per type, its mean signed term per audited street, crossings pooled in.
 * @property {Record<string, number>} clusterMeans - Per type, its mean cluster count per audited street.
 * @property {number} gradeMean - Grade's mean signed term per audited street; never positive, 0 with none.
 * @property {number} streets - How many audited streets were counted.
 * @property {number} intersections - How many intersections were counted.
 */

/**
 * The median of each term across scored regions, from `typicalRegionContributions`.
 * @typedef {object} AccessScoreTypicalContributions
 * @property {Record<string, number>} means - Per type, the median of the regions' mean terms.
 * @property {number} gradeMean - The median of the regions' grade terms.
 */

/**
 * One street's place in the rank list, from `rankedStreets` (#5223).
 * @typedef {object} AccessScoreStreetRank
 * @property {number} streetId
 * @property {?string} name - The street's OSM name, or null for an unnamed way.
 * @property {number} regionId
 * @property {number} score - The street's headline score; only audited streets are ranked, so never null.
 * @property {number} lengthM
 */

/**
 * The AccessScore tool's scoring model: the engine's math, re-run in the browser (#5217).
 *
 * Holds one city's streets and intersections as the count-based inputs `/v3/api/accessScoreStreets` and
 * `/v3/api/accessScoreIntersections` publish (`severity_counts`, `tag_adjustments`, `audit_count`, `length_meters`,
 * `region_id`, the street's end intersection ids) plus the engine constants from `/v3/api/accessScoreConfig`, and
 * rebuilds every score under whatever weights the user picks:
 *
 *   term(type)     = (weight(type) × units(type) + tagAdjustment(type)) × lengthFactor(type, street)
 *   segment        = sigmoid(Σ terms over the street's clusters)          (audited streets only)
 *   intersection   = sigmoid(Σ terms over the corner types pooled there)  (no length factor; none when
 *                    grade-separated or unaudited)
 *   score          = mean(segment, end intersection scores that exist)    (the API's headline `score`)
 *
 * where `units` is the rating-weighted cluster count for per-cluster types (`Σ_bucket count × multiplier`), the
 * count itself for presence-only types, and the saturating extent `min(1, n / saturation)` for a street-condition
 * type. `lengthFactor` is `per_meters / max(length, min_length_meters)` for the types the config marks
 * `length_normalized` (Obstacle, SurfaceProblem: a problem is a density along the street, so a long street is not
 * punished for being long) and 1 for every other type. With the engine's own weights this reproduces the API's
 * `segment_score`, `sub_scores`, intersection `score` and headline `score` exactly — the committed fixture
 * `test/fixtures/accessScoreParity.json` holds both sides to that (test/js/accessScoreModel.test.js and
 * test/service/AccessScoreParitySpec.scala).
 *
 * One deliberate departure: the engine gives an unaudited street between two scored crossings a headline from the
 * crossings alone, while here such a street stays unscored. The tool's "unaudited" means nobody has looked at the
 * block yet, and a color borrowed from its corners would hide exactly that.
 *
 * No DOM, no MapLibre: inputs in, typed arrays out, so a slider move costs one pass over the arrays (~28k streets
 * in Seattle, about a millisecond) and the map/chart adapters read the results.
 */
export class AccessScoreModel {
  /**
   * The state a fresh page starts in; `weights` null means the engine's default weights. Places start off — the
   * score map comes first, and a reader adds the destinations they care about (#5311).
   * @type {Readonly<AccessScoreState>}
   */
  static DEFAULT_STATE = Object.freeze({
    unit: 'streets',
    weights: null,
    showUnaudited: true,
    showClusters: true,
    showGrade: false,
    slope: null,
    placeCategories: [],
  });

  /** Histogram resolution over the 0–1 score range. */
  static HISTOGRAM_BINS = 10;

  /** How many streets either end of the rank list holds: a leaderboard, not the city's whole street table. */
  static RANK_LIMIT = 20;

  /** @type {AccessScoreConfig} */
  #config;
  /**
   * The share of a region's street network that must be explored before its score is shown; below it the region is
   * hatched. Read from `/v3/api/accessScoreConfig`'s `min_region_completion` rather than held here, so this page and
   * the landing page's AccessScore Spotlight can never disagree about which regions are ranked (#5215). A config
   * without the field leaves this undefined, so the comparison is against NaN and never fires — an older API
   * hatches nothing rather than hatching by a number this file invented.
   */
  #minCompletion;
  #types;
  #buckets;
  /** Per type: +1 for a feature type, −1 for a problem type (the engine's base-weight sign). */
  #signs;
  #scoring;
  #saturation;
  /** Per type: 1 when the engine scales the type's segment term to a per-`per_meters` density, else 0. */
  #normalized;
  #lengthPerMeters;
  #lengthMinMeters;
  /** Indices into `#types` of the corner types an intersection is scored from (`config.intersection_types`). */
  #intTypeIdx;
  /** @type {Map<string, Map<string, number>>} Per type, the engine's tag adjustments by tag (`clusterTerm`). */
  #tagDeltas;

  // Per-street inputs, laid out type-major so a street's T values sit together: index i * T + t.
  #n = 0;
  #ids;
  #regionIds;
  /** Per street: its OSM name, or null for an unnamed way. */
  #names;
  #lengths;
  /** Per street: the factor a length-normalized type's term is scaled by (`per_meters / max(length, min)`). */
  #lengthFactors;
  /** @type {Array<?AccessScoreStreetGradient>} Each street's slope, parallel to `streetIds`; null where unsampled. */
  #gradients;
  /** Each street's slope term and barrier flag under the current state, parallel to `streetIds`. */
  #slopeTerms;
  #barriers;
  /** Per street: whether the slope settings reach it at all, and in full. Filled whatever the weight, so the Slope
   *  section can say what a setting would touch while the weight is still 0. */
  #slopeReached;
  #slopeReachedFull;
  #audited;
  /** Cluster counts per (street, type, bucket): index (i * T + t) * B + b. */
  #counts;
  /** Cluster counts per (street, type). */
  #clusterCounts;
  #tagAdjustments;
  #indexById = new Map();
  /** Per street: the position of its start / end intersection in the intersection arrays, or −1 for none. */
  #startInt;
  #endInt;

  // Per-intersection inputs, laid out like the streets over the corner types only: index j * TI + u.
  #m = 0;
  #intIds;
  #intRegionIds;
  #intAudited;
  #intGradeSeparated;
  #intCounts;
  #intClusterCounts;
  #intTagAdjustments;
  #intIndexById = new Map();

  #regions = [];
  #regionIndexById = new Map();
  /** @type {Map<number, AccessScoreRegionGrade>} By region id, filled once at load: no state changes it. */
  #regionGrades = new Map();
  /** @type {Map<number, Record<string, ?number>>} By region id, filled once at load: see `regionConditionShares`. */
  #regionConditionShares = new Map();

  /** @type {AccessScoreState} */
  #state;
  // Derived per pass.
  #units;
  #terms;
  /** Per street: the segment score alone, kept beside the headline so a popup can show both. */
  #segmentScores;
  #scores;
  #intUnits;
  #intTerms;
  /** Per intersection: its score, NaN when grade-separated or unaudited. */
  #intScores;
  /** Histogram bin per street, filled alongside the scores; `UNBINNED` for an unaudited street. */
  #bins;
  /**
   * The headline scores as of the last settled state, the baseline [[changedCount]] counts from (#5223). Not the
   * previous pass's: a drag settles on a tick that moves nothing more, which would report the whole drag as zero.
   */
  #settledScores;
  #changedCount = 0;
  /** @type {AccessScoreRegionStats[]} */
  #regionStats = [];
  /**
   * Per region, its `contributions` under the current state, built in one pass on first ask and dropped on the next
   * recompute: the hover card asks for one region per feature, and the typical values need them all.
   * @type {?Map<number, AccessScoreContributions>}
   */
  #regionContributions = null;
  /** @type {?AccessScoreTypicalContributions} The median terms across scored regions; built and dropped likewise. */
  #typicalContributions = null;

  /** The `streetBins` value of a street with no score. */
  static UNBINNED = 255;

  /** The engine's `tagActiveThreshold`, the share of a cluster's labels a tag must be on to adjust its score. */
  #tagActiveShare;

  /** What an older config, from before it published `tag_active_threshold`, is taken to mean. */
  static TAG_ACTIVE_SHARE_FALLBACK = 0.5;

  /**
   * @param {AccessScoreConfig} config - The `/v3/api/accessScoreConfig` response.
   * @param {GeoJSON.FeatureCollection} streets - The `/v3/api/accessScoreStreets` response; the properties are
   *   read here, the geometry is the map's.
   * @param {GeoJSON.FeatureCollection} intersections - The `/v3/api/accessScoreIntersections` response; an empty
   *   one leaves every headline equal to its segment score.
   * @param {Array<{region_id: number, name: string, rate: number, total_distance_m: number,
   *   completed_distance_m: number}>} regions - `/regions/completionRates` rows.
   * @param {Partial<AccessScoreState>} [initialState] - Overrides of `DEFAULT_STATE` (e.g. from the URL).
   */
  constructor(config, streets, intersections, regions, initialState = {}) {
    this.#config = config;
    this.#minCompletion = config.min_region_completion;
    this.#types = config.scored_types;
    this.#buckets = config.severity_buckets;
    this.#saturation = config.street_condition_saturation_count;
    this.#signs = this.#types.map((t) => (config.type_weights[t].base_weight < 0 ? -1 : 1));
    this.#scoring = this.#types.map((t) => config.type_weights[t].scoring);
    this.#normalized = Uint8Array.from(this.#types, (t) => (config.type_weights[t].length_normalized ? 1 : 0));
    this.#lengthPerMeters = config.length_normalization?.per_meters ?? 0;
    this.#lengthMinMeters = config.length_normalization?.min_length_meters ?? 0;
    this.#intTypeIdx = Int32Array.from((config.intersection_types || []).map((t) => this.#types.indexOf(t))
      .filter((t) => t >= 0));
    this.#tagActiveShare = config.tag_active_threshold ?? AccessScoreModel.TAG_ACTIVE_SHARE_FALLBACK;
    this.#tagDeltas = new Map();
    for (const { label_type: type, tag, delta } of config.tag_adjustments ?? []) {
      if (!this.#tagDeltas.has(type)) this.#tagDeltas.set(type, new Map());
      this.#tagDeltas.get(type).set(tag, delta);
    }

    this.#loadIntersections((intersections && intersections.features) || []);
    this.#loadStreets(streets.features || []);
    this.#loadRegions(regions || []);
    this.#rollUpRegionGrades();
    this.#rollUpConditionShares();

    this.#state = { ...AccessScoreModel.DEFAULT_STATE, ...initialState };
    if (!this.#state.weights) this.#state.weights = { ...config.presets.default };
    this.#state.slope = { ...AccessScoreModel.slopeDefaults(config), ...this.#state.slope };
    this.#slopeTerms = new Float64Array(this.#n);
    this.#barriers = new Uint8Array(this.#n);
    this.#slopeReached = new Uint8Array(this.#n);
    this.#slopeReachedFull = new Uint8Array(this.#n);
    this.#settledScores = new Float64Array(this.#n);
    this.#units = new Float64Array(this.#n * this.#types.length);
    this.#terms = new Float64Array(this.#n * this.#types.length);
    this.#segmentScores = new Float64Array(this.#n);
    this.#scores = new Float64Array(this.#n);
    this.#bins = new Uint8Array(this.#n);
    this.#intUnits = new Float64Array(this.#m * this.#intTypeIdx.length);
    this.#intTerms = new Float64Array(this.#m * this.#intTypeIdx.length);
    this.#intScores = new Float64Array(this.#m);
    this.#recomputeUnits();
    this.#recompute();
    this.markSettled();
  }

  /**
   * The engine configuration the model was built from.
   * @returns {AccessScoreConfig}
   */
  get config() {
    return this.#config;
  }

  /** The scored label types, in the engine's order. */
  get types() {
    return this.#types;
  }

  /**
   * A copy of the current state.
   * @returns {AccessScoreState}
   */
  get state() {
    return {
      ...this.#state,
      weights: { ...this.#state.weights },
      slope: { ...this.#state.slope },
      placeCategories: this.#state.placeCategories === null ? null : [...this.#state.placeCategories],
    };
  }

  /** Number of streets loaded. */
  get streetCount() {
    return this.#n;
  }

  /**
   * Street headline scores by position (see `streetIds`); NaN for an unaudited street.
   * @returns {Float64Array} The scores, in [0, 1].
   */
  get streetScores() {
    return this.#scores;
  }

  /** Street ids by position, parallel to `streetScores`. */
  get streetIds() {
    return this.#ids;
  }

  /** Number of intersections loaded. */
  get intersectionCount() {
    return this.#m;
  }

  /** Whether each street (by position) has at least one completed audit. */
  get streetAudited() {
    return this.#audited;
  }

  /**
   * The grade a street is drawn and described by: whichever of the mean and the steepest stretch the slope settings
   * are scoring on, or the magnitude of its end-to-end grade where a coarse elevation model supports nothing finer.
   * One definition, so the map's color, the legend's classes and the tooltip cannot disagree — and, since it follows
   * the settings, so the map cannot paint a street gentle while the score penalizes a pitch the mean hid. The
   * over-limit statistic is a length, not a grade, so the map falls back to the steepest stretch there.
   * @param {number} streetId - The street's `street_edge_id`.
   * @returns {?number} A non-negative grade as a fraction, or null for an unknown, unsampled or profile-less street.
   */
  displayGrade(streetId) {
    const i = this.#indexById.get(streetId);
    return i === undefined ? null : this.#gradeAt(i, this.displayGradeStatistic);
  }

  /**
   * A street's grade under a named statistic, in force or not: the map carries both, so switching statistics is a
   * repaint rather than a rewrite of every feature.
   * @param {number} streetId - The street's `street_edge_id`.
   * @param {string} statistic - 'mean_grade' or 'max_grade'.
   * @returns {?number} A non-negative grade as a fraction, or null where the street has none.
   */
  gradeBy(streetId, statistic) {
    const i = this.#indexById.get(streetId);
    return i === undefined ? null : this.#gradeAt(i, statistic);
  }

  /** [[displayGrade]] by position, for the passes that already have one and should not pay for a map lookup. */
  #gradeAt(i, statistic) {
    const g = this.#gradients[i];
    if (!g) return null;
    const grade = statistic === 'mean_grade' ? g.meanGrade : g.maxGrade;
    if (grade !== null) return grade;
    return g.netGrade === null ? null : Math.abs(g.netGrade);
  }

  /** The id of the statistic `displayGrade` is reading, so the legend can name what its classes are classing. */
  get displayGradeStatistic() {
    return this.#state.slope.statistic === 'mean_grade' ? 'mean_grade' : 'max_grade';
  }

  /**
   * The street ids whose `displayGrade` falls in any of a set of slope classes, as `classIndexOf` indexes them
   * (its no-grade sentinel included).
   * @param {Iterable<number>} classes - The class indices to keep.
   * @param {number[]} breaks - The ascending class breaks the legend was built from.
   * @returns {Set<number>} Street ids, empty where no street falls in any of them.
   */
  streetIdsInGradeClasses(classes, breaks) {
    const wanted = new Set(classes);
    const ids = new Set();
    for (let i = 0; i < this.#n; i++) {
      const cls = AccessScoreGradeRamp.classIndexOf(this.#gradeAt(i, this.displayGradeStatistic), breaks);
      if (wanted.has(cls)) ids.add(this.#ids[i]);
    }
    return ids;
  }

  /**
   * What the slope settings reach, whatever the weight, so a reader who sees nothing move can tell a setting that
   * costs nothing from one that touches no street at all (#5223).
   * @returns {{reached: number, full: number, barriers: number, scored: number}} Scored (audited) streets only,
   *   since slope never creates a score.
   */
  slopeImpact() {
    let reached = 0;
    let full = 0;
    let barriers = 0;
    let scored = 0;
    for (let i = 0; i < this.#n; i++) {
      if (this.#audited[i] !== 1) continue;
      scored += 1;
      if (this.#slopeReached[i] === 1) reached += 1;
      if (this.#slopeReachedFull[i] === 1) full += 1;
      if (this.#barriers[i] === 1) barriers += 1;
    }
    return { reached, full, barriers, scored };
  }

  /** How many scored streets have moved since the last settled state, for the sidebar's "Updated" line (#5223). */
  get changedCount() {
    return this.#changedCount;
  }

  /**
   * Takes the scores now in force as [[changedCount]]'s baseline. The page calls this once it has reported a
   * settled change, so the next report is about the next thing the reader does.
   */
  markSettled() {
    this.#settledScores.set(this.#scores);
    this.#changedCount = 0;
  }

  /**
   * Each street's histogram bin by position, `UNBINNED` for an unaudited street. Filled in the scoring pass, so a
   * brush's "which streets are in these bins" is one linear read with no per-frame allocation.
   * @returns {Uint8Array} Bin indices in `[0, HISTOGRAM_BINS)`, parallel to `streetIds`.
   */
  get streetBins() {
    return this.#bins;
  }

  /**
   * One street's histogram bin: the cheap read a per-marker recolor makes for every place on the map, where
   * `explainStreet` would build the full term breakdown each time.
   * @param {number} streetId - The street's `street_edge_id`.
   * @returns {?number} A bin index in `[0, HISTOGRAM_BINS)`, or null for an unaudited or unknown street.
   */
  streetBin(streetId) {
    const i = this.#indexById.get(streetId);
    if (i === undefined || this.#bins[i] === AccessScoreModel.UNBINNED) return null;
    return this.#bins[i];
  }

  /**
   * The histogram bin a score falls in.
   * @param {number} score - A score in [0, 1].
   * @returns {number} A bin index in `[0, HISTOGRAM_BINS)`; the top edge folds into the last bin.
   */
  static binOf(score) {
    return AccessScoreModel.#bin(score, AccessScoreModel.HISTOGRAM_BINS);
  }

  /**
   * The completion floor a region's score is shown above, as the backend publishes it.
   * @returns {number|undefined} A share in [0, 1], or undefined when the config predates the field.
   */
  get minCompletion() {
    return this.#minCompletion;
  }

  /**
   * Per-region roll-ups under the current state, in the order the regions were given.
   * @returns {AccessScoreRegionStats[]}
   */
  get regionStats() {
    return this.#regionStats;
  }

  /** Whether every weight magnitude equals the engine's default, so the panel can say "default" or "custom". */
  get weightsAreDefault() {
    const defaults = this.#config.presets.default;
    return this.#types.every((t) => Math.abs((defaults[t] ?? 0) - Math.abs(this.#state.weights[t] ?? 0)) < 1e-9);
  }

  /**
   * The engine's default slope settings, in the model's names. A config from before #5223 publishes none, and gets
   * the settings that do nothing: a zero weight and no barrier.
   * @param {AccessScoreConfig} config - The `/v3/api/accessScoreConfig` response.
   * @returns {AccessScoreSlopeSettings}
   */
  static slopeDefaults(config) {
    const d = config.grade_scoring?.defaults;
    return {
      weight: d?.weight ?? 0,
      statistic: d?.statistic ?? 'mean_grade',
      lowThreshold: d?.low_threshold ?? 0,
      highThreshold: d?.high_threshold ?? 0,
      barrierEnabled: d?.barrier_enabled ?? false,
      barrierThreshold: d?.barrier_threshold ?? 0,
      includeApproximate: d?.include_approximate ?? false,
    };
  }

  /**
   * Whether slope settings equal the engine's defaults. The one definition, for the model's own state and for the
   * panel, whose controls can be ahead of the model mid-edit.
   * @param {AccessScoreConfig} config - The `/v3/api/accessScoreConfig` response.
   * @param {AccessScoreSlopeSettings} settings - The settings to compare.
   * @returns {boolean}
   */
  static slopeMatchesDefaults(config, settings) {
    const defaults = AccessScoreModel.slopeDefaults(config);
    return Object.keys(defaults).every((k) => {
      const [a, b] = [defaults[k], settings[k]];
      return typeof a === 'number' ? Math.abs(a - b) < 1e-9 : a === b;
    });
  }

  /**
   * Whether the city's grades are approximate as a whole, under which each grade is a straight line between the
   * street's ends and sits out of the score until `includeApproximate` admits it. The rule (a share of the city's
   * sampled streets) is the backend's, published as `grade.approximate`; a config without it is not approximate.
   * @param {AccessScoreConfig} config - The `/v3/api/accessScoreConfig` response.
   * @returns {boolean}
   */
  static gradesApproximate(config) {
    return config.grade?.approximate === true;
  }

  /** Whether every slope setting equals the engine's default, so the panel can say "default" or "custom". */
  get slopeIsDefault() {
    return AccessScoreModel.slopeMatchesDefaults(this.#config, this.#state.slope);
  }

  /**
   * How much of the slope weight a street takes, in [0, 1]: the engine's `slopeUnits`. Mean and max grade ramp from
   * 0 at the low threshold to 1 at the high one (a coarse-model row stands in the size of its end-to-end grade for
   * either); the over-limit statistic is the share of the street over 5% plus the share over 8.33%, halved, and is
   * the one a reader's thresholds do not move, since those lengths were measured when the street was sampled.
   * @param {?AccessScoreStreetGradient} gradient - The street's slope, or null where it has none.
   * @param {number} lengthM - The street's length in meters.
   * @param {AccessScoreSlopeSettings} settings - How slope enters the score.
   * @returns {number}
   */
  static slopeUnits(gradient, lengthM, settings) {
    const g = AccessScoreModel.#slopeCounts(gradient, settings);
    if (!g) return 0;
    if (settings.statistic === 'meters_over_limit') {
      if (!(lengthM > 0)) return 0;
      const over = (g.metersOver5pct ?? 0) + (g.metersOver8pct ?? 0);
      return Math.min(1, Math.max(0, over / (2 * lengthM)));
    }
    const endToEnd = g.netGrade === null ? null : Math.abs(g.netGrade);
    const grade = (settings.statistic === 'max_grade' ? g.maxGrade : g.meanGrade) ?? endToEnd;
    if (grade === null) return 0;
    const span = settings.highThreshold - settings.lowThreshold;
    // Thresholds that have met or crossed leave no ramp between them, so the low one acts as a step.
    if (span <= 0) return grade > settings.lowThreshold ? 1 : 0;
    return Math.min(1, Math.max(0, (grade - settings.lowThreshold) / span));
  }

  /**
   * Whether the settings treat a street as impassable: the engine's `slopeIsBarrier`.
   * @param {?AccessScoreStreetGradient} gradient - The street's slope, or null where it has none.
   * @param {AccessScoreSlopeSettings} settings - How slope enters the score.
   * @returns {boolean}
   */
  static slopeIsBarrier(gradient, settings) {
    if (!settings.barrierEnabled) return false;
    const g = AccessScoreModel.#slopeCounts(gradient, settings);
    if (!g) return false;
    const steepest = g.maxGrade ?? (g.netGrade === null ? null : Math.abs(g.netGrade));
    return steepest !== null && steepest > settings.barrierThreshold;
  }

  /**
   * A street's slope where it takes part under the settings, else null: it has one, and it is a sampled profile or
   * the settings admit approximate ones (the engine's `SlopeInput.approximate`: `low` confidence or `suspect`).
   */
  static #slopeCounts(gradient, settings) {
    if (!gradient) return null;
    const approximate = gradient.confidence === 'low' || gradient.quality === 'suspect';
    return settings.includeApproximate || !approximate ? gradient : null;
  }

  /**
   * Applies a partial state and recomputes. A partial `weights` or `slope` merges over the current values.
   *
   * @param {Partial<AccessScoreState>} partial - Any of the `DEFAULT_STATE` keys.
   * @returns {AccessScoreState} The resulting state (a copy).
   */
  setState(partial) {
    const next = { ...this.#state, ...partial };
    if (partial.weights) next.weights = { ...this.#state.weights, ...partial.weights };
    if (partial.slope) next.slope = { ...this.#state.slope, ...partial.slope };
    this.#state = next;
    this.#recompute();
    return this.state;
  }

  /**
   * The signed base weight the engine would use for a type under the current state.
   * @param {string} type - A scored label type.
   * @returns {number} Sign from the engine, magnitude from the state.
   */
  signedWeight(type) {
    const t = this.#types.indexOf(type);
    return this.#signs[t] * Math.abs(this.#state.weights[type] ?? 0);
  }

  /**
   * How a street's score comes about under the current state, for the "why this score" panel.
   *
   * @param {number} streetId - The street's `street_edge_id`.
   * @returns {?AccessScoreStreetExplanation} The headline, the block's own score, each end crossing's, and the
   *   segment's term per scored type. Null for an unknown id.
   */
  explainStreet(streetId) {
    const i = this.#indexById.get(streetId);
    if (i === undefined) return null;
    const T = this.#types.length;
    const B = this.#buckets.length;
    /** @type {Record<string, AccessScoreTerm>} */
    const terms = {};
    let preSigmoid = 0;
    this.#types.forEach((type, t) => {
      const base = i * T + t;
      const buckets = {};
      this.#buckets.forEach((b, k) => {
        buckets[b] = this.#counts[base * B + k];
      });
      const weight = this.signedWeight(type);
      const weighted = weight * this.#units[base];
      const tagAdjustment = this.#tagAdjustments[base];
      const lengthFactor = this.#normalized[t] ? this.#lengthFactors[i] : 1;
      const term = this.#clusterCounts[base] > 0 ? (weighted + tagAdjustment) * lengthFactor : 0;
      preSigmoid += term;
      terms[type] = {
        clusterCount: this.#clusterCounts[base], buckets, units: this.#units[base], weight, weighted, tagAdjustment,
        lengthFactor, term,
      };
    });
    const end = (j) => {
      if (j < 0) return null;
      return { id: this.#intIds[j], score: Number.isNaN(this.#intScores[j]) ? null : this.#intScores[j] };
    };
    return {
      streetId,
      name: this.#names[i],
      regionId: this.#regionIds[i],
      lengthM: this.#lengths[i],
      audited: this.#audited[i] === 1,
      score: this.#audited[i] === 1 ? this.#scores[i] : null,
      segmentScore: this.#audited[i] === 1 ? this.#segmentScores[i] : null,
      startIntersection: end(this.#startInt[i]),
      endIntersection: end(this.#endInt[i]),
      preSigmoid: preSigmoid + this.#slopeTerms[i],
      terms,
      slopeUnits: AccessScoreModel.slopeUnits(this.#gradients[i], this.#lengths[i], this.#state.slope),
      slopeTerm: this.#slopeTerms[i],
      barrier: this.#barriers[i] === 1,
      gradient: this.#gradients[i] ? { ...this.#gradients[i] } : null,
    };
  }

  /**
   * One cluster's own part of its street's score under the current state (#5748), so a picture of the cluster can
   * carry what it costs or earns. Exact for a per-cluster type: the engine scores a cluster from its median rating and
   * from the tags on at least the config's `tag_active_threshold` of its labels, and the cluster feed carries both.
   * A corner cluster scores its own crossing, where no length factor applies, so its number is the same whichever
   * street asks and needs no street at all; a cluster on the street scores the block. A street-condition type
   * (NoSidewalk) is pooled once per street, so its clusters have no number of their own: the street's whole term
   * comes back, flagged `pooled`, with how many clusters share it.
   *
   * @param {{label_type: string, median_severity: ?number, cluster_size: number, intersection_id: ?number,
   *   tag_counts?: Record<string, number>}} cluster - A cluster as `/v3/api/labelClusters` describes it.
   * @param {?AccessScoreStreetExplanation} street - The street the cluster scores, from `explainStreet`; may be
   *   null for a corner cluster, whose crossing is its own.
   * @returns {?{term: number, pooled: boolean, count?: number}} The signed term, or null for a type the engine does
   *   not score, or a block cluster of a street it cannot see.
   */
  clusterTerm(cluster, street) {
    const type = cluster.label_type;
    const t = this.#types.indexOf(type);
    if (t < 0) return null;
    const corner = cluster.intersection_id !== null && cluster.intersection_id !== undefined;
    if (this.#scoring[t] === 'street_condition') {
      const pooled = street?.terms?.[type];
      return pooled ? { term: pooled.term, pooled: true, count: pooled.clusterCount } : null;
    }
    if (!corner && !street?.terms?.[type]) return null;
    const bucket = String(cluster.median_severity ?? 'null');
    let tags = 0;
    const deltas = this.#tagDeltas.get(type);
    if (deltas && cluster.tag_counts && cluster.cluster_size > 0) {
      for (const [tag, count] of Object.entries(cluster.tag_counts)) {
        if (deltas.has(tag) && count / cluster.cluster_size >= this.#tagActiveShare) {
          tags += deltas.get(tag);
        }
      }
    }
    const lengthFactor = corner ? 1 : street.terms[type].lengthFactor;
    const term = (this.signedWeight(type) * this.#multiplier(this.#scoring[t], bucket) + tags) * lengthFactor;
    return { term, pooled: false };
  }

  /**
   * How an intersection's score comes about under the current state.
   *
   * @param {number} intersectionId - The intersection's `intersection_id`.
   * @returns {?AccessScoreIntersectionExplanation} Its score and the corner types' terms. Null for an unknown id.
   */
  explainIntersection(intersectionId) {
    const j = this.#intIndexById.get(intersectionId);
    if (j === undefined) return null;
    const TI = this.#intTypeIdx.length;
    const B = this.#buckets.length;
    /** @type {Record<string, AccessScoreTerm>} */
    const terms = {};
    let preSigmoid = 0;
    this.#intTypeIdx.forEach((t, u) => {
      const type = this.#types[t];
      const base = j * TI + u;
      const buckets = {};
      this.#buckets.forEach((b, k) => {
        buckets[b] = this.#intCounts[base * B + k];
      });
      const weight = this.signedWeight(type);
      const weighted = weight * this.#intUnits[base];
      const tagAdjustment = this.#intTagAdjustments[base];
      const term = this.#intClusterCounts[base] > 0 ? weighted + tagAdjustment : 0;
      preSigmoid += term;
      terms[type] = {
        clusterCount: this.#intClusterCounts[base], buckets, units: this.#intUnits[base], weight, weighted,
        tagAdjustment, lengthFactor: 1, term,
      };
    });
    const scored = !Number.isNaN(this.#intScores[j]);
    return {
      intersectionId,
      regionId: this.#intRegionIds[j],
      gradeSeparated: this.#intGradeSeparated[j] === 1,
      audited: this.#intAudited[j] === 1,
      score: scored ? this.#intScores[j] : null,
      preSigmoid,
      terms,
    };
  }

  /**
   * One region's roll-up under the current state.
   * @param {number} regionId - The region's id.
   * @returns {?AccessScoreRegionStats} The entry of `regionStats`, or null for an unknown id.
   */
  explainRegion(regionId) {
    const r = this.#regionIndexById.get(regionId);
    return r === undefined ? null : this.#regionStats[r];
  }

  /**
   * How steep a region's streets are.
   * @param {number} regionId - The region's id.
   * @returns {?AccessScoreRegionGrade} The roll-up, or null for an unknown id.
   */
  explainRegionGrade(regionId) {
    return this.#regionGrades.get(regionId) ?? null;
  }

  /**
   * For each type the engine scores as a street condition (`scoring: 'street_condition'`, e.g. NoSidewalk), the share
   * of a region's explored street length that lies on streets with at least one cluster of the type. A flagged street
   * counts by its whole length, however many clusters it has: such a type describes the street, not a point on it, so
   * a cluster count reads as a tally of spots when the label really says "this street has no sidewalk". Weights don't
   * enter it, so it is fixed at load.
   * @param {number} regionId - The region's id.
   * @returns {?Record<string, ?number>} Keyed by street-condition type only, each a share in 0–1, or null where the
   *   region has no explored length; null for an unknown region.
   * @example
   *   // An explored 300 m street with a NoSidewalk cluster and an explored 100 m street without one:
   *   model.regionConditionShares(1); // { NoSidewalk: 0.75 }
   */
  regionConditionShares(regionId) {
    return this.#regionConditionShares.get(regionId) ?? null;
  }

  /**
   * Whether neighborhoods can be colored by grade here at all: the config says how, with the two limits the legend and
   * the cards quote, and at least one neighborhood is measured well enough to wear a color. False in a city on a
   * coarse elevation model, whose streets carry no length over a limit, so that the map can't come up hatched from
   * edge to edge.
   * @returns {boolean}
   */
  get regionGradeAvailable() {
    const grade = this.#config.grade;
    return (grade?.region_steep_share_class_breaks ?? []).length > 0
      && typeof grade.walking_surface_limit === 'number' && typeof grade.ramp_limit === 'number'
      && [...this.#regionGrades.values()].some((r) => r.sufficient);
  }

  /**
   * Every street in a region, audited or not — the population a region-scoped view counts against.
   * @param {number} regionId - The region's id.
   * @returns {Set<number>} Street ids.
   */
  regionStreetIds(regionId) {
    const out = new Set();
    for (let i = 0; i < this.#n; i++) if (this.#regionIds[i] === regionId) out.add(this.#ids[i]);
    return out;
  }

  /**
   * Every street of several regions in one pass, for a brush in the regions unit — a pass per region would be
   * regions × streets on every sweep tick.
   * @param {Iterable<number>} regionIds - The regions' ids.
   * @returns {Set<number>} Street ids.
   */
  streetIdsInRegions(regionIds) {
    const regions = regionIds instanceof Set ? regionIds : new Set(regionIds);
    const out = new Set();
    for (let i = 0; i < this.#n; i++) if (regions.has(this.#regionIds[i])) out.add(this.#ids[i]);
    return out;
  }

  /**
   * The summed length of a set of streets, for the brush bar's "N streets · 12.3 km" — a lookup per id rather than
   * an `explainStreet` per id, which would build every term of every brushed street on every sweep tick.
   * @param {Iterable<number>} streetIds - Street ids; unknown ids count nothing.
   * @returns {number} Meters.
   */
  totalLengthM(streetIds) {
    let meters = 0;
    for (const id of streetIds) {
      const i = this.#indexById.get(id);
      if (i !== undefined) meters += this.#lengths[i];
    }
    return meters;
  }

  /**
   * The audited streets whose score falls in a range of histogram bins.
   * @param {number} from - First bin index, inclusive.
   * @param {number} to - Last bin index, exclusive.
   * @param {object} [options] - Scope.
   * @param {Set<number>} [options.streetIds] - Restrict to these ids.
   * @returns {Set<number>} Street ids.
   */
  streetIdsInBins(from, to, { streetIds } = {}) {
    const out = new Set();
    for (let i = 0; i < this.#n; i++) {
      const b = this.#bins[i];
      if (b < from || b >= to) continue;
      if (streetIds && !streetIds.has(this.#ids[i])) continue;
      out.add(this.#ids[i]);
    }
    return out;
  }

  /**
   * The scored regions whose score falls in a range of histogram bins.
   * @param {number} from - First bin index, inclusive.
   * @param {number} to - Last bin index, exclusive.
   * @param {object} [options] - Scope.
   * @param {Set<number>} [options.regionIds] - Restrict to these ids.
   * @returns {Set<number>} Region ids.
   */
  regionIdsInBins(from, to, { regionIds } = {}) {
    const out = new Set();
    for (const r of this.#regionStats) {
      if (r.score === null || r.belowFloor) continue;
      if (regionIds && !regionIds.has(r.regionId)) continue;
      const b = AccessScoreModel.binOf(r.score);
      if (b >= from && b < to) out.add(r.regionId);
    }
    return out;
  }

  /**
   * The score distribution in the current unit.
   *
   * Streets are weighted by length (a kilometre of sidewalk at a score counts a kilometre, not a segment count that
   * short blocks would dominate); regions count one each. Regions below the completion floor are left out, as are
   * unaudited streets.
   *
   * @param {object} [options] - Scope.
   * @param {Set<number>} [options.streetIds] - Restrict streets to these ids (e.g. the ones in the viewport).
   * @param {Set<number>} [options.regionIds] - Restrict regions to these ids, in the regions unit.
   * @returns {{bins: Array<{from: number, to: number, value: number}>, total: number, unit: string}} Bin values are
   *   kilometres (streets) or counts (regions); `total` is their sum.
   */
  histogram({ streetIds, regionIds } = {}) {
    const N = AccessScoreModel.HISTOGRAM_BINS;
    const values = new Float64Array(N);
    if (this.#state.unit === 'regions') {
      for (const r of this.#regionStats) {
        if (r.score === null || r.belowFloor) continue;
        if (regionIds && !regionIds.has(r.regionId)) continue;
        values[AccessScoreModel.#bin(r.score, N)] += 1;
      }
    } else {
      for (let i = 0; i < this.#n; i++) {
        if (this.#audited[i] !== 1) continue;
        if (streetIds && !streetIds.has(this.#ids[i])) continue;
        values[AccessScoreModel.#bin(this.#scores[i], N)] += this.#lengths[i] / 1000;
      }
    }
    const bins = Array.from(values, (value, k) => ({ from: k / N, to: (k + 1) / N, value }));
    return { bins, total: values.reduce((a, b) => a + b, 0), unit: this.#state.unit };
  }

  /**
   * Every scored region, best first; a tie goes to the one with more audited length behind its score.
   * @returns {AccessScoreRegionStats[]} Entries of `regionStats`, floor applied.
   */
  rankedRegions() {
    return this.#regionStats.filter((r) => r.score !== null && !r.belowFloor)
      .sort((a, b) => b.score - a.score || b.auditedLengthM - a.auditedLengthM);
  }

  /**
   * The best- or worst-scoring streets under the current state (#5223).
   *
   * A city has thousands of streets and a reader wants the ends of that list, so this keeps a bounded leaderboard
   * rather than sorting the city on every slider tick: one pass, and a candidate is compared against the cutoff
   * before anything is inserted. A tie goes to the longer street — at a given score a 20 m stub says less about a
   * neighborhood than a block does, and it makes the order stable while a drag rewrites the scores underneath.
   *
   * There is no completion floor to apply, unlike `rankedRegions`: a street is audited or it has no score at all.
   *
   * @param {object} [options] - How much of which end.
   * @param {boolean} [options.worst] - True for the worst-scoring streets, worst first; else the best, best first.
   * @param {number} [options.limit] - How many rows at most.
   * @param {?number} [options.regionId] - Only this region's streets, filtered before the cut, so a region's worst
   *   five are its own even where the city's worst are all elsewhere.
   * @returns {AccessScoreStreetRank[]} The rows, in the order they should be shown.
   */
  rankedStreets({ worst = false, limit = AccessScoreModel.RANK_LIMIT, regionId = null } = {}) {
    if (limit <= 0) return [];
    const sign = worst ? -1 : 1;
    /** Whether `i` outranks the row at `j`, under the end being asked for. */
    const outranks = (i, j) => sign * (this.#scores[i] - this.#scores[j]) > 0
      || (this.#scores[i] === this.#scores[j] && this.#lengths[i] > this.#lengths[j]);
    /** @type {number[]} Street indices, best of the asked-for end first. */
    const top = [];
    for (let i = 0; i < this.#n; i++) {
      if (this.#audited[i] !== 1) continue;
      if (regionId !== null && this.#regionIds[i] !== regionId) continue;
      if (top.length === limit && !outranks(i, top[top.length - 1])) continue;
      let at = top.length;
      while (at > 0 && outranks(i, top[at - 1])) at -= 1;
      top.splice(at, 0, i);
      if (top.length > limit) top.pop();
    }
    return top.map((i) => ({
      streetId: this.#ids[i],
      name: this.#names[i],
      regionId: this.#regionIds[i],
      score: this.#scores[i],
      lengthM: this.#lengths[i],
    }));
  }

  /**
   * The clusters behind the scores in a scope, by type and rating bucket — the population the score arithmetic
   * runs over. Streets and intersections are pooled: the corner types attach to intersections almost entirely,
   * so a street-only count would show a region with hundreds of curb ramps as having none.
   *
   * @param {object} [scope] - One of the two, or neither for the whole city.
   * @param {Set<number>} [scope.streetIds] - These streets (unaudited ones carry no clusters) plus the
   *                                          intersections at their ends, each intersection counted once.
   * @param {Set<number>} [scope.regionIds] - The streets and intersections of these regions.
   * @returns {{types: Array<{type: string, total: number, buckets: Record<string, number>}>, total: number,
   *   streets: number, intersections: number}} Per type in the engine's order, its cluster count per severity
   *   bucket and in all; the grand total; and how many audited streets and how many intersections were counted.
   */
  clusterBreakdown({ streetIds, regionIds } = {}) {
    const T = this.#types.length;
    const B = this.#buckets.length;
    const counts = new Int32Array(T * B);
    let streets = 0;
    for (let i = 0; i < this.#n; i++) {
      if (this.#audited[i] !== 1) continue;
      if (streetIds && !streetIds.has(this.#ids[i])) continue;
      if (regionIds && !regionIds.has(this.#regionIds[i])) continue;
      streets += 1;
      const base = i * T * B;
      for (let k = 0; k < T * B; k++) counts[k] += this.#counts[base + k];
    }
    const TI = this.#intTypeIdx.length;
    let intersections = 0;
    for (const j of this.#intersectionsInScope({ streetIds, regionIds })) {
      intersections += 1;
      this.#intTypeIdx.forEach((t, u) => {
        const base = (j * TI + u) * B;
        for (let k = 0; k < B; k++) counts[t * B + k] += this.#intCounts[base + k];
      });
    }
    let total = 0;
    const types = this.#types.map((type, t) => {
      const buckets = {};
      let typeTotal = 0;
      this.#buckets.forEach((b, k) => {
        buckets[b] = counts[t * B + k];
        typeTotal += counts[t * B + k];
      });
      total += typeTotal;
      return { type, total: typeTotal, buckets };
    });
    return { types, total, streets, intersections };
  }

  /** The intersection array indices at the ends of these streets, deduplicated (two streets share a corner). */
  #endIndicesOf(streetIds) {
    const out = new Set();
    for (const id of streetIds) {
      const i = this.#indexById.get(id);
      if (i === undefined) continue;
      if (this.#startInt[i] >= 0) out.add(this.#startInt[i]);
      if (this.#endInt[i] >= 0) out.add(this.#endInt[i]);
    }
    return out;
  }

  /**
   * The intersection array indices a scope takes in, each once: the ends of a street set, the intersections of a
   * region set, or every intersection for the city. The one rule for every aggregate that pools crossings with
   * streets, so What's here, the contribution bars, and the KPIs agree on which corners they are counting.
   * @param {{streetIds?: Set<number>, regionIds?: Set<number>}} scope - A street set, a region set, or neither.
   * @returns {Iterable<number>} Indices into the intersection arrays.
   */
  #intersectionsInScope({ streetIds, regionIds }) {
    if (streetIds) return this.#endIndicesOf(streetIds);
    const out = [];
    for (let j = 0; j < this.#m; j++) {
      if (regionIds && !regionIds.has(this.#intRegionIds[j])) continue;
      out.push(j);
    }
    return out;
  }

  /**
   * Each type's mean contribution per audited street under the current state — what is driving the scores — and
   * its mean cluster count, for the same streets.
   *
   * The crossings are pooled in, like `clusterBreakdown`: the corner types attach to intersections almost entirely
   * (on Teaneck, 552 of 616 missing-curb-ramp clusters sit at a crossing), so a segment-only mean would show a
   * region with hundreds of curb ramps as unaffected by them. Each intersection in scope is counted once,
   * and its terms and clusters are added to the type's total before the division by the audited street count.
   *
   * @param {object} [options] - Scope, as for `clusterBreakdown`: one of the two, or neither for the city.
   * @param {Set<number>} [options.streetIds] - These streets plus the intersections at their ends.
   * @param {Set<number>} [options.regionIds] - The streets and intersections of these regions.
   * Grade's term is its own field, `gradeMean`, rather than a key of `means`, so everything that iterates the types
   * is unchanged. It is the mean slope term per audited street, as the City Report's `gradeTerm` computes it: an
   * unaudited street has no score for grade to lower.
   *
   * @returns {AccessScoreContributions} Mean term and mean cluster count per type, grade's mean term, and how many
   *   audited streets and how many intersections were counted.
   */
  contributions({ streetIds, regionIds } = {}) {
    const T = this.#types.length;
    const sums = new Float64Array(T);
    const counts = new Float64Array(T);
    let streets = 0;
    let gradeSum = 0;
    for (let i = 0; i < this.#n; i++) {
      if (this.#audited[i] !== 1) continue;
      if (streetIds && !streetIds.has(this.#ids[i])) continue;
      if (regionIds && !regionIds.has(this.#regionIds[i])) continue;
      streets += 1;
      gradeSum += this.#slopeTerms[i];
      for (let t = 0; t < T; t++) {
        sums[t] += this.#terms[i * T + t];
        counts[t] += this.#clusterCounts[i * T + t];
      }
    }
    const TI = this.#intTypeIdx.length;
    let intersections = 0;
    for (const j of this.#intersectionsInScope({ streetIds, regionIds })) {
      intersections += 1;
      for (let u = 0; u < TI; u++) {
        sums[this.#intTypeIdx[u]] += this.#intTerms[j * TI + u];
        counts[this.#intTypeIdx[u]] += this.#intClusterCounts[j * TI + u];
      }
    }
    const means = {};
    const clusterMeans = {};
    this.#types.forEach((type, t) => {
      means[type] = streets ? sums[t] / streets : 0;
      clusterMeans[type] = streets ? counts[t] / streets : 0;
    });
    return { means, clusterMeans, gradeMean: streets ? gradeSum / streets : 0, streets, intersections };
  }

  /**
   * One region's `contributions`, from a roll-up of every region made in one pass and kept until the next
   * recompute. Equal to `contributions({ regionIds: new Set([regionId]) })`.
   * @param {number} regionId - The region's id.
   * @returns {?AccessScoreContributions} The roll-up, or null for an unknown id.
   */
  regionContributions(regionId) {
    if (!this.#regionIndexById.has(regionId)) return null;
    this.#regionContributions ??= this.#rollUpContributions();
    return this.#regionContributions.get(regionId);
  }

  /**
   * The median of each term across the scored regions (floor applied), for the tick a region's own bar is read
   * against. A median, not a mean, as the City Report compares neighborhoods: one region with a cluster on every
   * corner would pull a mean far from any real neighborhood.
   * @returns {?AccessScoreTypicalContributions} The medians, or null with no scored region.
   */
  typicalRegionContributions() {
    if (this.#typicalContributions) return this.#typicalContributions;
    const scored = this.rankedRegions().map((r) => this.regionContributions(r.regionId));
    if (scored.length === 0) return null;
    const means = {};
    for (const type of this.#types) means[type] = AccessScoreModel.median(scored.map((c) => c.means[type]));
    this.#typicalContributions = { means, gradeMean: AccessScoreModel.median(scored.map((c) => c.gradeMean)) };
    return this.#typicalContributions;
  }

  /**
   * The median of the scored regions' scores, floor applied: the baseline the Neighborhoods unit reads against,
   * as the City Report does. The Streets unit keeps the length-weighted street mean (`kpis().cityScore`).
   * @returns {?number} The median, or null with no scored region.
   */
  medianRegionScore() {
    const scores = this.rankedRegions().map((r) => r.score);
    return scores.length ? AccessScoreModel.median(scores) : null;
  }

  /**
   * The middle value, or the mean of the middle two.
   * @param {number[]} values - Any order.
   * @returns {number} The median; 0 for none, as the City Report's `median` returns.
   */
  static median(values) {
    if (values.length === 0) return 0;
    const sorted = [...values].sort((a, b) => a - b);
    const mid = Math.floor(sorted.length / 2);
    return sorted.length % 2 === 1 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
  }

  /** Every region's `contributions` in one pass over the streets and one over the intersections. */
  #rollUpContributions() {
    const T = this.#types.length;
    const R = this.#regions.length;
    const sums = new Float64Array(R * T);
    const counts = new Float64Array(R * T);
    const streets = new Int32Array(R);
    const intersections = new Int32Array(R);
    const gradeSums = new Float64Array(R);
    for (let i = 0; i < this.#n; i++) {
      if (this.#audited[i] !== 1) continue;
      const r = this.#regionIndexById.get(this.#regionIds[i]);
      if (r === undefined) continue;
      streets[r] += 1;
      gradeSums[r] += this.#slopeTerms[i];
      for (let t = 0; t < T; t++) {
        sums[r * T + t] += this.#terms[i * T + t];
        counts[r * T + t] += this.#clusterCounts[i * T + t];
      }
    }
    const TI = this.#intTypeIdx.length;
    for (let j = 0; j < this.#m; j++) {
      const r = this.#regionIndexById.get(this.#intRegionIds[j]);
      if (r === undefined) continue;
      intersections[r] += 1;
      for (let u = 0; u < TI; u++) {
        sums[r * T + this.#intTypeIdx[u]] += this.#intTerms[j * TI + u];
        counts[r * T + this.#intTypeIdx[u]] += this.#intClusterCounts[j * TI + u];
      }
    }
    const out = new Map();
    this.#regions.forEach((region, r) => {
      const n = streets[r];
      const means = {};
      const clusterMeans = {};
      this.#types.forEach((type, t) => {
        means[type] = n ? sums[r * T + t] / n : 0;
        clusterMeans[type] = n ? counts[r * T + t] / n : 0;
      });
      out.set(region.region_id, {
        means, clusterMeans, gradeMean: n ? gradeSums[r] / n : 0, streets: n, intersections: intersections[r],
      });
    });
    return out;
  }

  /**
   * Headline numbers for the KPI strip.
   *
   * Unscoped, the distances are the completion figures the region rows carry (what the rest of the site calls
   * "explored"); scoped to a street set they are the summed lengths of the streets in it, since a viewport or a
   * region has no completion row of its own. The two agree to within how the street graph is measured.
   *
   * @param {object} [options] - Scope.
   * @param {Set<number>} [options.streetIds] - Restrict streets to these ids.
   * @param {Set<number>} [options.regionIds] - Restrict the region counts to these ids.
   * @returns {{cityScore: ?number, auditedStreets: number, streets: number, auditedKm: number, totalKm: number,
   *   regionsScored: number, regions: number, problemClusters: number}} The score is the length-weighted mean
   *   over the audited streets in scope (null with none); `problemClusters` counts the problem types' clusters on
   *   the scoped streets and at the crossings the scope takes in (see `clusterBreakdown`), since a missing curb
   *   ramp is nearly always a crossing's.
   */
  kpis({ streetIds, regionIds } = {}) {
    const T = this.#types.length;
    let weighted = 0;
    let length = 0;
    let streets = 0;
    let auditedStreets = 0;
    let problemClusters = 0;
    let scopedTotalM = 0;
    for (let i = 0; i < this.#n; i++) {
      if (streetIds && !streetIds.has(this.#ids[i])) continue;
      streets += 1;
      scopedTotalM += this.#lengths[i];
      for (let t = 0; t < T; t++) if (this.#signs[t] < 0) problemClusters += this.#clusterCounts[i * T + t];
      if (this.#audited[i] !== 1) continue;
      auditedStreets += 1;
      weighted += this.#scores[i] * this.#lengths[i];
      length += this.#lengths[i];
    }
    const TI = this.#intTypeIdx.length;
    for (const j of this.#intersectionsInScope({ streetIds, regionIds })) {
      for (let u = 0; u < TI; u++) {
        if (this.#signs[this.#intTypeIdx[u]] < 0) problemClusters += this.#intClusterCounts[j * TI + u];
      }
    }
    let totalKm = scopedTotalM / 1000;
    let auditedKm = length / 1000;
    if (!streetIds) {
      totalKm = 0;
      auditedKm = 0;
      for (const r of this.#regions) {
        totalKm += (r.total_distance_m || 0) / 1000;
        auditedKm += (r.completed_distance_m || 0) / 1000;
      }
    }
    const regions = regionIds ? this.#regionStats.filter((r) => regionIds.has(r.regionId)) : this.#regionStats;
    return {
      cityScore: length > 0 ? weighted / length : null,
      auditedStreets,
      streets,
      auditedKm,
      totalKm,
      regionsScored: regions.filter((r) => r.score !== null && !r.belowFloor).length,
      regions: regions.length,
      problemClusters,
    };
  }

  /**
   * What is behind a street's score, for its hover tooltip: the type pushing it up the most and the type dragging
   * it down the most. A neighborhood's equivalent is `regionProfile` (AccessScoreRegionProfile.js), which also
   * weighs grade and reads against the other neighborhoods.
   *
   * @param {number} streetId - The street's id.
   * @returns {?{helped: ?{type: string, value: number}, hurt: ?{type: string, value: number}}} Null for an unknown
   *   or unaudited street; each part is null when nothing qualifies (e.g. no problems on the street).
   */
  notable(streetId) {
    const s = this.explainStreet(streetId);
    if (!s || !s.audited) return null;
    const pick = (sign) => {
      let bestType = null;
      let bestValue = 0;
      for (const t of this.#types) {
        const v = s.terms[t].term;
        if (Math.sign(v) === sign && Math.abs(v) > Math.abs(bestValue)) {
          bestType = t;
          bestValue = v;
        }
      }
      return bestType ? { type: bestType, value: bestValue } : null;
    };
    return { helped: pick(1), hurt: pick(-1) };
  }

  /**
   * The engine's headline for a street: the plain mean of its segment score and its end crossings' scores, over
   * whichever exist.
   * @param {?number} segmentScore - The segment's score, or null when unaudited.
   * @param {Array<number>} endScores - The scores of the end intersections that have one.
   * @returns {?number} The mean, or null with nothing to average.
   */
  static headline(segmentScore, endScores) {
    const components = segmentScore === null || segmentScore === undefined
      ? [...endScores]
      : [segmentScore, ...endScores];
    if (components.length === 0) return null;
    return components.reduce((a, b) => a + b, 0) / components.length;
  }

  /**
   * The engine's region roll-up: the street-length-weighted mean of audited streets' scores.
   * @param {Array<[number, number]>} pairs - `[score, lengthMeters]` per audited street.
   * @returns {?number} The mean, or null with no streets / zero total length.
   */
  static lengthWeightedMean(pairs) {
    let total = 0;
    let weighted = 0;
    for (const [score, length] of pairs) {
      total += length;
      weighted += score * length;
    }
    return total > 0 ? weighted / total : null;
  }

  /** Bin index of a score in [0, 1], the top edge folding into the last bin. */
  static #bin(score, n) {
    return Math.min(n - 1, Math.max(0, Math.floor(score * n)));
  }

  /**
   * A street's slope fields, or null where the API reports none: `dem_source` is set on every sampled street and on
   * no other, so it is the one field that says whether the rest mean anything.
   * @param {Record<string, any>} p - An `accessScoreStreets` feature's properties.
   * @returns {?AccessScoreStreetGradient}
   */
  static #gradientOf(p) {
    if (!p.dem_source) return null;
    return {
      meanGrade: p.mean_grade ?? null,
      maxGrade: p.max_grade ?? null,
      netGrade: p.net_grade ?? null,
      climbM: p.total_climb_meters ?? null,
      descentM: p.total_descent_meters ?? null,
      metersOver5pct: p.meters_over_5pct ?? null,
      metersOver8pct: p.meters_over_8pct ?? null,
      confidence: p.grade_confidence,
      quality: p.grade_quality,
      demSource: p.dem_source,
    };
  }

  /** Unpacks the API features into the typed arrays. */
  #loadStreets(features) {
    const T = this.#types.length;
    const B = this.#buckets.length;
    this.#n = features.length;
    this.#ids = new Int32Array(this.#n);
    this.#regionIds = new Int32Array(this.#n);
    this.#names = new Array(this.#n).fill(null);
    this.#lengths = new Float64Array(this.#n);
    this.#lengthFactors = new Float64Array(this.#n);
    this.#gradients = new Array(this.#n).fill(null);
    this.#audited = new Uint8Array(this.#n);
    this.#counts = new Int32Array(this.#n * T * B);
    this.#clusterCounts = new Int32Array(this.#n * T);
    this.#tagAdjustments = new Float64Array(this.#n * T);
    this.#startInt = new Int32Array(this.#n);
    this.#endInt = new Int32Array(this.#n);
    features.forEach((f, i) => {
      const p = f.properties;
      this.#ids[i] = p.street_edge_id;
      this.#regionIds[i] = p.region_id;
      this.#names[i] = p.street_name || null;
      this.#startInt[i] = this.#intIndexById.get(p.start_intersection_id) ?? -1;
      this.#endInt[i] = this.#intIndexById.get(p.end_intersection_id) ?? -1;
      this.#lengths[i] = p.length_meters || 0;
      this.#lengthFactors[i] = this.#lengthFactor(this.#lengths[i]);
      this.#audited[i] = p.audit_count > 0 ? 1 : 0;
      this.#gradients[i] = AccessScoreModel.#gradientOf(p);
      this.#indexById.set(p.street_edge_id, i);
      this.#types.forEach((type, t) => {
        const base = i * T + t;
        const byBucket = (p.severity_counts && p.severity_counts[type]) || {};
        let n = 0;
        this.#buckets.forEach((b, k) => {
          const c = byBucket[b] || 0;
          this.#counts[base * B + k] = c;
          n += c;
        });
        this.#clusterCounts[base] = n;
        this.#tagAdjustments[base] = (p.tag_adjustments && p.tag_adjustments[type]) || 0;
      });
    });
  }

  /** Unpacks the intersection features into the typed arrays, corner types only. */
  #loadIntersections(features) {
    const TI = this.#intTypeIdx.length;
    const B = this.#buckets.length;
    this.#m = features.length;
    this.#intIds = new Int32Array(this.#m);
    this.#intRegionIds = new Int32Array(this.#m);
    this.#intAudited = new Uint8Array(this.#m);
    this.#intGradeSeparated = new Uint8Array(this.#m);
    this.#intCounts = new Int32Array(this.#m * TI * B);
    this.#intClusterCounts = new Int32Array(this.#m * TI);
    this.#intTagAdjustments = new Float64Array(this.#m * TI);
    features.forEach((f, j) => {
      const p = f.properties;
      this.#intIds[j] = p.intersection_id;
      this.#intRegionIds[j] = p.region_id;
      this.#intAudited[j] = p.audit_count > 0 ? 1 : 0;
      this.#intGradeSeparated[j] = p.grade_separated ? 1 : 0;
      this.#intIndexById.set(p.intersection_id, j);
      this.#intTypeIdx.forEach((t, u) => {
        const type = this.#types[t];
        const base = j * TI + u;
        const byBucket = (p.severity_counts && p.severity_counts[type]) || {};
        let n = 0;
        this.#buckets.forEach((b, k) => {
          const c = byBucket[b] || 0;
          this.#intCounts[base * B + k] = c;
          n += c;
        });
        this.#intClusterCounts[base] = n;
        this.#intTagAdjustments[base] = (p.tag_adjustments && p.tag_adjustments[type]) || 0;
      });
    });
  }

  /** Keeps the region rows and indexes them by id. */
  #loadRegions(rows) {
    this.#regions = rows;
    rows.forEach((r, k) => this.#regionIndexById.set(r.region_id, k));
  }

  /** Sums each region's measured steep length, once: the streets' grades and lengths never change after load. */
  #rollUpRegionGrades() {
    const sums = new Map(this.#regions.map((r) => [
      r.region_id, { length: 0, graded: 0, over5: 0, over8: 0, steepest: null, steepestId: null },
    ]));
    for (let i = 0; i < this.#n; i++) {
      const sum = sums.get(this.#regionIds[i]);
      if (!sum) continue;
      sum.length += this.#lengths[i];
      const g = this.#gradients[i];
      // Null on a bridge, a gap and a coarse-model row; counting one as level would draw the unmeasured as flat.
      if (!g || g.metersOver5pct === null) continue;
      sum.graded += this.#lengths[i];
      sum.over5 += g.metersOver5pct;
      sum.over8 += g.metersOver8pct ?? 0;
      if (g.maxGrade !== null && (sum.steepest === null || g.maxGrade > sum.steepest)) {
        sum.steepest = g.maxGrade;
        sum.steepestId = this.#ids[i];
      }
    }
    const floor = this.#config.grade?.region_min_grade_coverage;
    for (const [id, sum] of sums) {
      const coverage = sum.length > 0 ? sum.graded / sum.length : 0;
      this.#regionGrades.set(id, {
        lengthM: sum.length,
        gradedLengthM: sum.graded,
        coverage,
        over5Share: sum.graded > 0 ? sum.over5 / sum.graded : null,
        over8Share: sum.graded > 0 ? sum.over8 / sum.graded : null,
        steepestGrade: sum.steepest,
        steepestStreetId: sum.steepestId,
        sufficient: typeof floor === 'number' && sum.graded > 0 && coverage >= floor,
      });
    }
  }

  /**
   * Fills `regionConditionShares` once: lengths, cluster counts and audit state never change after load, so this sits
   * beside the grade roll-up rather than in `#rollUpContributions`, which reruns on every weight change.
   */
  #rollUpConditionShares() {
    const T = this.#types.length;
    const conditionTypes = [];
    for (let t = 0; t < T; t++) if (this.#scoring[t] === 'street_condition') conditionTypes.push(t);
    const sums = new Map(this.#regions.map((r) => [
      r.region_id, { explored: 0, flagged: new Float64Array(conditionTypes.length) },
    ]));
    for (let i = 0; i < this.#n; i++) {
      if (this.#audited[i] !== 1) continue;
      const sum = sums.get(this.#regionIds[i]);
      if (!sum) continue;
      sum.explored += this.#lengths[i];
      conditionTypes.forEach((t, k) => {
        if (this.#clusterCounts[i * T + t] > 0) sum.flagged[k] += this.#lengths[i];
      });
    }
    for (const [id, sum] of sums) {
      const shares = {};
      conditionTypes.forEach((t, k) => {
        shares[this.#types[t]] = sum.explored > 0 ? sum.flagged[k] / sum.explored : null;
      });
      this.#regionConditionShares.set(id, shares);
    }
  }

  /** The engine's multiplier for a cluster in `bucket` under a scoring mode; 1 for modes that ignore the rating. */
  #multiplier(scoring, bucket) {
    const table = scoring === 'positive_quality'
      ? this.#config.quality_multiplier
      : scoring === 'negative_severity' ? this.#config.severity_multiplier : null;
    if (!table) return 1;
    return table[bucket] ?? table[this.#config.severity_buckets[this.#config.severity_buckets.length - 1]];
  }

  /**
   * The engine's length factor for a street: a length-normalized type's term is stated per `per_meters` of street,
   * the length floored at `min_length_meters` so a stub can't multiply one problem without bound. 1 when the config
   * carries no normalization block (an engine from before #5095).
   * @param {number} lengthMeters - The street's geodesic length.
   * @returns {number} The factor.
   */
  #lengthFactor(lengthMeters) {
    if (!(this.#lengthPerMeters > 0)) return 1;
    return this.#lengthPerMeters / Math.max(lengthMeters, this.#lengthMinMeters);
  }

  /** Builds the rating-weighted cluster counts once: the multipliers are the engine's and never change. */
  #recomputeUnits() {
    const T = this.#types.length;
    const B = this.#buckets.length;
    const multipliers = this.#scoring.map((s) => this.#buckets.map((b) => this.#multiplier(s, b)));
    for (let i = 0; i < this.#n; i++) {
      for (let t = 0; t < T; t++) {
        const base = i * T + t;
        if (this.#scoring[t] === 'street_condition') {
          this.#units[base] = Math.min(1, this.#clusterCounts[base] / this.#saturation);
        } else {
          let u = 0;
          for (let k = 0; k < B; k++) u += this.#counts[base * B + k] * multipliers[t][k];
          this.#units[base] = u;
        }
      }
    }
    const TI = this.#intTypeIdx.length;
    for (let j = 0; j < this.#m; j++) {
      this.#intTypeIdx.forEach((t, u) => {
        const base = j * TI + u;
        let sum = 0;
        for (let k = 0; k < B; k++) sum += this.#intCounts[base * B + k] * multipliers[t][k];
        this.#intUnits[base] = sum;
      });
    }
  }

  /** One pass over the intersections, one over the streets (segment, then headline), then the region roll-up. */
  #recompute() {
    const T = this.#types.length;
    const slope = this.#state.slope;
    let changed = 0;
    const weights = this.#types.map((type) => this.signedWeight(type));
    const TI = this.#intTypeIdx.length;
    for (let j = 0; j < this.#m; j++) {
      let x = 0;
      for (let u = 0; u < TI; u++) {
        const base = j * TI + u;
        const term = this.#intClusterCounts[base] > 0
          ? weights[this.#intTypeIdx[u]] * this.#intUnits[base] + this.#intTagAdjustments[base]
          : 0;
        this.#intTerms[base] = term;
        x += term;
      }
      this.#intScores[j] = this.#intAudited[j] === 1 && this.#intGradeSeparated[j] === 0
        ? 1 / (1 + Math.exp(-x))
        : NaN;
    }
    for (let i = 0; i < this.#n; i++) {
      let x = 0;
      for (let t = 0; t < T; t++) {
        const base = i * T + t;
        const factor = this.#normalized[t] ? this.#lengthFactors[i] : 1;
        const term = this.#clusterCounts[base] > 0
          ? (weights[t] * this.#units[base] + this.#tagAdjustments[base]) * factor
          : 0;
        this.#terms[base] = term;
        x += term;
      }
      // Slope joins the sum as its own term (#5223); a barrier overrides the sum altogether. The units are computed
      // whatever the weight, so the Slope section can report what the settings reach even at a weight of 0.
      const units = AccessScoreModel.slopeUnits(this.#gradients[i], this.#lengths[i], slope);
      this.#slopeReached[i] = units > 0 ? 1 : 0;
      this.#slopeReachedFull[i] = units >= 1 ? 1 : 0;
      this.#slopeTerms[i] = units === 0 || slope.weight === 0 ? 0 : -slope.weight * units;
      this.#barriers[i] = AccessScoreModel.slopeIsBarrier(this.#gradients[i], slope) ? 1 : 0;
      x += this.#slopeTerms[i];
      if (this.#audited[i] === 1) {
        const segment = this.#barriers[i] === 1 ? 0 : 1 / (1 + Math.exp(-x));
        this.#segmentScores[i] = segment;
        // The headline averages the segment with whichever end crossings carry a score.
        let sum = segment;
        let count = 1;
        for (const j of [this.#startInt[i], this.#endInt[i]]) {
          if (j >= 0 && !Number.isNaN(this.#intScores[j])) {
            sum += this.#intScores[j];
            count += 1;
          }
        }
        this.#scores[i] = sum / count;
        this.#bins[i] = AccessScoreModel.binOf(this.#scores[i]);
        // Half a point is the finest difference the tool ever shows; counting anything smaller as a change would
        // make the sidebar's report of it a lie.
        if (Math.abs(this.#scores[i] - this.#settledScores[i]) > 0.005) changed += 1;
      } else {
        this.#segmentScores[i] = NaN;
        this.#scores[i] = NaN;
        this.#bins[i] = AccessScoreModel.UNBINNED;
      }
    }
    this.#changedCount = changed;
    this.#rollUpRegions();
    this.#regionContributions = null;
    this.#typicalContributions = null;
  }

  /** Aggregates audited street scores per region the engine's way: a street-length-weighted mean. */
  #rollUpRegions() {
    const byRegion = new Map();
    for (let i = 0; i < this.#n; i++) {
      let acc = byRegion.get(this.#regionIds[i]);
      if (!acc) {
        acc = { streets: 0, audited: 0, length: 0, weighted: 0 };
        byRegion.set(this.#regionIds[i], acc);
      }
      acc.streets += 1;
      if (this.#audited[i] !== 1) continue;
      acc.audited += 1;
      acc.length += this.#lengths[i];
      acc.weighted += this.#scores[i] * this.#lengths[i];
    }
    this.#regionStats = this.#regions.map((r) => {
      const acc = byRegion.get(r.region_id) || { streets: 0, audited: 0, length: 0, weighted: 0 };
      const score = acc.length > 0 ? acc.weighted / acc.length : null;
      const completion = Math.min(1, r.rate || 0);
      return {
        regionId: r.region_id,
        name: r.name,
        completion,
        score,
        belowFloor: Math.round(completion * 100) < Math.round(this.#minCompletion * 100),
        streetCount: acc.streets,
        auditedStreetCount: acc.audited,
        totalLengthM: r.total_distance_m || 0,
        auditedLengthM: r.completed_distance_m || 0,
      };
    });
  }
}
