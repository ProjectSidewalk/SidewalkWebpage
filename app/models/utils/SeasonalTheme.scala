package models.utils

import play.api.mvc.RequestHeader
import play.api.{Configuration, Logger}

import java.time.{DateTimeException, LocalDate, MonthDay, ZoneId}
import java.util.concurrent.ConcurrentHashMap

/**
 * A seasonal decoration of the logo (#6185). Each one has a navbar logo, `images/seasonal/navbar-<id>.svg`, and
 * optionally a hat laid over the animated loading icon, `images/seasonal/loader-hat-<hat>.svg`. The art is generated
 * by `Seasonal/src/build_web_assets.py` in the SidewalkDesign repo.
 *
 * @param id        Name used in asset file names and by the `?season=` override.
 * @param loaderHat Overlay drawn over the loading icon: a hat, or Lunar New Year's raised arm and lantern (the WebP's
 *                  torso holds still, so a front arm stays attached). None for seasons whose decoration is only the
 *                  sidewalk's colours, which the loading WebP can't show.
 */
enum Season(val id: String, val loaderHat: Option[String]) {
  case ChristmasEve    extends Season("christmas-eve", Some("santa"))
  case Idpd            extends Season("idpd", Some("santa"))
  case Christmas       extends Season("christmas", Some("santa"))
  case NewYear         extends Season("new-year", Some("party"))
  case LunarNewYear    extends Season("lunar-new-year", Some("lantern"))
  case EarthDay        extends Season("earth-day", None)
  case DisabilityPride extends Season("disability-pride", None)
  case Halloween       extends Season("halloween", Some("witch"))
}

/**
 * Picks which seasonal logo, if any, a page shows. Uses the server's date rather than the visitor's, so a page
 * renders with its decoration (no flash of the plain logo) and a cached asset never outlives its window. The date is
 * read in one configured zone, `seasonal-logos.time-zone` (US Pacific by default, where the team is), not the JVM's
 * UTC, which would flip each window at 4pm Pacific; a city far from that zone, in Europe or Taiwan say, can switch a
 * day early or late.
 */
object SeasonalTheme {
  private val logger = Logger(this.getClass)

  /** Lunar New Year's Day (from timeanddate.com). Extend this, and the party-hat assets, before 2032. */
  private val LunarNewYearDay: Map[Int, LocalDate] = Map(
    2027 -> LocalDate.of(2027, 2, 6),
    2028 -> LocalDate.of(2028, 1, 26),
    2029 -> LocalDate.of(2029, 2, 13),
    2030 -> LocalDate.of(2030, 2, 3),
    2031 -> LocalDate.of(2031, 1, 23)
  )

  /** Years printed on the New Year party hat; build_web_assets.py writes one asset per year. */
  private val PartyHatYears: Range = 2027 to 2031

  /** The zone used when `seasonal-logos.time-zone` is unset or invalid. */
  private val DefaultTimeZone: String = "America/Los_Angeles"

  /** Invalid zone values already warned about, so a bad config logs once rather than on every page view. */
  private val warnedTimeZones = ConcurrentHashMap.newKeySet[String]()

  /**
   * The configured zone. An invalid value ("", "PST", a typo) falls back to the default with a warning, because a
   * cosmetic setting must never take down every page that renders the navbar.
   *
   * @param config Supplies `seasonal-logos.time-zone`.
   * @return       The zone whose calendar day picks the season.
   */
  def timeZone(using config: Configuration): ZoneId = {
    val id: String = config.getOptional[String]("seasonal-logos.time-zone").getOrElse(DefaultTimeZone)
    try ZoneId.of(id)
    catch {
      case e: DateTimeException =>
        if (warnedTimeZones.add(id))
          logger.warn(s"Invalid seasonal-logos.time-zone '$id' (${e.getMessage}); using $DefaultTimeZone.")
        ZoneId.of(DefaultTimeZone)
    }
  }

  /**
   * @param config Supplies `seasonal-logos.time-zone`.
   * @return       Today's date in the configured zone.
   */
  def currentDate(using config: Configuration): LocalDate = LocalDate.now(timeZone)

  /**
   * The season whose window contains `date`. Windows are checked most specific first, so the one-day and two-day
   * occasions that sit inside Christmas (Dec 3, Dec 24-25) win over it.
   *
   * @param date The day to check.
   * @return     The active season, or None outside every window (or past the end of the dated tables).
   */
  def activeOn(date: LocalDate): Option[Season] = {
    val day: MonthDay                                                           = MonthDay.from(date)
    def within(fromMonth: Int, fromDay: Int, toMonth: Int, toDay: Int): Boolean =
      !day.isBefore(MonthDay.of(fromMonth, fromDay)) && !day.isAfter(MonthDay.of(toMonth, toDay))
    val isLunarNewYear: Boolean = LunarNewYearDay
      .get(date.getYear)
      .exists(d => !date.isBefore(d.minusDays(1)) && !date.isAfter(d.plusDays(2)))

    if (within(12, 24, 12, 25)) Some(Season.ChristmasEve)
    else if (within(12, 3, 12, 3)) Some(Season.Idpd)
    else if (within(12, 1, 12, 23)) Some(Season.Christmas)
    else if (within(12, 26, 12, 31) || within(1, 1, 1, 2))
      Option.when(PartyHatYears.contains(partyHatYear(date)))(Season.NewYear)
    else if (isLunarNewYear) Some(Season.LunarNewYear)
    else if (within(4, 20, 4, 22)) Some(Season.EarthDay)
    else if (within(7, 20, 7, 26)) Some(Season.DisabilityPride)
    else if (within(10, 15, 10, 31)) Some(Season.Halloween)
    else None
  }

  /**
   * The season for this request: the `?season=<id>` override if given (`none` forces the plain logo, for QA), else
   * the one active today. Always None when `seasonal-logos.enabled` is false.
   *
   * @param today The date to use when there is no override. By-name, so the off switch and `?season=` decide without
   *              reading it.
   * @return      The season to render, if any.
   */
  def forRequest(today: => LocalDate)(using request: RequestHeader, config: Configuration): Option[Season] = {
    if (!config.getOptional[Boolean]("seasonal-logos.enabled").getOrElse(true)) None
    else
      request.getQueryString("season") match {
        case Some(id) => Season.values.find(_.id == id)
        case None     => activeOn(today)
      }
  }

  /** [[forRequest]] for today in the configured zone. */
  def forRequest()(using request: RequestHeader, config: Configuration): Option[Season] = forRequest(currentDate)

  /** The `city-params.logo-img` file the seasonal navbar art is drawn on. */
  val StandardLogo: String = "sidewalk-logo.png"

  /**
   * The season for this request's navbar logo. The art is drawn on the standard logo, so a city with its own logo
   * (CDMX's, for one) keeps it all year rather than having it swapped for a decorated standard one.
   *
   * @param logoImg The city's `city-params.logo-img` file name.
   * @param today   The date to use when there is no override. By-name, so a city with its own logo never reads it.
   * @return        The season to render on the navbar logo, if any.
   */
  def forLogo(logoImg: String, today: => LocalDate)(using
      request: RequestHeader,
      config: Configuration
  ): Option[Season] =
    if (logoImg == StandardLogo) forRequest(today) else None

  /** [[forLogo]] for today in the configured zone. */
  def forLogo(logoImg: String)(using request: RequestHeader, config: Configuration): Option[Season] =
    forLogo(logoImg, currentDate)

  /**
   * @param season The season.
   * @param today  Picks the year on the New Year party hat.
   * @return       Logical asset path of the season's navbar logo, for `assets.path`.
   */
  def navbarAsset(season: Season, today: LocalDate): String =
    s"images/seasonal/navbar-${season.id}${yearSuffix(season, today)}.svg"

  /** [[navbarAsset]] for today in the configured zone. */
  def navbarAsset(season: Season)(using config: Configuration): String = navbarAsset(season, currentDate)

  /**
   * @param season The season.
   * @param today  Picks the year on the New Year party hat.
   * @return       Logical asset path of the hat drawn over the loading icon, if the season has one.
   */
  def loaderHatAsset(season: Season, today: LocalDate): Option[String] =
    season.loaderHat.map(hat => s"images/seasonal/loader-hat-$hat${yearSuffix(season, today)}.svg")

  /** [[loaderHatAsset]] for today in the configured zone. */
  def loaderHatAsset(season: Season)(using config: Configuration): Option[String] =
    loaderHatAsset(season, currentDate)

  /** The year being welcomed: next year in late December. */
  private def partyHatYear(date: LocalDate): Int =
    if (date.getMonthValue == 12) date.getYear + 1 else date.getYear

  /** Clamped to the years with an asset, so a `?season=new-year` override outside the window still resolves. */
  private def yearSuffix(season: Season, today: LocalDate): String =
    if (season != Season.NewYear) ""
    else s"-${partyHatYear(today).max(PartyHatYears.start).min(PartyHatYears.end)}"
}
