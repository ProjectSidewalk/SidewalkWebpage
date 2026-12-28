package controllers

import controllers.base.*
import controllers.helper.ControllerUtils.{isAdmin, isMobile, regionsParam, NotOwnIds}
import controllers.helper.ValidateHelper.ValidateParams
import formats.json.CommentSubmissionFormats.LabelMapValidationCommentSubmission
import formats.json.LabelFormats
import formats.json.MissionFormats.given
import formats.json.ValidateFormats.{
  EnvironmentSubmission,
  LabelMapValidationSubmission,
  LabelValidationSubmission,
  MissionRequest,
  MoreLabelsRequest,
  ValidationTaskSubmission
}
import models.auth.WithAdmin
import models.label.{AdminValidationData, LabelType, LabelValidationMetadata}
import models.mission.MissionType
import models.user.*
import models.utils.IpAddress
import models.validation.{
  LabelValidation,
  ValidationOption,
  ValidationReason,
  ValidationTaskComment,
  ValidationTaskEnvironment,
  ValidationTaskInteraction
}
import play.api.{Configuration, Logger}
import play.api.i18n.Messages
import play.api.libs.json.*
import play.api.mvc.Result
import service.{GoldExampleAnswer, ReasonNotOffered, ValidationSubmission, ValidationTaskPostReturnValue}

import java.time.OffsetDateTime
import java.time.temporal.ChronoUnit
import java.util.UUID
import javax.inject.{Inject, Singleton}
import scala.concurrent.{ExecutionContext, Future}
import scala.util.Try

@Singleton
class ValidateController @Inject() (
    cc: CustomControllerComponents,
    val config: Configuration,
    configService: service.ConfigService,
    labelService: service.LabelService,
    validationService: service.ValidationService,
    authenticationService: service.AuthenticationService,
    regionService: service.RegionService,
    userService: service.UserService,
    panoDataService: service.PanoDataService,
    osmWayService: service.OsmWayService,
    missionService: service.MissionService,
    aiService: service.AiService,
    goldExampleService: service.GoldExampleService
)(using ec: ExecutionContext, assets: AssetsFinder)
    extends CustomBaseController(cc) {
  given Configuration = config
  private val logger  = Logger(this.getClass)

  /**
   * Returns the validation page.
   * @param regions         Comma-separated list of region names or region IDs to validate (could be mixed).
   * @param unvalidatedOnly Boolean indicating whether to show only labels with no prior validations.
   * @param neighborhoods   Old name for `regions`, still read so existing links keep working.
   */
  def validate(regions: Option[String], unvalidatedOnly: Option[Boolean], neighborhoods: Option[String]) =
    cc.securityService.SecuredAction { implicit request =>
      if (isMobile) {
        // mobileValidate takes the same query params, so forward them along with the redirect.
        cc.loggingService.insert(request.identity.userId, request.ipAddress, "Visit_Validate_RedirectMobile")
        Future.successful(Redirect("/mobile", request.queryString))
      } else {
        checkParams(
          adminVersion = false,
          None,
          None,
          regionsParam(regions, neighborhoods),
          unvalidatedOnly,
          triage = None,
          teams = None
        ).flatMap { case (validateParams, response) =>
          if (response.header.status == 200) {
            val user: SidewalkUserWithRole = request.identity
            for {
              tags           <- labelService.getTagsForCurrentCity
              commonPageData <- configService.getCommonPageData(request2Messages.lang)
            } yield {
              cc.loggingService.insert(user.userId, request.ipAddress, "Visit_Validate")
              val title: String = Messages("seo.title.validate", commonPageData.currentCity.cityNameShort)
              noStore(
                Ok(
                  views.html.apps.validate(commonPageData, "/validate", title, user, validateParams, tags)
                )
              )
            }
          } else {
            Future.successful(response)
          }
        }
      }
    }

  /**
   * Returns the Expert Validate page, optionally with some admin filters.
   * @param labelType       Label type to validate, by name.
   * @param users           Comma-separated list of usernames or user IDs to validate (could be mixed).
   * @param regions         Comma-separated list of region names or region IDs to validate (could be mixed).
   * @param unvalidatedOnly Boolean indicating whether to show only labels with no prior validations.
   * @param triage          Serve the triage queue first (the default); false gives the same stream /validate gets.
   * @param neighborhoods   Old name for `regions`, still read so existing links keep working.
   * @param teams           Comma-separated list of team names or team IDs whose members' labels to validate.
   */
  def expertValidate(
      labelType: Option[String],
      users: Option[String],
      regions: Option[String],
      unvalidatedOnly: Option[Boolean],
      triage: Option[Boolean],
      neighborhoods: Option[String],
      teams: Option[String]
  ) =
    cc.securityService.SecuredAction(WithAdmin()) { implicit request =>
      if (isMobile) {
        cc.loggingService.insert(request.identity.userId, request.ipAddress, "Visit_ExpertValidate_RedirectMobile")
        Future.successful(Redirect("/mobile"))
      } else {
        checkParams(
          adminVersion = true,
          labelType,
          users,
          regionsParam(regions, neighborhoods),
          unvalidatedOnly,
          triage,
          teams
        ).flatMap { case (validateParams, response) =>
          if (response.header.status == 200) {
            val user: SidewalkUserWithRole = request.identity
            for {
              tags           <- labelService.getTagsForCurrentCity
              commonPageData <- configService.getCommonPageData(request2Messages.lang)
            } yield {
              cc.loggingService.insert(user.userId, request.ipAddress, "Visit_ExpertValidate")
              noStore(
                Ok(
                  views.html.apps.validate(commonPageData, "/expertValidate", Messages("seo.title.expert.validate"),
                    user, validateParams, tags)
                )
              )
            }
          } else {
            Future.successful(response)
          }
        }
      }
    }

  /**
   * Returns the validation page for mobile.
   * @param regions         Comma-separated list of region names or region IDs to validate (could be mixed).
   * @param unvalidatedOnly Boolean indicating whether to show only labels with no prior validations.
   * @param neighborhoods   Old name for `regions`, still read so existing links keep working.
   */
  def mobileValidate(regions: Option[String], unvalidatedOnly: Option[Boolean], neighborhoods: Option[String]) =
    cc.securityService.SecuredAction { implicit request =>
      checkParams(
        adminVersion = false,
        None,
        None,
        regionsParam(regions, neighborhoods),
        unvalidatedOnly,
        triage = None,
        teams = None
      ).flatMap { case (validateParams, response) =>
        if (response.header.status == 200) {
          val user: SidewalkUserWithRole = request.identity
          for {
            tags           <- labelService.getTagsForCurrentCity
            commonPageData <- configService.getCommonPageData(request2Messages.lang)
          } yield {
            if (!isMobile) {
              cc.loggingService.insert(user.userId, request.ipAddress, "Visit_MobileValidate_RedirectHome")
              Redirect("/")
            } else {
              cc.loggingService.insert(user.userId, request.ipAddress, "Visit_MobileValidate")
              val title: String = Messages("seo.title.validate", commonPageData.currentCity.cityNameShort)
              noStore(
                Ok(
                  views.html.apps.mobileValidate(commonPageData, title, user, validateParams, tags)
                )
              )
            }
          }
        } else {
          Future.successful(response)
        }
      }
    }

  /**
   * Checks filtering parameters passed into the validate endpoints, and returns an error message if any are invalid.
   * @param adminVersion    Boolean indicating whether the admin version of the page is being shown.
   * @param labelType       Label type to validate, by name.
   * @param users           Comma-separated list of usernames or user IDs to validate (could be mixed).
   * @param regions         Comma-separated list of region names or region IDs to validate (could be mixed).
   * @param unvalidatedOnly Boolean indicating whether to show only labels with no prior validations.
   * @param triage          Serve the triage queue first; only the admin pages offer it, where it defaults to on.
   * @param teams           Comma-separated list of team names or team IDs to validate (could be mixed).
   */
  def checkParams(
      adminVersion: Boolean,
      labelType: Option[String],
      users: Option[String],
      regions: Option[String],
      unvalidatedOnly: Option[Boolean],
      triage: Option[Boolean],
      teams: Option[String]
  ): Future[(ValidateParams, Result)] = {
    // Users and regions may be given by id or by name, so each is resolved both ways before deciding it is invalid.
    val parsedLabelType: Option[Option[LabelType]]       = labelType.map(LabelType.withNameOption)
    val userIdsList: Option[Seq[Future[Option[String]]]] = users.map(
      _.split(',')
        .map(_.trim)
        .map { userStr =>
          val parsedUserId: Try[UUID] = Try(UUID.fromString(userStr))
          if (parsedUserId.isSuccess) {
            authenticationService.findByUserId(parsedUserId.get.toString).flatMap {
              case Some(u) => Future.successful(Some(u.userId))
              case None    => authenticationService.findByUsername(userStr).map(_.map(_.userId))
            }
          } else {
            authenticationService.findByUsername(userStr).map(_.map(_.userId))
          }
        }
        .toSeq
    )
    val regionIdList: Option[Seq[Future[Option[Int]]]] = regions.map(
      _.split(",")
        .map { regionStr =>
          val parsedRegionId: Try[Int] = Try(regionStr.toInt)
          if (parsedRegionId.isSuccess) {
            regionService.getRegion(parsedRegionId.get).flatMap {
              case Some(region) => Future.successful(Some(region.regionId))
              case None         => regionService.getRegionByName(regionStr).map(_.map(_.regionId))
            }
          } else {
            regionService.getRegionByName(regionStr).map(_.map(_.regionId))
          }
        }
        .toSeq
    )
    val teamIdList: Option[Seq[Future[Option[Int]]]] =
      teams.map(
        _.split(',').map(_.trim).toSeq.map(teamStr => userService.findTeamByIdOrName(teamStr).map(_.map(_.teamId)))
      )
    for {
      userIds: Option[Seq[Option[String]]] <- userIdsList match {
        case Some(userIds) => Future.sequence(userIds).map(Some(_))
        case None          => Future.successful(None)
      }
      regionIds: Option[Seq[Option[Int]]] <- regionIdList match {
        case Some(regionIds) => Future.sequence(regionIds).map(Some(_))
        case None            => Future.successful(None)
      }
      teamIds: Option[Seq[Option[Int]]] <- teamIdList match {
        case Some(teamIds) => Future.sequence(teamIds).map(Some(_))
        case None          => Future.successful(None)
      }
    } yield {
      // Return a BadRequest if anything is wrong, or the ValidateParams if everything looks good.
      if (parsedLabelType.isDefined && parsedLabelType.get.isEmpty) {
        (
          ValidateParams(adminVersion),
          BadRequest(s"Invalid label type provided: ${labelType.get}. Valid label types are: ${LabelType.primaryLabelTypeNames.mkString(", ")}.")
        )
      } else if (userIds.isDefined && userIds.get.length != userIds.get.flatten.length) {
        (
          ValidateParams(adminVersion),
          BadRequest(s"One or more of the users provided were not found; please double check your list of users! You can use either their usernames or user IDs. You provided: ${users.get}")
        )
      } else if (regionIds.isDefined && regionIds.get.length != regionIds.get.flatten.length) {
        (
          ValidateParams(adminVersion),
          BadRequest(s"One or more of the regions provided were not found; please double check your list of regions! You can use either their names or IDs. You provided: ${regions.get}")
        )
      } else if (teamIds.isDefined && teamIds.get.length != teamIds.get.flatten.length) {
        (
          ValidateParams(adminVersion),
          BadRequest(s"One or more of the teams provided were not found; please double check your list of teams! You can use either their names or IDs. You provided: ${teams.get}")
        )
      } else {
        (
          ValidateParams(
            adminVersion,
            parsedLabelType.flatten,
            userIds.map(_.flatten),
            regionIds.map(_.flatten),
            unvalidatedOnly.getOrElse(false),
            triage = adminVersion && triage.getOrElse(true),
            teamIds = teamIds.map(_.flatten)
          ),
          Ok("")
        )
      }
    }
  }

  /**
   * Serves the mission a Validate page starts on (#5650): the one the user left unfinished, or a fresh one.
   *
   * The page asks here rather than carrying the mission in its HTML, so a cached copy of the page can never show
   * labels the user has already judged; the answer has the same shape as the mission-complete response of [[post]],
   * so the client builds a mission one way. The body carries the page's filters, cut down by
   * [[paramsAllowedFor]] like every other body that claims them.
   */
  def getMission = cc.securityService.SecuredAction(parse.json) { implicit request =>
    request.body
      .validate[MissionRequest]
      .fold(
        errors => Future.successful(BadRequest(Json.obj("status" -> "Error", "message" -> JsError.toJson(errors)))),
        missionRequest => {
          val user: SidewalkUserWithRole = request.identity
          val safeParams: ValidateParams = paramsAllowedFor(missionRequest.validateParams, user)
          val completedValidationsF      = validationService.countValidations(user.userId)
          for {
            returnValue          <- labelService.getDataForValidationPages(user, labelCount = 10, safeParams)
            completedValidations <- completedValidationsF
            maxSpeeds <- osmWayService.getMaxSpeedsForStreets(returnValue.labels.map(_.streetEdgeId).distinct)
          } yield {
            val mission: JsObject = missionJson(returnValue, safeParams.adminVersion, maxSpeeds)
            Ok(mission + ("completed_validations" -> JsNumber(completedValidations)))
          }
        }
      )
  }

  /**
   * The JSON a mission is handed over as, shared by the first-mission and mission-complete responses.
   * @param maxSpeeds Speed limits by street, for the labels' street signs.
   */
  private def missionJson(
      returnValue: ValidationTaskPostReturnValue,
      adminVersion: Boolean,
      maxSpeeds: Map[Int, String]
  ): JsObject = {
    Json.obj(
      "has_mission_available" -> returnValue.hasMissionAvailable,
      "mission"               -> returnValue.mission.map(m => Json.toJson(m)),
      "labels"                -> labelsJson(returnValue.labels, returnValue.adminData, adminVersion, maxSpeeds),
      "progress"              -> returnValue.progress.map { p =>
        Json.obj("agree_count" -> p.agreeCount, "disagree_count" -> p.disagreeCount, "unsure_count" -> p.unsureCount)
      }
    )
  }

  /**
   * Serializes a batch of labels for Validate, with Expert Validate's per-label extras when the page is the admin one.
   * @param adminData One entry per label, in any order; empty unless `adminVersion`.
   */
  private def labelsJson(
      labels: Seq[LabelValidationMetadata],
      adminData: Seq[AdminValidationData],
      adminVersion: Boolean,
      maxSpeeds: Map[Int, String]
  ): JsValue = {
    val labelMetadataJsonSeq: Seq[JsObject] = if (adminVersion) {
      labels.sortBy(_.labelId).zip(adminData.sortBy(_.labelId)).map { case (l, admin) =>
        LabelFormats.validationLabelMetadataToJson(
          l,
          panoDataService.backupImageUrl(l.panoId),
          Some(admin),
          maxSpeed = maxSpeeds.get(l.streetEdgeId)
        )
      }
    } else {
      labels.map { l =>
        LabelFormats.validationLabelMetadataToJson(
          l,
          panoDataService.backupImageUrl(l.panoId),
          maxSpeed = maxSpeeds.get(l.streetEdgeId)
        )
      }
    }
    Json.toJson(labelMetadataJsonSeq)
  }

  /**
   * Helper function that updates database with all data submitted through the validation page.
   */
  private def processValidationTaskSubmissions(
      data: ValidationTaskSubmission,
      ipAddress: IpAddress,
      user: SidewalkUserWithRole
  ): Future[Result] = {
    val currTime: OffsetDateTime = data.timestamp

    // The type each vote was cast on: what the tool showed, or the mission's type for a client that doesn't say.
    def labelTypeSeen(newVal: LabelValidationSubmission): LabelType =
      newVal.labelType.orElse(data.missionProgress.map(_.labelType)).get
    if (data.validations.exists(_.labelType.isEmpty) && data.missionProgress.isEmpty) {
      return Future.successful(
        BadRequest(Json.obj("status" -> "Error", "message" -> "validations need a label_type or a mission_progress"))
      )
    }
    // A reason the type doesn't offer for the vote is dropped, keeping the vote and the text (#5475): a page open
    // across a deploy that changed the catalog would otherwise lose its whole batch, and with it the mission.
    def reasonFor(newVal: LabelValidationSubmission, id: String): Option[ValidationReason] =
      parseReason(Some(id), labelTypeSeen(newVal), Some(newVal.validationResult)) match {
        case Right(reason) => reason
        case Left(_)       =>
          logger.warn(s"Dropping validation reason '$id' on label ${newVal.labelId}: not offered for this vote")
          None
      }

    // First do all the important stuff that needs to be done synchronously.
    val response: Future[Result] = for {
      // A vote on a training example is filed beside its serve, never on the label (#1445). Pinned labels are out of
      // every queue this endpoint serves, so any vote here on one is the answer. An undo is dropped: the first counts.
      goldServed <- goldExampleService.servedTo(user.userId, data.validations.map(_.labelId).toSet)
      (goldAnswers, realValidations) = data.validations.partition(v => goldServed.contains(v.labelId))
      _ <- goldExampleService.recordAnswers(
        user.userId,
        goldAnswers
          .filterNot(_.undone)
          .map(v =>
            GoldExampleAnswer(
              v.labelId,
              v.validationResult,
              v.comment.flatMap(_.reason).flatMap(reasonFor(v, _))
            )
          )
      )
      // Insert validations and comments (if there are any).
      _ <- validationService.submitValidations(realValidations.map { newVal =>
        ValidationSubmission(
          LabelValidation(0, newVal.labelId, labelTypeSeen(newVal), newVal.validationResult, user.userId,
            newVal.missionId, newVal.canvasX, newVal.canvasY, newVal.heading, newVal.pitch, newVal.zoom,
            newVal.canvasWidth, newVal.canvasHeight, newVal.startTimestamp, newVal.endTimestamp, newVal.source,
            newVal.viewerType),
          newVal.newLabelType,
          newVal.severity,
          newVal.tags,
          newVal.comment.map(c =>
            ValidationTaskComment(
              0,
              c.missionId,
              c.labelId,
              labelTypeSeen(newVal),
              user.userId,
              ipAddress,
              c.panoId,
              c.heading,
              c.pitch,
              c.zoom,
              c.lat,
              c.lng,
              currTime,
              c.comment,
              c.reason.flatMap(reasonFor(newVal, _))
            )
          ),
          newVal.undone,
          newVal.redone,
          canEdit = isAdmin(user)
        )
      })
      // Not waited on: the AI's old assessment was about the old type, and the nightly sweep can take days.
      _ = realValidations
        .filter(v =>
          v.newLabelType.isDefined && v.validationResult == ValidationOption.Agree && !v.undone && isAdmin(user)
        )
        .foreach(v => aiService.reassessAfterTypeChange(v.labelId))

      // Get data to return in POST response. Not much unless the mission is over and we need the next batch of labels.
      returnValue <- labelService.getDataForValidatePostRequest(user, data.missionProgress, data.validateParams)
      maxSpeeds   <- osmWayService.getMaxSpeedsForStreets(returnValue.labels.map(_.streetEdgeId).distinct)
    } yield {
      Ok(missionJson(returnValue, data.validateParams.adminVersion, maxSpeeds))
    }

    // Now we do all the stuff that can be done async, we can return the response before these are done.
    // Insert interactions async.
    validationService
      .insertMultipleInteractions(data.interactions.map { action =>
        ValidationTaskInteraction(0, action.missionId, action.action, action.panoId, action.lat, action.lng,
          action.heading, action.pitch, action.zoom, action.note, action.timestamp, data.source)
      })
      .failed
      .foreach(e => logger.error("Error saving validation interactions.", e))

    // Insert Environment async.
    val env: EnvironmentSubmission = data.environment
    validationService
      .insertEnvironment(
        ValidationTaskEnvironment(0, env.missionId, env.browser, env.browserVersion, env.browserWidth,
          env.browserHeight, env.availWidth, env.availHeight, env.screenWidth, env.screenHeight, env.operatingSystem,
          ipAddress, env.language, env.cssZoom, Some(currTime))
      )
      .failed
      .foreach(e => logger.error("Error saving validation environment data.", e))

    // Adding the new panorama information to the pano_history table async.
    panoDataService.insertPanoHistories(data.panoHistories)

    // Send contributions to SciStarter async so that it can be recorded in their user dashboard there.
    val eligibleUser: Boolean = Role.SCISTARTER_ROLES.contains(user.role)
    if (data.validations.nonEmpty && config.get[String]("environment-type") == "prod" && eligibleUser) {
      // Cap time for each validation at 1 minute.
      val timeSpent: Double = data.validations.map { l =>
        Math.min(ChronoUnit.MILLIS.between(l.startTimestamp, l.endTimestamp), 60000)
      }.sum / 1000d
      val _ = configService.sendSciStarterContributions(user.email, data.validations.length, timeSpent)
    }

    response
  }

  /**
   * Cuts a client-supplied ValidateParams down to what this user is allowed to ask for.
   *
   * adminVersion decides whether a response carries other people's data — the labeler's username and everyone who
   * has validated the label — and it arrives in the request body, so on its own it is a claim, not a fact. Only
   * /expertValidate sets it, and ADMIN_ROLES is the set `WithAdmin` gates that page on; keep the two together if
   * that gate ever widens. The same goes for the triage queue; the region and unvalidated-only filters are open to
   * everyone on plain /validate.
   */
  private def paramsAllowedFor(params: ValidateParams, user: SidewalkUserWithRole): ValidateParams = {
    if (Role.ADMIN_ROLES.contains(user.role)) params
    else
      ValidateParams(
        adminVersion = false,
        regionIds = params.regionIds,
        unvalidatedOnly = params.unvalidatedOnly
      )
  }

  /** @return Every mission id a Validate save names. They come from the browser, so each must be the caller's. */
  private def missionIdsIn(data: ValidationTaskSubmission): Set[Int] = {
    val fromVotes: Seq[Int] = data.validations.flatMap(v => v.missionId +: v.comment.map(_.missionId).toSeq)
    val fromLogs: Seq[Int]  = data.interactions.flatMap(_.missionId) ++ data.environment.missionId
    (data.missionProgress.map(_.missionId) ++ fromVotes ++ fromLogs).toSet
  }

  /** Largest `POST /validationTask` body the server reads: 1 MB. A normal one is under 100 KB. */
  private val ValidationTaskMaxBytes: Long = 1L << 20

  /**
   * Parse submitted validation data and submit to tables.
   */
  def post = cc.securityService.SecuredAction(
    signedInFirst(parse.json(maxLength = ValidationTaskMaxBytes))
  ) { implicit request =>
    val submission = request.body.validate[ValidationTaskSubmission]
    submission.fold(
      errors => { Future.successful(BadRequest(Json.obj("status" -> "Error", "message" -> JsError.toJson(errors)))) },
      submission => {
        val safeParams         = paramsAllowedFor(submission.validateParams, request.identity)
        val userId: String     = request.identity.userId
        val missions: Set[Int] = missionIdsIn(submission)
        missionService.allBelongToUser(missions, userId).flatMap {
          case true =>
            processValidationTaskSubmissions(
              submission.copy(validateParams = safeParams),
              request.ipAddress,
              request.identity
            )
          case false =>
            // Not an error: a page left open across a sign-in or sign-out sends this, and reloads on the refusal.
            logger
              .info(s"User $userId sent a Validate save naming mission ${missions.mkString(" or ")}, not their own.")
            Future.successful(NotOwnIds)
        }
      }
    )
  }

  /**
   * Hands Validate replacement labels for a mission that ran out of them mid-mission (#4810).
   *
   * Validate receives exactly as many labels as its mission still needs, so a label whose imagery turns out not to
   * render leaves the mission unfinishable. This is the only way to top the queue back up: the mission-complete
   * response is the only other place labels are handed out, and it fires a mission too late to help.
   *
   * The request names every label the client already holds so a replacement can't duplicate one — the client's
   * validations may not have reached the database yet, so the query's own "already validated by this user" filter
   * isn't enough on its own. An empty `labels` array means there is nothing left for this user to validate.
   */
  def getMoreLabels = cc.securityService.SecuredAction(parse.json) { implicit request =>
    request.body
      .validate[MoreLabelsRequest]
      .fold(
        errors => Future.successful(BadRequest(Json.obj("status" -> "Error", "message" -> JsError.toJson(errors)))),
        moreLabels => {
          val safeParams: ValidateParams = paramsAllowedFor(moreLabels.validateParams, request.identity)
          for {
            (labels, adminData) <- labelService.getMoreLabelsToValidate(request.identity, moreLabels.labelType,
              moreLabels.labelsNeeded, moreLabels.excludedLabelIds.toSet, safeParams)
            maxSpeeds <- osmWayService.getMaxSpeedsForStreets(labels.map(_.streetEdgeId).distinct)
          } yield {
            Ok(Json.obj("labels" -> labelsJson(labels, adminData, safeParams.adminVersion, maxSpeeds)))
          }
        }
      )
  }

  /**
   * Parse submitted validation data for a single label from the /labelmap endpoint.
   *
   * Also handles clearing a vote (#4653): a submission with `undone = true` carries the vote being cleared as its
   * `validationResult` and deletes that validation (and the user's comment on the label) instead of inserting one —
   * the same path Validate's undo button uses. Changing a vote keeps the user's typed comment (#5475).
   */
  def postLabelMapValidation = cc.securityService.SecuredAction(parse.json) { implicit request =>
    val userId: String = request.identity.userId
    val submission     = request.body.validate[LabelMapValidationSubmission]
    submission.fold(
      errors => { Future.successful(BadRequest(Json.obj("status" -> "Error", "message" -> JsError.toJson(errors)))) },
      newVal => {
        labelService.findLabel(newVal.labelId).flatMap {
          case None => Future.successful(NotFound(Json.obj("status" -> "Error", "message" -> "No such label")))
          // The popup judged a type the label no longer has (#3671); it reloads and the user votes again.
          case Some(label) if label.labelType != newVal.labelType =>
            Future.successful(Conflict(Json.obj("status" -> "Conflict", "label_type" -> label.labelType.name)))
          case Some(label) =>
            for {
              mission <- missionService.resumeOrCreateNewValidateMission(
                userId,
                MissionType.LabelmapValidation,
                label.labelType
              )
              newValIds <- validationService.submitValidations(
                Seq(
                  ValidationSubmission(
                    LabelValidation(0, newVal.labelId, newVal.labelType, newVal.validationResult, userId,
                      mission.get.missionId, newVal.canvasX, newVal.canvasY, newVal.heading, newVal.pitch, newVal.zoom,
                      newVal.canvasWidth, newVal.canvasHeight, newVal.startTimestamp, newVal.endTimestamp,
                      newVal.source, newVal.viewerType),
                    newVal.newLabelType,
                    newVal.severity,
                    newVal.tags,
                    comment = None,
                    newVal.undone,
                    newVal.redone,
                    canEdit = isAdmin(request.identity),
                    keepTypedComment = true
                  )
                )
              )
            } yield {
              if (
                newVal.newLabelType.isDefined && newVal.validationResult == ValidationOption.Agree && !newVal.undone &&
                isAdmin(request.identity)
              ) {
                val _ = aiService.reassessAfterTypeChange(newVal.labelId)
              }
              Ok(Json.obj("status" -> "Success"))
            }
        }
      }
    )
  }

  /**
   * Handles a comment POST request from LabelMap, replacing whatever the user had said about the label before.
   */
  def postLabelMapComment = cc.securityService.SecuredAction(parse.json) { implicit request =>
    val submission = request.body.validate[LabelMapValidationCommentSubmission]
    submission.fold(
      errors => { Future.successful(BadRequest(Json.obj("status" -> "Error", "message" -> JsError.toJson(errors)))) },
      submission => {
        val userId: String = request.identity.userId
        labelService.findLabel(submission.labelId).flatMap {
          case None => Future.successful(NotFound(Json.obj("status" -> "Error", "message" -> "No such label")))
          // A comment is filed under the label's type (#5510), so one written on a stale card would never show.
          case Some(label) if label.labelType.name != submission.labelType =>
            Future.successful(Conflict(Json.obj("status" -> "Conflict", "label_type" -> label.labelType.name)))
          case Some(label) =>
            // Checked against the vote as it stands server-side rather than one the client claims, so a reason for
            // a vote that was replaced while the pick was in flight is refused instead of stored under the wrong vote.
            val vote: Future[Option[ValidationOption]] =
              if (submission.reason.isDefined)
                validationService.currentVote(submission.labelId, userId, label.labelType)
              else Future.successful(None)
            vote
              .flatMap { currentVote =>
                parseReason(submission.reason, label.labelType, currentVote) match {
                  case Left(badRequest) => Future.successful(badRequest)
                  case Right(reason)    =>
                    for {
                      mission <- missionService.resumeOrCreateNewValidateMission(
                        userId,
                        MissionType.LabelmapValidation,
                        label.labelType
                      )
                      commentId: Int <- validationService.replaceComment(
                        ValidationTaskComment(0, mission.get.missionId, submission.labelId, label.labelType, userId,
                          request.ipAddress, submission.panoId, submission.heading, submission.pitch, submission.zoom,
                          submission.lat, submission.lng, OffsetDateTime.now, submission.comment, reason)
                      )
                    } yield {
                      Ok(Json.obj("comment_id" -> commentId, "username" -> request.identity.username))
                    }
                }
              }
              .recover { case ReasonNotOffered(reason) =>
                // The vote moved under the pick (the early read above passed, the locked read inside the transaction
                // did not): the card shows "couldn't save", and a reason for the new vote can be picked afresh.
                BadRequest(Json.obj("status" -> "Error", "message" -> s"validation reason '$reason' not offered here"))
              }
        }
      }
    )
  }

  /**
   * Resolves a submitted canned-reason id against what the label's type offers for the user's vote (#5475).
   *
   * @param vote The vote the reason explains; a reason with no vote behind it, or one the vote doesn't take, is
   *             refused the same as an unknown id.
   * @return `Right(None)` for free text, `Right(Some(reason))` for an offered reason, and a 400 in `Left` otherwise,
   *         so a stale client can't file a reason no menu showed for this label and vote.
   */
  private def parseReason(
      reasonId: Option[String],
      labelType: LabelType,
      vote: Option[ValidationOption]
  ): Either[Result, Option[ValidationReason]] = reasonId match {
    case None     => Right(None)
    case Some(id) =>
      val offered = vote.map(ValidationReason.offered(labelType, _)).getOrElse(Seq.empty)
      ValidationReason.withNameOption(id).filter(offered.contains) match {
        case Some(reason) => Right(Some(reason))
        case None         =>
          Left(BadRequest(Json.obj("status" -> "Error", "message" -> s"validation reason '$id' not offered here")))
      }
  }

  /**
   * Deletes the signed-in user's own comment on a label, from the label card's Delete control (#5015).
   *
   * Keyed by label rather than by comment id: the card's comment payload carries no id, and a comment is unique per
   * (label, user, type) anyway, so the label, the type the card showed, and the session fully determine the row.
   * That also makes the delete inherently scoped to the caller's own comment — there is no id to forge.
   *
   * @param labelId   The label whose comment should be removed.
   * @param labelType The type the card showed, so a card behind a type change deletes the comment on screen.
   * @return `Ok` with the number deleted (0 if they had not commented), so a double-click is not an error.
   */
  def deleteLabelMapComment(labelId: Int, labelType: String) = cc.securityService.SecuredAction { implicit request =>
    LabelType.withNameOption(labelType) match {
      case None     => Future.successful(BadRequest(Json.obj("status" -> "Error", "message" -> "Unknown label type")))
      case Some(lt) =>
        validationService.deleteComment(labelId, request.identity.userId, lt).map { deleted =>
          Ok(Json.obj("deleted" -> deleted))
        }
    }
  }

}
