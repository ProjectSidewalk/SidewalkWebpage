package controllers.api

import models.api.{
  DatasetCitation,
  DatasetLabelSummary,
  DatasetLicense,
  DatasetMetadataForApi,
  DatasetSummary,
  DatasetValidationSummary,
  DatasetVersions,
  ValidationFiltersForApi
}
import models.cluster.{ClusterTable, ClusteringSessionTable}
import models.label.LabelTable
import models.region.RegionTable
import models.street.StreetEdgeTable
import models.utils.{ConfigTable, LatLngBBox}
import models.utils.MyPostgresProfile.api.given
import models.validation.LabelValidationTable
import org.apache.pekko.stream.Materializer
import org.scalatestplus.play.guice.GuiceOneAppPerSuite
import play.api.Application
import play.api.cache.AsyncCacheApi
import play.api.i18n.{Lang, MessagesApi}
import play.api.inject.guice.GuiceApplicationBuilder
import play.api.libs.json.{JsObject, JsValue, Json}
import play.api.test.FakeRequest
import play.api.test.Helpers.*
import service.ApiService
import util.{ApiVisibleLabels, RolledBackDb, SidewalkSpec}

import java.time.OffsetDateTime
import scala.concurrent.Await

/** Contract tests for GET /v3/api/dataset (#5055), run against the connected database. */
class DatasetApiSpec extends SidewalkSpec with GuiceOneAppPerSuite with RolledBackDb {

  override def fakeApplication(): Application =
    GuiceApplicationBuilder().disable[modules.ActorModule].build()

  given mat: Materializer = app.materializer

  /** The endpoint's answer, read fresh: it keeps its numbers for a few minutes otherwise. */
  private def dataset: JsObject = {
    Await.result(app.injector.instanceOf[AsyncCacheApi].remove(ApiService.DatasetSummaryCacheKey), dbTimeout)
    val resp = route(app, FakeRequest(GET, "/v3/api/dataset")).get
    status(resp) mustBe OK
    contentType(resp) mustBe Some("application/json")
    contentAsJson(resp).as[JsObject]
  }

  private def records(endpoint: String): Seq[JsValue] = {
    val json = contentAsJson(route(app, FakeRequest(GET, s"/v3/api/$endpoint")).get)
    (json \ "features").asOpt[Seq[JsValue]].getOrElse(json.as[Seq[JsValue]])
  }

  private def served(endpoint: String): Int = records(endpoint).size

  private val readAt = OffsetDateTime.parse("2026-01-01T00:00:00Z")

  private def envelope(box: LatLngBBox): String =
    s"ST_MakeEnvelope(${box.minLng}, ${box.minLat}, ${box.maxLng}, ${box.maxLat}, 4326)"

  "GET /v3/api/dataset" should {
    "describe this city in snake_case, in the documented order" in {
      val json = dataset
      json.keys.toSeq mustBe Seq(
        "city_id", "city_name", "state_id", "state_name", "country_id", "country_name", "visibility", "launch_date",
        "bbox", "languages", "imagery_sources", "taxonomy_version", "labeling_protocol_version", "clustering",
        "record_counts", "temporal_coverage", "contributors", "data_as_of", "license", "citation", "docs_url"
      )
      (json \ "city_id").as[String] mustBe app.injector.instanceOf[service.ConfigService].getCityId
      (json \ "bbox").as[JsObject].keys.toSeq mustBe Seq("west", "south", "east", "north")
      (json \ "clustering").as[JsObject].keys.toSeq mustBe
        Seq("algorithm", "code_version", "thresholds_m", "latest_run")
      (json \ "languages").as[Seq[String]] must contain("en")
      (json \ "languages").as[Seq[String]] must not contain "en-US"
      (json \ "record_counts").as[JsObject].keys.toSeq mustBe Seq(
        "labels", "human_labels", "ai_labels", "validations", "human_validations", "ai_validations", "label_edits",
        "label_clusters", "streets", "regions"
      )
      (json \ "temporal_coverage").as[JsObject].keys.toSeq mustBe
        Seq("first_label", "last_label", "first_image_capture", "last_image_capture")
      (json \ "contributors" \ "labelers").as[JsObject].keys.toSeq mustBe Seq("human", "ai")
      (json \ "contributors" \ "validators").as[JsObject].keys.toSeq mustBe Seq("human", "ai")
      (json \ "data_as_of").as[OffsetDateTime].isAfter(OffsetDateTime.now.minusMinutes(5)) mustBe true
    }

    "name the city, state and country in the request's language, under ids that stay the same" in {
      val messagesApi = app.injector.instanceOf[MessagesApi]
      val english     = dataset
      val spanish     = contentAsJson(
        route(app, FakeRequest(GET, "/v3/api/dataset").withHeaders("Accept-Language" -> "es")).get
      )
      Seq("city_id", "state_id", "country_id").foreach(id => (spanish \ id).get mustBe (english \ id).get)

      val cityId    = (english \ "city_id").as[String]
      val countryId = (english \ "country_id").as[String]
      Seq("en" -> english, "es" -> spanish).foreach { (language, json) =>
        given Lang = Lang(language)
        (json \ "city_name").as[String] mustBe messagesApi(s"city.name.$cityId")
        (json \ "country_name").as[String] mustBe messagesApi(s"country.name.$countryId")
        (json \ "state_name").asOpt[String] mustBe
          (json \ "state_id").asOpt[String].map(stateId => messagesApi(s"state.name.$stateId"))
      }
    }

    "draw the box a padding past every open region and every labeled street, closed regions' included" in {
      val box = (dataset \ "bbox").as[Map[String, Double]]
      // A meter short of the padding, so rounding can't fail the street that sets the box's edge.
      val inner = LatLngBBox(minLat = box("south"), minLng = box("west"), maxLat = box("north"), maxLng = box("east"))
        .padded(1 - ApiService.DatasetBBoxPaddingMeters)
      // A label outside the city's map bounds is one no request without a filter gets, so its street doesn't count.
      val mapBounds = run(app.injector.instanceOf[ConfigTable].getCityMapParams).bounds
      val leftOut   = run(sql"""
        SELECT (SELECT COUNT(*)
                FROM region
                WHERE region.deleted = FALSE AND NOT ST_CoveredBy(region.geom, #${envelope(inner)})),
               (SELECT COUNT(*)
                FROM street_edge
                WHERE street_edge.street_edge_id IN (
                    SELECT label.street_edge_id #${ApiVisibleLabels.positionedFromWhere}
                        AND label_point.geom && #${envelope(mapBounds)}
                ) AND NOT ST_CoveredBy(street_edge.geom, #${envelope(inner)}))""".as[(Int, Int)].head)
      leftOut mustBe (0, 0)
    }

    "count what lies in a box by each endpoint's own rule" in {
      // Around one labeled street, so the endpoints can be read whole on a city of any size.
      val street = run(sql"""
        SELECT ST_YMin(street.extent), ST_XMin(street.extent), ST_YMax(street.extent), ST_XMax(street.extent)
        FROM (
            SELECT ST_Extent(street_edge.geom) AS extent
            FROM street_edge
            WHERE street_edge.street_edge_id = (
                SELECT label.street_edge_id #${ApiVisibleLabels.positionedFromWhere} ORDER BY label.label_id LIMIT 1
            )
        ) AS street
        WHERE street.extent IS NOT NULL""".as[(Double, Double, Double, Double)].headOption)
      assume(street.isDefined, "no labeled street in this database")
      val box   = LatLngBBox.apply.tupled(street.get).padded(50)
      val query = s"bbox=${box.minLng},${box.minLat},${box.maxLng},${box.maxLat}"

      val labels = run(app.injector.instanceOf[LabelTable].getLabelSummaryForApi(box))
      labels.countBySource.map(_._2).sum mustBe served(s"rawLabels?$query")
      labels.aiLabels mustBe served(s"rawLabels?$query&labelSource=ai")
      run(app.injector.instanceOf[ClusterTable].countClustersForApi(box)) mustBe served(s"labelClusters?$query")
      run(app.injector.instanceOf[StreetEdgeTable].countStreetsForApi(box)) mustBe served(s"streets?$query")
      run(app.injector.instanceOf[RegionTable].countRegionsForApi(box)) mustBe served(s"regions?$query")
    }

    "count as AI's the votes the Validations API serves for each AI account" in {
      val votes      = app.injector.instanceOf[LabelValidationTable]
      val aiAccounts = run(sql"SELECT user_id FROM sidewalk_login.user_role WHERE role = 'AI'".as[String])
      val theirVotes = aiAccounts.map { account =>
        run(votes.getValidationsForApi(ValidationFiltersForApi(userId = Some(account))).length.result)
      }
      val summary = run(votes.getValidationSummaryForApi)
      summary.aiVotes mustBe theirVotes.sum
      summary.aiValidators mustBe theirVotes.count(_ > 0)
      summary.aiVotes must be <= summary.votes
    }

    "report the versions, license and citation the code declares" in {
      val json = dataset
      (json \ "taxonomy_version").as[String] mustBe DatasetVersions.taxonomy
      (json \ "labeling_protocol_version").as[String] mustBe DatasetVersions.labelingProtocol
      (json \ "clustering" \ "code_version").as[String] mustBe DatasetVersions.clustering
      (json \ "clustering" \ "algorithm").as[String] mustBe DatasetVersions.clusteringAlgorithm
      (json \ "license").as[JsObject] mustBe Json.obj("name" -> DatasetLicense.name, "url" -> DatasetLicense.url)
      (json \ "citation" \ "text").as[String] mustBe DatasetCitation.text
      (json \ "citation" \ "bibtex").as[String] must startWith("@inproceedings{")
    }

    "count each imagery provider's labels, adding up to the label count" in {
      val json = dataset
      (json \ "imagery_sources").as[Map[String, Int]].values.sum mustBe (json \ "record_counts" \ "labels").as[Int]
    }

    "split the labels and the validations into people's and AI's, adding up to each total" in {
      val counts = (dataset \ "record_counts").as[Map[String, Int]]
      counts("human_labels") + counts("ai_labels") mustBe counts("labels")
      counts("human_validations") + counts("ai_validations") mustBe counts("validations")
      Seq("human_labels", "ai_labels", "human_validations", "ai_validations").foreach(counts(_) must be >= 0)
    }

    "publish the docs address only for a public city" in {
      val json = dataset
      if ((json \ "visibility").as[String] == "public") (json \ "docs_url").as[String] must endWith("/api")
      else (json \ "docs_url").get mustBe play.api.libs.json.JsNull
    }

    "show the thresholds of the newest clustering run, in meters" in {
      val sessions = app.injector.instanceOf[ClusteringSessionTable]
      val regionId = run(sql"SELECT region_id FROM region WHERE NOT deleted ORDER BY region_id LIMIT 1".as[Int].head)
      val newest   = runRolledBack(for {
        _ <- sqlu"""
          INSERT INTO clustering_session (region_id, thresholds, timestamp)
          VALUES ($regionId, '[{"label_type": "CurbRamp", "threshold": 0.0123},
                               {"label_type": "Obstacle", "threshold": 0.01}]'::jsonb, now() + interval '1 hour')"""
        newest <- sessions.getClusteringSummary
      } yield newest)
      newest.latestRun.value.isAfter(OffsetDateTime.now) mustBe true

      val noLabels   = DatasetLabelSummary(Seq.empty, 0, None, None, None, None, 0, 0, None)
      val summary    = DatasetSummary(None, noLabels, DatasetValidationSummary(0, 0, 0, 0), 0, 0, 0, 0, newest, readAt)
      val clustering = DatasetMetadataForApi("c", "C", None, None, "x", "X", "public", "2020-01-01", Seq("en"), None,
        summary).toJson \ "clustering"
      (clustering \ "thresholds_m").as[JsObject] mustBe Json.obj("CurbRamp" -> 12.3, "Obstacle" -> 10)
      (clustering \ "latest_run").as[OffsetDateTime].toInstant mustBe newest.latestRun.value.toInstant

      // The endpoint itself reads the newest run on record.
      (dataset \ "clustering" \ "latest_run").asOpt[OffsetDateTime].map(_.toInstant) mustBe
        run(sessions.getClusteringSummary).latestRun.map(_.toInstant)
    }

    "count the regions and label edits their endpoints serve" in {
      val counts = (dataset \ "record_counts").as[JsObject]
      (counts \ "regions").as[Int] mustBe served("regions")
      (counts \ "label_edits").as[Int] mustBe served("labelEdits")
    }

    "count the labels, validations, clusters and streets their endpoints serve" in {
      val counts = (dataset \ "record_counts").as[JsObject]
      // Reading a whole big city through four endpoints takes minutes, so this runs where the city is small (CI).
      assume(
        (counts \ "labels").as[Int] <= 20000 && (counts \ "streets").as[Int] <= 20000,
        "city too big to read whole"
      )
      (counts \ "labels").as[Int] mustBe served("rawLabels")
      (counts \ "ai_labels").as[Int] mustBe served("rawLabels?labelSource=ai")
      (counts \ "human_labels").as[Int] mustBe served("rawLabels?labelSource=human")
      val validations = records("validations")
      (counts \ "validations").as[Int] mustBe validations.size
      (counts \ "ai_validations").as[Int] mustBe validations.count(vote => (vote \ "validator_type").as[String] == "AI")
      (counts \ "label_clusters").as[Int] mustBe served("labelClusters")
      (counts \ "streets").as[Int] mustBe served("streets")
    }
  }

  "GET /v3/api/dataset?filetype=csv" should {
    "list every value of the JSON under its dotted path" in {
      val resp = route(app, FakeRequest(GET, "/v3/api/dataset?filetype=csv")).get
      status(resp) mustBe OK
      val body = contentAsString(resp)
      body.linesIterator.next() mustBe "metric,value"
      Seq(
        "city_id,", "bbox.north,", "taxonomy_version,", "clustering.code_version,", "record_counts.labels,",
        "record_counts.ai_validations,", "temporal_coverage.first_label,", "contributors.labelers.human,",
        "contributors.validators.ai,", "license.name,CC0 1.0", "citation.bibtex,", "docs_url,"
      ).foreach(row => withClue(s"$row: ")(body must include(s"\n$row")))
    }
  }
}
