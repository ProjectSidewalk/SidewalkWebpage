package controllers

import controllers.base.*
import controllers.helper.ControllerUtils.holdUtmVisit
import formats.json.RouteBuilderFormats.{routeWithStatsWrites, NewRoute, RouteUpdate}
import models.route.{RouteRejection, SavedRoute}
import play.api.Configuration
import play.api.i18n.Messages
import play.api.libs.json.*
import play.api.mvc.{Action, AnyContent, Result}
import service.{ConfigService, RouteService}

import javax.inject.{Inject, Singleton}
import scala.concurrent.{ExecutionContext, Future}

@Singleton
class RouteBuilderController @Inject() (
    cc: CustomControllerComponents,
    configService: ConfigService,
    routeService: RouteService
)(using config: Configuration, assets: AssetsFinder, ec: ExecutionContext)
    extends CustomBaseController(cc) {

  /**
   * Renders the public /routes page: the city's saved routes, newest first (#4688).
   *
   * User-aware like /leaderboard, so nobody needs an account to see it (#6145): routes are already shareable by
   * bare id/slug, so the listing exposes nothing a share link doesn't.
   */
  def routesPage = cc.securityService.UserAwareAction { implicit request =>
    for {
      commonData <- configService.getCommonPageData(request2Messages.lang)
      // One past the cap, so a city with exactly ListingMax routes isn't told some are hidden.
      cityRoutes <- routeService.getRoutesForCity(RouteBuilderController.ListingMax + 1)
    } yield {
      cc.loggingService.insert(request.identity.map(_.userId), request.ipAddress, "Visit_Routes")
      val truncated = cityRoutes.size > RouteBuilderController.ListingMax
      val page      = views.html.apps
        .routeList(commonData, request.identity, cityRoutes.take(RouteBuilderController.ListingMax), truncated)
      holdUtmVisit(Ok(page), config)
    }
  }

  /**
   * The JSON a save or update returns: the route's identity plus the display data its card needs, so the client
   * (including a guest, whose route list lives in localStorage) can refresh a card without a second request.
   */
  private def savedRouteJson(saved: SavedRoute): JsObject = Json.obj(
    "route_id"         -> saved.routeId,
    "name"             -> saved.name,
    "slug"             -> saved.slug,
    "region_name"      -> saved.regionName,
    "region_count"     -> saved.regionCount,
    "distance_meters"  -> saved.distanceMeters,
    "encoded_polyline" -> saved.encodedPolyline,
    "thumbnail_url"    -> saved.thumbnailUrl
  )

  /** Turns a service-layer rejection into a 400 carrying the message localized for this request. */
  private def rejected(rejection: RouteRejection)(using messages: Messages): Result =
    BadRequest(Json.obj("status" -> "Error", "message" -> Messages(rejection.messageKey, rejection.maxLength)))

  def saveRoute = cc.securityService.SecuredAction(parse.json) { implicit request =>
    val submission = request.body.validate[NewRoute]
    submission.fold(
      errors => { Future.successful(BadRequest(Json.obj("status" -> "Error", "message" -> JsError.toJson(errors)))) },
      data => {
        routeService.saveRoute(data, request.identity.userId).map {
          case Left(rejection) => rejected(rejection)
          case Right(saved)    => Ok(savedRouteJson(saved))
        }
      }
    )
  }

  /** Returns the signed-in (or anonymous) user's saved routes as JSON, newest first. */
  def getUserRoutes = cc.securityService.SecuredAction { implicit request =>
    routeService.getRoutesForUser(request.identity.userId).map { routes => Ok(Json.toJson(routes)) }
  }

  /**
   * Returns a route's ordered street list, matching the POST /saveRoute wire format, so the client can draw the
   * route from its local street GeoJSON. No ownership check — routes are shareable by id (/explore?routeId=).
   *
   * @param routeId ID of the route; 404 if it doesn't exist or has been deleted.
   */
  def getRouteStreets(routeId: Int) = cc.securityService.SecuredAction { _ =>
    routeService.getRouteStreets(routeId).map {
      case Some(streets) =>
        Ok(
          Json.obj(
            "route_id" -> routeId,
            "streets"  -> streets.map(s => Json.obj("street_id" -> s.streetEdgeId, "reverse" -> s.reverse))
          )
        )
      case None => NotFound(Json.obj("status" -> "Error", "message" -> "Route not found"))
    }
  }

  /**
   * Updates a route owned by the requesting user: any subset of {"name", "description", "streets"}. A rename
   * regenerates the route's slug (the old slug keeps redirecting); a streets update replaces the walking order
   * in place, so the route keeps its id, usage stats, and share links.
   *
   * @param routeId ID of the route to update; 404 if it doesn't exist or isn't owned by the requesting user.
   */
  def updateRoute(routeId: Int) = cc.securityService.SecuredAction(parse.json) { implicit request =>
    request.body
      .validate[RouteUpdate]
      .fold(
        errors => Future.successful(BadRequest(Json.obj("status" -> "Error", "message" -> JsError.toJson(errors)))),
        update => {
          val shapeError: Option[Result] =
            if (update.name.isEmpty && update.description.isEmpty && update.streets.isEmpty) {
              Some(BadRequest(Json.obj("status" -> "Error", "message" -> "Nothing to update")))
            } else if (update.name.exists(_.trim.isEmpty)) {
              Some(BadRequest(Json.obj("status" -> "Error", "message" -> "Missing name")))
            } else if (update.streets.exists(_.isEmpty)) {
              Some(BadRequest(Json.obj("status" -> "Error", "message" -> "A route must have at least one street")))
            } else { None }
          shapeError match {
            case Some(error) => Future.successful(error)
            case None        =>
              routeService.updateRoute(routeId, request.identity.userId, update).map {
                case Left(rejection)    => rejected(rejection)
                case Right(Some(saved)) => Ok(savedRouteJson(saved))
                case Right(None)        => NotFound(Json.obj("status" -> "Error", "message" -> "Route not found"))
              }
          }
        }
      )
  }

  /**
   * Redirects a /r/<slug> share link to the route in Explore. Unauthenticated so share links work logged-out
   * (/explore handles anonymous sign-up itself); retired slugs of renamed routes keep redirecting via the alias
   * table.
   *
   * A link that resolves to nothing gets its own 404 rather than the generic one (#5164). Whoever is holding a
   * share link was after a route, so the page says that is what failed and offers the city's route list — which
   * may well hold the route itself, since the usual cause is a slug retyped rather than copied (#5150). It stays
   * a 404: there is no page to load anyway, and a broken link answering 200 misleads crawlers and anyone
   * debugging one. Deleted and never-existed are deliberately not told apart — that costs another query, and the
   * copy is honest about both.
   *
   * @param slug The route's slug, matched case-insensitively so a retyped link resolves; 404 if unknown or the
   *             route has been deleted.
   */
  def routeBySlug(slug: String): Action[AnyContent] = Action.async { implicit request =>
    routeService.resolveSlug(slug).map {
      case Some(routeId) => Redirect(s"/explore?routeId=$routeId", FOUND)
      case None          =>
        NotFound(
          views.html.errors.errorPage(
            NOT_FOUND,
            Messages("error.404.route.heading"),
            Messages("error.404.route.message"),
            requestedPath = Some(request.path),
            action = Some(
              views.ErrorPageAction(
                Messages("error.404.route.browse"),
                controllers.routes.RouteBuilderController.routesPage.url
              )
            )
          )
        )
    }
  }

  /**
   * Soft-deletes a route owned by the requesting user; its share links stop working.
   *
   * @param routeId ID of the route to delete; 404 if it doesn't exist or isn't owned by the requesting user.
   */
  def deleteRoute(routeId: Int) = cc.securityService.SecuredAction { implicit request =>
    routeService.deleteRoute(routeId, request.identity.userId).map {
      case true  => Ok(Json.obj("route_id" -> routeId, "deleted" -> true))
      case false => NotFound(Json.obj("status" -> "Error", "message" -> "Route not found"))
    }
  }
}

object RouteBuilderController {

  /** Cap on the routes the /routes page renders, so the page stays bounded as a city's route count grows. */
  val ListingMax: Int = 500
}
