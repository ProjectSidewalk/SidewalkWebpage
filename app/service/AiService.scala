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

/** The AI server rejected our password, so no request in this run can succeed. */
class AiApiAuthException(message: String) extends Exception(message)

object AiService {

  /**
   * Tells the AI server's own "no imagery" 502, after which the label can never be assessed, from the one its Apache
   * sends while the server is down. The message must match the one in sidewalk-ai-api's main.py.
   * @param body The 502 response's body.
   * @return True when the AI server itself said it couldn't fetch the panorama.
   */
  def panoFetchFailed(body: String): Boolean =
    Try((Json.parse(body) \ "error").asOpt[String]).toOption.flatten.contains("Failed to fetch panorama")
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
   * @param n The number of labels to validate
   * @return A Future containing a sequence of LabelAiAssessment objects with validation results and tags
   */
  def validateLabelsWithAiDaily(n: Int): Future[Seq[Option[LabelAiAssessment]]]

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
              case Some(labelData) => callAiApiAndSubmitData(labelData)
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

  def validateLabelsWithAiDaily(n: Int): Future[Seq[Option[LabelAiAssessment]]] = {
    if (typesToSend.nonEmpty) {
      // Run Sidewalk AI API calls sequentially.
      db.run(labelTable.getLabelsToValidateWithAi(n, typesToSend)).flatMap { labelDataSeq =>
        labelDataSeq.foldLeft(Future.successful(List.empty[Option[LabelAiAssessment]])) { (accFuture, labelData) =>
          for {
            acc    <- accFuture
            result <- callAiApiAndSubmitData(labelData)
          } yield acc :+ result
        }
      }
    } else {
      logger.info("AI validations and tag suggestions are disabled for this city.")
      Future.successful(Seq.empty)
    }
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
   * @return A Future containing an optional LabelAiAssessment object, None if API call failed
   */
  private def callAiApiAndSubmitData(labelData: LabelDataForAi): Future[Option[LabelAiAssessment]] = {
    val startTime    = OffsetDateTime.now
    val labelId: Int = labelData.labelId

    // Call the AI API to process the panorama data and validate the label.
    callAiApi(labelData).map(_.map(aiResults => (aiResults, labelData))).flatMap {
      case None => Future.successful(None) // No AI results; callAiApi already logs all errors.
      // Save AI results to the database and submit validation if applicable.
      case Some((aiResults, labelData)) =>
        logger.debug(aiResults.toString)

        val saveDataAction: Future[Option[LabelAiAssessment]] =
          db.run(saveAiResults(labelData, aiResults, startTime).transactionally).map(Some(_))

        // Set up some error logging.
        saveDataAction.onComplete(x => {
          if (x.isFailure) {
            logger.warn(s"Failed to save AI results for label ${labelId}: ${x.failed.get.getMessage}")
          }
        })

        saveDataAction
    }
  }

  /**
   * Saves the AI's assessment of a label, along with its vote where the city's policy has it cast one.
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
    } yield aiResultsWithValId
  }

  /**
   * Calls the AI API to process panorama data and validate labels.
   * @param labelData The label data containing panorama and label information
   * @throws Exception if the API call fails or the response cannot be parsed.
   * @return A Future containing an optional LabelAiAssessment object.
   */
  private def callAiApi(labelData: LabelDataForAi): Future[Option[LabelAiAssessment]] = {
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
              Some(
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
              db.run(labelAiFailureTable.save(labelId, reason)).map(_ => None)
            }
          } else if (response.status == 401 || response.status == 403) {
            // Wrong password means every label would fail the same way, so stop the whole run here.
            val msg = s"AI API returned ${response.status} for label $labelId: SIDEWALK_AI_API_KEY is missing or wrong."
            Future.failed(AiApiAuthException(msg))
          } else {
            logger.warn(s"AI API for label $labelId returned error status: ${response.status} - ${response.statusText}")
            panoDataService.panoExists(labelData.panoData.panoId, labelData.panoData.source).map(_ => None)
          }
        } catch {
          case e: Exception =>
            logger.warn(s"Failed to parse AI API response for label $labelId: ${e.getMessage}")
            Future.successful(None)
        }
      }
      .recover {
        case e: Exception if !e.isInstanceOf[AiApiAuthException] =>
          logger.warn(s"AI API request failed for label $labelId: ${e.getMessage}")
          None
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
