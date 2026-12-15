package service

import com.google.inject.ImplementedBy
import models.region.*
import models.utils.{MyPostgresProfile, SqlFragments}
import play.api.cache.AsyncCacheApi
import play.api.db.slick.{DatabaseConfigProvider, HasDatabaseConfigProvider}

import javax.inject.*
import scala.concurrent.duration.*
import scala.concurrent.{ExecutionContext, Future}

/**
 * How much of a region was explored on imagery that newer imagery has since replaced (#6150), as
 * [[RegionTable.imageryAge]] reads it: what the Label Map's neighborhood card says in one sentence.
 *
 * @param totalDistance      Length of the region's streets, in meters.
 * @param exploredDistance   Length of them with a known year of imagery they were explored on.
 * @param behindDistance     Length of them whose newest imagery is from a later year than the one they were
 *                           explored on.
 * @param behindExploredYear The latest year of imagery any street behind was explored on, so "explored on imagery
 *                           from that year or earlier" is true of them all.
 * @param behindNewestYear   The latest year of the newest imagery among the streets behind. Not a range: the
 *                           streets behind can have left off years apart, so the earliest newest year can be older
 *                           than another street's explored year, and "explored on 2025, newer from 2022" misleads.
 */
case class RegionImageryAge(
    totalDistance: Double,
    exploredDistance: Double,
    behindDistance: Double,
    behindExploredYear: Option[Int],
    behindNewestYear: Option[Int]
) {

  /**
   * What can be said of the region: `unexplored` when no explored street has a known imagery year, `current` when
   * the streets behind are too few to mention by the tolerance that makes a region "done"
   * ([[NamedRegionCompletion.hasLeft]]), and `behind` otherwise.
   */
  def state: String =
    if (exploredDistance <= 0) "unexplored"
    else if (!NamedRegionCompletion.hasLeft(exploredDistance, exploredDistance - behindDistance)) "current"
    else "behind"

  /** The streets behind as a whole percent of the region's streets: never 0 when it is `behind`, never over 100. */
  def behindPercent: Int =
    if (totalDistance <= 0 || behindDistance <= 0) 0
    else math.min(100, math.max(1, math.round(100.0 * behindDistance / totalDistance).toInt))
}

/** Where a region's map label belongs: the point inside it furthest from its boundary. */
case class RegionLabelAnchor(lng: Double, lat: Double)

@ImplementedBy(classOf[RegionServiceImpl])
trait RegionService {
  def getAllRegions: Future[Seq[Region]]
  def getRegion(regionId: Int): Future[Option[Region]]
  def getRegionByName(regionName: String): Future[Option[Region]]
  def getRegionsWithUserCompletion(userId: String, regionIds: Seq[Int]): Future[Seq[(Region, Boolean)]]
  def getRegionCompletions(regionIds: Seq[Int]): Future[Seq[NamedRegionCompletion]]
  def getOutdatedDistanceByRegion: Future[Map[Int, Double]]
  def getRegionLabelAnchors: Future[Map[Int, RegionLabelAnchor]]
  def getRegionImageryAge(regionId: Int): Future[RegionImageryAge]
  def rebuildRegionCompletionTable: Future[Int]
  def rebuildRegionCompletionTableIfEmpty: Future[Int]
}

@Singleton
class RegionServiceImpl @Inject() (
    protected val dbConfigProvider: DatabaseConfigProvider,
    cacheApi: AsyncCacheApi,
    regionTable: RegionTable,
    regionCompletionTable: RegionCompletionTable
)(using ec: ExecutionContext)
    extends RegionService
    with HasDatabaseConfigProvider[MyPostgresProfile] {

  def getAllRegions: Future[Seq[Region]] = db.run(regionTable.getAllRegions)

  def getRegion(regionId: Int): Future[Option[Region]] = db.run(regionTable.getRegion(regionId))

  def getRegionByName(regionName: String): Future[Option[Region]] = db.run(regionTable.getRegionByName(regionName))

  def getRegionsWithUserCompletion(userId: String, regionIds: Seq[Int]): Future[Seq[(Region, Boolean)]] =
    db.run(regionTable.getRegionsWithUserCompletion(userId, regionIds))

  def getRegionCompletions(regionIds: Seq[Int]): Future[Seq[NamedRegionCompletion]] =
    db.run(regionCompletionTable.getRegionCompletions(regionIds))

  /** Distance (meters) of streets needing re-audit per region (#4384); regions with none are absent from the map. */
  def getOutdatedDistanceByRegion: Future[Map[Int, Double]] =
    db.run(regionTable.outdatedDistanceByRegion).map(_.toMap)

  /**
   * Cached for a day: the anchors follow from the regions' shapes alone, which change only when a city's
   * neighborhoods are redrawn, and computing them is the costliest part of the completion feed.
   */
  def getRegionLabelAnchors: Future[Map[Int, RegionLabelAnchor]] =
    cacheApi.getOrElseUpdate[Map[Int, RegionLabelAnchor]]("regionLabelAnchors", 24.hours) {
      db.run(regionTable.labelAnchors)
        .map(_.map { case (regionId, lng, lat) => regionId -> RegionLabelAnchor(lng, lat) }.toMap)
    }

  /**
   * Cached for an hour per region: only an open neighborhood card asks, and the answer moves with the nightly
   * imagery poll and with whole audits, not by the minute.
   */
  def getRegionImageryAge(regionId: Int): Future[RegionImageryAge] =
    cacheApi.getOrElseUpdate[RegionImageryAge](s"regionImageryAge:$regionId", 1.hour) {
      db.run(regionTable.imageryAge(regionId)).map { case (total, explored, behind, exploredYear, newestYear) =>
        RegionImageryAge(total, explored, behind, exploredYear, newestYear)
      }
    }

  def rebuildRegionCompletionTable: Future[Int] =
    db.run(SqlFragments.withoutTimeLimit(regionCompletionTable.rebuild))

  def rebuildRegionCompletionTableIfEmpty: Future[Int] = db.run(regionCompletionTable.rebuildIfEmpty)
}
