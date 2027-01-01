package models.cluster

import com.google.inject.ImplementedBy
import models.api.DatasetClusteringSummary
import models.label.{LabelPointTableDef, LabelTable, LabelTableDef}
import models.mission.MissionTableDef
import models.region.RegionTableDef
import models.street.StreetEdgeRegionTableDef
import models.utils.MyPostgresProfile.api.{given, *}
import models.utils.{ClusteringThreshold, LiftedRow, MyPostgresProfile}
import play.api.db.slick.{DatabaseConfigProvider, HasDatabaseConfigProvider}
import slick.lifted.{FlatShapeLevel, Shape}

import java.time.OffsetDateTime
import javax.inject.{Inject, Singleton}
import scala.concurrent.ExecutionContext

case class ClusteringSession(
    clusteringSessionId: Int,
    regionId: Int,
    thresholds: Seq[ClusteringThreshold],
    timestamp: OffsetDateTime
)

case class LabelToCluster(
    regionId: Int,
    userId: String,
    panoId: String,
    labelId: Int,
    labelType: String,
    lat: Double,
    lng: Double,
    severity: Option[Int]
)

/** [[LabelToCluster]] while it is still part of a query. */
case class LabelToClusterRep(
    regionId: Rep[Int],
    userId: Rep[String],
    panoId: Rep[String],
    labelId: Rep[Int],
    labelType: Rep[String],
    lat: Rep[Double],
    lng: Rep[Double],
    severity: Rep[Option[Int]]
)
object LabelToClusterRep {
  given Shape[FlatShapeLevel, LabelToClusterRep, LabelToCluster, LabelToClusterRep] =
    LiftedRow.shape(LabelToClusterRep.apply.tupled)(LabelToCluster.apply.tupled)
}

class ClusteringSessionTableDef(tag: Tag) extends Table[ClusteringSession](tag, "clustering_session") {
  def clusteringSessionId: Rep[Int]             = column[Int]("clustering_session_id", O.PrimaryKey, O.AutoInc)
  def regionId: Rep[Int]                        = column[Int]("region_id")
  def thresholds: Rep[Seq[ClusteringThreshold]] = column[Seq[ClusteringThreshold]]("thresholds")
  // DEFAULT now() in the DB (O.Default holds a value, not an expression).
  def timestamp: Rep[OffsetDateTime] = column[OffsetDateTime]("timestamp")

  def * = (clusteringSessionId, regionId, thresholds, timestamp).mapTo[ClusteringSession]

  def region = foreignKey("clustering_session_region_id_fkey", regionId, TableQuery[RegionTableDef])(_.regionId)
}

@ImplementedBy(classOf[ClusteringSessionTable])
trait ClusteringSessionTableRepository {

  /**
   * Get the list of regions where labels needs to be re-clustered.
   *
   * We find the list of regions by determining which labels _should_ show up in the API and compare that to which
   * labels _are_ present in the API. Any mismatches indicate that labels in that region should be re-clustered.
   *
   * @return A sequence of region_ids that need to be re-clustered, wrapped in a DBIO action
   */
  def getRegionsToCluster: DBIO[Seq[Int]]

  /**
   * Get every region that clustering could produce output for, whether or not its labels have changed.
   *
   * The query above compares label *membership*, so a change that moves labels the clusterer already knows about --
   * an evolution that recomputes stored positions (#4818), a re-tuned clustering threshold -- flags no region at all
   * and never gets picked up. This is the list to use when the positions themselves changed and everything has to be
   * rebuilt. It is a superset of getRegionsToCluster: regions holding clusterable labels, plus regions reachable
   * through existing cluster data (so a region whose labels have all become ineligible is still cleaned up).
   *
   * @return A sequence of region_ids, wrapped in a DBIO action
   */
  def getAllRegionsToCluster: DBIO[Seq[Int]]

  /**
   * Returns labels that were placed by the specified user in the format needed for clustering.
   * @param regionId The region whose labels should be retrieved
   * @return A sequence of LabelToCluster objects wrapped in a DBIO action
   */
  def getLabelsToClusterInRegion(regionId: Int): DBIO[Seq[LabelToCluster]]

  /**
   * Deletes the clustering_session for the selected region_ids, cascading to delete `cluster` and `cluster_label`.
   * @param regionIds The list of region_ids whose clustering_sessions (and clusters) should be deleted
   * @return The number of clustering_sessions deleted, wrapped in a DBIO action
   */
  def deleteClusteringSessions(regionIds: Seq[Int]): DBIO[Int]

  /**
   * Insert a new clustering session, returning the new clustering_session_id.
   * @param newSess The new clustering session to insert
   * @return The new clustering_session_id wrapped in a DBIO action
   */
  def insert(newSess: ClusteringSession): DBIO[Int]

  /** @return When the city's newest clustering run was, and its thresholds. */
  def getClusteringSummary: DBIO[DatasetClusteringSummary]
}

@Singleton
class ClusteringSessionTable @Inject() (protected val dbConfigProvider: DatabaseConfigProvider, labelTable: LabelTable)(
    using ec: ExecutionContext
) extends ClusteringSessionTableRepository
    with HasDatabaseConfigProvider[MyPostgresProfile] {
  private val clusteringSessions = TableQuery[ClusteringSessionTableDef]
  private val clusterLabels      = TableQuery[ClusterLabelTableDef]
  private val labelsUnfiltered   = TableQuery[LabelTableDef]
  private val missions           = TableQuery[MissionTableDef]
  private val regions            = TableQuery[RegionTableDef]
  private val labelPoints        = TableQuery[LabelPointTableDef]
  private val streetEdgeRegions  = TableQuery[StreetEdgeRegionTableDef]

  // Get labels that should be in the API. Labels from high quality users that haven't been explicitly marked as
  // incorrect should be included, plus labels from low quality users that have been explicitly marked as correct.
  def labelsForApiQuery: Query[LabelToClusterRep, LabelToCluster, Seq] = for {
    m           <- missions
    r           <- regions if m.regionId === r.regionId
    (l, at, us) <- labelTable.labelsWithAuditTasksAndUserStats if l.missionId === m.missionId
    ser         <- streetEdgeRegions if l.streetEdgeId === ser.streetEdgeId
    lp          <- labelPoints if l.labelId === lp.labelId
    if r.deleted === false
    if l.correct || (us.highQuality && l.correct.isEmpty && !at.lowQuality)
    if lp.lat.isDefined && lp.lng.isDefined
  } yield LabelToClusterRep(ser.regionId, us.userId, l.panoId, l.labelId, l.labelTypeName, lp.lat.ifNull(-1d),
    lp.lng.ifNull(-1d), l.severity)

  // The labels that are currently present in the API, by the region their street belongs to now.
  private def labelsInApiQuery = for {
    cl  <- clusterLabels
    l   <- labelsUnfiltered if cl.labelId === l.labelId
    ser <- streetEdgeRegions if l.streetEdgeId === ser.streetEdgeId
  } yield (ser.regionId, l.labelId)

  def getRegionsToCluster: DBIO[Seq[Int]] = {
    // Find all mismatches between the two label lists using an outer join.
    labelsForApiQuery
      .joinFull(labelsInApiQuery)
      // FULL OUTER JOIN on label_id.
      .on { case (forApi, (_, inApiLabelId)) => forApi.labelId === inApiLabelId }
      // WHERE no_api.label_id IS NULL OR in_api.label_id IS NULL.
      .filter { case (forApi, inApi) => forApi.isEmpty || inApi.isEmpty }
      // COALESCE(no_api.region_id, in_api.region_id).
      .map { case (forApi, inApi) => forApi.map(_.regionId).ifNull(inApi.map { case (regionId, _) => regionId }) }
      .distinct // SELECT DISTINCT and flatten.
      .result
      .map(_.flatten)
  }

  def getAllRegionsToCluster: DBIO[Seq[Int]] = {
    // Both sides of the mismatch join above, plus regions that hold a clustering session, so this is a superset of
    // getRegionsToCluster by construction (that query can only return a region id one of those sides produced).
    val regionsInApi = labelsInApiQuery.map { case (regionId, _) => regionId }
    (labelsForApiQuery.map(_.regionId) ++ regionsInApi ++ clusteringSessions.map(_.regionId)).distinct.result
  }

  def getLabelsToClusterInRegion(regionId: Int): DBIO[Seq[LabelToCluster]] = {
    labelsForApiQuery.filter(_.regionId === regionId).result
  }

  def deleteClusteringSessions(regionIds: Seq[Int]): DBIO[Int] = {
    clusteringSessions.filter(_.regionId inSetBind regionIds).delete
  }

  def insert(newSess: ClusteringSession): DBIO[Int] = {
    (clusteringSessions returning clusteringSessions.map(_.clusteringSessionId)) += newSess
  }

  def getClusteringSummary: DBIO[DatasetClusteringSummary] = {
    clusteringSessions
      .sortBy(session => (session.timestamp.desc, session.clusteringSessionId.desc))
      .map(session => (session.timestamp, session.thresholds))
      .take(1)
      .result
      .headOption
      .map(newest => DatasetClusteringSummary(newest.map(_._1), newest.fold(Seq.empty)(_._2)))
  }
}
