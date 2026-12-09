/**
 * Models for the Project Sidewalk Raw Labels API.
 *
 * This file contains the data structures used for API requests, responses,
 * and error handling related to sidewalk accessibility labels.
 */
package models.api

import models.api.ApiModelUtils.createGeoJsonPointGeometry
import models.label.{Dimensions, LabelSource, LocationXY, POV, StreetSide}
import models.pano.{ImageryAttribution, PanoSource}
import models.validation.ValidationResultCounts
import models.utils.{AiTagConfidence, LatLngBBox, NamedEnum, NamedEnumCompanion}
import play.api.libs.json.{JsArray, JsObject, JsValue, Json, Writes}

import java.time.OffsetDateTime

/**
 * Validation-status filter values for the Raw Labels API's `validationStatus` parameter.
 *
 * The value names are the public API tokens. `Unsure` means the label has at least one validation but no consensus
 * (`correct` still NULL); `Unvalidated` means the label has zero validations.
 */
enum RawLabelValidationStatus(val name: String) extends NamedEnum {
  case ValidatedCorrect   extends RawLabelValidationStatus("validated_correct")
  case ValidatedIncorrect extends RawLabelValidationStatus("validated_incorrect")
  case Unsure             extends RawLabelValidationStatus("unsure")
  case Unvalidated        extends RawLabelValidationStatus("unvalidated")
}

object RawLabelValidationStatus extends NamedEnumCompanion[RawLabelValidationStatus]

/**
 * Parsed severity-set filter from the Raw Labels API's `severity` parameter.
 *
 * @param severities          Severity ratings (1-3) to include.
 * @param includeNullSeverity Whether to include labels with no severity rating (the API's `none` token).
 */
case class SeverityFilterForApi(severities: Set[Int], includeNullSeverity: Boolean)

/**
 * A single parsed entry from the Raw Labels API's `tags` parameter.
 *
 * @param labelType Label type the tag is scoped to (e.g. "CurbRamp"), or `None` to match the tag on any label type.
 * @param tag       The tag name to match.
 */
case class TagFilterForApi(labelType: Option[String], tag: String)

object TagFilterForApi {

  /**
   * Parses and validates the Raw Labels API's repeatable `tags` parameter against a city's tag vocabulary.
   *
   * Each occurrence of the parameter is one entry. If an entry's text before the first colon names a label type, the
   * entry narrows only that type ("CurbRamp:narrow"); otherwise the whole entry is a tag narrowing every type (tag
   * names may themselves contain colons — "cycle lane: faded paint" — so an unrecognized prefix is not an error).
   *
   * An entry is valid when its tag exists in the vocabulary: for its own label type if scoped, on any label type
   * otherwise. An unknown tag is a 400 rather than a silently-empty match — the same strictness `labelType` gets —
   * except that an entry which fails whole is first re-read as an older comma-joined list (`tags=a,b` from a
   * pre-#4786 link) and accepted if every piece is itself valid. Validating before splitting is what lets a tag name
   * that contains a comma ("yellow box, accessibility features not visible") survive intact.
   *
   * @param entries         The tags query parameter occurrences, in the order they were supplied.
   * @param validLabelTypes Label type names an entry may be scoped to.
   * @param tagsByLabelType The city's tag vocabulary: label type name -> the tag names of that type.
   * @return `Right(None)` if absent, `Right(Some(filters))` if every entry validates, or `Left(ApiError)` describing
   *         the first empty, mis-scoped, or unknown entry.
   */
  def parse(
      entries: List[String],
      validLabelTypes: Set[String],
      tagsByLabelType: Map[String, Set[String]]
  ): Either[ApiError, Option[Seq[TagFilterForApi]]] = {
    lazy val allTagNames: Set[String] = tagsByLabelType.values.flatten.toSet
    val emptyValueError               = ApiError.invalidParameter("The tags parameter contains an empty value.", "tags")

    def syntacticParse(entry: String): TagFilterForApi = {
      val prefix = entry.takeWhile(_ != ':')
      if (entry.contains(':') && validLabelTypes.contains(prefix))
        TagFilterForApi(Some(prefix), entry.drop(prefix.length + 1).trim)
      else TagFilterForApi(None, entry)
    }

    def validationError(filter: TagFilterForApi): Option[ApiError] = filter match {
      case TagFilterForApi(Some(labelType), "") =>
        Some(ApiError.invalidParameter(s"Missing tag after label type '$labelType:' in the tags parameter.", "tags"))
      case TagFilterForApi(Some(labelType), tag) if !tagsByLabelType.getOrElse(labelType, Set.empty).contains(tag) =>
        Some(
          ApiError.invalidParameter(
            s"'$tag' is not a tag of label type '$labelType'; see /v3/api/labelTags for this city's tags.",
            "tags"
          )
        )
      case TagFilterForApi(None, tag) if !allTagNames.contains(tag) =>
        Some(ApiError.invalidParameter(s"Unknown tag '$tag'; see /v3/api/labelTags for this city's tags.", "tags"))
      case _ => None
    }

    def resolveEntry(entry: String): Either[ApiError, Seq[TagFilterForApi]] =
      if (entry.isEmpty) Left(emptyValueError)
      else {
        val whole = syntacticParse(entry)
        validationError(whole) match {
          case None                           => Right(Seq(whole))
          case Some(_) if entry.contains(',') =>
            val pieces = entry.split(",").map(_.trim).toSeq
            if (pieces.exists(_.isEmpty)) Left(emptyValueError)
            else {
              val parsed = pieces.map(syntacticParse)
              // A piece-level error names the actual offender; the whole-entry error would name the joined text.
              parsed.flatMap(validationError).headOption.toLeft(parsed)
            }
          case Some(wholeError) => Left(wholeError)
        }
      }

    val trimmed = entries.map(_.trim)
    if (trimmed.isEmpty) Right(None)
    else {
      trimmed
        .foldLeft[Either[ApiError, Vector[TagFilterForApi]]](Right(Vector.empty)) {
          case (Left(error), _)    => Left(error)
          case (Right(acc), entry) => resolveEntry(entry).map(acc ++ _)
        }
        .map(filters => Some(filters))
    }
  }
}

/**
 * Represents parsed and validated filters from query parameters for the Raw Labels API.
 *
 * @param bbox Optional bounding box to filter labels by geographic location
 * @param labelTypes Optional list of label types to include (e.g., "CurbRamp", "NoCurbRamp")
 * @param tags Optional list of tag filters, each optionally scoped to a label type
 * @param severity Optional severity-set filter; mutually exclusive with minSeverity/maxSeverity
 * @param minSeverity Optional minimum severity score (1-3 scale)
 * @param maxSeverity Optional maximum severity score (1-3 scale)
 * @param validationStatuses Optional set of validation statuses to include (OR semantics)
 * @param labelSource Whether to keep only the labels the AI placed, only people's, or all of them
 * @param includeTagsConfidence Whether to read each assessment's per-tag scores, about 700 characters a label
 * @param aiProvenance False for a reader inside the site that ignores the AI fields: the query then skips the two
 *                     joins behind them, and every label reads as a person's with no assessment
 * @param startDate Optional start date for filtering labels by creation time
 * @param endDate Optional end date for filtering labels by creation time
 * @param regionId Optional region ID to filter labels by geographic region
 * @param regionName Optional region name to filter labels by geographic region
 */
case class RawLabelFiltersForApi(
    bbox: Option[LatLngBBox] = None,
    labelTypes: Option[Seq[String]] = None,
    tags: Option[Seq[TagFilterForApi]] = None,
    severity: Option[SeverityFilterForApi] = None,
    minSeverity: Option[Int] = None,
    maxSeverity: Option[Int] = None,
    validationStatuses: Option[Set[RawLabelValidationStatus]] = None,
    highQualityUserOnly: Boolean = false,
    labelSource: LabelSource = LabelSource.All,
    includeTagsConfidence: Boolean = false,
    aiProvenance: Boolean = true,
    startDate: Option[OffsetDateTime] = None,
    endDate: Option[OffsetDateTime] = None,
    regionId: Option[Int] = None,
    regionName: Option[String] = None
) {
  require(aiProvenance || labelSource == LabelSource.All, "filtering by label source needs the AI provenance joins")
}

/**
 * One vote in a Raw Labels entry's `validations` array.
 *
 * @param userId The anonymized identifier of the user who provided the validation
 * @param validationType The type of validation ("Agree", "Disagree", or "Unsure")
 * @param validatorType "Human" or "AI"
 */
case class LabelValidationSummaryForApi(userId: String, validationType: String, validatorType: String) {

  def toJson: JsObject =
    Json.obj("user_id" -> userId, "validation" -> validationType, "validator_type" -> validatorType)
}

/**
 * One comment in a Raw Labels entry's `comments` array. A separate list from `validations` because a validator can
 * comment without voting; each validator has at most one comment per label (a re-comment replaces it).
 *
 * @param userId The anonymized identifier of the user who left the comment
 * @param comment The comment text
 * @param reason The canned reason's id (`ValidationReason`) when the comment is one, `None` for free text
 * @param validation The commenter's current vote on the label ("Agree", "Disagree", or "Unsure"), `None` without one
 * @param timeCreated When the comment was left, in UTC
 */
case class LabelCommentForApi(
    userId: String,
    comment: String,
    reason: Option[String],
    validation: Option[String],
    timeCreated: OffsetDateTime
) {

  def toJson: JsObject = Json.obj(
    "user_id"      -> userId,
    "comment"      -> comment,
    "reason"       -> reason,
    "validation"   -> validation,
    "time_created" -> timeCreated
  )
}

/**
 * The model behind a label the AI placed.
 *
 * @param modelId The detection model and its revision, e.g. "rampnet-model@606a11956743"
 * @param modelTrainingDate When that model was trained
 * @param confidence The model's score for this detection: about 0 to 1, though it can run slightly above 1
 * @param apiVersion Version of the AI labeler that submitted the label
 */
case class AiLabelForApi(modelId: String, modelTrainingDate: OffsetDateTime, confidence: Double, apiVersion: String)

/**
 * What the AI validator made of a label, as the model answered. The AI's vote in `validations` is a separate fact:
 * below the city's accuracy bar the vote is saved as Unsure, while this keeps the model's own answer.
 *
 * @param validationResult The model's answer: "Agree" or "Disagree"
 * @param validationConfidence The model's score for that answer, 0.5 to 1
 * @param validationAccuracy How often the model is right at that score, 0 to 1; the accuracy bar is checked against it
 * @param validatorModelId The validator model, one per label type
 * @param validatorTrainingDate When the validator model was trained
 * @param validatorRevision The validator model's exact version (a HuggingFace commit); `None` on older assessments
 * @param taggerModelId The tagger model; `None` for a label type that has no tagger
 * @param taggerTrainingDate When the tagger model was trained
 * @param taggerRevision The tagger model's exact version (a HuggingFace commit); `None` on older assessments
 * @param tagsConfidence The tagger's score for each tag of the label type; `None` without a tagger or when not asked for
 * @param apiVersion Version of the AI server that answered
 * @param assessedAt When the assessment was made
 */
case class AiAssessmentForApi(
    validationResult: String,
    validationConfidence: Double,
    validationAccuracy: Double,
    validatorModelId: String,
    validatorTrainingDate: OffsetDateTime,
    validatorRevision: Option[String],
    taggerModelId: Option[String],
    taggerTrainingDate: Option[OffsetDateTime],
    taggerRevision: Option[String],
    tagsConfidence: Option[Seq[AiTagConfidence]],
    apiVersion: String,
    assessedAt: OffsetDateTime
)

/**
 * Primary data structure representing a sidewalk accessibility label.
 * Implements StreamingApiType to support streaming output formats like GeoJSON and CSV.
 * Contains all relevant metadata about the label, its location, and validation status.
 *
 * @param labelId Unique identifier for the label
 * @param userId Anonymized identifier of the user who created the label
 * @param panoId Panorama identifier where the label was placed
 * @param panoSource Imagery provider the panorama came from (GSV, Mapillary, Panoramax, or infra3d); drives `panoUrl`
 * @param labelType Type of accessibility issue (e.g., "CurbRamp", "SurfaceProblem")
 * @param severity Optional severity rating (1-3 scale)
 * @param tags List of descriptive tags applied to the label
 * @param description Optional user-provided description of the issue
 * @param timeCreated Timestamp when the label was created
 * @param highQualityUser Whether the labeler is flagged as a high-quality contributor (`user_stat.high_quality`)
 * @param streetEdgeId Project Sidewalk's street segment identifier
 * @param osmWayId OpenStreetMap way identifier
 * @param regionId Identifier of the region the label falls within
 * @param regionName Name of the region where the label is located
 * @param streetSide Side of `streetEdgeId` the label sits on, relative to the edge's digitized direction (#2886);
 *                   `None` within 1 m of the centerline or without a position
 * @param centerlineOffsetM Signed geodesic distance from the street's centerline in metres, positive on the left of
 *                          the digitized direction and negative on the right; the side's confidence. Measured across
 *                          the street, not along it: a label past the end of its edge keeps only its cross-track
 *                          component, so the magnitude never inflates into an along-street distance (`None` without
 *                          a position)
 * @param latitude Geographic latitude coordinate
 * @param longitude Geographic longitude coordinate
 * @param correct Option indicating consensus validation status
 * @param agreeCount Number of users who agreed with this label
 * @param disagreeCount Number of users who disagreed with this label
 * @param unsureCount Number of users who were unsure about this label
 * @param validations List of individual validations for this label
 * @param comments Validator comments on this label, oldest first
 * @param aiLabel The model that placed the label; `None` for a label a person placed
 * @param aiAssessment The AI validator's newest assessment of the label as its current type, if it has one
 * @param auditTaskId Optional audit task identifier
 * @param missionId Optional mission identifier
 * @param imageCaptureDate Optional date when the image was captured
 * @param heading Optional heading angle in degrees
 * @param pitch Optional pitch angle in degrees
 * @param zoom Optional zoom level
 * @param canvasX Optional x-coordinate on the canvas
 * @param canvasY Optional y-coordinate on the canvas
 * @param canvasWidth Optional width of the canvas
 * @param canvasHeight Optional height of the canvas
 * @param panoX Optional x-coordinate in the panorama
 * @param panoY Optional y-coordinate in the panorama
 * @param panoWidth Optional width of the panorama
 * @param panoHeight Optional height of the panorama
 * @param cameraHeading Optional camera heading in degrees
 * @param cameraPitch Optional camera pitch in degrees
 * @param cameraRoll Optional camera roll in degrees
 */
case class LabelDataForApi(
    labelId: Int,
    userId: String,
    panoId: String,
    panoSource: PanoSource,
    labelType: String,
    severity: Option[Int],
    tags: List[String],
    description: Option[String],
    timeCreated: OffsetDateTime,
    highQualityUser: Boolean,
    streetEdgeId: Int,
    osmWayId: Long,
    regionId: Int,
    regionName: String,
    streetSide: Option[StreetSide],
    centerlineOffsetM: Option[Double],
    latitude: Double,
    longitude: Double,
    correct: Option[Boolean],
    agreeCount: Int,
    disagreeCount: Int,
    unsureCount: Int,
    validations: Seq[LabelValidationSummaryForApi],
    comments: Seq[LabelCommentForApi],
    aiLabel: Option[AiLabelForApi],
    aiAssessment: Option[AiAssessmentForApi],
    auditTaskId: Option[Int],
    missionId: Option[Int],
    imageCaptureDate: Option[String],
    heading: Option[Double],
    pitch: Option[Double],
    zoom: Option[Double],
    canvasX: Option[Int],
    canvasY: Option[Int],
    canvasWidth: Option[Int],
    canvasHeight: Option[Int],
    panoX: Option[Int],
    panoY: Option[Int],
    panoWidth: Option[Int],
    panoHeight: Option[Int],
    cameraHeading: Option[Double],
    cameraPitch: Option[Double],
    cameraRoll: Option[Double]
) extends StreamingApiType {

  /**
   * Who placed the label. A label the AI placed stays the AI's after someone changes its type, as on Gallery and the
   * Label Map (#6105).
   */
  def labelSource: LabelSource = if (aiLabel.isDefined) LabelSource.Ai else LabelSource.Human

  /**
   * Builds a browser-openable link to view this label's panorama in the provider's own viewer, positioned at the
   * label's heading/pitch. The format is provider-specific, mirroring the in-app "view in pano" links in
   * `PanoInfoPopover.js` so the API and frontend stay on one canonical URL shape per provider:
   *
   *  - GSV: Google's officially documented Maps URLs API for Street View (`map_action=pano`), which needs no API key.
   *    See https://developers.google.com/maps/documentation/urls/get-started#street-view-action. `heading` (-180..360)
   *    and `pitch` (-90..90) match Project Sidewalk's own conventions, so they pass through unchanged.
   *  - Mapillary: the web app's image-permalink form (`pKey`).
   *  - Panoramax: the federated viewer's picture permalink, whose `xyz` fragment is heading/pitch/zoom with zoom on
   *    Panoramax's own 0–100 scale (30 is its default view). `PanoramaxViewer.publicViewerLink` builds the same URL
   *    client-side for the label popup's "View in Panoramax" link -- change one and change the other.
   *  - infra3d: no public, shareable viewer URL exists, so this is `None`.
   *
   * @return The provider's viewer URL for this label, or `None` when the provider has no shareable external viewer.
   */
  def panoUrl: Option[String] = panoSource match {
    case PanoSource.Gsv =>
      Some(
        s"https://www.google.com/maps/@?api=1&map_action=pano&pano=$panoId" +
          s"&heading=${heading.getOrElse(0.0)}&pitch=${pitch.getOrElse(0.0)}"
      )
    case PanoSource.Mapillary =>
      Some(s"https://www.mapillary.com/app/?pKey=$panoId&focus=photo")
    case PanoSource.Panoramax =>
      Some(
        s"https://api.panoramax.xyz/#focus=pic&pic=$panoId" +
          f"&xyz=${heading.getOrElse(0.0)}%.2f/${pitch.getOrElse(0.0)}%.2f/30"
      )
    case _ =>
      None
  }

  /**
   * Converts this LabelData object to a GeoJSON Feature object.
   *
   * The GeoJSON structure follows RFC 7946 and includes:
   * - A Point geometry with [longitude, latitude] coordinates
   * - Properties containing all label metadata
   *
   * @return A JsObject containing the GeoJSON Feature representation
   */
  override def toJson: JsObject = {
    Json.obj(
      "type"       -> "Feature",
      "geometry"   -> createGeoJsonPointGeometry(longitude, latitude),
      "properties" -> LabelDataForApi.toJson(this)
    )
  }

  override def toCsvRow: String = LabelDataForApi.toCsvRow(this)

  // Used by every output format, so they all print the same array.
  def validationsJson: JsArray = JsArray(validations.map(_.toJson))

  def commentsJson: JsArray = JsArray(comments.map(_.toJson))
}

object LabelDataForApi extends ApiFields[LabelDataForApi] {
  import ApiFields.field

  override val fields: Seq[ApiField[LabelDataForApi]] = Seq(
    field("label_id")(_.labelId),
    field("user_id")(_.userId),
    field("label_source")(_.labelSource),
    field("pano_id")(_.panoId),
    field("pano_source")(_.panoSource.name),
    field("label_type")(_.labelType),
    field("severity")(_.severity),
    field("tags")(_.tags),
    field("description")(_.description),
    field("time_created")(_.timeCreated),
    field("high_quality_user")(_.highQualityUser),
    field("street_edge_id")(_.streetEdgeId),
    field("osm_way_id")(_.osmWayId),
    field("region_id")(_.regionId),
    field("region_name")(_.regionName),
    field("street_side")(_.streetSide.map(_.name)),
    field("centerline_offset_m")(_.centerlineOffsetM),
    field("correct")(_.correct),
    field("agree_count")(_.agreeCount),
    field("disagree_count")(_.disagreeCount),
    field("unsure_count")(_.unsureCount),
    field("validations")(_.validationsJson),
    field("comments")(_.commentsJson),
    field("ai_label.model_id")(_.aiLabel.map(_.modelId)),
    field("ai_label.model_training_date")(_.aiLabel.map(_.modelTrainingDate)),
    field("ai_label.confidence")(_.aiLabel.map(_.confidence)),
    field("ai_label.api_version")(_.aiLabel.map(_.apiVersion)),
    field("ai_assessment.validation_result")(_.aiAssessment.map(_.validationResult)),
    field("ai_assessment.validation_confidence")(_.aiAssessment.map(_.validationConfidence)),
    field("ai_assessment.validation_accuracy")(_.aiAssessment.map(_.validationAccuracy)),
    field("ai_assessment.validator_model_id")(_.aiAssessment.map(_.validatorModelId)),
    field("ai_assessment.validator_training_date")(_.aiAssessment.map(_.validatorTrainingDate)),
    field("ai_assessment.validator_revision")(_.aiAssessment.flatMap(_.validatorRevision)),
    field("ai_assessment.tagger_model_id")(_.aiAssessment.flatMap(_.taggerModelId)),
    field("ai_assessment.tagger_training_date")(_.aiAssessment.flatMap(_.taggerTrainingDate)),
    field("ai_assessment.tagger_revision")(_.aiAssessment.flatMap(_.taggerRevision)),
    field("ai_assessment.tags_confidence")(_.aiAssessment.flatMap(_.tagsConfidence)),
    field("ai_assessment.api_version")(_.aiAssessment.map(_.apiVersion)),
    field("ai_assessment.assessed_at")(_.aiAssessment.map(_.assessedAt)),
    field("audit_task_id")(_.auditTaskId),
    field("mission_id")(_.missionId),
    field("image_capture_date")(_.imageCaptureDate),
    field("heading")(_.heading),
    field("pitch")(_.pitch),
    field("zoom")(_.zoom),
    field("canvas_x")(_.canvasX),
    field("canvas_y")(_.canvasY),
    field("canvas_width")(_.canvasWidth),
    field("canvas_height")(_.canvasHeight),
    field("pano_x")(_.panoX),
    field("pano_y")(_.panoY),
    field("pano_width")(_.panoWidth),
    field("pano_height")(_.panoHeight),
    field("camera_heading")(_.cameraHeading),
    field("camera_pitch")(_.cameraPitch),
    field("camera_roll")(_.cameraRoll),
    // Provider-specific viewer link; null for providers without one (infra3d).
    field("pano_url")(_.panoUrl)
  )

  override val csvOnlyFields: Seq[ApiField[LabelDataForApi]] = Seq(
    field("latitude")(_.latitude),
    field("longitude")(_.longitude)
  )

  // Most labels have neither, and 16 null keys on each would grow a whole-city download by a third.
  override val nullWhenEmpty: Set[String] = Set("ai_label", "ai_assessment")

  /**
   * Implicit JSON writer for LabelData that uses the toJson method.
   */
  given labelDataWrites: Writes[LabelDataForApi] = (label: LabelDataForApi) => label.toJson
}

/**
 * Computer-vision metadata for a single label, used by the CV/ML export (`/adminapi/labels/cvMetadata`).
 *
 * Implements StreamingApiType to support streaming output formats like JSON and CSV. Holds the panorama
 * and canvas geometry needed to locate the label within its street-level image, and who to credit for that image.
 *
 * @param labelId Unique identifier for the label
 * @param panoId Identifier of the panorama the label was placed on
 * @param labelType Label type name (e.g. "CurbRamp")
 * @param validationCounts Number of agree, disagree, and unsure validations the label received
 * @param panoWidth Panorama width in pixels, if known
 * @param panoHeight Panorama height in pixels, if known
 * @param panoXY Where the label sits within the panorama
 * @param canvasSize Size of the canvas the label was placed on
 * @param canvasXY Where the label sits on the canvas
 * @param pov Viewport heading, pitch, and zoom when the label was placed
 * @param cameraHeading Camera heading of the panorama
 * @param cameraPitch Camera pitch of the panorama
 * @param cameraRoll Camera roll of the panorama, if known
 * @param source Imagery provider the panorama came from (e.g. gsv, mapillary)
 * @param copyright Who to credit for the panorama, if the provider names someone
 * @param license License recorded for the panorama, which only Panoramax states per picture
 */
case class LabelCVMetadata(
    labelId: Int,
    panoId: String,
    labelType: String,
    validationCounts: ValidationResultCounts,
    panoWidth: Option[Int],
    panoHeight: Option[Int],
    panoXY: LocationXY,
    canvasSize: Dimensions,
    canvasXY: LocationXY,
    pov: POV,
    cameraHeading: Double,
    cameraPitch: Double,
    cameraRoll: Option[Double],
    source: PanoSource,
    copyright: Option[String],
    license: Option[String]
) extends StreamingApiType {

  override def toJson: JsValue = LabelCVMetadata.toJson(this)

  override def toCsvRow: String = LabelCVMetadata.toCsvRow(this)
}

object LabelCVMetadata extends ApiFields[LabelCVMetadata] {
  import ApiFields.field

  override val fields: Seq[ApiField[LabelCVMetadata]] = Seq(
    field("label_id")(_.labelId),
    field("pano_id")(_.panoId),
    field("label_type")(_.labelType),
    field("agree_count")(_.validationCounts.agreeCount),
    field("disagree_count")(_.validationCounts.disagreeCount),
    field("unsure_count")(_.validationCounts.unsureCount),
    field("pano_width")(_.panoWidth),
    field("pano_height")(_.panoHeight),
    field("pano_x")(_.panoXY.x),
    field("pano_y")(_.panoXY.y),
    field("canvas_width")(_.canvasSize.width),
    field("canvas_height")(_.canvasSize.height),
    field("canvas_x")(_.canvasXY.x),
    field("canvas_y")(_.canvasXY.y),
    field("zoom")(_.pov.zoom),
    field("heading")(_.pov.heading),
    field("pitch")(_.pov.pitch),
    field("camera_heading")(_.cameraHeading),
    field("camera_pitch")(_.cameraPitch),
    field("camera_roll")(_.cameraRoll),
    field("source")(_.source),
    field("copyright")(_.copyright),
    // Mapillary's license is the same for every picture, so it is never stored and has to be filled in here.
    field("license")(metadata => ImageryAttribution.licenseId(metadata.source, metadata.license))
  )

  given writes: Writes[LabelCVMetadata] = (metadata: LabelCVMetadata) => toJson(metadata)
}
