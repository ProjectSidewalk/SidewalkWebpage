package models.api

import models.label.StreetSide
import models.pano.PanoSource
import models.utils.AiTagConfidence
import org.scalatest.OptionValues
import org.scalatest.funsuite.AnyFunSuite
import org.scalatest.matchers.should.Matchers
import play.api.libs.json.{JsNull, JsObject}

import java.time.{OffsetDateTime, ZoneOffset}

/**
 * Pure (no DB, no app boot) contract tests for `/v3/api/rawLabels` output fields the compiler can't check.
 *
 * `pano_url` (#3853) is provider-aware: GSV gets Google's documented Maps URLs link (no API key, matching the in-app
 * `PanoInfoPopover.js` shape), Mapillary gets a web-app link, infra3d has no viewer so it is `null` / an empty CSV
 * column. `high_quality_user` (#5067) must reach both JSON and CSV, under the column its header names. `street_side` and
 * `centerline_offset_m` (#2886) are nullable and must round-trip as the enum's string / a JSON null.
 */
class LabelApiModelsSpec extends AnyFunSuite with Matchers with OptionValues {

  /** A label fixture parameterized by imagery provider and view angles; all other fields are arbitrary but valid. */
  private def sampleLabel(
      source: PanoSource,
      heading: Option[Double] = Some(94.3114318847656),
      pitch: Option[Double] = Some(-24.6774997711182),
      streetSide: Option[StreetSide] = Some(StreetSide.Left),
      centerlineOffsetM: Option[Double] = Some(4.25),
      comments: Seq[LabelCommentForApi] = Seq.empty,
      aiLabel: Option[AiLabelForApi] = None,
      aiAssessment: Option[AiAssessmentForApi] = None
  ): LabelDataForApi = LabelDataForApi(
    labelId = 8,
    userId = "user-uuid",
    panoId = "DsCvWstZYz9JL81V9NloOQ",
    panoSource = source,
    labelType = "CurbRamp",
    severity = Some(1),
    tags = List.empty,
    description = None,
    timeCreated = OffsetDateTime.of(2023, 8, 16, 0, 0, 0, 0, ZoneOffset.UTC),
    highQualityUser = true,
    streetEdgeId = 951,
    osmWayId = 11584845L,
    regionId = 1,
    regionName = "Teaneck",
    streetSide = streetSide,
    centerlineOffsetM = centerlineOffsetM,
    latitude = 40.8839912414551,
    longitude = -74.0243606567383,
    correct = Some(true),
    agreeCount = 2,
    disagreeCount = 0,
    unsureCount = 0,
    validations = Seq.empty,
    comments = comments,
    aiLabel = aiLabel,
    aiAssessment = aiAssessment,
    auditTaskId = Some(6),
    missionId = Some(3),
    imageCaptureDate = Some("2012-08"),
    heading = heading,
    pitch = pitch,
    zoom = Some(2.0),
    canvasX = Some(395),
    canvasY = Some(151),
    canvasWidth = Some(480),
    canvasHeight = Some(720),
    panoX = Some(1781),
    panoY = Some(3980),
    panoWidth = Some(13312),
    panoHeight = Some(6656),
    cameraHeading = Some(228.928619384766),
    cameraPitch = Some(-0.998329997062683),
    cameraRoll = Some(0.888324597068312)
  )

  test("GSV pano_url uses Google's documented Maps URLs format with label heading/pitch and no API key") {
    val url = sampleLabel(PanoSource.Gsv).panoUrl.value

    url shouldBe "https://www.google.com/maps/@?api=1&map_action=pano&pano=DsCvWstZYz9JL81V9NloOQ" +
      "&heading=94.3114318847656&pitch=-24.6774997711182"
    url should not include "key="
    url should not include "signature="
  }

  test("GSV pano_url defaults missing heading/pitch to 0.0") {
    val url = sampleLabel(PanoSource.Gsv, heading = None, pitch = None).panoUrl.value
    url should endWith("&heading=0.0&pitch=0.0")
  }

  test("Mapillary pano_url links to the Mapillary web app by pKey") {
    sampleLabel(PanoSource.Mapillary).panoUrl.value shouldBe
      "https://www.mapillary.com/app/?pKey=DsCvWstZYz9JL81V9NloOQ&focus=photo"
  }

  test("Panoramax pano_url links to the federated viewer's picture permalink at the label's heading/pitch") {
    sampleLabel(PanoSource.Panoramax).panoUrl.value shouldBe
      "https://api.panoramax.xyz/#focus=pic&pic=DsCvWstZYz9JL81V9NloOQ&xyz=94.31/-24.68/30"
  }

  test("infra3d has no shareable viewer URL (None)") {
    sampleLabel(PanoSource.Infra3d).panoUrl shouldBe None
  }

  test("GeoJSON properties carry pano_url for GSV and null for infra3d") {
    val gsvProps = (sampleLabel(PanoSource.Gsv).toJson \ "properties").as[JsObject]
    (gsvProps \ "pano_url").as[String] should startWith("https://www.google.com/maps/@?api=1")
    (gsvProps \ "image_url").toOption shouldBe None // renamed; old key must not leak

    val infraProps = (sampleLabel(PanoSource.Infra3d).toJson \ "properties").as[JsObject]
    (infraProps \ "pano_url").toOption.map(_.toString) shouldBe Some("null")
  }

  test("CSV row renders the GSV pano_url and an empty column for infra3d") {
    sampleLabel(PanoSource.Gsv).toCsvRow should include("https://www.google.com/maps/@?api=1")

    // pano_url is the antepenultimate column (followed by latitude,longitude); for infra3d it is empty.
    sampleLabel(PanoSource.Infra3d).toCsvRow should endWith(",,40.8839912414551,-74.0243606567383")
  }

  test("high_quality_user reaches GeoJSON properties and the CSV column its header names") {
    val label = sampleLabel(PanoSource.Gsv)
    (label.toJson \ "properties" \ "high_quality_user").as[Boolean] shouldBe true

    val columnIndex = LabelDataForApi.csvHeader.trim.split(",").indexOf("high_quality_user")
    columnIndex should be >= 0
    label.toCsvRow.split(",", -1)(columnIndex) shouldBe "true"
  }

  test("street_side and centerline_offset_m reach GeoJSON properties and their CSV columns, null when unset") {
    val header      = LabelDataForApi.csvHeader.trim.split(",")
    val sideIndex   = header.indexOf("street_side")
    val offsetIndex = header.indexOf("centerline_offset_m")
    sideIndex should be >= 0
    offsetIndex should be >= 0

    val sided = sampleLabel(PanoSource.Gsv)
    (sided.toJson \ "properties" \ "street_side").as[String] shouldBe "left"
    (sided.toJson \ "properties" \ "centerline_offset_m").as[Double] shouldBe 4.25
    sided.toCsvRow.split(",", -1)(sideIndex) shouldBe "left"
    sided.toCsvRow.split(",", -1)(offsetIndex) shouldBe "4.25"

    // Within the floor: the offset is still reported, the side is not.
    val nearLine = sampleLabel(PanoSource.Gsv, streetSide = None, centerlineOffsetM = Some(-0.4))
    (nearLine.toJson \ "properties" \ "street_side").toOption.map(_.toString) shouldBe Some("null")
    (nearLine.toJson \ "properties" \ "centerline_offset_m").as[Double] shouldBe -0.4
    nearLine.toCsvRow.split(",", -1)(sideIndex) shouldBe ""

    val unpositioned = sampleLabel(PanoSource.Gsv, streetSide = None, centerlineOffsetM = None)
    (unpositioned.toJson \ "properties" \ "centerline_offset_m").toOption.map(_.toString) shouldBe Some("null")
    unpositioned.toCsvRow.split(",", -1)(offsetIndex) shouldBe ""
  }

  /**
   * Splits one CSV row on commas outside quotes, unescaping doubled quotes (RFC 4180), so a test reads a cell the way a
   * CSV reader would rather than trusting the writer's own helpers.
   *
   * @param row One CSV line.
   * @return Its cells, unquoted.
   */
  private def parseCsvRow(row: String): Seq[String] = {
    val cells    = scala.collection.mutable.ArrayBuffer.empty[String]
    val cell     = StringBuilder()
    var inQuotes = false
    var i        = 0
    while (i < row.length) {
      val c = row.charAt(i)
      if (inQuotes && c == '"' && i + 1 < row.length && row.charAt(i + 1) == '"') { cell += '"'; i += 1 }
      else if (c == '"') inQuotes = !inQuotes
      else if (c == ',' && !inQuotes) { cells += cell.toString; cell.clear() }
      else cell += c
      i += 1
    }
    (cells :+ cell.toString).toSeq
  }

  test("comments reach GeoJSON as an array and CSV as one JSON-string column, empty as []") {
    val text    = "not a curb ramp, \"driveway\"\nsee the next pano"
    val comment = LabelCommentForApi(
      "u-1",
      text,
      Some("driveway"),
      None,
      OffsetDateTime.of(2026, 10, 27, 17, 0, 0, 0, ZoneOffset.UTC)
    )
    val label = sampleLabel(PanoSource.Gsv, comments = Seq(comment))

    val fromJson = (label.toJson \ "properties" \ "comments").as[Seq[JsObject]]
    fromJson.map(c => (c \ "user_id").as[String]) shouldBe Seq("u-1")

    val header      = LabelDataForApi.csvHeader.trim.split(",")
    val columnIndex = header.indexOf("comments")
    header(columnIndex - 1) shouldBe "validations"
    // The newline is JSON-escaped, so the row stays on one line.
    label.toCsvRow should not include "\n"
    val cell = parseCsvRow(label.toCsvRow)(columnIndex)
    (play.api.libs.json.Json.parse(cell) \ 0 \ "comment").as[String] shouldBe text

    (sampleLabel(PanoSource.Gsv).toJson \ "properties" \ "comments").as[Seq[JsObject]] shouldBe empty
    parseCsvRow(sampleLabel(PanoSource.Gsv).toCsvRow)(columnIndex) shouldBe "[]"
  }

  private val trainedOn = OffsetDateTime.of(2025, 8, 21, 0, 0, 0, 0, ZoneOffset.UTC)

  private val sampleAiLabel = AiLabelForApi("rampnet-model@606a11956743", trainedOn, 0.93, "1.0.0")

  private val sampleAiAssessment = AiAssessmentForApi(
    validationResult = "Agree",
    validationConfidence = 0.88,
    validationAccuracy = 0.95,
    validatorModelId = "sidewalk-validator-ai-curbramp",
    validatorTrainingDate = trainedOn,
    validatorRevision = None,
    taggerModelId = Some("validated-dino-cls-b-curbramp-tags-best"),
    taggerTrainingDate = Some(trainedOn),
    taggerRevision = None,
    tagsConfidence = Some(Seq(AiTagConfidence("narrow", 0.12), AiTagConfidence("steep", 0.7))),
    apiVersion = "1.0.0",
    assessedAt = OffsetDateTime.of(2026, 9, 25, 17, 42, 15, 0, ZoneOffset.UTC)
  )

  test("label_source is ai exactly when the label has an AI model behind it (#5056)") {
    val byPerson = (sampleLabel(PanoSource.Gsv).toJson \ "properties").as[JsObject]
    val byAi     = (sampleLabel(PanoSource.Gsv, aiLabel = Some(sampleAiLabel)).toJson \ "properties").as[JsObject]
    (byPerson \ "label_source").as[String] shouldBe "human"
    (byAi \ "label_source").as[String] shouldBe "ai"
    // Being assessed by the AI validator doesn't make a person's label the AI's.
    val assessed = sampleLabel(PanoSource.Gsv, aiAssessment = Some(sampleAiAssessment))
    (assessed.toJson \ "properties" \ "label_source").as[String] shouldBe "human"
  }

  test("ai_label and ai_assessment are objects in GeoJSON, filled when the label has them (#5056)") {
    val label = sampleLabel(PanoSource.Gsv, aiLabel = Some(sampleAiLabel), aiAssessment = Some(sampleAiAssessment))
    val props = (label.toJson \ "properties").as[JsObject]

    (props \ "ai_label" \ "model_id").as[String] shouldBe "rampnet-model@606a11956743"
    (props \ "ai_label" \ "model_training_date").as[String] shouldBe "2025-08-21T00:00:00Z"
    (props \ "ai_label" \ "confidence").as[Double] shouldBe 0.93
    (props \ "ai_label" \ "api_version").as[String] shouldBe "1.0.0"

    val assessment = (props \ "ai_assessment").as[JsObject]
    assessment.keys shouldBe Set(
      "validation_result", "validation_confidence", "validation_accuracy", "validator_model_id",
      "validator_training_date", "validator_revision", "tagger_model_id", "tagger_training_date", "tagger_revision",
      "tags_confidence", "api_version", "assessed_at"
    )
    (assessment \ "validation_result").as[String] shouldBe "Agree"
    (assessment \ "validation_accuracy").as[Double] shouldBe 0.95
    (assessment \ "validator_revision").get shouldBe JsNull
    (assessment \ "tags_confidence" \ 1 \ "tag").as[String] shouldBe "steep"
    (assessment \ "tags_confidence" \ 1 \ "confidence").as[Double] shouldBe 0.7
    (assessment \ "assessed_at").as[String] shouldBe "2026-09-25T17:42:15Z"
  }

  test("a reader that skips the AI joins cannot also filter by label source, which reads one of them") {
    an[IllegalArgumentException] should be thrownBy
      RawLabelFiltersForApi(labelSource = models.label.LabelSource.Ai, aiProvenance = false)
    noException should be thrownBy RawLabelFiltersForApi(aiProvenance = false)
  }

  test("ai_label and ai_assessment are each null on a label that has none, not an object of nulls (#5056)") {
    val props = (sampleLabel(PanoSource.Gsv).toJson \ "properties").as[JsObject]
    (props \ "ai_label").get shouldBe JsNull
    (props \ "ai_assessment").get shouldBe JsNull

    val assessedOnly = sampleLabel(PanoSource.Gsv, aiAssessment = Some(sampleAiAssessment))
    (assessedOnly.toJson \ "properties" \ "ai_label").get shouldBe JsNull
    (assessedOnly.toJson \ "properties" \ "ai_assessment" \ "validation_result").as[String] shouldBe "Agree"
  }

  test("each AI field is its own CSV column, named by its JSON path and empty when unset (#5056)") {
    val header = LabelDataForApi.csvHeader.trim.split(",").toSeq
    header should contain allOf ("label_source", "ai_label.model_id", "ai_label.confidence",
      "ai_assessment.validation_result", "ai_assessment.validation_confidence", "ai_assessment.tags_confidence")

    val label = sampleLabel(PanoSource.Gsv, aiLabel = Some(sampleAiLabel), aiAssessment = Some(sampleAiAssessment))
    val cells = parseCsvRow(label.toCsvRow)
    cells.size shouldBe header.size
    cells(header.indexOf("label_source")) shouldBe "ai"
    cells(header.indexOf("ai_label.confidence")) shouldBe "0.93"
    cells(header.indexOf("ai_assessment.validation_result")) shouldBe "Agree"
    cells(header.indexOf("ai_assessment.validator_revision")) shouldBe ""
    cells(header.indexOf("ai_assessment.tags_confidence")) shouldBe
      """[{"tag":"narrow","confidence":0.12},{"tag":"steep","confidence":0.7}]"""

    val plain = parseCsvRow(sampleLabel(PanoSource.Gsv).toCsvRow)
    plain.size shouldBe header.size
    plain(header.indexOf("label_source")) shouldBe "human"
    header.filter(name => name.startsWith("ai_label.") || name.startsWith("ai_assessment.")).foreach { name =>
      withClue(s"$name: ")(plain(header.indexOf(name)) shouldBe "")
    }
  }
}
