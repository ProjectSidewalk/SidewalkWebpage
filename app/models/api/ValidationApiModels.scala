/**
 * Models for the Project Sidewalk Validations API.
 *
 * This file contains the data structures used for API requests, responses, and error handling related to validations.
 */
package models.api

import models.label.LabelType
import models.label.LocationXY
import models.utils.CommonUtils.UiSource
import models.validation.ValidationOption
import play.api.libs.json.{JsObject, Json, JsonConfiguration, JsonNaming, OFormat}

import java.time.OffsetDateTime

/**
 * Represents filter criteria for the Validations API (v3).
 *
 * @param labelId Optional label ID to filter validations by the validated label
 * @param userId Optional user ID to filter validations by the user who performed the validation
 * @param validationResult Optional validation result to filter by (Agree, Disagree, or Unsure)
 * @param labelType Optional label type to filter by the type of the validated label
 * @param validationTimestamp Optional timestamp to filter validations by when they occurred (using startTimestamp)
 * @param source Optional validation interface (UiSource) to filter by, e.g. Validate, ValidateMobile, ExpertValidate
 */
case class ValidationFiltersForApi(
    labelId: Option[Int] = None,
    userId: Option[String] = None,
    validationResult: Option[ValidationOption] = None,
    labelType: Option[LabelType] = None,
    validationTimestamp: Option[OffsetDateTime] = None,
    source: Option[UiSource] = None
)

/** Shared by the Validations and Raw Labels APIs so both print the same `validator_type` values. */
object ValidatorType {
  def fromIsAi(isAi: Boolean): String = if (isAi) "AI" else "Human"
}

/**
 * Represents a label validation for the API.
 * Implements StreamingApiType to support streaming output formats like JSON and CSV.
 * Note: Validations do not include geographic coordinates - those are properties of the labels being validated.
 * A change to the label's severity or tags submitted with the vote is a separate record in the Label Edits API,
 * linked by `label_validation_id`.
 *
 * @param labelValidationId Unique identifier for the validation
 * @param labelId ID of the validated label
 * @param labelType Type of the validated label (e.g. "CurbRamp")
 * @param validationResult Result of the validation (Agree, Disagree, or Unsure)
 * @param userId ID of the user who performed the validation
 * @param validatorType Whether the validation was performed by a human or AI
 * @param validatorModelId The model that cast an AI vote; `None` on a person's vote
 * @param validatorTrainingDate When that model was trained
 * @param validatorRevision That model's exact version (a HuggingFace commit); `None` on older AI votes
 * @param missionId ID of the mission during which the validation was performed
 * @param canvasXY Canvas X/Y coordinates of the label when it was validated; can be None if label was offscreen
 * @param heading Pano heading when validation occurred
 * @param pitch Pano pitch when validation occurred
 * @param zoom Pano zoom level when validation occurred
 * @param canvasHeight Height of the canvas
 * @param canvasWidth Width of the canvas
 * @param startTimestamp When the validation was started
 * @param endTimestamp When the validation was completed
 * @param source Source of the validation
 * @param validatedLabelType The label's type when the vote was cast. Differs from labelType once the label's type has
 *                           been changed since (#3671), and such a vote no longer counts toward the label's totals
 */
case class ValidationDataForApi(
    labelValidationId: Int,
    labelId: Int,
    labelType: String,
    validatedLabelType: String,
    validationResult: ValidationOption,
    userId: String,
    validatorType: String,
    validatorModelId: Option[String],
    validatorTrainingDate: Option[OffsetDateTime],
    validatorRevision: Option[String],
    missionId: Int,
    canvasXY: Option[LocationXY],
    heading: Double,
    pitch: Double,
    zoom: Double,
    canvasHeight: Int,
    canvasWidth: Int,
    startTimestamp: OffsetDateTime,
    endTimestamp: OffsetDateTime,
    source: UiSource
) extends StreamingApiType {

  /**
   * Converts this ValidationDataForApi object to a JSON object.
   * Since validations don't have geographic coordinates, this returns a standard JSON object rather than GeoJSON.
   *
   * @return A JsObject containing the validation data
   */
  override def toJson: JsObject = ValidationDataForApi.toJson(this)

  override def toCsvRow: String = ValidationDataForApi.toCsvRow(this)
}

object ValidationDataForApi extends ApiFields[ValidationDataForApi] {
  import ApiFields.field

  override val fields: Seq[ApiField[ValidationDataForApi]] = Seq(
    field("label_validation_id")(_.labelValidationId),
    field("label_id")(_.labelId),
    field("label_type")(_.labelType),
    field("validated_label_type")(_.validatedLabelType),
    field("validation_result")(_.validationResult),
    field("user_id")(_.userId),
    field("validator_type")(_.validatorType),
    field("validator_model_id")(_.validatorModelId),
    field("validator_training_date")(_.validatorTrainingDate),
    field("validator_revision")(_.validatorRevision),
    field("mission_id")(_.missionId),
    field("canvas_x")(_.canvasXY.map(_.x)),
    field("canvas_y")(_.canvasXY.map(_.y)),
    field("heading")(_.heading),
    field("pitch")(_.pitch),
    field("zoom")(_.zoom),
    field("canvas_height")(_.canvasHeight),
    field("canvas_width")(_.canvasWidth),
    field("start_timestamp")(_.startTimestamp.toString),
    field("end_timestamp")(_.endTimestamp.toString),
    field("source")(_.source)
  )
}

/**
 * Represents a validation result type for API responses.
 *
 * @param name The string representation of the result ("Agree", "Disagree", "Unsure")
 * @param count Number of validations with this result in the database
 * @param countHuman Number of validations with this result performed by human users
 * @param countAi Number of validations with this result performed by AI
 */
case class ValidationResultTypeForApi(
    name: String,
    count: Int,
    countHuman: Int,
    countAi: Int
)

/**
 * Companion object for ValidationResultTypeForApi containing JSON formatter
 */
object ValidationResultTypeForApi {
  // snake_case JSON output per the v3 API convention (#3871).
  private given config: JsonConfiguration           = JsonConfiguration(JsonNaming.SnakeCase)
  given format: OFormat[ValidationResultTypeForApi] = Json.format[ValidationResultTypeForApi]
}
