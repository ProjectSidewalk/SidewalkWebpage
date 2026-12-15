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
 * A region's street length by imagery year (#6150), as [[RegionTable.imageryYears]] reads it.
 *
 * @param explored       (year, meters) of streets by the year of the imagery they were explored on, oldest first.
 * @param newest         (year, meters) of streets by the year of the newest imagery they have now, oldest first.
 * @param behindDistance Length of streets whose newest imagery is from a later year than the imagery they were
 *                       explored on, or that have newest imagery and no explored year.
 */
case class RegionImageryYears(explored: Seq[(Int, Double)], newest: Seq[(Int, Double)], behindDistance: Double) {

  /** The imagery year most of the explored street length was explored on, if any was. */
  def exploredYear: Option[Int] = RegionImageryYears.leadingYear(explored)

  /** The year most of the street length's newest imagery is from, if any is known. */
  def newestYear: Option[Int] = RegionImageryYears.leadingYear(newest)

  /**
   * Whether the streets were explored on the newest imagery they have, by the tolerance that makes a region "done"
   * ([[NamedRegionCompletion.hasLeft]]). False for a region with nothing explored.
   */
  def exploredOnNewest: Boolean = {
    val newestDistance: Double = newest.map(_._2).sum
    explored.nonEmpty && !NamedRegionCompletion.hasLeft(newestDistance, newestDistance - behindDistance)
  }
}

object RegionImageryYears {

  /** The year with the most meters, the later one on a tie. */
  private def leadingYear(series: Seq[(Int, Double)]): Option[Int] =
    series.maxByOption { case (year, meters) => (meters, year) }.map(_._1)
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
  def getRegionImageryYears(regionId: Int): Future[RegionImageryYears]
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
  def getRegionImageryYears(regionId: Int): Future[RegionImageryYears] =
    cacheApi.getOrElseUpdate[RegionImageryYears](s"regionImageryYears:$regionId", 1.hour) {
      db.run(regionTable.imageryYears(regionId)).map { rows =>
        def series(name: String): Seq[(Int, Double)] =
          rows.collect { case (`name`, year, meters) => (year, meters) }.sortBy(_._1)
        RegionImageryYears(series("explored"), series("newest"), series("behind").map(_._2).sum)
      }
    }

  def rebuildRegionCompletionTable: Future[Int] =
    db.run(SqlFragments.withoutTimeLimit(regionCompletionTable.rebuild))

  def rebuildRegionCompletionTableIfEmpty: Future[Int] = db.run(regionCompletionTable.rebuildIfEmpty)
}
