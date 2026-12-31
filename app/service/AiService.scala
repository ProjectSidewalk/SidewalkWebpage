package service

import com.google.inject.ImplementedBy
import models.label.*
import models.pano.PanoSource
import models.user.SidewalkUserTable
import models.utils.CommonUtils.{UiSource, ViewerType}
import models.utils.MyPostgresProfile.api.given
import models.utils.*
import models.validation.{LabelValidation, ValidationOption}
import play.api.db.slick.{DatabaseConfigProvider, HasDatabaseConfigProvider}
import play.api.libs.json.{JsObject, JsValue, Json}
import play.api.libs.ws.WSClient
import play.api.libs.ws.WSBodyWritables.*
import play.api.{Configuration, Logger}
import slick.dbio.DBIO

import java.time.format.DateTimeFormatter
import java.time.{LocalDate, OffsetDateTime, ZoneOffset}
import javax.inject.*
import scala.concurrent.{ExecutionContext, Future}
import scala.util.Try
import scala.util.control.NonFatal

/** The AI server rejected our password, so no request in this run can succeed. */
class AiApiAuthException(message: String) extends Exception(message)

/** What became of one label sent to the AI server. */
enum AiOutcome {

  /** The AI assessed the label. */
  case Answered(assessment: LabelAiAssessment)

  /** The AI can never assess the label, which is recorded so it isn't sent again. */
  case Excluded(reason: String)

  /** The AI server answered, but not with an assessment, or the outcome couldn't be saved. */
  case Failed(reason: String)

  /** Nothing from the AI server itself: no connection, a timeout, or its proxy saying it can't reach it. */
  case Unreachable(reason: String)

  /** The assessment, if there is one. */
  def assessmentOpt: Option[LabelAiAssessment] = this match {
    case Answered(assessment) => Some(assessment)
    case _                    => None
  }
}

/**
 * What a nightly AI run did.
 *
 * @param answered          Labels assessed and saved.
 * @param excluded          Labels newly shut out for good.
 * @param failed            Labels the AI server answered without an assessment.
 * @param unreachable       Labels that got no answer from the AI server.
 * @param freshFailed       How many of `failed` had not failed on an earlier night.
 * @param unreachableInARow How many of the latest labels in a row got no answer.
 * @param firstError        Why the first failed or unreachable label went wrong.
 */
case class AiNightlyRun(
    answered: Int = 0,
    excluded: Int = 0,
    failed: Int = 0,
    unreachable: Int = 0,
    freshFailed: Int = 0,
    unreachableInARow: Int = 0,
    firstError: Option[String] = None
) {
  def attempted: Int = answered + excluded + failed + unreachable

  /** Whether to give up for tonight: with the server hung, every further label could take a full request timeout. */
  def shouldStop: Boolean = unreachableInARow >= AiService.MaxUnreachableInARow

  /**
   * Adds one label's outcome.
   * @param fresh Whether the label had not failed on an earlier night.
   */
  def add(outcome: AiOutcome, fresh: Boolean): AiNightlyRun = outcome match {
    case AiOutcome.Answered(_)    => copy(answered = answered + 1, unreachableInARow = 0)
    case AiOutcome.Excluded(_)    => copy(excluded = excluded + 1, unreachableInARow = 0)
    case AiOutcome.Failed(reason) =>
      copy(
        failed = failed + 1,
        freshFailed = freshFailed + (if (fresh) 1 else 0),
        unreachableInARow = 0,
        firstError = firstError.orElse(Some(reason))
      )
    case AiOutcome.Unreachable(reason) =>
      copy(
        unreachable = unreachable + 1,
        unreachableInARow = unreachableInARow + 1,
        firstError = firstError.orElse(Some(reason))
      )
  }

  /**
   * Why the run counts as failed, or None if it doesn't. It does when nothing was assessed and that can't be put down
   * to labels already known to fail getting an error answer again, or to a few without imagery.
   */
  def failure: Option[String] = {
    val manyExcluded = excluded >= AiService.ManyExcluded
    Option.when(answered == 0 && (unreachable > 0 || freshFailed > 0 || manyExcluded)) {
      s"0 of $attempted labels assessed ($failed failed, $unreachable got no answer, $excluded excluded)." +
        (if (manyExcluded) s" $excluded labels were shut out for good and won't be sent again." else "") +
        firstError.fold("")(error => s" First error: $error")
    }
  }

  /** The counts as they are stored against a `background_job_run` row. */
  def runDetails: JsObject = Json.obj(
    "labels_attempted"     -> attempted,
    "validations_returned" -> answered,
    "labels_excluded"      -> excluded,
    "labels_failed"        -> failed,
    "labels_unreachable"   -> unreachable
  )
}

/** A nightly run in which the AI assessed nothing, though it should have. */
class AiNightlyRunException(message: String) extends Exception(message)

object AiService {

  /** How many labels in a row may get no answer before a nightly run gives up. */
  val MaxUnreachableInARow: Int = 20

  /** From how many labels shut out in a run that assessed none it looks like an outage, not panoramas that are gone. */
  val ManyExcluded: Int = 20

  /**
   * Splits a night's places between labels the AI hasn't failed on and ones it has. The latter are kept to a tenth
   * while the former need the places, so neither can hold up the other.
   * @param fresh   Labels the AI hasn't failed on, the first to send first.
   * @param retries Labels it has, the first to send first.
   * @param n       The number of places, at least 2, or a waiting retry would always take the only one.
   * @return The labels to send from each.
   */
  def nightlyBatch[T](fresh: Seq[T], retries: Seq[T], n: Int): (Seq[T], Seq[T]) = {
    val keptForRetries = math.min(math.max(1, n / 10), retries.size)
    val freshToSend    = fresh.take(n - keptForRetries)
    (freshToSend, retries.take(n - freshToSend.size))
  }

  /**
   * Tells the AI server's own "no imagery" 502 from the one its Apache sends while the server is down. Whether the
   * label can be tried again is up to [[fetchFailureIsPermanent]]. The message must match the one in sidewalk-ai-api's
   * main.py.
   * @param body The 502 response's body.
   * @return True when the AI server itself said it couldn't fetch the panorama.
   */
  def panoFetchFailed(body: String): Boolean =
    Try((Json.parse(body) \ "error").asOpt[String]).toOption.flatten.contains("Failed to fetch panorama")

  /** What a proxy answers when the server behind it is down, refuses or is too slow. */
  private val ProxyErrorStatuses: Set[Int] = Set(502, 503, 504)

  /**
   * Sorts an answer without an assessment by whether the AI server sent it or the Apache in front, which answers for it
   * while it is down. The AI server sends its own 502s and 503s as JSON, and a crash in its code as a 500 page.
   * @param status The response's status.
   * @param body   The response's body.
   * @param reason What to record.
   */
  def failedAnswer(status: Int, body: String, reason: String): AiOutcome =
    if (Try(Json.parse(body)).toOption.exists(_.asOpt[JsObject].isDefined)) {
      AiOutcome.Failed(s"$reason: ${body.trim.take(500)}")
    } else if (ProxyErrorStatuses.contains(status)) AiOutcome.Unreachable(reason)
    else AiOutcome.Failed(reason)

  /**
   * Whether a label whose panorama the AI server couldn't fetch is shut out of AI validation for good.
   *
   * For a source the API downloads itself, it tried both the scraped store and the provider, so the imagery is likely
   * expired. For any other source it only looked in the store, which misses every pano not scraped yet and all of them
   * during an outage, so only the provider saying the image is gone is final.
   *
   * There is no limit on how often a label that isn't shut out is tried again. Nothing stored counts the tries, and an
   * age limit would shut an old label out on its first failed try, so one night with the store down could lose every old
   * label tried. Labels on an image Mapillary deleted before it was scraped are retried too, since its answer for such
   * an image is ambiguous ([[PanoDataService.readMapillaryExistence]]). Per try, the cost is one AI API call,
   * which on a store miss also asks Google for the pano (about two requests), and one provider call.
   *
   * However many labels are stuck, they can't hold up the others: once tried, a label only gets the places kept for
   * retries and any left over ([[nightlyBatch]]). validateLabelsWithAiDaily logs how many got no result.
   *
   * {{{
   * fetchFailureIsPermanent(PanoSource.Gsv, None)               // true
   * fetchFailureIsPermanent(PanoSource.Mapillary, Some(true))   // false: not scraped yet, or the store is down
   * fetchFailureIsPermanent(PanoSource.Mapillary, Some(false))  // true
   * }}}
   * @param source The pano's imagery source.
   * @param imageExists What PanoDataService.panoExists answered; None when it couldn't tell.
   * @return True when the label should be shut out for good, false when it may be tried again.
   */
  def fetchFailureIsPermanent(source: PanoSource, imageExists: Option[Boolean]): Boolean =
    PanoSource.aiApiDownloadableSources.contains(source) || imageExists.contains(false)

  /** Largest rig pitch or roll the AI API accepts (MAX_POSE_DEG in sidewalk-ai-api's main.py; keep the two in step). */
  val MaxPoseDeg: Double = 30.0

  /**
   * The pose fields of an AI API request, which say how the API must correct the label's pixel for rig tilt.
   *
   * GSV: human labels are placed in the gravity-levelled viewer frame, so they are sent as `coord_frame` "level" with
   * the rig pitch and roll (degrees, as stored), and the API centres its crop on what the labeler clicked rather than
   * on the stored pixel, which carries the rig-tilt error of #4784 (#5788). A pose that is infinite or beyond
   * +/-[[MaxPoseDeg]] would be rejected with a 400 and leave the label unassessed on every nightly run; such poses are
   * bad data, so they are dropped and the label is assessed uncorrected.
   *
   * Mapillary: MapillaryViewer.getPov reads MapillaryJS's original-image coordinates, so pano_x/pano_y are already
   * image pixels. They go as "rig" with no pose, so the API applies no correction (#5852). Sending the stored pose would
   * be wrong twice over: the click needs no correction, and Mapillary's stored pitch is positive nose-up, the opposite
   * of GSV's.
   *
   * AI-labeler submissions are image-frame too, but never reach the AI API (getLabelsToValidateWithAi excludes the AI
   * role); choosing their frame belongs with #5790.
   *
   * {{{
   * poseFields(PanoSource.Gsv, Some(2.0), Some(-1.0))        // coord_frame=level, camera_pitch=2.0, camera_roll=-1.0
   * poseFields(PanoSource.Mapillary, Some(12.0), Some(3.0))  // coord_frame=rig only
   * }}}
   * @param source The pano's imagery source.
   * @param cameraPitch The pano's stored rig pitch in degrees, if any.
   * @param cameraRoll The pano's stored rig roll in degrees, if any.
   * @return The form fields to add to the request.
   */
  def poseFields(source: PanoSource, cameraPitch: Option[Double], cameraRoll: Option[Double]): Map[String, String] =
    source match {
      case PanoSource.Mapillary => Map("coord_frame" -> "rig")
      case _                    =>
        def validPose(deg: Double): Boolean = !deg.isNaN && !deg.isInfinite && math.abs(deg) <= MaxPoseDeg
        Map("coord_frame" -> "level") ++
          cameraPitch.filter(validPose).map(p => "camera_pitch" -> p.toString) ++
          cameraRoll.filter(validPose).map(r => "camera_roll" -> r.toString)
    }
}

@ImplementedBy(classOf[AiServiceImpl])
trait AiService {

  /**
   * Validates labels using AI by fetching label metadata, calling the AI API, and saving results.
   * @param labelIds A sequence of label_ids to validate
   * @return A Future containing a sequence of LabelAiAssessment objects with validation results and tags
   */
  def validateLabelsWithAi(labelIds: Seq[Int]): Future[Seq[Option[LabelAiAssessment]]]

  /**
   * Validates n highest priority labels using AI by fetching label metadata, calling the AI API, and saving results.
   * A label that fails goes behind the ones not tried yet, so it can't hold them up.
   * @param n The number of labels to validate
   * @return A Future containing the run's counts, failed with an AiNightlyRunException when the run counts as
   *         failed ([[AiNightlyRun.failure]]).
   */
  def validateLabelsWithAiDaily(n: Int): Future[AiNightlyRun]

  /**
   * Has the AI look at a label again right after its type changed (#3671), since its old assessment was about the
   * old type. Does nothing for a label the nightly sweep would also skip. Never fails; problems are only logged.
   */
  def reassessAfterTypeChange(labelId: Int): Future[Unit]
}

@Singleton
class AiServiceImpl @Inject() (
    protected val dbConfigProvider: DatabaseConfigProvider,
    config: Configuration,
    ws: WSClient,
    configService: ConfigService,
    labelTable: models.label.LabelTable,
    validationService: ValidationService,
    labelAiAssessmentTable: models.label.LabelAiAssessmentTable,
    labelAiFailureTable: models.label.LabelAiFailureTable,
    missionTable: models.mission.MissionTable,
    panoDataService: PanoDataService
)(using val ec: ExecutionContext)
    extends AiService
    with HasDatabaseConfigProvider[MyPostgresProfile] {
  private val logger                         = Logger(this.getClass)
  private val cityId: String                 = config.get[String]("city-id")
  private val AI_ENABLED: Boolean            = config.get[Boolean]("ai-enabled")
  private val AI_TAG_SUGGESTIONS_ON: Boolean = config.get[Boolean](s"city-params.ai-tag-suggestions-enabled.$cityId")
  // Read here, and not on first use, so that a mistake in the settings stops the server from starting.
  private val votePolicy: AiVotePolicy = AiVotePolicy.fromConfig(config.underlying, cityId)

  /** The label types this server sends to the AI, for validation or for tag suggestions; none where the AI is off. */
  private val typesToSend: Set[LabelType] =
    if (AI_ENABLED) votePolicy.typesToSend(AI_TAG_SUGGESTIONS_ON) else Set.empty

  // The password the AI server checks on every request (#4003). Warn at startup if it's missing rather than at 3am.
  private val AI_API_KEY: String = config.getOptional[String]("sidewalk-ai-api-key").map(_.trim).getOrElse("")
  if (typesToSend.nonEmpty && AI_API_KEY.isEmpty)
    logger.error("SIDEWALK_AI_API_KEY is not set: every request to the AI server will be rejected with 401.")

  def validateLabelsWithAi(labelIds: Seq[Int]): Future[Seq[Option[LabelAiAssessment]]] = {
    if (typesToSend.nonEmpty) {
      Future.sequence {
        labelIds.map { labelId =>
          // Fetch label metadata from the database.
          db.run(labelTable.getLabelDataForAi(labelId))
            .flatMap {
              case Some(labelData) if !typesToSend.contains(labelData.labelType) => Future.successful(None)
              // Call the AI API to process the panorama data and validate labels.
              case Some(labelData) => callAiApiAndSubmitData(labelData).map(_.assessmentOpt)
              case None            =>
                // Unexpected but recoverable: the label's pano_data row lacks dimensions — a label commits atomically
                // with its pano row (#4587), but the dimension columns are nullable and not every payload carries
                // them. The nightly validateLabelsWithAiDaily sweep will pick the label up once its pano data exists.
                logger.warn(s"Skipping AI validation for label $labelId: no label/pano data eligible for AI found.")
                Future.successful(None)
            }
        }
      }
    } else {
      logger.info("AI validations and tag suggestions are disabled for this city.")
      Future.successful(Seq.empty[Option[LabelAiAssessment]])
    }
  }

  def validateLabelsWithAiDaily(n: Int): Future[AiNightlyRun] = {
    if (typesToSend.nonEmpty) {
      for {
        fresh   <- db.run(labelTable.getLabelsToValidateWithAi(n, typesToSend, failedBefore = Some(false)))
        retries <- db.run(labelTable.getLabelsToValidateWithAi(n, typesToSend, failedBefore = Some(true)))
        (freshToSend, retriesToSend) = AiService.nightlyBatch(fresh, retries, n)
        run <- validateInTurn(freshToSend.map((_, true)) ++ retriesToSend.map((_, false)))
        _   <- run.failure.fold(Future.unit)(message => Future.failed(AiNightlyRunException(message)))
      } yield run
    } else {
      logger.info("AI validations and tag suggestions are disabled for this city.")
      Future.successful(AiNightlyRun())
    }
  }

  /**
   * Sends labels to the AI server one at a time, recording each failure, until none are left or the server is down.
   * @param labelsToSend The labels, each with whether it had not failed on an earlier night.
   * @return A Future containing the run's counts.
   */
  private def validateInTurn(labelsToSend: Seq[(LabelDataForAi, Boolean)]): Future[AiNightlyRun] = {
    val nothingSent = (AiNightlyRun(), Vector.empty[(LabelDataForAi, AiOutcome)])
    labelsToSend
      .foldLeft(Future.successful(nothingSent)) { case (soFar, (labelData, fresh)) =>
        soFar.flatMap { case (run, sent) =>
          if (run.shouldStop) Future.successful((run, sent))
          else {
            for {
              outcome <- callAiApiAndSubmitData(labelData)
              _       <- outcome match {
                case AiOutcome.Failed(reason)      => markRetryable(labelData.labelId, reason)
                case AiOutcome.Unreachable(reason) => markRetryable(labelData.labelId, reason)
                case _                             => Future.unit
              }
            } yield (run.add(outcome, fresh), sent :+ (labelData, outcome))
          }
        }
      }
      .map { case (run, sent) =>
        logUnassessedStoreOnly(sent)
        run
      }
  }

  /** Puts a label behind the ones not tried yet. If that can't be saved, the label only keeps its place. */
  private def markRetryable(labelId: Int, reason: String): Future[Unit] =
    db.run(labelAiFailureTable.saveRetryable(labelId, reason)).map(_ => ()).recover { case NonFatal(e) =>
      logger.warn(s"Failed to record that the AI failed on label $labelId: ${e.getMessage}")
    }

  /**
   * Logs how many of a nightly run's labels on imagery the AI API can't download got no result. Most are tried again
   * on later nights (see [[AiService.fetchFailureIsPermanent]]), so a count that stays high means panos are missing
   * from the scraped store.
   * @param sent The labels the run sent, each with what became of it.
   */
  private def logUnassessedStoreOnly(sent: Seq[(LabelDataForAi, AiOutcome)]): Unit = {
    val storeOnly = sent.filterNot { case (labelData, _) =>
      PanoSource.aiApiDownloadableSources.contains(labelData.panoData.source)
    }
    val unassessed: Int = storeOnly.count { case (_, outcome) => outcome.assessmentOpt.isEmpty }
    if (unassessed > 0)
      logger.warn(
        s"$unassessed of ${storeOnly.length} labels whose panos the AI API reads only from the scraped store got no " +
          "result tonight. Those not shut out for good will be tried again on a later night."
      )
  }

  def reassessAfterTypeChange(labelId: Int): Future[Unit] = {
    if (typesToSend.nonEmpty) {
      db.run(labelTable.getLabelsToValidateWithAi(1, typesToSend, Some(labelId)))
        .flatMap(labelData => Future.traverse(labelData)(callAiApiAndSubmitData))
        .map(_ => ())
        .recover { case e => logger.error(s"AI re-assessment after a type change failed for label $labelId:", e) }
    } else Future.successful(())
  }

  /**
   * Calls the AI API to validate the label, then saves results and submits validation if applicable.
   * @param labelData The label data containing panorama and label information
   * @return A Future containing what became of the label. Only a rejected password fails it.
   */
  private def callAiApiAndSubmitData(labelData: LabelDataForAi): Future[AiOutcome] = {
    val startTime    = OffsetDateTime.now
    val labelId: Int = labelData.labelId

    // Call the AI API to process the panorama data and validate the label.
    callAiApi(labelData).flatMap {
      // Save AI results to the database and submit validation if applicable.
      case AiOutcome.Answered(aiResults) =>
        logger.debug(aiResults.toString)

        db.run(saveAiResults(labelData, aiResults, startTime).transactionally)
          .map(AiOutcome.Answered(_))
          .recover { case NonFatal(e) =>
            logger.warn(s"Failed to save AI results for label $labelId: ${e.getMessage}")
            AiOutcome.Failed(s"Failed to save AI results: ${e.getMessage}")
          }
      case notAnswered => Future.successful(notAnswered) // No AI results; callAiApi already logs all errors.
    }
  }

  /**
   * Saves the AI's assessment of a label, along with its vote where the city's policy has it cast one, and forgets any
   * retryable failure: the label is assessed whether or not the policy lets the AI vote.
   * @param labelData The label the AI assessed.
   * @param aiResults The AI's assessment, not yet saved.
   * @param startTime When the label was sent to the AI, saved as the start of the vote.
   * @return The assessment, carrying the label_validation_id of the vote if one was cast.
   */
  private[service] def saveAiResults(
      labelData: LabelDataForAi,
      aiResults: LabelAiAssessment,
      startTime: OffsetDateTime
  ): DBIO[LabelAiAssessment] = {
    val labelId: Int                   = labelData.labelId
    val labelPoint                     = labelData.labelPoint
    val vote: Option[ValidationOption] =
      votePolicy.voteFor(labelData.labelType, aiResults.validationResult, aiResults.validationAccuracy)

    val validationId: DBIO[Option[Int]] = vote match {
      case None              => DBIO.successful(None)
      case Some(aiValResult) =>
        // Get the AI's mission_id and the label's current info, then create and submit the validation.
        for {
          aiMissionId: Int <- getAiValidateMissionId(labelData.labelType)
          label: Label     <- labelTable.find(labelId).map(_.get) // If we got this far, we know label exists.
          validation: LabelValidation = LabelValidation(
            0, labelId, labelData.labelType, aiValResult, SidewalkUserTable.aiUserId, aiMissionId,
            Some(labelPoint.canvasX), Some(labelPoint.canvasY), labelPoint.heading, labelPoint.pitch, labelPoint.zoom,
            labelPoint.canvasWidth, labelPoint.canvasHeight, startTime, aiResults.timestamp, UiSource.SidewalkAI,
            ViewerType.Default
          )
          // The AI only votes, so it never edits the label.
          valId: Option[Int] <- validationService
            .submitValidationsDbio(
              Seq(
                ValidationSubmission(validation, newLabelType = None, label.severity, label.tags, comment = None,
                  undone = false, redone = false, canEdit = false)
              )
            )
            .map(_.headOption)
        } yield valId
    }

    for {
      validationIdOpt: Option[Int] <- validationId
      aiResultsWithValId = aiResults.copy(labelValidationId = validationIdOpt)
      _ <- labelAiAssessmentTable.save(aiResultsWithValId)
      _ <- labelAiFailureTable.deleteRetryable(labelId)
    } yield aiResultsWithValId
  }

  /**
   * Calls the AI API to process panorama data and validate labels.
   * @param labelData The label data containing panorama and label information
   * @return A Future containing what the API made of the label. Only a rejected password fails it.
   */
  private[service] def callAiApi(labelData: LabelDataForAi): Future[AiOutcome] = {
    val SIDEWALK_AI_API_HOSTNAME: String = config.get[String]("sidewalk-ai-api-hostname")
    val url: String                      = s"https://${SIDEWALK_AI_API_HOSTNAME}/process"
    val labelId: Int                     = labelData.labelId

    // Create form data for the request. poseFields says which frame x/y are in and adds the rig pose when the API must
    // correct for it.
    val formData = Map(
      "label_type"  -> labelData.labelType.name.toLowerCase,
      "panorama_id" -> labelData.panoData.panoId,
      "x"           -> (labelData.labelPoint.panoX.toDouble / labelData.panoData.width.get).toString,
      "y"           -> (labelData.labelPoint.panoY.toDouble / labelData.panoData.height.get).toString,
      "city"        -> cityId
    ) ++ AiService.poseFields(labelData.panoData.source, labelData.panoData.cameraPitch, labelData.panoData.cameraRoll)

    // No redirects, so the password can't be forwarded to some other host.
    ws.url(url)
      .withHttpHeaders("Authorization" -> s"Bearer $AI_API_KEY")
      .withFollowRedirects(false)
      .post(formData)
      .flatMap { response =>
        try {
          if (response.status >= 200 && response.status < 300) {
            val json: JsValue = response.json
            logger.debug(json.toString)

            // Parse the output. Filter out "NULL" values from the tags list.
            val valResult =
              if ((json \ "validation_result").as[String] == "correct") ValidationOption.Agree
              else ValidationOption.Disagree
            val valAccuracy                                  = (json \ "validation_estimated_accuracy").as[Double]
            val valConfidence                                = (json \ "validation_score").as[Double]
            val tagsConfidence: Option[Seq[AiTagConfidence]] = (json \ "tag_scores")
              .asOpt[JsObject]
              .map(_.fields.map { case (tag, jsValue) => AiTagConfidence(tag, jsValue.as[Double]) }.toSeq)
            val tags           = (json \ "tags").asOpt[List[String]]
            val tagsNotPresent = (json \ "tags_not_present").asOpt[List[String]]
            val apiVersion     = (json \ "api_version").as[String]
            val valModelId     = (json \ "validator_model_id").as[String]
            val taggerModelId  = (json \ "tagger_model_id").asOpt[String]
            val valRevision    = (json \ "validator_revision").asOpt[String]
            val taggerRevision = (json \ "tagger_revision").asOpt[String]
            // Every current API release sends these, so a gap means the response format changed under us.
            if (valRevision.isEmpty || (taggerModelId.isDefined && taggerRevision.isEmpty)) {
              logger.warn(s"AI API $apiVersion sent no model revision for label $labelId, so it is saved without one.")
            }
            val aiImageSource = AiImageSource.withName((json \ "image_source").as[String])

            // Read training dates.
            val dateFormatter   = DateTimeFormatter.ofPattern("MM-dd-yyyy")
            val valTrainingDate = LocalDate
              .parse((json \ "validator_training_date").as[String], dateFormatter)
              .atStartOfDay(ZoneOffset.UTC)
              .toOffsetDateTime
            val taggerTrainingDate = (json \ "tagger_training_date")
              .asOpt[String]
              .map(dateStr => LocalDate.parse(dateStr, dateFormatter).atStartOfDay(ZoneOffset.UTC).toOffsetDateTime)

            Future.successful(
              AiOutcome.Answered(
                LabelAiAssessment(
                  labelAiAssessmentId = 0, labelId = labelData.labelId, labelType = labelData.labelType,
                  validationResult = valResult, validationAccuracy = valAccuracy, validationConfidence = valConfidence,
                  tags = tags, tagsNotPresent = tagsNotPresent, tagsConfidence = tagsConfidence,
                  apiVersion = apiVersion, validatorModelId = valModelId, validatorTrainingDate = valTrainingDate,
                  validatorRevision = valRevision, taggerModelId = taggerModelId,
                  taggerTrainingDate = taggerTrainingDate, taggerRevision = taggerRevision,
                  timestamp = OffsetDateTime.now, labelValidationId = None, aiImageSource = aiImageSource
                )
              )
            )
          } else if (response.status == 502 && AiService.panoFetchFailed(response.body)) {
            // Check expiration (panoExists records it), then record a failure row if that settles it, so we stop
            // retrying this label. Sequenced with flatMap rather than Await so we don't block a pool thread.
            val reason = response.body.trim.take(500)
            val source = labelData.panoData.source
            panoDataService.panoExists(labelData.panoData.panoId, source).flatMap { imageExists =>
              if (AiService.fetchFailureIsPermanent(source, imageExists)) {
                logger.warn(s"AI API for label $labelId returned 502: $reason. Recording permanent failure.")
                db.run(labelAiFailureTable.savePermanent(labelId, reason))
                  .map(_ => AiOutcome.Excluded(reason))
                  .recover { case NonFatal(e) =>
                    logger.warn(s"Failed to record the permanent failure of label $labelId: ${e.getMessage}")
                    AiOutcome.Failed(s"Failed to save a permanent failure: ${e.getMessage}")
                  }
              } else {
                logger.warn(
                  s"AI API for label $labelId returned 502: $reason. The scraped store has no usable copy of the " +
                    s"${source.name} pano, so the label can be tried again."
                )
                Future.successful(AiOutcome.Failed(s"No usable copy of the ${source.name} pano in the store: $reason"))
              }
            }
          } else if (response.status == 401 || response.status == 403) {
            // Wrong password means every label would fail the same way, so stop the whole run here.
            val msg = s"AI API returned ${response.status} for label $labelId: SIDEWALK_AI_API_KEY is missing or wrong."
            Future.failed(AiApiAuthException(msg))
          } else {
            logger.warn(s"AI API for label $labelId returned error status: ${response.status} - ${response.statusText}")
            val outcome = AiService.failedAnswer(response.status, response.body, s"AI API returned ${response.status}")
            panoDataService.panoExists(labelData.panoData.panoId, labelData.panoData.source).map(_ => outcome)
          }
        } catch {
          case e: Exception =>
            logger.warn(s"Failed to parse AI API response for label $labelId: ${e.getMessage}")
            val reason = s"Unreadable AI API response: ${e.getMessage}"
            Future.successful(AiService.failedAnswer(response.status, response.body, reason))
        }
      }
      .recover {
        case e: Exception if !e.isInstanceOf[AiApiAuthException] =>
          logger.warn(s"AI API request failed for label $labelId: ${e.getMessage}")
          AiOutcome.Unreachable(s"AI API request failed: ${e.getMessage}")
      }
  }

  /**
   * Retrieves the AI validation mission_id from the db for a given label type, cached since it doesn't change.
   * @param labelType The label type for which to get the AI validation mission_id
   * @return A DBIO containing the AI validation mission_id
   */
  private def getAiValidateMissionId(labelType: LabelType): DBIO[Int] =
    configService.cachedDBIO[Int](s"getAiValidateMissionId(${labelType.name})")(
      missionTable.getAiValidateMissionId(labelType)
    )
}
