package controllers

import controllers.base.*
import controllers.helper.ControllerUtils.{parseIntegerSeq, NoUserId}
import models.auth.DefaultEnv
import models.region.RegionProgressMeasure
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
   * @return        JSON array of `{region_id, total_distance_m, completed_distance_m, outdated_distance_m, rate,
   *                up_to_date_rate, name}` objects, where `rate` is `completed_distance_m / total_distance_m`, or 1.0
   *                for a region with no street distance. `outdated_distance_m` is the distance of streets needing
   *                re-audit (audited before, but on since-replaced imagery, #4384) -- those streets stay counted in
   *                `completed_distance_m`, so this is an annotation, not a subtraction. `up_to_date_rate` is the
   *                subtraction (#6150): the share explored on the imagery in use now. The two rates are the fields
   *                [[models.region.RegionProgressMeasure]] names.
   */
  def getRegionCompletionRates(regions: Option[String]) = Action.async {
    val regionIds: Seq[Int] = parseIntegerSeq(regions)

    for {
      // A maintenance script or a new city can leave region_completion empty; fill it before reading rates from it.
      _             <- regionService.rebuildRegionCompletionTableIfEmpty
      completions   <- regionService.getRegionCompletions(regionIds)
      outdatedDists <- regionService.getOutdatedDistanceByRegion
    } yield {
      val completionRates: Seq[JsObject] = for (completion <- completions) yield {
        val outdatedDistanceM: Double = outdatedDists.getOrElse(completion.regionId, 0.0)
        Json.obj(
          "region_id"                              -> completion.regionId,
          "total_distance_m"                       -> completion.totalDistance,
          "completed_distance_m"                   -> completion.auditedDistance,
          "outdated_distance_m"                    -> outdatedDistanceM,
          RegionProgressMeasure.Explored.rateField -> completion.rate,
          RegionProgressMeasure.UpToDate.rateField -> completion.upToDateRate(outdatedDistanceM),
          "name"                                   -> completion.name
        )
      }
      Ok(JsArray(completionRates))
    }
  }
}
