package models.utils

import models.user.SidewalkUserTable
import models.utils.MyPostgresProfile.api.given
import slick.dbio.DBIO
import org.scalatestplus.play.guice.GuiceOneAppPerSuite
import play.api.Application
import play.api.inject.guice.GuiceApplicationBuilder
import util.{RolledBackDb, SidewalkSpec}

import java.time.{OffsetDateTime, ZoneOffset}

/**
 * Integration tests for the v3 API analytics query methods on WebpageActivityTable.
 *
 * These tests run the SQL against the live Postgres+PostGIS database (empty or seeded) and verify
 * that the queries execute without error and return the correct types. The dev DB may have no matching
 * rows in webpage_activity for v3 API paths, so we accept empty sequences — the goal is to exercise
 * the query code paths and confirm SPLIT_PART / REGEXP_MATCH syntax is accepted by the DB.
 *
 * Requires a Postgres+PostGIS database (via DATABASE_URL / DATABASE_USER / DATABASE_PASSWORD env).
 */
class WebpageActivityAnalyticsSpec extends SidewalkSpec with RolledBackDb with GuiceOneAppPerSuite {

  override def fakeApplication(): Application =
    GuiceApplicationBuilder()
      .disable[modules.ActorModule]
      .build()

  private lazy val table: WebpageActivityTable = app.injector.instanceOf[WebpageActivityTable]

  "WebpageActivityTable.getApiEndpointCounts" should {
    "execute without error and return a Seq[ApiEndpointCount] for external calls only (last 30 days)" in {
      val results = run(table.getApiEndpointCounts(externalOnly = true, days = 30))
      results mustBe a[Seq[?]]
      // All entries must have non-empty endpoint strings and non-negative counts.
      results.foreach { row =>
        row.endpoint must not be empty
        row.count must be >= 0L
      }
    }

    "execute without error when counting every source (all time)" in {
      val results = run(table.getApiEndpointCounts(externalOnly = false, days = 0))
      results mustBe a[Seq[?]]
    }
  }

  "WebpageActivityTable.getApiUniqueIpCount" should {
    "return a non-negative Long" in {
      val count = run(table.getApiUniqueIpCount(externalOnly = true, days = 30))
      count must be >= 0L
    }
  }

  // The admin API Analytics page has a column per source, so no other source tag may appear.
  private val validSources = ApiSource.all.toSet

  "WebpageActivityTable.getApiEndpointCountsBySource" should {
    "execute and tag every row with a known source and non-negative count" in {
      val results = run(table.getApiEndpointCountsBySource(days = 0))
      results mustBe a[Seq[?]]
      results.foreach { row =>
        row.endpoint must not be empty
        validSources must contain(row.source)
        row.count must be >= 0L
      }
    }
  }

  "WebpageActivityTable.getApiDailyCountsBySource" should {
    "execute, tag every row with a known source, and return dates in ascending order" in {
      val results = run(table.getApiDailyCountsBySource(days = 90))
      results mustBe a[Seq[?]]
      results.foreach(row => validSources must contain(row.source))
      val dates = results.map(_.date)
      dates mustBe dates.sorted
    }
  }

  "WebpageActivityTable.getApiFormatCountsBySource" should {
    "execute and tag every row with a known source" in {
      val results = run(table.getApiFormatCountsBySource(days = 30))
      results mustBe a[Seq[?]]
      results.foreach { row =>
        row.format must not be empty
        validSources must contain(row.source)
      }
    }
  }

  "WebpageActivityTable.getApiUniqueIpCountsBySource" should {
    "execute, return at most one row per source, with non-negative distinct counts" in {
      val results = run(table.getApiUniqueIpCountsBySource(days = 0))
      results mustBe a[Seq[?]]
      results.foreach { row =>
        validSources must contain(row.source)
        row.uniqueIps must be >= 0L
      }
      results.map(_.source).distinct.size mustBe results.size // No duplicate source rows.
    }
  }

  "The source of an API call" should {
    // An endpoint no real row names, so the counts below only see the rows this test adds.
    val endpoint = "/v3/api/zzSourceSpec"
    val browser  = "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0 Safari/537.36"

    def call(
        query: String = "",
        userAgent: Option[String] = Some(browser),
        site: Option[FetchSite] = None,
        mode: Option[FetchMode] = None,
        originHost: Option[String] = None
    ) = WebpageActivity(
      0,
      None,
      IpAddress("10.0.0.2"),
      s"GET $endpoint$query",
      OffsetDateTime.now,
      userAgent,
      site,
      mode,
      originHost
    )
    val sameOrigin = Some(FetchSite.SameOrigin)
    val sameSite   = Some(FetchSite.SameSite)
    val cors       = Some(FetchMode.Cors)

    // Another city's host on this stage, read from the same config the query reads.
    lazy val cityHost = {
      val stage = app.configuration.get[String]("environment-type")
      ApiCaller.hostOf(app.configuration.get[String](s"city-params.landing-page-url.$stage.seattle-wa"))
    }

    lazy val calls = Seq(
      // From outside: two scripts, a person opening the URL, a docs download button, another website, an old row, and
      // another university site, which a browser calls same-site because it shares our domain.
      call(userAgent = Some("python-requests/2.31")),
      call(userAgent = Some("Mozilla/5.0 (Windows NT 10.0; en-US) PowerShell/7.6.11")),
      call(site = sameOrigin, mode = Some(FetchMode.Navigate)),
      call("?filetype=csv&utm_source=docsDownload", site = sameOrigin, mode = cors),
      call(site = Some(FetchSite.CrossSite), mode = cors, originHost = Some("maps.example.org")),
      call(userAgent = None),
      call(site = sameSite, mode = cors, originHost = Some("courses.cs.washington.edu")),
      // Ours: this city's page, another city's page, and a script of our own that tags itself.
      call(site = sameOrigin, mode = cors),
      call(site = sameSite, mode = cors, originHost = cityHost),
      call("?utm_source=team", userAgent = Some("python-requests/2.31")),
      // A docs preview, a crawler that says it is one, and a script that gives a browser's name but sends none of a
      // browser's headers.
      call("?utm_source=apiDocs", site = sameOrigin, mode = cors),
      call(userAgent = Some("Mozilla/5.0 (compatible; Googlebot/2.1; +http://www.google.com/bot.html)")),
      call()
    )

    "follow what the request said about its caller" in {
      val (bySource, externalOnly, everySource, stored) = runRolledBack(for {
        _        <- DBIO.sequence(calls.map(table.insert))
        split    <- table.getApiEndpointCountsBySource(days = 30)
        external <- table.getApiEndpointCounts(externalOnly = true, days = 30)
        all      <- table.getApiEndpointCounts(externalOnly = false, days = 30)
        rows     <- table.activities
          .filter(a => a.activity === s"GET $endpoint" && a.originHost === "maps.example.org")
          .result
      } yield (split, external, all, rows))

      bySource.filter(_.endpoint == endpoint).map(row => row.source -> row.count).toMap mustBe Map(
        ApiSource.External -> 7L,
        ApiSource.OwnPages -> 3L,
        ApiSource.ApiDocs  -> 1L,
        ApiSource.Crawler  -> 2L
      )
      externalOnly.find(_.endpoint == endpoint).map(_.count) mustBe Some(7L)
      everySource.find(_.endpoint == endpoint).map(_.count) mustBe Some(13L)
      stored.map(row => (row.userAgent, row.fetchSite, row.fetchMode)) mustBe Seq(
        (Some(browser), Some(FetchSite.CrossSite), cors)
      )
    }
  }

  "The sign-up and sign-in queries" should {
    // A day no real row falls on, so the per-day counts below only see the rows this test adds.
    val day  = OffsetDateTime.of(2001, 1, 1, 12, 0, 0, 0, ZoneOffset.UTC)
    val user = Some(SidewalkUserTable.aiUserId)
    val rows = Seq(
      WebpageActivity(0, user, IpAddress("10.0.0.1"), "SignUp", day),
      WebpageActivity(0, user, IpAddress("10.0.0.1"), "AnonAutoSignUp_url=\"/explore\"", day),
      WebpageActivity(0, user, IpAddress("10.0.0.1"), "SignInSuccess_Email=\"a@b.c\"", day),
      WebpageActivity(0, user, IpAddress("10.0.0.1"), "SignInFailed_Email=\"a@b.c\"_Reason=\"invalid credentials\"",
        day),
      WebpageActivity(0, None, IpAddress("10.0.0.1"), "SignUp", day),
      WebpageActivity(0, None, IpAddress("10.0.0.1"), "AnonAutoSignUp_url=\"/\"", day)
    )

    "count the logged activity strings and skip rows with no user" in {
      val (signInsBefore, signUps, signInsAfter, byDate) = runRolledBack(for {
        before <- table.getSignInTimesAndCounts
        _      <- DBIO.sequence(rows.map(table.insert))
        ups    <- table.getSignUpTimes
        after  <- table.getSignInTimesAndCounts
        daily  <- table.getSignInCountsByDate
      } yield (before.toMap, ups.toMap, after.toMap, daily.filter(_.day.toLocalDate == day.toLocalDate)))

      val aiUser = SidewalkUserTable.aiUserId
      signUps.get(aiUser).flatten mustBe defined
      // Only the successful sign-in counts for the Users tab.
      signInsAfter(aiUser)._1 - signInsBefore.get(aiUser).map(_._1).getOrElse(0) mustBe 1
      byDate.map(c => c.isAnonymous -> c.count).toMap mustBe Map(true -> 1, false -> 1)
    }
  }

  "WebpageActivityTable's label view counts (#6260)" should {
    // Higher than any real label id, so no row already in the DB can match.
    val labelId = 200000007
    val day     = OffsetDateTime.of(2026, 12, 1, 12, 0, 0, 0, ZoneOffset.UTC)

    def row(activity: String, ip: String = "10.0.0.1", at: OffsetDateTime = day) =
      table.insert(WebpageActivity(0, None, IpAddress(ip), activity, at))

    "count one view per IP address per day, from any page" in {
      val open  = s"LabelDetail_Show_labelId=${labelId}_source"
      val views = runRolledBack(for {
        _ <- row(s"$open=SharedLabel")
        _ <- row(s"$open=SharedLabel", at = day.plusMinutes(5)) // A reload.
        _ <- row(s"$open=LabelMap")                             // The same visitor, on another page.
        _ <- row(s"$open=SharedLabel", at = day.plusDays(2))    // Back another day.
        _ <- row(s"$open=GalleryExpanded", ip = "10.0.0.2")     // Someone else.
        _ <- row(s"LabelDetail_Show_labelId=${labelId}1_source=LabelMap", ip = "10.0.0.3") // Another label.
        _     <- row(s"Visit_SharedLabel=$labelId", ip = "10.0.0.4") // A page load that never ran the card.
        count <- table.countLabelViews(labelId)
      } yield count)
      views mustBe 3
    }

    "count every page load, story links included, but not another label's" in {
      val loads = runRolledBack(for {
        _     <- row(s"Visit_SharedLabel=$labelId")
        _     <- row(s"Visit_SharedLabel=$labelId")
        _     <- row(s"Visit_SharedLabel=${labelId}_storyId=3")
        _     <- row(s"Visit_SharedLabel=${labelId}1")
        count <- table.countSharePageLoads(labelId)
      } yield count)
      loads mustBe 3
    }

    "find views through the index, since crawlers load share pages all day" in {
      val plan = runRolledBack(for {
        _     <- sqlu"SET LOCAL enable_seqscan = off"
        lines <- sql"EXPLAIN #${table.countLabelViewsSql(labelId)}".as[String]
      } yield lines.mkString("\n"))
      plan must include("webpage_activity_card_open_label_id_idx")
    }
  }
}
