package models.utils

import com.google.inject.ImplementedBy
import models.user.{Role, SidewalkUserTableDef, UserRoleTableDef}
import models.utils.MyPostgresProfile.api.{given, *}
import play.api.Configuration
import play.api.db.slick.{DatabaseConfigProvider, HasDatabaseConfigProvider}
import slick.jdbc.GetResult

import java.time.OffsetDateTime
import javax.inject.{Inject, Singleton}

case class WebpageActivity(
    webpageActivityId: Int,
    userId: Option[String], // None for a visitor with no session.
    ipAddress: IpAddress,
    description: String,
    timestamp: OffsetDateTime,
    // The four below are only filled on rows the API controllers log (#5533); see ApiCaller.
    userAgent: Option[String] = None,
    fetchSite: Option[FetchSite] = None,
    fetchMode: Option[FetchMode] = None,
    originHost: Option[String] = None
)

/** One day's count of sign-ins or active users, for either anonymous or registered users. */
case class DailyCountByAnon(day: OffsetDateTime, isAnonymous: Boolean, count: Int)

/** Analytics data types for the v3 API usage dashboard. */
case class ApiEndpointCount(endpoint: String, count: Long)

/** Source-split analytics rows: each count is tagged with who made the calls, one of [[ApiSource.all]]. */
case class ApiEndpointSourceCount(endpoint: String, source: String, count: Long)
case class ApiDailySourceCount(date: String, source: String, count: Long)
case class ApiFormatSourceCount(format: String, source: String, count: Long)
case class ApiSourceIpCount(source: String, uniqueIps: Long)

/** The `source` values the API analytics queries sort calls into (#5533). */
object ApiSource {
  val External         = "external" // A script, a person opening or downloading a URL, or another website.
  val OwnPages         = "ownPages" // One of our own pages fetching data to draw itself, or one of our own scripts.
  val ApiDocs          = "apiDocs"  // The docs pages' "Try it" previews.
  val Crawler          = "crawler"  // Anything whose user agent says it is a bot.
  val all: Seq[String] = Seq(External, OwnPages, ApiDocs, Crawler)
}

class WebpageActivityTableDef(tag: Tag) extends Table[WebpageActivity](tag, "webpage_activity") {
  def webpageActivityId: Rep[Int] = column[Int]("webpage_activity_id", O.PrimaryKey, O.AutoInc)
  def userId: Rep[Option[String]] = column[Option[String]]("user_id")
  def ipAddress: Rep[IpAddress]   = column[IpAddress]("ip_address")
  def activity: Rep[String]       = column[String]("activity")
  // DEFAULT now() in the DB (O.Default holds a value, not an expression).
  def timestamp: Rep[OffsetDateTime] = column[OffsetDateTime]("timestamp")
  // CHECKs in the DB: user_agent is at most 512 characters and origin_host at most 253.
  def userAgent: Rep[Option[String]]    = column[Option[String]]("user_agent")
  def fetchSite: Rep[Option[FetchSite]] = column[Option[FetchSite]]("fetch_site")
  def fetchMode: Rep[Option[FetchMode]] = column[Option[FetchMode]]("fetch_mode")
  def originHost: Rep[Option[String]]   = column[Option[String]]("origin_host")

  def * = (webpageActivityId, userId, ipAddress, activity, timestamp, userAgent, fetchSite, fetchMode, originHost)
    .mapTo[WebpageActivity]

  def user = foreignKey("webpage_activity_user_id_fkey", userId, TableQuery[SidewalkUserTableDef])(_.userId.?)
}

@ImplementedBy(classOf[WebpageActivityTable])
trait WebpageActivityTableRepository {}

@Singleton
class WebpageActivityTable @Inject() (protected val dbConfigProvider: DatabaseConfigProvider, config: Configuration)
    extends WebpageActivityTableRepository
    with HasDatabaseConfigProvider[MyPostgresProfile] {

  val activities = TableQuery[WebpageActivityTableDef]
  val userRoles  = TableQuery[UserRoleTableDef]

  def insert(activity: WebpageActivity): DBIO[Int] = {
    (activities returning activities.map(_.webpageActivityId)) += activity
  }

  // Most of these have details tacked on (`AnonAutoSignUp_url="/explore"`), so they're matched by how they start.
  private def isAnonSignUp(a: WebpageActivityTableDef): Rep[Boolean] = a.activity like "AnonAutoSignUp%"
  private def isRealSignIn(a: WebpageActivityTableDef): Rep[Boolean] =
    a.activity === "SignIn" || (a.activity like "SignInSuccess%")

  /** Activity rows of accounts that aren't anonymous, the only ones the admin Users tab lists. */
  private def nonAnonActivities(keep: WebpageActivityTableDef => Rep[Boolean]) =
    activities.filter(keep).join(userRoles).on(_.userId === _.userId).filter(_._2.role =!= Role.Anonymous)

  /**
   * Get the time that each non-anonymous user signed up (if we have it logged).
   */
  def getSignUpTimes: DBIO[Seq[(String, Option[OffsetDateTime])]] = {
    nonAnonActivities(_.activity === "SignUp")
      .groupBy(_._2.userId)
      .map { case (_userId, group) => (_userId, group.map(_._1.timestamp).max) }
      .result
  }

  /**
   * For each non-anonymous user, gets count of number of sign ins and the timestamp of their most recent sign-in.
   */
  def getSignInTimesAndCounts: DBIO[Seq[(String, (Int, Option[OffsetDateTime]))]] = {
    nonAnonActivities(isRealSignIn)
      .groupBy(_._2.userId)
      .map { case (_userId, rows) => (_userId, (rows.length, rows.map(_._1.timestamp).max)) }
      .result
  }

  /**
   * Daily count of successful sign-in events, split by whether the signer is anonymous.
   *
   * Failed and throttled attempts are left out.
   *
   * @return One row per day and anon flag, sorted ascending; `day` is the timestamp truncated to the day.
   */
  def getSignInCountsByDate: DBIO[Seq[DailyCountByAnon]] = {
    activities
      // Anyone can log an activity string without a session, but a real sign-in always has a user.
      .filter(a => a.userId.isDefined && (isRealSignIn(a) || isAnonSignUp(a)))
      .map(a => (a.timestamp.trunc("day"), isAnonSignUp(a), a.webpageActivityId))
      .groupBy { case (day, isAnon, _) => (day, isAnon) }
      .map { case ((day, isAnon), group) => (day, isAnon, group.length) }
      .sortBy { case (day, _, _) => day }
      .map { case (day, isAnon, count) => (day, isAnon, count).mapTo[DailyCountByAnon] }
      .result
  }

  /**
   * Daily count of distinct active users (anyone with logged webpage activity that day), split by anonymous vs not.
   *
   * "Active" is intentionally broad — any logged activity counts — so this measures how many people showed up, not how
   * much they did. Split on role "Anonymous" so registered engagement can be read separately from drive-by anon traffic.
   *
   * @return One row per day and anon flag, counting distinct users; sorted ascending by day.
   */
  def getActiveUserCountsByDate: DBIO[Seq[DailyCountByAnon]] = {
    val activeUsers = for {
      _activity <- activities
      _userRole <- userRoles if _activity.userId === _userRole.userId
    } yield (_activity.timestamp.trunc("day"), _userRole.role === Role.Anonymous, _activity.userId)

    activeUsers
      .groupBy { case (day, isAnon, _) => (day, isAnon) }
      .map { case ((day, isAnon), group) => (day, isAnon, group.map { case (_, _, userId) => userId }.countDistinct) }
      .sortBy { case (day, _, _) => day }
      .map { case (day, isAnon, count) => (day, isAnon, count).mapTo[DailyCountByAnon] }
      .result
  }

  /**
   * Daily count of newly registered users, bucketed by their `SignUp` event.
   *
   * Only registered sign-ups count — anonymous `AnonAutoSignUp` events fire for every drive-by session and would swamp
   * the signal, so they're excluded; this is "new accounts per day".
   *
   * @return DBIO[Seq[(day, count)]] — sorted ascending by day.
   */
  def getNewUserCountsByDate: DBIO[Seq[(OffsetDateTime, Int)]] = {
    activities
      .filter(_.activity === "SignUp")
      .map(_.timestamp.trunc("day"))
      .groupBy(x => x)
      .map { case (day, group) => (day, group.length) }
      .sortBy { case (day, _) => day }
      .result
  }

  /**
   * See if the user has previous logs for a specific activity.
   */
  def findUserActivity(activity: String, userId: String): DBIO[Seq[WebpageActivity]] = {
    activities.filter(a => a.userId === userId && a.activity === activity).result
  }

  /**
   * The v3 API calls in the window, the rows every API analytics query below counts.
   *
   * @param days Number of past days to include (0 = all time).
   * @return A SQL condition on webpage_activity.
   */
  private def v3ApiCallsSince(days: Int): String =
    if (days > 0) s"activity LIKE 'GET /v3/api/%' AND timestamp >= NOW() - INTERVAL '$days days'"
    else "activity LIKE 'GET /v3/api/%'"

  /**
   * Our cities' hosts on this stage, as a SQL list. They come from config, and only host characters are let through.
   */
  private val cityHostsSql: String = {
    val stage = config.get[String]("environment-type")
    val hosts = config
      .get[Seq[String]]("city-params.city-ids")
      .flatMap(cityId => config.getOptional[String](s"city-params.landing-page-url.$stage.$cityId"))
      .flatMap(ApiCaller.hostOf)
      .map(_.filter(char => char.isLetterOrDigit || char == '.' || char == '-'))
    (hosts :+ "").distinct.map(host => s"'$host'").mkString(", ") // The empty entry keeps `IN ()` valid SQL.
  }

  /**
   * SQL CASE sorting each v3 API call by who made it (#5533), into one of [[ApiSource.all]].
   *
   * A browser reports a page's own background fetch as same-origin, or same-site when the page is on another host
   * under our domain, and never as `navigate`. That domain is the whole university's, so a same-site call is ours
   * only when it came from one of our cities. A person opening or downloading a URL is a `navigate`, and the docs
   * pages' download buttons, which fetch the file themselves, carry `utm_source=docsDownload` to say so. A script of
   * our own looks like anyone else's, so it tags its calls `utm_source=team`. Rows logged before these columns
   * existed have nothing but the tags to go on and otherwise count as external.
   *
   * Two small leaks remain. Safari before 16.4 sends no fetch headers, so our pages on it count as external. And a
   * script that replays a browser's copied headers counts as our page.
   */
  private val sourceCase: String =
    s"""CASE
       |  WHEN activity LIKE '%utm_source=apiDocs%' THEN '${ApiSource.ApiDocs}'
       |  WHEN activity LIKE '%utm_source=team%' THEN '${ApiSource.OwnPages}'
       |  WHEN user_agent ~* '(bot|crawl|spider|slurp)' THEN '${ApiSource.Crawler}'
       |  WHEN (fetch_site = 'same-origin' OR (fetch_site = 'same-site' AND origin_host IN ($cityHostsSql)))
       |    AND fetch_mode IS DISTINCT FROM 'navigate'
       |    AND activity NOT LIKE '%utm_source=docsDownload%' THEN '${ApiSource.OwnPages}'
       |  ELSE '${ApiSource.External}'
       |END""".stripMargin

  private def sourceFilter(externalOnly: Boolean): String =
    if (externalOnly) s"AND $sourceCase = '${ApiSource.External}'" else ""

  /**
   * Returns per-endpoint call counts for v3 API requests.
   *
   * The `activity` column stores Play's `request.toString`, which is "METHOD /path?query", so filtering on
   * `'GET /v3/api/%'` catches all v3 API GETs. The endpoint is extracted by stripping the HTTP method and
   * any query string using `SPLIT_PART`.
   *
   * @param externalOnly If true, counts only the calls from outside (see `sourceCase`).
   * @param days         Number of past days to include (0 = no date filter / all time).
   * @return DBIO with a sequence of (endpoint, count) tuples, ordered by count descending.
   */
  def getApiEndpointCounts(externalOnly: Boolean, days: Int): DBIO[Seq[ApiEndpointCount]] = {
    given gr: GetResult[ApiEndpointCount] = r => ApiEndpointCount(r.nextString(), r.nextLong())
    sql"""
      SELECT SPLIT_PART(SPLIT_PART(activity, ' ', 2), '?', 1) AS endpoint, COUNT(*) AS call_count
      FROM webpage_activity
      WHERE #${v3ApiCallsSince(days)}
        #${sourceFilter(externalOnly)}
      GROUP BY endpoint
      ORDER BY call_count DESC
    """.as[ApiEndpointCount]
  }

  /**
   * Returns the count of distinct IP addresses that have made v3 API requests.
   *
   * @param externalOnly If true, counts only the callers from outside (see `sourceCase`).
   * @param days         Number of past days to include (0 = all time).
   * @return DBIO with the unique IP count.
   */
  def getApiUniqueIpCount(externalOnly: Boolean, days: Int): DBIO[Long] = {
    sql"""
      SELECT COUNT(DISTINCT ip_address)
      FROM webpage_activity
      WHERE #${v3ApiCallsSince(days)}
        #${sourceFilter(externalOnly)}
    """.as[Long].head
  }

  /**
   * Per-endpoint v3 API call counts split by source.
   * @param days Number of past days to include (0 = all time).
   */
  def getApiEndpointCountsBySource(days: Int): DBIO[Seq[ApiEndpointSourceCount]] = {
    given gr: GetResult[ApiEndpointSourceCount] =
      r => ApiEndpointSourceCount(r.nextString(), r.nextString(), r.nextLong())
    sql"""
      SELECT SPLIT_PART(SPLIT_PART(activity, ' ', 2), '?', 1) AS endpoint,
             #$sourceCase AS source,
             COUNT(*) AS call_count
      FROM webpage_activity
      WHERE #${v3ApiCallsSince(days)}
      GROUP BY endpoint, source
      ORDER BY call_count DESC
    """.as[ApiEndpointSourceCount]
  }

  /**
   * Daily v3 API call counts split by source, ordered by date ascending.
   * @param days Number of past days to include (0 = all time).
   */
  def getApiDailyCountsBySource(days: Int): DBIO[Seq[ApiDailySourceCount]] = {
    given gr: GetResult[ApiDailySourceCount] = r => ApiDailySourceCount(r.nextString(), r.nextString(), r.nextLong())
    sql"""
      SELECT DATE(timestamp)::text AS date,
             #$sourceCase AS source,
             COUNT(*) AS call_count
      FROM webpage_activity
      WHERE #${v3ApiCallsSince(days)}
      GROUP BY date, source
      ORDER BY date ASC
    """.as[ApiDailySourceCount]
  }

  /**
   * v3 API call counts by requested format (filetype, defaulting to json) split by source.
   * @param days Number of past days to include (0 = all time).
   */
  def getApiFormatCountsBySource(days: Int): DBIO[Seq[ApiFormatSourceCount]] = {
    given gr: GetResult[ApiFormatSourceCount] = r => ApiFormatSourceCount(r.nextString(), r.nextString(), r.nextLong())
    sql"""
      SELECT COALESCE((REGEXP_MATCH(activity, '[?&]filetype=([^&\s]+)'))[1], 'json') AS format,
             #$sourceCase AS source,
             COUNT(*) AS call_count
      FROM webpage_activity
      WHERE #${v3ApiCallsSince(days)}
      GROUP BY format, source
      ORDER BY call_count DESC
    """.as[ApiFormatSourceCount]
  }

  /**
   * Distinct IP counts for v3 API requests split by source. Note: per-source distinct counts cannot be summed to a
   * grand total (an IP may appear in several), so the dashboard's overall unique-IP figure comes from
   * getApiUniqueIpCount.
   * @param days Number of past days to include (0 = all time).
   */
  def getApiUniqueIpCountsBySource(days: Int): DBIO[Seq[ApiSourceIpCount]] = {
    given gr: GetResult[ApiSourceIpCount] = r => ApiSourceIpCount(r.nextString(), r.nextLong())
    sql"""
      SELECT #$sourceCase AS source, COUNT(DISTINCT ip_address) AS ip_count
      FROM webpage_activity
      WHERE #${v3ApiCallsSince(days)}
      GROUP BY source
    """.as[ApiSourceIpCount]
  }

  /**
   * The date of the most recent v3 API call across all time (window-independent). Lets the dashboard explain an empty
   * trend — "no calls in the last N days; the most recent was on ..." — and distinguish that from a never-used API.
   *
   * @return ISO date (`YYYY-MM-DD`) of the latest v3 API call, or `None` if the API has never been called.
   */
  def getLastApiCallDate: DBIO[Option[String]] = {
    sql"""
      SELECT MAX(date(timestamp))::TEXT
      FROM webpage_activity
      WHERE #${v3ApiCallsSince(0)}
    """.as[Option[String]].head
  }
}
