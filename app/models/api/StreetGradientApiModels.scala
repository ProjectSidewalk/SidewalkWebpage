/**
 * Models for the street gradient (slope) fields of the Project Sidewalk API (#5223).
 *
 * The statistics ride on `/v3/api/accessScoreStreets` for every street; a street's elevation profile is served one
 * street at a time by `/v3/api/streetGrade`, since it is the one part too heavy for a city-wide payload.
 */
package models.api

import models.street.{DemSource, StreetGradient, StreetGradientConfidence, StreetGradientStats}
import play.api.libs.json.{JsNull, JsObject, JsValue, Json}

/** The slope fields, declared once so the city-wide payload and the per-street profile name them identically. */
object StreetGradientApiFields {
  import ApiFields.field

  /**
   * A street's slope statistics, read off an optional row so an unsampled street serializes as nulls.
   *
   * `meters_over_8pct` is the length over the 1:12 ramp limit, 8.33%: it is named for the round figure, like the
   * column behind it. `grade_quality` is what tells a reader why the grades are null (`structure`, `no_data`).
   */
  val statFields: Seq[ApiField[Option[StreetGradientStats]]] = Seq[ApiField[Option[StreetGradientStats]]](
    field("mean_grade")(_.flatMap(_.meanGrade)),
    field("max_grade")(_.flatMap(_.maxGrade)),
    field("net_grade")(_.flatMap(_.netGrade)),
    field("total_climb_meters")(_.flatMap(_.climbM)),
    field("total_descent_meters")(_.flatMap(_.descentM)),
    field("meters_over_5pct")(_.flatMap(_.metersOver5pctGrade)),
    field("meters_over_8pct")(_.flatMap(_.metersOver8pctGrade)),
    field("grade_confidence")(_.map(_.confidence)),
    field("grade_quality")(_.map(_.quality)),
    field("dem_source")(_.map(_.demSource))
  )
}

/**
 * An elevation model's credit, for the v3 API.
 *
 * @param source      The registered (or name-only) source being credited.
 * @param streetCount How many of the city's streets were sampled from it, where that is known.
 * @param confidence  How far grades from it can be trusted (`grade_confidence` on each of its streets), where that is
 *                    known. It is what lets a client say, before any street is opened, that a whole city's grades are
 *                    approximate: a `low` source has `net_grade` alone, and sits out of the score by default.
 */
case class DemSourceForApi(
    source: DemSource,
    streetCount: Option[Int] = None,
    confidence: Option[StreetGradientConfidence] = None
) {
  def toJson: JsObject = Json.obj(
    "dem_source" -> source.name,
    "title"      -> source.title,
    "credit"     -> source.credit,
    "licence"    -> source.licence,
    "url"        -> source.url,
    "citation"   -> source.citation
  ) ++ streetCount.map(n => Json.obj("street_count" -> n)).getOrElse(Json.obj())
    ++ confidence.map(c => Json.obj("confidence" -> c.name)).getOrElse(Json.obj())
}

/**
 * What a client needs to read and credit the slope fields, published under `grade` on `/v3/api/accessScoreConfig`
 * so no client re-declares a limit, a class break, a credit line, or the rule for when a city's grades are
 * approximate.
 *
 * @param sources The elevation models this city's streets were sampled from, most streets first, each with its
 *                street count and confidence; empty in a city that has not been sampled.
 */
case class StreetGradientConfigForApi(sources: Seq[DemSourceForApi]) {

  /**
   * Whether the city's grades are approximate as a whole: at least half of its sampled streets come from a `low`
   * confidence (coarse) model, whose grades are straight lines between each street's ends and sit out of the score
   * by default. Judged by street share rather than by the leading source alone, so a city sampled mostly from a
   * coarse model with a finer one filling gaps is still approximate, and one where a coarse model fills gaps in a
   * fine one is not. False in an unsampled city.
   */
  val approximate: Boolean = {
    val total = sources.flatMap(_.streetCount).sum
    val low   = sources.filter(_.confidence.contains(StreetGradientConfidence.Low)).flatMap(_.streetCount).sum
    total > 0 && low * 2 >= total
  }

  def toJson: JsObject = Json.obj(
    "walking_surface_limit"           -> StreetGradientStats.WalkingSurfaceLimit,
    "ramp_limit"                      -> StreetGradientStats.RampLimit,
    "map_class_breaks"                -> StreetGradientStats.MapClassBreaks,
    "region_steep_share_class_breaks" -> StreetGradientStats.RegionSteepShareClassBreaks,
    "region_min_grade_coverage"       -> StreetGradientStats.RegionMinGradeCoverage,
    "sources"                         -> sources.map(_.toJson),
    "approximate"                     -> approximate
  )
}

/**
 * One street's slope statistics and elevation profile, for the v3 API.
 *
 * @param gradient     The street's `street_gradient` row.
 * @param lengthMeters The street's geodesic length, which the profile's spacing is derived from.
 * @param stale        Whether the street's geometry has changed since it was sampled. The row then describes the line
 *                     the street used to follow, and `spacing_meters` (today's length over yesterday's sample count)
 *                     is only approximate, so the response says so instead of passing the numbers off as current.
 */
case class StreetGradeForApi(gradient: StreetGradient, lengthMeters: Double, stale: Boolean = false) {

  /**
   * The profile as meters at a stated spacing, or None where the row has no profile (a structure, a coarse-model row,
   * a street with no data). A single-sample profile has no spacing to state, so it is left out as well.
   */
  private def profileJson: Option[JsObject] = gradient.profileCm.filter(_.size >= 2).map { cm =>
    Json.obj(
      "spacing_meters"    -> lengthMeters / (cm.size - 1),
      "elevations_meters" -> cm.map(_ / 100.0)
    )
  }

  def toJson: JsObject = {
    val stats = gradient.stats
    Json.obj("street_edge_id" -> stats.streetEdgeId, "length_meters" -> lengthMeters) ++
      JsObject(StreetGradientApiFields.statFields.map(f => f.name -> f.value(Some(stats)))) ++
      Json.obj(
        "elev_start_meters"     -> stats.elevStartM,
        "elev_end_meters"       -> stats.elevEndM,
        "dem_resolution_meters" -> stats.demResolutionM,
        "sampled_at"            -> gradient.sampledAt,
        "stale"                 -> stale,
        "max_grade_from_meters" -> gradient.maxGradeFromM,
        "max_grade_to_meters"   -> gradient.maxGradeToM,
        "profile"               -> profileJson.getOrElse[JsValue](JsNull),
        "attribution"           -> DemSourceForApi(DemSource.forName(stats.demSource)).toJson
      )
  }
}
