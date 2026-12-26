package controllers

import controllers.base.*
import models.auth.{DefaultEnv, WithAdmin, WithOwner}
import models.banner.BannerMessage
import play.api.libs.json.{JsObject, Json}
import play.api.mvc.AnyContent
import service.{BannerService, ConfigService}

import javax.inject.{Inject, Singleton}
import scala.concurrent.ExecutionContext

@Singleton
class BannerController @Inject() (
    cc: CustomControllerComponents,
    configService: ConfigService,
    bannerService: BannerService
)(using ec: ExecutionContext)
    extends CustomBaseController(cc) {

  def getBanner = cc.securityService.SecuredAction(WithAdmin()) { implicit request =>
    bannerService.getAdmin(configService.getCityId).map { case (global, city) =>
      Ok(
        Json.obj(
          "is_owner" -> (request.identity.role == models.user.Role.Owner),
          "city_id"  -> configService.getCityId,
          "global"   -> global.map(bannerJson),
          "city"     -> city.map(bannerJson)
        )
      )
    }
  }

  def updateCityBanner =
    cc.securityService.SecuredAction(WithAdmin()) { implicit request =>
      updateBanner(Some(configService.getCityId), request.identity.userId)
    }

  def updateGlobalBanner =
    cc.securityService.SecuredAction(WithOwner()) { implicit request =>
      updateBanner(None, request.identity.userId)
    }

  private def updateBanner(cityId: Option[String], userId: String)(using request: play.api.mvc.Request[AnyContent]) =
    request.body.asJson match {
      case None => scala.concurrent.Future.successful(BadRequest(Json.obj("success" -> false, "error" -> "Expected JSON")))
      case Some(json) =>
        val message = (json \ "message").asOpt[String].getOrElse("")
        val enabled = (json \ "enabled").asOpt[Boolean].getOrElse(false)
        val landingOnly = (json \ "landing_only").asOpt[Boolean].getOrElse(true)
        val linkUrl = (json \ "link_url").asOpt[String]
        bannerService.update(cityId, message, enabled, landingOnly, linkUrl, userId).map {
          case Right(banner) =>
            Ok(Json.obj("success" -> true, "banner" -> bannerJson(banner)))
          case Left(rejection) =>
            BadRequest(Json.obj("success" -> false, "error" -> rejection.error))
        }
    }

  private def bannerJson(banner: BannerMessage): JsObject =
    Json.obj(
      "banner_id"    -> banner.bannerId,
      "city_id"      -> banner.cityId,
      "message"      -> banner.message,
      "enabled"      -> banner.enabled,
      "landing_only" -> banner.landingOnly,
      "link_url"     -> banner.linkUrl,
      "updated_at"   -> banner.updatedAt.toInstant.toString
    )
}
