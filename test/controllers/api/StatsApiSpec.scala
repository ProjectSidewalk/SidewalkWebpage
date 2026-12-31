package controllers.api

import models.label.{LabelType, RatingScale}
import models.utils.MyPostgresProfile.api.given
import org.apache.pekko.stream.Materializer
import org.scalatestplus.play.guice.GuiceOneAppPerSuite
import play.api.Application
import play.api.inject.guice.GuiceApplicationBuilder
import play.api.libs.json.{JsObject, JsValue}
import play.api.test.FakeRequest
import play.api.test.Helpers.*
import util.{RolledBackDb, SidewalkSpec}

/**
 * In-JVM functional tests for the stats endpoints' output contract. Boots the real app (no auth needed — these are
 * `UserAwareAction`) and asserts response shape, not data values, so it is robust to whatever the test DB contains.
 *
 * Locks the v3 naming convention (#3871): all JSON output field names are snake_case. `aggregateStats` was the lone
 * endpoint emitting camelCase keys (built to match the frontend aggregator); this guards the normalization.
 */
class StatsApiSpec extends SidewalkSpec with GuiceOneAppPerSuite with RolledBackDb {

  override def fakeApplication(): Application =
    GuiceApplicationBuilder().disable[modules.ActorModule].build()

  given mat: Materializer = app.materializer

  "GET /v3/api/aggregateStats" should {
    "return 200 JSON with snake_case top-level keys (not camelCase)" in {
      val resp = route(app, FakeRequest(GET, "/v3/api/aggregateStats")).get
      status(resp) mustBe OK
      contentType(resp) mustBe Some("application/json")

      val json = contentAsJson(resp)
      (json \ "status").toOption mustBe None
      (json \ "km_explored").asOpt[Double] mustBe defined
      (json \ "km_mapped").asOpt[Double] mustBe defined
      (json \ "total_labels").asOpt[Long] mustBe defined
      (json \ "ai_labels").asOpt[Long] mustBe defined
      (json \ "tutorial_labels").asOpt[Long] mustBe defined
      (json \ "ai_validations").asOpt[Long] mustBe defined
      (json \ "total_users").asOpt[Long] mustBe defined
      (json \ "num_cities").asOpt[Int] mustBe defined
      (json \ "by_label_type").asOpt[JsObject] mustBe defined

      // The pre-normalization camelCase keys must be gone.
      (json \ "kmExplored").toOption mustBe None
      (json \ "totalLabels").toOption mustBe None
      (json \ "byLabelType").toOption mustBe None
    }

    // The CSV export must expose total_users too (#3976) — field changes need coverage in every output format, not
    // just JSON, since the formats are serialized independently.
    "include a total_users row in the CSV export" in {
      val resp = route(app, FakeRequest(GET, "/v3/api/aggregateStats?filetype=csv")).get
      status(resp) mustBe OK
      val body = contentAsString(resp)
      body must include("metric,value")
      body.linesIterator.exists(_.startsWith("total_users,")) mustBe true
    }

    // Regression guard for #3981: the per-label-type breakdown must reconcile with the headline total. This held only
    // for overallStats before; aggregateStats derived the two from differently-filtered queries, so they drifted.
    // Data-independent: holds for any test DB.
    "report total_labels equal to the sum of by_label_type label counts" in {
      val json          = contentAsJson(route(app, FakeRequest(GET, "/v3/api/aggregateStats")).get)
      val totalLabels   = (json \ "total_labels").as[Long]
      val byLabelType   = (json \ "by_label_type").as[JsObject]
      val perTypeLabels = byLabelType.values.map { (lt: JsValue) => (lt \ "labels").as[Long] }.sum

      perTypeLabels mustBe totalLabels
    }
  }

  "GET /v3/api/overallStats" should {
    "return 200 JSON exposing the km-by-status and redundant-coverage fields (#3080)" in {
      val resp = route(app, FakeRequest(GET, "/v3/api/overallStats")).get
      status(resp) mustBe OK
      contentType(resp) mustBe Some("application/json")

      val json = contentAsJson(resp)
      (json \ "km_explored_multiple_users").asOpt[Double] mustBe defined
      (json \ "km_explored_single_user").asOpt[Double] mustBe defined
      (json \ "km_needs_reaudit").asOpt[Double] mustBe defined
      (json \ "km_explorable").asOpt[Double] mustBe defined
      (json \ "km_by_status" \ "open").asOpt[Double] mustBe defined
      (json \ "km_by_status" \ "no_imagery").asOpt[Double] mustBe defined
      (json \ "km_by_status" \ "closed").asOpt[Double] mustBe defined
      (json \ "km_by_status" \ "disabled").asOpt[Double] mustBe defined

      // #3080 ask #1 ("labels with at least one validation") is surfaced as the Overall rollup of has_a_validation.
      (json \ "validations" \ "combined" \ "Overall" \ "has_a_validation").asOpt[Long] mustBe defined
    }

    // Data-independent invariants: hold for any test DB contents.
    "reconcile single + multiple user km with no-overlap km, and alias km_explorable to km_by_status.open" in {
      val json       = contentAsJson(route(app, FakeRequest(GET, "/v3/api/overallStats")).get)
      val noOverlap  = (json \ "km_explored_no_overlap").as[Double]
      val multiple   = (json \ "km_explored_multiple_users").as[Double]
      val single     = (json \ "km_explored_single_user").as[Double]
      val explorable = (json \ "km_explorable").as[Double]
      val open       = (json \ "km_by_status" \ "open").as[Double]

      // single + multiple == no_overlap (single is derived as no_overlap − multiple), and multiple ≤ no_overlap.
      (single + multiple) mustBe (noOverlap +- 0.001)
      multiple must be <= (noOverlap + 0.001)
      // Streets needing re-audit (#4384) are a subset of the mapped ones, which are a subset of the open ones.
      val mapped       = (json \ "km_mapped").as[Double]
      val needsReaudit = (json \ "km_needs_reaudit").as[Double]
      needsReaudit must be >= 0.0
      needsReaudit must be <= (mapped + 0.001)
      mapped must be <= (explorable + 0.001)
      // Only open streets count as explored (#6092), so the auditable-now network bounds that too.
      noOverlap must be <= (explorable + 0.001)
      // km_explorable is an alias of the open bucket.
      explorable mustBe (open +- 0.001)
    }

    // Data-independent. Per-type columns are read back by position, so a wrong sum or stray rating stats means a
    // column landed in the wrong field.
    "report per-label-type counts that sum to the total, with no rating stats on unrated types" in {
      val labels = (contentAsJson(route(app, FakeRequest(GET, "/v3/api/overallStats")).get) \ "labels").as[JsObject]
      val byType = LabelType.ordered.map(lt => lt -> (labels \ lt.name).as[JsObject])

      byType.map { case (_, stats) => (stats \ "count").as[Int] }.sum mustBe (labels \ "count").as[Int]
      byType.filter(_._1.ratingScale == RatingScale.Unrated).foreach { case (_, stats) =>
        (stats \ "count_with_severity").asOpt[Int] mustBe None
        (stats \ "severity_mean").asOpt[Double] mustBe None
      }
    }

    "return 200 CSV containing the new km rows" in {
      val resp = route(app, FakeRequest(GET, "/v3/api/overallStats?filetype=csv")).get
      status(resp) mustBe OK
      val body = contentAsString(resp)
      // km_explorable is an alias of km_by_status.open, not a second flat km_open row.
      Seq(
        "km_explored_multiple_users", "km_explored_single_user", "km_mapped", "km_needs_reaudit", "km_explorable",
        "km_by_status.open", "km_by_status.no_imagery", "km_by_status.closed", "km_by_status.disabled"
      ).foreach(key => body must include(key))
    }
  }

  "GET /v3/api/userStats" should {
    // Data-independent. Per-type columns are read back by position, so a wrong sum means one landed in the wrong field.
    "report counts for every label type that sum to each user's totals" in {
      val rows = contentAsJson(route(app, FakeRequest(GET, "/v3/api/userStats")).get).as[Seq[JsObject]]
      rows.foreach { row =>
        val byType = (row \ "stats_by_label_type").as[JsObject]
        byType.keys mustBe LabelType.labelTypeNames
        def sumOf(field: String): Int = byType.values.map { (lt: JsValue) => (lt \ field).as[Int] }.sum
        sumOf("labels") mustBe (row \ "labels").as[Int]
        sumOf("validated_correct") mustBe (row \ "labels_validated_correct").as[Int]
        sumOf("validated_incorrect") mustBe (row \ "labels_validated_incorrect").as[Int]
        sumOf("not_validated") mustBe (row \ "labels_not_validated").as[Int]
      }
    }

    // Data-independent. Each filter alone, then all at once, since they change how Postgres runs the query.
    "return the same users a caller would get by filtering the full list" in {
      def rowsFor(params: String): Seq[JsObject] =
        contentAsJson(route(app, FakeRequest(GET, s"/v3/api/userStats?$params")).get).as[Seq[JsObject]]
      val filters: Seq[(String, JsObject => Boolean)] = Seq(
        "minLabels=10"           -> (row => (row \ "labels").as[Int] >= 10),
        "minMetersExplored=1000" -> (row => (row \ "meters_explored").as[Double] >= 1000),
        "highQualityOnly=true"   -> (row => (row \ "high_quality").as[Boolean]),
        "minAccuracy=0.9"        -> (row => (row \ "label_accuracy").asOpt[Double].exists(_ >= 0.9))
      )
      val everyone  = rowsFor("")
      val allAtOnce = (filters.map(_._1).mkString("&"), (row: JsObject) => filters.forall(_._2(row)))
      (filters :+ allAtOnce).foreach { case (params, passes) =>
        withClue(s"$params: ") { rowsFor(params).toSet mustBe everyone.filter(passes).toSet }
      }
    }

    // Data-independent: holds whether or not the nightly job has scored anyone in the connected schema.
    "report a validator reliability exactly when the user has graded validations" in {
      val rows = contentAsJson(route(app, FakeRequest(GET, "/v3/api/userStats")).get).as[Seq[JsObject]]
      rows.foreach { row =>
        val (graded, matched) = ((row \ "validations_graded").as[Int], (row \ "validations_matched").as[Int])
        matched must be <= graded
        (row \ "validator_reliability").asOpt[Double].isDefined mustBe graded > 0
        (row \ "validation_agreement").asOpt[Double] mustBe Option.when(graded > 0)(matched.toDouble / graded)
      }
    }

    "mark the AI's account with is_ai, and no one else's (#5056)" in {
      val aiUserIds = run(sql"SELECT user_id FROM sidewalk_login.user_role WHERE role = 'AI'".as[String]).toSet
      val rows      = contentAsJson(route(app, FakeRequest(GET, "/v3/api/userStats")).get).as[Seq[JsObject]]
      rows.foreach(row => (row \ "is_ai").as[Boolean] mustBe aiUserIds((row \ "user_id").as[String]))

      val csv = contentAsString(route(app, FakeRequest(GET, "/v3/api/userStats?filetype=csv")).get)
      csv.linesIterator.next() must startWith("user_id,is_ai,labels,")
    }

    "carry the reliability columns in the CSV" in {
      val csv    = contentAsString(route(app, FakeRequest(GET, "/v3/api/userStats?filetype=csv")).get)
      val header = csv.linesIterator.next().split(",")
      header must contain allOf (
        "validations_graded",
        "validations_matched",
        "validation_agreement",
        "validator_reliability"
      )
    }
  }

  "GET /v3/api/aggregateStatsByDay" should {
    "return 200 JSON with snake_case per-day rows sorted by date" in {
      val resp = route(app, FakeRequest(GET, "/v3/api/aggregateStatsByDay")).get
      status(resp) mustBe OK
      contentType(resp) mustBe Some("application/json")

      val json = contentAsJson(resp)
      (json \ "status").as[String] mustBe "OK"
      val data = (json \ "data").as[Seq[JsObject]]

      data.headOption.foreach { row =>
        (row \ "date").asOpt[String] mustBe defined
        (row \ "label_type").asOpt[String] mustBe defined
        (row \ "human_labels").asOpt[Long] mustBe defined
        (row \ "ai_labels").asOpt[Long] mustBe defined
        (row \ "human_validations_agree").asOpt[Long] mustBe defined
        (row \ "ai_validations_unsure").asOpt[Long] mustBe defined
      }
      val dates = data.map(row => (row \ "date").as[String])
      dates mustBe dates.sorted
    }

    // The requested window is sliced from the cached full-range rows (#4600), so the sliced result must equal the
    // matching subset of the unbounded result — inclusive of both endpoint days, with no dates outside the window.
    // Robust to an empty test DB: with no rows at all, any window must slice to empty (still a 200).
    "honor an inclusive startDate/endDate window consistently with the unbounded result" in {
      val allData = (contentAsJson(route(app, FakeRequest(GET, "/v3/api/aggregateStatsByDay")).get) \ "data")
        .as[Seq[JsObject]]

      // Pick a middle date so both bounds actually cut something when more than one day exists.
      val dates      = allData.map(row => (row \ "date").as[String]).distinct
      val windowDate = if (dates.nonEmpty) dates(dates.size / 2) else "2026-01-01"

      val windowed = (contentAsJson(
        route(app, FakeRequest(GET, s"/v3/api/aggregateStatsByDay?startDate=$windowDate&endDate=$windowDate")).get
      ) \ "data").as[Seq[JsObject]]

      windowed.map(row => (row \ "date").as[String]).distinct mustBe dates.filter(_ == windowDate)
      windowed mustBe allData.filter(row => (row \ "date").as[String] == windowDate)
    }

    "reject a malformed date with a 400" in {
      val resp = route(app, FakeRequest(GET, "/v3/api/aggregateStatsByDay?startDate=07-17-2026")).get
      status(resp) mustBe BAD_REQUEST
    }

    "reject startDate after endDate with a 400" in {
      val resp =
        route(app, FakeRequest(GET, "/v3/api/aggregateStatsByDay?startDate=2026-02-01&endDate=2026-01-01")).get
      status(resp) mustBe BAD_REQUEST
    }
  }
}
