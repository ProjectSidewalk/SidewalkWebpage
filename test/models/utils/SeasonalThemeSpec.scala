package models.utils

import org.scalatest.funsuite.AnyFunSuite
import org.scalatest.matchers.should.Matchers
import play.api.Configuration
import play.api.mvc.RequestHeader
import play.api.test.FakeRequest

import java.time.{LocalDate, ZoneId}

/** Pure tests for which seasonal logo a day gets (#6185). */
class SeasonalThemeSpec extends AnyFunSuite with Matchers {

  private def on(y: Int, m: Int, d: Int): Option[Season] = SeasonalTheme.activeOn(LocalDate.of(y, m, d))

  test("Christmas runs Dec 1-23, with Dec 3 and Dec 24-25 taking precedence") {
    on(2026, 11, 30) shouldBe None
    on(2026, 12, 1) shouldBe Some(Season.Christmas)
    on(2026, 12, 3) shouldBe Some(Season.Idpd)
    on(2026, 12, 23) shouldBe Some(Season.Christmas)
    on(2026, 12, 24) shouldBe Some(Season.ChristmasEve)
    on(2026, 12, 25) shouldBe Some(Season.ChristmasEve)
  }

  test("New Year wraps the year boundary and needs a party hat for the year it welcomes") {
    on(2026, 12, 26) shouldBe Some(Season.NewYear)
    on(2026, 12, 31) shouldBe Some(Season.NewYear)
    on(2027, 1, 1) shouldBe Some(Season.NewYear)
    on(2027, 1, 2) shouldBe Some(Season.NewYear)
    on(2027, 1, 3) shouldBe None
    on(2031, 12, 26) shouldBe None // no 2032 hat yet
    SeasonalTheme.loaderAsset(Some(Season.NewYear), LocalDate.of(2028, 1, 1)) shouldBe
      "images/seasonal/loader-new-year-2028.svg"
  }

  test("the navbar's party hat is too small for the year's digits, so one navbar file serves every year") {
    SeasonalTheme.navbarAsset(Season.NewYear) shouldBe "images/seasonal/navbar-new-year.svg"
  }

  test("a ?season=new-year override outside the hat years still names a party hat that exists") {
    SeasonalTheme.loaderAsset(Some(Season.NewYear), LocalDate.of(2035, 6, 1)) shouldBe
      "images/seasonal/loader-new-year-2031.svg"
    SeasonalTheme.loaderAsset(Some(Season.NewYear), LocalDate.of(2026, 6, 1)) shouldBe
      "images/seasonal/loader-new-year-2027.svg"
  }

  test("Lunar New Year runs from the eve to the third day, from the dated table") {
    on(2027, 2, 4) shouldBe None
    on(2027, 2, 5) shouldBe Some(Season.LunarNewYear)
    on(2027, 2, 8) shouldBe Some(Season.LunarNewYear)
    on(2027, 2, 9) shouldBe None
    on(2028, 1, 25) shouldBe Some(Season.LunarNewYear)
  }

  test("the fixed-date windows open and close on the right days") {
    on(2027, 4, 19) shouldBe None
    on(2027, 4, 20) shouldBe Some(Season.EarthDay)
    on(2027, 4, 22) shouldBe Some(Season.EarthDay)
    on(2027, 7, 20) shouldBe Some(Season.DisabilityPride)
    on(2027, 7, 27) shouldBe None
    on(2027, 10, 14) shouldBe None
    on(2027, 10, 15) shouldBe Some(Season.Halloween)
    on(2027, 10, 31) shouldBe Some(Season.Halloween)
    on(2027, 11, 1) shouldBe None
  }

  test("every season has its own loading icon, and no season means the plain one") {
    SeasonalTheme.loaderAsset(Some(Season.Idpd), LocalDate.of(2026, 12, 3)) shouldBe "images/seasonal/loader-idpd.svg"
    SeasonalTheme.loaderAsset(Some(Season.EarthDay), LocalDate.of(2027, 4, 22)) shouldBe
      "images/seasonal/loader-earth-day.svg"
    SeasonalTheme.loaderAsset(None, LocalDate.of(2027, 6, 1)) shouldBe SeasonalTheme.PlainLoader
  }

  test("every season's loader and navbar files exist") {
    val today = LocalDate.of(2027, 1, 1)
    for (season <- Season.values.toSeq) {
      for (asset <- Seq(SeasonalTheme.loaderAsset(Some(season), today), SeasonalTheme.navbarAsset(season))) {
        withClue(asset)(new java.io.File(s"public/$asset").isFile shouldBe true)
      }
    }
    new java.io.File(s"public/${SeasonalTheme.PlainLoader}").isFile shouldBe true
  }

  test("public/images/seasonal holds exactly the files SeasonalTheme can name") {
    // The generator never deletes, so a file it stopped writing lingers here unless removed by hand (#6200).
    val named: Set[String] = (
      Season.values.toSeq.map(SeasonalTheme.navbarAsset(_)) ++
        (for {
          season <- Season.values.toSeq
          year   <- SeasonalTheme.PartyHatYears
        } yield SeasonalTheme.loaderAsset(Some(season), LocalDate.of(year, 1, 1)))
    ).toSet
    // Dotfiles aside: Finder drops a gitignored .DS_Store here when the folder is opened. Any other stray file fails.
    val onDisk: Set[String] =
      new java.io.File("public/images/seasonal").list().toSet.filterNot(_.startsWith(".")).map("images/seasonal/" + _)
    withClue("not named by SeasonalTheme: ")((onDisk -- named).toSeq.sorted shouldBe empty)
    withClue("named but missing: ")((named -- onDisk).toSeq.sorted shouldBe empty)
  }

  test("?season= overrides the date, ?season=none and the config switch turn it off") {
    val midDecember                          = LocalDate.of(2026, 12, 15)
    given Configuration                      = Configuration("seasonal-logos.enabled" -> true)
    def withQuery(q: String): Option[Season] =
      SeasonalTheme.forRequest(midDecember)(using FakeRequest("GET", s"/$q"))
    withQuery("") shouldBe Some(Season.Christmas)
    withQuery("?season=halloween") shouldBe Some(Season.Halloween)
    withQuery("?season=none") shouldBe None
    withQuery("?season=bogus") shouldBe None
    SeasonalTheme.forRequest(midDecember)(using
      FakeRequest("GET", "/"),
      Configuration("seasonal-logos.enabled" -> false)
    ) shouldBe None
  }

  test("cities with their own logo keep it in season; only the standard logo is decorated") {
    val midDecember     = LocalDate.of(2026, 12, 15)
    given Configuration = Configuration("seasonal-logos.enabled" -> true)
    given RequestHeader = FakeRequest("GET", "/")
    SeasonalTheme.forLogo(SeasonalTheme.StandardLogo, midDecember) shouldBe Some(Season.Christmas)
    SeasonalTheme.forLogo("sidewalk-logo2.png", midDecember) shouldBe None
  }

  test("today is read in the configured time zone, US Pacific by default") {
    def dateIn(zone: String): LocalDate =
      SeasonalTheme.currentDate(using Configuration("seasonal-logos.time-zone" -> zone))
    // UTC+14 and UTC-11 are always on different calendar days.
    dateIn("Pacific/Kiritimati") should not be dateIn("Pacific/Pago_Pago")
    SeasonalTheme.timeZone(using Configuration.empty) shouldBe ZoneId.of("America/Los_Angeles")
  }

  test("a bad seasonal-logos.time-zone falls back to the default zone rather than failing every page") {
    for (bad <- Seq("", "PST", "America/LosAngeles", "Mars/Olympus"))
      SeasonalTheme.timeZone(using Configuration("seasonal-logos.time-zone" -> bad)) shouldBe
        ZoneId.of("America/Los_Angeles")
    SeasonalTheme.timeZone(using Configuration("seasonal-logos.time-zone" -> "Asia/Taipei")) shouldBe
      ZoneId.of("Asia/Taipei")
  }

  test("the off switch, ?season= and the own-logo guard decide before the date is read") {
    def noDate: LocalDate = throw new IllegalStateException("the date was read")
    val on: Configuration = Configuration("seasonal-logos.enabled" -> true)
    SeasonalTheme.forRequest(noDate)(using
      FakeRequest("GET", "/"),
      Configuration("seasonal-logos.enabled" -> false)
    ) shouldBe None
    SeasonalTheme.forRequest(noDate)(using FakeRequest("GET", "/?season=none"), on) shouldBe None
    SeasonalTheme.forLogo("sidewalk-logo2.png", noDate)(using FakeRequest("GET", "/"), on) shouldBe None
  }
}
