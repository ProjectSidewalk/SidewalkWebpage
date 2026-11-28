package service

import models.api.{IntersectionAccessScoreForApi, StreetAccessScoreForApi}
import models.label.LabelType
import models.report.{ReportLocation, ReportRules}
import org.locationtech.jts.geom.{Coordinate, GeometryFactory}
import org.scalatest.time.{Seconds, Span}
import org.scalatest.concurrent.{Eventually, ScalaFutures}
import org.scalatestplus.play.guice.GuiceOneAppPerSuite
import play.api.Application
import play.api.inject.guice.GuiceApplicationBuilder
import util.SidewalkSpec

/**
 * A whole report built against the connected database (#5876). What it guards is the page's central promise: its numbers are AccessScore's, every label in the region is accounted for, and
 * what a street's row links to is behind that street's score.
 *
 * Requires a Postgres+PostGIS database (via DATABASE_URL / DATABASE_USER / DATABASE_PASSWORD env, as in dev/CI).
 */
class ReportServiceSpec extends SidewalkSpec with GuiceOneAppPerSuite with ScalaFutures with Eventually {
  implicit override val patienceConfig: PatienceConfig = PatienceConfig(timeout = Span(120, Seconds))

  override def fakeApplication(): Application =
    GuiceApplicationBuilder().disable[modules.ActorModule].build()

  private lazy val service: ReportService = app.injector.instanceOf[ReportService]

  "neighborhoodReport" must {
    "say so for a region that doesn't exist" in {
      service.neighborhoodReport(Int.MaxValue).futureValue mustBe ReportOutcome.RegionNotFound
    }

    "agree with AccessScore and account for every counted label in the busiest region" in {
      val apiService   = app.injector.instanceOf[ApiService]
      val accessScores = app.injector.instanceOf[AccessScoreService]
      apiService.getRegionWithMostLabels.futureValue.foreach { region =>
        val report = service.neighborhoodReport(region.regionId).futureValue match {
          case ReportOutcome.Ready(ready) => ready
          case other                      => fail(s"Expected a report, got $other")
        }
        val counted = report.coverage.observationIds.toSet

        val published = accessScores.getFullCityRegionScores(5000).futureValue.toSeq.flatten
        report.score.score.foreach { score =>
          published.find(_.regionId == region.regionId).flatMap(_.score).foreach(_ mustBe (score +- 1e-9))
        }

        // The inventory divides the same labels by type, so its rows sum to the coverage's count.
        report.inventory.flatMap(_.observedIds) must contain theSameElementsAs report.coverage.observationIds
        report.coverage.excludedIds.toSet.intersect(counted) mustBe empty

        // A row's linked counts are exactly its stretch's locations, and each card is a label behind one of them.
        report.streets.foreach { row =>
          val locations = row.street.worst.locations
          row.evidence.map(_.locations).sum mustBe locations.size
          row.evidence.flatMap(_.labelIds) must contain theSameElementsAs locations.flatMap(_.labelIds)
          row.cards.map(_.label.labelId).toSet.subsetOf(locations.flatMap(_.labelIds).toSet) mustBe true
          row.cards.map(_.location.clusterId).toSet.subsetOf(locations.map(_.clusterId).toSet) mustBe true
          row.street.worst.isRanked mustBe true
        }

        report.streets.size mustBe report.streetsRanked
        report.streets.map(_.rank) mustBe report.streets.indices.map(_ + 1)
        report.streets.map(_.street.worst.score) mustBe report.streets.map(_.street.worst.score).sorted

        report.stories.size must be <= ReportService.StoriesListSize
        report.stories.foreach(_.regionId mustBe region.regionId)

        report.fixes.size must be <= ReportService.FixListSize
        report.fixes.map(_.street.worst.osmWayId).distinct.size mustBe report.fixes.size
        report.fixes.foreach { fix =>
          fix.item.costPoints must be >= ReportRules.FixMinPoints
          fix.item.labelIds must contain(fix.label.labelId)
          fix.label.uncontested mustBe true
        }
      }
    }
  }

  "cityReport" must {
    "list every neighborhood, and agree with the busiest one's own report once its two passes are ready" in {
      // A cold suite starts both passes; the page renders without them, so wait for both to land in the cache.
      val city = eventually(timeout(Span(300, Seconds)), interval(Span(2, Seconds))) {
        val c = service.cityReport().futureValue
        c.scoresReady mustBe true
        c.qualityReady mustBe true
        c
      }
      city.rows.map(_.regionId).toSet mustBe service.regionSlugs.futureValue.keySet

      // Asserted, not skipped: CI's seed and every dev city have a labeled region, and a comparison that can pass
      // without comparing anything guards nothing.
      val region = app.injector
        .instanceOf[ApiService]
        .getRegionWithMostLabels
        .futureValue
        .getOrElse(fail("The connected database has no labeled region to compare a row with"))
      val report = service.neighborhoodReport(region.regionId).futureValue match {
        case ReportOutcome.Ready(ready) => ready
        case other                      => fail(s"Expected a report, got $other")
      }
      val row = city.rows.find(_.regionId == region.regionId).getOrElse(fail("The busiest region has no row"))
      row.score mustBe report.score
      // The row's bar is drawn from the same terms as the report's own bars.
      row.contributions.keySet mustBe report.contributions.keySet
      report.contributions.foreach { case (t, v) => row.contributions(t) mustBe (v +- 1e-9) }
      val quality  = row.quality.getOrElse(fail("A ready quality pass left the busiest region without figures"))
      val coverage = report.coverage
      quality.observations mustBe coverage.observationIds.size
      quality.observations must be > 0
      quality.labelers mustBe coverage.labelers
      quality.lastObservation mustBe coverage.lastObservation
      quality.medianImageryYear mustBe coverage.medianImageryYear
      quality.reviewedPercent mustBe Option.when(coverage.observationIds.nonEmpty)(
        math.round(100.0 * coverage.reviewedIds.size / coverage.observationIds.size).toInt
      )
    }
  }

  "evidenceBox" must {
    "take in every street and reach past the attribution radius, or be empty with no streets" in {
      val gf                                                    = GeometryFactory()
      def street(x: Double, y: Double): StreetAccessScoreForApi = StreetAccessScoreForApi(
        1,
        1L,
        None,
        1,
        None,
        None,
        None,
        None,
        None,
        None,
        0,
        100.0,
        0,
        Map.empty,
        Map.empty,
        Map.empty,
        Map.empty,
        None,
        0.0,
        gf.createLineString(Array(Coordinate(x, y), Coordinate(x + 0.001, y + 0.001)))
      )
      ReportService.evidenceBox(Seq.empty) mustBe None
      val box    = ReportService.evidenceBox(Seq(street(-122.3, 47.6), street(-122.2, 47.7))).get
      val radius = AccessScoreCalculator.attributionRadiusMeters / 111320.0
      box.minLat must be < 47.6 - radius
      box.maxLat must be > 47.701 + radius
      box.minLng must be < -122.3 - radius
      box.maxLng must be > -122.199 + radius
    }
  }

  "regionLocations" must {
    "take a block's locations from the region's streets and a crossing's wherever they were labeled" in {
      def loc(id: Int, edge: Int, crossing: Option[Int]) =
        ReportLocation(id, LabelType.Obstacle, Some(3), edge, crossing, Seq(id), Map.empty, 47.6, -122.3)
      val gf     = GeometryFactory()
      val line   = gf.createLineString(Array(Coordinate(-122.3, 47.6), Coordinate(-122.2, 47.7)))
      val street = StreetAccessScoreForApi(
        1, 1L, None, 7, None, None, None, None, None, None, 0, 100.0, 0, Map.empty, Map.empty, Map.empty, Map.empty,
        None, 0.0, line
      )
      def intersection(id: Int, region: Int, gradeSeparated: Boolean = false) = IntersectionAccessScoreForApi(
        id,
        Some(region),
        3,
        gradeSeparated,
        Seq.empty,
        1,
        Some(0.5),
        0,
        Map.empty,
        Map.empty,
        Map.empty,
        Map.empty,
        gf.createPoint(Coordinate(-122.3, 47.6))
      )
      val all = Seq(
        loc(1, 1, None),      // Along one of the region's blocks.
        loc(2, 99, None),     // Along a neighbor's block.
        loc(3, 99, Some(50)), // At one of the region's crossings, labeled from next door.
        loc(4, 1, Some(60)),  // On the region's street, at a crossing the neighbor's score counts.
        loc(5, 1, Some(70))   // At a bridge, which no score counts.
      )
      val intersections = Seq(intersection(50, 7), intersection(60, 8), intersection(70, 7, gradeSeparated = true))
      ReportService.regionLocations(all, Seq(street), intersections, 7).map(_.clusterId) mustBe Seq(1, 3)
    }
  }
}
