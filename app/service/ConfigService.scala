package service

import com.google.inject.ImplementedBy
import com.typesafe.config.ConfigException
import models.api.{AggregateStats, DailyStatRecord, LabelTypeStats}
import models.pano.PanoSource
import models.utils.MyPostgresProfile.api.given
import models.utils.*
import play.api.cache.AsyncCacheApi
import play.api.db.slick.{DatabaseConfigProvider, HasDatabaseConfigProvider}
import play.api.i18n.{Lang, MessagesApi}
import play.api.libs.ws.WSClient
import play.api.libs.ws.WSBodyWritables.*
import play.api.{Configuration, Logger}
import play.twirl.api.Html
import slick.dbio.DBIO

import java.lang.management.ManagementFactory
import java.time.format.{DateTimeFormatter, FormatStyle}
import java.time.{Instant, LocalDate, OffsetDateTime, ZoneId, ZoneOffset}
import java.time.temporal.ChronoUnit
import javax.inject.*
import scala.concurrent.duration.{Duration, FiniteDuration}
import scala.concurrent.{ExecutionContext, Future}
import scala.reflect.ClassTag
import scala.util.{Random, Try}
import scala.util.control.NonFatal

/**
 * Which cities the by-name global leaderboard may read, split by what it may read them for (#3719).
 *
 * The two sets differ because contributing and opting out are asymmetric: a city has to clear every bar to put its
 * mappers' labels on a public, cross-deployment board, but a mapper's "don't name me" is worth honoring from any city
 * where the flag actually means that. Aggregate, non-identifying totals (the community-impact band, /v3/api stats) are
 * unaffected by either set and still cover every city (#4480).
 *
 * @param cities        (cityId, schema) pairs whose labels, distance, and missions count toward the board, in
 *                      configured order. A city qualifies only if it is a real, publicly launched deployment that has
 *                      not opted out, does not default profiles to private, and is far enough along on evolutions to
 *                      have every column the query reads.
 * @param optOutSchemas Schemas to additionally honor `on_leaderboard = FALSE` from without counting their
 *                      contributions — leaderboard-ready deployments held out of `cities` for a reason unrelated to
 *                      what the flag means there. Excludes private-by-default deployments, where the flag starts off
 *                      for everyone and so cannot be read as a deliberate opt-out.
 */
case class GlobalLeaderboardScope(cities: Seq[(String, String)], optOutSchemas: Seq[String])

/**
 * Which cities a self-view fan-out may read, and which it had to leave out (#4526).
 *
 * @param cities         (cityId, schema) pairs in configured order.
 * @param skippedSchemas Schemas held back because they lack a column the query reads. A volunteer's hours page reports
 *                       this count to the reader, since a dropped city can only ever make their total look smaller.
 */
case class SelfViewScope(cities: Seq[(String, String)], skippedSchemas: Seq[String])

case class CityInfo(
    cityId: String,
    stateId: Option[String],
    countryId: String,
    cityNameShort: String,
    cityNameFormatted: String,
    searchText: String,
    URL: String,
    visibility: String
) {

  /**
   * Whether this deployment is publicly launched, i.e. its `city-params.status` entry is `public`.
   *
   * The one place the rule lives for callers holding a [[CityInfo]], so a surface that decides whether to publish a
   * deployment's address can't drift from the others. Any unrecognized status reads as not public: the failure that
   * matters here is disclosing an unlaunched deployment, not withholding a launched one (#5259).
   */
  def isPublic: Boolean = visibility == "public"
}

/**
 * The credential a page hands its pano viewer.
 * @param source    The city's imagery provider.
 * @param token     Bearer token or API key; empty for a keyless provider.
 * @param expiresAt Set only for per-session tokens (Infra3d), which the viewer must renew; None for static keys.
 */
case class ImageryAccessToken(source: PanoSource, token: String, expiresAt: Option[OffsetDateTime])

case class CommonPageData(
    cityId: String,
    environmentType: String,
    googleAnalyticsId: String,
    prodUrl: String,
    imagerySource: PanoSource,
    imageryAccessToken: String,
    gMapsApiKey: String,
    mapboxApiKey: String,
    versionId: String,
    versionTimestamp: OffsetDateTime,
    versionDescription: Option[String],
    appStartTime: OffsetDateTime,
    buildCommit: Option[String],
    buildDescribe: Option[String],
    buildDirty: Boolean,
    allCityInfo: Seq[CityInfo],
    // Who volunteers contact about service hours, and the name they list as their supervisor (#4375).
    volunteerEmail: String,
    volunteerSupervisor: String,
    // Whether the sign-up form's project-news box starts checked here (#5864): only where email law is opt-out.
    newsEmailPreChecked: Boolean,
    // Content-fingerprint digests for the assets JS builds URLs for, serialized once at startup by
    // AssetManifestService; stamped on every page for util.assetPath (#4893).
    assetDigestsJson: Html,
    // Every translation file under public/locales/, so i18next only asks for ones that exist (#5570).
    localeFilesJson: Html,
    // Every language the site offers (play.i18n.langs), so i18next only asks for translation files that exist.
    supportedLanguages: Seq[String]
) {

  def versionDate: LocalDate = CommonPageData.releaseDate(versionTimestamp)

  def versionDateLabel(lang: Lang): String = CommonPageData.releaseDateLabel(versionTimestamp, lang)

  /** The deployment city's info; cityId always comes from the same config that builds allCityInfo. */
  def currentCity: CityInfo = allCityInfo.find(_.cityId == cityId).get

  /** Whether search engines may index this deployment (#5120); see [[models.utils.SeoUtils.isIndexable]]. */
  def isIndexable: Boolean = SeoUtils.isIndexable(environmentType, currentCity.visibility, imagerySource.name)
}

object CommonPageData {

  /** A release's day in UTC, so it doesn't follow the server's time zone and matches the admin deploy strip. */
  def releaseDate(released: OffsetDateTime): LocalDate = released.atZoneSameInstant(ZoneOffset.UTC).toLocalDate

  /** A release's date in the reader's language's date style (e.g. "October 7, 2026"). */
  def releaseDateLabel(released: OffsetDateTime, lang: Lang): String =
    releaseDate(released).format(DateTimeFormatter.ofLocalizedDate(FormatStyle.LONG).withLocale(lang.toLocale))
}

/**
 * One week's contribution volume for a city, for the Across Cities activity trends (#4329).
 *
 * @param weekStart    Monday (Pacific) of the week.
 * @param labels       Non-tutorial, non-excluded labels created that week.
 * @param validations  Validations by non-excluded users that week.
 * @param activeUsers  Distinct non-excluded users who labeled or validated that week. Summed across cities for the
 *                     "active users over time" overview line, this slightly over-counts users active in multiple cities.
 * @param newUsers     Users whose first-ever label or validation fell in that week — the increment for the cumulative
 *                     users chart (#4686). Only populated on full-history queries: a trailing window can't know a
 *                     user's true first week, so bounded queries return 0 here.
 */
case class WeeklyPoint(weekStart: LocalDate, labels: Int, validations: Int, activeUsers: Int, newUsers: Int)

/**
 * How one account's contribution is attributed on the Across Cities page (#4931).
 *
 * The distinction is what lets the page report community activity honestly. `Ai` output can dwarf everything people
 * did — one pipeline account was 80% of prod's weekly validations — and an `Anonymous` account is a per-cookie
 * identity, so a repeat visitor without an account shows up as several of them and cannot be counted as a person.
 *
 * String values match the labels [[models.utils.ConfigTable]]'s `account_kinds` CTE emits, which is how a row is
 * parsed back into this type.
 */
enum ContributorKind(val name: String) extends NamedEnum {
  case Registered extends ContributorKind("registered")
  case Anonymous  extends ContributorKind("anonymous")
  case Ai         extends ContributorKind("ai")
}

object ContributorKind extends NamedEnumCompanion[ContributorKind]

/**
 * One person's contribution to one city on one day, the grain the per-day bar charts are built from (#4931).
 *
 * @param day         Calendar day (Pacific).
 * @param userId      The contributor's user id, which identifies them across cities when their days are merged.
 * @param username    Their display name, empty when `sidewalk_login` has no row for the id.
 * @param kind        How this account's activity is attributed — a person, a cookie identity, or the pipeline.
 * @param labels      Non-tutorial, non-excluded labels they created that day.
 * @param validations Validations they submitted that day.
 */
case class DailyContributorActivity(
    day: LocalDate,
    userId: String,
    username: String,
    kind: ContributorKind,
    labels: Int,
    validations: Int
)

/**
 * One day's activity in one city at the grain the trailing-year baseline needs (#5653).
 *
 * Registered people keep their user id so the service can count each person once per day across cities, the way the
 * daily bars do. Anonymous and AI rows are collapsed to one row per (day, kind): neither feeds a cross-city headcount,
 * and per-cookie anonymous accounts would otherwise dominate a 365-day result set from every schema.
 *
 * @param day         Calendar day (Pacific).
 * @param userId      The registered contributor's user id; empty for a collapsed anonymous or AI row.
 * @param kind        How this activity is attributed — a person, a cookie identity, or the pipeline.
 * @param labels      Non-tutorial, non-excluded labels created that day.
 * @param validations Validations submitted that day.
 */
case class DailyBaselineRow(day: LocalDate, userId: String, kind: ContributorKind, labels: Int, validations: Int)

/**
 * Trailing-year per-day averages that the Across Cities per-day charts are read against (#5653).
 *
 * Counted on the bars' own basis (see [[DailyPoint]]), so a bar and the reference line under it measure the same
 * thing: volumes are people's work with AI excluded, and contributors are distinct registered people per day across
 * cities. Today is outside the window because its bar is still filling in and would drag the average down.
 *
 * @param days               How many days the averages are taken over; quiet days count as zero.
 * @param windowStart        First day of the window (Pacific).
 * @param windowEnd          Last day of the window (Pacific), which is yesterday.
 * @param labelsPerDay       Mean labels people created per day.
 * @param validationsPerDay  Mean validations people submitted per day.
 * @param contributorsPerDay Mean distinct registered contributors per day.
 */
case class DailyBaseline(
    days: Int,
    windowStart: LocalDate,
    windowEnd: LocalDate,
    labelsPerDay: Double,
    validationsPerDay: Double,
    contributorsPerDay: Double
)

/**
 * One person's contribution to one city across both rolling weekly windows (#4931).
 *
 * @param userId              The contributor's user id.
 * @param username            Their display name, empty when `sidewalk_login` has no row for the id.
 * @param kind                How this account's activity is attributed.
 * @param labels7d            Labels they created in the trailing 7 days.
 * @param labelsPrior7d       Labels they created 7–14 days ago.
 * @param validations7d       Validations they submitted in the trailing 7 days.
 * @param validationsPrior7d  Validations they submitted 7–14 days ago.
 */
case class ContributorWindowActivity(
    userId: String,
    username: String,
    kind: ContributorKind,
    labels7d: Int,
    labelsPrior7d: Int,
    validations7d: Int,
    validationsPrior7d: Int
)

/**
 * One day's contribution volume across cities, for the Across Cities per-day bar charts (#4686, #4931, #5653).
 *
 * Counted on the same two bases as [[ActivityWindowSummary]] — volumes are human work with pipeline work beside it,
 * headcounts are distinct and split registered / anonymous / AI. One AI account can out-produce every person in the
 * project on a given day, so a blended total would describe the pipeline's schedule, not the community's day.
 *
 * @param day           Calendar day (Pacific).
 * @param labels        Non-tutorial, non-excluded labels people created that day (registered and anonymous).
 * @param validations   Validations people submitted that day.
 * @param contributors  Distinct registered people who labeled or validated that day, across all cities.
 * @param anonSessions  Distinct anonymous (per-cookie) identities active that day, across all cities.
 * @param aiLabels      Labels created that day by accounts holding the `AI` role.
 * @param aiValidations Validations submitted that day by accounts holding the `AI` role.
 * @param aiAgents      Distinct AI accounts active that day, across all cities.
 */
case class DailyPoint(
    day: LocalDate,
    labels: Int,
    validations: Int,
    contributors: Int,
    anonSessions: Int,
    aiLabels: Int,
    aiValidations: Int,
    aiAgents: Int
)

/**
 * One day's cross-city activity: the volumes behind that day's bars, plus the breakdown its hover card shows (#4931).
 *
 * @param point            The day's totals.
 * @param topCities        The day's busiest cities, most human activity first.
 * @param contributors     The day's busiest *nameable* contributors — registered accounts and AI, merged across cities
 *                         so a person active in two shows up once, capped at [[ConfigService.DayContributorLimit]].
 *                         Anonymous contributors are counted in `point.anonSessions` but never listed, because their
 *                         usernames are generated cookie ids rather than names.
 * @param contributorTotal How many contributors the capped list was drawn from, on the same nameable basis, so a card
 *                         can say exactly how many it is not showing.
 */
case class DailyActivity(
    point: DailyPoint,
    topCities: Seq[CityDayTotals],
    contributors: Seq[DailyContributor],
    contributorTotal: Int
)

/**
 * One city's share of a single day, for the "top cities" line of a day's hover card (#4931).
 *
 * @param cityId       The city id (e.g. "seattle-wa").
 * @param labels       Labels people created there that day.
 * @param validations  Validations people submitted there that day.
 * @param contributors Distinct people active there that day.
 */
case class CityDayTotals(cityId: String, labels: Int, validations: Int, contributors: Int)

/**
 * One contributor's day, merged across every city they were active in (#4931).
 *
 * @param username    Their display name, empty when `sidewalk_login` has no row for the id.
 * @param kind        How this account's activity is attributed.
 * @param labels      Labels they created that day.
 * @param validations Validations they submitted that day.
 * @param cities      Where that work happened, busiest first (#5495). Kept through the merge because the card names
 *                    who was active in order to send an admin to their work, and that work lives on one deployment
 *                    per city — a name without its city can't be looked up.
 */
case class DailyContributor(
    username: String,
    kind: ContributorKind,
    labels: Int,
    validations: Int,
    cities: Seq[ContributorCityDay] = Seq.empty
)

/**
 * One contributor's share of a single city on a single day, the per-city split under their line in a day's card (#5495).
 *
 * @param cityId      The city id (e.g. "seattle-wa").
 * @param labels      Labels they created there that day.
 * @param validations Validations they submitted there that day.
 */
case class ContributorCityDay(cityId: String, labels: Int, validations: Int)

/**
 * Cross-city rolling week-over-week activity — the trailing 7 days vs the 7 before — for the "Today & this week"
 * tiles on the Across Cities page (#4758).
 *
 * Windows are exact rolling 168-hour spans (the same basis as [[CityScorecard]]'s labels7d/validations7d), not
 * Pacific calendar days, so the tiles agree with the per-city 7d columns. Same activity definition, exclusions, and
 * attribution split as [[DailyPoint]].
 *
 * The two families of number here are counted differently, and the difference is the whole point. **Volumes** are
 * human work with pipeline work reported beside it: `labels7d`/`validations7d` cover registered *and* anonymous
 * contributors, because an anonymous visitor's label is still a person's label, while `ai*` is the pipeline's.
 * **Headcounts** split three ways, because only a registered account reliably denotes one person: an anonymous account
 * is a per-cookie identity that a repeat visitor mints again, so it is reported as a session, not a contributor.
 *
 * Every headcount is *distinct* at whatever scope the instance describes — see [[ActivityWindowSummary.fromContributors]]
 * for the one-row-per-person precondition that guarantees it.
 *
 * @param labels7d              Labels people created in the trailing 7 days (registered and anonymous).
 * @param labelsPrior7d         Labels people created 7–14 days ago.
 * @param validations7d         Validations people submitted in the trailing 7 days.
 * @param validationsPrior7d    Validations people submitted 7–14 days ago.
 * @param aiLabels7d            Labels created in the trailing 7 days by `AI`-role accounts.
 * @param aiLabelsPrior7d       Labels created 7–14 days ago by `AI`-role accounts.
 * @param aiValidations7d       Validations submitted in the trailing 7 days by `AI`-role accounts.
 * @param aiValidationsPrior7d  Validations submitted 7–14 days ago by `AI`-role accounts.
 * @param contributors7d        Distinct registered people who labeled or validated in the trailing 7 days.
 * @param contributorsPrior7d   Same, for 7–14 days ago.
 * @param anonSessions7d        Distinct anonymous (per-cookie) identities active in the trailing 7 days.
 * @param anonSessionsPrior7d   Same, for 7–14 days ago.
 * @param aiAgents7d            Distinct `AI`-role accounts active in the trailing 7 days.
 */
case class ActivityWindowSummary(
    labels7d: Int,
    labelsPrior7d: Int,
    validations7d: Int,
    validationsPrior7d: Int,
    aiLabels7d: Int,
    aiLabelsPrior7d: Int,
    aiValidations7d: Int,
    aiValidationsPrior7d: Int,
    contributors7d: Int,
    contributorsPrior7d: Int,
    anonSessions7d: Int,
    anonSessionsPrior7d: Int,
    aiAgents7d: Int
)

object ActivityWindowSummary {

  /** A window with nothing in it — the fallback for a city whose schema read failed. */
  val empty: ActivityWindowSummary = ActivityWindowSummary(0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0)

  /**
   * Rolls per-person rows up into window totals.
   *
   * Every count the page shows comes from this one derivation, so a headline number and the contributor list behind it
   * can't drift apart.
   *
   * **Precondition: `rows` holds at most one row per person.** Headcounts here are `count`s of matching rows, so they
   * are distinct people exactly as far as that holds. It holds per city because the DAO groups by user; to summarize
   * across cities, merge a person's rows first (see [[ConfigService.mergeByContributor]]) rather than summing
   * per-city summaries — summing would count someone active in three cities as three contributors. There is
   * deliberately no `add` on this type: field-wise addition is correct for the volumes and wrong for every headcount,
   * and a single combinator can't be both.
   *
   * @param rows Contributors, at most one row each.
   * @return     Their window totals.
   */
  def fromContributors(rows: Seq[ContributorWindowActivity]): ActivityWindowSummary = {
    val byKind = rows.groupBy(_.kind).withDefaultValue(Seq.empty)
    val ai     = byKind(ContributorKind.Ai)
    val anon   = byKind(ContributorKind.Anonymous)
    val people = byKind(ContributorKind.Registered) ++ anon
    ActivityWindowSummary(
      labels7d = people.map(_.labels7d).sum,
      labelsPrior7d = people.map(_.labelsPrior7d).sum,
      validations7d = people.map(_.validations7d).sum,
      validationsPrior7d = people.map(_.validationsPrior7d).sum,
      aiLabels7d = ai.map(_.labels7d).sum,
      aiLabelsPrior7d = ai.map(_.labelsPrior7d).sum,
      aiValidations7d = ai.map(_.validations7d).sum,
      aiValidationsPrior7d = ai.map(_.validationsPrior7d).sum,
      contributors7d = byKind(ContributorKind.Registered).count(c => c.labels7d + c.validations7d > 0),
      contributorsPrior7d = byKind(ContributorKind.Registered).count(c => c.labelsPrior7d + c.validationsPrior7d > 0),
      anonSessions7d = anon.count(c => c.labels7d + c.validations7d > 0),
      anonSessionsPrior7d = anon.count(c => c.labelsPrior7d + c.validationsPrior7d > 0),
      aiAgents7d = ai.count(c => c.labels7d + c.validations7d > 0)
    )
  }
}

/**
 * One city's rolling weekly windows, with the people whose work they are made of (#4758, #4931).
 *
 * @param summary          The city's window totals.
 * @param contributors     Its nameable contributors — registered accounts and AI — busiest first and capped at
 *                         [[ConfigService.WindowContributorLimit]], for the "Most active cities" hover cards.
 *                         Anonymous contributors are counted in the summary but never listed (generated cookie ids).
 * @param contributorTotal How many contributors the capped list was drawn from, on the same nameable basis, so a card
 *                         can say exactly how many it is not showing.
 */
case class CityActivityWindow(
    summary: ActivityWindowSummary,
    contributors: Seq[ContributorWindowActivity],
    contributorTotal: Int
)

/**
 * Rolling week-over-week activity for every available city plus the cross-city total (#4758).
 *
 * The per-city rows and the total come from one pass: each city is queried once, and `total` is derived from those same
 * rows. So the "Most active cities" table costs nothing beyond the "Today & this week" tiles that need the total anyway.
 *
 * `total` is **not** the per-city summaries added up. Volumes would survive that, but headcounts would not: someone who
 * mapped in three cities is three per-city contributors and one person. So the total re-derives from every city's rows
 * merged by person, which is why it can be smaller than the same column summed down the table — worth a note wherever
 * the two appear together.
 *
 * @param byCity Per-city windows, keyed by city id. Cities whose query failed carry zeros rather than being dropped.
 * @param total  Cross-city totals: volumes summed, headcounts distinct across all cities.
 */
case class CrossCityActivityWindows(byCity: Map[String, CityActivityWindow], total: ActivityWindowSummary)

/**
 * One city's summary row for the cross-city "Across Cities" admin overview (#4329).
 *
 * Unlike [[AggregateStats]], which sums every city into one total, this keeps each deployment separate so they can be
 * compared side by side across four lenses: coverage (how much is left), activity (what's happening and when), data
 * patterns (the label-type mix), and data quality (how trustworthy the data is). Display name / URL / visibility are
 * intentionally NOT here — they come from `getAllCityInfo(lang)` and are merged at the controller layer, so this
 * (cached) value stays language-agnostic.
 *
 * Counts use the same exclusions as the rest of the stats code (`NOT user_stat.excluded`, non-deleted, non-tutorial).
 *
 * @param cityId                  The city id (e.g. "seattle-wa").
 * @param totalStreets            Open streets in the city, minus the tutorial street.
 * @param auditedStreets          Current streets: mapped, with a good audit on today's imagery.
 * @param coverage                auditedStreets / totalStreets in [0, 1]; 0.0 when the city has no streets.
 * @param totalKm                 Total length of the counted streets, in km.
 * @param auditedKm               Length of the current streets, in km.
 * @param walkedKm                Length of every completed audit on a counted street, repeats and outdated imagery
 *                                included, in km: effort rather than coverage.
 * @param mappedKm                Length of the mapped streets, in km: the figure the public pages show.
 *                                `mappedKm - auditedKm` is the re-audit backlog (#4384).
 * @param totalLabels             Non-tutorial, non-excluded labels (reconciles with the city's single-city total).
 * @param aiLabels                Subset of totalLabels authored by the AI role.
 * @param labelsWithSeverity      Subset of totalLabels that have a severity rating (a data-completeness signal).
 * @param labelsSeverityEligible  Labels whose type CAN take a rating (LabelType.ratedTypeNames) — the correct
 *                                denominator for "% with severity".
 * @param labelsWithTags          Subset of totalLabels that have at least one tag applied.
 * @param labelsTagEligible       Labels whose type CAN take tags (types present in this deployment's tag table) — the
 *                                correct denominator for "% with tags".
 * @param labelsValidated         Labels that have at least one validation.
 * @param totalValidations        All validations by non-excluded users, including AI and voided votes.
 * @param validationsAgree        HUMAN (non-AI) votes that count toward a verdict, with an "Agree" result.
 * @param validationsDisagree     HUMAN (non-AI) votes that count toward a verdict, with a "Disagree" result.
 *                                (Agreement is a human-consensus signal; AI verdicts are in `aiValidations`.)
 * @param aiValidations           Subset of totalValidations cast by the AI role (distinct from AI-authored labels).
 * @param byLabelType             Per-label-type counts (labels, validated, agree, disagree) — the data-pattern lens.
 * @param activeContributors      Distinct non-excluded, non-AI users who placed a label or a validation.
 * @param lowQualityContributors  Distinct EXCLUDED (low-quality) users who placed a label — the quality lens.
 * @param labels7d                Labels created in the last 7 days.
 * @param labels30d               Labels created in the last 30 days.
 * @param validations7d           Validations in the last 7 days.
 * @param validations30d          Validations in the last 30 days.
 * @param audits7d                Streets completed by non-excluded users in the last 7 days.
 * @param audits30d               Streets completed by non-excluded users in the last 30 days.
 * @param lastActivity            Most recent label/validation/audit timestamp; None if the city has no activity.
 * @param weeklyTrend             Trailing weekly label/validation volume (oldest first) for the activity sparkline.
 * @param labelsPerUserMedian     Median labels per labeler (robust to the power-law skew; mean would mislead).
 * @param labelsPerUserP90        90th-percentile labels per labeler (the engaged tail).
 * @param numLabelers             Distinct non-AI, non-excluded users who placed a label.
 * @param validationsPerUserMedian Median validations per validator.
 * @param validationsPerUserP90   90th-percentile validations per validator.
 * @param numValidators           Distinct non-AI, non-excluded users who validated.
 * @param validationSecondsMedian Median seconds per validation (clamped to <= 5 min); 0 if unknown. ×10 = "time to
 *                                validate 10".
 */
case class CityScorecard(
    cityId: String,
    totalStreets: Int,
    auditedStreets: Int,
    coverage: Double,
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
    labelsValidated: Int,
    totalValidations: Int,
    validationsAgree: Int,
    validationsDisagree: Int,
    aiValidations: Int,
    byLabelType: Map[String, LabelTypeStats],
    activeContributors: Int,
    lowQualityContributors: Int,
    labels7d: Int,
    labels30d: Int,
    validations7d: Int,
    validations30d: Int,
    audits7d: Int,
    audits30d: Int,
    lastActivity: Option[OffsetDateTime],
    weeklyTrend: Seq[WeeklyPoint],
    labelsPerUserMedian: Double,
    labelsPerUserP90: Double,
    numLabelers: Int,
    validationsPerUserMedian: Double,
    validationsPerUserP90: Double,
    numValidators: Int,
    validationSecondsMedian: Double
)

/**
 * A [[CityScorecard]] paired with the anomaly flags computed for it across the full cross-city set (#4329).
 *
 * @param scorecard The per-city metrics.
 * @param anomalies Zero or more flag keys: "high_disagreement", "reaudit_backlog". The page turns these into a "needs
 *                  attention" panel; stalled and low-coverage cities come from [[ConfigService.lifecycle]] instead.
 */
case class CityScorecardWithFlags(scorecard: CityScorecard, anomalies: Seq[String])

/**
 * People who contributed across the cities the Across Cities page shows, staging and AI accounts excluded (#5828).
 *
 * @param distinct  Each person counted once, wherever they contributed.
 * @param multiCity Those who contributed in two or more cities.
 */
case class CrossCityContributorCounts(distinct: Int, multiCity: Int)

/**
 * One person's counted work in one city over the trailing 30 days, as a candidate for the "New contributors" tables
 * (#6194). Anonymous and AI accounts never reach this row.
 *
 * @param userId       The global `user_id`, the only key that joins a person across cities.
 * @param username     Their username.
 * @param role         Their role now, e.g. "Registered" or "Owner"; "Registered" when they have no `user_role` row.
 * @param signedUpAt   When the account registered; None until #6196 records it.
 * @param firstVisitAt `sidewalk_user.created_at`: when the account first visited, which is not when it registered.
 * @param firstAt      Their first counted label or vote in this city within the window.
 * @param labels       Counted labels in this city within the window.
 * @param validations  Counted votes in this city within the window.
 */
case class NewContributorCityRow(
    userId: String,
    username: String,
    role: String,
    signedUpAt: Option[OffsetDateTime],
    firstVisitAt: OffsetDateTime,
    firstAt: OffsetDateTime,
    labels: Int,
    validations: Int
)

/**
 * Whether a candidate did any work in one city before each window opened (#6194). Read broadly, deleted labels and
 * voided votes included, so a veteran is never listed as new.
 *
 * @param userId    The candidate's `user_id`.
 * @param before30d Any work before the 30-day window opened.
 * @param before7d  Any work before the 7-day window opened.
 */
case class PriorWork(userId: String, before30d: Boolean, before7d: Boolean)

/**
 * A new contributor's work in one city, for the per-city admin links in the "New contributors" tables (#6194).
 *
 * @param cityId      The city id.
 * @param labels      Counted labels there within the window.
 * @param validations Counted votes there within the window.
 * @param firstAt     Their first counted contribution there.
 */
case class NewContributorCity(cityId: String, labels: Int, validations: Int, firstAt: OffsetDateTime)

/**
 * A person whose first contribution anywhere falls inside a window (#6194).
 *
 * @param userId       The global `user_id`.
 * @param username     Their username.
 * @param role         Their role now.
 * @param signedUpAt   When the account registered, when known; None until #6196 records it.
 * @param firstVisitAt When the account first visited, shown in place of `signedUpAt` when that is unknown.
 * @param firstAt      Their first counted contribution, the earliest across cities.
 * @param labels       Counted labels, summed across cities.
 * @param validations  Counted votes, summed across cities.
 * @param cities       Where they contributed, busiest first.
 */
case class NewContributor(
    userId: String,
    username: String,
    role: String,
    signedUpAt: Option[OffsetDateTime],
    firstVisitAt: OffsetDateTime,
    firstAt: OffsetDateTime,
    labels: Int,
    validations: Int,
    cities: Seq[NewContributorCity]
)

/**
 * One window's new contributors (#6194).
 *
 * @param contributors Busiest first, capped at [[ConfigService.NewContributorLimit]].
 * @param total        How many there were before the cap.
 */
case class NewContributorWindow(contributors: Seq[NewContributor], total: Int)

/**
 * The "New contributors" tables on the Across Cities page (#6194): people whose first work in any city falls in the
 * past 7 or past 30 days.
 *
 * @param asOf       When the windows were measured from.
 * @param past7Days  First contribution within the last 168 hours.
 * @param past30Days First contribution within the last 720 hours.
 */
case class CrossCityNewContributors(
    asOf: OffsetDateTime,
    past7Days: NewContributorWindow,
    past30Days: NewContributorWindow
)

/**
 * One city's lived-experience story counts, for the Across Cities Stories section (#5543).
 *
 * Counts every story, whoever wrote it: this feeds moderation, which has to see what excluded users post too. Story
 * text is deliberately absent; it is moderated only on the city's own server, so the page links there instead.
 *
 * @param total      Every story row, visible or hidden.
 * @param hidden     Stories an admin has quarantined (`visible = FALSE`).
 * @param withPhoto  Stories with at least one attached photo.
 * @param last7d     Stories submitted in the trailing 7 days.
 * @param visible7d  Those still visible: the ones a moderator has not already hidden, and so still worth a look.
 * @param last30d    Stories submitted in the trailing 30 days.
 * @param newest     When the most recent story was submitted; None when the city has none.
 */
case class CityStoryStats(
    total: Int,
    hidden: Int,
    withPhoto: Int,
    last7d: Int,
    visible7d: Int,
    last30d: Int,
    newest: Option[OffsetDateTime]
)

/**
 * One demographic slice of a city's engagement funnel: the eight monotonic step counts for that slice (#288).
 *
 * @param steps Distinct users reaching each step, index 0 = step 1 (see [[ConfigService.FunnelDefs]]), non-increasing.
 */
case class FunnelSegment(steps: Seq[Int])

/**
 * One city's engagement funnel for a single time window, split by the dimensions the Across Cities page toggles (#288).
 *
 * The `all` segment is the whole (human, non-AI) population; the role and device segments partition it two different
 * ways. Device is only reliably known once a user enters the (desktop-only) audit tool, so `deviceUnknown` collects
 * everyone whose device could not be determined — see the page's caveat.
 *
 * @param cityId        The city id (e.g. "seattle-wa").
 * @param all           The funnel for every counted user.
 * @param registered    Users with a non-anonymous role.
 * @param anonymous     Users with the Anonymous role (a per-cookie identity, not necessarily a unique person).
 * @param desktop       Users classified as desktop.
 * @param mobile        Users classified as mobile.
 * @param deviceUnknown Users whose device could not be determined.
 */
case class CityFunnel(
    cityId: String,
    all: FunnelSegment,
    registered: FunnelSegment,
    anonymous: FunnelSegment,
    desktop: FunnelSegment,
    mobile: FunnelSegment,
    deviceUnknown: FunnelSegment
)

/**
 * The current deployment's own engagement funnels for a single time window, for the per-city Contributors page (#4379).
 *
 * This is the single-city counterpart of the cross-city read: one [[CityFunnel]] per funnel type for *this* schema
 * only (no cross-schema fan-out), plus when the rows were last precomputed so the page can show a "data as of" label.
 *
 * @param computedAt When this city's `funnel_stat` was last recomputed; `None` if the table has no rows yet.
 * @param byType     One [[CityFunnel]] per funnel type ("mapping", "contribution"); empty if there is no funnel data.
 */
case class CurrentCityFunnels(computedAt: Option[OffsetDateTime], byType: Map[String, CityFunnel])

/**
 * Lifecycle thresholds, the data-quality anomaly thresholds, and the (pure) classification helpers for the cross-city
 * overview (#4329).
 *
 * Centralized here so the thresholds are defined once and both the service and the controller (which echoes them back in
 * its summary block) read the same values.
 */
object ConfigService {

  /** Longest official-contact name the admin page accepts; it renders mid-sentence on the landing page (#5462). */
  val OfficialContactMaxNameLength: Int = 100

  /** Longest official-contact URL the admin page accepts. */
  val OfficialContactMaxUrlLength: Int = 500

  /**
   * Checks and trims what an admin entered for the landing page's official-contact notice (#5462). A blank URL turns
   * the notice off, whatever the name says. Otherwise the URL has to be an absolute https link with no user info,
   * because it lands in an href on the public landing page (`https://city.gov@elsewhere.example` would read as the
   * city's site), and the name has to be non-blank. The scheme is lowercased so the stored value meets the DB's
   * case-sensitive `LIKE 'https://%'` CHECK.
   *
   * @param name The agency's name as the sentence should read it, e.g. "the City of Burnaby".
   * @param url  The agency's contact page.
   * @return     Right(None) to clear the notice, Right(Some(contact)) to set it, or Left with an English message for
   *             the admin page (admin UI is English-only).
   */
  def validateOfficialContact(name: String, url: String): Either[String, Option[OfficialContact]] = {
    val cleanName  = name.trim
    val cleanUrl   = url.trim
    val urlIsHttps = Try {
      val uri = java.net.URI(cleanUrl)
      Option(uri.getScheme).exists(_.equalsIgnoreCase("https")) && uri.getHost != null && uri.getRawUserInfo == null
    }.getOrElse(false)
    if (cleanUrl.isEmpty) Right(None)
    else if (cleanName.isEmpty) Left("Enter the name to show, e.g. \"the City of Burnaby\".")
    else if (cleanName.length > OfficialContactMaxNameLength)
      Left(s"The name can be at most $OfficialContactMaxNameLength characters.")
    else if (cleanUrl.length > OfficialContactMaxUrlLength)
      Left(s"The URL can be at most $OfficialContactMaxUrlLength characters.")
    else if (!urlIsHttps)
      // java.net.URI finds no host in a non-ASCII domain, so name the fix where an admin who hit it will look.
      Left(
        "The URL must be a full https:// link with no user name, e.g. https://www.burnaby.ca/our-city/contact-us." +
          (if (Try(java.net.URI(cleanUrl).getRawAuthority).toOption.flatMap(Option(_)).exists(_.exists(_ > 127)))
             " For a domain with accented or non-Latin letters, paste its punycode (xn--) form."
           else "")
      )
    else Right(Some(OfficialContact(cleanName, "https" + cleanUrl.drop("https".length))))
  }

  /** Cache key of the cross-city totals. It names the value's shape, which the cache itself can't check. */
  val AggregateStatsCacheKey: String = "getAggregateStats:v3-totals"

  /**
   * Cached cross-city totals older than this are refreshed in the background when served (#4600).
   *
   * An hour, because all-time totals barely move in one and every city's app repeats the same refresh (#5238).
   */
  val AggregateStatsFreshFor: FiniteDuration = Duration(1, "hour")

  /** Each app adds a random extra of up to this to [[AggregateStatsFreshFor]], so they don't all refresh together. */
  val AggregateStatsFreshForJitter: FiniteDuration = Duration(30, "minutes")

  /** How long cached totals may be served. Long, so the last complete totals outlast failed refreshes (#5977). */
  val AggregateStatsMaxAge: FiniteDuration = Duration(7, "days")

  /** How long a Leaderboard load waits for the totals when none are cached, before rendering without them (#5977). */
  val AggregateStatsColdWait: FiniteDuration = Duration(5, "seconds")

  /** How long this city's headline totals are cached. Short, since they are cheap and volunteers watch them move. */
  val CityHeadlineStatsFreshFor: FiniteDuration = Duration(30, "minutes")

  /**
   * How many cities a cross-city read queries at once.
   *
   * Low because Postgres is often at its connection limit (#5238): a burst of queries can't get connections, and holds
   * up Explore and Validate while it waits. These reads refresh behind a cached value, so being slower costs nothing.
   */
  val CrossCityParallelism: Int = 2

  /** After a cross-city total fails to refresh, how long before another try, to spare a struggling database (#5977). */
  val CrossCityFailureBackoff: FiniteDuration = Duration(5, "minutes")

  /** A city with activity within this many days is "active". */
  val ActiveWithinDays: Long = 30

  /**
   * Age beyond which a cross-city read is refreshed in the background when served (#4931).
   *
   * One `/admin/across-cities` request triggers seven of these reads (plus two more on their own longer clocks:
   * labeling speed and the trailing-year baseline), and each fans a query out to every city schema, new contributors in
   * two rounds: ten fan-outs, ~560 queries against one app's connection pool at ~56 deployments. What
   * `staleWhileRevalidate` buys over a plain expiring cache is that **no request ever waits on that fan-out once it is
   * cached**: past this age the cached copy is still served immediately and the refresh runs behind it, whereas an
   * expiring entry makes whichever request arrives first pay for the whole thing while holding pool connections that
   * Explore and Validate share. With nothing cached, a request waits at most [[CrossCityColdWait]] (#5432). (Coalescing
   * concurrent callers is not the difference — Caffeine's `get(key, mappingFunction)` under `getOrElseUpdate` is
   * already atomic per key. `refreshCachedValue` keeps that property for background refreshes.)
   */
  val CrossCityFreshFor: FiniteDuration = Duration(10, "minutes")

  /**
   * How long a cross-city read may be served at all; past this a request blocks on recomputing it.
   *
   * Far above [[CrossCityFreshFor]] because staleness is much cheaper here than a blocking fan-out: these numbers are
   * for an overview page, and a background refresh runs every time one is served past the fresh window anyway. So this
   * bound only decides how old the page may get while refreshes keep failing — not how fresh it normally is.
   */
  val CrossCityMaxAge: FiniteDuration = Duration(2, "hours")

  /**
   * How long a request that finds a cross-city read uncached waits for its fan-out before the page is told to retry.
   *
   * Kept under Apache's 60 s `ProxyTimeout`, past which the page gets a `502` it can't act on (#5432). After a deploy
   * every one of these per-JVM reads is cold at once, but the page starts them in parallel, so this bounds the whole
   * response. Lower the proxy's timeout and this has to follow, as `AccessScoreService.FullCityColdWait` does.
   */
  val CrossCityColdWait: FiniteDuration = Duration(45, "seconds")

  /**
   * How long the cross-city labeling-speed read may be served, and when it refreshes.
   *
   * Its own pair because it scans the interaction tables — by far the heaviest of the fan-outs, and the least volatile:
   * labeling speed barely moves day to day.
   */
  val LabelingSpeedFreshFor: FiniteDuration = Duration(24, "hours")

  /** How long a labeling-speed read may be served at all; see [[LabelingSpeedFreshFor]]. */
  val LabelingSpeedMaxAge: FiniteDuration = Duration(7, "days")

  /**
   * How many days the per-day charts' reference averages cover (#5653).
   *
   * A trailing year rather than all time, so early sparse years and the pre-AI-labeling era don't skew what "a normal
   * day" means now, while still spanning every season.
   */
  val DailyBaselineDays: Int = 365

  /**
   * Age beyond which the trailing-year baseline is refreshed in the background when served (#5653).
   *
   * Its own pair, far longer than [[CrossCityFreshFor]], because it scans a year of activity per city yet one more day
   * moves a 365-day mean by well under 1%; refreshing it every ten minutes would buy nothing visible.
   */
  val DailyBaselineFreshFor: FiniteDuration = Duration(12, "hours")

  /** How long the trailing-year baseline may be served at all; see [[DailyBaselineFreshFor]]. */
  val DailyBaselineMaxAge: FiniteDuration = Duration(3, "days")

  /**
   * How long a page load waits for the trailing-year baseline when nothing is cached. The year-long fan-out is the
   * page's heaviest read, and the line is a nicety on top of the bars, so a cold (or repeatedly failing) baseline
   * costs the page its average line for one load rather than holding the whole response.
   */
  val DailyBaselineColdWait: FiniteDuration = Duration(5, "seconds")

  /**
   * How many contributors each city ships for its "Most active cities" hover cards (#4931).
   *
   * Sized to what the cards can draw, not to the population. The untruncated count travels separately as
   * `CityActivityWindow.contributorTotal`, so this list only has to cover what is rendered: ~5 rows per card, plus
   * headroom because the cards rank by labels in one column and validations in another and so draw different people
   * from the same list. This ships per city for every deployment, so each unit of it is paid ~56 times.
   */
  val WindowContributorLimit: Int = 10

  /** How many cities a day's hover card lists. The card draws every one it is sent, so this is the only cap. */
  val DayTopCityLimit: Int = 3

  /** How many contributors a day's hover card lists, with the untruncated count sent alongside as a total. */
  val DayContributorLimit: Int = 8

  /** How many people each "New contributors" table lists (#6194); the uncapped count travels beside it. */
  val NewContributorLimit: Int = 10

  /**
   * How long a page load waits for the "New contributors" tables when nothing is cached (#6194). Short, because the
   * tables are optional: a cold read costs the page those two tables for one load, never the whole response.
   */
  val NewContributorsColdWait: FiniteDuration = Duration(5, "seconds")

  /**
   * Merges a person's rows from several cities into one row per person, summing their volumes.
   *
   * The precondition [[ActivityWindowSummary.fromContributors]] needs in order to count distinct people: without this,
   * summarizing across cities counts someone who mapped in three cities three times. Sorted busiest-first with the user
   * id breaking ties, so a caller that truncates keeps a reproducible list across cache refreshes rather than one that
   * depends on `HashMap` iteration order.
   *
   * @param rows Per-city, per-person rows from any number of cities.
   * @return     One row per person, volumes summed, busiest first.
   */
  def mergeByContributor(rows: Seq[ContributorWindowActivity]): Seq[ContributorWindowActivity] = rows
    .groupBy(_.userId)
    .values
    .map(userRows =>
      userRows.head.copy(
        labels7d = userRows.map(_.labels7d).sum,
        labelsPrior7d = userRows.map(_.labelsPrior7d).sum,
        validations7d = userRows.map(_.validations7d).sum,
        validationsPrior7d = userRows.map(_.validationsPrior7d).sum
      )
    )
    .toSeq
    .sortBy(c => (-(c.labels7d + c.validations7d), c.userId))

  /**
   * Rolls one day's per-city, per-person rows up into the day's bars and the breakdown behind them (#4931).
   *
   * Every figure the day's hover card shows is derived here, from the same rows the bars are summed from, so the card
   * can't contradict the bar it explains. That includes the headcounts: they are derived from the *merged* rows, the
   * same ones the card names, so the day's contributor count and the list under it can never disagree about how many
   * people there were.
   *
   * @param day  The Pacific calendar day being summarized.
   * @param rows That day's (cityId, contributor-activity) rows; empty for a day nobody was active.
   * @return     The day's totals, its busiest cities, and its busiest contributors.
   */
  def summarizeDay(day: LocalDate, rows: Seq[(String, DailyContributorActivity)]): DailyActivity = {
    def activityOf(cityRows: Seq[(String, DailyContributorActivity)]): Seq[DailyContributorActivity] =
      cityRows.map { case (_, activity) => activity }
    val byKind     = rows.groupBy { case (_, activity) => activity.kind }.withDefaultValue(Seq.empty)
    val aiRows     = activityOf(byKind(ContributorKind.Ai))
    val peopleRows = byKind(ContributorKind.Registered) ++ byKind(ContributorKind.Anonymous)
    val people     = activityOf(peopleRows)
    // Ranked and truncated below, so ties break on a stable key rather than on HashMap iteration order.
    val merged = rows
      .groupBy { case (_, activity) => activity.userId }
      .toSeq
      .map { case (userId, userRows) =>
        val userActivity = activityOf(userRows)
        val first        = userActivity.head
        // A person can have several rows in one city, so the split sums by city before ranking; ties break on city
        // id for the same reproducibility reason as the list itself.
        val cities = userRows
          .groupBy { case (cityId, _) => cityId }
          .toSeq
          .map { case (cityId, cityRows) =>
            val cityActivity = activityOf(cityRows)
            ContributorCityDay(cityId, cityActivity.map(_.labels).sum, cityActivity.map(_.validations).sum)
          }
          .sortBy(c => (-(c.labels + c.validations), c.cityId))
        (
          userId,
          DailyContributor(
            first.username,
            first.kind,
            userActivity.map(_.labels).sum,
            userActivity.map(_.validations).sum,
            cities
          )
        )
      }
      .sortBy { case (userId, c) => (-(c.labels + c.validations), userId) }
      .map { case (_, contributor) => contributor }
    def activeOfKind(kind: ContributorKind): Int = merged.count(c => c.kind == kind && c.labels + c.validations > 0)
    // Anonymous contributors are counted (as sessions, on the point) but not listed: their usernames are generated
    // cookie ids, so naming them fills the card with hex and implies a person behind each one.
    val named = merged.filter(_.kind != ContributorKind.Anonymous)
    val point = DailyPoint(
      day = day,
      labels = people.map(_.labels).sum,
      validations = people.map(_.validations).sum,
      contributors = activeOfKind(ContributorKind.Registered),
      anonSessions = activeOfKind(ContributorKind.Anonymous),
      aiLabels = aiRows.map(_.labels).sum,
      aiValidations = aiRows.map(_.validations).sum,
      aiAgents = activeOfKind(ContributorKind.Ai)
    )
    // Cities are ranked and listed by what people did there; AI output belongs to the pipeline, not to a community.
    val topCities = peopleRows
      .groupBy { case (cityId, _) => cityId }
      .toSeq
      .map { case (cityId, cityRows) =>
        val cityActivity = activityOf(cityRows)
        CityDayTotals(
          cityId,
          cityActivity.map(_.labels).sum,
          cityActivity.map(_.validations).sum,
          cityActivity.map(_.userId).distinct.size
        )
      }
      .sortBy(city => (-(city.labels + city.validations), city.cityId))
      .take(DayTopCityLimit)
    DailyActivity(point, topCities, named.take(DayContributorLimit), named.size)
  }

  /**
   * Averages a trailing window of per-city daily rows into the per-day reference values the charts draw (#5653).
   *
   * Mirrors [[summarizeDay]]'s definitions so the line and the bars agree: volumes sum registered and anonymous rows
   * (AI excluded), and contributors are distinct (day, registered user) pairs, so a person active in three cities on
   * one day counts once for that day. Every total is divided by `days` rather than by the number of days with data,
   * because a day nobody mapped is a real zero, not a missing sample.
   *
   * @param today The current Pacific day, which is excluded because its bar is still partial.
   * @param days  Window length; the window is `[today - days, today - 1]`.
   * @param rows  (cityId, row) pairs from every city; rows outside the window are ignored, since the DAO's coarse
   *              lower bound reaches past the window's first day and it has no upper bound, so today arrives too.
   * @return      The window and its per-day means.
   */
  def summarizeBaseline(today: LocalDate, days: Int, rows: Seq[(String, DailyBaselineRow)]): DailyBaseline = {
    val windowStart = today.minusDays(days.toLong)
    val windowEnd   = today.minusDays(1)
    val inWindow    = rows.collect {
      case (_, row) if !row.day.isBefore(windowStart) && !row.day.isAfter(windowEnd) => row
    }
    val people          = inWindow.filter(_.kind != ContributorKind.Ai)
    val contributorDays = inWindow
      .filter(row => row.kind == ContributorKind.Registered && row.labels + row.validations > 0)
      .map(row => (row.day, row.userId))
      .distinct
      .size
    def perDay(total: Long): Double = if (days > 0) total.toDouble / days else 0.0
    DailyBaseline(
      days = days,
      windowStart = windowStart,
      windowEnd = windowEnd,
      labelsPerDay = perDay(people.map(_.labels.toLong).sum),
      validationsPerDay = perDay(people.map(_.validations.toLong).sum),
      contributorsPerDay = perDay(contributorDays.toLong)
    )
  }

  /**
   * The (table, column) pairs the global leaderboard's cross-schema query reads (#3719).
   *
   * A schema must have all of them to join the union, and the readiness probe derives its `information_schema` filter
   * from this same list — so adding a column to the query and forgetting the probe is not expressible.
   */
  val LeaderboardRequiredColumns: Set[(String, String)] = Set(
    "label"     -> "user_id",
    "label"     -> "deleted",
    "label"     -> "tutorial",
    "label"     -> "correct",
    "user_stat" -> "user_id",
    "user_stat" -> "excluded",
    "user_stat" -> "on_leaderboard",
    "user_stat" -> "meters_audited",
    "mission"   -> "user_id"
  )

  /**
   * The (table, column) pairs the cross-city volunteer-hours query reads (#4526).
   *
   * A schema missing any of them can't be totalled, and quietly counting it as zero hours would understate a
   * volunteer's service time — so it is excluded and logged instead.
   */
  val CrossCityHoursRequiredColumns: Set[(String, String)] = Set(
    "label_validation"             -> "user_id",
    "label_validation"             -> "end_timestamp",
    "audit_task"                   -> "user_id",
    "audit_task"                   -> "audit_task_id",
    "audit_task_interaction_small" -> "audit_task_id",
    "audit_task_interaction_small" -> "timestamp",
    "webpage_activity"             -> "user_id",
    "webpage_activity"             -> "activity",
    "webpage_activity"             -> "timestamp"
  )

  /**
   * The (table, column) pairs the AccessScore Spotlight's cross-city fan-out reads (#5215).
   *
   * Both tables arrive with evolution 394, and every deployment applies its own evolutions when it restarts, so
   * mid-rollout an updated instance can query a schema that has not created them yet. Gating the fan-out on this
   * set makes such a city contribute nothing for a night instead of failing its whole query.
   */
  val SpotlightRequiredColumns: Set[(String, String)] = Set(
    "region_access_score" -> "score",
    "region_access_score" -> "completion_rate",
    "region_access_score" -> "computed_at",
    "street_access_score" -> "score",
    "street_access_score" -> "tie_break",
    "street_access_score" -> "computed_at"
  )

  /**
   * The (table, column) pairs a user's cross-city stats query reads (#4496).
   *
   * Deliberately smaller than [[LeaderboardRequiredColumns]]: a mapper's own totals need no visibility flags, so a
   * schema that is behind on the evolutions adding `on_leaderboard`/`public_profile` still reports its numbers.
   */
  val CrossCityUserRequiredColumns: Set[(String, String)] = Set(
    "label"            -> "user_id",
    "label"            -> "deleted",
    "label"            -> "tutorial",
    "label"            -> "street_edge_id",
    "label"            -> "audit_task_id",
    "label"            -> "time_created",
    "audit_task"       -> "audit_task_id",
    "audit_task"       -> "street_edge_id",
    "config"           -> "tutorial_street_edge_id",
    "label_validation" -> "user_id",
    "mission"          -> "user_id",
    "mission"          -> "completed",
    "mission"          -> "skipped",
    "user_stat"        -> "user_id",
    "user_stat"        -> "meters_audited"
  )

  /**
   * Coverage at or above this means a quiet city is treated as having reached its milestone ("wrapped up") rather than
   * having failed — the Oradell case (#4329). Success is judged by street coverage.
   */
  val WrappedUpCoverage: Double = 0.80

  /**
   * A quiet, under-covered city with fewer than this many distinct contributors "never took off" (low traction) — the
   * LA case — versus "stalled" (it had a real community and lost momentum before finishing).
   */
  val LowTractionContributors: Int = 15

  /** A city with fewer than this many validations is never flagged "high_disagreement" (too small a sample). */
  val MinValidationsForDisagreement: Int = 100

  /** A disagreement rate above the cross-city median times this multiple flags "high_disagreement". */
  val DisagreementMedianMultiple: Double = 1.5

  /** A city whose re-audit backlog is at least this share of its mapped km is flagged "reaudit_backlog". */
  val ReauditBacklogShare: Double = 0.40

  /** A city with less mapped km than this is never flagged "reaudit_backlog" (a few stale streets aren't a trend). */
  val MinMappedKmForReauditFlag: Double = 10.0

  /**
   * The length of a city's mapped streets whose every audit predates newer imagery, in km. Clamped at 0 because the
   * two sums are computed separately and floating-point error could leave a city with no backlog slightly negative.
   */
  def reauditKm(sc: CityScorecard): Double = math.max(0.0, sc.mappedKm - sc.auditedKm)

  /**
   * Whether a city's re-audit backlog is big enough to flag "reaudit_backlog": at least [[ReauditBacklogShare]] of
   * its mapped km, and only once it has [[MinMappedKmForReauditFlag]] mapped.
   */
  def hasReauditBacklog(sc: CityScorecard): Boolean =
    sc.mappedKm >= MinMappedKmForReauditFlag && reauditKm(sc) >= sc.mappedKm * ReauditBacklogShare

  /**
   * Counts contributors across cities from each city's contributor ids. Each city's ids are deduped here rather than
   * trusted to arrive distinct, since a repeat within one city would read as a second city.
   *
   * @param perCity One city's contributor `user_id`s per element.
   * @return        Each person counted once, and those in two or more cities.
   */
  def contributorCounts(perCity: Seq[Seq[String]]): CrossCityContributorCounts = {
    val cityCount = perCity.flatMap(_.distinct).groupMapReduce(identity)(_ => 1)(_ + _)
    CrossCityContributorCounts(cityCount.size, cityCount.count { case (_, n) => n >= 2 })
  }

  /**
   * Builds the two "New contributors" windows from every city's candidate rows (#6194).
   *
   * A person is new to a window when no city reports work by them from before it opened and their first counted
   * contribution falls inside it. The second test is implied by the first wherever every city answered, but it keeps
   * the windows right on their own when a city's prior-work read was skipped. Their rows from every city merge into
   * one, counts summed and the first contribution and first visit the earliest, so someone who started in two cities
   * this week is listed once. Sorted busiest first with the user id breaking ties, so the capped list doesn't depend
   * on map iteration order and stays put across cache refreshes.
   *
   * @param rows  (cityId, row) for every candidate in every city, over the trailing 30 days.
   * @param prior Every city's prior-work rows for those candidates; a user flagged in any city has prior work.
   * @param now   When the windows were measured from; each window opens 7 or 30 days before it.
   * @param limit How many people each window lists.
   * @return      Both windows, each capped at `limit` with its uncapped size beside it.
   * @example
   * {{{
   * // Ann labeled in two cities this week and never before: one row, both cities, in both windows.
   * newContributors(Seq("a" -> annRow1, "b" -> annRow2), Seq.empty, now, 10)
   * }}}
   */
  def newContributors(
      rows: Seq[(String, NewContributorCityRow)],
      prior: Seq[PriorWork],
      now: OffsetDateTime,
      limit: Int
  ): CrossCityNewContributors = {
    val priorBefore30d = prior.filter(_.before30d).map(_.userId).toSet
    // Work before 30 days ago is also before 7 days ago; the query never says otherwise, but don't depend on it.
    val priorBefore7d               = prior.filter(p => p.before7d || p.before30d).map(_.userId).toSet
    val people: Seq[NewContributor] = rows
      .groupBy { case (_, row) => row.userId }
      .toSeq
      .map { case (userId, userRows) =>
        val cityRows = userRows.map { case (_, row) => row }
        val cities   = userRows
          .map { case (cityId, row) => NewContributorCity(cityId, row.labels, row.validations, row.firstAt) }
          .sortBy(c => (-(c.labels + c.validations), c.cityId))
        NewContributor(
          userId = userId,
          username = cityRows.head.username,
          role = cityRows.head.role,
          signedUpAt = cityRows.flatMap(_.signedUpAt).minByOption(_.toInstant),
          firstVisitAt = cityRows.map(_.firstVisitAt).minBy(_.toInstant),
          firstAt = cityRows.map(_.firstAt).minBy(_.toInstant),
          labels = cityRows.map(_.labels).sum,
          validations = cityRows.map(_.validations).sum,
          cities = cities
        )
      }
      .sortBy(p => (-(p.labels + p.validations), p.userId))

    def window(priorWork: Set[String], opensAt: OffsetDateTime): NewContributorWindow = {
      val members = people.filter(p => !priorWork.contains(p.userId) && !p.firstAt.isBefore(opensAt))
      NewContributorWindow(members.take(limit), members.size)
    }
    CrossCityNewContributors(
      now,
      window(priorBefore7d, now.minusDays(7)),
      window(priorBefore30d, now.minusDays(30))
    )
  }

  /**
   * Classifies a city's lifecycle/health into one of four states (#4329), so a quiet-but-finished deployment reads
   * very differently from one that never took off:
   *   - "active"       — activity within [[ActiveWithinDays]].
   *   - "wrapped_up"   — quiet, but coverage >= [[WrappedUpCoverage]] (reached its milestone; celebrate, don't alarm).
   *   - "low_traction" — quiet, under-covered, and fewer than [[LowTractionContributors]] contributors (never took off).
   *   - "stalled"      — quiet, under-covered, but had a real community (had momentum, lost it before finishing).
   *
   * @param sc  The city scorecard.
   * @param now Reference time for the recency comparison.
   * @return    The lifecycle state key.
   */
  def lifecycle(sc: CityScorecard, now: OffsetDateTime): String = {
    val active = sc.lastActivity.exists(ts => ChronoUnit.DAYS.between(ts, now) <= ActiveWithinDays)
    if (active) "active"
    else if (sc.coverage >= WrappedUpCoverage) "wrapped_up"
    else if (sc.activeContributors < LowTractionContributors) "low_traction"
    else "stalled"
  }

  /** True if a city's lifecycle is one that warrants attention (stalled or never-took-off). */
  def lifecycleNeedsAttention(state: String): Boolean = state == "stalled" || state == "low_traction"

  /** Share of a city's HUMAN agree/disagree validations that are disagreements; 0.0 when it has none (AI excluded). */
  def disagreementRate(sc: CityScorecard): Double = {
    val denom = sc.validationsAgree + sc.validationsDisagree
    if (denom > 0) sc.validationsDisagree.toDouble / denom else 0.0
  }

  /**
   * Median disagreement rate across cities with enough validations to be meaningful — the baseline the
   * "high_disagreement" flag compares against.
   *
   * @param scorecards All gathered per-city scorecards.
   * @return           The median rate among cities clearing [[MinValidationsForDisagreement]]; 0.0 if none do.
   */
  def medianDisagreementRate(scorecards: Seq[CityScorecard]): Double = {
    val rates = scorecards.filter(_.totalValidations >= MinValidationsForDisagreement).map(disagreementRate).sorted
    if (rates.isEmpty) 0.0
    else if (rates.length % 2 == 1) rates(rates.length / 2)
    else (rates(rates.length / 2 - 1) + rates(rates.length / 2)) / 2.0
  }

  /**
   * The step keys for each engagement funnel (#288), in order. This is the source of truth for step identity and
   * count; the API echoes the relevant list to the client so the frontend never hardcodes its own copy.
   *   - "mapping":      the Explore onboarding flow (6 steps).
   *   - "contribution": any labeling-or-validation contribution (3 steps).
   * The iteration order here is the order the funnels are presented on the page.
   */
  val FunnelDefs: Seq[(String, Seq[String])] = Seq(
    "mapping" -> Seq("visited", "tutorial_started", "tutorial_finished", "took_step", "labeled", "mission_completed"),
    "contribution" -> Seq("visited", "contributed", "contribution_completed")
  )

  /** The funnel time windows offered by the API and precomputed in `funnel_stat`; the source of truth for the set. */
  val FunnelWindowKeys: Seq[String] = Seq("30d", "90d", "all")

  /** Step keys for one funnel type. */
  def funnelStepKeys(funnelType: String): Seq[String] = FunnelDefs.toMap.getOrElse(funnelType, Seq.empty)

  /** The longest funnel's step count (the mapping funnel), derived from [[FunnelDefs]] rather than hardcoded. */
  val MaxFunnelSteps: Int = FunnelDefs.map { case (_, steps) => steps.length }.max

  /** An all-zero funnel of the maximum length — the empty/identity input for the conversion helpers. */
  val ZeroFunnelSteps: Seq[Int] = Seq.fill(MaxFunnelSteps)(0)

  /**
   * Step-over-step conversion for a funnel: `stepConversion(i)` = `steps(i) / steps(i-1)` (#288).
   *
   * The first element is 1.0 (the entry step converts from itself). A ratio is 0.0 when the previous step had no users
   * (avoids divide-by-zero).
   *
   * @param steps The eight monotonic step counts.
   * @return      One conversion ratio per step, same length as `steps`.
   */
  def stepConversion(steps: Seq[Int]): Seq[Double] = steps.zipWithIndex.map {
    case (_, 0)     => 1.0
    case (count, i) =>
      val prev = steps(i - 1)
      if (prev > 0) count.toDouble / prev else 0.0
  }

  /**
   * Overall funnel conversion: last step / first step (#288).
   *
   * @param steps The eight monotonic step counts.
   * @return      Fraction of entrants who reached the final step; 0.0 when there were no entrants.
   */
  def overallConversion(steps: Seq[Int]): Double =
    if (steps.nonEmpty && steps.head > 0) steps.last.toDouble / steps.head else 0.0

  /**
   * Builds a [[CityFunnel]] for one funnel type from a city's precomputed `funnel_stat` rows (#288), zero-filling any
   * segment that has no row (e.g. a city with no mobile or no anonymous users) and trimming the stored six-slot steps
   * to the funnel's actual step count.
   *
   * Pure (depends only on [[funnelStepKeys]]) so both the cross-city read ([[ConfigService.getCityFunnels]]) and the
   * single-city read ([[ConfigService.getCurrentCityFunnels]]) share one assembly, and it can be unit-tested without a
   * DB.
   *
   * @param cityId     The city id to stamp on the result.
   * @param funnelType "mapping" or "contribution"; determines the step count the steps are trimmed to.
   * @param rowsOfType The `funnel_stat` rows for that city and funnel type (any subset of the six segments).
   * @return           One [[CityFunnel]] with every segment present (zero-filled when absent).
   */
  def assembleCityFunnel(cityId: String, funnelType: String, rowsOfType: Seq[FunnelStat]): CityFunnel = {
    val numSteps                              = funnelStepKeys(funnelType).length
    val stepsBySegment: Map[String, Seq[Int]] = rowsOfType.map(r => r.segment -> r.steps.take(numSteps)).toMap
    def seg(key: String): FunnelSegment       = FunnelSegment(stepsBySegment.getOrElse(key, Seq.fill(numSteps)(0)))
    CityFunnel(
      cityId = cityId, all = seg("all"), registered = seg("role:registered"), anonymous = seg("role:anon"),
      desktop = seg("device:desktop"), mobile = seg("device:mobile"), deviceUnknown = seg("device:unknown")
    )
  }
}

@ImplementedBy(classOf[ConfigServiceImpl])
trait ConfigService {

  /**
   * Computes a per-city summary scorecard for every configured city whose schema exists (#4329).
   *
   * Reuses the same cross-schema fan-out as [[getAggregateStats]] — read the configured city ids, keep the ones whose
   * schema actually exists, query them two at a time with per-city recovery, cache the merged result — but keeps cities
   * separate rather than summing them. Anomaly flags ("stalled", "low_coverage", "high_disagreement") are computed
   * across the whole set (the disagreement flag is relative to the cross-city median), so they are returned together.
   *
   * @return One [[CityScorecardWithFlags]] per available city ("staging" excluded), or None when nothing was cached
   *         and the fan-out outlasted [[ConfigService.CrossCityColdWait]].
   */
  def getCityScorecards(): Future[Option[Seq[CityScorecardWithFlags]]]

  /**
   * Returns the weekly label/validation/active-user volume summed across all available cities (#4329), for the
   * "over time" overview charts. Active users are summed per city, so a person active in multiple cities is counted in
   * each (documented on the page).
   *
   * @param weeks Trailing weeks to include, or None for full history (the page's "All time" toggle).
   * @return      Merged weekly series, ascending by week, or None when nothing was cached and the fan-out outlasted
   *              [[ConfigService.CrossCityColdWait]].
   */
  def getCrossCityWeeklyTrend(weeks: Option[Int]): Future[Option[Seq[WeeklyPoint]]]

  /**
   * Returns the daily label/validation/contributor volume across all available cities for the trailing window
   * (#4686), plus the busiest cities and named contributors behind each day (#4931), for the rolling 7- and 30-day
   * bar charts and their hover cards (#5653). Same activity definitions and exclusions as [[getCrossCityWeeklyTrend]];
   * each day is rolled up by [[ConfigService.summarizeDay]], which merges a person's cities so they count once per day.
   *
   * @param days Trailing calendar days (Pacific) to include; the last day is today, so its counts are partial.
   * @return     Exactly `days` days, zero-filled and ascending by day, or None when nothing was cached and the fan-out
   *             outlasted [[ConfigService.CrossCityColdWait]].
   */
  def getCrossCityDailyTrend(days: Int): Future[Option[Seq[DailyActivity]]]

  /**
   * Returns the trailing-year per-day averages the per-day bar charts draw as reference lines (#5653).
   *
   * Counted on the bars' own basis ([[ConfigService.summarizeBaseline]]) over the [[ConfigService.DailyBaselineDays]]
   * days ending yesterday. Cached on its own long stale-while-revalidate pair because it scans a year per city and
   * barely moves day to day, so page loads never wait on it once warm.
   *
   * Fails as a whole if any city's query fails, rather than counting that city as idle: a partial mean would be cached
   * for hours. A failed background refresh keeps serving the last good value; a failed cold compute is the caller's to
   * degrade.
   *
   * @param coldWait How long to wait for the compute when nothing is cached; it keeps running past this and fills
   *                 the cache for the next load.
   * @return         The window and its labels, validations and contributors per day, or None when nothing was
   *                 cached and the compute didn't finish within `coldWait`.
   */
  def getCrossCityDailyBaseline(
      coldWait: FiniteDuration = ConfigService.DailyBaselineColdWait
  ): Future[Option[DailyBaseline]]

  /**
   * Returns rolling week-over-week activity across all available cities (#4758): the trailing 7 days vs the 7 before,
   * for the "Today & this week" tiles and the "Most active cities" table, each city carrying the contributors its
   * counts are made of (#4931). Same activity definition and exclusions as [[getCrossCityDailyTrend]]; contributors
   * are distinct per city per window and summed across cities.
   *
   * @return Per-city windows plus their cross-city total, or None when nothing was cached and the fan-out outlasted
   *         [[ConfigService.CrossCityColdWait]].
   */
  def getCrossCityActivitySummary(): Future[Option[CrossCityActivityWindows]]

  /**
   * Returns each city's labeling speed as seconds of active auditing per 100 m covered (#4329).
   *
   * This is the project's one EXPENSIVE cross-city metric (a window-function scan of each schema's
   * `audit_task_interaction_small`), so it is computed on its own long (daily) cache rather than on every scorecard
   * load — the "nightly precompute" half of the hybrid delivery. Cities with no interaction data are omitted from the
   * map (the page shows them as unknown).
   *
   * @return cityId → seconds per 100 m (lower is faster), or None when nothing was cached and the fan-out outlasted
   *         [[ConfigService.CrossCityColdWait]].
   */
  def getCrossCityLabelingSpeed(): Future[Option[Map[String, Double]]]

  /**
   * Returns each city's story counts (#5543), so an Owner can see which deployments have stories to moderate.
   *
   * Cached like the scorecards, and fetched independently of them, so a city whose heavy scorecard query fails still
   * reports its stories. Every available city gets an entry: None when its count failed (e.g. a schema not yet at the
   * evolution that added `story`), which the page shows as unavailable rather than as zero.
   *
   * @return cityId → that city's story counts (None where the count failed), or None as a whole when nothing was
   *         cached and the fan-out outlasted [[ConfigService.CrossCityColdWait]].
   */
  def getCrossCityStoryStats(): Future[Option[Map[String, Option[CityStoryStats]]]]

  /**
   * Returns how many people contributed in any of the cities the Across Cities page shows, each counted once, and how
   * many of them contributed in two or more (#5828).
   *
   * Same population as each scorecard's `activeContributors` (staging and AI accounts excluded), deduped by the global
   * `user_id`, and cached on the page's own [[ConfigService.CrossCityFreshFor]] clock. A refresh where any city's read
   * fails keeps the last good count, since a union missing a city would silently undercount; None only when no good
   * count is cached.
   *
   * @return A Future of the contributor counts, or None if they couldn't be read for every city or nothing was cached
   *         and the fan-out outlasted [[ConfigService.CrossCityColdWait]].
   */
  def getCrossCityContributorCounts(): Future[Option[CrossCityContributorCounts]]

  /**
   * Returns the people whose first label or validation in any city falls in the past 7 or past 30 days (#6194), for
   * the "New contributors" tables on the Across Cities page.
   *
   * Counted work is the "Most active cities" basis (not deleted, not tutorial, not excluded in that city); anonymous
   * and AI accounts are left out, every other role is listed with it. Two fan-outs run one after the other: each
   * city's candidates over the trailing 30 days, then, for every candidate from any city, whether that city holds
   * older work by them of any kind (deleted labels and voided votes included). Keyed on `user_id` alone.
   *
   * All or nothing on prod, like [[getCrossCityContributorCounts]]: a city missing from the second round would let a
   * veteran through as new, so a refresh where any city fails keeps the last good list. Known limits:
   *   - Only configured, readable deployments are checked, so work in a retired city's schema is invisible.
   *   - Off prod a city that can't answer is skipped, and a skipped city can let a veteran through as new.
   *   - A changed vote deletes the old row and inserts a new one, and a retracted vote leaves no row, so a veteran
   *     with no labels whose earlier votes were all changed or retracted since would look new.
   *   - The prior-work label probe doesn't check the audit's street the way counted labels do, so a user whose only
   *     earlier labels were tutorial ones is occasionally hidden, never wrongly shown.
   *
   * @param coldWait How long to wait for the compute when nothing is cached; it keeps running past this and fills the
   *                 cache for the next load.
   * @return         Both windows, or None when nothing good is cached and the compute failed or outlasted `coldWait`.
   */
  def getCrossCityNewContributors(
      coldWait: FiniteDuration = ConfigService.NewContributorsColdWait
  ): Future[Option[CrossCityNewContributors]]

  /**
   * Returns the current city's labeling pace as minutes of active auditing per 100 m covered.
   *
   * Same expensive interaction-table scan as [[getCrossCityLabelingSpeed]] but for this deployment's schema only,
   * on its own daily cache. RouteBuilder bases its route exploration-time estimate on this.
   *
   * @return A Future of minutes per 100 m, or None when the city has no interaction data yet.
   */
  def getCityLabelingSpeed(): Future[Option[Double]]

  /**
   * Returns each available city's precomputed engagement funnels for a time window (#288).
   *
   * Reads each schema's nightly-precomputed `funnel_stat` table (cheap) and assembles one [[CityFunnel]] per city,
   * using the same available-schema fan-out as [[getCityScorecards]]. Cities whose deployment has not yet created or
   * populated `funnel_stat` are omitted (they appear once their nightly job has run). Segments absent from a city's
   * rows (e.g. no mobile users) are zero-filled.
   *
   * @param window The funnel window key: "30d", "90d", or "all".
   * @return       Per funnel type ("mapping", "contribution"), one [[CityFunnel]] per available city with funnel data.
   */
  def getCityFunnels(window: String): Future[Map[String, Seq[CityFunnel]]]

  /**
   * Returns THIS deployment's own precomputed engagement funnels for a time window (#4379), for the per-city
   * Contributors page.
   *
   * The single-city counterpart of [[getCityFunnels]]: reads only the current city's `funnel_stat` (no cross-schema
   * fan-out), so per-city Administrators can see their own onboarding/contribution conversion without Owner access.
   * Returns an empty result (no funnel types) when the table has not been populated yet.
   *
   * @param window The funnel window key: "30d", "90d", or "all".
   * @return       One [[CityFunnel]] per funnel type for this city, plus when the rows were last recomputed.
   */
  def getCurrentCityFunnels(window: String): Future[CurrentCityFunnels]

  /**
   * Drops the cached funnel reads ([[getCityFunnels]] and [[getCurrentCityFunnels]]) for every window (#4379).
   *
   * Called after a funnel recompute so a manual `/adminapi/updateFunnelStats` (or the nightly job) is reflected on the
   * next page load instead of after the 10-minute cache TTL.
   *
   * @return Completes when all entries have been removed.
   */
  def invalidateFunnelCaches(): Future[Unit]

  /**
   * Maps a city ID to its corresponding database user/schema.
   *
   * @param cityId The ID of the city
   * @return The database user/schema for the city
   */
  def getCitySchema(cityId: String): String

  /**
   * Which cities the by-name global leaderboard may read, split by what it may read them for (#3719).
   *
   * @return The scope, or a failed future if schema readiness can't be determined (the caller decides how to degrade).
   */
  def getGlobalLeaderboardScope: Future[GlobalLeaderboardScope]

  /**
   * Which cities a mapper's own cross-city stats may be gathered from (#4496).
   *
   * Every deployment that exists here and is far enough along on evolutions, with none of the leaderboard's privacy
   * exclusions: those hold a city back from *naming people to strangers*, whereas this is a mapper reading their own
   * totals, so work they did in a private or unlaunched city is still theirs to see. Privacy re-enters at the link —
   * only publicly launched cities get a click-through.
   *
   * @return (cityId, schema) pairs in configured order, or a failed future if readiness can't be determined.
   */
  def getCrossCityUserScope: Future[Seq[(String, String)]]

  /**
   * Which cities a volunteer's hours may be totalled from (#4526).
   *
   * Same self-view reasoning as [[getCrossCityUserScope]], but gated on the interaction tables that query reads
   * rather than the contribution tables. Carries the excluded schemas too, which its caller shows the volunteer:
   * a hours total that silently dropped a city is the very bug #4526 exists to fix.
   *
   * @return The scope, or a failed future if readiness can't be determined.
   */
  def getCrossCityHoursScope: Future[SelfViewScope]

  /**
   * The deployments the AccessScore Spotlight's `/cities` scope may read, with the schema to read them from (#5215).
   *
   * Publicly launched cities only — a cross-city ranking is a public listing, so it follows the same rule as the
   * city switcher and names no deployment that has not launched — intersected with the schemas that exist here and
   * have applied the evolution the Spotlight tables come from.
   *
   * @return (city, schema) pairs in configured order, city names in English; empty on a single-city database.
   */
  def getAccessScoreSpotlightScope: Future[Seq[(CityInfo, String)]]

  /**
   * Every city's map parameters (center, zoom, bounds), read from each city's own schema.
   *
   * @return Map params by city id, up to an hour old; a city whose schema is absent or whose read failed is left out.
   */
  def getAllCityMapParams(): Future[Map[String, MapParams]]

  /**
   * Calculates aggregate statistics across all Project Sidewalk deployments.
   *
   * Sums every configured city's schema. Cached totals are served at once while a background recompute refreshes them
   * (#4600), and a recompute replaces them only when every city answered, so they are never a partial sum (#5977).
   *
   * @return The statistics across all cities, or None when nothing is cached and the compute outlasted
   *         [[ConfigService.CrossCityColdWait]]; failed when nothing is cached and the compute failed.
   */
  def getAggregateStats(): Future[Option[AggregateStats]]

  /**
   * [[getAggregateStats]] for a page that renders without the totals rather than wait or fail (the Leaderboard).
   *
   * @return The statistics across all cities, or None when no complete totals are available within
   *         [[ConfigService.AggregateStatsColdWait]].
   */
  def getAggregateStatsIfReady(): Future[Option[AggregateStats]]

  /**
   * This city's headline totals. The landing page and the Leaderboard both read this one cached copy, so the two
   * always show the same numbers (#6092).
   *
   * @return The totals, up to [[ConfigService.CityHeadlineStatsFreshFor]] old.
   */
  def getCityHeadlineStats: Future[CityHeadlineStats]

  /**
   * Returns daily label and validation counts aggregated across all configured cities.
   *
   * Sums counts by (date, labelType) across cities, under the same rules and caching as [[getAggregateStats]]. The
   * full date range is cached, and the requested window is sliced from it.
   *
   * @param startDate        Inclusive start date (Pacific time); no lower bound if None.
   * @param endDate          Inclusive end date; no upper bound if None.
   * @param filterLowQuality If true, restrict to high-quality users.
   * @return                 Merged, sorted sequence of DailyStatRecord summed across all cities, or None when nothing
   *                         is cached and the compute outlasted [[ConfigService.CrossCityColdWait]].
   */
  def getAggregateStatsByDay(
      startDate: Option[LocalDate],
      endDate: Option[LocalDate],
      filterLowQuality: Boolean
  ): Future[Option[Seq[DailyStatRecord]]]

  def getCityMapParams: Future[MapParams]
  def getTutorialStreetId: Future[Int]
  def getMakeCrops: Future[Boolean]
  def getMapathonEventLink: Future[Option[String]]
  def getOfficialContact: Future[Option[OfficialContact]]
  def setOfficialContact(contact: Option[OfficialContact]): Future[Unit]
  def getOpenStatus: Future[String]
  def getOffsetHours: Future[Int]
  def getExcludedTags: DBIO[Seq[ExcludedTag]]
  def getAllCityInfo(lang: Lang): Seq[CityInfo]
  def getCityId: String

  /** When this JVM started, which on prod is when this city instance was last deployed or restarted. */
  def appStartTime: OffsetDateTime
  def getCurrentCountryId: String
  def getCityName(lang: Lang): String
  def getAiTagSuggestionsEnabled: Boolean
  def getAiLabelSubmissionEnabled: Boolean
  def getPrivateProfilesByDefault: Boolean

  /** Whether the sign-up form's project-news box starts checked here (#5864): only where email law is opt-out. */
  def getNewsEmailPreChecked: Boolean
  def defaultPrivacyFlags: (Boolean, Boolean)
  def getPanoSource: PanoSource
  def sendSciStarterContributions(email: String, contributions: Int, timeSpent: Double): Future[Int]
  def cachedDBIO[T: ClassTag](key: String, duration: Duration = Duration.Inf)(dbOperation: => DBIO[T]): DBIO[T]
  def getImageryAccessToken: Future[ImageryAccessToken]
  def getCommonPageData(lang: Lang): Future[CommonPageData]
}

@Singleton
class ConfigServiceImpl @Inject() (
    protected val dbConfigProvider: DatabaseConfigProvider,
    config: Configuration,
    messagesApi: MessagesApi,
    cacheApi: AsyncCacheApi,
    ws: WSClient,
    configTable: ConfigTable,
    funnelStatTable: FunnelStatTable,
    versionTable: VersionTable,
    panoDataService: PanoDataService,
    swrCache: SwrCache,
    assetManifestService: AssetManifestService
)(using val ec: ExecutionContext)
    extends ConfigService
    with HasDatabaseConfigProvider[MyPostgresProfile] {
  private val logger = Logger(this.getClass)

  /**
   * How old this app lets the cross-city totals get before refreshing them. The random extra is picked once at
   * startup, so the city apps spread their refreshes out (#5238).
   */
  private val aggregateStatsFreshFor: FiniteDuration = ConfigService.AggregateStatsFreshFor +
    Duration(Random.nextLong(ConfigService.AggregateStatsFreshForJitter.toSeconds + 1), "seconds")

  /**
   * Maps a city ID to its corresponding database user/schema. The mapping is loaded from configuration.
   *
   * @param cityId The ID of the city.
   * @return The database schema name for the city.
   * @throws com.typesafe.config.ConfigException.Missing if the cityId is not found in the configuration
   */
  def getCitySchema(cityId: String): String = {
    // Try to get schema from configuration.
    val configPath = s"city-params.db-schema.$cityId"
    try {
      config.get[String](configPath)
    } catch {
      case e: ConfigException => // Catching any ConfigException (or be more specific like ConfigException.Missing).
        val errorMessage = s"Configuration error for city ID '$cityId' at path '$configPath'."
        // Log the error, including the original exception's stack trace.
        logger.error(errorMessage, e)
        throw e // Rethrow the original caught exception.
    }
  }

  def getAllCityMapParams(): Future[Map[String, MapParams]] =
    // Map params almost never change, and the landing page reads them on every visit: an hourly background refresh
    // keeps those visits off the database, and retries a city whose read failed within the hour (#6021).
    swrCache.staleWhileRevalidate[Map[String, MapParams]](
      "getAllCityMapParams",
      Duration(1, "hours"),
      Duration(7, "days"),
      ConfigService.CrossCityFailureBackoff
    ) {
      queryEachCity { (cityId, schema) =>
        db.run(configTable.getCityMapParamsBySchema(schema)).map(params => Some(cityId -> params)).recover {
          case e: Exception =>
            logger.warn(s"Failed to retrieve map params for city $cityId from schema $schema: ${e.getMessage}")
            None
        }
      }.map(_.flatten.toMap)
    }

  def getGlobalLeaderboardScope: Future[GlobalLeaderboardScope] = {
    // Cached because the answer only changes when config or the schema list does, and it gates a per-page-load query.
    // The recover is deliberately outside, so a transient failure isn't memoized as "no cities" for the next hour.
    cacheApi.getOrElseUpdate[GlobalLeaderboardScope]("getGlobalLeaderboardScope", Duration(1, "hours")) {
      val deployments: Seq[(String, String)] = configuredDeployments

      // One metadata query rather than a per-city existence probe: schemas can sit at different evolution levels, and a
      // single missing column would otherwise fail the whole union at query time.
      schemasWithColumns(ConfigService.LeaderboardRequiredColumns).map { ready =>
        val (readyDeployments, skipped) = deployments.partition { case (_, schema) => ready.getOrElse(schema, false) }
        // A schema with *some* of the columns exists but is behind on evolutions — real, actionable drift, unlike a
        // schema that is simply absent (every dev box and single-city deployment has ~50 of those).
        val behind = skipped.map { case (_, schema) => schema }.filter(ready.contains)
        if (behind.nonEmpty) {
          logger.warn(
            s"Global leaderboard excluding ${behind.size} city schema(s) missing columns it reads " +
              s"(evolutions likely not yet applied there): ${behind.mkString(", ")}"
          )
        }

        val cities       = readyDeployments.filterNot { case (cityId, _) => isExcludedFromGlobalLeaderboard(cityId) }
        val contributing = cities.map { case (_, schema) => schema }.toSet
        // Everything ready but not contributing, minus the private-by-default cities where a FALSE flag is just the
        // signup default rather than a choice. Rereading those as opt-outs would silently unlist most of their mappers.
        val optOutSchemas = readyDeployments.collect {
          case (cityId, schema) if !contributing.contains(schema) && !cityFlag("private-profiles-by-default", cityId) =>
            schema
        }
        GlobalLeaderboardScope(cities, optOutSchemas)
      }
    }
  }

  def getCrossCityUserScope: Future[Seq[(String, String)]] =
    crossCitySelfViewScope("getCrossCityUserScope", ConfigService.CrossCityUserRequiredColumns, "user stats")
      .map(_.cities)

  def getCrossCityHoursScope: Future[SelfViewScope] =
    crossCitySelfViewScope("getCrossCityHoursScope", ConfigService.CrossCityHoursRequiredColumns, "volunteer hours")

  def getAccessScoreSpotlightScope: Future[Seq[(CityInfo, String)]] = {
    for {
      cityIds <- availableCityIds()
      ready   <- schemasWithColumns(ConfigService.SpotlightRequiredColumns)
    } yield {
      val available: Set[String] = cityIds.toSet
      getAllCityInfo(Lang("en"))
        .filter(city => city.isPublic && available.contains(city.cityId))
        .flatMap { city =>
          // A city id with no db-schema entry simply can't be queried.
          try Some(city -> getCitySchema(city.cityId))
          catch { case _: Exception => None }
        }
        .filter { case (_, schema) => ready.getOrElse(schema, false) }
    }
  }

  /**
   * Which cities one mapper's data may be gathered from, for a query needing `required`.
   *
   * Shared by these fan-outs: they differ only in the columns they read, never in which deployments they are entitled
   * to see — that is what separates them from [[getGlobalLeaderboardScope]], which withholds unlaunched and
   * private-by-default cities so a public by-name board can't advertise them.
   *
   * Those exclusions stay off here even on the admin surfaces that read *another* user's breakdown
   * (`adminGetCrossCityStats`, `adminGetCrossCityHours`): both are gated on `WithAdmin`, and an admin who can already
   * read the account is not who the leaderboard rules withhold it from. Any surface past that gate needs a fresh look.
   *
   * @param cacheKey Cache key for this scope; distinct per column set, since the answers differ.
   * @param required The (table, column) pairs the caller's query reads.
   * @param label    Human-readable name of the caller, for the drift warning.
   * @return         The readable cities in configured order, and the schemas held back.
   */
  private def crossCitySelfViewScope(
      cacheKey: String,
      required: Set[(String, String)],
      label: String
  ): Future[SelfViewScope] = {
    // Cached for the same reason as the leaderboard scope: it only changes when config or the schema list does, and it
    // gates a per-request query. The recover stays outside so a transient failure isn't memoized as "no cities".
    cacheApi.getOrElseUpdate[SelfViewScope](cacheKey, Duration(1, "hours")) {
      availableCities().flatMap { deployments =>
        schemasWithColumns(required).map { ready =>
          val (readyDeployments, skipped) = deployments.partition { case (_, schema) =>
            ready.getOrElse(schema, false)
          }
          val skippedSchemas = skipped.map { case (_, schema) => schema }
          // A schema with *some* of the columns is behind on evolutions — real drift, unlike a schema that is simply
          // absent. availableCities already dropped those, so anything here is worth a warning.
          if (skipped.nonEmpty) {
            logger.warn(
              s"Cross-city $label excluding ${skipped.size} city schema(s) missing columns they read " +
                s"(evolutions likely not yet applied there): ${skippedSchemas.mkString(", ")}"
            )
          }
          SelfViewScope(readyDeployments, skippedSchemas)
        }
      }
    }
  }

  /**
   * Whether a city's contributions are held out of the by-name global leaderboard.
   *
   * Three independent reasons, any of which excludes: the deployment isn't publicly launched (naming it in the "Top
   * city" column would advertise a URL we don't publish), an explicit `global-leaderboard-excluded` entry, or a
   * deployment that defaults profiles to private — a school/minor city starts users opted out, so naming its
   * contributors globally would leak exactly what that default protects (#4480).
   *
   * @param cityId The city to test.
   * @return True if the city's contributions must not appear on the global leaderboard.
   */
  private def isExcludedFromGlobalLeaderboard(cityId: String): Boolean = {
    val isPublic = config.getOptional[String](s"city-params.status.$cityId").contains("public")
    !isPublic || cityFlag("global-leaderboard-excluded", cityId) || cityFlag("private-profiles-by-default", cityId)
  }

  /**
   * Reads one of the per-city boolean blocks in `city-params`.
   *
   * @param block  The `city-params` sub-block holding the flag, e.g. "private-profiles-by-default".
   * @param cityId The city whose entry to read.
   * @return       The flag's value, or false when the city (or the whole block) is unlisted — hasPath is false for a
   *               missing key *or* a missing parent, so an unlisted city always reads as the permissive default.
   */
  private def cityFlag(block: String, cityId: String): Boolean = {
    val path = s"city-params.$block.$cityId"
    config.underlying.hasPath(path) && config.get[Boolean](path)
  }

  /**
   * Which schemas have every column in `required`, keyed by schema.
   *
   * Covers every schema rather than filtering to a candidate list in SQL, so the query needs no list binding; the
   * caller intersects. Note `information_schema` only exposes objects the connected role can see, so a schema the app
   * cannot read reports as absent — which is the behavior we want.
   *
   * The required set is matched in Scala, and the probe derives its own `table_name` filter from that same set, so a
   * cross-schema query and the readiness bar guarding it cannot drift apart.
   *
   * @param required The (table, column) pairs a caller's cross-schema query reads.
   * @return         Schema name to whether it has all the required columns; a schema with only some appears as false,
   *                 which is what distinguishes "behind on evolutions" from "absent".
   */
  private def schemasWithColumns(required: Set[(String, String)]): Future[Map[String, Boolean]] = {
    // Table names come from a hardcoded required-column set, never from a request, so splicing them is safe.
    val tables: Set[String] = required.map { case (table, _) => table }
    db.run(
      sql"""
        SELECT table_schema, table_name, column_name
        FROM information_schema.columns
        WHERE table_name IN (#${tables.map(table => s"'$table'").mkString(", ")})
      """.as[(String, String, String)]
    ).map { rows =>
      rows
        .groupBy { case (schema, _, _) => schema }
        .view
        .mapValues { schemaRows =>
          val present = schemaRows.map { case (_, table, column) => (table, column) }.toSet
          required.subsetOf(present)
        }
        .toMap
    }
  }

  /**
   * The schemas this app's database role can read (#5977).
   *
   * One query for every city, so a failure is one error for the caller, not a city quietly counted as missing.
   *
   * @return The readable schema names.
   */
  protected def readableSchemas(): Future[Set[String]] =
    db.run(sql"SELECT schema_name FROM information_schema.schemata".as[String]).map(_.toSet)

  /**
   * Every configured city as (cityId, schema), in configured order. Leaves out "staging", which reuses zurich's
   * schema, and any city id with no db-schema entry.
   */
  private def configuredDeployments: Seq[(String, String)] = config
    .get[Seq[String]]("city-params.city-ids")
    .filter(_ != "staging")
    .flatMap { cityId =>
      try { Some(cityId -> getCitySchema(cityId)) }
      catch { case _: Exception => None }
    }

  /**
   * The configured cities whose schema this database has, for the cross-city queries.
   *
   * An absent schema is skipped, so a local DB holding a few schemas can serve pages that read every city. A failure
   * to read the schema list fails the call, so it is never mistaken for "no cities" (#5977). Each schema is listed
   * once, so a sum can't count one twice.
   *
   * @return (cityId, schema) for every configured city whose schema is readable, in configured order.
   */
  private def availableCities(): Future[Seq[(String, String)]] =
    readableSchemas().map { readable =>
      configuredDeployments
        .filter { case (_, schema) => readable.contains(schema) }
        .distinctBy { case (_, schema) => schema }
    }

  /** The ids of [[availableCities]]. */
  private def availableCityIds(): Future[Seq[String]] = availableCities().map(_.map { case (cityId, _) => cityId })

  /**
   * Runs `query` for every available city, [[ConfigService.CrossCityParallelism]] cities at a time.
   *
   * One city's failure fails the call; a caller that can do without a city recovers inside `query`.
   *
   * @param query One city's query, given the city id and its schema.
   * @return      Each city's result, in configured order.
   */
  private def queryEachCity[A](query: (String, String) => Future[A]): Future[Seq[A]] =
    availableCities().flatMap(Batching.inBatches(_, ConfigService.CrossCityParallelism)(query.tupled))

  /**
   * Whether a cross-city total needs every city to answer. True on prod, where every schema is kept in step; elsewhere
   * most schemas lag behind on evolutions, so a city that can't answer is skipped.
   */
  protected def totalsNeedEveryCity: Boolean = config.get[String]("environment-type") == "prod"

  /**
   * [[queryEachCity]] for a total that must cover every city (#5977): a sum missing a city would be cached and shown
   * as the real total, so a city's failure fails the call and the last complete total stays cached.
   *
   * @param label Name of the total, for the log.
   * @param query One city's query, given the city id and its schema.
   * @return      Each city's id and result, in configured order.
   */
  private def queryEveryCity[A](label: String)(query: (String, String) => Future[A]): Future[Seq[(String, A)]] =
    queryEachCity { (cityId, schema) =>
      query(cityId, schema).map(result => Option(cityId -> result)).recoverWith { case NonFatal(e) =>
        if (totalsNeedEveryCity) Future.failed(RuntimeException(s"Cross-city $label query failed for $cityId", e))
        else {
          logger.warn(s"Cross-city $label skipping $cityId: ${e.getMessage}")
          Future.successful(None)
        }
      }
    }.map(_.flatten)

  def getCityScorecards(): Future[Option[Seq[CityScorecardWithFlags]]] = {
    swrCache.staleWhileRevalidateWithin[Seq[CityScorecardWithFlags]](
      "getCityScorecards",
      ConfigService.CrossCityFreshFor,
      ConfigService.CrossCityMaxAge,
      ConfigService.CrossCityColdWait
    ) {
      queryEachCity { (cityId, schema) =>
        // One failing schema yields None rather than sinking the whole page.
        db.run(configTable.getCityScorecardBySchema(schema))
          .map(sc => Some(sc.copy(cityId = cityId))) // The DAO only knows the schema; restore the real cityId here.
          .recover { case e: Exception =>
            logger.warn(s"Failed to compute scorecard for city $cityId (schema $schema): ${e.getMessage}")
            None
          }
      }.map(opts => flagAnomalies(opts.flatten))
    }
  }

  def getCrossCityWeeklyTrend(weeks: Option[Int]): Future[Option[Seq[WeeklyPoint]]] = {
    val cacheKey = s"getCrossCityWeeklyTrend_${weeks.map(_.toString).getOrElse("all")}"
    swrCache.staleWhileRevalidateWithin[Seq[WeeklyPoint]](
      cacheKey,
      ConfigService.CrossCityFreshFor,
      ConfigService.CrossCityMaxAge,
      ConfigService.CrossCityColdWait
    ) {
      queryEachCity { (cityId, schema) =>
        db.run(configTable.getCityWeeklyTrendBySchema(schema, weeks))
          .recover { case e: Exception =>
            logger.warn(s"Failed to fetch weekly trend for city $cityId: ${e.getMessage}")
            Seq.empty[WeeklyPoint]
          }
      }.map { perCity =>
        // Sum each city's weekly points into one cross-city series, week by week.
        perCity.flatten
          .groupBy(_.weekStart)
          .toSeq
          .sortBy { case (week, _) => week }
          .map { case (week, pts) =>
            WeeklyPoint(
              week,
              pts.map(_.labels).sum,
              pts.map(_.validations).sum,
              pts.map(_.activeUsers).sum,
              pts.map(_.newUsers).sum
            )
          }
      }
    }
  }

  def getCrossCityDailyTrend(days: Int): Future[Option[Seq[DailyActivity]]] = {
    swrCache.staleWhileRevalidateWithin[Seq[DailyActivity]](
      s"getCrossCityDailyTrend_$days",
      ConfigService.CrossCityFreshFor,
      ConfigService.CrossCityMaxAge,
      ConfigService.CrossCityColdWait
    ) {
      queryEachCity { (cityId, schema) =>
        db.run(configTable.getCityDailyActivityByUserBySchema(schema, days))
          .recover { case e: Exception =>
            logger.warn(s"Failed to fetch daily trend for city $cityId: ${e.getMessage}")
            Seq.empty[DailyContributorActivity]
          }
          .map(cityId -> _)
      }.map { perCity =>
        val rowsByDay: Map[LocalDate, Seq[(String, DailyContributorActivity)]] = perCity
          .flatMap { case (cityId, rows) => rows.map(cityId -> _) }
          .groupBy { case (_, activity) => activity.day }
        // Zero-fill the exact trailing window so the page always gets `days` bars. Iterating the window (rather
        // than the query results) also drops any extra day the DAO's index-friendly coarse bound let through.
        val today = LocalDate.now(ZoneId.of("America/Los_Angeles"))
        (0 until days).map { i =>
          val day = today.minusDays((days - 1 - i).toLong)
          ConfigService.summarizeDay(day, rowsByDay.getOrElse(day, Seq.empty))
        }
      }
    }
  }

  def getCrossCityDailyBaseline(coldWait: FiniteDuration): Future[Option[DailyBaseline]] = {
    val days = ConfigService.DailyBaselineDays
    swrCache.staleWhileRevalidateWithin[DailyBaseline](
      "getCrossCityDailyBaseline",
      ConfigService.DailyBaselineFreshFor,
      ConfigService.DailyBaselineMaxAge,
      coldWait
    ) {
      queryEachCity { (cityId, schema) =>
        db.run(configTable.getCityDailyBaselineBySchema(schema, days))
          .recoverWith { case e: Exception =>
            Future.failed(new RuntimeException(s"Daily baseline query failed for city $cityId", e))
          }
          .map(rows => rows.map(cityId -> _))
      }.map { perCity =>
        ConfigService.summarizeBaseline(LocalDate.now(ZoneId.of("America/Los_Angeles")), days, perCity.flatten)
      }
    }
  }

  def getCrossCityActivitySummary(): Future[Option[CrossCityActivityWindows]] = {
    swrCache.staleWhileRevalidateWithin[CrossCityActivityWindows](
      "getCrossCityActivitySummary",
      ConfigService.CrossCityFreshFor,
      ConfigService.CrossCityMaxAge,
      ConfigService.CrossCityColdWait
    ) {
      queryEachCity { (cityId, schema) =>
        db.run(configTable.getCityWindowActivityByUserBySchema(schema))
          .recover { case e: Exception =>
            logger.warn(s"Failed to fetch activity windows for city $cityId: ${e.getMessage}")
            Seq.empty[ContributorWindowActivity]
          }
          .map(cityId -> _)
      }.map { perCity =>
        val byCity = perCity.map { case (cityId, rows) =>
          // The DAO returns every contributor because the city's totals are derived from all of them; only the list
          // the page renders is capped, and capping after the derivation keeps a long tail out of a headline count.
          val named = rows.filter(c => c.labels7d + c.validations7d > 0 && c.kind != ContributorKind.Anonymous)
          cityId -> CityActivityWindow(
            ActivityWindowSummary.fromContributors(rows),
            named.take(ConfigService.WindowContributorLimit),
            named.size
          )
        }
        // Merging every city's rows by person before summarizing is what makes the cross-city headcounts distinct
        // people rather than per-city contributor slots added up.
        val total = ActivityWindowSummary.fromContributors(
          ConfigService.mergeByContributor(perCity.flatMap { case (_, rows) => rows })
        )
        CrossCityActivityWindows(byCity.toMap, total)
      }
    }
  }

  /**
   * Labeling pace for one city's schema, in seconds of exploration per 100 m of street audited.
   *
   * Seconds per 100 m is the canonical unit both public accessors convert from, so the formula lives in exactly
   * one place — the two differ only by a factor of 60, which is easy to skew by fixing one copy and not the other.
   *
   * @param schema The city's Postgres schema (e.g. "sidewalk_seattle").
   * @return       None when the schema has no interaction data or no audited distance, which leaves pace
   *               unknowable, and None (logged) if the query fails.
   */
  private def labelingSpeedForSchema(schema: String): Future[Option[Double]] = {
    db.run(configTable.getCityLabelingSpeedBySchema(schema))
      .map { case (hours, km) => if (hours > 0 && km > 0) Some((hours * 3600.0) / (km * 10.0)) else None }
      .recover { case e: Exception =>
        logger.warn(s"Failed to compute labeling speed for schema $schema: ${e.getMessage}")
        None
      }
  }

  def getCrossCityLabelingSpeed(): Future[Option[Map[String, Double]]] = {
    swrCache.staleWhileRevalidateWithin[Map[String, Double]](
      "getCrossCityLabelingSpeed",
      ConfigService.LabelingSpeedFreshFor,
      ConfigService.LabelingSpeedMaxAge,
      ConfigService.CrossCityColdWait
    ) {
      queryEachCity { (cityId, schema) => labelingSpeedForSchema(schema).map(_.map(cityId -> _)) }
        .map(_.flatten.toMap)
    }
  }

  def getCrossCityStoryStats(): Future[Option[Map[String, Option[CityStoryStats]]]] = {
    swrCache.staleWhileRevalidateWithin[Map[String, Option[CityStoryStats]]](
      "getCrossCityStoryStats",
      ConfigService.CrossCityFreshFor,
      ConfigService.CrossCityMaxAge,
      ConfigService.CrossCityColdWait
    ) {
      queryEachCity { (cityId, schema) =>
        db.run(configTable.getCityStoryStatsBySchema(schema))
          .map(stats => cityId -> Option(stats))
          .recover { case e: Exception =>
            logger.warn(s"Failed to count stories for city $cityId (schema $schema): ${e.getMessage}")
            cityId -> None
          }
      }.map(_.toMap)
    }
  }

  def getCrossCityContributorCounts(): Future[Option[CrossCityContributorCounts]] = {
    swrCache
      .staleWhileRevalidateWithin[CrossCityContributorCounts](
        "getCrossCityContributorCounts", ConfigService.CrossCityFreshFor, ConfigService.CrossCityMaxAge,
        ConfigService.CrossCityColdWait, ConfigService.CrossCityFailureBackoff
      ) {
        // Unlike the per-city reads beside it, a union missing a city would undercount, so this is all or nothing.
        queryEveryCity("contributor counts") { (_, schema) =>
          db.run(configTable.getContributorUserIdsBySchema(schema))
        }.map(perCity => ConfigService.contributorCounts(perCity.map { case (_, ids) => ids }))
      }
      .recover { case e: Exception =>
        logger.warn(s"Cross-city contributor counts unavailable: ${e.getMessage}")
        None
      }
  }

  def getCrossCityNewContributors(coldWait: FiniteDuration): Future[Option[CrossCityNewContributors]] = {
    swrCache
      .staleWhileRevalidateWithin[CrossCityNewContributors](
        "getCrossCityNewContributors", ConfigService.CrossCityFreshFor, ConfigService.CrossCityMaxAge, coldWait,
        ConfigService.CrossCityFailureBackoff
      ) {
        // Both cutoffs are fixed once here and bound into every query, so no city measures from a different moment.
        val now      = OffsetDateTime.now()
        val cutoff30 = now.minusDays(30)
        val cutoff7  = now.minusDays(7)
        for {
          perCity <- queryEveryCity("new contributors") { (_, schema) =>
            db.run(configTable.getCityNewContributorWindowBySchema(schema, cutoff30))
          }
          candidates = perCity.flatMap { case (_, rows) => rows.map(_.userId) }.distinct
          prior <-
            if (candidates.isEmpty) Future.successful(Seq.empty)
            else
              queryEveryCity("new contributors prior work") { (_, schema) =>
                db.run(configTable.getPriorWorkBySchema(schema, candidates, cutoff30, cutoff7))
              }
        } yield ConfigService.newContributors(
          rows = perCity.flatMap { case (cityId, rows) => rows.map(cityId -> _) },
          prior = prior.flatMap { case (_, rows) => rows },
          now = now,
          limit = ConfigService.NewContributorLimit
        )
      }
      .recover { case NonFatal(e) =>
        logger.warn(s"Cross-city new contributors unavailable: ${e.getMessage}")
        None
      }
  }

  def getCityLabelingSpeed(): Future[Option[Double]] = {
    // Daily cache, matching getCrossCityLabelingSpeed: the underlying interaction-table scan is expensive.
    cacheApi.getOrElseUpdate[Option[Double]](s"getCityLabelingSpeed_$getCityId", Duration(24, "hours")) {
      // Minutes per 100 m, the unit the RouteBuilder time estimate reads. Reject a physically implausible pace as
      // unknown (→ caller's default) so a degenerate ratio can't drive the estimate: a dev DB whose interaction log is
      // trimmed but whose audited distance is intact yields a near-zero pace, and both bounds guard against bad data.
      val minPace = 0.5  // min/100 m; a faster pace (> ~12 km/h) is impossible while auditing.
      val maxPace = 60.0 // min/100 m; a slower pace signals broken data, not real auditing.
      labelingSpeedForSchema(getCitySchema(getCityId))
        .map(_.map(_ / 60.0).filter(pace => pace >= minPace && pace <= maxPace))
    }
  }

  def getCityFunnels(window: String): Future[Map[String, Seq[CityFunnel]]] = {
    // Reads the precomputed funnel_stat per schema, so it is cheap; the short cache just coalesces bursts of requests.
    cacheApi.getOrElseUpdate[Map[String, Seq[CityFunnel]]](s"getCityFunnels_$window", Duration(10, "minutes")) {
      queryEachCity { (cityId, schema) =>
        // Each city's rows cover all funnel types for this window; None ⇒ no funnel_stat yet, so omit the city.
        db.run(funnelStatTable.getFunnelStatsBySchema(schema, window))
          .map(rows => if (rows.isEmpty) None else Some(cityId -> rows))
          .recover { case e: Exception =>
            logger.warn(s"Failed to read funnel for city $cityId (window $window): ${e.getMessage}")
            None
          }
      }.map { results =>
        val citiesWithRows = results.flatten
        // Group into funnelType -> one CityFunnel per city, in the page's funnel order.
        ConfigService.FunnelDefs.map { case (funnelType, _) =>
          funnelType -> citiesWithRows.map { case (cityId, rows) =>
            ConfigService.assembleCityFunnel(cityId, funnelType, rows.filter(_.funnelType == funnelType))
          }
        }.toMap
      }
    }
  }

  def getCurrentCityFunnels(window: String): Future[CurrentCityFunnels] = {
    // Reads only this deployment's own precomputed funnel_stat (no cross-schema fan-out), so it is cheap; the short
    // cache just coalesces bursts of requests from the Contributors page.
    cacheApi.getOrElseUpdate[CurrentCityFunnels](s"getCurrentCityFunnels_$window", Duration(10, "minutes")) {
      val cityId = getCityId
      db.run(funnelStatTable.getFunnelStatsBySchema(getCitySchema(cityId), window)).map { rows =>
        // No rows yet (the nightly FunnelStatActor hasn't run, or /adminapi/updateFunnelStats hasn't been hit): return
        // an empty result so the page can show its "no funnel data yet" state rather than zero-filled funnels.
        if (rows.isEmpty) CurrentCityFunnels(None, Map.empty)
        else {
          val byType = ConfigService.FunnelDefs.map { case (funnelType, _) =>
            funnelType -> ConfigService.assembleCityFunnel(cityId, funnelType, rows.filter(_.funnelType == funnelType))
          }.toMap
          CurrentCityFunnels(rows.headOption.map(_.computedAt), byType)
        }
      }
    }
  }

  def invalidateFunnelCaches(): Future[Unit] = {
    // Both reads cache per window for 10 min; drop every window's entry so a recompute is reflected immediately rather
    // than after the TTL. Tiny, fixed key set — cheaper and clearer than a tagged/region cache.
    Future
      .sequence(ConfigService.FunnelWindowKeys.flatMap { w =>
        Seq(cacheApi.remove(s"getCityFunnels_$w"), cacheApi.remove(s"getCurrentCityFunnels_$w"))
      })
      .map(_ => ())
  }

  /**
   * Attaches anomaly flags to each scorecard, using the full set for the relative (median-based) check (#4329): a
   * "high_disagreement" data-quality flag, and "reaudit_backlog" when much of a city's mapped length has newer imagery
   * than its audits. The activity/coverage story is carried separately by the lifecycle classification
   * ([[ConfigService.lifecycle]]), not here.
   *
   * @param scorecards All gathered per-city scorecards.
   * @return           Each scorecard paired with its data-quality flags.
   */
  private def flagAnomalies(scorecards: Seq[CityScorecard]): Seq[CityScorecardWithFlags] = {
    val medianDisagreement = ConfigService.medianDisagreementRate(scorecards)

    scorecards.map { sc =>
      val flags = scala.collection.mutable.ListBuffer.empty[String]

      // Outlier disagreement, but only among cities with a meaningful validation volume.
      if (
        sc.totalValidations >= ConfigService.MinValidationsForDisagreement &&
        ConfigService.disagreementRate(sc) > medianDisagreement * ConfigService.DisagreementMedianMultiple
      ) {
        flags += "high_disagreement"
      }

      if (ConfigService.hasReauditBacklog(sc)) flags += "reaudit_backlog"

      CityScorecardWithFlags(sc, flags.toSeq)
    }
  }

  def getAggregateStats(): Future[Option[AggregateStats]] =
    cachedAggregateStats(ConfigService.CrossCityColdWait)

  def getAggregateStatsIfReady(): Future[Option[AggregateStats]] =
    cachedAggregateStats(ConfigService.AggregateStatsColdWait).recover { case NonFatal(e) =>
      logger.debug(s"No cross-city totals for the Leaderboard; leaving its band out: ${e.getMessage}")
      None
    }

  def getCityHeadlineStats: Future[CityHeadlineStats] =
    cacheApi.getOrElseUpdate[CityHeadlineStats]("getCityHeadlineStats", ConfigService.CityHeadlineStatsFreshFor) {
      db.run(configTable.getCityHeadlineStats)
    }

  /**
   * The cached cross-city totals behind [[getAggregateStats]] and [[getAggregateStatsIfReady]].
   *
   * Only a request that finds nothing cached waits; any other is served the cached totals at once (#4600).
   *
   * @param coldWait How long a request that finds nothing cached waits for the compute.
   * @return         The cross-city totals, or None if `coldWait` ran out first.
   */
  private def cachedAggregateStats(coldWait: FiniteDuration): Future[Option[AggregateStats]] =
    swrCache.staleWhileRevalidateWithin(
      ConfigService.AggregateStatsCacheKey, aggregateStatsFreshFor, ConfigService.AggregateStatsMaxAge, coldWait,
      ConfigService.CrossCityFailureBackoff
    )(computeAggregateStats())

  /**
   * Computes the cross-city totals, all or nothing ([[queryEveryCity]]). `numCities` counts the cities summed.
   *
   * @return The freshly computed totals.
   */
  private[service] def computeAggregateStats(): Future[AggregateStats] = {
    // Both of a city's queries form one unit, so a city is either fully in the totals or fully out.
    queryEveryCity("aggregate stats") { (_, schema) =>
      db.run(configTable.getCityAggregateDataBySchema(schema))
        .zip(db.run(configTable.getContributorUserIdsBySchema(schema)))
    }.map { perCity =>
      val cityIds = perCity.map { case (cityId, _) => cityId }

      // Distinct contributors across all cities, deduped by the global `user_id` (#3976): a union of per-city
      // contributor-id sets rather than a sum of per-city counts, so a user active in multiple cities counts once.
      val totalUsers: Int = perCity.iterator.flatMap { case (_, (_, ids)) => ids }.toSet.size

      aggregateCityData(
        perCity.map { case (_, (stats, _)) => stats },
        numCities = cityIds.size,
        numCountries = calculateNumCountries(cityIds),
        numLanguages = calculateNumLanguages(),
        totalUsers = totalUsers
      )
    }
  }

  def getAggregateStatsByDay(
      startDate: Option[LocalDate],
      endDate: Option[LocalDate],
      filterLowQuality: Boolean
  ): Future[Option[Seq[DailyStatRecord]]] = {
    // Cache the full date range once per filterLowQuality variant — a bounded key space, where caching per requested
    // date range would let arbitrary query params mint unbounded cache entries — and slice the requested window out
    // of it. A per-day row depends only on its own day's data, so slicing cached rows is equivalent to querying with
    // bounds; and because rows are keyed by Pacific date, the slice honors the documented inclusive-Pacific-date
    // window exactly, where the raw-timestamp WHERE it replaced could emit partial edge days outside it.
    swrCache
      .staleWhileRevalidateWithin(
        s"getAggregateStatsByDay:filterLowQuality=$filterLowQuality",
        aggregateStatsFreshFor,
        ConfigService.AggregateStatsMaxAge,
        ConfigService.CrossCityColdWait,
        ConfigService.CrossCityFailureBackoff
      )(computeAggregateStatsByDay(filterLowQuality))
      .map(_.map { allDays =>
        allDays.filter(r => startDate.forall(!r.date.isBefore(_)) && endDate.forall(!r.date.isAfter(_)))
      })
  }

  /**
   * Sums daily counts by (date, labelType) across cities for all dates, all or nothing ([[queryEveryCity]]).
   *
   * @param filterLowQuality If true, restrict to high-quality users.
   * @return                 Merged, sorted sequence of DailyStatRecord summed across all cities.
   */
  private[service] def computeAggregateStatsByDay(filterLowQuality: Boolean): Future[Seq[DailyStatRecord]] = {
    queryEveryCity("daily stats") { (_, schema) =>
      db.run(configTable.getCityDailyLabelStatsBySchema(schema, filterLowQuality))
        .zip(db.run(configTable.getCityDailyValidationStatsBySchema(schema, filterLowQuality)))
        .map { case (labels, validations) => DailyStatRecord.merge(labels, validations) }
    }.map { perCity =>
      // Sum all numeric fields across cities, grouped by (date, labelType).
      perCity
        .flatMap { case (_, records) => records }
        .groupBy(r => (r.date, r.labelType))
        .map { case ((date, labelType), records) =>
          DailyStatRecord(
            date = date,
            labelType = labelType,
            humanLabels = records.map(_.humanLabels).sum,
            aiLabels = records.map(_.aiLabels).sum,
            humanValidationsAgree = records.map(_.humanValidationsAgree).sum,
            humanValidationsDisagree = records.map(_.humanValidationsDisagree).sum,
            humanValidationsUnsure = records.map(_.humanValidationsUnsure).sum,
            aiValidationsAgree = records.map(_.aiValidationsAgree).sum,
            aiValidationsDisagree = records.map(_.aiValidationsDisagree).sum,
            aiValidationsUnsure = records.map(_.aiValidationsUnsure).sum
          )
        }
        .toSeq
        .sortBy(r => (r.date, r.labelType))
    }
  }

  /**
   * Calculates the number of unique countries from available cities.
   *
   * @param cityIds List of available city IDs
   * @return Number of unique countries
   */
  private def calculateNumCountries(cityIds: Seq[String]): Int = {
    val countries = cityIds.flatMap { cityId =>
      try {
        Some(config.get[String](s"city-params.country-id.$cityId"))
      } catch {
        case e: ConfigException =>
          logger.warn(s"Could not get country ID for city $cityId: ${e.getMessage}")
          None
      }
    }.toSet
    countries.size
  }

  /**
   * Calculates the number of supported languages from configuration.
   *
   * Language variants (e.g., "en-US", "zh-TW", "es-MX") are grouped by their base language code
   * following ISO 639-1 standard where the part before the hyphen represents the base language.
   * For example: "en", "en-US", "en-NZ" all count as one language (English).
   *
   * @return Number of distinct base languages supported
   */
  private def calculateNumLanguages(): Int = {
    try {
      val configuredLanguages = config.get[Seq[String]]("play.i18n.langs")

      // Extract base language codes by taking everything before the first hyphen
      val baseLanguages = configuredLanguages.map { lang => lang.split("-").head.toLowerCase }.toSet

      baseLanguages.size
    } catch {
      case e: ConfigException =>
        logger.warn(s"Could not get language configuration: ${e.getMessage}")
        1 // Default to 1 if configuration is missing
    }
  }

  /**
   * Aggregates data from multiple cities into a single result.
   *
   * This method combines the individual city data into aggregate totals and includes deployment statistics.
   *
   * @param cityData Sequence of city aggregate data to combine
   * @param numCities Number of cities in deployment
   * @param numCountries Number of countries in deployment
   * @param numLanguages Number of languages supported
   * @param totalUsers Distinct contributors across all deployments. Passed in (like numCountries/numLanguages) rather
   *                   than summed from `cityData`, because it is a cross-schema deduped union, not a per-city sum (#3976).
   * @return Aggregated statistics across all provided cities
   */
  private def aggregateCityData(
      cityData: Seq[AggregateStats],
      numCities: Int,
      numCountries: Int,
      numLanguages: Int,
      totalUsers: Int
  ): AggregateStats = {
    import scala.collection.mutable

    // Aggregate basic metrics.
    val totalKmExplored          = cityData.map(_.kmExplored).sum
    val totalKmExploredNoOverlap = cityData.map(_.kmExploredNoOverlap).sum
    val totalKmMapped            = cityData.map(_.kmMapped).sum
    val totalLabelsCount         = cityData.map(_.totalLabels).sum
    val aiLabelsCount            = cityData.map(_.aiLabels).sum
    val tutorialLabelsCount      = cityData.map(_.tutorialLabels).sum
    val totalValidationsCount    = cityData.map(_.totalValidations).sum
    val aiValidationsCount       = cityData.map(_.aiValidations).sum

    // Aggregate label type statistics.
    val labelTypeStatsMap = mutable.Map[String, LabelTypeStats]()

    cityData.foreach { city =>
      city.byLabelType.foreach { case (labelType, stats) =>
        val currentStats = labelTypeStatsMap.getOrElse(labelType, LabelTypeStats(0, 0, 0, 0))

        // Update the aggregated stats.
        labelTypeStatsMap(labelType) = LabelTypeStats(
          labels = currentStats.labels + stats.labels,
          labelsValidated = currentStats.labelsValidated + stats.labelsValidated,
          labelsValidatedAgree = currentStats.labelsValidatedAgree + stats.labelsValidatedAgree,
          labelsValidatedDisagree = currentStats.labelsValidatedDisagree + stats.labelsValidatedDisagree
        )
      }
    }

    AggregateStats(
      kmExplored = totalKmExplored, kmExploredNoOverlap = totalKmExploredNoOverlap, kmMapped = totalKmMapped,
      totalLabels = totalLabelsCount, aiLabels = aiLabelsCount, tutorialLabels = tutorialLabelsCount,
      totalValidations = totalValidationsCount, aiValidations = aiValidationsCount, totalUsers = totalUsers,
      numCities = numCities, numCountries = numCountries, numLanguages = numLanguages,
      byLabelType = labelTypeStatsMap.toMap
    )
  }

  def getCityMapParams: Future[MapParams] =
    cacheApi.getOrElseUpdate[MapParams]("getCityMapParams")(db.run(configTable.getCityMapParams))

  def getTutorialStreetId: Future[Int] =
    cacheApi.getOrElseUpdate[Int]("getTutorialStreetId")(db.run(configTable.getTutorialStreetId))

  def getMakeCrops: Future[Boolean] =
    cacheApi.getOrElseUpdate[Boolean]("getMakeCrops")(db.run(configTable.getMakeCrops))

  def getMapathonEventLink: Future[Option[String]] =
    cacheApi.getOrElseUpdate[Option[String]]("getMapathonEventLink")(db.run(configTable.getMapathonEventLink))

  def getOfficialContact: Future[Option[OfficialContact]] =
    cacheApi.getOrElseUpdate[Option[OfficialContact]](OfficialContactCacheKey)(db.run(configTable.getOfficialContact))

  /**
   * Writes the city's official contact, then drops the cached copy so the landing page shows the change on its next
   * load. Each city runs a single app instance, so this one invalidation is complete.
   *
   * @param contact An already-validated contact (see [[ConfigService.validateOfficialContact]]), or None to clear it.
   */
  def setOfficialContact(contact: Option[OfficialContact]): Future[Unit] =
    db.run(configTable.setOfficialContact(contact)).flatMap(_ => cacheApi.remove(OfficialContactCacheKey)).map(_ => ())

  private val OfficialContactCacheKey = "getOfficialContact"

  def getOpenStatus: Future[String] =
    cacheApi.getOrElseUpdate[String]("getOpenStatus")(db.run(configTable.getOpenStatus))

  def getOffsetHours: Future[Int] = cacheApi.getOrElseUpdate[Int]("getOffsetHours")(db.run(configTable.getOffsetHours))

  def getExcludedTags: DBIO[Seq[ExcludedTag]] = cachedDBIO("getExcludedTags")(configTable.getExcludedTagsString)

  def getAllCityInfo(lang: Lang): Seq[CityInfo] = {
    val currentCityId    = config.get[String]("city-id")
    val currentCountryId = config.get[String](s"city-params.country-id.$currentCityId")
    val envType          = config.get[String]("environment-type")

    val cityIds = config.get[Seq[String]]("city-params.city-ids")
    cityIds.map { cityId =>
      val stateId    = config.get[Option[String]](s"city-params.state-id.$cityId")
      val countryId  = config.get[String](s"city-params.country-id.$cityId")
      val cityURL    = config.get[String](s"city-params.landing-page-url.$envType.$cityId")
      val visibility = config.get[String](s"city-params.status.$cityId")

      val cityName          = messagesApi(s"city.name.$cityId")(using lang)
      val cityNameShort     = config.get[Option[String]](s"city-params.city-short-name.$cityId").getOrElse(cityName)
      val countryName       = messagesApi(s"country.name.$countryId")(using lang)
      val showsState        = currentCountryId == "usa" && stateId.isDefined && countryId == "usa"
      val cityNameFormatted =
        if (showsState)
          messagesApi("city.state", cityName, messagesApi(s"state.name.${stateId.get}")(using lang))(using lang)
        else messagesApi("city.state", cityName, countryName)(using lang)
      // A name showing its state still gets the country, so searching the country finds it.
      val searchText = (if (showsState) s"$cityNameFormatted $countryName" else cityNameFormatted).toLowerCase

      CityInfo(cityId, stateId, countryId, cityNameShort, cityNameFormatted, searchText, cityURL, visibility)
    }
  }

  def sha256Hash(text: String): String =
    String.format(
      "%064x",
      java.math.BigInteger(1, java.security.MessageDigest.getInstance("SHA-256").digest(text.getBytes("UTF-8")))
    )

  /**
   * Send a POST request to SciStarter to record the user's contributions.
   * @param email         The email address of the user who contributed. Will be hashed in POST request.
   * @param contributions Number of contributions. Either number of labels created or number of labels validated.
   * @param timeSpent     Total time spent on those contributions in seconds.
   * @return Response code from the API request.
   */
  def sendSciStarterContributions(email: String, contributions: Int, timeSpent: Double): Future[Int] = {
    // Make API call, logging any errors.
    ws.url("https://scistarter.org/api/participation/hashed/project-sidewalk")
      .withQueryStringParameters("key" -> config.get[String]("scistarter-api-key"))
      .withHttpHeaders("Content-Type" -> "application/x-www-form-urlencoded")
      .post(
        Map(
          "hashed"   -> Seq(sha256Hash(email)),
          "type"     -> Seq("classification"),
          "count"    -> Seq(contributions.toString),
          "duration" -> Seq((timeSpent / contributions).toString)
        )
      )
      .map(response => response.status)
      .recover { case e: Exception =>
        logger.warn(s"Error sending contributions to SciStarter: ${e.getMessage}")
        throw e
      }
  }

  def getCityId: String = config.get[String]("city-id")

  def getCurrentCountryId: String = config.get[String](s"city-params.country-id.$getCityId")

  def getCityName(lang: Lang): String = messagesApi(s"city.name.$getCityId")(using lang)

  def getAiTagSuggestionsEnabled: Boolean = config.get[Boolean](s"city-params.ai-tag-suggestions-enabled.$getCityId")

  def getAiLabelSubmissionEnabled: Boolean = cityFlag("ai-label-submission-enabled", getCityId)

  def getPrivateProfilesByDefault: Boolean = cityFlag("private-profiles-by-default", getCityId)

  def getNewsEmailPreChecked: Boolean =
    config.get[Seq[String]]("news-email-opt-out-countries").contains(getCurrentCountryId)

  /**
   * The initial values for a new user's two privacy flags in this deployment.
   *
   * Public cities start users ON (visible); school/minor deployments that set city-params.private-profiles-by-default
   * start them OFF so usernames aren't public without an explicit opt-in (#4323). Both flags share the one default.
   *
   * This is deployment policy, so it lives here rather than on whichever service happens to create the row: every
   * path that inserts a `user_stat` row must seed the same values, or a user ends up public in a private city
   * depending on which page they (or an admin) happened to hit first.
   *
   * @return (onLeaderboard, publicProfile) for a newly created user_stat row.
   */
  def defaultPrivacyFlags: (Boolean, Boolean) = {
    val isPublic = !getPrivateProfilesByDefault
    (isPublic, isPublic)
  }

  def getPanoSource: PanoSource = PanoSource.withName(config.get[String](s"city-params.pano-viewer-type.$getCityId"))

  // Uses Play's cache API to cache the result of a DBIO.
  def cachedDBIO[T: ClassTag](key: String, duration: Duration = Duration.Inf)(dbOperation: => DBIO[T]): DBIO[T] = {
    DBIO.from(cacheApi.get[T](key)).flatMap {
      case Some(cached) => DBIO.successful(cached)
      case None         =>
        dbOperation.map { result =>
          cacheApi.set(key, result, duration)
          result
        }
    }
  }

  // JVM boot time stands in for "when was this instance deployed": prod runs the staged binary as its own process, so
  // process start = deploy/restart. Under dev-mode `sbt ~run` it is the sbt JVM's start, which is close enough locally.
  val appStartTime: OffsetDateTime =
    OffsetDateTime.ofInstant(Instant.ofEpochMilli(ManagementFactory.getRuntimeMXBean.getStartTime), ZoneOffset.UTC)

  def getImageryAccessToken: Future[ImageryAccessToken] = Future.fromTry(Try(getPanoSource)).flatMap { source =>
    source match {
      case PanoSource.Gsv =>
        Future.successful(ImageryAccessToken(source, config.get[String]("google-maps-api-key"), None))
      case PanoSource.Infra3d =>
        panoDataService.getInfra3dTokenWithExpiry(getCityId).map { token =>
          ImageryAccessToken(source, token.accessToken, Some(token.expiresAt))
        }
      case PanoSource.Mapillary =>
        Future.successful(ImageryAccessToken(source, config.get[String]("mapillary-access-token"), None))
      // Panoramax's API is public and keyless (#5185); the viewer ignores the token.
      case PanoSource.Panoramax => Future.successful(ImageryAccessToken(source, "", None))
      case other                => Future.failed(Exception(s"No valid imagery source specified: $other"))
    }
  }

  def getCommonPageData(lang: Lang): Future[CommonPageData] = {
    for {
      version: Version <- cacheApi.getOrElseUpdate[Version]("currentVersion")(versionTable.currentVersion())
      cityId: String            = getCityId
      envType: String           = config.get[String]("environment-type")
      googleAnalyticsId: String = config.get[String](s"city-params.google-analytics-4-id.$envType.$cityId")
      prodUrl: String           = config.get[String](s"city-params.landing-page-url.prod.$cityId")
      imageryAccess: ImageryAccessToken <- getImageryAccessToken
      gMapsApiKey: String             = config.get[String]("google-maps-api-key")
      mapboxApiKey: String            = config.get[String]("mapbox-api-key")
      allCityInfo: Seq[CityInfo]      = getAllCityInfo(lang)
      volunteerEmail: String          = config.get[String]("volunteer-email-address")
      volunteerSupervisor: String     = config.get[String]("volunteer-supervisor-name")
      supportedLanguages: Seq[String] = config.get[Seq[String]]("play.i18n.langs")
      newsEmailPreChecked: Boolean    = getNewsEmailPreChecked
    } yield {
      CommonPageData(cityId, envType, googleAnalyticsId, prodUrl, imageryAccess.source, imageryAccess.token,
        gMapsApiKey, mapboxApiKey, version.versionId, version.versionStartTime, version.description, appStartTime,
        BuildInfo.gitSha, BuildInfo.gitDescribe, BuildInfo.gitDirty, allCityInfo, volunteerEmail, volunteerSupervisor,
        newsEmailPreChecked, assetManifestService.assetDigestsJson, assetManifestService.localeFilesJson,
        supportedLanguages)
    }
  }
}
