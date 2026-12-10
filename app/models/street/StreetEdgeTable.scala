package models.street

import com.google.inject.ImplementedBy
import models.api.{OsmWayLinkForApi, StreetDataForApi, StreetFiltersForApi}
import models.audit.AuditTaskTableDef
import models.region.RegionTableDef
import models.user.UserStatTableDef
import models.utils.MyPostgresProfile.api.{given, *}
import models.utils.{ConfigTableDef, FilteredTables, LatLngBBox, MyPostgresProfile, SpatialQueryType, SqlFragments}
import org.locationtech.jts.geom.LineString
import org.postgresql.jdbc.PgArray
import play.api.db.slick.{DatabaseConfigProvider, HasDatabaseConfigProvider}
import slick.dbio.Effect
import slick.jdbc.{GetResult, SQLActionBuilder}
import slick.sql.SqlStreamingAction

import java.time.{OffsetDateTime, ZoneOffset}
import javax.inject.*
import scala.concurrent.ExecutionContext

/**
 * Represents label statistics for a street edge.
 *
 * @param streetEdgeId The ID of the street edge these stats are for
 * @param labelCount The number of labels on the street edge
 * @param userIds The IDs of users who created labels on this street edge
 * @param firstLabelDate The timestamp of the earliest label on this street edge, if any
 * @param lastLabelDate The timestamp of the most recent label on this street edge, if any
 */
case class StreetLabelStats(
    streetEdgeId: Int,
    labelCount: Int,
    userIds: Seq[String],
    firstLabelDate: Option[OffsetDateTime] = None,
    lastLabelDate: Option[OffsetDateTime] = None
) {
  // Derived properties.
  def userCount: Int = userIds.size
}

case class StreetEdge(
    streetEdgeId: Int,
    geom: LineString,
    x1: Double,
    y1: Double,
    x2: Double,
    y2: Double,
    wayType: WayType,
    status: StreetEdgeStatus,
    timestamp: OffsetDateTime
)
case class StreetEdgeInfo(val street: StreetEdge, osmId: Long, regionId: Int, val auditCount: Int)

// CHECK in the DB: geom is at least 1 m long unless the street is disabled (#5691).
class StreetEdgeTableDef(tag: Tag) extends Table[StreetEdge](tag, "street_edge") {
  def streetEdgeId: Rep[Int]        = column[Int]("street_edge_id", O.PrimaryKey)
  def geom                          = column[LineString]("geom")
  def x1: Rep[Double]               = column[Double]("x1")
  def y1: Rep[Double]               = column[Double]("y1")
  def x2: Rep[Double]               = column[Double]("x2")
  def y2: Rep[Double]               = column[Double]("y2")
  def wayType: Rep[WayType]         = column[WayType]("way_type")
  def status: Rep[StreetEdgeStatus] = column[StreetEdgeStatus]("status")
  // DEFAULT now() in the DB (O.Default holds a value, not an expression).
  def timestamp: Rep[OffsetDateTime] = column[OffsetDateTime]("timestamp")

  def * = (streetEdgeId, geom, x1, y1, x2, y2, wayType, status, timestamp).mapTo[StreetEdge]
}

object StreetEdgeTable {

  /**
   * Whether a completed audit is a good one, the only kind that makes a street mapped: by a high-quality user
   * (`user_stat.high_quality`) and not flagged low-quality, incomplete or stale. Same rule as
   * `FilteredTables.isGoodAudit`.
   */
  def isGoodAudit(
      highQuality: Rep[Boolean],
      lowQuality: Rep[Boolean],
      incomplete: Rep[Boolean],
      stale: Rep[Boolean]
  ): Rep[Boolean] = highQuality && !(lowQuality || incomplete || stale)
}

@ImplementedBy(classOf[StreetEdgeTable])
trait StreetEdgeTableRepository {}

@Singleton
class StreetEdgeTable @Inject() (protected val dbConfigProvider: DatabaseConfigProvider)(using ec: ExecutionContext)
    extends StreetEdgeTableRepository
    with HasDatabaseConfigProvider[MyPostgresProfile] {

  given streetEdgeInfoConverter: GetResult[StreetEdgeInfo] = r => {
    StreetEdgeInfo(
      StreetEdge(
        r.nextInt(),
        r.nextGeometry[LineString](),
        r.nextDouble(),
        r.nextDouble(),
        r.nextDouble(),
        r.nextDouble(),
        WayType.withName(r.nextString()),
        StreetEdgeStatus.withName(r.nextString()),
        OffsetDateTime.ofInstant(r.nextTimestamp().toInstant, ZoneOffset.UTC)
      ),
      r.nextLong(),
      r.nextInt(),
      r.nextInt()
    )
  }

  val auditTasks        = TableQuery[AuditTaskTableDef]
  val streetsUnfiltered = TableQuery[StreetEdgeTableDef]
  val streetEdgeRegion  = TableQuery[StreetEdgeRegionTableDef]
  // The way the APIs name for a street is its primary one (#5741).
  val osmWayStreetEdge = TableQuery[OsmWayStreetEdgePrimaryTableDef]
  val regions          = TableQuery[RegionTableDef]
  val userStats        = TableQuery[UserStatTableDef]
  val configTable      = TableQuery[ConfigTableDef]

  val tutorialStreetId: Query[Rep[Int], Int, Seq] = configTable.map(_.tutorialStreetEdgeID)

  // A street is live/auditable only when its status is `open`. Every other status (`no_imagery`, `closed`, `disabled`)
  // is unavailable; in particular streets in unopened regions carry `closed` (kept in sync with region.deleted by
  // reveal-or-hide-regions.sh), so filtering on `open` matches the pre-enum behavior where the old `deleted`
  // flag was set on no-imagery, closed-region, and disabled streets alike.
  // `streetsWithTutorial` keeps the tutorial street; `streets` (the default set) also drops it, since it is randomly
  // assigned to a region at db init but should not be user-routable outside the tutorial. Use `streetsUnfiltered`
  // only when you specifically need the tutorial or non-open streets.
  val streetsWithTutorial = streetsUnfiltered.filter(_.status === StreetEdgeStatus.Open)
  val streets             = streetsWithTutorial.filterNot(_.streetEdgeId in tutorialStreetId)

  // Completed audits by non-excluded users, on any street (twin of FilteredTables.completedAudits).
  val countedAuditTasksWithUsers = auditTasks
    .join(userStats)
    .on(_.userId === _.userId)
    .filter { case (t, u) => t.completed && !u.excluded }
  // Written as "no excluded row" so it uses the tiny index of excluded users (evolution 404), not all of user_stat.
  val countedAuditTasks =
    auditTasks.filter(t => t.completed && !userStats.filter(u => u.userId === t.userId && u.excluded).exists)

  val completedAuditTasksWithUsers = countedAuditTasksWithUsers.join(streets).on { case ((task, _), street) =>
    task.streetEdgeId === street.streetEdgeId
  }
  val completedAuditTasks = completedAuditTasksWithUsers.map { case ((task, _), _) => task }

  // Good audits, on any street (twin of FilteredTables.goodAudits).
  val goodAuditTasks = countedAuditTasksWithUsers
    .filter { case (task, userStat) =>
      StreetEdgeTable.isGoodAudit(userStat.highQuality, task.lowQuality, task.incomplete, task.stale)
    }
    .map { case (task, _) => task }

  def getStreet(streetEdgeId: Int): DBIO[Option[StreetEdge]] = {
    streetsWithTutorial.filter(_.streetEdgeId === streetEdgeId).result.headOption
  }

  def streetCount: DBIO[Int] = {
    streets.length.result
  }

  /**
   * Get the total street distance in meters.
   */
  def totalStreetDistance: DBIO[Double] = {
    streets.map(_.geom.lengthGeodesic).sum.result.map(x => x.getOrElse(0.0d))
  }

  /**
   * Selects street edges that intersect a given bounding box.
   *
   * @param spatialQueryType The type of API request, which may influence the selection logic.
   * @param bbox The bounding box within which to search for intersecting street edges.
   * @return A DBIO that yields a Seq of `StreetEdgeInfo` objects representing the streets intersecting the bbox.
   */
  def selectStreetsIntersecting(spatialQueryType: SpatialQueryType, bbox: LatLngBBox): DBIO[Seq[StreetEdgeInfo]] = {
    require(spatialQueryType != SpatialQueryType.LabelCluster, "This method is not supported for the Clusters API.")

    // Do all the necessary joins to get all the data we need.
    val baseQuery = streets
      .join(osmWayStreetEdge)
      .on(_.streetEdgeId === _.streetEdgeId)
      .join(streetEdgeRegion)
      .on { case ((street, _), streetRegion) => street.streetEdgeId === streetRegion.streetEdgeId }
      .join(regions)
      .on { case ((_, streetRegion), region) => streetRegion.regionId === region.regionId }
      .joinLeft(auditTasks)
      .on { case ((((street, _), _), _), task) => street.streetEdgeId === task.streetEdgeId }
      .joinLeft(userStats)
      .on { case ((_, task), userStat) => task.map(_.userId) === userStat.userId }
      .map { case (((((street, osmWay), _), region), task), userStat) => (street, osmWay, region, task, userStat) }

    // Either user bounding box filter on region or street boundaries.
    val filteredQuery = spatialQueryType match {
      case SpatialQueryType.Region =>
        baseQuery.filter { case (_, _, region, _, _) =>
          region.geom.within(makeEnvelope(bbox.minLng, bbox.minLat, bbox.maxLng, bbox.maxLat, Some(4326)))
        }
      case _ =>
        baseQuery.filter { case (street, _, _, _, _) =>
          street.geom.intersects(makeEnvelope(bbox.minLng, bbox.minLat, bbox.maxLng, bbox.maxLat, Some(4326)))
        }
    }

    // Group by street and sum the number of audits completed audits. Then package into the StreetEdgeInfo case class.
    filteredQuery
      .groupBy { case (street, osmWay, region, _, _) => (street, osmWay.osmWayId, region.regionId) }
      .map { case ((street, osmWayId, regionId), group) =>
        (
          street,
          osmWayId,
          regionId,
          group.map { case (_, _, _, task, userStat) =>
            Case
              .If(userStat.map(_.highQuality).getOrElse(false) && task.map(_.completed).getOrElse(false))
              .Then(1)
              .Else(0)
          }.sum
        )
      }
      .result
      .map(_.map { case (street, osmWayId, regionId, auditCount) =>
        StreetEdgeInfo(street, osmWayId, regionId, auditCount.getOrElse(0))
      })
  }

  /**
   * Gets the geodesic length in meters of each of the given street edges.
   *
   * Length-weights region AccessScores (#3855). `inSet` inlines the ids (rather than binding them) to avoid the
   * bound-parameter limit on whole-city id lists.
   *
   * @param streetEdgeIds The street edge ids to measure.
   * @return A map from street edge id to its length in meters (empty for an empty input).
   */
  def getStreetLengths(streetEdgeIds: Seq[Int]): DBIO[Map[Int, Double]] = {
    if (streetEdgeIds.isEmpty) DBIO.successful(Map.empty[Int, Double])
    else
      streetsUnfiltered
        .filter(_.streetEdgeId inSet streetEdgeIds)
        .map(s => (s.streetEdgeId, s.geom.lengthGeodesic))
        .result
        .map(_.toMap)
  }

  /**
   * The geodesic length of one street, if it is one the public street APIs serve (`streets`: open, and not the
   * tutorial's). A street they hide is answered as absent, so a per-street endpoint agrees with the city-wide ones.
   *
   * @param streetEdgeId The street to measure.
   * @return Its length in meters, or None if there is no such served street.
   */
  def getServedStreetLength(streetEdgeId: Int): DBIO[Option[Double]] =
    streets.filter(_.streetEdgeId === streetEdgeId).map(_.geom.lengthGeodesic).result.headOption

  /**
   * Gets all street data for the API with filters applied, designed for streaming.
   *
   * @param filters   The filters to apply when retrieving streets.
   * @return          A streaming database action that yields StreetDataForApi objects.
   */
  def getStreetsForApi(
      filters: StreetFiltersForApi
  ): SqlStreamingAction[Vector[StreetDataForApi], StreetDataForApi, Effect.Read] = {
    // Filters on the streets themselves.
    val streetFilters: Seq[SQLActionBuilder] = Seq(
      filters.bbox.map(apiStreetsInBBox),
      filters.wayTypes.map { wayTypes =>
        sql"street_edge.way_type = ANY(${SqlFragments.enumList(wayTypes)}::way_type[])"
      },
      filters.regionId.map { regionId => sql"street_edge_region.region_id = $regionId" },
      filters.regionName.map { regionName => sql"LOWER(region.name) = LOWER($regionName)" },
      filters.statuses.map { statuses =>
        sql"street_edge.status = ANY(${SqlFragments.enumList(statuses)}::street_edge_status[])"
      }
    ).flatten

    // Filters on the per-street counts, which only exist once the streets are chosen.
    val countFilters: Seq[SQLActionBuilder] = Seq(
      filters.minLabelCount.map { count => sql"l.label_count >= $count" },
      filters.minAuditCount.map { count => sql"a.audit_count >= $count" },
      filters.minUserCount.map { count => sql"array_length(l.user_ids, 1) >= $count" }
    ).flatten

    val query: SQLActionBuilder = sql"""
      WITH filtered_streets AS (
        SELECT street_edge.street_edge_id, street_edge.geom, street_edge.way_type, street_edge.status,
               osm_way_street_edge_primary.osm_way_id, osm_way.maxspeed AS max_speed,
               street_edge_region.region_id, region.name AS region_name,
               #${OsmWayLinkForApi.jsonListSql("street_edge.street_edge_id")} AS osm_ways
        FROM #$apiStreetRows
            AND """
      .concat(SqlFragments.allOf(streetFilters))
      .concat(sql"""
      ),
      -- Get audit counts.
      audit_counts AS (
        SELECT s.street_edge_id, COUNT(audit_task.audit_task_id) as audit_count
        FROM filtered_streets s
        LEFT JOIN #${FilteredTables.completedAudits()} ON s.street_edge_id = audit_task.street_edge_id
        GROUP BY s.street_edge_id
      ),
      -- Get label counts, users, and timestamps.
      label_stats AS (
        SELECT s.street_edge_id,
               COUNT(label.label_id) as label_count,
               -- The FILTER is essential: the LEFT JOIN to `label` yields a NULL user_id for streets that have been
               -- audited but carry no labels, and `array_agg(DISTINCT label.user_id)` over that produces `{NULL}` (a
               -- one-element array containing null) rather than an empty array. Without the FILTER, such streets report
               -- `user_ids: [null]` and `user_count: 1`, and the `minUserCount` filter (which counts array_length)
               -- treats them as having one user. See #3887.
               array_agg(DISTINCT label.user_id) FILTER (WHERE label.user_id IS NOT NULL) as user_ids,
               MIN(label.time_created) as first_label_date,
               MAX(label.time_created) as last_label_date
        FROM filtered_streets s
        LEFT JOIN #${FilteredTables.labels()} ON s.street_edge_id = label.street_edge_id
        GROUP BY s.street_edge_id
      )
      -- Final selection with all filters applied.
      SELECT s.street_edge_id, s.osm_way_id, s.osm_ways, s.region_id, s.region_name, s.way_type, s.max_speed,
             s.status, COALESCE(l.user_ids, ARRAY[]::text[]) as user_ids,
             COALESCE(l.label_count, 0) as label_count,
             COALESCE(a.audit_count, 0) as audit_count,
             -- Needs a re-audit (#4384), by the same rule as the regions API's outdated_distance_m. Limited to the
             -- streets asked for, so a small area doesn't pay for checking the whole city.
             s.street_edge_id IN (
                 SELECT street_edge.street_edge_id FROM #${FilteredTables.streetsNeedingReaudit()}
                 WHERE street_edge.street_edge_id IN (SELECT street_edge_id FROM filtered_streets)
             ) as outdated,
             l.first_label_date,
             l.last_label_date,
             -- The slope statistics (#5431), never the profile arrays; all null for a street not yet sampled.
             #${StreetGradientStatsSql.columns("street_gradient")},
             s.geom
      FROM filtered_streets s
      LEFT JOIN audit_counts a ON s.street_edge_id = a.street_edge_id
      LEFT JOIN label_stats l ON s.street_edge_id = l.street_edge_id
      LEFT JOIN street_gradient ON s.street_edge_id = street_gradient.street_edge_id
      WHERE """)
      .concat(SqlFragments.allOf(countFilters))

    // Use the plainSQL function with given GetResult for StreetDataForApi.
    given getStreetDataForApi: GetResult[StreetDataForApi] = { r =>
      StreetDataForApi(
        streetEdgeId = r.nextInt(),
        osmWayId = r.nextLong(),
        osmWays = OsmWayLinkForApi.parseJsonList(r.nextString()),
        regionId = r.nextInt(),
        regionName = r.nextString(),
        wayType = r.nextString(),
        maxSpeed = r.nextStringOption(),
        status = r.nextString(),
        userIds = {
          // Handle PostgreSQL array type properly.
          val pgArray = r.nextObject().asInstanceOf[PgArray]
          if (pgArray == null) Seq.empty[String]
          else pgArray.getArray.asInstanceOf[Array[String]].toSeq.filter(_ != null)
        },
        labelCount = r.nextInt(),
        auditCount = r.nextInt(),
        outdated = r.nextBoolean(),
        firstLabelDate = r.nextTimestampOption().map(t => OffsetDateTime.ofInstant(t.toInstant, ZoneOffset.UTC)),
        lastLabelDate = r.nextTimestampOption().map(t => OffsetDateTime.ofInstant(t.toInstant, ZoneOffset.UTC)),
        gradient = StreetGradientStatsSql.read(r),
        geometry = r.nextGeometry[LineString]()
      )
    }

    // Return a Query that can be used with db.stream.
    query.as[StreetDataForApi]
  }

  /** The streets `/v3/api/streets` serves, as a FROM and WHERE it shares with their count so the two can't drift. */
  private val apiStreetRows: String =
    s"""street_edge
       |INNER JOIN osm_way_street_edge_primary
       |    ON street_edge.street_edge_id = osm_way_street_edge_primary.street_edge_id
       |LEFT JOIN osm_way ON osm_way_street_edge_primary.osm_way_id = osm_way.osm_way_id
       |INNER JOIN street_edge_region ON street_edge.street_edge_id = street_edge_region.street_edge_id
       |INNER JOIN region ON street_edge_region.region_id = region.region_id
       |-- The API returns all streets (open, no_imagery, disabled) tagged with their status (#3888); only the tutorial
       |-- street is excluded. Availability filtering is opt-in via the `status` query param.
       |WHERE ${FilteredTables.notTutorialStreet("street_edge.street_edge_id")}""".stripMargin

  /** How `/v3/api/streets` limits streets to a box, shared with their count. */
  private def apiStreetsInBBox(bbox: LatLngBBox): SQLActionBuilder =
    SqlFragments.intersectsBBox("street_edge.geom", bbox)

  /** @return How many streets `/v3/api/streets` serves in the box; the dataset summary passes the map bounds. */
  def countStreetsForApi(bbox: LatLngBBox): DBIO[Int] =
    sql"SELECT COUNT(*) FROM #$apiStreetRows AND ".concat(apiStreetsInBBox(bbox)).as[Int].head

  /**
   * Gets all distinct OSM way types from the street_edge table with their counts.
   *
   * @return A database action that yields a sequence of (wayType, count) tuples.
   */
  def getStreetTypes: DBIO[Seq[(WayType, Int)]] = {
    streets
      .groupBy(_.wayType)
      .map { case (wayType, group) => (wayType, group.length) }
      .result
  }

  /**
   * Calculates the direction from the start of a street edge to the second point wrt true north in radians.
   * @param streetEdgeId The ID of the street edge to calculate the direction for
   * @return A DBIO action that returns an Option containing the azimuth in radians
   */
  def directionFromStart(streetEdgeId: Int): DBIO[Option[Double]] = {
    streetsWithTutorial
      .filter(_.streetEdgeId === streetEdgeId)
      .map { street => street.geom.startPoint.azimuthD(street.geom.pointN(2)) }
      .result
      .headOption
  }

  /**
   * Calculates the direction from the end of a street edge to the second to last point wrt true north in radians.
   * @param streetEdgeId The ID of the street edge to calculate the direction for
   * @return A DBIO action that returns an Option containing the azimuth in radians
   */
  def directionFromEnd(streetEdgeId: Int): DBIO[Option[Double]] = {
    streetsWithTutorial
      .filter(_.streetEdgeId === streetEdgeId)
      .map { street => street.geom.endPoint.azimuthD(street.geom.pointN(street.geom.nPoints - 1)) }
      .result
      .headOption
  }
}
