package models.cluster

import com.google.inject.ImplementedBy
import models.api.{LabelClusterFiltersForApi, LabelClusterForApi, RawLabelInClusterDataForApi}
import models.intersection.IntersectionTableDef
import models.label.{LabelSource, LabelType}
import models.pano.PanoDataTable
import models.street.StreetEdgeTableDef
import models.utils.MyPostgresProfile.api.{given, *}
import models.utils.{FilteredTables, LatLngBBox, MyPostgresProfile, SpatialQueryType, SqlFragments}
import org.locationtech.jts.geom.Point
import play.api.db.slick.{DatabaseConfigProvider, HasDatabaseConfigProvider}
import play.api.libs.json.*
import slick.dbio.Effect
import slick.jdbc.{GetResult, SQLActionBuilder}
import slick.sql.SqlStreamingAction

import java.time.{OffsetDateTime, ZoneOffset}
import javax.inject.{Inject, Singleton}

/**
 * A cluster of nearby labels of one type.
 *
 * @param intersectionId The intersection a corner-type cluster is attributed to (#5095): the nearest one within the
 *                       engine's attribution radius. None for a mid-block cluster and for every along-length type;
 *                       assigned at insert and re-assigned by the nightly intersection rebuild.
 */
case class Cluster(
    clusterId: Int,
    clusteringSessionId: Int,
    labelType: LabelType,
    streetEdgeId: Int,
    geom: Point,
    severity: Option[Int],
    intersectionId: Option[Int]
)

/**
 * Lean per-cluster inputs for the v3 AccessScore computation (#3855).
 *
 * Deliberately minimal — only what the scoring engine needs — so the query can skip the expensive validation/image-date/
 * user-list aggregation that the general cluster query computes.
 *
 * @param streetEdgeId   The street the cluster sits on (a cluster with no intersection scores this street's segment).
 * @param intersectionId The intersection the cluster is attributed to, which it scores instead of its street (#5095).
 * @param labelType      The cluster's label type name (e.g. "CurbRamp").
 * @param severity       Median severity 1..3 of the cluster's labels, or None for presence-only/unrated clusters.
 * @param labelCount     Number of member labels (denominator for the tag-active threshold).
 * @param tagCounts      Map of tag name → number of member labels carrying that tag.
 */
case class ClusterScoreRow(
    streetEdgeId: Int,
    intersectionId: Option[Int],
    labelType: String,
    severity: Option[Int],
    labelCount: Int,
    tagCounts: Map[String, Int]
)

class ClusterTableDef(tag: slick.lifted.Tag) extends Table[Cluster](tag, "cluster") {
  def clusterId: Rep[Int]              = column[Int]("cluster_id", O.PrimaryKey, O.AutoInc)
  def clusteringSessionId: Rep[Int]    = column[Int]("clustering_session_id")
  def labelType: Rep[LabelType]        = column[LabelType]("label_type")
  def streetEdgeId: Rep[Int]           = column[Int]("street_edge_id")
  def geom: Rep[Point]                 = column[Point]("geom")
  def severity: Rep[Option[Int]]       = column[Option[Int]]("severity")
  def intersectionId: Rep[Option[Int]] = column[Option[Int]]("intersection_id")

  def * = (clusterId, clusteringSessionId, labelType, streetEdgeId, geom, severity, intersectionId).mapTo[Cluster]

  def clusteringSession =
    foreignKey("cluster_clustering_session_id_fkey", clusteringSessionId, TableQuery[ClusteringSessionTableDef])(
      _.clusteringSessionId,
      onDelete = ForeignKeyAction.Cascade
    )
  def streetEdge =
    foreignKey("cluster_street_edge_id_fkey", streetEdgeId, TableQuery[StreetEdgeTableDef])(_.streetEdgeId)
  def intersection =
    foreignKey("cluster_intersection_id_fkey", intersectionId, TableQuery[IntersectionTableDef])(
      _.intersectionId.?,
      onDelete = ForeignKeyAction.SetNull
    )
}

@ImplementedBy(classOf[ClusterTable]) trait ClusterTableRepository {

  /**
   * Gets label clusters based on the provided filter criteria for the v3 API.
   *
   * @param filters The filter criteria to apply to the query
   * @return A database streaming action that yields LabelClusterForApi objects
   */
  def getLabelClustersV3(
      filters: LabelClusterFiltersForApi
  ): SqlStreamingAction[Vector[LabelClusterForApi], LabelClusterForApi, Effect]

  /**
   * Streams lean per-cluster scoring inputs for the v3 AccessScore endpoints.
   *
   * A cluster is in scope when its street is, or when it is attributed to an intersection at the end of an in-scope
   * street (#5095) — so a street crossing the edge of the bbox still gets its far-end intersection scored from every
   * cluster there, whatever street those clusters sit on.
   *
   * @param spatialQueryType Whether the bbox filters on region geometry or street geometry.
   * @param bbox             The bounding box to score within.
   * @param labelTypes       The label type names to include (the scoring engine's scored-type set).
   * @return                 A streaming action yielding one [[ClusterScoreRow]] per in-scope cluster.
   */
  def getClusterScoreRows(
      spatialQueryType: SpatialQueryType,
      bbox: LatLngBBox,
      labelTypes: Set[String]
  ): SqlStreamingAction[Vector[ClusterScoreRow], ClusterScoreRow, Effect]

  def countClusters: DBIO[Int]

  def countClustersForApi(bbox: LatLngBBox): DBIO[Int]

  def saveMultiple(newClusters: Seq[Cluster]): DBIO[Seq[Int]]
}

@Singleton
class ClusterTable @Inject() (protected val dbConfigProvider: DatabaseConfigProvider)
    extends ClusterTableRepository
    with HasDatabaseConfigProvider[MyPostgresProfile] {
  val clusters: TableQuery[ClusterTableDef] = TableQuery[ClusterTableDef]

  // Built once at class level: the raw-labels JSON parse runs per streamed row, so the Reads must not be rebuilt there.
  private given panoSourceReads: Reads[models.pano.PanoSource]    = models.pano.PanoSource.storedReads
  private given rawLabelReads: Reads[RawLabelInClusterDataForApi] = Json.reads[RawLabelInClusterDataForApi]

  given labelClusterForApiConverter: GetResult[LabelClusterForApi] = { r =>
    val labelClusterId = r.nextInt()
    val labelType      = r.nextString()
    val streetEdgeId   = r.nextInt()
    val intersectionId = r.nextIntOption()
    val osmWayId       = r.nextLong()
    val regionId       = r.nextInt()
    val regionName     = r.nextString()

    // Parse dates with null handling.
    val avgImageCaptureDate = r.nextTimestampOption().map(ts => OffsetDateTime.ofInstant(ts.toInstant, ZoneOffset.UTC))
    val avgLabelDate        = r.nextTimestampOption().map(ts => OffsetDateTime.ofInstant(ts.toInstant, ZoneOffset.UTC))

    val medianSeverity  = r.nextIntOption()
    val agreeCount      = r.nextInt()
    val disagreeCount   = r.nextInt()
    val unsureCount     = r.nextInt()
    val clusterSize     = r.nextInt()
    val aiLabelCount    = r.nextInt()
    val humanLabelCount = r.nextInt()

    val labelIds = r.nextIntArray()
    val userIds  = r.nextStringArray()

    val avgLatitude  = r.nextDouble()
    val avgLongitude = r.nextDouble()

    // Parse tag counts JSON object into a Map (e.g., {"narrow": 2} -> Map("narrow" -> 2)).
    val tagCounts =
      r.nextStringOption().map { tagCountsJson => Json.parse(tagCountsJson).as[Map[String, Int]] }.getOrElse(Map.empty)

    // Parse labels if included (only when includeRawLabels=true).
    val labels = if (r.hasMoreColumns) {
      r.nextStringOption().map { labelsJson => Json.parse(labelsJson).as[Seq[RawLabelInClusterDataForApi]] }
    } else {
      None
    }

    LabelClusterForApi(
      labelClusterId = labelClusterId, labelType = labelType, streetEdgeId = streetEdgeId,
      intersectionId = intersectionId, osmWayId = osmWayId, regionId = regionId, regionName = regionName,
      avgImageCaptureDate = avgImageCaptureDate, avgLabelDate = avgLabelDate, medianSeverity = medianSeverity,
      agreeCount = agreeCount, disagreeCount = disagreeCount, unsureCount = unsureCount, clusterSize = clusterSize,
      aiLabelCount = aiLabelCount, humanLabelCount = humanLabelCount, labelIds = labelIds, userIds = userIds,
      tagCounts = tagCounts, labels = labels, avgLatitude = avgLatitude, avgLongitude = avgLongitude
    )
  }

  given clusterScoreRowConverter: GetResult[ClusterScoreRow] = { r =>
    ClusterScoreRow(
      streetEdgeId = r.nextInt(),
      intersectionId = r.nextIntOption(),
      labelType = r.nextString(),
      severity = r.nextIntOption(),
      labelCount = r.nextInt(),
      tagCounts = r.nextStringOption().map(json => Json.parse(json).as[Map[String, Int]]).getOrElse(Map.empty)
    )
  }

  def getClusterScoreRows(
      spatialQueryType: SpatialQueryType,
      bbox: LatLngBBox,
      labelTypes: Set[String]
  ): SqlStreamingAction[Vector[ClusterScoreRow], ClusterScoreRow, Effect] = {
    val locationFilter: SQLActionBuilder =
      if (spatialQueryType == SpatialQueryType.Region) SqlFragments.withinBBox("region.geom", bbox)
      else SqlFragments.intersectsBBox("street_edge.geom", bbox)

    // Number of member labels per cluster (the denominator for the tag-active threshold).
    val labelCounts =
      """SELECT cluster_label.cluster_id AS cluster_id,
        |       COUNT(label.label_id) AS label_count
        |FROM cluster_label
        |INNER JOIN label ON cluster_label.label_id = label.label_id
        |GROUP BY cluster_label.cluster_id""".stripMargin

    // Per-cluster tag counts as a JSON object (e.g. {"steep": 2, "narrow": 1}), unnesting the label.tags TEXT[] array.
    // Same technique as getLabelClustersV3, kept separate so the access-score query carries only what scoring needs.
    val tagCounts =
      """SELECT cluster.cluster_id AS cluster_id,
        |       COALESCE(jsonb_object_agg(tag_counts.tag, tag_counts.cnt) FILTER (WHERE tag_counts.tag IS NOT NULL), '{}') AS tag_counts
        |FROM cluster
        |LEFT JOIN (
        |    SELECT cluster_label.cluster_id, t.tag, COUNT(*) AS cnt
        |    FROM cluster_label
        |    INNER JOIN label ON cluster_label.label_id = label.label_id
        |    CROSS JOIN LATERAL unnest(label.tags) AS t(tag)
        |    GROUP BY cluster_label.cluster_id, t.tag
        |) tag_counts ON cluster.cluster_id = tag_counts.cluster_id
        |GROUP BY cluster.cluster_id""".stripMargin

    // One set of in-scope clusters, not `street IN (...) OR intersection IN (...)`: Postgres tests that OR by holding
    // each list in memory, and a big city's overflows the default 4 MB, so it rereads the list per cluster (#6109).
    sql"""
      WITH in_scope_streets AS (
          SELECT street_edge.street_edge_id
          FROM street_edge
          INNER JOIN street_edge_region ON street_edge.street_edge_id = street_edge_region.street_edge_id
          INNER JOIN region ON street_edge_region.region_id = region.region_id
          WHERE """
      .concat(locationFilter)
      .concat(sql"""
      ),
      in_scope_clusters AS (
          SELECT cluster.cluster_id
          FROM cluster
          INNER JOIN in_scope_streets ON cluster.street_edge_id = in_scope_streets.street_edge_id
          UNION
          SELECT cluster.cluster_id
          FROM cluster
          INNER JOIN intersection_street_edge ON cluster.intersection_id = intersection_street_edge.intersection_id
          INNER JOIN in_scope_streets ON intersection_street_edge.street_edge_id = in_scope_streets.street_edge_id
      )
      SELECT cluster.street_edge_id,
             cluster.intersection_id,
             cluster.label_type::text,
             cluster.severity,
             label_counts.label_count,
             cluster_tag_counts.tag_counts
      FROM cluster
      INNER JOIN in_scope_clusters ON cluster.cluster_id = in_scope_clusters.cluster_id
      INNER JOIN (#$labelCounts) label_counts ON cluster.cluster_id = label_counts.cluster_id
      INNER JOIN (#$tagCounts) cluster_tag_counts ON cluster.cluster_id = cluster_tag_counts.cluster_id
      WHERE cluster.label_type = ANY(${SqlFragments.enumList(labelTypes)}::label_type[]);
    """)
      .as[ClusterScoreRow]
  }

  def getLabelClustersV3(
      filters: LabelClusterFiltersForApi
  ): SqlStreamingAction[Vector[LabelClusterForApi], LabelClusterForApi, Effect] = {
    // Conditions on a cluster itself, and those on what its labels add up to.
    var clusterConditions = Seq.empty[SQLActionBuilder]
    var labelConditions   = Seq.empty[SQLActionBuilder]

    // Apply location filters based on precedence logic.
    if (filters.bbox.isDefined) {
      clusterConditions :+= apiClustersInBBox(filters.bbox.get)
    } else if (filters.regionId.isDefined) {
      clusterConditions :+= sql"street_edge_region.region_id = ${filters.regionId.get}"
    } else if (filters.regionName.isDefined) {
      clusterConditions :+= sql"region.name = ${filters.regionName.get}"
    }

    // Apply the rest of the filters.
    if (filters.labelTypes.isDefined && filters.labelTypes.get.nonEmpty) {
      val labelTypes = SqlFragments.enumList(filters.labelTypes.get)
      clusterConditions :+= sql"cluster.label_type = ANY($labelTypes::label_type[])"
    }

    if (filters.minClusterSize.isDefined) {
      labelConditions :+= sql"label_aggregates.label_count >= ${filters.minClusterSize.get}"
    }

    if (filters.minAvgImageCaptureDate.isDefined) {
      labelConditions :+= sql"avg_image_capture_dates.avg_capture_date >= ${filters.minAvgImageCaptureDate.get}"
    }

    if (filters.minAvgLabelDate.isDefined) {
      labelConditions :+= sql"label_aggregates.avg_label_date >= ${filters.minAvgLabelDate.get}"
    }

    if (filters.minSeverity.isDefined) {
      clusterConditions :+= sql"cluster.severity >= ${filters.minSeverity.get}"
    }

    if (filters.maxSeverity.isDefined) {
      clusterConditions :+= sql"cluster.severity <= ${filters.maxSeverity.get}"
    }

    // Aggregate per-label data for each cluster: validation counts, dates, label IDs, and user IDs.
    val labelAggregates =
      s"""SELECT cluster_label.cluster_id,
         |       SUM(label.agree_count) AS agree_count,
         |       SUM(label.disagree_count) AS disagree_count,
         |       SUM(label.unsure_count) AS unsure_count,
         |       TO_TIMESTAMP(AVG(extract(epoch from label.time_created))) AS avg_label_date,
         |       COUNT(label.label_id) AS label_count,
         |       COUNT(*) FILTER (WHERE ${FilteredTables.isAiUser("label.user_id")}) AS ai_label_count,
         |       array_agg(label.label_id ORDER BY label.label_id) AS label_ids,
         |       array_agg(DISTINCT label.user_id ORDER BY label.user_id) AS users_list
         |FROM in_scope_clusters
         |INNER JOIN cluster_label ON in_scope_clusters.cluster_id = cluster_label.cluster_id
         |INNER JOIN label ON cluster_label.label_id = label.label_id
         |GROUP BY cluster_label.cluster_id""".stripMargin

    // Aggregate tag counts for each cluster as a JSON object (e.g., {"missing tactile warning": 2, "narrow": 1}).
    // Tags are stored as a TEXT[] array on the label table; unnest to count occurrences across labels in each cluster.
    val tagCounts =
      """SELECT tag_counts.cluster_id,
        |       COALESCE(jsonb_object_agg(tag_counts.tag, tag_counts.cnt) FILTER (WHERE tag_counts.tag IS NOT NULL), '{}') AS tag_counts
        |FROM (
        |    SELECT cluster_label.cluster_id, t.tag, COUNT(*) AS cnt
        |    FROM in_scope_clusters
        |    INNER JOIN cluster_label ON in_scope_clusters.cluster_id = cluster_label.cluster_id
        |    INNER JOIN label ON cluster_label.label_id = label.label_id
        |    LEFT JOIN LATERAL unnest(label.tags) AS t(tag) ON TRUE
        |    GROUP BY cluster_label.cluster_id, t.tag
        |) tag_counts
        |GROUP BY tag_counts.cluster_id""".stripMargin

    // Compute the average image capture date per cluster by first averaging per pano, then averaging those. Panos
    // with no usable capture date are left out, so a cluster with none gets a null average.
    val captureDate          = PanoDataTable.captureDateSql("pano_data.capture_date")
    val avgImageCaptureDates =
      s"""SELECT capture_dates.cluster_id,
         |       TO_TIMESTAMP(AVG(EXTRACT(epoch from capture_dates.capture_date))) AS avg_capture_date
         |FROM (
         |    SELECT cluster_label.cluster_id,
         |           TO_TIMESTAMP(AVG(EXTRACT(epoch from $captureDate))) AS capture_date
         |    FROM in_scope_clusters
         |    INNER JOIN cluster_label ON in_scope_clusters.cluster_id = cluster_label.cluster_id
         |    INNER JOIN label ON cluster_label.label_id = label.label_id
         |    INNER JOIN pano_data ON label.pano_id = pano_data.pano_id
         |    GROUP BY cluster_label.cluster_id, pano_data.pano_id
         |) capture_dates
         |GROUP BY capture_dates.cluster_id""".stripMargin

    // Picks the clusters first, then adds up only their labels. MATERIALIZED makes Postgres do each step once: for a
    // small area it expects about one cluster, and would otherwise add up the labels again for each it finds (#6202).
    val baseQuery: SQLActionBuilder = sql"""
    WITH in_scope_clusters AS MATERIALIZED (
        SELECT cluster.cluster_id
        FROM #$apiClusterRows
        WHERE """
      .concat(SqlFragments.allOf(clusterConditions))
      .concat(sql"""
    ),
    label_aggregates AS MATERIALIZED (#$labelAggregates),
    avg_image_capture_dates AS MATERIALIZED (#$avgImageCaptureDates),
    cluster_tag_counts AS MATERIALIZED (#$tagCounts)
    SELECT cluster.cluster_id AS label_cluster_id,
          cluster.label_type::text,
          cluster.street_edge_id,
          cluster.intersection_id,
          osm_way_at_fraction(cluster.street_edge_id, ST_LineLocatePoint(street_edge.geom, cluster.geom)) AS osm_way_id,
          street_edge_region.region_id,
          region.name AS region_name,
          avg_image_capture_dates.avg_capture_date AS avg_image_capture_date,
          label_aggregates.avg_label_date,
          cluster.severity,
          label_aggregates.agree_count,
          label_aggregates.disagree_count,
          label_aggregates.unsure_count,
          label_aggregates.label_count AS cluster_size,
          label_aggregates.ai_label_count,
          label_aggregates.label_count - label_aggregates.ai_label_count AS human_label_count,
          label_aggregates.label_ids,
          label_aggregates.users_list,
          ST_Y(cluster.geom) AS lat,
          ST_X(cluster.geom) AS lng,
          cluster_tag_counts.tag_counts
    FROM #$apiClusterRows
    INNER JOIN label_aggregates ON cluster.cluster_id = label_aggregates.cluster_id
    INNER JOIN avg_image_capture_dates ON cluster.cluster_id = avg_image_capture_dates.cluster_id
    INNER JOIN cluster_tag_counts ON cluster.cluster_id = cluster_tag_counts.cluster_id
    WHERE """)
      .concat(SqlFragments.allOf(labelConditions))
      .concat(sql"""
    ORDER BY cluster.cluster_id
    """)

    // If includeRawLabels is true, wrap the query to also fetch raw label data.
    val finalQuery: SQLActionBuilder =
      if (!filters.includeRawLabels) baseQuery
      else {
        sql"""
        WITH base_query AS (
          """
          .concat(baseQuery)
          .concat(sql"""
        )
        SELECT base_query.*,
               COALESCE(jsonb_agg(
                   jsonb_build_object(
                       'labelId', l.label_id,
                       'userId', l.user_id,
                       'labelSource', CASE WHEN #${FilteredTables.isAiUser("l.user_id")} THEN '#${LabelSource.Ai.name}'
                                           ELSE '#${LabelSource.Human.name}' END,
                       'panoId', l.pano_id,
                       'panoSource', gd.source::text,
                       'severity', l.severity,
                       'timeCreated', l.time_created,
                       'latitude', lp.lat,
                       'longitude', lp.lng,
                       'correct', l.correct,
                       'imageCaptureDate', gd.capture_date
                   )
               ) FILTER (WHERE l.label_id IS NOT NULL), '[]') AS raw_labels
        FROM base_query
        LEFT JOIN cluster_label cl ON base_query.label_cluster_id = cl.cluster_id
        LEFT JOIN label l ON cl.label_id = l.label_id
        LEFT JOIN label_point lp ON l.label_id = lp.label_id
        LEFT JOIN pano_data gd ON l.pano_id = gd.pano_id
        GROUP BY
            base_query.label_cluster_id,
            base_query.label_type,
            base_query.street_edge_id,
            base_query.intersection_id,
            base_query.osm_way_id,
            base_query.region_id,
            base_query.region_name,
            base_query.avg_image_capture_date,
            base_query.avg_label_date,
            base_query.severity,
            base_query.agree_count,
            base_query.disagree_count,
            base_query.unsure_count,
            base_query.cluster_size,
            base_query.ai_label_count,
            base_query.human_label_count,
            base_query.label_ids,
            base_query.users_list,
            base_query.lat,
            base_query.lng,
            base_query.tag_counts
      """)
      }

    finalQuery.as[LabelClusterForApi]
  }

  def countClusters: DBIO[Int] = {
    clusters.length.result
  }

  /** The FROM clause `/v3/api/labelClusters` shares with the count of clusters. */
  private val apiClusterRows: String =
    """cluster
      |INNER JOIN street_edge ON cluster.street_edge_id = street_edge.street_edge_id
      |INNER JOIN street_edge_region ON street_edge.street_edge_id = street_edge_region.street_edge_id
      |INNER JOIN region ON street_edge_region.region_id = region.region_id
      |-- A street without a linked way yields no cluster; the way named is the one under the cluster (#5741).
      |INNER JOIN osm_way_street_edge_primary
      |    ON cluster.street_edge_id = osm_way_street_edge_primary.street_edge_id""".stripMargin

  /** Whether a cluster has a label on a panorama we know of. The endpoint's join to capture dates drops one without. */
  private val apiClusterIsServed: String =
    """EXISTS (
      |    SELECT 1
      |    FROM cluster_label
      |    INNER JOIN label ON cluster_label.label_id = label.label_id
      |    INNER JOIN pano_data ON label.pano_id = pano_data.pano_id
      |    WHERE cluster_label.cluster_id = cluster.cluster_id
      |)""".stripMargin

  /** How `/v3/api/labelClusters` limits clusters to a box, shared with their count. */
  private def apiClustersInBBox(bbox: LatLngBBox): SQLActionBuilder = SqlFragments.overlapsBBox("cluster.geom", bbox)

  /** @return How many clusters `/v3/api/labelClusters` serves in the box. */
  def countClustersForApi(bbox: LatLngBBox): DBIO[Int] =
    sql"SELECT COUNT(*) FROM #$apiClusterRows WHERE #$apiClusterIsServed AND "
      .concat(apiClustersInBBox(bbox))
      .as[Int]
      .head

  def saveMultiple(newClusters: Seq[Cluster]): DBIO[Seq[Int]] = {
    (clusters returning clusters.map(_.clusterId)) ++= newClusters
  }
}
