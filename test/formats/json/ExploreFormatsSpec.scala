package formats.json

import formats.json.ExploreFormats.{given, *}
import models.audit.{AuditTask, CoveredRange}
import models.label.{LabelPointTable, LabelType}
import org.scalatest.funsuite.AnyFunSuite
import org.scalatest.matchers.should.Matchers
import play.api.libs.json.Json

import java.time.OffsetDateTime

/**
 * Pure (no DB, no app boot) contract tests for the explore submission formats touched by #4451.
 *
 * Pins two contracts the compiler cannot check: the client's `audited_distance_m` field parses into
 * `TaskSubmission.auditedDistanceM` (the value the server now derives free-exploration street completion from), and
 * the `AuditTask` writer carries every column — a hand-built functional writer whose field list silently drifts when
 * a column is added to the case class but not to the writer.
 */
class ExploreFormatsSpec extends AnyFunSuite with Matchers {

  private val taskSubmissionJson =
    """{
      |  "street_edge_id": 42,
      |  "task_start": "2026-07-19T10:00:00Z",
      |  "audit_task_id": 7,
      |  "completed": false,
      |  "current_lat": 40.89,
      |  "current_lng": -74.02,
      |  "start_point_reversed": false,
      |  "last_priority_update_time": "2026-07-19T10:00:00Z",
      |  "request_updated_street_priority": false,
      |  "covered_ranges": [[0, 123.4]]
      |}""".stripMargin

  test("TaskSubmission parses covered_ranges") {
    val sub = Json.parse(taskSubmissionJson).as[TaskSubmission]
    sub.streetEdgeId shouldBe 42
    sub.coveredRanges shouldBe Some(Seq(CoveredRange(0d, 123.4d)))
  }

  test("TaskSubmission tolerates missing covered_ranges (older clients)") {
    val withoutCoverage = Json.parse(taskSubmissionJson).as[play.api.libs.json.JsObject] - "covered_ranges"
    withoutCoverage.as[TaskSubmission].coveredRanges shouldBe None
  }

  private val labelPointJson = Json.obj(
    "pano_x"        -> 8000,
    "pano_y"        -> 4000,
    "canvas_x"      -> 360,
    "canvas_y"      -> 202,
    "canvas_width"  -> 720,
    "canvas_height" -> 405,
    "heading"       -> 100.5,
    "pitch"         -> -10.0,
    "zoom"          -> 1
  )

  test("LabelPointSubmission parses the frame the click was made in (#5085)") {
    val sub = labelPointJson.as[LabelPointSubmission]
    (sub.canvasWidth, sub.canvasHeight) shouldBe ((720, 405))
  }

  test("LabelPointSubmission defaults a missing frame to the boxed 720x480 (pre-#5085 clients)") {
    val sub = (labelPointJson - "canvas_width" - "canvas_height").as[LabelPointSubmission]
    (sub.canvasWidth, sub.canvasHeight) shouldBe ((LabelPointTable.canvasWidth, LabelPointTable.canvasHeight))
  }

  test("LabelPointSubmission rejects a non-positive frame") {
    (labelPointJson + ("canvas_height" -> Json.toJson(0))).validate[LabelPointSubmission].isError shouldBe true
  }

  private val labelJson = Json.obj(
    "pano_id"            -> "some-pano",
    "pano_source"        -> "gsv",
    "label_type"         -> "Obstacle",
    "deleted"            -> false,
    "tag_ids"            -> Json.arr(),
    "label_point"        -> labelPointJson,
    "temporary_label_id" -> 1,
    "tutorial"           -> false
  )

  test("LabelSubmission parses label_type into a LabelType") {
    labelJson.as[LabelSubmission].labelType shouldBe LabelType.Obstacle
  }

  test("LabelSubmission rejects a label_type that isn't a label type's exact name") {
    for (bad <- Seq(Json.toJson("NotAType"), Json.toJson("obstacle"), Json.toJson(3))) {
      withClue(s"$bad: ") { (labelJson + ("label_type" -> bad)).validate[LabelSubmission].isError shouldBe true }
    }
  }

  test("AuditTask serializes audited_distance_m and start_offset_m in snake_case") {
    val now  = OffsetDateTime.parse("2026-07-19T10:00:00Z")
    val task = AuditTask(1, None, "user-1", 42, now, now, completed = false, 40.89, -74.02, startPointReversed = false,
      Some(9), None, lowQuality = false, incomplete = false, stale = false, auditedDistanceM = Some(12.3),
      startOffsetM = Some(16.1))

    val json = Json.toJson(task)
    (json \ "audit_task_id").as[Int] shouldBe 1
    (json \ "street_edge_id").as[Int] shouldBe 42
    (json \ "completed").as[Boolean] shouldBe false
    (json \ "audited_distance_m").as[Double] shouldBe 12.3
    (json \ "start_offset_m").as[Double] shouldBe 16.1
  }

  test("AuditTask omits the nullable distance fields when absent") {
    val now  = OffsetDateTime.parse("2026-07-19T10:00:00Z")
    val task = AuditTask(1, None, "user-1", 42, now, now, completed = false, 40.89, -74.02, startPointReversed = false,
      Some(9), None, lowQuality = false, incomplete = false, stale = false, auditedDistanceM = None)

    val json = Json.toJson(task)
    (json \ "audited_distance_m").toOption shouldBe None
    (json \ "start_offset_m").toOption shouldBe None
  }

  private val aiPanoJson = Json.obj(
    "pano_id"        -> "ai-pano",
    "source"         -> "gsv",
    "capture_date"   -> "2025-06",
    "width"          -> 8192,
    "height"         -> 4096,
    "lat"            -> 40.89,
    "lng"            -> -74.02,
    "camera_heading" -> 180.0,
    "links"          -> Json.arr(),
    "history"        -> Json.arr()
  )

  private val aiSubmissionJson = Json.obj(
    "label_type"          -> "CurbRamp",
    "model_id"            -> "test-model",
    "model_training_date" -> "01-15-2026",
    "api_version"         -> "1.0",
    "pano"                -> aiPanoJson,
    "labels"              -> Json.arr(Json.obj("pano_x" -> 4096, "pano_y" -> 2048, "confidence" -> 0.9))
  )

  test("AiLabelsSubmission reads a missing overwrite as None and a given one as Some (#5382)") {
    aiSubmissionJson.as[AiLabelsSubmission].overwrite shouldBe None
    (aiSubmissionJson + ("overwrite" -> Json.toJson(true))).as[AiLabelsSubmission].overwrite shouldBe Some(true)
  }

  test("AiLabelsSubmission rejects a non-boolean overwrite") {
    (aiSubmissionJson + ("overwrite" -> Json.toJson("yes"))).validate[AiLabelsSubmission].isError shouldBe true
  }

  test("AiLabelsSubmission with labels refuses a pano missing what places them; without labels it doesn't (#4808)") {
    val panoWithoutLat = aiSubmissionJson + ("pano" -> (aiPanoJson - "lat"))
    panoWithoutLat.validate[AiLabelsSubmission].isError shouldBe true
    (panoWithoutLat + ("labels" -> Json.arr())).validate[AiLabelsSubmission].isSuccess shouldBe true
  }

  test("LabelSubmission and the AI pano block accept real pano ids and refuse one that could leave the pano store") {
    val real               = Seq("some-pano", "1234567890", "CAoSLEFGMVFpcE5.x_y-z", "a" * 64)
    val bad                = Seq("", "../../etc/passwd", "a/b", "a\\b", ".hidden", "a b", "a" * 129)
    def aiWith(id: String) = aiSubmissionJson + ("pano" -> (aiPanoJson + ("pano_id" -> Json.toJson(id))))
    for (id <- real) withClue(s"$id: ") {
      (labelJson + ("pano_id" -> Json.toJson(id))).validate[LabelSubmission].isSuccess shouldBe true
      aiWith(id).validate[AiLabelsSubmission].isSuccess shouldBe true
    }
    for (id <- bad) withClue(s"$id: ") {
      (labelJson + ("pano_id" -> Json.toJson(id))).validate[LabelSubmission].isError shouldBe true
      aiWith(id).validate[AiLabelsSubmission].isError shouldBe true
    }
  }
}
