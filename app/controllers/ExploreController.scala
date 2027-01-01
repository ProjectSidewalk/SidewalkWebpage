package controllers

import controllers.base.*
import controllers.helper.ControllerUtils.{anonSignupRedirect, holdUtmVisit, isAdmin, isMobile, isOverloaded, NotOwnIds}
import formats.json.CommentSubmissionFormats.*
import formats.json.ExploreFormats.{given, *}
import formats.json.MissionFormats.given
import models.audit.*
import models.auth.DefaultEnv
import models.label.POV
import models.mission.MissionType
import models.pano.PanoSource
import models.street.{StreetEdgeIssue, StreetEdgeIssueType}
import models.user.*
import models.utils.IpAddress
import play.api.i18n.Messages
import play.api.libs.json.*
import play.api.mvc.Result
import play.api.{Configuration, Logger}
import play.silhouette.api.Silhouette
import service.{ExploreTaskPostReturnValue, NotOwnSubmissionException}

import java.time.OffsetDateTime
import javax.inject.{Inject, Singleton}
import scala.concurrent.{ExecutionContext, Future}
import scala.util.{Failure, Success, Try}

@Singleton
class ExploreController @Inject() (
    cc: CustomControllerComponents,
    val silhouette: Silhouette[DefaultEnv],
    val config: Configuration,
    configService: service.ConfigService,
    exploreService: service.ExploreService,
    osmWayService: service.OsmWayService,
    rateLimiter: service.RateLimiter,
    missionService: service.MissionService,
    aiService: service.AiService,
    basemapService: service.BasemapService
)(using ec: ExecutionContext, assets: AssetsFinder)
    extends CustomBaseController(cc) {

  given Configuration = config
  private val logger  = Logger(this.getClass)
  // Read once: a bad or blank override then fails the controller at startup, not every Explore load.
  private val walkPlanner: JsValue = Json.toJson(service.WalkPlannerSettings.fromConfig(config))

  /**
   * Drops a bound Double that is NaN or infinite; the query binder lets both through (#5480).
   * @return The value when finite, else None.
   */
  private def finite(value: Option[Double]): Option[Double] = value.filter(v => !v.isNaN && !v.isInfinite)

  /**
   * Returns the Explore page: the tool's markup and session scalars only. The task, mission and route it opens on
   * come from [[getSession]], which the page requests with the query string this URL carried (#5650).
   *
   * User-aware only so a phone is turned away before it is asked for an account it can't use (#6145).
   */
  def explore = cc.securityService.UserAwareAction { implicit request =>
    request.identity match {
      // Labeling isn't supported on phones/tablets, so send mobile users to the mobile landing page instead.
      case user if isMobile =>
        cc.loggingService.insert(user.map(_.userId), request.ipAddress, "Visit_Audit_RedirectMobileLanding")
        Future.successful(holdUtmVisit(Redirect("/mobileLanding"), config))
      case None       => Future.successful(anonSignupRedirect(request))
      case Some(user) =>
        for {
          commonData       <- configService.getCommonPageData(request2Messages.lang)
          surveyData       <- exploreService.listSurveyQuestions
          tutorialStreetId <- configService.getTutorialStreetId
          makeCrops        <- configService.getMakeCrops
        } yield {
          val pageTitle: String = Messages("seo.title.explore", commonData.currentCity.cityNameShort)
          val basemap           = BasemapController.pageData(basemapService.currentArchive)
          noStore(
            Ok(
              views.html.apps.explore(commonData, pageTitle, user, surveyData, tutorialStreetId, makeCrops, basemap,
                walkPlanner)
            )
          )
        }
    }
  }

  /**
   * Resolves the session an Explore visit starts in -- the task, mission, region and route -- and the pano to open
   * at, as JSON. One request per page load, with the page's own query string; a visit's server-side log line is
   * written here, since this is where the visit resolves.
   */
  def getSession(
      newRegion: Boolean,
      retakeTutorial: Option[Boolean],
      routeId: Option[Int],
      resumeRoute: Boolean,
      regionId: Option[Int],
      streetEdgeId: Option[Int],
      lat: Option[Double],
      lng: Option[Double],
      panoId: Option[String],
      placeName: Option[String],
      heading: Option[Double],
      pitch: Option[Double],
      zoom: Option[Double],
      missionId: Option[Int]
  ) = cc.securityService.SecuredAction { implicit request =>
    val user: SidewalkUserWithRole = request.identity

    // Play's Double binder accepts NaN and Infinity, which the page would hand to the viewer as JS identifiers; a
    // hand-written seed value that is not finite is dropped rather than passed on (#5480).
    val seedLat     = finite(lat)
    val seedLng     = finite(lng)
    val seedHeading = finite(heading)
    val seedPitch   = finite(pitch)
    val seedZoom    = finite(zoom)

    // Explore's live URL (#5480) carries the mission it was written from, and that id is honored only for the
    // mission's owner: it tells the labeler's own tab -- a refresh, or one of the app's own reloads -- apart from
    // a shared link. The owner resumes their session as a bare /explore would, with the pano seed riding along;
    // for anyone else the id is inert and the lat/lng below is a drop-in, so a recipient never enters the sharer's
    // mission or route.
    val ownSessionF: Future[Boolean] = missionId match {
      case Some(mId) => missionService.getMission(mId).map(_.exists(_.userId == user.userId))
      case None      => Future.successful(false)
    }

    // NOTE: precedence is routeId, then streetEdgeId, then regionId, then lat/lng (an address drop-in, #4451).
    for {
      ownSession     <- ownSessionF
      exploreDataOpt <- (routeId, streetEdgeId, regionId, seedLat, seedLng) match {
        case (Some(routeId), _, _, _, _) =>
          exploreService.getDataForExplorePage(user.userId, retakeTutorial.getOrElse(false), newRegion = false,
            Some(routeId), resumeRoute, regionId = None, streetEdgeId = None)
        case (_, Some(streetEdgeId), _, _, _) =>
          exploreService.getDataForExplorePage(user.userId, retakingTutorial = false, newRegion = false, routeId = None,
            resumeRoute, regionId = None, Some(streetEdgeId))
        case (_, _, Some(regionId), _, _) =>
          exploreService.getDataForExplorePage(user.userId, retakeTutorial.getOrElse(false), newRegion = false,
            routeId = None, resumeRoute = resumeRoute, Some(regionId), streetEdgeId = None)
        case (_, _, _, Some(lt), Some(lg)) if !ownSession =>
          // Free exploration at a searched address under an exploreAddress mission (#4451); falls back to the
          // normal flow when no street is close enough to the requested point.
          exploreService.getDataForExploreAddressPage(user.userId, lt, lg).flatMap {
            case Some(exploreAddressData) => Future.successful(Some(exploreAddressData))
            case None                     =>
              exploreService.getDataForExplorePage(user.userId, retakeTutorial.getOrElse(false), newRegion,
                routeId = None, resumeRoute, regionId = None, streetEdgeId = None)
          }
        case _ =>
          exploreService.getDataForExplorePage(user.userId, retakeTutorial.getOrElse(false), newRegion, routeId = None,
            resumeRoute, regionId = None, streetEdgeId = None)
      }
    } yield exploreDataOpt match {
      case None =>
        cc.loggingService.insert(user.userId, request.ipAddress, "Visit_Audit_AllRegionsFinished")
        noStore(Ok(Json.obj("all_regions_finished" -> true)))
      case Some(exploreData) =>
        val isExploreAddress: Boolean =
          exploreData.mission.missionType == MissionType.ExploreAddress
        // The owner's seed is only right for the mission it was written in. A resume that landed elsewhere -- the
        // mission completed since (a modal was up, a bookmark is days old), a route ended -- opens at its own task
        // instead of kilometres away at a stale pano; the tutorial takes no seed either.
        val seedOwnSession: Boolean =
          ownSession && missionId.contains(exploreData.mission.missionId) &&
            exploreData.mission.missionType != MissionType.AuditOnboarding

        // Log the visit.
        val activityStr: String =
          if (exploreData.userRoute.isDefined) s"Visit_Audit_RouteId=${exploreData.userRoute.get.routeId}"
          else if (exploreData.servedStreetId.isDefined) s"Visit_Audit_StreetEdgeId=${exploreData.servedStreetId.get}"
          else if (regionId.isDefined && routeId.isEmpty && streetEdgeId.isEmpty)
            s"Visit_Audit_RegionId=${regionId.get}"
          else if (isExploreAddress) s"Visit_Audit_ExploreAddress_Lat=${seedLat.get}_Lng=${seedLng.get}"
          else if (newRegion) "Visit_Audit_NewRegionSelected"
          else "Visit_Audit"
        cc.loggingService.insert(user.userId, request.ipAddress, activityStr)

        // The id that failed is logged separately, because it reaches neither the activity string above (which names
        // the route the session ended up in, if any) nor the page (which is told only that something was dropped).
        // Without it, a stale share link can't be told apart from a typo, or traced back to what was shared (#5156).
        if (exploreData.routeUnavailable) {
          routeId.foreach { rId =>
            cc.loggingService.insert(user.userId, request.ipAddress, s"Visit_Audit_UnresolvableRouteId=$rId")
          }
        }
        if (exploreData.streetUnavailable) {
          streetEdgeId.foreach { sId =>
            cc.loggingService.insert(user.userId, request.ipAddress, s"Visit_Audit_UnresolvableStreetEdgeId=$sId")
          }
        }

        // The pano is seeded at panoId or lat/lng for an admin exploring a specific street, at lat/lng for an address
        // drop-in (any user) -- where a pano + POV seed can ride along (the label card's "Explore here", #4637): the
        // pano wins when it loads, with the lat/lng as its fallback (#4635) -- or for the owner of a live URL's mission
        // (#5480). A POV needs a heading; pitch and zoom just refine it.
        val (startLat, startLng, startPanoId, startPlaceName) =
          (exploreData.servedStreetId, isAdmin(user), panoId, seedLat, seedLng) match {
            case (Some(_), true, Some(p), _, _)         => (None, None, Some(p), None)
            case (Some(_), true, _, Some(lt), Some(lg)) => (Some(lt), Some(lg), None, None)
            // placeName rides along only on the drop-in path -- it names the searched place in the landing greeting.
            case (None, _, p, Some(lt), Some(lg)) if isExploreAddress || seedOwnSession =>
              (Some(lt), Some(lg), p, placeName)
            case _ => (None, None, None, None)
          }
        val seeded: Boolean       = startLat.isDefined || startPanoId.isDefined
        val startPov: Option[POV] =
          if (seeded) seedHeading.map(h => POV(h, seedPitch.getOrElse(0.0), seedZoom.getOrElse(1.0))) else None

        noStore(
          Ok(
            Json.toJson(
              ExploreSession(
                exploreData.task, exploreData.mission, exploreData.region.regionId, exploreData.region.name,
                exploreData.nextTempLabelId, exploreData.userRoute.map(_.routeId),
                exploreData.userRoute.map(_.userRouteId), exploreData.route.map(_.name), exploreData.routeResumed,
                exploreData.routeUnavailable, exploreData.streetUnavailable, exploreData.regionFinished, startLat,
                startLng, startPanoId, startPov, startPlaceName
              )
            )
          )
        )
    }
  }

  /**
   * This method handles a comment POST request. It parses the comment and inserts it into the comment table.
   */
  def postComment = cc.securityService.SecuredAction(parse.json) { implicit request =>
    val submission = request.body.validate[CommentSubmission]
    submission.fold(
      errors => { Future.successful(BadRequest(Json.obj("status" -> "Error", "message" -> JsError.toJson(errors)))) },
      data => {
        exploreService
          .insertComment(
            AuditTaskComment(0, data.auditTaskId, data.missionId, data.streetEdgeId, request.identity.userId,
              request.ipAddress, data.panoId, data.heading, data.pitch, data.zoom, data.lat, data.lng,
              OffsetDateTime.now, data.comment)
          )
          .map { (commentId: Int) => Ok(Json.obj("comment_id" -> commentId)) }
      }
    )
  }

  /**
   * Determine whether a survey should be shown to the signed-in user.
   */
  def shouldDisplaySurvey = cc.securityService.SecuredAction { implicit request =>
    exploreService
      .shouldDisplaySurvey(request.identity.userId)
      .map(displaySurvey => Ok(Json.obj("displayModal" -> displaySurvey)))
  }

  /**
   * Submit the data associated with a completed survey.
   */
  def postSurvey = cc.securityService.SecuredAction(parse.json) { implicit request =>
    val submission = request.body.validate[Seq[SurveySingleSubmission]]
    submission.fold(
      errors => { Future.successful(BadRequest(Json.obj("status" -> "Error", "message" -> JsError.toJson(errors)))) },
      data => {
        exploreService.submitSurvey(request.identity.userId, request.ipAddress, data).map { _ =>
          cc.loggingService.insert(request.identity.userId, request.ipAddress, "SurveySubmit")
          Ok(Json.obj("survey_success" -> "True"))
        }
      }
    )
  }

  /**
   * Return the user's completed Explore missions in the given region in a JSON array.
   */
  def getCompletedExploreMissionsInRegion(regionId: Int) = cc.securityService.SecuredAction { implicit request =>
    missionService
      .getCompletedExploreMissionsInRegion(request.identity.userId, regionId)
      .map(missions => Ok(JsArray(missions.map(Json.toJson(_)))))
  }

  /**
   * This method handles a POST request in which user reports missing imagery.
   *
   * An accepted report records a street_edge_issue row and nothing else — evidence for the offline imagery checker,
   * never an audit credit (#4922). The per-user limit bounds how much junk evidence a client stuck in a loop (a
   * flaky imagery provider, a viewer that will not initialize) can file at one street per round trip, and no
   * client-side guard protects the ~1 hour of cached bundles still running without one after a deploy (#4918).
   */
  def postNoImagery = cc.securityService.SecuredAction(parse.json) { implicit request =>
    val limit  = rateLimiter.limit("no-imagery")
    val userId = request.identity.userId
    if (!rateLimiter.allow(s"no-imagery:user:$userId", limit)) {
      logger.warn(s"User $userId exceeded the missing-imagery report limit; refusing to record more reports.")
      Future.successful(
        TooManyRequests(Json.obj("status" -> "Error", "message" -> "Too many missing-imagery reports."))
          .withHeaders("Retry-After" -> limit.window.toSeconds.toString)
      )
    } else {
      val submission = request.body.validate[NoStreetViewSubmission]
      submission.fold(
        errors => { Future.successful(BadRequest(Json.obj("status" -> "Error", "message" -> JsError.toJson(errors)))) },
        noSv => {
          exploreService
            .insertNoImagery(
              StreetEdgeIssue(0, noSv.task.streetEdgeId, StreetEdgeIssueType.PanoNotAvailable, request.identity.userId,
                request.ipAddress, OffsetDateTime.now)
            )
            .map(_ => Ok(Json.obj("success" -> noSv.task.streetEdgeId)))
        }
      )
    }
  }

  /**
   * Get the audit tasks in the given region for the signed-in user.
   */
  def getTasksInARegion(regionId: Int) = cc.securityService.SecuredAction { implicit request =>
    exploreService
      .selectTasksInARegion(regionId, request.identity.userId)
      .map(tasks => Ok(Json.obj("type" -> "FeatureCollection", "features" -> JsArray(tasks.map(Json.toJson(_))))))
  }

  def getTasksInARoute(userRouteId: Int) = Action.async {
    exploreService
      .selectTasksInRoute(userRouteId)
      .map(tasks => Ok(Json.obj("type" -> "FeatureCollection", "features" -> JsArray(tasks.map(Json.toJson(_))))))
  }

  /**
   * Get the speed limit at a point. Fallback for positions off our street network; served from our DB when possible.
   */
  def getSpeedLimit(lat: Double, lng: Double) = cc.securityService.SecuredAction { implicit request =>
    // Inert-until-enabled IP guard: each cache-missing lookup can cost an Overpass query, so cap scripted floods.
    val limit = rateLimiter.limit("speed-limit")
    if (!rateLimiter.allow(s"speed-limit:ip:${request.ipAddress}", limit)) {
      Future.successful(
        TooManyRequests(Json.obj("error" -> "Too many speed limit lookups."))
          .withHeaders("Retry-After" -> limit.window.toSeconds.toString)
      )
    } else {
      osmWayService.getSpeedLimitAtPoint(lat, lng).map(maxSpeed => Ok(Json.obj("max_speed" -> maxSpeed)))
    }
  }

  /** Largest `POST /task` body the server reads: 8 MB. A normal one is under 150 KB, but a stalled one piles up. */
  private val TaskMaxBytes: Long = 8L << 20

  /**
   * Parse the submitted data and insert them into tables.
   */
  def post = cc.securityService.SecuredAction(
    signedInFirst(parse.json(maxLength = TaskMaxBytes))
  ) { implicit request =>
    val submission = request.body.validate[AuditTaskSubmission]
    submission.fold(
      errors => { Future.successful(BadRequest(Json.obj("status" -> "Error", "message" -> JsError.toJson(errors)))) },
      submission => { processAuditTaskSubmissions(submission, request.ipAddress, request.identity) }
    )
  }

  /**
   * Helper function that updates database with all data submitted through the explore page.
   */
  private def processAuditTaskSubmissions(
      data: AuditTaskSubmission,
      ipAddress: IpAddress,
      user: SidewalkUserWithRole
  ): Future[Result] = {
    val missionId: Int           = data.missionProgress.missionId
    val currTime: OffsetDateTime = data.timestamp

    // Save metadata for panos merely viewed this session, off the request's critical path (failures are logged inside
    // savePanoInfo and cost nothing else). Panos carried by a label are excluded: submitExploreData commits those
    // atomically with their labels (#4587), so writing them here too would just double the statements.
    val labeledPanoIds: Set[String] = data.labels.flatMap(_.pano).map(_.panoId).toSet
    val _ = exploreService.savePanoInfo(data.panos.filterNot(p => labeledPanoIds.contains(p.panoId)))

    // First do all the important stuff that needs to be done synchronously.
    val response: Future[Result] = exploreService
      .submitExploreData(data, user.userId)
      .transform {
        // Turned away before it began, as the city is overloaded: the error handler's 503 has the page send it again.
        case Failure(e) if isOverloaded(e) => Failure(e)
        // Not an error: a page left open across a sign-in or sign-out sends this, and reloads on the refusal.
        case Failure(e: NotOwnSubmissionException) =>
          logger.info(e.getMessage)
          Success(NotOwnIds)
        case Failure(e) =>
          // submitExploreData is transactional, so a failure inside it (including a label's integral pano write, #4587)
          // means none of the submission was saved. Scoped to that future alone: once the success branch below runs,
          // the transaction has committed, and a failure there must not claim otherwise.
          logger.error("Explore submission failed; nothing from it was saved.", e)
          Success(InternalServerError(Json.obj("status" -> "Error", "message" -> "Failed to save submitted data.")))
        case Success(returnData: ExploreTaskPostReturnValue) =>
          Try {
            // Now we do all the stuff that can be done async, we can return the response before these are done.

            // Insert environment async.
            val env: EnvironmentSubmission = data.environment
            exploreService
              .insertEnvironment(
                AuditTaskEnvironment(0, returnData.auditTaskId, missionId, env.browser, env.browserVersion,
                  env.browserWidth, env.browserHeight, env.availWidth, env.availHeight, env.screenWidth,
                  env.screenHeight, env.operatingSystem, ipAddress, env.language, env.cssZoom, Some(currTime))
              )
              .failed
              .foreach(e => logger.error("Error saving explore environment data.", e))

            // Insert interactions async, send time spent auditing to scistarter (which uses the interactions table).
            exploreService
              .insertMultipleInteractions(data.interactions.map { interaction =>
                AuditTaskInteraction(0, returnData.auditTaskId, missionId, interaction.action, interaction.panoId,
                  interaction.lat, interaction.lng, interaction.heading, interaction.pitch, interaction.zoom,
                  interaction.note, interaction.temporaryLabelId, interaction.timestamp)
              })
              .map { _ =>
                // Send labels to SidewalkAI API for AI validation. Only available for some label types and imagery sources.
                // A source the API can't download itself waits for the nightly sweep: a pano first labeled today
                // usually isn't in the scraped store yet, so asking now would only fail.
                val labelsToSend = returnData.newLabels.filter { l =>
                  PanoSource.aiValidates(l.panoSource, l.labelType) &&
                  PanoSource.aiApiDownloadableSources.contains(l.panoSource) && !l.tutorial
                }
                aiService
                  .validateLabelsWithAi(labelsToSend.map(_.labelId))
                  .onComplete {
                    case Success(_) =>
                      if (labelsToSend.nonEmpty) logger.info(s"AI validation(s) completed successfully.")
                    case Failure(e) => logger.error("Error occurred when submitting AI validations:", e)
                  }

                // Send contributions to SciStarter async so that it can be recorded in their user dashboard there.
                val eligibleUser: Boolean = Role.SCISTARTER_ROLES.contains(user.role)
                if (returnData.newLabels.nonEmpty && config.get[String]("environment-type") == "prod" && eligibleUser) {
                  exploreService
                    .secondsSpentAuditing(
                      user.userId,
                      returnData.newLabels.map(_.labelId).min,
                      returnData.newLabels.map(_.timeCreated).max
                    )
                    .flatMap { (timeSpent: Double) =>
                      configService.sendSciStarterContributions(user.email, returnData.newLabels.length, timeSpent)
                    }
                    .failed
                    .foreach(e => logger.error("Error sending contributions to SciStarter.", e))
                }
              }
              .failed
              .foreach(e => logger.error("Error saving explore interaction data.", e))

            // Return the final result.
            Ok(
              Json.obj(
                "audit_task_id"  -> returnData.auditTaskId,
                "street_edge_id" -> data.auditTask.streetEdgeId,
                "mission"        -> returnData.mission.map(Json.toJson(_)),
                "label_ids"      -> returnData.newLabels
                  .map(l => Json.obj("label_id" -> l.labelId, "temporary_label_id" -> l.temporaryLabelId)),
                "updated_streets" -> returnData.updatedStreets.map(Json.toJson(_)),
                "refresh_page" -> returnData.refreshPage, // If we notice something out of whack, tell front-end to refresh.
                "covered_ranges" -> returnData.coveredRanges.map(Json.toJson(_))
              )
            )
          }
      }
    response
  }
}
