package models.region

import com.google.inject.ImplementedBy
import models.street.{StreetEdgePriorityTableDef, StreetEdgeRegionTableDef, StreetEdgeTable}
import models.utils.{ConfigTableDef, MyPostgresProfile}
import models.utils.MyPostgresProfile.api.*
import play.api.db.slick.{DatabaseConfigProvider, HasDatabaseConfigProvider}

import javax.inject.{Inject, Singleton}
import scala.concurrent.ExecutionContext

case class RegionCompletion(regionId: Int, totalDistance: Double, auditedDistance: Double)

/**
 * A region's audit coverage with its name, as `/regions/completionRates` reports it.
 *
 * @param totalDistance   Length of the region's streets, in meters.
 * @param auditedDistance Length of its streets that have been explored, in meters. A street whose imagery was
 *                        replaced after it was explored still counts (#4384).
 */
case class NamedRegionCompletion(regionId: Int, name: String, totalDistance: Double, auditedDistance: Double) {

  /** The share of the region's street distance explored, from 0 to 1; 1 for a region with no streets. */
  def rate: Double = if (totalDistance > 0) auditedDistance / totalDistance else 1.0d

  /**
   * Whether the region still has streets to explore (#6150): at least [[NamedRegionCompletion.DoneToleranceMeters]]
   * of them, or all of them in a region with less street than that.
   *
   * The one place "done" is decided. The list, the card, the map's number and the search popup all read this and
   * [[exploredPercent]], so a neighborhood can never read 100% in one place and unfinished in another.
   */
  def needsExploring: Boolean = NamedRegionCompletion.hasLeft(totalDistance, auditedDistance)

  /**
   * The whole percent explored, as a page shows it (#6150): 100 exactly when the region is done, and otherwise
   * [[rate]] rounded to the nearest percent but never above 99.
   *
   * Rounding alone would show 100% for a large neighborhood with several blocks left (99.5% of 50 km leaves 250 m)
   * and drop it from the list of places needing help. The cap keeps "100%" meaning nothing is left to do.
   */
  def exploredPercent: Int = NamedRegionCompletion.wholePercent(totalDistance, auditedDistance)

  /**
   * The length of the region's streets explored on the imagery they have today, in meters (#6150): the explored
   * length less the part explored on imagery that has since been replaced.
   *
   * @param outdatedDistance Length of the region's explored streets whose imagery was replaced afterwards (#4384),
   *                         in meters. Capped at the explored length, since the two are computed a moment apart.
   */
  def currentImageryDistance(outdatedDistance: Double): Double =
    math.max(0.0, auditedDistance - math.max(0.0, outdatedDistance))

  /**
   * Whether the region has streets not yet explored on today's imagery, by the same tolerance as
   * [[needsExploring]]. Never false while [[needsExploring]] is true, since those streets are a part of these.
   *
   * @param outdatedDistance As for [[currentImageryDistance]].
   */
  def needsCurrentImagery(outdatedDistance: Double): Boolean =
    NamedRegionCompletion.hasLeft(totalDistance, currentImageryDistance(outdatedDistance))

  /**
   * The whole percent of the region explored on today's imagery, by the same rule as [[exploredPercent]]: 100
   * exactly when [[needsCurrentImagery]] is false, at most 99 otherwise. Never above [[exploredPercent]].
   *
   * @param outdatedDistance As for [[currentImageryDistance]].
   */
  def currentImageryPercent(outdatedDistance: Double): Int =
    NamedRegionCompletion.wholePercent(totalDistance, currentImageryDistance(outdatedDistance))
}

object NamedRegionCompletion {

  /**
   * How much unexplored street a region may have and still count as done, in meters.
   *
   * Street networks carry stubs a meter or two long (a clipped end, a sliver between two intersections) that are
   * shorter than the step between two panoramas: nobody can be sent to explore one, and a neighborhood should not
   * sit at "99%, 2 m left" for good because of it. Ten meters is about one such step.
   */
  val DoneToleranceMeters: Double = 10.0

  /**
   * Whether a region has street left to cover: at least [[DoneToleranceMeters]] of it, or all of it in a region
   * with less street than that.
   *
   * @param total   Length of the region's streets, in meters.
   * @param covered Length of them counted as covered, in meters.
   */
  def hasLeft(total: Double, covered: Double): Boolean =
    total > 0 && math.max(0.0, total - covered) >= math.min(DoneToleranceMeters, total)

  /**
   * The covered share of a region's streets as the whole percent a page shows: 100 exactly when [[hasLeft]] is
   * false, and otherwise the share rounded to the nearest percent but never above 99.
   *
   * @param total   Length of the region's streets, in meters.
   * @param covered Length of them counted as covered, in meters.
   */
  def wholePercent(total: Double, covered: Double): Int =
    if (!hasLeft(total, covered)) 100
    // Clamped as a Double: a share far out of range would overflow the Int it is narrowed to.
    else math.round(math.min(99.0, math.max(0.0, covered / total * 100))).toInt
}

class RegionCompletionTableDef(tag: Tag) extends Table[RegionCompletion](tag, "region_completion") {
  def regionId: Rep[Int]           = column[Int]("region_id", O.PrimaryKey)
  def totalDistance: Rep[Double]   = column[Double]("total_distance")
  def auditedDistance: Rep[Double] = column[Double]("audited_distance")

  def * = (regionId, totalDistance, auditedDistance).mapTo[RegionCompletion]

  def region =
    foreignKey("region_completion_region_id_fkey", regionId, TableQuery[RegionTableDef])(
      _.regionId,
      onDelete = ForeignKeyAction.Cascade
    )
}

@ImplementedBy(classOf[RegionCompletionTable])
trait RegionCompletionTableRepository {}

@Singleton
class RegionCompletionTable @Inject() (
    protected val dbConfigProvider: DatabaseConfigProvider,
    streetEdgeTable: StreetEdgeTable
)(using ec: ExecutionContext)
    extends RegionCompletionTableRepository
    with HasDatabaseConfigProvider[MyPostgresProfile] {

  val regionCompletions       = TableQuery[RegionCompletionTableDef]
  val regions                 = TableQuery[RegionTableDef]
  val streetEdgeRegion        = TableQuery[StreetEdgeRegionTableDef]
  val streetEdgePriorityTable = TableQuery[StreetEdgePriorityTableDef]
  val configTable             = TableQuery[ConfigTableDef]
  val regionsWithoutDeleted   = regions.filter(_.deleted === false)

  val tutorialStreetId: Query[Rep[Int], Int, Seq] = configTable.map(_.tutorialStreetEdgeID)

  /**
   * Returns each region's completion distances along with its name. If provided, filter for only given regions.
   */
  def getRegionCompletions(regionIds: Seq[Int]): DBIO[Seq[NamedRegionCompletion]] = {
    val namedRegionCompletions = for {
      _rc <- regionCompletions
      _r  <- regionsWithoutDeleted if _rc.regionId === _r.regionId
      if (_r.regionId inSetBind regionIds) || regionIds.isEmpty
    } yield (_r.regionId, _r.name, _rc.totalDistance, _rc.auditedDistance).mapTo[NamedRegionCompletion]

    namedRegionCompletions.result
  }

  /**
   * Increase the `audited_distance` column of the corresponding region by the length of the specified street edge.
   * Short-circuits for the tutorial street — it's excluded from region completion totals entirely, so crediting its
   * distance here would overshoot `total_distance`.
   */
  def updateAuditedDistance(streetEdgeId: Int): DBIO[Int] = {
    tutorialStreetId.filter(_ === streetEdgeId).exists.result.flatMap { isTutorial =>
      if (isTutorial) DBIO.successful(0)
      else doUpdateAuditedDistance(streetEdgeId)
    }
  }

  private def doUpdateAuditedDistance(streetEdgeId: Int): DBIO[Int] = {
    for {
      distToAdd: Double <- streetEdgeTable.streets
        .filter(_.streetEdgeId === streetEdgeId)
        .map(_.geom.lengthGeodesic)
        .result
        .head
      regionId: Int <- streetEdgeRegion
        .join(regionsWithoutDeleted)
        .on(_.regionId === _.regionId)
        .filter { case (streetRegion, _) => streetRegion.streetEdgeId === streetEdgeId }
        .map { case (_, region) => region.regionId }
        .result
        .head

      // Only open, non-tutorial streets can hold a region back; the others never lose priority 1.0. The street being
      // audited is skipped too, since its priority updates separately and would always look unfinished here.
      regionIncomplete: Boolean <- streetEdgeRegion
        .join(streetEdgeTable.streets)
        .on(_.streetEdgeId === _.streetEdgeId)
        .join(streetEdgePriorityTable)
        .on { case ((streetRegion, _), priority) => streetRegion.streetEdgeId === priority.streetEdgeId }
        .filter { case ((streetRegion, _), priority) =>
          streetRegion.regionId === regionId && priority.priority === 1.0
        }
        .filterNot { case ((streetRegion, _), _) => streetRegion.streetEdgeId === streetEdgeId }
        .exists
        .result

      // A fully audited region is set to exactly total_distance, so floating point error can't keep it off 100%; one
      // that isn't is held just under, in case that error overshoots with a very short street left (never observed).
      // One UPDATE, so the sum starts from the row as it is when the write lands, not from a read that a rebuild or
      // another save has since replaced. A region with no row is left for the rebuild that creates it.
      rowsUpdated: Int <- sqlu"""
        UPDATE region_completion
        SET audited_distance = CASE
            WHEN NOT $regionIncomplete THEN total_distance
            WHEN audited_distance + $distToAdd > total_distance THEN total_distance * 0.995
            ELSE audited_distance + $distToAdd
        END
        WHERE region_id = $regionId"""
    } yield {
      rowsUpdated
    }
  }

  /**
   * Recomputes every region's row in place. Never TRUNCATE: that waits out the nightly backup, with every reader
   * of the table stuck behind it, and leaves the table empty for whoever reads next (#6014).
   * @return The number of rows written.
   */
  def rebuild: DBIO[Int] = (lockAgainstWriters >> recompute).transactionally

  /** Writes every region's fresh row and drops rows of regions that are gone. Run under [[lockAgainstWriters]]. */
  private def recompute: DBIO[Int] = {
    val streetsInRegion = for {
      _edgeRegion   <- streetEdgeRegion
      _edges        <- streetEdgeTable.streets if _edges.streetEdgeId === _edgeRegion.streetEdgeId
      _edgePriority <- streetEdgePriorityTable if _edges.streetEdgeId === _edgePriority.streetEdgeId
    } yield (_edgeRegion.regionId, _edges.geom.lengthGeodesic, _edgePriority.priority < 1.0)

    val distancesByRegion =
      streetsInRegion.groupBy { case (regionId, _, _) => regionId }.map { case (regionId, group) =>
        val totalDistance   = group.map { case (_, length, _) => length }.sum.getOrElse(0.0d)
        val auditedDistance = group
          .map { case (_, length, audited) => Case.If(audited).Then(length).Else(0.0d) }
          .sum
          .getOrElse(0.0d)
        (regionId, totalDistance, auditedDistance)
      }

    // Left join so a region with no streets still gets a row, with zero distances.
    val freshCompletions = regionsWithoutDeleted
      .joinLeft(distancesByRegion)
      .on { case (region, (regionId, _, _)) => region.regionId === regionId }
      .map { case (region, regionData) =>
        (
          region.regionId,
          regionData.map { case (_, totalDistance, _) => totalDistance }.getOrElse(0.0d),
          regionData.map { case (_, _, auditedDistance) => auditedDistance }.getOrElse(0.0d)
        ).mapTo[RegionCompletion]
      }

    for {
      fresh <- freshCompletions.result
      _     <- regionCompletions.filterNot(rc => regionsWithoutDeleted.filter(_.regionId === rc.regionId).exists).delete
      _     <- regionCompletions.insertOrUpdateAll(fresh)
    } yield fresh.size
  }

  // Blocks writers only, not readers or the backup, so Explore saves in flight are counted and rebuilds take turns.
  private val lockAgainstWriters = sqlu"LOCK TABLE region_completion IN SHARE ROW EXCLUSIVE MODE"

  /**
   * Fills the table the first time it is read in a city that has never had it built.
   * @return The number of rows written, 0 when the table already had rows.
   */
  def rebuildIfEmpty: DBIO[Int] = regionCompletions.exists.result.flatMap { filled =>
    if (filled) DBIO.successful(0)
    else {
      // Checked again under the lock: requests that all found it empty would otherwise each rebuild in turn.
      (lockAgainstWriters >> regionCompletions.exists.result.flatMap { filledMeanwhile =>
        if (filledMeanwhile) DBIO.successful(0) else recompute
      }).transactionally
    }
  }
}
