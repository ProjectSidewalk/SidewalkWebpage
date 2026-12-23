package models.api

import models.label.LabelSource
import models.pano.PanoSource
import org.scalatest.funsuite.AnyFunSuite
import org.scalatest.matchers.should.Matchers
import play.api.libs.json.{JsNull, JsObject, Json}

import java.time.OffsetDateTime

/**
 * Pure (no DB, no app boot) contract test for the `/v3/api/labelClusters` GeoJSON field names.
 *
 * Guards the v3 naming convention (#3871): all output field names are snake_case. The compiler cannot see a JSON key
 * casing regression, so this locks it — `regionId`/`regionName` previously leaked into the GeoJSON properties while
 * every other key (and the CSV header) was snake_case.
 */
class LabelClustersApiModelsSpec extends AnyFunSuite with Matchers {

  /** A fully-populated cluster (no nested raw labels) so every property key is present to inspect. */
  private def sampleCluster: LabelClusterForApi = LabelClusterForApi(
    labelClusterId = 1,
    labelType = "CurbRamp",
    streetEdgeId = 10,
    intersectionId = Some(7),
    osmWayId = 100L,
    regionId = 5,
    regionName = "Downtown",
    avgImageCaptureDate = None,
    avgLabelDate = None,
    medianSeverity = Some(3),
    agreeCount = 2,
    disagreeCount = 1,
    unsureCount = 0,
    clusterSize = 3,
    aiLabelCount = 1,
    humanLabelCount = 2,
    labelIds = Seq(1, 2, 3),
    userIds = Seq("u1", "u2"),
    tagCounts = Map("missing tactile warning" -> 2),
    labels = None,
    avgLatitude = 47.6,
    avgLongitude = -122.3
  )

  test("region fields are snake_case (region_id/region_name), not camelCase") {
    val props = (sampleCluster.toJson \ "properties").as[JsObject]

    (props \ "region_id").as[Int] shouldBe 5
    (props \ "region_name").as[String] shouldBe "Downtown"
    (props \ "regionId").toOption shouldBe None
    (props \ "regionName").toOption shouldBe None
  }

  test("every GeoJSON property key is snake_case (no uppercase letters)") {
    val props     = (sampleCluster.toJson \ "properties").as[JsObject]
    val offenders = props.keys.filter(k => k != k.toLowerCase)
    offenders shouldBe empty
  }

  /** A raw in-cluster label; panoSource is optional because the cluster query LEFT JOINs pano_data. */
  private def sampleRawLabel(
      panoSource: Option[PanoSource],
      labelSource: LabelSource = LabelSource.Human
  ): RawLabelInClusterDataForApi =
    RawLabelInClusterDataForApi(
      labelId = 8, userId = "u1", labelSource = labelSource, panoId = "abc123", panoSource = panoSource,
      severity = Some(2), timeCreated = OffsetDateTime.parse("2023-08-16T23:47:25Z"), latitude = 47.6,
      longitude = -122.3, correct = Some(true), imageCaptureDate = None
    )

  test("a cluster counts the AI's labels apart from people's, in GeoJSON and CSV (#5056)") {
    val props = (sampleCluster.toJson \ "properties").as[JsObject]
    (props \ "ai_label_count").as[Int] shouldBe 1
    (props \ "human_label_count").as[Int] shouldBe 2

    val header = LabelClusterForApi.csvHeader.split(",")
    val row    = sampleCluster.toCsvRow.split(",", -1)
    row(header.indexOf("ai_label_count")) shouldBe "1"
    row(header.indexOf("human_label_count")) shouldBe "2"
  }

  test("a member label says who placed it, in JSON and in its own CSV file (#5056)") {
    (Json.toJson(sampleRawLabel(None, LabelSource.Ai)) \ "label_source").as[String] shouldBe "ai"
    (Json.toJson(sampleRawLabel(None)) \ "label_source").as[String] shouldBe "human"

    val header = RawLabelInClusterDataForApi.InCluster.csvHeader.split(",")
    val row = RawLabelInClusterDataForApi.InCluster.toCsvRow((1, sampleRawLabel(None, LabelSource.Ai))).split(",", -1)
    row(header.indexOf("label_source")) shouldBe "ai"
  }

  test("raw label JSON carries snake_case pano_source, null when the provider is unknown") {
    val withSource = Json.toJson(sampleRawLabel(Some(PanoSource.Gsv))).as[JsObject]
    (withSource \ "pano_source").as[String] shouldBe "gsv"
    (withSource \ "panoSource").toOption shouldBe None

    val withoutSource = Json.toJson(sampleRawLabel(None)).as[JsObject]
    (withoutSource \ "pano_source").get shouldBe JsNull
  }

  test("raw label CSV rows keep the pano_source column position, empty when the provider is unknown") {
    val header        = RawLabelInClusterDataForApi.InCluster.csvHeader.split(",")
    val panoSourceIdx = header.indexOf("pano_source")
    panoSourceIdx should be > 0

    val withSource =
      RawLabelInClusterDataForApi.InCluster.toCsvRow((1, sampleRawLabel(Some(PanoSource.Gsv)))).split(",", -1)
    withSource(panoSourceIdx) shouldBe "gsv"

    val withoutSource = RawLabelInClusterDataForApi.InCluster.toCsvRow((1, sampleRawLabel(None))).split(",", -1)
    withoutSource(panoSourceIdx) shouldBe ""
    // The row must keep the same column count as the header even with the field empty.
    withoutSource.length shouldBe header.length
  }
}
