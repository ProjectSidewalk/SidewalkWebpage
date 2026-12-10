package models.street

import models.api.StreetFiltersForApi
import models.utils.MyPostgresProfile.api.*
import org.scalatestplus.play.guice.GuiceOneAppPerSuite
import play.api.Application
import play.api.inject.guice.GuiceApplicationBuilder
import util.{RolledBackDb, SidewalkSpec, StreetFixtures}

/**
 * Pins the mapped and current street totals behind the admin Overview's coverage and re-audit numbers (#6092, #4384):
 * a street is mapped once its priority is under 1, and current only while a good audit of it is on today's imagery.
 *
 * The totals cover the whole city, so each case seeds its own streets, rolled back, and checks how far they moved.
 */
class MappedCoverageSpec extends SidewalkSpec with GuiceOneAppPerSuite with RolledBackDb with StreetFixtures {

  override def fakeApplication(): Application =
    GuiceApplicationBuilder().disable[modules.ActorModule].build()

  private val streetEdgePriorityTable = app.injector.instanceOf[StreetEdgePriorityTable]
  private val streetEdgeTable         = app.injector.instanceOf[StreetEdgeTable]

  private case class Totals(mappedStreets: Int, currentStreets: Int, mappedMeters: Double, currentMeters: Double)

  // A big city's lengths can be added up in a different order on each reading, which moves the sum's last digits.
  private val SumNoiseMeters = 1e-3

  private def totals: DBIO[Totals] = for {
    mappedStreets  <- streetEdgePriorityTable.countMappedStreets
    currentStreets <- streetEdgePriorityTable.countCurrentStreets
    mappedMeters   <- streetEdgePriorityTable.mappedStreetDistance
    currentMeters  <- streetEdgePriorityTable.currentStreetDistance
  } yield Totals(mappedStreets, currentStreets, mappedMeters, currentMeters)

  /** Runs `seed` between two readings of the totals, then rolls it back. */
  private def totalsAround(seed: DBIO[?]): (Totals, Totals) = runRolledBack(for {
    before <- totals
    _      <- seed
    after  <- totals
  } yield (before, after))

  "mapped and current streets" should {
    "both count a street with a good audit on today's imagery" in {
      val (before, after) = totalsAround(for {
        streetEdgeId <- insertStreet(withPriority = true, priority = 0.5)
        user         <- insertUser()
        _            <- audit(streetEdgeId, user)
      } yield ())

      after.mappedStreets mustBe before.mappedStreets + 1
      after.currentStreets mustBe before.currentStreets + 1
      (after.mappedMeters - before.mappedMeters) mustBe OneDegreeEquatorMeters +- 1.0
      (after.currentMeters - before.currentMeters) mustBe OneDegreeEquatorMeters +- 1.0
    }

    "keep a street mapped, but not current, once every good audit predates newer imagery" in {
      val (before, after) = totalsAround(for {
        streetEdgeId <- insertStreet(withPriority = true, priority = 0.5)
        good         <- insertUser()
        lowQuality   <- insertUser()
        _            <- sqlu"UPDATE user_stat SET high_quality = FALSE WHERE user_id = $lowQuality"
        _            <- audit(streetEdgeId, good, outdated = true)
        // On today's imagery, but not a good audit, so it doesn't make the street current.
        _ <- audit(streetEdgeId, lowQuality)
      } yield ())

      after.mappedStreets mustBe before.mappedStreets + 1
      after.currentStreets mustBe before.currentStreets
      (after.mappedMeters - before.mappedMeters) mustBe OneDegreeEquatorMeters +- 1.0
      after.currentMeters mustBe before.currentMeters +- SumNoiseMeters
    }

    "flag that street for re-audit on the admin Imagery page and in the streets API alike" in {
      val (imageryFlag, apiFlag) = runRolledBack(for {
        regionId     <- insertRegion()
        streetEdgeId <- insertStreet(Some(regionId), withPriority = true, priority = 0.5)
        // The streets API only lists a street it can tie to an OSM way.
        _ <- sqlu"""INSERT INTO osm_way_street_edge (osm_way_street_edge_id, osm_way_id, street_edge_id)
                    VALUES ((SELECT COALESCE(MAX(osm_way_street_edge_id), 0) + 1 FROM osm_way_street_edge), 1,
                            $streetEdgeId)"""
        good       <- insertUser()
        lowQuality <- insertUser()
        _          <- sqlu"UPDATE user_stat SET high_quality = FALSE WHERE user_id = $lowQuality"
        _          <- audit(streetEdgeId, good, outdated = true)
        _          <- audit(streetEdgeId, lowQuality)
        imagery    <- streetEdgePriorityTable.getPriorityWithInputs
        api        <- streetEdgeTable.getStreetsForApi(StreetFiltersForApi(regionId = Some(regionId)))
      } yield (imagery.find(_.streetEdgeId == streetEdgeId).map(_.outdated), api.map(_.outdated)))

      imageryFlag mustBe Some(true)
      apiFlag mustBe Seq(true)
    }

    "count neither a street whose priority is still 1 nor one that isn't open" in {
      val (before, after) = totalsAround(for {
        unmapped <- insertStreet(withPriority = true)
        closed   <- insertStreet(status = "closed", withPriority = true, priority = 0.5)
        user     <- insertUser()
        _        <- audit(unmapped, user)
        _        <- audit(closed, user)
      } yield ())

      after.mappedStreets mustBe before.mappedStreets
      after.currentStreets mustBe before.currentStreets
      after.mappedMeters mustBe before.mappedMeters +- SumNoiseMeters
      after.currentMeters mustBe before.currentMeters +- SumNoiseMeters
    }
  }
}
