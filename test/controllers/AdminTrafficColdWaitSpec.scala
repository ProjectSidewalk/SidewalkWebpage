package controllers

import models.api.ApiError
import models.user.Role
import org.apache.pekko.stream.Materializer
import org.scalatestplus.play.guice.GuiceOneAppPerSuite
import play.api.Application
import play.api.inject.bind
import play.api.inject.guice.GuiceApplicationBuilder
import play.api.mvc.{Cookie, Result}
import play.api.test.FakeRequest
import play.api.test.Helpers.*
import service.{ConfigService, CurrentCityTraffic, TrafficService, TrafficSnapshot}
import util.{AnonSession, RoleSession, SidewalkSpec}

import scala.concurrent.Future
import scala.concurrent.duration.FiniteDuration

/**
 * The GA traffic endpoints while Google hasn't answered yet (#6204): GET /adminapi/cityTraffic (Owner) and
 * GET /adminapi/traffic (Admin).
 *
 * A fetch can outlast Apache's 60 s proxy timeout, so each endpoint waits a bounded time and then answers `503` +
 * `Retry-After`. The traffic service is swapped for one with no answer to give, so nothing here asks Google.
 *
 * Requires a Postgres+PostGIS database (via DATABASE_URL / DATABASE_USER / DATABASE_PASSWORD env).
 */
class AdminTrafficColdWaitSpec extends SidewalkSpec with RoleSession with GuiceOneAppPerSuite with AnonSession {

  /** Never has traffic to give: "not ready yet" while `configured`, "none here" otherwise. Keeps the waits asked. */
  private object NoAnswerYet extends TrafficService {
    @volatile var configured: Boolean                = true
    @volatile var waits: Seq[Option[FiniteDuration]] = Nil

    def getCityTraffic(coldWait: Option[FiniteDuration]): Future[Option[TrafficSnapshot]] = {
      waits :+= coldWait
      Future.successful(None)
    }
    def getCurrentCityTraffic(coldWait: Option[FiniteDuration]): Future[Option[CurrentCityTraffic]] = {
      waits :+= coldWait
      Future.successful(None)
    }
    def cityTrafficConfigured: Boolean        = configured
    def currentCityTrafficConfigured: Boolean = configured
  }

  override def fakeApplication(): Application =
    GuiceApplicationBuilder()
      .disable[modules.ActorModule]
      // AnonSession mints one session per call and the limiter is per-IP; every suite in a run shares loopback.
      .configure("rate-limit.anon-signup.enabled" -> false)
      .overrides(bind[TrafficService].toInstance(NoAnswerYet))
      .build()

  given mat: Materializer = app.materializer

  private lazy val endpoints: Seq[(String, Seq[Cookie])] = Seq(
    "/adminapi/cityTraffic" -> sessionAs(Role.Owner),
    "/adminapi/traffic"     -> sessionAs(Role.Administrator)
  )

  private def get(path: String, cookies: Seq[Cookie]): Future[Result] =
    route(app, FakeRequest(GET, path).withCookies(cookies*)).get

  "The GA traffic endpoints" should {
    "answer 503 + Retry-After while the fetch is still running, having waited no longer than the proxy allows" in {
      endpoints.foreach { case (path, cookies) =>
        withClue(s"$path: ") {
          NoAnswerYet.waits = Nil
          val resp = get(path, cookies)
          status(resp) mustBe SERVICE_UNAVAILABLE
          header(RETRY_AFTER, resp) mustBe Some(ApiError.StillComputingRetryAfterSeconds.toString)
          (contentAsJson(resp) \ "code").as[String] mustBe "STILL_COMPUTING"
          NoAnswerYet.waits mustBe Seq(Some(ConfigService.CrossCityColdWait))
        }
      }
    }

    "still say traffic is unavailable, not that it is loading, where GA isn't set up" in {
      NoAnswerYet.configured = false
      try
        endpoints.foreach { case (path, cookies) =>
          withClue(s"$path: ") {
            val resp = get(path, cookies)
            status(resp) mustBe OK
            (contentAsJson(resp) \ "available").as[Boolean] mustBe false
          }
        }
      finally NoAnswerYet.configured = true
    }
  }
}
