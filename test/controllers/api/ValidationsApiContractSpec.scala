package controllers.api

import org.apache.pekko.stream.Materializer
import org.scalatestplus.play.guice.GuiceOneAppPerSuite
import play.api.Application
import play.api.inject.guice.GuiceApplicationBuilder
import models.api.ValidationFiltersForApi
import models.utils.MyPostgresProfile.api.*
import models.validation.LabelValidationTable
import play.api.libs.json.{JsNull, JsObject}
import play.api.test.Helpers.*
import play.api.test.FakeRequest
import util.{RolledBackDb, SidewalkSpec}

/**
 * Locks the response contract of GET /v3/api/validations after the validation_option enum migration (#4263):
 * a JSON array whose objects carry snake_case keys including a STRING `validation_result` ("Agree"/"Disagree"/"Unsure")
 * with no `validation_result_string`, plus 400 INVALID_PARAMETER for an unknown validationResult or a shapefile
 * filetype. Asserts shape, not data values.
 *
 * Boots the real application (real Slick/PostGIS) and exercises the route end to end. The endpoint is a
 * `UserAwareAction` (no auth needed) and makes no external WS calls on the request path. The eager scheduling actors
 * are disabled so they don't fire background DB/WS work during the test.
 *
 * Requires a Postgres+PostGIS database (via DATABASE_URL / DATABASE_USER / DATABASE_PASSWORD env, as in dev/CI).
 */
class ValidationsApiContractSpec extends SidewalkSpec with GuiceOneAppPerSuite with RolledBackDb {

  override def fakeApplication(): Application =
    GuiceApplicationBuilder()
      .disable[modules.ActorModule] // No eager background actors during tests (nothing else injects their ActorRefs).
      .build()

  // File-streamed responses (chunked JSON) need a real Materializer to consume; the test default is NoMaterializer,
  // which only works for strict bodies like JSON.
  given mat: Materializer = app.materializer

  private val validResults = Set("Agree", "Disagree", "Unsure")

  "GET /v3/api/validations" should {
    "leave out the votes of an account an admin has excluded" in {
      // The validator with the fewest votes, so excluding them inside the transaction stays cheap.
      val validator = run(sql"""
        SELECT label_validation.user_id
        FROM label_validation
        INNER JOIN user_stat ON label_validation.user_id = user_stat.user_id
        WHERE user_stat.excluded = FALSE
        GROUP BY label_validation.user_id
        ORDER BY COUNT(*), label_validation.user_id
        LIMIT 1""".as[String].headOption)
      assume(validator.isDefined, "no votes in this database")
      val filters    = ValidationFiltersForApi(userId = validator)
      val theirVotes = app.injector.instanceOf[LabelValidationTable].getValidationsForApi(filters).length

      val (before, after) = runRolledBack(for {
        before <- theirVotes.result
        _      <- sqlu"UPDATE user_stat SET excluded = TRUE WHERE user_id = ${validator.get}"
        after  <- theirVotes.result
      } yield (before, after))
      before must be > 0
      after mustBe 0
    }

    "return 200 with a JSON array of validation objects using snake_case keys" in {
      val resp = route(app, FakeRequest(GET, "/v3/api/validations")).get
      status(resp) mustBe OK
      contentType(resp) mustBe Some("application/json")

      val arr = contentAsJson(resp).as[Seq[JsObject]]

      // Only assert the per-element contract when the DB actually has validations; an empty DB yields an empty array.
      arr.headOption.foreach { v =>
        (v \ "label_validation_id").asOpt[Int] mustBe defined
        (v \ "label_id").asOpt[Int] mustBe defined
        (v \ "label_type").asOpt[String] mustBe defined
        (v \ "validated_label_type").asOpt[String] mustBe defined
        (v \ "user_id").asOpt[String] mustBe defined

        // #4263: validation_result is now a STRING enum value, and validation_result_string was removed.
        validResults must contain((v \ "validation_result").as[String])
        (v \ "validation_result_string").toOption mustBe None

        // Sanity-check that snake_case (not camelCase) keys are emitted.
        (v \ "labelValidationId").toOption mustBe None
        (v \ "validationResult").toOption mustBe None

        // Severity/tag changes are records of the Label Edits API, not fields of a validation (#2575).
        (v \ "old_severity").toOption mustBe None
        (v \ "new_tags").toOption mustBe None
      }
    }

    "filter without error for a valid validationResult and keep the array contract" in {
      val resp = route(app, FakeRequest(GET, "/v3/api/validations?validationResult=Agree")).get
      status(resp) mustBe OK
      val arr = contentAsJson(resp).as[Seq[JsObject]]
      arr.foreach { v => (v \ "validation_result").as[String] mustBe "Agree" }
    }

    "return 400 INVALID_PARAMETER (parameter=validationResult) for an unknown validationResult" in {
      val resp = route(app, FakeRequest(GET, "/v3/api/validations?validationResult=Banana")).get
      status(resp) mustBe BAD_REQUEST
      (contentAsJson(resp) \ "parameter").as[String] mustBe "validationResult"
    }

    "return 400 INVALID_PARAMETER (parameter=filetype) for an unsupported shapefile filetype" in {
      val resp = route(app, FakeRequest(GET, "/v3/api/validations?filetype=shapefile")).get
      status(resp) mustBe BAD_REQUEST
      (contentAsJson(resp) \ "parameter").as[String] mustBe "filetype"
    }

    "filter by a valid source (validation interface) and return only that source (#3928)" in {
      val resp = route(app, FakeRequest(GET, "/v3/api/validations?source=Validate")).get
      status(resp) mustBe OK
      val arr = contentAsJson(resp).as[Seq[JsObject]]
      arr.foreach { v => (v \ "source").as[String] mustBe "Validate" }
    }

    "return 400 INVALID_PARAMETER (parameter=source) for an unknown source (#3928)" in {
      val resp = route(app, FakeRequest(GET, "/v3/api/validations?source=NotARealInterface")).get
      status(resp) mustBe BAD_REQUEST
      (contentAsJson(resp) \ "parameter").as[String] mustBe "source"
    }

    "name the model behind a validation saved with an AI assessment, and none on the others (#5056)" in {
      val anchor = run(
        sql"""SELECT label_validation.label_validation_id, label_validation.label_id
              FROM label_validation
              WHERE NOT EXISTS (
                SELECT 1
                FROM label_ai_assessment
                WHERE label_ai_assessment.label_validation_id = label_validation.label_validation_id
              )
              ORDER BY label_validation.label_validation_id DESC
              LIMIT 1""".as[(Int, Int)].headOption
      )
      assume(anchor.isDefined, "no validation without an AI assessment in this schema; needs a seeded DB")
      val (validationId, labelId) = anchor.get

      // The request has its own connection, so the assessment is committed, then deleted by id.
      val assessmentId = run(
        sql"""INSERT INTO label_ai_assessment
                  (label_id, label_type, validation_result, validation_accuracy, validation_confidence, api_version,
                   validator_model_id, validator_training_date, validator_revision, timestamp, label_validation_id,
                   ai_image_source)
              SELECT label_validation.label_id, label_validation.label_type, label_validation.validation_result,
                     0.95, 0.88, 'spec-5056', 'spec-validator', '2025-01-26T00:00:00Z', 'rev-validator', now(),
                     label_validation.label_validation_id, 'download'
              FROM label_validation
              WHERE label_validation.label_validation_id = $validationId
              RETURNING label_ai_assessment_id""".as[Int].head
      )

      try {
        val resp = route(app, FakeRequest(GET, s"/v3/api/validations?labelId=$labelId")).get
        status(resp) mustBe OK
        val votes = contentAsJson(resp).as[Seq[JsObject]]

        val vote = votes.find(v => (v \ "label_validation_id").as[Int] == validationId).value
        (vote \ "validator_model_id").as[String] mustBe "spec-validator"
        (vote \ "validator_training_date").as[String] mustBe "2025-01-26T00:00:00Z"
        (vote \ "validator_revision").as[String] mustBe "rev-validator"

        // A person's vote carries the three keys too, each null.
        votes.filter(v => (v \ "validator_type").as[String] == "Human" && v != vote).foreach { v =>
          (v \ "validator_model_id").get mustBe JsNull
          (v \ "validator_training_date").get mustBe JsNull
          (v \ "validator_revision").get mustBe JsNull
        }
        votes.map(v => (v \ "label_validation_id").as[Int]).distinct.size mustBe votes.size
      } finally {
        val _ = run(sqlu"DELETE FROM label_ai_assessment WHERE label_ai_assessment_id = $assessmentId")
      }
    }
  }
}
