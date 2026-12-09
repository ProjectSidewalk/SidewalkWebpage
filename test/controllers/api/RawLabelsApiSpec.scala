package controllers.api

import org.apache.pekko.stream.Materializer
import org.scalatestplus.play.guice.GuiceOneAppPerSuite
import play.api.Application
import play.api.inject.guice.GuiceApplicationBuilder
import play.api.test.Helpers.*
import models.utils.MyPostgresProfile.api.given
import play.api.test.FakeRequest
import util.{ApiVisibleLabels, RolledBackDb, SidewalkSpec}

/**
 * Locks the response contract of GET /v3/api/rawLabels: GeoJSON FeatureCollection by default, a snake_case CSV header
 * for filetype=csv, the severity/validationStatus/tags/labelType filter parameters (valid shapes return 200; invalid
 * values return 400 INVALID_PARAMETER naming the offending parameter), and the download filename contract. Asserts
 * shape, not data values.
 *
 * Boots the real application (real Slick/PostGIS) and exercises the route end to end. The endpoint is a
 * `UserAwareAction` (no auth needed) and makes no external WS calls on the request path. The eager scheduling actors
 * are disabled so they don't fire background DB/WS work during the test.
 *
 * Requires a Postgres+PostGIS database (via DATABASE_URL / DATABASE_USER / DATABASE_PASSWORD env, as in dev/CI).
 */
class RawLabelsApiSpec extends SidewalkSpec with GuiceOneAppPerSuite with RolledBackDb {

  override def fakeApplication(): Application =
    GuiceApplicationBuilder()
      .disable[modules.ActorModule] // No eager background actors during tests (nothing else injects their ActorRefs).
      .build()

  // File-streamed responses (chunked GeoJSON/CSV) need a real Materializer to consume; the test default is
  // NoMaterializer, which only works for strict bodies like JSON.
  given mat: Materializer = app.materializer

  // A tiny near-empty bbox keeps the streamed body cheap regardless of how much data the connected DB holds.
  private val tinyBbox = "bbox=0,0,0.001,0.001"

  private val apiVisiblePositionedLabels = ApiVisibleLabels.positionedFromWhere

  // Roughly 100 m across.
  private def bboxAround(lng: Double, lat: Double): String =
    s"bbox=${lng - 0.0005},${lat - 0.0005},${lng + 0.0005},${lat + 0.0005}"

  "GET /v3/api/rawLabels" should {
    "return 200 GeoJSON FeatureCollection by default" in {
      val resp = route(app, FakeRequest(GET, s"/v3/api/rawLabels?$tinyBbox")).get
      status(resp) mustBe OK
      contentType(resp) mustBe Some("application/json")

      val json = contentAsJson(resp)
      (json \ "type").as[String] mustBe "FeatureCollection"
      (json \ "features").asOpt[Seq[play.api.libs.json.JsObject]] mustBe defined
    }

    "return CSV with the documented snake_case header when filetype=csv" in {
      val resp = route(app, FakeRequest(GET, s"/v3/api/rawLabels?$tinyBbox&filetype=csv")).get
      status(resp) mustBe OK
      contentType(resp) mustBe Some("text/csv")

      val body = contentAsString(resp)
      // Header from LabelDataForApi.csvHeader; assert snake_case field names are present and camelCase absent.
      body must include(
        "label_id,user_id,label_source,pano_id,pano_source,label_type,severity,tags,description,time_created," +
          "high_quality_user,street_edge_id,osm_way_id,region_id,region_name,street_side,centerline_offset_m,correct," +
          "agree_count,disagree_count,unsure_count,validations,comments," +
          "ai_label.model_id,ai_label.model_training_date,ai_label.confidence,ai_label.api_version," +
          "ai_assessment.validation_result,ai_assessment.validation_confidence,ai_assessment.validation_accuracy," +
          "ai_assessment.validator_model_id,ai_assessment.validator_training_date,ai_assessment.validator_revision," +
          "ai_assessment.tagger_model_id,ai_assessment.tagger_training_date,ai_assessment.tagger_revision," +
          "ai_assessment.tags_confidence,ai_assessment.api_version,ai_assessment.assessed_at," +
          "audit_task_id,mission_id,image_capture_date,heading,pitch,zoom,canvas_x,canvas_y," +
          "canvas_width,canvas_height,pano_x,pano_y,pano_width,pano_height,camera_heading,camera_pitch," +
          "camera_roll,pano_url,latitude,longitude"
      )
      body must not include "labelId"
      body must not include "streetEdgeId"
      body must not include "neighborhood"
    }

    "carry street_side and centerline_offset_m on a real feature, consistent with each other (#2886)" in {
      // The row converter is positional, so only a feature read from the DB proves the two columns land in the right
      // fields. Needs a positioned label to build a bbox around; an empty schema cancels rather than passes.
      val anchor = run(
        sql"""SELECT label.label_id, label_point.lng, label_point.lat
              #$apiVisiblePositionedLabels
              ORDER BY label.label_id DESC
              LIMIT 1""".as[(Int, Double, Double)].headOption
      )
      assume(anchor.isDefined, "no API-visible positioned labels in this schema; needs a seeded DB")
      val (_, lng, lat) = anchor.get
      val bbox          = bboxAround(lng, lat)

      val resp = route(app, FakeRequest(GET, s"/v3/api/rawLabels?$bbox")).get
      status(resp) mustBe OK
      val features = (contentAsJson(resp) \ "features").as[Seq[play.api.libs.json.JsObject]]
      features must not be empty
      features.foreach { feature =>
        val props  = (feature \ "properties").as[play.api.libs.json.JsObject]
        val side   = (props \ "street_side").asOpt[String]
        val offset = (props \ "centerline_offset_m").asOpt[Double]
        (props \ "street_side").toOption mustBe defined
        (props \ "centerline_offset_m").toOption mustBe defined
        side.foreach(_ must (be("left") or be("right")))
        // The side is the offset with a 1 m floor: left is >= 1, right is <= -1, and inside the floor there is none.
        (side, offset) match {
          case (Some("left"), Some(m))  => m must be >= 1.0
          case (Some("right"), Some(m)) => m must be <= -1.0
          case (None, Some(m))          => m.abs must be < 1.0
          case (None, None)             => succeed
          case other                    => fail(s"side without an offset: $other")
        }
      }
    }

    "mark each vote in validations as Human or AI (#4319)" in {
      // Pick a label with an AI vote so both values get tested.
      val anchor = run(
        sql"""SELECT label.label_id, label_point.lng, label_point.lat
              #$apiVisiblePositionedLabels
                AND EXISTS (
                  SELECT 1
                  FROM label_validation
                  INNER JOIN sidewalk_login.user_role ON label_validation.user_id = user_role.user_id
                  INNER JOIN user_stat ON label_validation.user_id = user_stat.user_id
                  WHERE label_validation.label_id = label.label_id
                    AND user_role.role = 'AI'
                    AND user_stat.excluded = FALSE
                )
              ORDER BY label.label_id DESC
              LIMIT 1""".as[(Int, Double, Double)].headOption
      )
      assume(anchor.isDefined, "no API-visible label with an AI validation in this schema; needs a seeded DB")
      val (labelId, lng, lat) = anchor.get

      val rawResp = route(app, FakeRequest(GET, s"/v3/api/rawLabels?${bboxAround(lng, lat)}")).get
      status(rawResp) mustBe OK
      val features = (contentAsJson(rawResp) \ "features").as[Seq[play.api.libs.json.JsObject]].map(_ \ "properties")

      // The list should add up to the counts.
      features.foreach { props =>
        val results =
          (props \ "validations").as[Seq[play.api.libs.json.JsObject]].map(v => (v \ "validation").as[String])
        results.count(_ == "Agree") mustBe (props \ "agree_count").as[Int]
        results.count(_ == "Disagree") mustBe (props \ "disagree_count").as[Int]
        results.count(_ == "Unsure") mustBe (props \ "unsure_count").as[Int]
      }

      val feature = features.find(props => (props \ "label_id").as[Int] == labelId)
      feature mustBe defined
      val fromRawLabels = (feature.get \ "validations")
        .as[Seq[play.api.libs.json.JsObject]]
        .map(v => ((v \ "user_id").as[String], (v \ "validation").as[String], (v \ "validator_type").as[String]))
      fromRawLabels.map(_._3) must contain("AI")

      // /validations also includes excluded users' votes, so check for a subset.
      val valResp = route(app, FakeRequest(GET, s"/v3/api/validations?labelId=$labelId")).get
      status(valResp) mustBe OK
      val fromValidations = contentAsJson(valResp)
        .as[Seq[play.api.libs.json.JsObject]]
        .map(v => ((v \ "user_id").as[String], (v \ "validation_result").as[String], (v \ "validator_type").as[String]))
      fromRawLabels.diff(fromValidations) mustBe empty
    }

    "list each label's validator comments by user_id, oldest first (#5849)" in {
      val anchor = run(
        sql"""SELECT label.label_id, label_point.lng, label_point.lat
              #$apiVisiblePositionedLabels
                AND EXISTS (
                  SELECT 1
                  FROM validation_task_comment
                  WHERE validation_task_comment.label_id = label.label_id
                    AND validation_task_comment.label_type = label.label_type
                )
              ORDER BY label.label_id DESC
              LIMIT 1""".as[(Int, Double, Double)].headOption
      )
      assume(anchor.isDefined, "no API-visible label with a validator comment in this schema; needs a seeded DB")
      val (labelId, lng, lat) = anchor.get
      val expected            = run(
        sql"""SELECT validation_task_comment.user_id, validation_task_comment.comment
              FROM validation_task_comment
              INNER JOIN label ON validation_task_comment.label_id = label.label_id
                  AND validation_task_comment.label_type = label.label_type
              WHERE validation_task_comment.label_id = $labelId
                -- The same commenters as the votes in validations: not the labeler, not excluded.
                AND validation_task_comment.user_id <> label.user_id
                AND NOT EXISTS (
                  SELECT 1 FROM user_stat
                  WHERE user_stat.user_id = validation_task_comment.user_id AND user_stat.excluded
                )
              ORDER BY validation_task_comment.timestamp""".as[(String, String)]
      )

      val resp = route(app, FakeRequest(GET, s"/v3/api/rawLabels?${bboxAround(lng, lat)}")).get
      status(resp) mustBe OK
      val features = (contentAsJson(resp) \ "features").as[Seq[play.api.libs.json.JsObject]].map(_ \ "properties")
      // Every label carries the list, empty when it has no comments.
      features.foreach(props => (props \ "comments").validate[Seq[play.api.libs.json.JsObject]].isSuccess mustBe true)

      val feature = features.find(props => (props \ "label_id").as[Int] == labelId)
      feature mustBe defined
      val comments = (feature.get \ "comments").as[Seq[play.api.libs.json.JsObject]]
      comments.map(c => ((c \ "user_id").as[String], (c \ "comment").as[String])) mustBe expected
      comments.foreach(c => (c \ "username").toOption mustBe None)
      // A commenter's vote is one of the label's counted votes, with the same value.
      val votes = (feature.get \ "validations")
        .as[Seq[play.api.libs.json.JsObject]]
        .map(v => ((v \ "user_id").as[String], (v \ "validation").as[String]))
      comments
        .flatMap(c => (c \ "validation").asOpt[String].map(vote => ((c \ "user_id").as[String], vote)))
        .foreach(votes must contain(_))
    }

    "say who placed every label, and keep only that source when labelSource asks (#5056)" in {
      val anchor = run(
        sql"""SELECT label.label_id, label_point.lng, label_point.lat
              #$apiVisiblePositionedLabels
              ORDER BY label.label_id DESC
              LIMIT 1""".as[(Int, Double, Double)].headOption
      )
      assume(anchor.isDefined, "no API-visible positioned labels in this schema; needs a seeded DB")
      val (_, lng, lat) = anchor.get

      def sourcesFor(labelSource: String): Seq[String] = {
        val resp = route(app, FakeRequest(GET, s"/v3/api/rawLabels?${bboxAround(lng, lat)}$labelSource")).get
        status(resp) mustBe OK
        (contentAsJson(resp) \ "features").as[Seq[play.api.libs.json.JsObject]].map { feature =>
          // Both keys are there on every label, null where the label has none.
          (feature \ "properties" \ "ai_label").toOption mustBe defined
          (feature \ "properties" \ "ai_assessment").toOption mustBe defined
          (feature \ "properties" \ "label_source").as[String]
        }
      }

      val everyone = sourcesFor("")
      everyone must not be empty
      everyone.toSet.subsetOf(Set("human", "ai")) mustBe true
      sourcesFor("&labelSource=all") mustBe everyone
      sourcesFor("&labelSource=ai") mustBe everyone.filter(_ == "ai")
      sourcesFor("&labelSource=human") mustBe everyone.filter(_ == "human")
    }

    "report an AI assessment, leaving its per-tag scores out unless includeTagsConfidence asks (#5056)" in {
      val anchor = run(
        sql"""SELECT label.label_id, label_point.lng, label_point.lat
              #$apiVisiblePositionedLabels
                AND NOT EXISTS (SELECT 1 FROM label_ai_assessment WHERE label_ai_assessment.label_id = label.label_id)
              ORDER BY label.label_id DESC
              LIMIT 1""".as[(Int, Double, Double)].headOption
      )
      assume(anchor.isDefined, "no API-visible label without an AI assessment in this schema; needs a seeded DB")
      val (labelId, lng, lat) = anchor.get

      // A small database (CI's) holds no assessment, so the test adds one. The request runs on a connection of its
      // own, so the row has to be committed, and is deleted by id whatever happens.
      val assessmentId = run(
        sql"""INSERT INTO label_ai_assessment
                  (label_id, label_type, validation_result, validation_accuracy, validation_confidence,
                   tags_confidence, api_version, validator_model_id, validator_training_date, timestamp,
                   ai_image_source)
              SELECT label.label_id, label.label_type, 'Agree', 0.95, 0.88,
                     '[{"tag": "narrow", "confidence": 0.12}]'::jsonb, 'spec-5056', 'spec-validator',
                     '2025-01-26T00:00:00Z', now(), 'download'
              FROM label
              WHERE label.label_id = $labelId
              RETURNING label_ai_assessment_id""".as[Int].head
      )

      def assessmentWith(param: String): play.api.libs.json.JsValue = {
        val resp = route(app, FakeRequest(GET, s"/v3/api/rawLabels?${bboxAround(lng, lat)}$param")).get
        status(resp) mustBe OK
        val features = (contentAsJson(resp) \ "features").as[Seq[play.api.libs.json.JsObject]]
        val feature  = features.find(f => (f \ "properties" \ "label_id").as[Int] == labelId).value
        (feature \ "properties" \ "ai_assessment").get
      }

      try {
        val byDefault = assessmentWith("")
        (byDefault \ "validation_result").as[String] mustBe "Agree"
        (byDefault \ "validation_confidence").as[Double] mustBe 0.88
        (byDefault \ "validation_accuracy").as[Double] mustBe 0.95
        (byDefault \ "validator_model_id").as[String] mustBe "spec-validator"
        (byDefault \ "validator_training_date").as[String] mustBe "2025-01-26T00:00:00Z"
        (byDefault \ "tags_confidence").get mustBe play.api.libs.json.JsNull

        (assessmentWith("&includeTagsConfidence=true") \ "tags_confidence").get mustBe
          play.api.libs.json.Json.arr(play.api.libs.json.Json.obj("tag" -> "narrow", "confidence" -> 0.12))
      } finally {
        val _ = run(sqlu"DELETE FROM label_ai_assessment WHERE label_ai_assessment_id = $assessmentId")
      }
    }

    "reject a labelSource that names no source with 400 (parameter=labelSource)" in {
      val resp = route(app, FakeRequest(GET, s"/v3/api/rawLabels?$tinyBbox&labelSource=robot")).get
      status(resp) mustBe BAD_REQUEST
      (contentAsJson(resp) \ "parameter").as[String] mustBe "labelSource"
    }

    "return 400 INVALID_PARAMETER for a malformed bbox" in {
      val resp = route(app, FakeRequest(GET, "/v3/api/rawLabels?bbox=not-a-bbox")).get
      status(resp) mustBe BAD_REQUEST
      (contentAsJson(resp) \ "parameter").as[String] mustBe "bbox"
    }

    "accept a severity set including the none token" in {
      val resp = route(app, FakeRequest(GET, s"/v3/api/rawLabels?$tinyBbox&severity=1,none")).get
      status(resp) mustBe OK
      (contentAsJson(resp) \ "type").as[String] mustBe "FeatureCollection"
    }

    "accept multiple validationStatus values including unsure" in {
      val url  = s"/v3/api/rawLabels?$tinyBbox&validationStatus=validated_correct,unsure,unvalidated"
      val resp = route(app, FakeRequest(GET, url)).get
      status(resp) mustBe OK
      (contentAsJson(resp) \ "type").as[String] mustBe "FeatureCollection"
    }

    "accept both scoped and unscoped tags entries, one per repeated parameter" in {
      val url  = s"/v3/api/rawLabels?$tinyBbox&tags=CurbRamp:narrow&tags=uneven surface"
      val resp = route(app, FakeRequest(GET, url)).get
      status(resp) mustBe OK
      (contentAsJson(resp) \ "type").as[String] mustBe "FeatureCollection"
    }

    "take a tag containing a comma as one tag rather than splitting it" in {
      // Real Signal tag. Tag values are validated against the city's tags, so the 200 is meaningful: split on the
      // comma, the entry would become two names the vocabulary doesn't contain, and the request would 400.
      val url  = s"/v3/api/rawLabels?$tinyBbox&tags=Signal:yellow box, accessibility features not visible"
      val resp = route(app, FakeRequest(GET, url)).get
      status(resp) mustBe OK
      (contentAsJson(resp) \ "type").as[String] mustBe "FeatureCollection"
    }

    "still accept an older comma-joined tags value whose pieces name real tags" in {
      val resp = route(app, FakeRequest(GET, s"/v3/api/rawLabels?$tinyBbox&tags=CurbRamp:narrow,uneven surface")).get
      status(resp) mustBe OK
      (contentAsJson(resp) \ "type").as[String] mustBe "FeatureCollection"
    }

    "reject an out-of-range severity value with 400 (parameter=severity)" in {
      val resp = route(app, FakeRequest(GET, "/v3/api/rawLabels?severity=5")).get
      status(resp) mustBe BAD_REQUEST
      (contentAsJson(resp) \ "parameter").as[String] mustBe "severity"
    }

    "reject a non-numeric severity value with 400 (parameter=severity)" in {
      val resp = route(app, FakeRequest(GET, "/v3/api/rawLabels?severity=abc")).get
      status(resp) mustBe BAD_REQUEST
      (contentAsJson(resp) \ "parameter").as[String] mustBe "severity"
    }

    "reject severity combined with minSeverity with 400 (parameter=severity)" in {
      val resp = route(app, FakeRequest(GET, "/v3/api/rawLabels?severity=1&minSeverity=2")).get
      status(resp) mustBe BAD_REQUEST
      (contentAsJson(resp) \ "parameter").as[String] mustBe "severity"
    }

    "reject a validationStatus list containing an unknown token with 400 (parameter=validationStatus)" in {
      val resp = route(app, FakeRequest(GET, "/v3/api/rawLabels?validationStatus=validated_correct,bogus")).get
      status(resp) mustBe BAD_REQUEST
      (contentAsJson(resp) \ "parameter").as[String] mustBe "validationStatus"
    }

    "reject an unknown labelType with 400 (parameter=labelType)" in {
      val resp = route(app, FakeRequest(GET, "/v3/api/rawLabels?labelType=NotAType")).get
      status(resp) mustBe BAD_REQUEST
      (contentAsJson(resp) \ "parameter").as[String] mustBe "labelType"
    }

    "reject a scoped tags entry with a missing tag with 400 (parameter=tags)" in {
      val resp = route(app, FakeRequest(GET, "/v3/api/rawLabels?tags=CurbRamp:")).get
      status(resp) mustBe BAD_REQUEST
      (contentAsJson(resp) \ "parameter").as[String] mustBe "tags"
    }

    "reject an empty tags occurrence with 400 (parameter=tags)" in {
      val resp = route(app, FakeRequest(GET, "/v3/api/rawLabels?tags=narrow&tags=")).get
      status(resp) mustBe BAD_REQUEST
      (contentAsJson(resp) \ "parameter").as[String] mustBe "tags"
    }

    "reject a tag the city does not have with 400 (parameter=tags)" in {
      val resp = route(app, FakeRequest(GET, "/v3/api/rawLabels?tags=definitely-not-a-real-tag")).get
      status(resp) mustBe BAD_REQUEST
      (contentAsJson(resp) \ "parameter").as[String] mustBe "tags"
    }

    "reject a tag scoped to a label type that does not carry it with 400 (parameter=tags)" in {
      // APS is a Signal tag; scoping it to CurbRamp would otherwise silently drop every CurbRamp label.
      val resp = route(app, FakeRequest(GET, "/v3/api/rawLabels?tags=CurbRamp:APS")).get
      status(resp) mustBe BAD_REQUEST
      (contentAsJson(resp) \ "parameter").as[String] mustBe "tags"
    }

    "name the GeoJSON download with a .geojson extension and no colons" in {
      val resp        = route(app, FakeRequest(GET, s"/v3/api/rawLabels?$tinyBbox")).get
      val disposition = header(CONTENT_DISPOSITION, resp).value
      disposition must include(".geojson")
      disposition must not include ":"
    }

    "honor inline=true for CSV output" in {
      val resp = route(app, FakeRequest(GET, s"/v3/api/rawLabels?$tinyBbox&filetype=csv&inline=true")).get
      status(resp) mustBe OK
      header(CONTENT_DISPOSITION, resp).value must startWith("inline")
    }
  }
}
