package controllers

import models.api.ApiError
import models.user.Role
import org.apache.pekko.stream.Materializer
import org.scalatest.Assertion
import org.scalatestplus.play.guice.GuiceOneAppPerSuite
import play.api.Application
import play.api.cache.AsyncCacheApi
import play.api.inject.bind
import play.api.inject.guice.GuiceApplicationBuilder
import play.api.libs.json.{JsArray, JsNull, JsObject, JsValue}
import play.api.mvc.{Cookie, Result}
import play.api.test.FakeRequest
import play.api.test.Helpers.*
import service.{
  ConfigService,
  CrossCityNewContributors,
  NewContributor,
  NewContributorCity,
  NewContributorWindow,
  SwrCache
}
import util.{AnonSession, ColdSwrCache, RoleSession, SidewalkSpec}

import java.time.{OffsetDateTime, ZoneOffset}
import scala.concurrent.duration.DurationInt
import scala.concurrent.{Await, Future}

/**
 * The Across Cities endpoint, `GET /adminapi/cityScorecards` (#4329), on a warm and on a cold cross-city cache.
 *
 * On a cold JVM its fan-outs can outlast Apache's 60 s proxy timeout (#5432), so a read the page needs that hasn't
 * finished in time answers `503` + `Retry-After` with a `STILL_COMPUTING` body. The cache is swapped for one that
 * reports chosen keys as cold, so no fan-out runs for them and the assertions don't depend on database speed.
 *
 * Requires a Postgres+PostGIS database (via DATABASE_URL / DATABASE_USER / DATABASE_PASSWORD env).
 */
class AdminCityScorecardsSpec extends SidewalkSpec with RoleSession with GuiceOneAppPerSuite with AnonSession {

  override def fakeApplication(): Application =
    GuiceApplicationBuilder()
      .disable[modules.ActorModule]
      // AnonSession mints one session per call and the limiter is per-IP; every suite in a run shares loopback.
      .configure("rate-limit.anon-signup.enabled" -> false)
      .overrides(bind[SwrCache].to[ColdSwrCache])
      .build()

  given mat: Materializer = app.materializer

  private lazy val cache                     = app.injector.instanceOf[SwrCache].asInstanceOf[ColdSwrCache]
  private lazy val ownerCookies: Seq[Cookie] = sessionAs(Role.Owner)

  /** The cache keys of the reads the page cannot render without, plus the two it can render without. */
  private val requiredKeys = Seq(
    "getCityScorecards", "getCrossCityWeeklyTrend_all", "getCrossCityDailyTrend_30", "getCrossCityActivitySummary",
    "getCrossCityStoryStats"
  )
  private val labelingSpeedKey     = "getCrossCityLabelingSpeed"
  private val contributorCountsKey = "getCrossCityContributorCounts"
  private val newContributorsKey   = "getCrossCityNewContributors"

  private def get(cookies: Seq[Cookie] = ownerCookies): Future[Result] =
    route(app, FakeRequest(GET, "/adminapi/cityScorecards").withCookies(cookies*)).get

  /** Runs `body` with exactly `keys` still computing, then puts the cache back to all-cold for the next test. */
  private def withCold(keys: String*)(body: => Assertion): Assertion = {
    cache.isCold = keys.toSet.contains
    try body
    finally cache.isCold = _ => true
  }

  /** The whole still-computing contract, in one place so each cold case is held to the same one. */
  private def mustBeStillComputing(resp: Future[Result]): Assertion = {
    status(resp) mustBe SERVICE_UNAVAILABLE
    header(RETRY_AFTER, resp) mustBe Some(ApiError.StillComputingRetryAfterSeconds.toString)
    contentType(resp) mustBe Some(ApiError.ContentType)
    val json = contentAsJson(resp)
    (json \ "code").as[String] mustBe "STILL_COMPUTING"
    (json \ "status").as[Int] mustBe SERVICE_UNAVAILABLE
    (json \ "detail").as[String] must include("Retry-After")
  }

  /** The parts of a full answer the page cannot render without. */
  private def mustBeFullAnswer(json: JsValue): Assertion = {
    (json \ "cities").asOpt[JsArray] must not be empty
    (json \ "stories").asOpt[JsArray] must not be empty
    (json \ "summary").asOpt[JsObject] must not be empty
    (json \ "window_summary").asOpt[JsObject] must not be empty
    (json \ "over_time_all_time").asOpt[JsArray] must not be empty
    (json \ "over_time_daily").as[JsArray].value.size mustBe 30
    // The header shows people's counts with AI's beside them (#6092), so each total comes with its AI part.
    (json \ "summary" \ "ai_labels").as[Int] must be <= (json \ "summary" \ "total_labels").as[Int]
    (json \ "summary" \ "ai_validations").as[Int] must be <= (json \ "summary" \ "total_validations").as[Int]
  }

  "GET /adminapi/cityScorecards" should {
    "redirect an unauthenticated request rather than serve it (route wired, Owner gate intact)" in {
      val resp = route(app, FakeRequest(GET, "/adminapi/cityScorecards")).get
      status(resp) must (be >= 300 and be < 400)
    }

    "answer 503 + Retry-After when every cross-city read is still computing" in {
      mustBeStillComputing(get())
    }

    "answer 503 when any one read the page needs is still computing" in {
      requiredKeys.foreach { key => withCold(key)(withClue(s"$key cold: ")(mustBeStillComputing(get()))) }
    }

    "serve the page without labeling speeds when only that read is still computing" in {
      withCold(labelingSpeedKey) {
        val resp = get()
        status(resp) mustBe OK
        val json = contentAsJson(resp)
        mustBeFullAnswer(json)
        (json \ "cities")
          .as[JsArray]
          .value
          .forall(city => (city \ "seconds_per_100m").toOption.forall(_ == JsNull)) mustBe
          true
      }
    }

    "serve the page without the deduped user counts when only that read is still computing" in {
      withCold(contributorCountsKey) {
        val resp = get()
        status(resp) mustBe OK
        val json = contentAsJson(resp)
        mustBeFullAnswer(json)
        (json \ "summary" \ "total_users").toOption.forall(_ == JsNull) mustBe true
      }
    }

    "send the planted new contributors, every field named as the page reads it" in {
      val asOf = OffsetDateTime.of(2026, 12, 16, 12, 0, 0, 0, ZoneOffset.UTC)
      val ann  = NewContributor(
        userId = "u-ann",
        username = "ann <b>",
        role = "Owner",
        signedUpAt = None,
        firstVisitAt = asOf.minusDays(9),
        firstAt = asOf.minusDays(3),
        labels = 40,
        validations = 12,
        cities = Seq(
          NewContributorCity("seattle-wa", 30, 10, asOf.minusDays(3)),
          NewContributorCity("not-a-configured-city", 10, 2, asOf.minusDays(2))
        )
      )
      val planted =
        CrossCityNewContributors(asOf, NewContributorWindow(Seq.empty, 0), NewContributorWindow(Seq(ann), 31))
      Await.result(cache.put(newContributorsKey, planted, ConfigService.CrossCityMaxAge), 10.seconds)
      // Taken out again afterwards, so the cases after this one run the real read instead of being served the fixture.
      try
        withCold() {
          val resp = get()
          status(resp) mustBe OK
          val nc = contentAsJson(resp) \ "new_contributors"
          OffsetDateTime.parse((nc \ "as_of").as[String]).isEqual(asOf) mustBe true
          (nc \ "past_7_days" \ "total").as[Int] mustBe 0
          (nc \ "past_7_days" \ "contributors").as[JsArray].value mustBe empty
          (nc \ "past_30_days" \ "total").as[Int] mustBe 31
          val person = (nc \ "past_30_days" \ "contributors").as[JsArray].value.head
          (person \ "user_id").as[String] mustBe "u-ann"
          (person \ "username").as[String] mustBe "ann <b>"
          (person \ "role").as[String] mustBe "Owner"
          (person \ "signed_up_at").get mustBe JsNull
          OffsetDateTime.parse((person \ "first_visit_at").as[String]).isEqual(asOf.minusDays(9)) mustBe true
          OffsetDateTime.parse((person \ "first_contribution_at").as[String]).isEqual(asOf.minusDays(3)) mustBe true
          (person \ "labels").as[Int] mustBe 40
          (person \ "validations").as[Int] mustBe 12
          val cities = (person \ "cities").as[JsArray].value
          cities.map(c => (c \ "city_id").as[String]) mustBe Seq("seattle-wa", "not-a-configured-city")
          // A configured city carries its name and URL from config, whether or not its scorecard loaded.
          (cities.head \ "city_name").as[String] must not be "seattle-wa"
          (cities.head \ "url").as[String] must startWith("http")
          (cities.head \ "labels").as[Int] mustBe 30
          (cities.head \ "validations").as[Int] mustBe 10
          OffsetDateTime
            .parse((cities.head \ "first_contribution_at").as[String])
            .isEqual(asOf.minusDays(3)) mustBe true
          // An unknown city falls back to its id and no link, rather than dropping the person's work there.
          (cities(1) \ "city_name").as[String] mustBe "not-a-configured-city"
          (cities(1) \ "url").get mustBe JsNull
        }
      finally { Await.result(app.injector.instanceOf[AsyncCacheApi].remove(newContributorsKey), 10.seconds): Unit }
    }

    "send new_contributors as null, and the rest of the page, while that read is still computing" in {
      withCold(newContributorsKey) {
        val resp = get()
        status(resp) mustBe OK
        val json = contentAsJson(resp)
        mustBeFullAnswer(json)
        (json \ "new_contributors").get mustBe JsNull
      }
    }

    "serve the full page as Owner on a warm cache, and again from the cache" in {
      withCold() {
        val first = get()
        status(first) mustBe OK
        mustBeFullAnswer(contentAsJson(first))

        val second = get()
        status(second) mustBe OK
        mustBeFullAnswer(contentAsJson(second))
        // The fixture an earlier case planted is gone, so this is the real read's answer (or null while it computes).
        contentAsString(second) must not include "u-ann"
      }
    }
  }
}
