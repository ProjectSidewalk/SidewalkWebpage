package models.api

import models.label.{Dimensions, LabelType, LocationXY, POV}
import models.pano.PanoSource
import models.user.LabelTypeStat
import models.validation.ValidationResultCounts
import org.scalatest.funsuite.AnyFunSuite
import org.scalatest.matchers.should.Matchers
import play.api.libs.json.{JsNull, JsObject}

/**
 * Pure (no DB, no app boot) serialization contract tests for the API DTOs moved out of `*Table.scala` files in #3885.
 *
 * These lock the JSON shape and the CSV header/row alignment so the move (and the switch to inline serialization)
 * stays byte-for-byte compatible with the previous `ApiFormats` free-function output.
 */
class UserStatsApiModelsSpec extends AnyFunSuite with Matchers {

  /** Every label type mapped to a distinct stat block so column ordering regressions are visible. */
  private def sampleStatsByLabelType: Map[String, LabelTypeStat] = Map(
    LabelType.CurbRamp.name       -> LabelTypeStat(10, 1, 2, 7),
    LabelType.NoCurbRamp.name     -> LabelTypeStat(11, 1, 2, 8),
    LabelType.Obstacle.name       -> LabelTypeStat(12, 1, 2, 9),
    LabelType.SurfaceProblem.name -> LabelTypeStat(13, 1, 2, 10),
    LabelType.NoSidewalk.name     -> LabelTypeStat(14, 1, 2, 11),
    LabelType.Crosswalk.name      -> LabelTypeStat(15, 1, 2, 12),
    LabelType.Signal.name         -> LabelTypeStat(16, 1, 2, 13),
    LabelType.Occlusion.name      -> LabelTypeStat(17, 1, 2, 14),
    LabelType.Other.name          -> LabelTypeStat(18, 1, 2, 15)
  )

  private def sampleUserStat: UserStatForApi = UserStatForApi(
    userId = "user-1", isAi = false, labels = 100, metersExplored = 1234.5, labelsPerMeter = Some(0.081),
    highQuality = true, highQualityManual = None, labelAccuracy = Some(0.95), validatedLabels = 50,
    validationsReceived = 60, labelsValidatedCorrect = 40, labelsValidatedIncorrect = 10, labelsNotValidated = 50,
    validationsGiven = 20, dissentingValidationsGiven = 2, agreeValidationsGiven = 15, disagreeValidationsGiven = 3,
    unsureValidationsGiven = 2, validationsGraded = 16, validationsMatched = 12, validatorReliability = Some(0.7),
    statsByLabelType = sampleStatsByLabelType
  )

  test("UserStatForApi derives validation_agreement from the graded and matched counts") {
    (sampleUserStat.toJson \ "validation_agreement").as[Double] shouldBe 0.75
    val ungraded = sampleUserStat.copy(validationsGraded = 0, validationsMatched = 0, validatorReliability = None)
    (ungraded.toJson \ "validation_agreement").get shouldBe JsNull
    (ungraded.toJson \ "validator_reliability").get shouldBe JsNull
  }

  test("UserStatForApi JSON uses snake_case keys and a nested per-label-type breakdown") {
    val json = sampleUserStat.toJson

    (json \ "user_id").as[String] shouldBe "user-1"
    (json \ "meters_explored").as[Double] shouldBe 1234.5
    (json \ "high_quality_manual").asOpt[Boolean] shouldBe None // None serializes as JSON null, key present
    json.keys.filter(k => k != k.toLowerCase) shouldBe empty

    val byType = (json \ "stats_by_label_type").as[JsObject]
    byType.keys should contain allOf ("CurbRamp", "NoCurbRamp", "Crosswalk", "Signal", "Occlusion")
    (byType \ "CurbRamp" \ "validated_correct").as[Int] shouldBe 1
    (byType \ "CurbRamp" \ "not_validated").as[Int] shouldBe 7
  }

  test("UserStatForApi CSV columns are the JSON field paths, and every row fills all of them") {
    val header     = UserStatForApi.csvHeader.split(",", -1)
    val headerCols = header.length
    val cols       = sampleUserStat.toCsvRow.split(",", -1)
    cols.length shouldBe headerCols

    header.head shouldBe "user_id"
    header should contain("stats_by_label_type.CurbRamp.validated_correct")
    cols(0) shouldBe "user-1"
    cols(header.indexOf("high_quality_manual")) shouldBe "" // highQualityManual = None
  }

  test("UserStatForApi marks the AI's account in JSON and CSV (#5056)") {
    (sampleUserStat.toJson \ "is_ai").as[Boolean] shouldBe false

    val ai       = sampleUserStat.copy(isAi = true)
    val isAiCell = UserStatForApi.csvHeader.split(",", -1).indexOf("is_ai")
    (ai.toJson \ "is_ai").as[Boolean] shouldBe true
    ai.toCsvRow.split(",", -1)(isAiCell) shouldBe "true"
  }

  private def sampleCVMetadata: LabelCVMetadata = LabelCVMetadata(
    labelId = 1,
    panoId = "pano-1",
    labelType = "NoCurbRamp",
    validationCounts = ValidationResultCounts(3, 1, 0),
    panoWidth = None,
    panoHeight = Some(8192),
    panoXY = LocationXY(100, 200),
    canvasSize = Dimensions(720, 480),
    canvasXY = LocationXY(50, 60),
    pov = POV(heading = 90.0, pitch = -10.0, zoom = 1.0),
    cameraHeading = 95.0,
    cameraPitch = 0.0,
    cameraRoll = None,
    source = PanoSource.Mapillary,
    copyright = Some("Jane Doe"),
    license = None
  )

  test("LabelCVMetadata JSON uses snake_case keys, with a null for each unset optional field") {
    val json = sampleCVMetadata.toJson

    (json \ "label_id").as[Int] shouldBe 1
    (json \ "pano_height").as[Int] shouldBe 8192
    (json \ "pano_width").get shouldBe JsNull
    (json \ "camera_roll").get shouldBe JsNull
    (json \ "source").as[String] shouldBe "mapillary"
    (json \ "copyright").as[String] shouldBe "Jane Doe"
    (json \ "license").as[String] shouldBe "CC-BY-SA-4.0" // Mapillary's, though the record holds none
    json.as[JsObject].keys.filter(k => k != k.toLowerCase) shouldBe empty
  }

  test("LabelCVMetadata CSV keeps the columns the cropper reads, in order, with a cell for each") {
    LabelCVMetadata.csvHeader shouldBe "label_id,pano_id,label_type,agree_count,disagree_count,unsure_count," +
      "pano_width,pano_height,pano_x,pano_y,canvas_width,canvas_height,canvas_x,canvas_y,zoom,heading,pitch," +
      "camera_heading,camera_pitch,camera_roll,source,copyright,license"

    sampleCVMetadata.toCsvRow shouldBe
      "1,pano-1,NoCurbRamp,3,1,0,,8192,100,200,720,480,50,60,1.0,90.0,-10.0,95.0,0.0,,mapillary,Jane Doe,CC-BY-SA-4.0"
  }
}
