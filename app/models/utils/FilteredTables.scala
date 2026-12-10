package models.utils

/** Which contributors' work a [[FilteredTables]] fragment keeps. */
enum Contributors {

  /** Everyone an admin hasn't excluded. The default everywhere. */
  case NotExcluded

  /** Only high-quality users, for the public API's `filterLowQuality` option. */
  case HighQualityOnly

  /** Everyone, excluded users included, e.g. a user's own dashboard. */
  case Everyone
}

object Contributors {

  /** For a high-quality-only toggle like the API's `filterLowQuality`. */
  def apply(highQualityOnly: Boolean): Contributors = if (highQualityOnly) HighQualityOnly else NotExcluded
}

/**
 * The rules for which streets, labels, audits and votes count, written once for raw SQL (#5287), so copies can't
 * drift apart.
 *
 * Each is a subquery named after the table it replaces: swap `FROM label` for `FROM #${FilteredTables.labels()}`.
 * `FilteredTablesSpec` checks each against its Slick twin.
 */
object FilteredTables {

  /** A table in the given city's schema, or in the current one. */
  private def table(schema: Option[String], name: String): String = schema.fold(name)(s => s""""$s".$name""")

  /** The tutorial street's id, as a scalar subquery. */
  def tutorialStreetId(schema: Option[String] = None): String =
    s"(SELECT tutorial_street_edge_id FROM ${table(schema, "config")})"

  /**
   * Whether a street isn't the tutorial street, for a query that keeps streets of every status.
   *
   * @param streetIdColumn The column holding the street's id, e.g. `audit_task.street_edge_id`.
   * @return               A boolean SQL expression.
   */
  def notTutorialStreet(streetIdColumn: String, schema: Option[String] = None): String =
    s"$streetIdColumn <> ${tutorialStreetId(schema)}"

  /**
   * Whether a label isn't from the tutorial, for a query that has `label` and its `audit_task`. Also checks the
   * audit's street, since a tutorial label can land on a real street.
   *
   * @param schema A city schema to read instead of the current one.
   * @return       A boolean SQL expression.
   */
  def notTutorialLabel(schema: Option[String] = None): String =
    s"label.tutorial = FALSE AND ${notTutorialStreet("label.street_edge_id", schema)} " +
      s"AND ${notTutorialStreet("audit_task.street_edge_id", schema)}"

  /**
   * Streets that count: open and not the tutorial street. Twin of `StreetEdgeTable.streets`.
   *
   * @param schema A city schema to read instead of the current one.
   * @return       A subquery for a FROM or JOIN clause.
   */
  def streets(schema: Option[String] = None): String =
    s"""(
         SELECT street_edge.*
         FROM ${table(schema, "street_edge")} AS street_edge
         WHERE street_edge.status = 'open'
             AND ${notTutorialStreet("street_edge.street_edge_id", schema)}
       ) AS street_edge"""

  /**
   * Mapped streets: streets that count ([[streets]]) with a good audit, which is what a priority under 1 records.
   * Twin of `StreetEdgePriorityTable.mappedStreets`.
   *
   * @param schema A city schema to read instead of the current one.
   * @return       A subquery for a FROM or JOIN clause.
   */
  def mappedStreets(schema: Option[String] = None): String =
    s"""(
         SELECT street_edge.*
         FROM ${streets(schema)}
         INNER JOIN ${table(schema, "street_edge_priority")} AS street_edge_priority
             ON street_edge.street_edge_id = street_edge_priority.street_edge_id
         WHERE street_edge_priority.priority < 1
       ) AS street_edge"""

  /**
   * Whether a mapped street is current: one of its good audits ([[goodAudits]]) was on today's imagery. A mapped
   * street that isn't current needs a re-audit (#4384).
   *
   * @param streetIdColumn The column holding the street's id, e.g. `street_edge.street_edge_id`.
   * @param schema         A city schema to read instead of the current one.
   * @return               A boolean SQL expression.
   */
  def hasCurrentGoodAudit(streetIdColumn: String, schema: Option[String] = None): String =
    s"""EXISTS (
         SELECT 1 FROM ${goodAudits(schema)}
         WHERE audit_task.street_edge_id = $streetIdColumn AND NOT audit_task.outdated_imagery
       )"""

  /**
   * Current streets: mapped streets ([[mappedStreets]]) with a good audit on today's imagery. Twin of
   * `StreetEdgePriorityTable.currentStreets`.
   *
   * @param schema A city schema to read instead of the current one.
   * @return       A subquery for a FROM or JOIN clause.
   */
  def currentStreets(schema: Option[String] = None): String =
    s"""(
         SELECT street_edge.*
         FROM ${mappedStreets(schema)}
         WHERE ${hasCurrentGoodAudit("street_edge.street_edge_id", schema)}
       ) AS street_edge"""

  /**
   * Mapped streets that need a re-audit: every good audit was on imagery that has since been replaced (#4384).
   *
   * @param schema A city schema to read instead of the current one.
   * @return       A subquery for a FROM or JOIN clause.
   */
  def streetsNeedingReaudit(schema: Option[String] = None): String =
    s"""(
         SELECT street_edge.*
         FROM ${mappedStreets(schema)}
         WHERE NOT ${hasCurrentGoodAudit("street_edge.street_edge_id", schema)}
       ) AS street_edge"""

  /**
   * Whose work counts, for a query that already has `user_stat`.
   *
   * @param userStat The name `user_stat` goes by in the query.
   * @return         A boolean SQL expression.
   */
  def contributorFilter(contributors: Contributors, userStat: String = "user_stat"): String = contributors match {
    case Contributors.NotExcluded     => s"NOT $userStat.excluded"
    case Contributors.HighQualityOnly => s"$userStat.high_quality AND NOT $userStat.excluded"
    case Contributors.Everyone        => "TRUE"
  }

  /**
   * Whose work counts, for a query without `user_stat`.
   *
   * @param userIdColumn The column holding the user's id, e.g. `label.user_id`.
   * @return             A boolean SQL expression.
   */
  def userCounts(schema: Option[String], userIdColumn: String, contributors: Contributors): String =
    contributors match {
      case Contributors.Everyone => "TRUE"
      // Written as "no excluded row" so it uses the tiny index of excluded users (evolution 404).
      case Contributors.NotExcluded =>
        s"NOT EXISTS (SELECT 1 FROM ${table(schema, "user_stat")} AS user_stat " +
          s"WHERE user_stat.user_id = $userIdColumn AND user_stat.excluded)"
      case Contributors.HighQualityOnly =>
        s"EXISTS (SELECT 1 FROM ${table(schema, "user_stat")} AS user_stat " +
          s"WHERE user_stat.user_id = $userIdColumn AND ${contributorFilter(contributors)})"
    }

  /**
   * Labels that count: not deleted, not tutorial ([[notTutorialLabel]]), not by an excluded user. Twin of
   * `LabelTable.labels`.
   *
   * @param schema A city schema to read instead of the current one.
   * @return       A subquery for a FROM or JOIN clause.
   */
  def labels(
      schema: Option[String] = None,
      contributors: Contributors = Contributors.NotExcluded
  ): String =
    s"""(
         SELECT label.*
         FROM ${table(schema, "label")} AS label
         INNER JOIN ${table(schema, "audit_task")} AS audit_task ON label.audit_task_id = audit_task.audit_task_id
         WHERE label.deleted = FALSE
             AND ${notTutorialLabel(schema)}
             AND ${userCounts(schema, "audit_task.user_id", contributors)}
       ) AS label"""

  /**
   * The labels a user's accuracy is based on (#3591), minus tutorial ones. Includes excluded users.
   *
   * @return   A subquery for a FROM or JOIN clause.
   */
  def accuracyLabels: String =
    s"""(
         SELECT label.*
         FROM label
         INNER JOIN audit_task ON label.audit_task_id = audit_task.audit_task_id
         WHERE ${models.label.LabelTable.countsTowardAccuracySql}
             AND ${notTutorialLabel()}
       ) AS label"""

  /**
   * Completed audits by users who count, on any street. Twin of `StreetEdgeTable.countedAuditTasks`.
   *
   * @param schema A city schema to read instead of the current one.
   * @return       A subquery for a FROM or JOIN clause.
   */
  def completedAudits(
      schema: Option[String] = None,
      contributors: Contributors = Contributors.NotExcluded
  ): String =
    s"""(
         SELECT audit_task.*
         FROM ${table(schema, "audit_task")} AS audit_task
         WHERE audit_task.completed = TRUE
             AND ${userCounts(schema, "audit_task.user_id", contributors)}
       ) AS audit_task"""

  /**
   * Whether a completed audit is a good one, the only kind that makes a street mapped: by a high-quality user and not
   * flagged low-quality, incomplete or stale. For a query with `audit_task` and `user_stat`. Same rule as
   * `StreetEdgeTable.isGoodAudit`.
   *
   * @return A boolean SQL expression.
   */
  val isGoodAudit: String =
    "user_stat.high_quality AND NOT (audit_task.low_quality OR audit_task.incomplete OR audit_task.stale)"

  /**
   * Good audits ([[isGoodAudit]]) by users who count, on any street. Twin of `StreetEdgeTable.goodAuditTasks`.
   *
   * @param schema A city schema to read instead of the current one.
   * @return       A subquery for a FROM or JOIN clause.
   */
  def goodAudits(schema: Option[String] = None): String =
    s"""(
         SELECT audit_task.*
         FROM ${table(schema, "audit_task")} AS audit_task
         INNER JOIN ${table(schema, "user_stat")} AS user_stat ON audit_task.user_id = user_stat.user_id
         WHERE audit_task.completed = TRUE
             AND NOT user_stat.excluded
             AND $isGoodAudit
       ) AS audit_task"""

  /**
   * Whether a vote counts: on the label's current type, not by its author, not by an excluded user. Same rule as
   * `ValidationService`. For a query that already has the label; otherwise use [[verdictVotes]].
   *
   * @param voteTypeKnown False for a schema before evolution 395, which skips the type check.
   * @return              A boolean SQL expression.
   */
  def isVerdictVote(
      schema: Option[String] = None,
      voteTypeKnown: Boolean = true
  ): String = {
    val typeCheck = if (voteTypeKnown) "AND label_validation.label_type = label.label_type" else ""
    s"label_validation.user_id <> label.user_id $typeCheck AND " +
      userCounts(schema, "label_validation.user_id", Contributors.NotExcluded)
  }

  /**
   * Votes that count ([[isVerdictVote]]).
   *
   * @param schema A city schema to read instead of the current one.
   * @return       A subquery for a FROM or JOIN clause.
   */
  def verdictVotes(
      schema: Option[String] = None,
      voteTypeKnown: Boolean = true
  ): String =
    s"""(
         SELECT label_validation.*
         FROM ${table(schema, "label_validation")} AS label_validation
         INNER JOIN ${table(schema, "label")} AS label ON label_validation.label_id = label.label_id
         WHERE ${isVerdictVote(schema, voteTypeKnown)}
       ) AS label_validation"""

  /**
   * Every vote by a user who counts, on any label. For "how many validations happened" totals. Twin of
   * `LabelValidationTable.votesCast`.
   *
   * @param schema A city schema to read instead of the current one.
   * @return       A subquery for a FROM or JOIN clause.
   */
  def votesCast(
      schema: Option[String] = None,
      contributors: Contributors = Contributors.NotExcluded
  ): String =
    s"""(
         SELECT label_validation.*
         FROM ${table(schema, "label_validation")} AS label_validation
         WHERE ${userCounts(schema, "label_validation.user_id", contributors)}
       ) AS label_validation"""

  /**
   * Votes voided by the #4842 repair, from users who count. The votes no longer decide anything, but the work still
   * happened, so activity totals include them.
   *
   * @param schema A city schema to read instead of the current one.
   * @return       A subquery for a FROM or JOIN clause.
   */
  def voidedVotesCast(schema: Option[String] = None): String =
    s"""(
         SELECT voided_label_validation.*
         FROM ${table(schema, "voided_label_validation")} AS voided_label_validation
         WHERE ${userCounts(schema, "voided_label_validation.user_id", Contributors.NotExcluded)}
       ) AS voided_label_validation"""

  /**
   * Counts rows, and how many of them are an AI account's (#6092). Rows are counted per user first, so the role
   * lookup runs once per user instead of once per row.
   *
   * @param from         A subquery from this object, e.g. `labels(schema)`.
   * @param userIdColumn The column holding the user's id in it, e.g. `label.user_id`.
   * @return             A one-row SELECT of `total` and `ai`, both integers.
   */
  def countWithAi(from: String, userIdColumn: String): String =
    s"""SELECT COALESCE(SUM(per_user.row_count), 0)::int AS total,
               COALESCE(SUM(per_user.row_count) FILTER (WHERE user_role.role = 'AI'), 0)::int AS ai
        FROM (
            SELECT $userIdColumn AS user_id, COUNT(*) AS row_count
            FROM $from
            GROUP BY $userIdColumn
        ) AS per_user
        LEFT JOIN sidewalk_login.user_role ON per_user.user_id = user_role.user_id"""

  /**
   * Whether a user is an AI account: the one rule for who placed a label (#6105, #6092). The accounts are looked up
   * once for the query, not once per row, since the login table holds millions of users.
   *
   * @param userIdColumn The column holding the user's id, e.g. `label.user_id`.
   * @return             A boolean SQL expression.
   */
  def isAiUser(userIdColumn: String): String =
    s"$userIdColumn = ANY (ARRAY(SELECT user_role.user_id FROM sidewalk_login.user_role WHERE user_role.role = 'AI'))"

  /** Whether the user in `work.user_id` isn't an AI account. */
  private val workIsNotAi: String =
    "NOT EXISTS (SELECT 1 FROM sidewalk_login.user_role WHERE user_role.user_id = work.user_id " +
      "AND user_role.role = 'AI')"

  /**
   * The work that makes someone a contributor: a counted label or a vote, voided votes included since the work still
   * happened (#3976).
   *
   * @param schema   A city schema to read instead of the current one.
   * @param withTime Adds a `done_at` column and keeps every row; otherwise each `user_id` comes back once.
   * @return         A SELECT of `user_id` (a `text` column), with no AI filter yet.
   */
  private def contributorWork(schema: Option[String], withTime: Boolean): String = {
    def time(column: String): String = if (withTime) s", $column AS done_at" else ""
    val union                        = if (withTime) "UNION ALL" else "UNION"
    s"""SELECT label.user_id${time("label.time_created")}
           FROM ${labels(schema)}
           $union
           SELECT label_validation.user_id${time("label_validation.end_timestamp")}
           FROM ${votesCast(schema)}
           $union
           SELECT voided_label_validation.user_id${time("voided_label_validation.end_timestamp")}
           FROM ${voidedVotesCast(schema)}"""
  }

  /**
   * People with a counted label or a vote ([[contributorWork]]). AI accounts are left out, since every count built on
   * this is a count of people (#5914).
   *
   * @param schema A city schema to read instead of the current one.
   * @return       A subquery for a FROM or JOIN clause, one row per distinct `user_id` (a `text` column).
   */
  def contributorIds(schema: Option[String] = None): String =
    s"""(
         SELECT work.user_id
         FROM (
           ${contributorWork(schema, withTime = false)}
         ) AS work
         WHERE $workIsNotAi
       ) AS contributor"""

  /**
   * When each contributor ([[contributorIds]]) first did work that counts.
   *
   * @param schema A city schema to read instead of the current one.
   * @return       A subquery for a FROM or JOIN clause, one row per `user_id` with its `first_at` timestamp.
   */
  def contributorFirstWork(schema: Option[String] = None): String =
    s"""(
         SELECT work.user_id, work.first_at
         FROM (
           SELECT work.user_id, MIN(work.done_at) AS first_at
           FROM (
             ${contributorWork(schema, withTime = true)}
           ) AS work
           GROUP BY work.user_id
         ) AS work
         WHERE $workIsNotAi
       ) AS contributor"""
}
