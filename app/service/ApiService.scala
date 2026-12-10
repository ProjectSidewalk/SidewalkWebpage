package service

import com.google.inject.ImplementedBy
import formats.json.ClusterFormats.{ClusterSubmission, ClusteredLabelSubmission}
import models.api.{DailyStatRecord, *}
import models.cluster.*
import models.intersection.{IntersectionInfo, IntersectionStreetEnd, IntersectionTable}
import models.label.*
import models.place.PlaceTable
import models.region.{Region, RegionTable}
import models.street.{
  DemSourceCount,
  OsmWayTable,
  SidewalkPresenceTable,
  StreetEdgeInfo,
  StreetEdgeTable,
  StreetGradient,
  StreetGradientStats,
  StreetGradientTable
}
import models.user.UserStatTable
import models.utils.BackgroundJobRunTable
import models.utils.MyPostgresProfile.api.*
import models.utils.{ClusteringThreshold, ConfigTable, LatLngBBox, MyPostgresProfile, SpatialQueryType, SqlFragments}
import models.validation.LabelValidationTable
import org.apache.pekko.stream.scaladsl.Source
import org.geotools.geometry.jts.JTSFactoryFinder
import org.locationtech.jts.geom.{Coordinate, GeometryFactory}
import play.api.Configuration
import play.api.cache.AsyncCacheApi
import play.api.db.slick.{DatabaseConfigProvider, HasDatabaseConfigProvider}
import play.api.i18n.{Lang, MessagesApi}
import slick.sql.SqlStreamingAction

import java.time.temporal.ChronoUnit
import java.time.{LocalDate, OffsetDateTime, ZoneOffset}
import javax.inject.*
import scala.concurrent.duration.DurationInt
import scala.concurrent.{ExecutionContext, Future}

object ApiService {

  /** Where [[ApiService.getDatasetSummary]] keeps its answer; a spec removes it to read fresh numbers. */
  val DatasetSummaryCacheKey: String = "api:dataset-summary:v1"

  /**
   * How far the dataset's box reaches past its streets: a label sits on the sidewalk beside one, not on its line.
   * On prod every label outside the bare box was within 72 m of it, or else over 250 m away and misplaced.
   */
  val DatasetBBoxPaddingMeters: Double = 100
}

@ImplementedBy(classOf[ApiServiceImpl])
trait ApiService {

  def selectStreetsIntersecting(spatialQueryType: SpatialQueryType, bbox: LatLngBBox): Future[Seq[StreetEdgeInfo]]

  def getRegionsFullyInsideBbox(bbox: LatLngBBox): Future[Seq[Region]]

  /** Streams lean per-cluster scoring inputs for the v3 AccessScore endpoints (#3855). */
  def getClusterScoreRows(
      spatialQueryType: SpatialQueryType,
      bbox: LatLngBBox,
      labelTypes: Set[String],
      batchSize: Int
  ): Source[ClusterScoreRow, ?]

  /** Returns the length in meters of each given street edge, used to length-weight region AccessScores (#3855). */
  def getStreetLengths(streetEdgeIds: Seq[Int]): Future[Map[Int, Double]]

  /** One street's length in meters, if the public street APIs serve it (open, not the tutorial's); None otherwise. */
  def getServedStreetLength(streetEdgeId: Int): Future[Option[Double]]

  /** The OSM name of each given street edge, for the AccessScore API's `street_name`; unnamed streets are absent. */
  def getStreetNames(streetEdgeIds: Seq[Int]): Future[Map[Int, String]]

  /** Slope statistics of each given street edge (#5223); a street that has not been sampled is absent. */
  def getStreetGradientStats(streetEdgeIds: Seq[Int]): Future[Map[Int, StreetGradientStats]]

  /**
   * One street's full gradient row, elevation profile included, with whether the street's geometry has changed
   * since it was sampled; None if it has not been sampled.
   */
  def getStreetGradient(streetEdgeId: Int): Future[Option[(StreetGradient, Boolean)]]

  /** The elevation models this city's served streets were sampled from, with their counts, most streets first. */
  def getStreetGradientSourceCounts: Future[Seq[DemSourceCount]]

  /** The intersections at the ends of the streets the filter selects, with what AccessScore needs to score them (#5095). */
  def getIntersectionsForStreets(spatialQueryType: SpatialQueryType, bbox: LatLngBBox): Future[Seq[IntersectionInfo]]

  /** The (street end → intersection) links of the streets the filter selects (#5095). */
  def getStreetEnds(spatialQueryType: SpatialQueryType, bbox: LatLngBBox): Future[Seq[IntersectionStreetEnd]]

  /** Resolves a region id to its bounding box, or None if no such (non-deleted) region exists. */
  def getRegionBBox(regionId: Int): Future[Option[LatLngBBox]]

  /** Resolves a region name to its (region id, bounding box), or None if no such (non-deleted) region exists. */
  def resolveRegionByName(regionName: String): Future[Option[(Int, LatLngBBox)]]

  /** When the named background job last finished successfully, or None if it never has on this deployment. */
  def lastSuccessfulJobFinish(jobName: String): Future[Option[OffsetDateTime]]

  def getLabelCVMetadata(batchSize: Int): Source[LabelCVMetadata, ?]

  def getLabelsToClusterInRegion(regionId: Int): Future[Seq[LabelToCluster]]

  /**
   * Regions for a clustering run: those whose label membership has changed, or every region when allRegions is set.
   *
   * @param allRegions Force a full rebuild, for when the labels' positions changed but the membership did not
   */
  def getRegionsToCluster(allRegions: Boolean): Future[Seq[Int]]

  /**
   * Submits clustering results for a region.
   *
   * @param regionId The region ID of the region whose clustering results are being submitted.
   * @param clusters The clusters created.
   * @param labels The labels used to create the clusters.
   * @param thresholds Cutoff points used to determine max distance between points in a cluster for each label type.
   * @return The ID of the clustering session created.
   */
  def submitClusteringResults(
      regionId: Int,
      clusters: Seq[ClusterSubmission],
      labels: Seq[ClusteredLabelSubmission],
      thresholds: Seq[ClusteringThreshold]
  ): Future[Int]

  /**
   * Gets the count of labels used in clustering and number of clusters created.
   */
  def getClusteringInfo: Future[(Int, Int)]

  /** The v3 APIs * */
  /**
   * Gets all street types with their counts from the database.
   *
   * @return A future containing a sequence of StreetTypeForApi objects
   */
  def getStreetTypes(lang: Lang): Future[Seq[StreetTypeForApi]]

  /**
   * Retrieves streets based on the provided filters and returns them as a reactive stream source.
   *
   * @param filters   The filters to apply when retrieving streets.
   * @param batchSize The number of records to fetch in each batch from the database.
   * @return          A reactive stream source that emits StreetDataForApi objects.
   */
  def getStreets(filters: StreetFiltersForApi, batchSize: Int): Source[StreetDataForApi, ?]

  /**
   * Retrieves sidewalk presence per block face (#5279) based on the provided filters, as a reactive stream source.
   *
   * @param filters   The filters to apply.
   * @param batchSize The number of records to fetch in each batch from the database.
   * @return          A reactive stream source that emits SidewalkPresenceForApi objects.
   */
  def getSidewalkPresence(filters: SidewalkPresenceFiltersForApi, batchSize: Int): Source[SidewalkPresenceForApi, ?]

  /** Streams the places (#5311) matching the filters. */
  def getPlaces(filters: PlaceFiltersForApi, batchSize: Int): Source[PlaceForApi, ?]

  /**
   * Retrieves regions based on the provided filters and returns them as a reactive stream source.
   *
   * @param filters   The filters to apply when retrieving regions.
   * @param batchSize The number of records to fetch in each batch from the database.
   * @return          A reactive stream source that emits RegionDataForApi objects.
   */
  def getRegions(filters: RegionFiltersForApi, batchSize: Int): Source[RegionDataForApi, ?]

  /**
   * Retrieves the region with the most labels from the database.
   *
   * @return A `Future` containing an `Option` of `RegionDataForApi`. The `Option` will be:
   *         - `Some(region)` if a region with the most labels exists.
   *         - `None` if no region has any labels.
   */
  def getRegionWithMostLabels: Future[Option[RegionDataForApi]]

  /**
   * Retrieves label clusters based on the provided filters and returns them as a reactive stream source.
   *
   * @param filters   The filters to apply when retrieving label clusters
   * @param batchSize The number of records to fetch in each batch from the database
   * @return          A reactive stream source that emits `LabelClusterForApi` objects
   */
  def getLabelClusters(filters: LabelClusterFiltersForApi, batchSize: Int): Source[LabelClusterForApi, ?]

  /**
   * Sets up streaming query to get raw labels with filters.
   *
   * @param filters The filters to apply to the label data.
   * @param batchSize The size of each batch of data to fetch.
   * @return A source of label data.
   */
  def getRawLabels(filters: RawLabelFiltersForApi, batchSize: Int): Source[LabelDataForApi, ?]

  /**
   * Gets all label types and transforms them into LabelTypeForApi objects, including icon paths and colors.
   *
   * @param lang The language to use for the localized display name and description
   * @return Every label type's details, in canonical order
   */
  def getLabelTypes(lang: Lang): Seq[LabelTypeForApi]

  /**
   * Gets user statistics with optional filtering parameters applied at the database level.
   *
   * @param minLabels Optional minimum number of labels a user must have.
   * @param minMetersExplored Optional minimum meters explored a user must have.
   * @param highQualityOnly Optional filter to include only high quality users if true.
   * @param minAccuracy Optional minimum label accuracy a user must have.
   * @return A Future containing a sequence of UserStatForApi objects that match the filters.
   */
  def getUserStats(
      minLabels: Option[Int] = None,
      minMetersExplored: Option[Double] = None,
      highQualityOnly: Boolean = false,
      minAccuracy: Option[Double] = None
  ): Future[Seq[UserStatForApi]]

  def getOverallStats(filterLowQuality: Boolean): Future[ProjectSidewalkStats]

  /**
   * Sums up what the record endpoints serve with no filter set, which for four of them means inside the city's map
   * bounds. Kept for ten minutes: it reads every label and vote, about two seconds on a large city.
   */
  def getDatasetSummary: Future[DatasetSummary]

  /**
   * Returns daily label and validation counts for the current city, split by human vs AI and label type.
   *
   * Runs two DB queries concurrently (labels by time_created, validations by end_timestamp) then merges
   * them into one sequence keyed by (date, labelType).
   *
   * @param startDate        Inclusive start date (Pacific time); no lower bound if None.
   * @param endDate          Inclusive end date; no upper bound if None.
   * @param filterLowQuality If true, restrict to high-quality users (mirrors overallStats).
   * @return                 Merged sequence of DailyStatRecord, sorted by date then label type.
   */
  def getOverallStatsByDay(
      startDate: Option[LocalDate],
      endDate: Option[LocalDate],
      filterLowQuality: Boolean
  ): Future[Seq[DailyStatRecord]]

  /**
   * Retrieves validation data based on the provided filters and returns them as a reactive stream source.
   *
   * @param filters   The filters to apply when retrieving validations.
   * @param batchSize The number of records to fetch in each batch from the database.
   * @return          A reactive stream source that emits ValidationDataForApi objects.
   */
  def getValidations(filters: ValidationFiltersForApi, batchSize: Int): Source[ValidationDataForApi, ?]

  /**
   * Streams edits to labels' severity and tags (#2575) matching the filters.
   *
   * @param filters   The filters to apply when retrieving edits.
   * @param batchSize The number of records to fetch in each batch from the database.
   */
  def getLabelEdits(filters: LabelEditFiltersForApi, batchSize: Int): Source[LabelEditDataForApi, ?]

  /**
   * Retrieves all validation result types with their counts.
   * @return A future containing a sequence of ValidationResultTypeForApi objects
   */
  def getValidationResultTypes: Future[Seq[ValidationResultTypeForApi]]
}

@Singleton
class ApiServiceImpl @Inject() (
    protected val dbConfigProvider: DatabaseConfigProvider,
    cacheApi: AsyncCacheApi,
    messagesApi: MessagesApi,
    config: Configuration,
    clusterTable: ClusterTable,
    streetEdgeTable: StreetEdgeTable,
    osmWayTable: OsmWayTable,
    streetGradientTable: StreetGradientTable,
    sidewalkPresenceTable: SidewalkPresenceTable,
    placeTable: PlaceTable,
    regionTable: RegionTable,
    labelTable: LabelTable,
    userStatTable: UserStatTable,
    clusteringSessionTable: ClusteringSessionTable,
    clusterLabelTable: ClusterLabelTable,
    intersectionTable: IntersectionTable,
    backgroundJobRunTable: BackgroundJobRunTable,
    labelValidationTable: LabelValidationTable,
    labelEditTable: LabelEditTable,
    configTable: ConfigTable
)(using ec: ExecutionContext)
    extends ApiService
    with HasDatabaseConfigProvider[MyPostgresProfile] {
  val gf: GeometryFactory = JTSFactoryFinder.getGeometryFactory

  /**
   * Sets up a streaming query to fetch data from the database in batches, planned per run (see [[planEachRun]]).
   *
   * @param query The SQL streaming action to execute.
   * @param batchSize The number of records to fetch in each batch from the database.
   * @tparam A The type of records being fetched.
   * @return A reactive stream source that emits records of type A.
   */
  private def setUpStreamFromDb[A](
      query: SqlStreamingAction[Vector[A], A, Effect.Read],
      batchSize: Int
  ): Source[A, ?] = {
    Source.fromPublisher(db.stream(planEachRun(query.withStatementParameters(fetchSize = batchSize))))
  }

  /**
   * Has Postgres plan the query for this run's own values. The API binds its filters as parameters, and after a few
   * identical calls Postgres would otherwise switch to one reused plan, which was 2-3x slower for whole-city requests.
   *
   * @return The same action, run in a transaction that plans it afresh.
   */
  private def planEachRun[R, S <: NoStream, E <: Effect](action: DBIOAction[R, S, E]) =
    SqlFragments.withLocalSetting("plan_cache_mode", "force_custom_plan")(action)

  def getStreets(filters: StreetFiltersForApi, batchSize: Int): Source[StreetDataForApi, ?] = {
    setUpStreamFromDb(streetEdgeTable.getStreetsForApi(filters), batchSize)
  }

  def getSidewalkPresence(
      filters: SidewalkPresenceFiltersForApi,
      batchSize: Int
  ): Source[SidewalkPresenceForApi, ?] = {
    setUpStreamFromDb(sidewalkPresenceTable.getSidewalkPresenceForApi(filters), batchSize)
  }

  def getPlaces(filters: PlaceFiltersForApi, batchSize: Int): Source[PlaceForApi, ?] = {
    setUpStreamFromDb(placeTable.getPlacesForApi(filters), batchSize)
  }

  def getRegions(filters: RegionFiltersForApi, batchSize: Int): Source[RegionDataForApi, ?] = {
    setUpStreamFromDb(regionTable.getRegionsForApi(filters), batchSize)
  }

  def getLabelClusters(filters: LabelClusterFiltersForApi, batchSize: Int): Source[LabelClusterForApi, ?] = {
    setUpStreamFromDb(clusterTable.getLabelClustersV3(filters), batchSize)
  }

  def getRegionWithMostLabels: Future[Option[RegionDataForApi]] =
    db.run(regionTable.getRegionWithMostLabelsForApi)

  def getRawLabels(filters: RawLabelFiltersForApi, batchSize: Int): Source[LabelDataForApi, ?] = {
    setUpStreamFromDb(labelTable.getLabelDataWithFilters(filters), batchSize)
  }

  def getLabelTypes(lang: Lang): Seq[LabelTypeForApi] = {
    LabelType.ordered.map { labelType =>
      LabelTypeForApi(
        name = labelType.name,
        displayName = messagesApi(labelType.nameKey)(using lang),
        description = messagesApi(labelType.descriptionKey)(using lang),
        iconUrl = labelType.iconUrl,
        smallIconUrl = labelType.smallIconUrl,
        tinyIconUrl = labelType.tinyIconUrl,
        color = labelType.color,
        accessImpact = labelType.accessImpact.name,
        ratingScale = labelType.ratingScale.name,
        isPrimary = LabelType.primaryLabelTypes.contains(labelType),
        isPrimaryValidate = LabelType.primaryValidateLabelTypes.contains(labelType)
      )
    }
  }

  def selectStreetsIntersecting(spatialQueryType: SpatialQueryType, bbox: LatLngBBox): Future[Seq[StreetEdgeInfo]] =
    db.run(streetEdgeTable.selectStreetsIntersecting(spatialQueryType, bbox))

  def getRegionsFullyInsideBbox(bbox: LatLngBBox): Future[Seq[Region]] =
    db.run(regionTable.getRegionsFullyInsideBbox(bbox))

  def getClusterScoreRows(
      spatialQueryType: SpatialQueryType,
      bbox: LatLngBBox,
      labelTypes: Set[String],
      batchSize: Int
  ): Source[ClusterScoreRow, ?] = {
    setUpStreamFromDb(clusterTable.getClusterScoreRows(spatialQueryType, bbox, labelTypes), batchSize)
  }

  def getIntersectionsForStreets(spatialQueryType: SpatialQueryType, bbox: LatLngBBox): Future[Seq[IntersectionInfo]] =
    db.run(planEachRun(intersectionTable.getIntersectionsForStreets(spatialQueryType, bbox)))

  def getStreetEnds(spatialQueryType: SpatialQueryType, bbox: LatLngBBox): Future[Seq[IntersectionStreetEnd]] =
    db.run(planEachRun(intersectionTable.getStreetEnds(spatialQueryType, bbox)))

  def getStreetLengths(streetEdgeIds: Seq[Int]): Future[Map[Int, Double]] =
    db.run(streetEdgeTable.getStreetLengths(streetEdgeIds))

  def getServedStreetLength(streetEdgeId: Int): Future[Option[Double]] =
    db.run(streetEdgeTable.getServedStreetLength(streetEdgeId))

  def getStreetNames(streetEdgeIds: Seq[Int]): Future[Map[Int, String]] =
    db.run(osmWayTable.getStreetNames(streetEdgeIds))

  def getStreetGradientStats(streetEdgeIds: Seq[Int]): Future[Map[Int, StreetGradientStats]] =
    db.run(streetGradientTable.getStats(streetEdgeIds))

  def getStreetGradient(streetEdgeId: Int): Future[Option[(StreetGradient, Boolean)]] = db.run(for {
    gradient <- streetGradientTable.getForStreet(streetEdgeId)
    stale    <- streetGradientTable.isStale(streetEdgeId)
  } yield gradient.map(g => (g, stale.getOrElse(false))))

  def getStreetGradientSourceCounts: Future[Seq[DemSourceCount]] =
    db.run(streetGradientTable.sourceCounts(streetEdgeTable.streets.map(_.streetEdgeId)))

  /** Derives a lat/lng bounding box from a region's MultiPolygon envelope (geometry is stored in EPSG:4326). */
  private def regionToBBox(region: Region): LatLngBBox = {
    val env = region.geom.getEnvelopeInternal
    LatLngBBox(minLat = env.getMinY, minLng = env.getMinX, maxLat = env.getMaxY, maxLng = env.getMaxX)
  }

  def getRegionBBox(regionId: Int): Future[Option[LatLngBBox]] =
    db.run(regionTable.getRegion(regionId)).map(_.map(regionToBBox))

  def resolveRegionByName(regionName: String): Future[Option[(Int, LatLngBBox)]] =
    db.run(regionTable.getRegionByName(regionName)).map(_.map(r => (r.regionId, regionToBBox(r))))

  def lastSuccessfulJobFinish(jobName: String): Future[Option[OffsetDateTime]] =
    db.run(backgroundJobRunTable.lastSuccessfulFinish(jobName))

  def getLabelCVMetadata(batchSize: Int): Source[LabelCVMetadata, ?] = {
    Source.fromPublisher(
      db.stream(labelTable.getLabelCVMetadata.transactionally.withStatementParameters(fetchSize = batchSize))
    )
  }

  def getUserStats(
      minLabels: Option[Int] = None,
      minMetersExplored: Option[Double] = None,
      highQualityOnly: Boolean = false,
      minAccuracy: Option[Double] = None
  ): Future[Seq[UserStatForApi]] = {
    // Uses the database-level filtering method for improved performance.
    db.run(userStatTable.getStatsForApiWithFilters(minLabels, minMetersExplored, highQualityOnly, minAccuracy))
  }

  def getOverallStats(filterLowQuality: Boolean): Future[ProjectSidewalkStats] = {
    // Get city launch date and avg timestamp from last 100 labels to include in the query results.
    val cityId: String     = config.get[String]("city-id")
    val launchDate: String = config.get[String](s"city-params.launch-date.$cityId")
    db.run(for {
      avgLabelDate <- labelTable.recentLabelsAvgLabelDate(100)
      overallStats <- labelTable.getOverallStatsForApi(filterLowQuality, launchDate, avgLabelDate)
    } yield overallStats)
  }

  def getDatasetSummary: Future[DatasetSummary] =
    cacheApi.getOrElseUpdate[DatasetSummary](ApiService.DatasetSummaryCacheKey, 10.minutes) {
      // Planned for the real box: a plan that guesses it is small reads the labels by index, ten times slower.
      db.run(
        planEachRun(
          for {
            served                                 <- configTable.getCityMapParams.map(_.bounds)
            openRegions                            <- regionTable.regionsExtent
            labels                                 <- labelTable.getLabelSummaryForApi(served)
            (votes, humanValidators, aiValidators) <- labelValidationTable.getValidationSummaryForApi
            labelEdits                             <- labelEditTable.countLabelEditsForApi
            clusters                               <- clusterTable.countClustersForApi(served)
            streets                                <- streetEdgeTable.countStreetsForApi(served)
            regions                                <- regionTable.countRegionsForApi(served)
            clustering                             <- clusteringSessionTable.getClusteringSummary
          } yield DatasetSummary(
            (openRegions ++ labels.labeledStreets)
              .reduceOption(_.union(_))
              .map(_.padded(ApiService.DatasetBBoxPaddingMeters)),
            labels,
            votes,
            labelEdits,
            clusters,
            streets,
            regions,
            humanValidators,
            aiValidators,
            clustering,
            OffsetDateTime.now(ZoneOffset.UTC).truncatedTo(ChronoUnit.SECONDS)
          )
        )
      )
    }

  def getLabelsToClusterInRegion(regionId: Int): Future[Seq[LabelToCluster]] =
    db.run(clusteringSessionTable.getLabelsToClusterInRegion(regionId))

  def getRegionsToCluster(allRegions: Boolean): Future[Seq[Int]] = {
    // The list of regions that need re-clustering because their underlying labels have changed, or every region when
    // the caller is forcing a rebuild. This reads only: a region's old clusters are dropped inside
    // submitClusteringResults' transaction, so the API keeps serving them until that region's re-cluster commits
    // (#2507) -- which is what lets even a forced full rebuild run without an empty-cluster window.
    db.run(
      if (allRegions) clusteringSessionTable.getAllRegionsToCluster else clusteringSessionTable.getRegionsToCluster
    )
  }

  def submitClusteringResults(
      regionId: Int,
      clusters: Seq[ClusterSubmission],
      labels: Seq[ClusteredLabelSubmission],
      thresholds: Seq[ClusteringThreshold]
  ): Future[Int] = {
    val timestamp = OffsetDateTime.now
    db.run((for {
      // Delete this region's old clusters and insert the new ones in a single transaction so API readers never see the
      // region empty mid-clustering: they get the previous clusters until this swap commits (#2507). Cascades to
      // cluster/cluster_label via ON DELETE CASCADE.
      _ <- clusteringSessionTable.deleteClusteringSessions(Seq(regionId))

      // Add the corresponding entry to the clustering_session table.
      sessionId: Int <- clusteringSessionTable.insert(ClusteringSession(0, regionId, thresholds, timestamp))

      // Query the db for the closest street for each cluster. These run batched under the hood.
      streetIds: Seq[Int] <- labelTable.getStreetEdgeIdClosestToLatLngs(clusters.map(c => (c.lat, c.lng)))

      // Turn each cluster into a Cluster object.
      clusterObjs: Seq[Cluster] =
        clusters.zip(streetIds).map { case (cluster, streetId) =>
          val geom = gf.createPoint(Coordinate(cluster.lng, cluster.lat))
          Cluster(0, sessionId, LabelType.valueOf(cluster.labelType), streetId, geom, cluster.severity, None)
        }

      // Bulk insert clusters and return their newly created IDs in the same order.
      clusterIds: Seq[Int] <- clusterTable.saveMultiple(clusterObjs)

      // Map input clusters to their new clusterId.
      clusterIdsMap: Map[Int, Int] = clusters
        .zip(clusterIds)
        .map { case (c, clusterId) => (c.clusterNum, clusterId) }
        .toMap

      // Add all the associated labels to the cluster_label table.
      clusterLabels = labels.map { label => ClusterLabel(0, clusterIdsMap(label.clusterNum), label.labelId) }
      _ <- clusterLabelTable.insertMultiple(clusterLabels)

      // Point this session's corner-type clusters at the intersection they sit at (#5095), in the same swap so the
      // region is never served with its ramps unattributed.
      _ <- intersectionTable.attributeClusters(
        AccessScoreCalculator.intersectionTypeNames,
        AccessScoreCalculator.attributionRadiusMeters,
        Some(sessionId)
      )
    } yield sessionId).transactionally)
  }

  def getClusteringInfo: Future[(Int, Int)] = {
    db.run(for {
      labelCount   <- clusterLabelTable.countClusterLabels
      clusterCount <- clusterTable.countClusters
    } yield (labelCount, clusterCount))
  }

  def getStreetTypes(lang: Lang): Future[Seq[StreetTypeForApi]] = {
    db.run(streetEdgeTable.getStreetTypes).map { wayTypeCounts =>
      // Transform to StreetTypeForApi objects with descriptions.
      wayTypeCounts
        .sortBy { case (wayType, _) => wayType.name }
        .map { case (wayType, count) =>
          val description: String = messagesApi(s"way.type.${wayType.name.replace("_", ".")}")(using lang)
          StreetTypeForApi(wayType.name, description, count)
        }
    }
  }

  def getOverallStatsByDay(
      startDate: Option[LocalDate],
      endDate: Option[LocalDate],
      filterLowQuality: Boolean
  ): Future[Seq[DailyStatRecord]] = {
    val labelsFuture      = db.run(labelTable.getDailyLabelStats(startDate, endDate, filterLowQuality))
    val validationsFuture = db.run(labelValidationTable.getDailyValidationStats(startDate, endDate, filterLowQuality))
    for {
      labels      <- labelsFuture
      validations <- validationsFuture
    } yield DailyStatRecord.merge(labels, validations)
  }

  def getValidations(filters: ValidationFiltersForApi, batchSize: Int): Source[ValidationDataForApi, ?] = {
    // NOTE can't use `setUpStreamFromDb` here bc we need to call `mapResult` to convert to `ValidationFiltersForApi`.
    Source.fromPublisher(
      db.stream(
        labelValidationTable
          .getValidationsForApi(filters)
          .result
          .transactionally
          .withStatementParameters(fetchSize = batchSize)
      ).mapResult(labelValidationTable.tupleToValidationDataForApi)
    )
  }

  def getLabelEdits(filters: LabelEditFiltersForApi, batchSize: Int): Source[LabelEditDataForApi, ?] = {
    Source.fromPublisher(
      db.stream(
        labelEditTable
          .getLabelEditsForApi(filters)
          .result
          .transactionally
          .withStatementParameters(fetchSize = batchSize)
      ).mapResult(labelEditTable.tupleToLabelEditDataForApi)
    )
  }

  def getValidationResultTypes: Future[Seq[ValidationResultTypeForApi]] = {
    db.run(labelValidationTable.getValidationResultTypes)
  }
}
