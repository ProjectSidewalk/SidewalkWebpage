package service

import com.google.inject.ImplementedBy
import models.label.*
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
   * to labels already known to fail or to a few without imagery.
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
   * Tells the AI server's own "no imagery" 502, after which the label can never be assessed, from the one its Apache
   * sends while the server is down. The message must match the one in sidewalk-ai-api's main.py.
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
   * @return A Future containing the run's counts, failed with an AiNightlyRunException when nothing was assessed and
   *         that isn't down to labels already known to fail.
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
  private val AI_VALIDATIONS_ON: Boolean     = config.get[Boolean](s"city-params.ai-validation-enabled.$cityId")
  private val AI_TAG_SUGGESTIONS_ON: Boolean = config.get[Boolean](s"city-params.ai-tag-suggestions-enabled.$cityId")
  private val AI_VALIDATION_MIN_ACCURACY: Double = config.get[Double](s"city-params.ai-validation-min-accuracy.$cityId")
  // The password the AI server checks on every request (#4003). Warn at startup if it's missing rather than at 3am.
  private val AI_API_KEY: String = config.getOptional[String]("sidewalk-ai-api-key").map(_.trim).getOrElse("")
  if (AI_ENABLED && (AI_VALIDATIONS_ON || AI_TAG_SUGGESTIONS_ON) && AI_API_KEY.isEmpty)
    logger.error("SIDEWALK_AI_API_KEY is not set: every request to the AI server will be rejected with 401.")

  def validateLabelsWithAi(labelIds: Seq[Int]): Future[Seq[Option[LabelAiAssessment]]] = {
    if (AI_ENABLED && (AI_VALIDATIONS_ON || AI_TAG_SUGGESTIONS_ON)) {
      Future.sequence {
        labelIds.map { labelId =>
          // Fetch label metadata from the database.
          db.run(labelTable.getLabelDataForAi(labelId))
            .flatMap {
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
      logger.info("AI validations or tag suggestions are disabled for this city.")
      Future.successful(Seq.empty[Option[LabelAiAssessment]])
    }
  }

  def validateLabelsWithAiDaily(n: Int): Future[AiNightlyRun] = {
    if (AI_ENABLED && (AI_VALIDATIONS_ON || AI_TAG_SUGGESTIONS_ON)) {
      for {
        fresh   <- db.run(labelTable.getLabelsToValidateWithAi(n, failedBefore = Some(false)))
        retries <- db.run(labelTable.getLabelsToValidateWithAi(n, failedBefore = Some(true)))
        (freshToSend, retriesToSend) = AiService.nightlyBatch(fresh, retries, n)
        run <- validateInTurn(freshToSend.map((_, true)) ++ retriesToSend.map((_, false)))
        _   <- run.failure.fold(Future.unit)(message => Future.failed(AiNightlyRunException(message)))
      } yield run
    } else {
      logger.info("AI validations or tag suggestions are disabled for this city.")
      Future.successful(AiNightlyRun())
    }
  }

  /**
   * Sends labels to the AI server one at a time, recording each failure, until none are left or the server is down.
   * @param labelsToSend The labels, each with whether it had not failed on an earlier night.
   * @return A Future containing the run's counts.
   */
  private def validateInTurn(labelsToSend: Seq[(LabelDataForAi, Boolean)]): Future[AiNightlyRun] =
    labelsToSend.foldLeft(Future.successful(AiNightlyRun())) { case (runSoFar, (labelData, fresh)) =>
      runSoFar.flatMap { run =>
        if (run.shouldStop) Future.successful(run)
        else {
          for {
            outcome <- callAiApiAndSubmitData(labelData)
            _       <- outcome match {
              case AiOutcome.Failed(reason)      => markRetryable(labelData.labelId, reason)
              case AiOutcome.Unreachable(reason) => markRetryable(labelData.labelId, reason)
              case _                             => Future.unit
            }
          } yield run.add(outcome, fresh)
        }
      }
    }

  /** Puts a label behind the ones not tried yet. If that can't be saved, the label only keeps its place. */
  private def markRetryable(labelId: Int, reason: String): Future[Unit] =
    db.run(labelAiFailureTable.saveRetryable(labelId, reason)).map(_ => ()).recover { case NonFatal(e) =>
      logger.warn(s"Failed to record that the AI failed on label $labelId: ${e.getMessage}")
    }

  def reassessAfterTypeChange(labelId: Int): Future[Unit] = {
    if (AI_ENABLED && (AI_VALIDATIONS_ON || AI_TAG_SUGGESTIONS_ON)) {
      db.run(labelTable.getLabelsToValidateWithAi(1, Some(labelId)))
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

        // If AI validations are enabled, submit a validation.
        val validationId: DBIO[Option[Int]] =
          if (AI_VALIDATIONS_ON) {
            val labelPoint = labelData.labelPoint

            // If confidence is below the threshold, submit an Unsure validation instead.
            val aiValResult: ValidationOption =
              if (aiResults.validationAccuracy >= AI_VALIDATION_MIN_ACCURACY) aiResults.validationResult
              else ValidationOption.Unsure

            // Get the AI's mission_id and the label's current info, then create and submit the validation.
            for {
              aiMissionId: Int <- getAiValidateMissionId(labelData.labelType)
              label: Label     <- labelTable.find(labelId).map(_.get) // If we got this far, we know label exists.
              validation: LabelValidation = LabelValidation(
                0, labelId, labelData.labelType, aiValResult, SidewalkUserTable.aiUserId, aiMissionId,
                Some(labelPoint.canvasX), Some(labelPoint.canvasY), labelPoint.heading, labelPoint.pitch,
                labelPoint.zoom, labelPoint.canvasWidth, labelPoint.canvasHeight, startTime, aiResults.timestamp,
                UiSource.SidewalkAI, ViewerType.Default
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
          } else DBIO.successful(None)

        // Add AI information to the label_ai_assessment table, including validation_id if one was added.
        db.run((for {
          validationIdOpt: Option[Int] <- validationId
          aiResultsWithValId = aiResults.copy(labelValidationId = validationIdOpt)
          _ <- labelAiAssessmentTable.save(aiResultsWithValId)
          _ <- labelAiFailureTable.deleteRetryable(labelId)
        } yield AiOutcome.Answered(aiResultsWithValId)).transactionally)
          .recover { case NonFatal(e) =>
            logger.warn(s"Failed to save AI results for label $labelId: ${e.getMessage}")
            AiOutcome.Failed(s"Failed to save AI results: ${e.getMessage}")
          }
      case notAnswered => Future.successful(notAnswered) // No AI results; callAiApi already logs all errors.
    }
  }

  /**
   * Calls the AI API to process panorama data and validate labels.
   * @param labelData The label data containing panorama and label information
   * @return A Future containing what the API made of the label. Only a rejected password fails it.
   */
  private def callAiApi(labelData: LabelDataForAi): Future[AiOutcome] = {
    val SIDEWALK_AI_API_HOSTNAME: String = config.get[String]("sidewalk-ai-api-hostname")
    val url: String                      = s"https://${SIDEWALK_AI_API_HOSTNAME}/process"
    val labelId: Int                     = labelData.labelId

    // Create form data for the request. The pano's rig pitch and roll (degrees, as stored) let the API centre its
    // crop on what the labeler clicked rather than on the stored pixel, which carries the rig-tilt error of #4784
    // (#5788). The API treats them as optional (NaN counts as unknown), but rejects infinite values and any beyond
    // +/-30 degrees with a 400 (MAX_POSE_DEG in sidewalk-ai-api's main.py; keep the two in step), which would leave
    // the label unassessed on every nightly run. Such poses are bad data, so they're dropped and the label is assessed
    // uncorrected, as before.
    // `coord_frame` says which frame x/y are in: human labels are placed in the gravity-levelled viewer frame
    // ("level"), which is what the API corrects; a label whose pano_x/pano_y are already image-frame pixels (the AI
    // labeler's submissions, or labels placed after a #4784 fix at the source) must be sent as "rig" so it is not
    // corrected twice. AI-labeler submissions never reach this call today (submitAiLabelData doesn't call the AI API,
    // and getLabelsToValidateWithAi excludes the AI role); choosing the frame per label belongs with #5790.
    val maxPoseDeg: Double              = 30.0
    def validPose(deg: Double): Boolean = !deg.isNaN && !deg.isInfinite && math.abs(deg) <= maxPoseDeg
    val formData                        = Map(
      "label_type"  -> labelData.labelType.name.toLowerCase,
      "panorama_id" -> labelData.panoData.panoId,
      "x"           -> (labelData.labelPoint.panoX.toDouble / labelData.panoData.width.get).toString,
      "y"           -> (labelData.labelPoint.panoY.toDouble / labelData.panoData.height.get).toString,
      "city"        -> cityId,
      "coord_frame" -> "level"
    ) ++ labelData.panoData.cameraPitch.filter(validPose).map(p => "camera_pitch" -> p.toString) ++
      labelData.panoData.cameraRoll.filter(validPose).map(r => "camera_roll" -> r.toString)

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
            // The AI API tried both its scraped cache and a fresh download from Google and got nothing back, so the
            // imagery is likely expired. Check expiration (panoExists records it) then record a failure row so we stop
            // retrying this label. Sequenced with flatMap rather than Await so we don't block a pool thread on the call.
            val reason = response.body.trim.take(500)
            panoDataService.panoExists(labelData.panoData.panoId, labelData.panoData.source).flatMap { _ =>
              logger.warn(s"AI API for label $labelId returned 502: $reason. Recording permanent failure.")
              db.run(labelAiFailureTable.savePermanent(labelId, reason))
                .map(_ => AiOutcome.Excluded(reason))
                .recover { case NonFatal(e) =>
                  logger.warn(s"Failed to record the permanent failure of label $labelId: ${e.getMessage}")
                  AiOutcome.Failed(s"Failed to save a permanent failure: ${e.getMessage}")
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
