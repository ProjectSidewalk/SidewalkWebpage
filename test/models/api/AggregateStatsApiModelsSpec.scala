package models.api

import org.scalatest.funsuite.AnyFunSuite
import org.scalatest.matchers.should.Matchers
import play.api.libs.json.JsObject

/**
 * Pure (no DB, no app boot) contract test for the `/v3/api/aggregateStats` JSON and CSV shapes.
 *
 * Locks the v3 snake_case naming convention (#3871) for both formats, which are serialized independently and so can
 * drift apart without the compiler noticing.
 */
class AggregateStatsApiModelsSpec extends AnyFunSuite with Matchers {

  private def sampleStats: AggregateStats = AggregateStats(
    kmExplored = 1000.5,
    kmExploredNoOverlap = 800.25,
    kmMapped = 700.75,
    totalLabels = 300,
    aiLabels = 30,
    tutorialLabels = 40,
    totalValidations = 250,
    aiValidations = 90,
    totalUsers = 60,
    numCities = 12,
    numCountries = 5,
    numLanguages = 8,
    // Inserted NoSidewalk-first (it sorts later in canonical order) so the ordering test can't pass on insertion order.
    byLabelType = Map("NoSidewalk" -> LabelTypeStats(100, 50, 45, 5), "CurbRamp" -> LabelTypeStats(200, 150, 140, 10))
  )

  test("JSON uses snake_case keys and nests per-label-type counts under by_label_type") {
    val json = sampleStats.toJson

    (json \ "status").toOption shouldBe None
    (json \ "km_explored").as[Double] shouldBe 1000.5
    (json \ "km_explored_no_overlap").as[Double] shouldBe 800.25
    (json \ "km_mapped").as[Double] shouldBe 700.75
    (json \ "total_labels").as[Int] shouldBe 300
    (json \ "ai_labels").as[Int] shouldBe 30
    (json \ "tutorial_labels").as[Int] shouldBe 40
    (json \ "total_validations").as[Int] shouldBe 250
    (json \ "ai_validations").as[Int] shouldBe 90
    (json \ "total_users").as[Int] shouldBe 60
    (json \ "num_cities").as[Int] shouldBe 12
    (json \ "num_countries").as[Int] shouldBe 5
    (json \ "num_languages").as[Int] shouldBe 8

    val curbRamp = json \ "by_label_type" \ "CurbRamp"
    (curbRamp \ "labels").as[Int] shouldBe 200
    (curbRamp \ "labels_validated").as[Int] shouldBe 150
    (curbRamp \ "labels_validated_agree").as[Int] shouldBe 140
    (curbRamp \ "labels_validated_disagree").as[Int] shouldBe 10
  }

  test("CSV keys are the dotted JSON path of the value they carry, under a metric,value header (#4320)") {
    AggregateStats.csvHeader shouldBe "metric,value"

    val rows = sampleStats.toCsvRows
    rows.head shouldBe "km_explored,1000.5"
    rows should contain("km_mapped,700.75")
    rows should contain("total_labels,300")
    rows should contain("ai_labels,30")
    rows should contain("ai_validations,90")
    rows should contain("total_users,60")
    rows should contain("num_countries,5")

    rows should contain("by_label_type.CurbRamp.labels,200")
    rows should contain("by_label_type.NoSidewalk.labels_validated_disagree,5")
  }

  test("per-label-type blocks are ordered by label type id in both formats") {
    (sampleStats.toJson \ "by_label_type").as[JsObject].fields.map(_._1) shouldBe Seq("CurbRamp", "NoSidewalk")

    val rows = sampleStats.toCsvRows
    rows.indexOf("by_label_type.CurbRamp.labels,200") should be <
      rows.indexOf("by_label_type.NoSidewalk.labels,100")
  }
}
