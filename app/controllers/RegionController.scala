package controllers

import controllers.base.*
import controllers.helper.ControllerUtils.{parseIntegerSeq, NoUserId}
import models.auth.DefaultEnv
import models.report.ReportLinks
import models.utils.MyPostgresProfile.api.given
import play.api.libs.json.{JsArray, JsObject, Json}
import play.api.mvc.*
import play.silhouette.api.Silhouette
import play.silhouette.api.actions.UserAwareRequest
import service.RegionService

import javax.inject.*
import scala.concurrent.ExecutionContext

@Singleton
class RegionController @Inject() (
    cc: CustomControllerComponents,
    val silhouette: Silhouette[DefaultEnv],
    regionService: RegionService
)(using ec: ExecutionContext)
    extends CustomBaseController(cc) {

  /**
   * Get list of all regions with a boolean indicating if the given user has fully audited that region.
   *
   * User-aware (#4643): the landing page's choropleth calls this on a page that renders for cookie-less visitors. With
   * no identity we query with an id that matches no audit tasks, so every region reads as not-completed — the
   * same result a brand-new anonymous account would get (mirrors LabelController.getLabelData).
   */
  def getRegionsWithUserCompletion(regions: Option[String]) = cc.securityService.UserAwareAction {
    implicit request: UserAwareRequest[DefaultEnv, AnyContent] =>
      val regionIds: Seq[Int] = parseIntegerSeq(regions)
      val userId: String      = request.identity.map(_.userId).getOrElse(NoUserId)
      regionService.getRegionsWithUserCompletion(userId, regionIds).map { regions =>
        val features: Seq[JsObject] = regions.map { case (region, userCompleted) =>
          val properties: JsObject = Json.obj(
            "region_id"      -> region.regionId,
            "name"           -> region.name,
            "user_completed" -> userCompleted
          )
          Json.obj("type" -> "Feature", "geometry" -> region.geom, "properties" -> properties)
        }
        val featureCollection: JsObject = Json.obj("type" -> "FeatureCollection", "features" -> features)
        Ok(featureCollection)
      }
  }

  /**
   * Get audit coverage of each region.
   *
   * Public read: the landing-page choropleth, /labelMap, and the user dashboard's contribution map all load these
   * rates anonymously, so this stays ungated.
   *
   * @param regions Comma-separated region IDs to filter by.
   * @return        JSON array of `{region_id, total_distance_m, completed_distance_m, outdated_distance_m,
   *                current_imagery_distance_m, rate, explored_percent, needs_exploring, current_imagery_percent,
   *                needs_current_imagery, report_url, name, label_point}` objects, where `rate` is
   *                `completed_distance_m / total_distance_m`, or 1.0 for a region with no street distance.
   *                `outdated_distance_m` is the distance of streets needing re-audit (audited before, but on
   *                since-replaced imagery, #4384) -- those streets stay counted in `completed_distance_m`, so this is
   *                an annotation, not a subtraction. `needs_exploring` is whether streets are left to explore, past a
   *                few meters' tolerance, and `explored_percent` the whole percent to show: 100 exactly when
   *                nothing is left, at most 99 otherwise (#6150). `current_imagery_distance_m`,
   *                `current_imagery_percent` and `needs_current_imagery` are the same three facts counting only
   *                streets explored on the imagery they have today (`completed_distance_m` less
   *                `outdated_distance_m`), by the same rule. A page shows and tests these, so no page rounds or
   *                decides "done" for itself. `report_url` is the neighborhood's report
   *                ([[ReportLinks.reportById]]), so no page assembles that address either. `label_point` is
   *                `[lng, lat]` of the point inside the region furthest from its boundary, where a map label
   *                belongs; absent for a region whose shape has no inside.
   */
  def getRegionCompletionRates(regions: Option[String]) = Action.async {
    val regionIds: Seq[Int] = parseIntegerSeq(regions)

    for {
      // A maintenance script or a new city can leave region_completion empty; fill it before reading rates from it.
      _             <- regionService.rebuildRegionCompletionTableIfEmpty
      completions   <- regionService.getRegionCompletions(regionIds)
      outdatedDists <- regionService.getOutdatedDistanceByRegion
      labelAnchors  <- regionService.getRegionLabelAnchors
    } yield {
      val completionRates: Seq[JsObject] = for (completion <- completions) yield {
        val outdatedDistanceM: Double = outdatedDists.getOrElse(completion.regionId, 0.0)
        Json.obj(
          "region_id"                  -> completion.regionId,
          "total_distance_m"           -> completion.totalDistance,
          "completed_distance_m"       -> completion.auditedDistance,
          "outdated_distance_m"        -> outdatedDistanceM,
          "current_imagery_distance_m" -> completion.currentImageryDistance(outdatedDistanceM),
          "rate"                       -> completion.rate,
          "explored_percent"           -> completion.exploredPercent,
          "needs_exploring"            -> completion.needsExploring,
          "current_imagery_percent"    -> completion.currentImageryPercent(outdatedDistanceM),
          "needs_current_imagery"      -> completion.needsCurrentImagery(outdatedDistanceM),
          "report_url"                 -> ReportLinks.reportById(completion.regionId),
          "name"                       -> completion.name
        ) ++ labelAnchors.get(completion.regionId).fold(Json.obj()) { anchor =>
          Json.obj("label_point" -> Json.arr(anchor.lng, anchor.lat))
        }
      }
      Ok(JsArray(completionRates))
    }
  }

  /**
   * One region's street length by imagery year, for the imagery years on the Label Map's neighborhood card (#6150).
   * Its own request because only an open card needs it.
   *
   * @param regionId The region.
   * @return JSON object: `explored` and `newest` are arrays of `{year, distance_m}`, oldest year first: street
   *         length by the year of the imagery it was explored on, and by the year of the newest imagery it has
   *         now. `explored_year` and `newest_year` are the year holding the most length in each (absent for an
   *         empty series), and `explored_on_newest` is whether the streets were explored on the newest imagery
   *         they have, so no page decides either for itself. A street with no dated imagery is in neither series.
   */
  def getRegionImageryYears(regionId: Int) = Action.async {
    regionService.getRegionImageryYears(regionId).map { years =>
      def series(points: Seq[(Int, Double)]): JsArray =
        JsArray(points.map { case (year, meters) => Json.obj("year" -> year, "distance_m" -> meters) })
      Ok(
        Json.obj(
          "region_id"          -> regionId,
          "explored"           -> series(years.explored),
          "newest"             -> series(years.newest),
          "explored_on_newest" -> years.exploredOnNewest
        ) ++ years.exploredYear.fold(Json.obj())(year => Json.obj("explored_year" -> year))
          ++ years.newestYear.fold(Json.obj())(year => Json.obj("newest_year" -> year))
      )
    }
  }
}
