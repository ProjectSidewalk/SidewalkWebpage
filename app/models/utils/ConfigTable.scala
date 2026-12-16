package models.utils

import com.google.inject.ImplementedBy
import models.api.{AggregateStats, DailyLabelStat, DailyValidationStat, LabelTypeStats}
import models.label.LabelType
import models.street.StreetEdgeTableDef
import models.utils.MyPostgresProfile.api.{given, *}
import play.api.db.slick.{DatabaseConfigProvider, HasDatabaseConfigProvider}
import service.{
  CityScorecard,
  CityStoryStats,
  ContributorKind,
  ContributorWindowActivity,
  DailyBaselineRow,
  DailyContributorActivity,
  NewContributorCityRow,
  PriorWork,
  WeeklyPoint
}
import slick.jdbc.GetResult

import java.time.{LocalDate, OffsetDateTime, ZoneOffset}
import javax.inject.*
import scala.concurrent.ExecutionContext

/**
 * Who a city's residents should contact for repairs and service requests (#5462). The landing page names it so
 * nobody mistakes Project Sidewalk for an official reporting channel.
 *
 * @param name How the landing page names the agency, as it reads mid-sentence (e.g. "the City of Burnaby").
 * @param url  The agency's own contact page, always https.
 */
case class OfficialContact(name: String, url: String)

case class MapParams(
    centerLat: Double,
    centerLng: Double,
    zoom: Double,
    lat1: Double,
    lng1: Double,
    lat2: Double,
    lng2: Double
) {

  /** The box a `/v3/api` request with no place filter is limited to: the city's map bounds. */
  def bounds: LatLngBBox = LatLngBBox(
    minLat = math.min(lat1, lat2),
    minLng = math.min(lng1, lng2),
    maxLat = math.max(lat1, lat2),
    maxLng = math.max(lng1, lng2)
  )
}

case class Config(
    openStatus: String,
    mapathonEventLink: Option[String],
    cityMapParams: MapParams,
    tutorialStreetEdgeID: Int,
    offsetHours: Int,
    makeCrops: Boolean,
    excludedTags: Seq[ExcludedTag]
)

/**
 * One city's headline totals, as the landing page, the Leaderboard and the stats APIs all report them (#6092).
 *
 * @param kmMapped         Kilometers of mapped streets ([[FilteredTables.mappedStreets]]).
 * @param totalLabels      Labels that count ([[FilteredTables.labels]]), AI's included.
 * @param aiLabels         The labels in `totalLabels` placed by an AI account.
 * @param totalValidations Votes by users who count, AI's and voided ones included.
 * @param aiValidations    The votes in `totalValidations` cast by an AI account.
 */
case class CityHeadlineStats(
    kmMapped: Double,
    totalLabels: Int,
    aiLabels: Int,
    totalValidations: Int,
    aiValidations: Int
) {

  /** People's share: the number shown big, with AI's in its caption. */
  def peopleLabels: Int      = totalLabels - aiLabels
  def peopleValidations: Int = totalValidations - aiValidations

  /** @return The mapped distance in the reader's unit: kilometers, or miles when not `metric`. */
  def mappedDistance(metric: Boolean): Double =
    if (metric) kmMapped else kmMapped * 1000 * CommonUtils.METERS_TO_MILES
}

/** How much a city's typical contributor labels and validates, and how fast they validate; zeros when nobody has. */
case class CityContributorOutput(
    labelMedian: Double,
    labelP90: Double,
    numLabelers: Int,
    validationMedian: Double,
    validationP90: Double,
    numValidators: Int,
    validationSecondsMedian: Double
)

class ConfigTableDef(tag: Tag) extends Table[Config](tag, "config") {
  // CHECK (open_status IN ('fully', 'partially')) in the DB (no Slick DSL for CHECK constraints).
  def openStatus: Rep[String]                = column[String]("open_status")
  def mapathonEventLink: Rep[Option[String]] = column[Option[String]]("mapathon_event_link")
  def cityCenterLat: Rep[Double]             = column[Double]("city_center_lat")
  def cityCenterLng: Rep[Double]             = column[Double]("city_center_lng")
  def southwestBoundaryLat: Rep[Double]      = column[Double]("southwest_boundary_lat")
  def southwestBoundaryLng: Rep[Double]      = column[Double]("southwest_boundary_lng")
  def northeastBoundaryLat: Rep[Double]      = column[Double]("northeast_boundary_lat")
  def northeastBoundaryLng: Rep[Double]      = column[Double]("northeast_boundary_lng")
  def defaultMapZoom: Rep[Double]            = column[Double]("default_map_zoom")
  def tutorialStreetEdgeID: Rep[Int]         = column[Int]("tutorial_street_edge_id")
  def offsetHours: Rep[Int]                  = column[Int]("update_offset_hours")
  def makeCrops: Rep[Boolean]                = column[Boolean]("make_crops", O.Default(true))
  // CHECK (jsonb_typeof(excluded_tags) = 'array') in the DB, so the empty default is '[]' and not '{}'.
  def excludedTags: Rep[Seq[ExcludedTag]] = column[Seq[ExcludedTag]]("excluded_tags", O.Default(Seq.empty))
  // Left out of `*` so the Config mapping stays as is. CHECKs in the DB: both columns are NULL or both are set, the
  // name is 1-100 characters once trimmed, and the URL starts with https:// and is at most 500 characters. The caps match
  // ConfigService.OfficialContactMaxNameLength / OfficialContactMaxUrlLength.
  def officialContactName: Rep[Option[String]] = column[Option[String]]("official_contact_name")
  def officialContactUrl: Rep[Option[String]]  = column[Option[String]]("official_contact_url")

  override def * = (
    openStatus,
    mapathonEventLink,
    (cityCenterLat, cityCenterLng, defaultMapZoom, southwestBoundaryLat, southwestBoundaryLng, northeastBoundaryLat,
      northeastBoundaryLng).mapTo[MapParams],
    tutorialStreetEdgeID,
    offsetHours,
    makeCrops,
    excludedTags
  ).mapTo[Config]

  def tutorialStreetEdge =
    foreignKey("config_tutorial_street_edge_id_fkey", tutorialStreetEdgeID, TableQuery[StreetEdgeTableDef])(
      _.streetEdgeId
    )
}

@ImplementedBy(classOf[ConfigTable])
trait ConfigTableRepository {}

@Singleton
class ConfigTable @Inject() (protected val dbConfigProvider: DatabaseConfigProvider)(using ec: ExecutionContext)
    extends ConfigTableRepository
    with HasDatabaseConfigProvider[MyPostgresProfile] {

  val config = TableQuery[ConfigTableDef]

  def getCityMapParams: DBIO[MapParams] = {
    config.result.head.map(_.cityMapParams)
  }

  /**
   * Gets the map parameters from a specific schema. This allows querying data from other city schemas.
   *
   * The method uses an explicit schema reference in the SQL query to access the config table in a different schema.
   * This enables retrieving map parameters for cities other than the current one.
   *
   * @param schema The database schema to query
   * @return DBIO action that returns MapParams from the specified schema
   * @throws NoSuchElementException if no map parameters are found in the specified schema
   */
  def getCityMapParamsBySchema(schema: String): DBIO[MapParams] = {
    given getResult: GetResult[MapParams] = r =>
      MapParams(r.nextDouble(), r.nextDouble(), r.nextDouble(), r.nextDouble(), r.nextDouble(), r.nextDouble(),
        r.nextDouble())

    // SQL query with explicit schema reference using double quotes for proper PostgreSQL schema qualification.
    sql"""
      SELECT city_center_lat, city_center_lng, default_map_zoom,
             southwest_boundary_lat, southwest_boundary_lng, northeast_boundary_lat, northeast_boundary_lng
      FROM "#$schema".config
    """
      .as[MapParams]
      .map { rows =>
        rows.headOption.getOrElse {
          // Throw an exception if no results were found.
          throw new NoSuchElementException(s"No map parameters found in schema: $schema")
        }
      }
  }

  /**
   * Whether the schema has replaced its label_type lookup table with the label_type enum (373.sql). Each city is its
   * own app instance, so until every deployment is past 373 the fan-out SQL below has to read whichever shape the
   * other city's schema currently has, or that city errors out and silently drops out of the aggregate surfaces. The
   * lookup table's absence is the signal, since 373 drops it in the same transaction that types the columns. Delete
   * this probe and the lookup-table arms of LabelTypeSql once the release is on every server (#5118).
   *
   * @param schema The database schema to probe.
   * @return       DBIO yielding true when the schema is on the enum shape.
   */
  private def schemaHasLabelTypeEnum(schema: String): DBIO[Boolean] =
    if (schemasOnLabelTypeEnum.contains(schema)) DBIO.successful(true)
    else
      sql"""SELECT to_regclass('"#$schema".label_type') IS NULL""".as[Boolean].head.map { hasEnum =>
        if (hasEnum) { val _ = schemasOnLabelTypeEnum.add(schema) }
        hasEnum
      }

  // Only the enum answer is remembered: a schema never leaves the enum (outside a dev revert, cleared by a restart),
  // while a "not yet" is re-asked so a city's migration is picked up without a redeploy. Saves four probes per city
  // per dashboard load.
  private val schemasOnLabelTypeEnum = java.util.concurrent.ConcurrentHashMap.newKeySet[String]()

  /**
   * Whether a city's schema has evolution 395 (votes record the label type they judged). Some servers may lag behind.
   * Remove once 395 is on every server (#5458).
   *
   * @param schema The database schema to probe.
   * @return       DBIO yielding true when label_validation has a label_type column.
   */
  private def schemaHasValidationLabelType(schema: String): DBIO[Boolean] =
    if (schemasWithValidationLabelType.contains(schema)) DBIO.successful(true)
    else
      columnExists(schema, "label_validation", "label_type").map { hasColumn =>
        if (hasColumn) { val _ = schemasWithValidationLabelType.add(schema) }
        hasColumn
      }

  /**
   * Whether a city's schema has this column yet. Some cities may not have run the newest evolution.
   *
   * @return True if the column exists.
   */
  private def columnExists(schema: String, tableName: String, column: String): DBIO[Boolean] =
    sql"""
      SELECT EXISTS (
          SELECT 1 FROM information_schema.columns
          WHERE table_schema = $schema AND table_name = $tableName AND column_name = $column
      )""".as[Boolean].head

  // Only a "yes" is cached, like schemasOnLabelTypeEnum.
  private val schemasWithValidationLabelType = java.util.concurrent.ConcurrentHashMap.newKeySet[String]()

  /**
   * SQL fragments for reading a label's type in another city's schema, in whichever of the two shapes it has (see
   * schemaHasLabelTypeEnum).
   *
   * @param schema  The database schema being queried.
   * @param hasEnum Whether that schema is past 373.
   */
  private case class LabelTypeSql(schema: String, hasEnum: Boolean) {

    /** Joins the lookup table onto `label`; nothing to join on the enum shape. */
    val join: String =
      if (hasEnum) ""
      else s"""INNER JOIN "$schema".label_type ON label.label_type_id = label_type.label_type_id"""

    /** The label's type name as text, for SELECT, GROUP BY and ORDER BY. */
    val name: String = if (hasEnum) "label.label_type::text" else "label_type.label_type"

    /** A row source listing every label type as `lt.label_type`, to LEFT JOIN labels onto so zero counts survive. */
    val allTypesFrom: String =
      if (hasEnum) s"""unnest(enum_range(NULL::"$schema".label_type)) AS lt(label_type)"""
      else s""""$schema".label_type lt"""
    val allTypesJoinOnLabel: String =
      if (hasEnum) "lt.label_type = label.label_type" else "lt.label_type_id = label.label_type_id"
    val allTypesGroupBy: String = if (hasEnum) "lt.label_type" else "lt.label_type_id, lt.label_type"

    /** A predicate on `label` matching any of the given type names. */
    def labelIsOneOf(names: Seq[String]): String = {
      val list = names.map(n => s"'$n'").mkString(", ")
      if (hasEnum) s"label.label_type IN ($list)"
      else s"""label.label_type_id IN (SELECT label_type_id FROM "$schema".label_type WHERE label_type IN ($list))"""
    }

    /** A predicate on `label` matching the types that have at least one tag defined in this schema. */
    val labelTypeHasTags: String =
      if (hasEnum) s"""label.label_type IN (SELECT DISTINCT label_type FROM "$schema".tag)"""
      else s"""label.label_type_id IN (SELECT DISTINCT label_type_id FROM "$schema".tag)"""
  }

  /** @return One city's headline totals: the one source for the landing page, the Leaderboard and the stats APIs. */
  def getCityHeadlineStatsBySchema(schema: String): DBIO[CityHeadlineStats] = {
    given getResult: GetResult[CityHeadlineStats] =
      r => CityHeadlineStats(r.nextDouble(), r.nextInt(), r.nextInt(), r.nextInt(), r.nextInt())

    // Voided votes (#4842) still count as work done. Only people's votes were voided, so AI's count has none to add.
    sql"""
      SELECT COALESCE(km_mapped.km, 0),
             label_counts.total,
             label_counts.ai,
             vote_counts.total + voided_vote_counts.total,
             vote_counts.ai
      FROM (
          SELECT SUM(ST_Length(street_edge.geom::geography)) / 1000 AS km
          FROM #${FilteredTables.mappedStreets(Some(schema))}
      ) AS km_mapped, (
          #${FilteredTables.countWithAi(FilteredTables.labels(Some(schema)), "label.user_id")}
      ) AS label_counts, (
          #${FilteredTables.countWithAi(FilteredTables.votesCast(Some(schema)), "label_validation.user_id")}
      ) AS vote_counts, (
          SELECT COUNT(*)::int AS total
          FROM #${FilteredTables.voidedVotesCast(Some(schema))}
      ) AS voided_vote_counts;
    """.as[CityHeadlineStats].head
  }

  /** @return This city's headline totals: [[getCityHeadlineStatsBySchema]] on the schema this connection reads. */
  def getCityHeadlineStats: DBIO[CityHeadlineStats] =
    sql"SELECT current_schema()".as[String].head.flatMap(getCityHeadlineStatsBySchema)

  /**
   * Retrieves essential aggregate data for a specific city schema.
   *
   * @param schema The database schema name for the target city
   * @return DBIO action that yields AggregateStats
   */
  def getCityAggregateDataBySchema(schema: String): DBIO[AggregateStats] = for {
    hasLabelTypeEnum                                  <- schemaHasLabelTypeEnum(schema)
    headline                                          <- getCityHeadlineStatsBySchema(schema)
    (kmExplored, kmExploredNoOverlap, tutorialLabels) <- sql"""
      SELECT COALESCE(km_explored.km, 0), COALESCE(km_explored_no_overlap.km, 0), tutorial_label_counts.label_count
      FROM (
          -- Effort: every completed audit's length, so a street audited three times counts three times.
          SELECT SUM(ST_Length(street_edge.geom::geography)) / 1000 AS km
          FROM #${FilteredTables.streets(Some(schema))}
          INNER JOIN #${FilteredTables.completedAudits(Some(schema))}
              ON street_edge.street_edge_id = audit_task.street_edge_id
      ) AS km_explored, (
          -- Each street with a completed audit, once. Unlike km_mapped, any counted user's audit is enough, to match
          -- the label data the APIs serve by default.
          SELECT SUM(ST_Length(distinct_streets.geom::geography)) / 1000 AS km
          FROM (
              SELECT DISTINCT street_edge.street_edge_id, street_edge.geom
              FROM #${FilteredTables.streets(Some(schema))}
              INNER JOIN #${FilteredTables.completedAudits(Some(schema))}
                  ON street_edge.street_edge_id = audit_task.street_edge_id
          ) AS distinct_streets
      ) AS km_explored_no_overlap, (
          -- Practice/tutorial labels, reported separately from total_labels so the per-type breakdown reconciles with
          -- the total (#3981). Counted by the label.tutorial flag from non-excluded users.
          SELECT COUNT(*) AS label_count
          FROM "#$schema".label
          WHERE label.deleted = FALSE
              AND label.tutorial = TRUE
              AND #${FilteredTables.userCounts(Some(schema), "label.user_id", Contributors.NotExcluded)}
      ) AS tutorial_label_counts;
    """.as[(Double, Double, Int)].head
    labelTypeStats <- labelTypeStatsBySchema(schema, LabelTypeSql(schema, hasLabelTypeEnum))
  } yield AggregateStats(
    kmExplored = kmExplored, kmExploredNoOverlap = kmExploredNoOverlap, kmMapped = headline.kmMapped,
    totalLabels = headline.totalLabels, aiLabels = headline.aiLabels, tutorialLabels = tutorialLabels,
    totalValidations = headline.totalValidations, aiValidations = headline.aiValidations, byLabelType = labelTypeStats,
    // ConfigService fills these in across cities: people are counted once, not summed per city.
    totalUsers = 0, numCities = 0, numCountries = 0, numLanguages = 0
  )

  /**
   * One city's contributor ids ([[FilteredTables.contributorIds]]), not a count, so callers can dedupe across cities.
   *
   * @param schema The database schema to query.
   * @return DBIO action yielding the distinct contributor `user_id`s (a `text` column) for this schema.
   */
  def getContributorUserIdsBySchema(schema: String): DBIO[Seq[String]] =
    sql"""SELECT contributor.user_id FROM #${FilteredTables.contributorIds(Some(schema))}""".as[String]

  /**
   * Label type statistics for a specific schema from its existing vote counts, with a row for every type.
   *
   * @param schema       The database schema to query
   * @param labelTypeSql That schema's label type fragments, from a probe the caller has already run
   * @return DBIO action that yields a map of label type name to LabelTypeStats
   */
  private def labelTypeStatsBySchema(
      schema: String,
      labelTypeSql: LabelTypeSql
  ): DBIO[Map[String, LabelTypeStats]] = {
    sql"""
      SELECT
        lt.label_type::text,
        COUNT(DISTINCT label.label_id) AS label_count,
        COUNT(DISTINCT CASE WHEN (label.agree_count + label.disagree_count + label.unsure_count) > 0 THEN label.label_id END) AS labels_validated,
        COUNT(DISTINCT CASE WHEN label.agree_count > label.disagree_count THEN label.label_id END) AS labels_agreed,
        COUNT(DISTINCT CASE WHEN label.disagree_count > label.agree_count THEN label.label_id END) AS labels_disagreed
      FROM
        #${labelTypeSql.allTypesFrom}
      -- LEFT JOIN so types with no labels still get a row of 0.
      LEFT JOIN
        #${FilteredTables.labels(Some(schema))} ON #${labelTypeSql.allTypesJoinOnLabel}
      GROUP BY
        #${labelTypeSql.allTypesGroupBy};
    """
      .as[(String, Int, Int, Int, Int)]
      .map { rows =>
        rows.map { case (labelType, labelCount, validatedCount, agreeCount, disagreeCount) =>
          labelType -> LabelTypeStats(
            labels = labelCount,
            labelsValidated = validatedCount,
            labelsValidatedAgree = agreeCount,
            labelsValidatedDisagree = disagreeCount
          )
        }.toMap
      }
  }

  /**
   * Internal single-row result of the scorecard core query, before the per-label-type and weekly-trend queries are
   * folded in by [[getCityScorecardBySchema]].
   */
  private case class ScorecardCore(
      totalStreets: Int,
      auditedStreets: Int,
      totalKm: Double,
      auditedKm: Double,
      walkedKm: Double,
      mappedKm: Double,
      totalLabels: Int,
      aiLabels: Int,
      labelsWithSeverity: Int,
      labelsSeverityEligible: Int,
      labelsWithTags: Int,
      labelsTagEligible: Int,
      totalValidations: Int,
      validationsAgree: Int,
      validationsDisagree: Int,
      aiValidations: Int,
      activeContributors: Int,
      lowQualityContributors: Int,
      labels7d: Int,
      labels30d: Int,
      validations7d: Int,
      validations30d: Int,
      audits7d: Int,
      audits30d: Int,
      lastActivity: Option[OffsetDateTime]
  )

  // Last activity is NULL on an empty schema, so it is read as an Option; UTC because only the instant matters.
  private given getScorecardCore: GetResult[ScorecardCore] = { r =>
    ScorecardCore(
      totalStreets = r.nextInt(),
      auditedStreets = r.nextInt(),
      totalKm = r.nextDouble(),
      auditedKm = r.nextDouble(),
      walkedKm = r.nextDouble(),
      mappedKm = r.nextDouble(),
      totalLabels = r.nextInt(),
      aiLabels = r.nextInt(),
      labelsWithSeverity = r.nextInt(),
      labelsSeverityEligible = r.nextInt(),
      labelsWithTags = r.nextInt(),
      labelsTagEligible = r.nextInt(),
      totalValidations = r.nextInt(),
      validationsAgree = r.nextInt(),
      validationsDisagree = r.nextInt(),
      aiValidations = r.nextInt(),
      activeContributors = r.nextInt(),
      lowQualityContributors = r.nextInt(),
      labels7d = r.nextInt(),
      labels30d = r.nextInt(),
      validations7d = r.nextInt(),
      validations30d = r.nextInt(),
      audits7d = r.nextInt(),
      audits30d = r.nextInt(),
      lastActivity = r.nextTimestampOption().map(_.toInstant.atOffset(ZoneOffset.UTC))
    )
  }

  /** Number of trailing weeks of activity trend the scorecard fetches per city. */
  private val ScorecardTrendWeeks: Int = 12

  /**
   * Computes a rich per-city summary scorecard for a specific city schema (#4329).
   *
   * Powers the cross-city "Across Cities" admin overview across four lenses — coverage (streets/km audited vs total),
   * activity (7-day and 30-day volume plus a weekly trend), data patterns (the per-label-type mix), and data quality
   * (validated/agreement counts plus low-quality contributors). Each configured city's schema is queried in parallel at
   * the service layer and the rows are rendered as a comparison page. Rows are picked by the same [[FilteredTables]]
   * fragments as `getCityAggregateDataBySchema`, so a city's totals here reconcile with its single-city stats.
   *
   * Composed from the single-row core metrics, the per-label-type breakdown (reusing [[getLabelTypeStatsBySchema]]),
   * the weekly trend (`getCityWeeklyTrendBySchema`), and the per-user output stats.
   *
   * AI is determined by the shared `sidewalk_login` role (`user_role.role = 'AI'`), not anything in the city schema — so
   * those joins are intentionally not schema-qualified, matching `getCityDailyLabelStatsBySchema`. `user_role` has one
   * row per user, so the AI-role LEFT JOINs can't fan a label out; `COUNT(DISTINCT label_id)` is belt and braces.
   *
   * @param schema The database schema name for the target city (e.g. "sidewalk_seattle").
   * @return       DBIO yielding a complete CityScorecard. `lastActivity` is None for a schema with no activity;
   *               `coverage` is 0.0 when the city has no streets loaded.
   */
  def getCityScorecardBySchema(schema: String): DBIO[CityScorecard] = {
    // Fold in the per-label-type breakdown, the weekly trend, and the (cheap) per-user output/speed stats, then
    // assemble the full scorecard. The expensive labeling-speed query is NOT here — it is computed on a separate
    // long-cached path (getCrossCityLabelingSpeed).
    for {
      hasLabelTypeEnum       <- schemaHasLabelTypeEnum(schema)
      hasValidationLabelType <- schemaHasValidationLabelType(schema)
      labelTypeSql = LabelTypeSql(schema, hasLabelTypeEnum)
      core        <- scorecardCoreQuery(schema, labelTypeSql, hasValidationLabelType)
      byLabelType <- labelTypeStatsBySchema(schema, labelTypeSql)
      weeklyTrend <- getCityWeeklyTrendBySchema(schema, Some(ScorecardTrendWeeks))
      output      <- getCityContributorOutputBySchema(schema)
    } yield assembleScorecard(schema, core, byLabelType, weeklyTrend, output)
  }

  /**
   * The scorecard's one-row core: street coverage, label, validation and contributor counts, the 7- and 30-day
   * activity windows, and the last activity time.
   *
   * @param schema                 The city schema to query.
   * @param labelTypeSql           How this schema spells label types (enum or text).
   * @param hasValidationLabelType Whether the schema records a vote's label type, which the verdict counts need.
   * @return                       The one core row.
   */
  private def scorecardCoreQuery(
      schema: String,
      labelTypeSql: LabelTypeSql,
      hasValidationLabelType: Boolean
  ): DBIO[ScorecardCore] = {
    sql"""
    SELECT total_streets.cnt          AS total_streets,
           audited_streets.cnt        AS audited_streets,
           COALESCE(street_km.km, 0)  AS total_km,
           COALESCE(audited_km.km, 0) AS audited_km,
           COALESCE(walked_km.km, 0)  AS walked_km,
           COALESCE(mapped_km.km, 0)  AS mapped_km,
           label_counts.label_count    AS total_labels,
           label_counts.ai_count       AS ai_labels,
           label_counts.with_severity     AS labels_with_severity,
           label_counts.severity_eligible AS labels_severity_eligible,
           label_counts.with_tags         AS labels_with_tags,
           label_counts.tag_eligible      AS labels_tag_eligible,
           val_counts.val_count + voided_val_counts.cnt AS total_validations,
           verdict_counts.agree_count    AS validations_agree,
           verdict_counts.disagree_count AS validations_disagree,
           ai_val_counts.ai_count     AS ai_validations,
           active_contributors.cnt    AS active_contributors,
           low_quality.cnt            AS low_quality_contributors,
           label_counts.labels_7d     AS labels_7d,
           label_counts.labels_30d    AS labels_30d,
           val_counts.val_7d          AS validations_7d,
           val_counts.val_30d         AS validations_30d,
           audit_windows.audits_7d    AS audits_7d,
           audit_windows.audits_30d   AS audits_30d,
           last_activity.ts           AS last_activity
    FROM (
        SELECT COUNT(*) AS cnt FROM #${FilteredTables.streets(Some(schema))}
    ) AS total_streets, (
        SELECT COUNT(*) AS cnt FROM #${FilteredTables.currentStreets(Some(schema))}
    ) AS audited_streets, (
        SELECT SUM(ST_Length(geom::geography)) / 1000 AS km
        FROM #${FilteredTables.streets(Some(schema))}
    ) AS street_km, (
        SELECT SUM(ST_Length(geom::geography)) / 1000 AS km
        FROM #${FilteredTables.currentStreets(Some(schema))}
    ) AS audited_km, (
        -- Effort: every completed audit's length, repeats and outdated imagery included. The public API's km_explored
        -- counts the same thing.
        SELECT SUM(ST_Length(geom::geography)) / 1000 AS km
        FROM #${FilteredTables.streets(Some(schema))}
        INNER JOIN #${FilteredTables.completedAudits(Some(schema))}
            ON street_edge.street_edge_id = audit_task.street_edge_id
    ) AS walked_km, (
        -- The site's one "mapped" figure (#6092). mapped_km - audited_km is exactly the re-audit backlog.
        SELECT SUM(ST_Length(geom::geography)) / 1000 AS km
        FROM #${FilteredTables.mappedStreets(Some(schema))}
    ) AS mapped_km, (
        SELECT COUNT(DISTINCT label.label_id) AS label_count,
               COUNT(DISTINCT label.label_id) FILTER (WHERE user_role.role = 'AI') AS ai_count,
               COUNT(DISTINCT label.label_id) FILTER (WHERE label.severity IS NOT NULL) AS with_severity,
               -- Denominator for "% with severity": only types that CAN take a rating, per LabelType.
               COUNT(DISTINCT label.label_id) FILTER (
                   WHERE #${labelTypeSql.labelIsOneOf(LabelType.ratedTypeNames)}
               ) AS severity_eligible,
               COUNT(DISTINCT label.label_id) FILTER (WHERE cardinality(label.tags) > 0) AS with_tags,
               -- Denominator for "% with tags": only types that CAN take tags, i.e. types that have any tag defined
               -- in this deployment's tag table (self-adapting per city; typically all types except Occlusion).
               COUNT(DISTINCT label.label_id) FILTER (WHERE #${labelTypeSql.labelTypeHasTags}) AS tag_eligible,
               COUNT(DISTINCT label.label_id) FILTER (WHERE label.time_created >= NOW() - INTERVAL '7 days') AS labels_7d,
               COUNT(DISTINCT label.label_id) FILTER (WHERE label.time_created >= NOW() - INTERVAL '30 days') AS labels_30d
        FROM #${FilteredTables.labels(Some(schema))}
        LEFT  JOIN sidewalk_login.user_role ON label.user_id     = user_role.user_id
    ) AS label_counts, (
        -- All votes, AI included: how much validating happened.
        SELECT COUNT(*) AS val_count,
               COUNT(*) FILTER (WHERE end_timestamp >= NOW() - INTERVAL '7 days')  AS val_7d,
               COUNT(*) FILTER (WHERE end_timestamp >= NOW() - INTERVAL '30 days') AS val_30d
        FROM #${FilteredTables.votesCast(Some(schema))}
    ) AS val_counts, (
        -- Agreement: only votes that count toward a verdict, from people (AI is in ai_val_counts).
        SELECT COUNT(*) FILTER (WHERE validation_result::text = 'Agree'    AND user_role.role IS DISTINCT FROM 'AI') AS agree_count,
               COUNT(*) FILTER (WHERE validation_result::text = 'Disagree' AND user_role.role IS DISTINCT FROM 'AI') AS disagree_count
        FROM #${FilteredTables.verdictVotes(
        Some(schema),
        voteTypeKnown = labelTypeSql.hasEnum && hasValidationLabelType
      )}
        LEFT  JOIN sidewalk_login.user_role ON label_validation.user_id = user_role.user_id
    ) AS verdict_counts, (
        -- AI-authored validations, counted separately from val_counts so the AI-role join can't fan out the totals.
        SELECT COUNT(DISTINCT label_validation.label_validation_id) AS ai_count
        FROM #${FilteredTables.votesCast(Some(schema))}
        LEFT  JOIN sidewalk_login.user_role ON label_validation.user_id = user_role.user_id
        WHERE user_role.role = 'AI'
    ) AS ai_val_counts, (
        -- Work-credit add-on (#4842): archived voided votes count toward total_validations (activity volume) but
        -- not the agree/disagree verdict columns — those verdicts were cast against an off-target marker, so they
        -- are kept as study material and deliberately left out of the agreement signal.
        SELECT COUNT(*) AS cnt
        FROM #${FilteredTables.voidedVotesCast(Some(schema))}
    ) AS voided_val_counts, (
        SELECT COUNT(DISTINCT street_edge_id) FILTER (WHERE task_end >= NOW() - INTERVAL '7 days')  AS audits_7d,
               COUNT(DISTINCT street_edge_id) FILTER (WHERE task_end >= NOW() - INTERVAL '30 days') AS audits_30d
        FROM #${FilteredTables.completedAudits(Some(schema))}
        WHERE #${FilteredTables.notTutorialStreet("audit_task.street_edge_id", Some(schema))}
    ) AS audit_windows, (
        SELECT COUNT(*) AS cnt
        FROM #${FilteredTables.contributorIds(Some(schema))}
    ) AS active_contributors, (
        -- Distinct EXCLUDED (low-quality) users who placed a label — the data-quality "how much got filtered" signal.
        -- Everyone's labels, since this counts the excluded users.
        SELECT COUNT(DISTINCT label.user_id) AS cnt
        FROM #${FilteredTables.labels(Some(schema), Contributors.Everyone)}
        INNER JOIN "#$schema".user_stat ON label.user_id = user_stat.user_id
        WHERE user_stat.excluded
    ) AS low_quality, (
        -- ORDER BY ... LIMIT 1 instead of MAX, so the label and vote parts can use their time indexes.
        SELECT GREATEST(
            (SELECT label.time_created FROM #${FilteredTables.labels(Some(schema))}
             ORDER BY label.time_created DESC LIMIT 1),
            (SELECT label_validation.end_timestamp FROM #${FilteredTables.votesCast(Some(schema))}
             ORDER BY label_validation.end_timestamp DESC LIMIT 1),
            (SELECT audit_task.task_end FROM #${FilteredTables.completedAudits(Some(schema))}
             WHERE #${FilteredTables.notTutorialStreet("audit_task.street_edge_id", Some(schema))}
             ORDER BY audit_task.task_end DESC NULLS LAST LIMIT 1)
        ) AS ts
    ) AS last_activity;
  """.as[ScorecardCore].head
  }

  /**
   * Puts the scorecard together from its parts.
   *
   * @param schema The city schema, standing in for the city id until the service layer swaps in the real one.
   * @return       The complete scorecard.
   */
  private def assembleScorecard(
      schema: String,
      core: ScorecardCore,
      byLabelType: Map[String, LabelTypeStats],
      weeklyTrend: Seq[WeeklyPoint],
      output: CityContributorOutput
  ): CityScorecard =
    CityScorecard(
      cityId = schema, // Replaced with the real cityId at the service layer; schema is the only id known here.
      totalStreets = core.totalStreets,
      auditedStreets = core.auditedStreets,
      coverage = if (core.totalStreets > 0) core.auditedStreets.toDouble / core.totalStreets else 0.0,
      totalKm = core.totalKm,
      auditedKm = core.auditedKm,
      walkedKm = core.walkedKm,
      mappedKm = core.mappedKm,
      totalLabels = core.totalLabels,
      aiLabels = core.aiLabels,
      labelsWithSeverity = core.labelsWithSeverity,
      labelsSeverityEligible = core.labelsSeverityEligible,
      labelsWithTags = core.labelsWithTags,
      labelsTagEligible = core.labelsTagEligible,
      labelsValidated = byLabelType.values.map(_.labelsValidated).sum,
      totalValidations = core.totalValidations,
      validationsAgree = core.validationsAgree,
      validationsDisagree = core.validationsDisagree,
      aiValidations = core.aiValidations,
      byLabelType = byLabelType,
      activeContributors = core.activeContributors,
      lowQualityContributors = core.lowQualityContributors,
      labels7d = core.labels7d,
      labels30d = core.labels30d,
      validations7d = core.validations7d,
      validations30d = core.validations30d,
      audits7d = core.audits7d,
      audits30d = core.audits30d,
      lastActivity = core.lastActivity,
      weeklyTrend = weeklyTrend,
      labelsPerUserMedian = output.labelMedian,
      labelsPerUserP90 = output.labelP90,
      numLabelers = output.numLabelers,
      validationsPerUserMedian = output.validationMedian,
      validationsPerUserP90 = output.validationP90,
      numValidators = output.numValidators,
      validationSecondsMedian = output.validationSecondsMedian
    )

  /**
   * Returns weekly label/validation/active-user volume for a city schema, oldest week first (#4329).
   *
   * Buckets by ISO week (Monday) in Pacific time so the weeks line up with the rest of the daily/weekly stats. Weeks
   * with no activity are absent (the page fills gaps with zeros).
   *
   * @param schema The database schema to query.
   * @param weeks  Trailing weeks to include, or None for the city's full history (the "All time" toggle).
   * @return       DBIO yielding (weekStart, labels, validations, activeUsers, newUsers), ascending by week; newUsers
   *               is 0 whenever `weeks` is bounded (see the inline note).
   */
  def getCityWeeklyTrendBySchema(schema: String, weeks: Option[Int]): DBIO[Seq[WeeklyPoint]] = {
    given getResult: GetResult[WeeklyPoint] =
      r => WeeklyPoint(LocalDate.parse(r.nextString()), r.nextInt(), r.nextInt(), r.nextInt(), r.nextInt())

    // weeks is an Int (safe to interpolate); None drops the lower bound to return the city's full history.
    val labelBound = weeks.map(w => s"WHERE label.time_created >= NOW() - ($w * INTERVAL '1 week')").getOrElse("")
    val valBound   =
      weeks.map(w => s"WHERE label_validation.end_timestamp >= NOW() - ($w * INTERVAL '1 week')").getOrElse("")

    // new_users (each user counted in the week of their first-ever activity, for the cumulative users chart, #4686)
    // is only knowable over the full history — a trailing window would misread "first activity in the window" as
    // "first ever" — so bounded queries get a literal 0 and skip the extra aggregation.
    val newUsersCtes =
      if (weeks.isEmpty) """,
      first_weeks AS (
          SELECT DATE_TRUNC('week', MIN(activity_ts AT TIME ZONE 'America/Los_Angeles'))::date AS week_start
          FROM activity
          GROUP BY activity_user_id
      ),
      new_user_counts AS (
          SELECT week_start, COUNT(*) AS new_users
          FROM first_weeks
          GROUP BY week_start
      )"""
      else ""
    val newUsersSelect = if (weeks.isEmpty) "COALESCE(new_user_counts.new_users, 0)" else "0"
    val newUsersJoin   =
      if (weeks.isEmpty) "LEFT JOIN new_user_counts ON weekly.week_start = new_user_counts.week_start" else ""

    sql"""
      WITH activity AS (
          SELECT label.time_created AS activity_ts, label.user_id AS activity_user_id, 'label' AS kind
          FROM #${FilteredTables.labels(Some(schema))}
          #$labelBound
          UNION ALL
          SELECT label_validation.end_timestamp AS activity_ts, label_validation.user_id AS activity_user_id, 'validation' AS kind
          FROM #${FilteredTables.votesCast(Some(schema))}
          #$valBound
      ),
      weekly AS (
          SELECT DATE_TRUNC('week', activity_ts AT TIME ZONE 'America/Los_Angeles')::date AS week_start,
                 COUNT(*) FILTER (WHERE kind = 'label')      AS labels,
                 COUNT(*) FILTER (WHERE kind = 'validation') AS validations,
                 COUNT(DISTINCT activity_user_id)            AS active_users
          FROM activity
          GROUP BY week_start
      )
      #$newUsersCtes
      SELECT CAST(weekly.week_start AS TEXT) AS week_start, weekly.labels, weekly.validations, weekly.active_users,
             #$newUsersSelect AS new_users
      FROM weekly
      #$newUsersJoin
      ORDER BY weekly.week_start ASC;
    """.as[WeeklyPoint]
  }

  /**
   * The `account_kinds` CTE body: how each already-selected contributor's activity should be attributed.
   *
   * Authorship kind is a `sidewalk_login` role, not anything in the city schema, so every per-schema activity query
   * resolves it the same way: `AI` marks pipeline output, `Anonymous` marks a per-cookie identity that is not
   * necessarily a distinct person, and everything else is a registered account.
   *
   * **This CTE must be driven from the caller's already-narrowed set of active users, which is why it takes the
   * driving CTE's name rather than being a constant.** `user_role` runs to millions of rows and is ~99.9% `Anonymous`
   * (5.73M of 5.74M in prod), so a body that grouped every user — or even filtered on the role names — would aggregate
   * millions of rows, and these queries run once per city schema across ~56 schemas per cache refresh. Restricting to
   * the users active in the window keeps it index lookups on `user_role_user_id_key` instead — a handful for a week,
   * tens of thousands (mostly anonymous cookies) for the trailing-year baseline, still far short of the whole table.
   *
   * `BOOL_OR` + `GROUP BY` rather than a join on role name, so each user yields exactly one row here whatever the
   * role table holds.
   *
   * @param activityCte Name of the preceding CTE holding the active users, with an `activity_user_id` column.
   * @return            The CTE body, for interpolation into a `WITH` list after `activityCte`.
   */
  private def accountKindsCte(activityCte: String): String =
    s"""account_kinds AS (
          SELECT user_role.user_id,
                 BOOL_OR(user_role.role = 'AI')        AS is_ai,
                 BOOL_OR(user_role.role = 'Anonymous') AS is_anonymous
          FROM sidewalk_login.user_role
          WHERE user_role.user_id IN (SELECT activity_user_id FROM $activityCte)
          GROUP BY user_role.user_id
      )"""

  /**
   * The `account_kind` SELECT expression pairing with [[accountKindsCte]].
   *
   * `AI` outranks `Anonymous` so an account carrying both resolves deterministically to pipeline output. A contributor
   * with no `user_role` row at all leaves both flags NULL and falls through to `registered`, matching how the rest of
   * the app treats a role-less account.
   */
  private val accountKindSelect: String =
    """CASE WHEN account_kinds.is_ai THEN 'ai'
                  WHEN account_kinds.is_anonymous THEN 'anonymous'
                  ELSE 'registered' END"""

  /**
   * Per-person daily label/validation volume for one city's trailing window, for the per-day bar charts (#4686)
   * and their hover breakdowns (#4931).
   *
   * The daily counterpart of [[getCityWeeklyTrendBySchema]]: identical activity definition and exclusions, bucketed by
   * calendar day in Pacific time. Reporting at (day, person) grain rather than as day totals lets the service derive
   * the bars, the human/AI split, and the named contributor list from one scan, so a bar can never disagree with the
   * card that explains it. Days with no activity are absent (the service zero-fills the window). The time bound is a
   * raw-timestamp comparison wider than the window so it stays index-friendly (no per-row time-zone conversion in the
   * WHERE); the service trims to the exact Pacific-day window. Two days wider, not one: on the 25-hour fall-back day,
   * `NOW()` minus whole days can land past the window's first Pacific midnight and clip the oldest day.
   *
   * The username join is a LEFT JOIN so a person missing from `sidewalk_user` still contributes their counts to the
   * day's totals (which the service sums from these rows) instead of vanishing from them.
   *
   * @param schema The database schema to query.
   * @param days   Trailing calendar days to include (the last of them being today, partial).
   * @return       DBIO yielding one row per (day, person), ascending by day.
   */
  def getCityDailyActivityByUserBySchema(schema: String, days: Int): DBIO[Seq[DailyContributorActivity]] = {
    given getResult: GetResult[DailyContributorActivity] =
      r =>
        DailyContributorActivity(
          LocalDate.parse(r.nextString()), r.nextString(), r.nextString(), ContributorKind.withName(r.nextString()),
          r.nextInt(), r.nextInt()
        )

    sql"""
      WITH activity AS (
          SELECT label.time_created AS activity_ts, label.user_id AS activity_user_id, 'label' AS kind
          FROM #${FilteredTables.labels(Some(schema))}
          WHERE label.time_created >= NOW() - ((${days} + 2) * INTERVAL '1 day')
          UNION ALL
          SELECT label_validation.end_timestamp AS activity_ts, label_validation.user_id AS activity_user_id, 'validation' AS kind
          FROM #${FilteredTables.votesCast(Some(schema))}
          WHERE label_validation.end_timestamp >= NOW() - ((${days} + 2) * INTERVAL '1 day')
      ),
      per_day_user AS (
          SELECT DATE_TRUNC('day', activity_ts AT TIME ZONE 'America/Los_Angeles')::date AS day, activity_user_id,
                 COUNT(*) FILTER (WHERE kind = 'label')      AS labels,
                 COUNT(*) FILTER (WHERE kind = 'validation') AS validations
          FROM activity
          GROUP BY day, activity_user_id
      ),
      #${accountKindsCte("per_day_user")}
      SELECT CAST(per_day_user.day AS TEXT), per_day_user.activity_user_id,
             COALESCE(sidewalk_user.username, ''), #$accountKindSelect,
             per_day_user.labels, per_day_user.validations
      FROM per_day_user
      LEFT JOIN sidewalk_login.sidewalk_user ON per_day_user.activity_user_id = sidewalk_user.user_id
      LEFT JOIN account_kinds ON per_day_user.activity_user_id = account_kinds.user_id
      ORDER BY per_day_user.day ASC, per_day_user.activity_user_id ASC;
    """.as[DailyContributorActivity]
  }

  /**
   * One city's trailing-year daily activity for the per-day charts' reference averages (#5653).
   *
   * Same activity union, exclusions, Pacific-day bucketing and index-friendly raw-timestamp bound (two days wider than
   * the window) as [[getCityDailyActivityByUserBySchema]], so the averages are counted exactly like the bars they sit
   * under. Registered people keep one row per (day, person) because the service deduplicates them across cities;
   * anonymous and AI activity is summed to one row per (day, kind), since neither is counted as a person across
   * cities and a year of per-cookie anonymous rows would multiply the result size for nothing. No username join: the
   * baseline never names anyone.
   *
   * @param schema The database schema to query.
   * @param days   Trailing calendar days the caller averages over; the service trims to the exact window.
   * @return       DBIO yielding one row per (day, registered person) plus one per (day, collapsed kind), ascending by
   *               day; collapsed rows carry an empty user id.
   */
  def getCityDailyBaselineBySchema(schema: String, days: Int): DBIO[Seq[DailyBaselineRow]] = {
    given getResult: GetResult[DailyBaselineRow] =
      r =>
        DailyBaselineRow(
          LocalDate.parse(r.nextString()), r.nextString(), ContributorKind.withName(r.nextString()), r.nextInt(),
          r.nextInt()
        )

    sql"""
      WITH activity AS (
          SELECT label.time_created AS activity_ts, label.user_id AS activity_user_id, 'label' AS kind
          FROM #${FilteredTables.labels(Some(schema))}
          WHERE label.time_created >= NOW() - ((${days} + 2) * INTERVAL '1 day')
          UNION ALL
          SELECT label_validation.end_timestamp AS activity_ts, label_validation.user_id AS activity_user_id, 'validation' AS kind
          FROM #${FilteredTables.votesCast(Some(schema))}
          WHERE label_validation.end_timestamp >= NOW() - ((${days} + 2) * INTERVAL '1 day')
      ),
      per_day_user AS (
          SELECT DATE_TRUNC('day', activity_ts AT TIME ZONE 'America/Los_Angeles')::date AS day, activity_user_id,
                 COUNT(*) FILTER (WHERE kind = 'label')      AS labels,
                 COUNT(*) FILTER (WHERE kind = 'validation') AS validations
          FROM activity
          GROUP BY day, activity_user_id
      ),
      #${accountKindsCte("per_day_user")},
      kinded AS (
          SELECT per_day_user.day, per_day_user.labels, per_day_user.validations, #$accountKindSelect AS account_kind,
                 CASE WHEN account_kinds.is_ai OR account_kinds.is_anonymous THEN ''
                      ELSE per_day_user.activity_user_id END AS baseline_user_id
          FROM per_day_user
          LEFT JOIN account_kinds ON per_day_user.activity_user_id = account_kinds.user_id
      )
      SELECT CAST(kinded.day AS TEXT), kinded.baseline_user_id, kinded.account_kind,
             SUM(kinded.labels)::int, SUM(kinded.validations)::int
      FROM kinded
      GROUP BY kinded.day, kinded.baseline_user_id, kinded.account_kind
      ORDER BY kinded.day ASC, kinded.baseline_user_id ASC;
    """.as[DailyBaselineRow]
  }

  /**
   * Per-person rolling week-over-week activity for one city — the trailing 7 days vs the 7 before — behind the
   * "Today & this week" tiles, the "Most active cities" table, and their hover breakdowns (#4758, #4931).
   *
   * One bounded scan of the trailing 14 days using the same activity union and exclusions as
   * [[getCityDailyActivityByUserBySchema]], split into the current and prior window by FILTER clauses. Bounds compare
   * raw timestamps against NOW() so both legs stay on their btree indexes (label_time_created_idx /
   * label_validation_end_timestamp_idx, evolution 346). Windows are exact rolling 168-hour spans, deliberately NOT
   * Pacific calendar days, so these totals line up with each other rather than the daily-trend chart's day buckets.
   *
   * Reporting at person grain rather than as city totals is what lets the page name contributors, split human from AI
   * work, and still guarantee that a headline count equals the breakdown that explains it — the service sums these
   * same rows for both. The username join is a LEFT JOIN so a person missing from `sidewalk_user` still contributes
   * their counts to those totals.
   *
   * Uses the same labels as the scorecard's labels_7d, so the two agree.
   *
   * @param schema The database schema to query.
   * @return       DBIO yielding one row per person with activity in either window, busiest first.
   */
  def getCityWindowActivityByUserBySchema(schema: String): DBIO[Seq[ContributorWindowActivity]] = {
    given getResult: GetResult[ContributorWindowActivity] =
      r =>
        ContributorWindowActivity(
          r.nextString(), r.nextString(), ContributorKind.withName(r.nextString()), r.nextInt(), r.nextInt(),
          r.nextInt(), r.nextInt()
        )

    sql"""
      WITH activity AS (
          SELECT label.time_created AS activity_ts, label.user_id AS activity_user_id, 'label' AS kind
          FROM #${FilteredTables.labels(Some(schema))}
          WHERE label.time_created >= NOW() - INTERVAL '14 days'
          UNION ALL
          SELECT label_validation.end_timestamp AS activity_ts, label_validation.user_id AS activity_user_id, 'validation' AS kind
          FROM #${FilteredTables.votesCast(Some(schema))}
          WHERE label_validation.end_timestamp >= NOW() - INTERVAL '14 days'
      ),
      per_user AS (
          SELECT activity_user_id,
                 COUNT(*) FILTER (WHERE kind = 'label' AND activity_ts >= NOW() - INTERVAL '7 days')      AS labels_7d,
                 COUNT(*) FILTER (WHERE kind = 'label' AND activity_ts < NOW() - INTERVAL '7 days')       AS labels_prior_7d,
                 COUNT(*) FILTER (WHERE kind = 'validation' AND activity_ts >= NOW() - INTERVAL '7 days') AS validations_7d,
                 COUNT(*) FILTER (WHERE kind = 'validation' AND activity_ts < NOW() - INTERVAL '7 days')  AS validations_prior_7d
          FROM activity
          GROUP BY activity_user_id
      ),
      #${accountKindsCte("per_user")}
      SELECT per_user.activity_user_id, COALESCE(sidewalk_user.username, ''), #$accountKindSelect,
             per_user.labels_7d, per_user.labels_prior_7d, per_user.validations_7d, per_user.validations_prior_7d
      FROM per_user
      LEFT JOIN sidewalk_login.sidewalk_user ON per_user.activity_user_id = sidewalk_user.user_id
      LEFT JOIN account_kinds ON per_user.activity_user_id = account_kinds.user_id
      ORDER BY per_user.labels_7d + per_user.validations_7d DESC, per_user.activity_user_id ASC;
    """.as[ContributorWindowActivity]
  }

  /**
   * One city's candidates for the "New contributors" tables (#6194): every registered person with counted work here
   * since `cutoff`, with their first counted contribution and their volumes.
   *
   * Counted work is the "Most active cities" basis ([[getCityWindowActivityByUserBySchema]]'s activity union), and
   * both legs stay on their `time_created` / `end_timestamp` indexes. Only active users reach the `user_role` join, so
   * it is index lookups, never a scan of millions of anonymous rows. Role is read as it is now; anonymous and AI
   * accounts are dropped, and a user with no role row counts as Registered, as elsewhere in the app. The username
   * join is INNER, since a person who can't be named can't be listed. The registration time is NULL until #6196 adds
   * a column for it.
   *
   * @param schema The city schema to read.
   * @param cutoff The start of the 30-day window, fixed by the caller so every city uses the same one.
   * @return       DBIO yielding one row per person.
   */
  def getCityNewContributorWindowBySchema(schema: String, cutoff: OffsetDateTime): DBIO[Seq[NewContributorCityRow]] = {
    given getResult: GetResult[NewContributorCityRow] =
      r =>
        NewContributorCityRow(
          r.nextString(), r.nextString(), r.nextString(), r.nextOffsetDateTimeOption(), r.nextOffsetDateTime(),
          r.nextOffsetDateTime(), r.nextInt(), r.nextInt()
        )

    sql"""
      WITH activity AS (
          SELECT label.time_created AS activity_ts, label.user_id AS activity_user_id, 'label' AS kind
          FROM #${FilteredTables.labels(Some(schema))}
          WHERE label.time_created >= $cutoff
          UNION ALL
          SELECT label_validation.end_timestamp AS activity_ts, label_validation.user_id AS activity_user_id, 'validation' AS kind
          FROM #${FilteredTables.votesCast(Some(schema))}
          WHERE label_validation.end_timestamp >= $cutoff
      ),
      per_user AS (
          SELECT activity_user_id, MIN(activity_ts) AS first_at,
                 COUNT(*) FILTER (WHERE kind = 'label')      AS labels,
                 COUNT(*) FILTER (WHERE kind = 'validation') AS validations
          FROM activity
          GROUP BY activity_user_id
      )
      -- TODO(#6196): select sidewalk_user.registered_at here in place of the NULL once that column exists.
      SELECT per_user.activity_user_id, sidewalk_user.username, COALESCE(user_role.role::text, 'Registered'),
             NULL::timestamptz, sidewalk_user.created_at, per_user.first_at, per_user.labels, per_user.validations
      FROM per_user
      INNER JOIN sidewalk_login.sidewalk_user ON per_user.activity_user_id = sidewalk_user.user_id
      LEFT JOIN sidewalk_login.user_role ON per_user.activity_user_id = user_role.user_id
      WHERE user_role.role IS NULL OR user_role.role NOT IN ('Anonymous', 'AI')
      ORDER BY per_user.activity_user_id;
    """.as[NewContributorCityRow]
  }

  /**
   * Whether each candidate did any work in this city before each window opened (#6194), so a veteran is never listed
   * as new.
   *
   * Read broadly on purpose: any non-tutorial label, deleted or not, any vote, and any vote voided by the #4842
   * repair. Each probe is an `EXISTS` on the user's own index (`label_user_id_idx`, `label_validation_user_id_idx`,
   * the `voided_label_validation (user_id, label_id)` key), so a veteran's probe stops at their first old row and a
   * newcomer's reads only their few. Unlike counted labels, the label probe doesn't check the audit's street, so a
   * user whose only earlier labels were tutorial ones can be hidden, never wrongly shown.
   *
   * @param schema   The city schema to read.
   * @param userIds  The candidates, from every city; an empty list yields no rows.
   * @param cutoff30 The start of the 30-day window.
   * @param cutoff7  The start of the 7-day window.
   * @return         DBIO yielding one row per candidate.
   */
  def getPriorWorkBySchema(
      schema: String,
      userIds: Seq[String],
      cutoff30: OffsetDateTime,
      cutoff7: OffsetDateTime
  ): DBIO[Seq[PriorWork]] = {
    given getResult: GetResult[PriorWork] = r => PriorWork(r.nextString(), r.nextBoolean(), r.nextBoolean())

    def workBefore(cutoff: OffsetDateTime) =
      sql"""(
          EXISTS (SELECT 1 FROM "#$schema".label
                  WHERE label.user_id = candidate.user_id AND label.time_created < $cutoff
                      AND label.tutorial = FALSE
                      AND label.street_edge_id <> #${FilteredTables.tutorialStreetId(Some(schema))})
          OR EXISTS (SELECT 1 FROM "#$schema".label_validation
                     WHERE label_validation.user_id = candidate.user_id AND label_validation.end_timestamp < $cutoff)
          OR EXISTS (SELECT 1 FROM "#$schema".voided_label_validation
                     WHERE voided_label_validation.user_id = candidate.user_id
                         AND voided_label_validation.end_timestamp < $cutoff)
      )"""

    (sql"SELECT candidate.user_id, " concat workBefore(cutoff30) concat sql", " concat workBefore(cutoff7) concat
      sql" FROM unnest(${userIds.distinct}::text[]) AS candidate(user_id)").as[PriorWork]
  }

  /**
   * Per-contributor output and validation speed for a city schema (#4329), all cheap aggregates (no interaction scan).
   *
   * Per-user label and validation counts are extremely right-skewed (a few power users), so this returns MEDIAN and p90
   * rather than mean ± SD, which would be misleading. AI and excluded users are left out so these describe real people.
   * Validation speed is the MEDIAN per-validation duration (seconds), clamped to <= 5 min to drop "left-the-tab-open"
   * outliers (mirrors the 5-minute idle cap used by the contribution-time stats).
   *
   * @param schema The database schema to query.
   * @return       The city's [[CityContributorOutput]]; zeros when a population is empty.
   */
  def getCityContributorOutputBySchema(schema: String): DBIO[CityContributorOutput] = {
    given getResult: GetResult[CityContributorOutput] = r =>
      CityContributorOutput(r.nextDouble(), r.nextDouble(), r.nextInt(), r.nextDouble(), r.nextDouble(), r.nextInt(),
        r.nextDouble())

    sql"""
      SELECT COALESCE(lbl.median, 0), COALESCE(lbl.p90, 0), COALESCE(lbl.n, 0),
             COALESCE(val.median, 0), COALESCE(val.p90, 0), COALESCE(val.n, 0),
             COALESCE(vdur.median_secs, 0)
      FROM (
          SELECT percentile_cont(0.5) WITHIN GROUP (ORDER BY cnt) AS median,
                 percentile_cont(0.9) WITHIN GROUP (ORDER BY cnt) AS p90,
                 count(*)::int AS n
          FROM (
              SELECT count(*) AS cnt
              FROM #${FilteredTables.labels(Some(schema))}
              LEFT  JOIN sidewalk_login.user_role ON label.user_id     = user_role.user_id
              WHERE user_role.role IS DISTINCT FROM 'AI'
              GROUP BY label.user_id
          ) lc
      ) lbl, (
          SELECT percentile_cont(0.5) WITHIN GROUP (ORDER BY cnt) AS median,
                 percentile_cont(0.9) WITHIN GROUP (ORDER BY cnt) AS p90,
                 count(*)::int AS n
          FROM (
              SELECT count(*) AS cnt
              FROM #${FilteredTables.votesCast(Some(schema))}
              LEFT  JOIN sidewalk_login.user_role ON label_validation.user_id = user_role.user_id
              WHERE user_role.role IS DISTINCT FROM 'AI'
              GROUP BY label_validation.user_id
          ) vc
      ) val, (
          SELECT percentile_cont(0.5) WITHIN GROUP (ORDER BY secs) AS median_secs
          FROM (
              SELECT EXTRACT(EPOCH FROM (label_validation.end_timestamp - label_validation.start_timestamp)) AS secs
              FROM #${FilteredTables.votesCast(Some(schema))}
              LEFT  JOIN sidewalk_login.user_role ON label_validation.user_id = user_role.user_id
              WHERE user_role.role IS DISTINCT FROM 'AI'
                  AND label_validation.start_timestamp IS NOT NULL
                  AND label_validation.end_timestamp > label_validation.start_timestamp
                  AND EXTRACT(EPOCH FROM (label_validation.end_timestamp - label_validation.start_timestamp)) <= 300
          ) vd
      ) vdur;
    """.as[CityContributorOutput].head
  }

  /**
   * Inputs for a city's labeling-speed metric (#4329): idle-capped active auditing time and audited distance.
   *
   * This is the EXPENSIVE query — a window function over `audit_task_interaction_small` — so it is called from a
   * separately, long-cached service path rather than on every scorecard load. The active-time logic mirrors
   * `AuditTaskInteractionTable.calculateTimeExploring`: sum the gaps between a user's consecutive interactions,
   * dropping gaps over 5 minutes (idle). Distance is the audited length WITH overlap (total ground covered), the right
   * denominator for "time to cover 100 m".
   *
   * @param schema The database schema to query.
   * @return       (activeAuditHours, auditedKmWithOverlap); hours is 0 when there is no interaction data.
   */
  def getCityLabelingSpeedBySchema(schema: String): DBIO[(Double, Double)] = {
    given getResult: GetResult[(Double, Double)] = r => (r.nextDouble(), r.nextDouble())

    sql"""
      SELECT COALESCE(audit_time.hours, 0) AS hours,
             COALESCE(audited.km, 0)       AS km
      FROM (
          SELECT extract(epoch from SUM(diff)) / 3600.0 AS hours
          FROM (
              SELECT (timestamp - LAG(timestamp, 1) OVER (PARTITION BY user_id ORDER BY timestamp)) AS diff
              FROM "#$schema".audit_task_interaction_small
              INNER JOIN "#$schema".mission ON audit_task_interaction_small.mission_id = mission.mission_id
              WHERE #${FilteredTables.userCounts(Some(schema), "mission.user_id", Contributors.NotExcluded)}
                  AND mission.mission_type <> 'auditOnboarding' -- Tutorial time out, like its distance below.
          ) time_diffs
          WHERE diff < '00:05:00' AND diff > '00:00:00'
      ) AS audit_time, (
          SELECT SUM(ST_Length(geom::geography)) / 1000 AS km
          FROM #${FilteredTables.streets(Some(schema))}
          INNER JOIN #${FilteredTables.completedAudits(Some(schema))}
              ON street_edge.street_edge_id = audit_task.street_edge_id
      ) AS audited;
    """.as[(Double, Double)].head
  }

  /**
   * A city's story counts for the Across Cities Stories section (#5543). Every story counts, hidden ones included,
   * because moderation needs to see all of them.
   *
   * @param schema The database schema to query.
   * @return       DBIO yielding the city's [[CityStoryStats]]; all zeros and no `newest` when it has no stories.
   */
  def getCityStoryStatsBySchema(schema: String): DBIO[CityStoryStats] = {
    given getResult: GetResult[CityStoryStats] = r =>
      CityStoryStats(
        r.nextInt(),
        r.nextInt(),
        r.nextInt(),
        r.nextInt(),
        r.nextInt(),
        r.nextInt(),
        r.nextTimestampOption().map(_.toInstant.atOffset(ZoneOffset.UTC))
      )
    sql"""
      SELECT COUNT(*),
             COUNT(*) FILTER (WHERE NOT story.visible),
             COUNT(*) FILTER (WHERE EXISTS (
                 SELECT 1 FROM "#$schema".story_media
                 WHERE story_media.story_id = story.story_id AND story_media.media_type = 'photo'
             )),
             COUNT(*) FILTER (WHERE story.created_at >= NOW() - INTERVAL '7 days'),
             COUNT(*) FILTER (WHERE story.created_at >= NOW() - INTERVAL '7 days' AND story.visible),
             COUNT(*) FILTER (WHERE story.created_at >= NOW() - INTERVAL '30 days'),
             MAX(story.created_at)
      FROM "#$schema".story;
    """.as[CityStoryStats].head
  }

  def getTutorialStreetId: DBIO[Int] = {
    config.map(_.tutorialStreetEdgeID).result.head
  }

  def getMakeCrops: DBIO[Boolean] = {
    config.map(_.makeCrops).result.head
  }

  def getMapathonEventLink: DBIO[Option[String]] = {
    config.map(_.mapathonEventLink).result.head
  }

  def getOpenStatus: DBIO[String] = {
    config.map(_.openStatus).result.head
  }

  def getOffsetHours: DBIO[Int] = {
    config.map(_.offsetHours).result.head
  }

  def getExcludedTagsString: DBIO[Seq[ExcludedTag]] = {
    config.map(_.excludedTags).result.head
  }

  /**
   * The city's official contact for the landing-page notice, if one is set.
   *
   * @return DBIO yielding the contact, or None when the city has no notice.
   */
  def getOfficialContact: DBIO[Option[OfficialContact]] = {
    config.map(c => (c.officialContactName, c.officialContactUrl)).result.head.map {
      case (Some(name), Some(url)) => Some(OfficialContact(name, url))
      case _                       => None
    }
  }

  /**
   * Sets or clears the city's official contact.
   *
   * @param contact The new contact, or None to turn the landing-page notice off.
   * @return        DBIO yielding the number of config rows updated.
   */
  def setOfficialContact(contact: Option[OfficialContact]): DBIO[Int] = {
    config
      .map(c => (c.officialContactName, c.officialContactUrl))
      .update((contact.map(_.name), contact.map(_.url)))
  }

  /**
   * Returns daily label counts split by human vs AI creator and label type for a specific city schema.
   *
   * This is the cross-schema variant of LabelTable.getDailyLabelStats, used by the aggregate endpoint to query each
   * city schema in turn. Always covers the full date range; the service slices requested windows from its cached
   * copy of the result (#4600).
   *
   * @param schema           Database schema to query (e.g. "sidewalk_seattle").
   * @param filterLowQuality If true, restrict to user_stat.high_quality; otherwise exclude excluded users.
   * @return                 One row per (date, label type), sorted by date then label type.
   */
  def getCityDailyLabelStatsBySchema(
      schema: String,
      filterLowQuality: Boolean
  ): DBIO[Seq[DailyLabelStat]] = {
    val contributors = Contributors(filterLowQuality)

    schemaHasLabelTypeEnum(schema).flatMap { hasLabelTypeEnum =>
      val labelTypeSql = LabelTypeSql(schema, hasLabelTypeEnum)
      sql"""
      SELECT CAST((label.time_created AT TIME ZONE 'America/Los_Angeles')::date AS TEXT) AS date,
             #${labelTypeSql.name},
             COUNT(CASE WHEN user_role.role IS DISTINCT FROM 'AI' THEN label.label_id END) AS human_labels,
             COUNT(CASE WHEN user_role.role = 'AI'               THEN label.label_id END) AS ai_labels
      FROM #${FilteredTables.labels(Some(schema), contributors)}
      #${labelTypeSql.join}
      LEFT  JOIN sidewalk_login.user_role ON label.user_id     = user_role.user_id
      GROUP BY (label.time_created AT TIME ZONE 'America/Los_Angeles')::date, #${labelTypeSql.name}
      ORDER BY date ASC, #${labelTypeSql.name}
      """.as[DailyLabelStat]
    }
  }

  /**
   * Returns daily validation counts split by human vs AI validator, result, and label type for a
   * specific city schema.
   *
   * This is the cross-schema variant of LabelValidationTable.getDailyValidationStats. Always covers the full date
   * range; the service slices requested windows from its cached copy of the result (#4600).
   *
   * validation_result integers: 1 = agree, 2 = disagree, 3 = unsure.
   *
   * @param schema           Database schema to query.
   * @param filterLowQuality If true, restrict to user_stat.high_quality; otherwise exclude excluded users.
   * @return                 One row per (date, label type), sorted by date then label type.
   */
  def getCityDailyValidationStatsBySchema(
      schema: String,
      filterLowQuality: Boolean
  ): DBIO[Seq[DailyValidationStat]] = {
    val contributors = Contributors(filterLowQuality)

    schemaHasLabelTypeEnum(schema).zip(schemaHasValidationLabelType(schema)).flatMap {
      case (hasLabelTypeEnum, hasValidationLabelType) =>
        val labelTypeSql = LabelTypeSql(schema, hasLabelTypeEnum)
        // Group by the type the vote judged; older schemas only have the label's current type.
        val typeName = if (hasValidationLabelType) "label_validation.label_type::text" else labelTypeSql.name
        sql"""
      SELECT CAST((label_validation.end_timestamp AT TIME ZONE 'America/Los_Angeles')::date AS TEXT) AS date,
             #$typeName,
             COUNT(CASE WHEN user_role.role IS DISTINCT FROM 'AI' AND label_validation.validation_result::text = 'Agree'
                        THEN 1 END) AS human_agree,
             COUNT(CASE WHEN user_role.role IS DISTINCT FROM 'AI' AND label_validation.validation_result::text = 'Disagree'
                        THEN 1 END) AS human_disagree,
             COUNT(CASE WHEN user_role.role IS DISTINCT FROM 'AI' AND label_validation.validation_result::text = 'Unsure'
                        THEN 1 END) AS human_unsure,
             COUNT(CASE WHEN user_role.role = 'AI' AND label_validation.validation_result::text = 'Agree'
                        THEN 1 END) AS ai_agree,
             COUNT(CASE WHEN user_role.role = 'AI' AND label_validation.validation_result::text = 'Disagree'
                        THEN 1 END) AS ai_disagree,
             COUNT(CASE WHEN user_role.role = 'AI' AND label_validation.validation_result::text = 'Unsure'
                        THEN 1 END) AS ai_unsure
      FROM #${FilteredTables.votesCast(Some(schema), contributors)}
      INNER JOIN "#$schema".label      ON label_validation.label_id    = label.label_id
      #${labelTypeSql.join}
      LEFT  JOIN sidewalk_login.user_role ON label_validation.user_id = user_role.user_id
      WHERE label.deleted = FALSE
      GROUP BY (label_validation.end_timestamp AT TIME ZONE 'America/Los_Angeles')::date, #$typeName
      ORDER BY date ASC, #$typeName
      """.as[DailyValidationStat]
    }
  }
}
