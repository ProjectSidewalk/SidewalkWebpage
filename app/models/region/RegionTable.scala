package models.region

import com.google.inject.ImplementedBy
import models.api.{RegionDataForApi, RegionFiltersForApi}
import models.audit.AuditTaskTableDef
import models.pano.PanoDataTable
import models.street.{StreetEdgePriorityTableDef, StreetEdgeRegionTable}
import models.utils.MyPostgresProfile.api.*
import models.utils.{FilteredTables, LatLngBBox, MyPostgresProfile, SqlFragments}
import org.locationtech.jts.geom.MultiPolygon
import play.api.db.slick.{DatabaseConfigProvider, HasDatabaseConfigProvider}
import slick.dbio.Effect
import slick.jdbc.{GetResult, SQLActionBuilder}
import slick.sql.SqlStreamingAction

import java.time.{OffsetDateTime, ZoneOffset}
import javax.inject.*
import scala.concurrent.ExecutionContext

case class Region(regionId: Int, dataSource: String, name: String, geom: MultiPolygon, deleted: Boolean)

class RegionTableDef(tag: Tag) extends Table[Region](tag, "region") {
  def regionId: Rep[Int]      = column[Int]("region_id", O.PrimaryKey, O.AutoInc)
  def dataSource: Rep[String] = column[String]("data_source")
  def name: Rep[String]       = column[String]("name")
  def geom: Rep[MultiPolygon] = column[MultiPolygon]("geom")
  def deleted: Rep[Boolean]   = column[Boolean]("deleted", O.Default(false))

  def * = (regionId, dataSource, name, geom, deleted).mapTo[Region]
}

@ImplementedBy(classOf[RegionTable])
trait RegionTableRepository {}

@Singleton
class RegionTable @Inject() (
    protected val dbConfigProvider: DatabaseConfigProvider,
    streetEdgeRegionTable: StreetEdgeRegionTable
)(using val ec: ExecutionContext)
    extends RegionTableRepository
    with HasDatabaseConfigProvider[MyPostgresProfile] {

  val regions               = TableQuery[RegionTableDef]
  val auditTasks            = TableQuery[AuditTaskTableDef]
  val streetEdgePriorities  = TableQuery[StreetEdgePriorityTableDef]
  val regionsWithoutDeleted = regions.filter(_.deleted === false)

  def getAllRegions: DBIO[Seq[Region]] = regionsWithoutDeleted.result

  /**
   * Picks one of the 5 with highest average priority across their street edges.
   */
  def selectAHighPriorityRegion(excludedRegionIds: Seq[Int]): DBIO[Option[Region]] = {
    streetEdgeRegionTable.streetEdgeRegionTable
      .filterNot(_.regionId inSetBind excludedRegionIds)
      .join(streetEdgePriorities)
      .on(_.streetEdgeId === _.streetEdgeId)
      .groupBy { case (streetRegion, _) => streetRegion.regionId }
      .map { case (rId, group) => (rId, group.map { case (_, priority) => priority.priority }.avg) }
      .join(regionsWithoutDeleted)
      .on { case ((rId, _), region) => rId === region.regionId }
      .sortBy { case ((_, avgPriority), _) => avgPriority.desc }
      .take(5)
      .map { case (_, region) => region }
      .sortBy(_ => random)
      .result
      .headOption // Randomly select one of the 5
  }

  /**
   * Retrieves a region from the database based on the provided region ID.
   *
   * @param regionId The unique identifier of the region to retrieve.
   * @return A database action (DBIO) that resolves to the Region if it exists and is not marked as deleted.
   */
  def getRegion(regionId: Int): DBIO[Option[Region]] = {
    regionsWithoutDeleted.filter(_.regionId === regionId).result.headOption
  }

  /**
   * Retrieves a region from the database by its name.
   *
   * @param regionName The name of the region to retrieve.
   * @return A database action (DBIO) that resolves to the Region if it exists and is not marked as deleted.
   */
  def getRegionByName(regionName: String): DBIO[Option[Region]] = {
    regionsWithoutDeleted.filter(_.name === regionName).result.headOption
  }

  /**
   * Returns the regions that sit entirely inside the given bounding box; a region crossing its edge is left out.
   */
  def getRegionsFullyInsideBbox(bbox: LatLngBBox): DBIO[Seq[Region]] = {
    regionsWithoutDeleted
      .filter(_.geom.within(makeEnvelope(bbox.minLng, bbox.minLat, bbox.maxLng, bbox.maxLat, Some(4326))))
      .result
  }

  /**
   * The bounding box of the city's live regions (not the configured map bounds, which can span a metro area).
   *
   * @return The box, or None when there are no regions.
   */
  def regionsExtent: DBIO[Option[LatLngBBox]] =
    sql"""SELECT ST_XMin(extent.box), ST_YMin(extent.box), ST_XMax(extent.box), ST_YMax(extent.box)
          FROM (SELECT ST_Extent(region.geom) AS box FROM region WHERE NOT region.deleted) extent
          WHERE extent.box IS NOT NULL"""
      .as[(Double, Double, Double, Double)]
      .headOption
      .map(_.map { case (minLng, minLat, maxLng, maxLat) => LatLngBBox(minLat, minLng, maxLat, maxLng) })

  /**
   * Gets regions w/ boolean noting if given user fully audited the region. If provided, filter for only given regions.
   */
  def getRegionsWithUserCompletion(userId: String, regionIds: Seq[Int]): DBIO[Seq[(Region, Boolean)]] = {
    // Ever-audited on purpose (#4384): this feeds the "you completed this region" display, and a user's credit
    // is not revoked when imagery refreshes -- the needs-re-audit prompt carries that signal instead.
    val userTasks = auditTasks.filter(a => a.completed && a.userId === userId)
    // Get regions that the user has not fully audited.
    val incompleteRegionsForUser = streetEdgeRegionTable.nonDeletedStreetEdgeRegions // FROM street_edge_region
      .joinLeft(userTasks)
      .on(_.streetEdgeId === _.streetEdgeId) // LEFT JOIN audit_task
      .filter { case (_, task) => task.isEmpty } // WHERE audit_task.audit_task_id IS NULL
      .groupBy { case (streetRegion, _) => streetRegion.regionId } // GROUP BY region_id
      .map { case (regionId, _) => regionId } // SELECT region_id

    // Left join all regions against the ones the user hasn't finished to record completion status.
    regionsWithoutDeleted
      .filter(_r => (_r.regionId inSetBind regionIds) || regionIds.isEmpty) // WHERE region_id IN regionIds
      .joinLeft(incompleteRegionsForUser)
      .on(_.regionId === _)
      .map { case (region, incomplete) => (region, incomplete.isEmpty) }
      .result
  }

  /**
   * Gets all region data for the API with filters applied, designed for streaming.
   *
   * @param filters The filters to apply when retrieving regions.
   * @return        A streaming database action that yields RegionDataForApi objects.
   */
  def getRegionsForApi(
      filters: RegionFiltersForApi
  ): SqlStreamingAction[Vector[RegionDataForApi], RegionDataForApi, Effect.Read] =
    regionsForApiQuery(filters, "filtered_regions.region_id", None)

  /** The regions `/v3/api/regions` serves, as a FROM and WHERE it shares with their count so the two can't drift. */
  private val apiRegionRows: String = "region WHERE region.deleted = FALSE"

  /** How `/v3/api/regions` limits regions to a box, shared with their count. */
  private def apiRegionsInBBox(bbox: LatLngBBox): SQLActionBuilder = SqlFragments.intersectsBBox("region.geom", bbox)

  /** @return How many regions `/v3/api/regions` serves in the box. */
  def countRegionsForApi(bbox: LatLngBBox): DBIO[Int] =
    sql"SELECT COUNT(*) FROM #$apiRegionRows AND ".concat(apiRegionsInBBox(bbox)).as[Int].head

  /**
   * Gets the region with the most labels, in the same shape as the rest of the regions API.
   *
   * @return DBIO action containing the region with the most labels, or None if no region has any labels.
   */
  def getRegionWithMostLabelsForApi: DBIO[Option[RegionDataForApi]] =
    // minLabelCount is what makes an unlabeled city return None rather than an arbitrary empty region.
    regionsForApiQuery(RegionFiltersForApi(minLabelCount = Some(1)), "label_count DESC", Some(1)).headOption

  /**
   * Builds the regions query shared by the regions API endpoints.
   *
   * @param filters The filters to apply when retrieving regions.
   * @param orderBy SQL ordering expression over the final SELECT's output columns.
   * @param limit   Optional row cap.
   * @return        A streaming database action that yields RegionDataForApi objects.
   */
  private def regionsForApiQuery(
      filters: RegionFiltersForApi,
      orderBy: String,
      limit: Option[Int]
  ): SqlStreamingAction[Vector[RegionDataForApi], RegionDataForApi, Effect.Read] = {
    val regionFilters: Seq[SQLActionBuilder] = Seq(
      filters.bbox.map(apiRegionsInBBox),
      filters.regionId.map { regionId => sql"region.region_id = $regionId" },
      filters.regionName.map { regionName => sql"LOWER(region.name) = LOWER($regionName)" }
    ).flatten

    val countFilters: Seq[SQLActionBuilder] =
      filters.minLabelCount.map { count => sql"COALESCE(region_labels.label_count, 0) >= $count" }.toSeq

    val query: SQLActionBuilder = sql"""
      WITH filtered_regions AS (
        SELECT region.region_id, region.name, region.geom
        FROM #$apiRegionRows
            AND """
      .concat(SqlFragments.allOf(regionFilters))
      .concat(sql"""
      ),
      -- Get the number of streets that count in each region.
      region_streets AS (
        SELECT street_edge_region.region_id, COUNT(DISTINCT street_edge.street_edge_id) AS street_count
        FROM street_edge_region
        JOIN #${FilteredTables.streets()} ON street_edge_region.street_edge_id = street_edge.street_edge_id
        WHERE street_edge_region.region_id IN (SELECT region_id FROM filtered_regions)
        GROUP BY street_edge_region.region_id
      ),
      -- Get the number of completed audits of streets in each region.
      region_audits AS (
        SELECT street_edge_region.region_id, COUNT(audit_task.audit_task_id) AS audit_count
        FROM street_edge_region
        JOIN #${FilteredTables.streets()} ON street_edge_region.street_edge_id = street_edge.street_edge_id
        JOIN #${FilteredTables.completedAudits()} ON street_edge_region.street_edge_id = audit_task.street_edge_id
        WHERE street_edge_region.region_id IN (SELECT region_id FROM filtered_regions)
        GROUP BY street_edge_region.region_id
      ),
      -- Mapped streets needing re-audit: every good audit predates newer imagery (#4384). A subset of audited_distance.
      region_outdated AS (
        SELECT street_edge_region.region_id,
               SUM(ST_Length(street_edge.geom::geography)) AS outdated_distance
        FROM street_edge_region
        JOIN #${FilteredTables.streetsNeedingReaudit()}
            ON street_edge_region.street_edge_id = street_edge.street_edge_id
        WHERE street_edge_region.region_id IN (SELECT region_id FROM filtered_regions)
        GROUP BY street_edge_region.region_id
      ),
      -- Get label counts, distinct user counts, and label timestamps for each region.
      region_labels AS (
        SELECT street_edge_region.region_id,
               COUNT(label.label_id) AS label_count,
               COUNT(DISTINCT label.user_id) AS user_count,
               MIN(label.time_created) AS first_label_date,
               MAX(label.time_created) AS last_label_date
        FROM street_edge_region
        JOIN #${FilteredTables.labels()} ON street_edge_region.street_edge_id = label.street_edge_id
        WHERE street_edge_region.region_id IN (SELECT region_id FROM filtered_regions)
        GROUP BY street_edge_region.region_id
      )
      -- Final selection with all aggregates joined back to the filtered regions. Distance-based completion comes from
      -- the maintained region_completion table (one source of truth) rather than being re-derived live here; missing
      -- rows COALESCE to 0 so regions absent from that table simply report 0% complete.
      SELECT filtered_regions.region_id, filtered_regions.name,
             COALESCE(region_labels.label_count, 0) AS label_count,
             COALESCE(region_streets.street_count, 0) AS street_count,
             COALESCE(region_labels.user_count, 0) AS user_count,
             COALESCE(region_audits.audit_count, 0) AS audit_count,
             COALESCE(region_completion.total_distance, 0) AS total_distance_m,
             COALESCE(region_completion.audited_distance, 0) AS audited_distance_m,
             COALESCE(region_outdated.outdated_distance, 0) AS outdated_distance_m,
             CASE WHEN COALESCE(region_completion.total_distance, 0) > 0
                  THEN region_completion.audited_distance / region_completion.total_distance
                  ELSE 0 END AS completion_rate,
             region_labels.first_label_date,
             region_labels.last_label_date,
             filtered_regions.geom
      FROM filtered_regions
      LEFT JOIN region_streets ON filtered_regions.region_id = region_streets.region_id
      LEFT JOIN region_audits ON filtered_regions.region_id = region_audits.region_id
      LEFT JOIN region_outdated ON filtered_regions.region_id = region_outdated.region_id
      LEFT JOIN region_labels ON filtered_regions.region_id = region_labels.region_id
      LEFT JOIN region_completion ON filtered_regions.region_id = region_completion.region_id
      WHERE """)
      .concat(SqlFragments.allOf(countFilters))
      .concat(sql"""
      ORDER BY #$orderBy
      #${limit.map(n => s"LIMIT $n").getOrElse("")}
    """)

    given getRegionDataForApi: GetResult[RegionDataForApi] = { r =>
      RegionDataForApi(
        regionId = r.nextInt(),
        name = r.nextString(),
        labelCount = r.nextInt(),
        streetCount = r.nextInt(),
        userCount = r.nextInt(),
        auditCount = r.nextInt(),
        totalDistanceM = r.nextDouble(),
        auditedDistanceM = r.nextDouble(),
        outdatedDistanceM = r.nextDouble(),
        completionRate = r.nextDouble(),
        firstLabelDate = r.nextTimestampOption().map(t => OffsetDateTime.ofInstant(t.toInstant, ZoneOffset.UTC)),
        lastLabelDate = r.nextTimestampOption().map(t => OffsetDateTime.ofInstant(t.toInstant, ZoneOffset.UTC)),
        geometry = r.nextGeometry[MultiPolygon]()
      )
    }

    query.as[RegionDataForApi]
  }

  /**
   * Distance (meters) of mapped streets needing re-audit in each region (#4384). Same test as region_outdated in
   * getRegionsForApi. Regions with no such streets are absent from the result.
   *
   * @return (region_id, outdated distance in meters) pairs.
   */
  def outdatedDistanceByRegion: DBIO[Seq[(Int, Double)]] = {
    sql"""
      SELECT street_edge_region.region_id, SUM(ST_Length(street_edge.geom::geography)) AS outdated_distance_m
      FROM street_edge_region
      JOIN #${FilteredTables.streetsNeedingReaudit()}
          ON street_edge_region.street_edge_id = street_edge.street_edge_id
      GROUP BY street_edge_region.region_id
    """.as[(Int, Double)]
  }

  /**
   * How much of a region was explored on imagery that newer imagery has since replaced (#6150), for the one sentence
   * the Label Map's neighborhood card says about imagery age.
   *
   * The imagery a street was explored on is read from the panos labeled in its most recent good audit
   * ([[FilteredTables.goodAudits]], the audits that make a street count as explored): the median capture date of
   * those panos. Nothing cheaper records which panos an audit walked (`audit_task` holds none, and the interaction
   * log is far too large to read per card). So a street whose good audits placed no label on a dated pano has no
   * explored year, and is never counted as behind: nothing says what it was explored on. The newest imagery is
   * `street_imagery.newest_capture`. A street is behind when its newest imagery is from a later year than the one
   * it was explored on; a street nobody explored is never behind.
   *
   * @param regionId The region.
   * @return One row: (total meters of the region's streets, meters with an explored year, meters behind, the latest
   *         explored year among the streets behind, and the latest newest-imagery year among them). Both years are
   *         None when no street is behind.
   */
  def imageryAge(regionId: Int): DBIO[(Double, Double, Double, Option[Int], Option[Int])] = {
    val capture: String = PanoDataTable.captureDateSql("pano_data.capture_date")
    sql"""
      WITH region_street AS (
        SELECT street_edge.street_edge_id, ST_Length(street_edge.geom::geography) AS length_m
        FROM street_edge_region
        JOIN #${FilteredTables.streets()} ON street_edge.street_edge_id = street_edge_region.street_edge_id
        WHERE street_edge_region.region_id = $regionId
      ), audit_pano AS (
        SELECT DISTINCT audit_task.street_edge_id, audit_task.audit_task_id, audit_task.task_end, label.pano_id
        FROM #${FilteredTables.goodAudits()}
        JOIN region_street ON region_street.street_edge_id = audit_task.street_edge_id
        JOIN label ON label.audit_task_id = audit_task.audit_task_id
      ), audit_capture AS (
        SELECT audit_pano.street_edge_id, audit_pano.audit_task_id, audit_pano.task_end,
               percentile_disc(0.5) WITHIN GROUP (ORDER BY #$capture) AS capture
        FROM audit_pano
        JOIN pano_data ON pano_data.pano_id = audit_pano.pano_id
        WHERE #$capture IS NOT NULL
        GROUP BY audit_pano.street_edge_id, audit_pano.audit_task_id, audit_pano.task_end
      ), explored AS (
        SELECT DISTINCT ON (audit_capture.street_edge_id)
               audit_capture.street_edge_id, EXTRACT(YEAR FROM audit_capture.capture)::int AS year
        FROM audit_capture
        ORDER BY audit_capture.street_edge_id, audit_capture.task_end DESC NULLS LAST, audit_capture.audit_task_id DESC
      ), street_age AS (
        SELECT region_street.length_m, explored.year AS explored_year,
               EXTRACT(YEAR FROM street_imagery.newest_capture)::int AS newest_year
        FROM region_street
        LEFT JOIN explored ON explored.street_edge_id = region_street.street_edge_id
        LEFT JOIN street_imagery ON street_imagery.street_edge_id = region_street.street_edge_id
      )
      SELECT COALESCE(SUM(street_age.length_m), 0),
             COALESCE(SUM(street_age.length_m) FILTER (WHERE street_age.explored_year IS NOT NULL), 0),
             COALESCE(SUM(street_age.length_m) FILTER (WHERE street_age.explored_year < street_age.newest_year), 0),
             MAX(street_age.explored_year) FILTER (WHERE street_age.explored_year < street_age.newest_year),
             MAX(street_age.newest_year) FILTER (WHERE street_age.explored_year < street_age.newest_year)
      FROM street_age
    """.as[(Double, Double, Double, Option[Int], Option[Int])].head
  }

  /**
   * Each region's pole of inaccessibility: the center of the largest circle that fits inside it. Not the centroid,
   * which lands on or outside the boundary of a crescent or L-shaped region, where a map label reads as the
   * neighbor's.
   *
   * @return (region_id, longitude, latitude) for every region that is not deleted and has an inside to point at.
   */
  def labelAnchors: DBIO[Seq[(Int, Double, Double)]] = {
    sql"""
      SELECT region.region_id, ST_X(circle.center), ST_Y(circle.center)
      FROM region, LATERAL ST_MaximumInscribedCircle(region.geom) AS circle
      WHERE region.deleted = FALSE AND NOT ST_IsEmpty(circle.center)
    """.as[(Int, Double, Double)]
  }
}
