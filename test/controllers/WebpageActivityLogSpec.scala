package controllers

import models.utils.MyPostgresProfile.api.given
import org.scalatest.BeforeAndAfterAll
import org.scalatest.concurrent.Eventually
import org.scalatest.time.{Millis, Seconds, Span}
import org.scalatestplus.play.guice.GuiceOneAppPerSuite
import play.api.Application
import play.api.inject.guice.GuiceApplicationBuilder
import play.api.libs.json.{JsString, Json}
import play.api.mvc.{Cookie, Result}
import play.api.test.CSRFTokenHelper.*
import play.api.test.FakeRequest
import play.api.test.Helpers.*
import util.{AnonSession, RolledBackDb, SidewalkSpec, SignedUpAccounts}

import scala.concurrent.Future

/**
 * What `POST /userapi/logWebpageActivity` will store: a JSON string of at most 1000 characters, in a body of at most
 * 8 KiB, from anyone. The route is open to visitors with no session and every accepted request is a row in
 * `webpage_activity`, so each bound is asserted against the table as well as the status. The per-caller rate limit
 * is `WebpageActivityRateLimitSpec`'s and is off here.
 */
// Mixin order matters: GuiceOneAppPerSuite must be rightmost so its run() wraps BeforeAndAfterAll's.
class WebpageActivityLogSpec
    extends SidewalkSpec
    with BeforeAndAfterAll
    with RolledBackDb
    with AnonSession
    with SignedUpAccounts
    with Eventually
    with GuiceOneAppPerSuite {

  override def fakeApplication(): Application =
    GuiceApplicationBuilder()
      .disable[modules.ActorModule]
      .configure(
        "rate-limit.anon-signup.enabled"      -> false,
        "rate-limit.webpage-activity.enabled" -> false
      )
      .build()

  given PatienceConfig = PatienceConfig(timeout = Span(10, Seconds), interval = Span(100, Millis))

  /** Tags the activity rows this suite writes, so `afterAll` can remove exactly those. */
  private val marker = s"WebpageActivityLogSpec_${System.nanoTime()}_"

  override def afterAll(): Unit = {
    try { val _ = run(sqlu"DELETE FROM webpage_activity WHERE activity LIKE ${marker + "%"}") }
    finally super.afterAll()
  }

  /** Posts a raw JSON body, so its size on the wire is exactly the string's. */
  private def post(body: String, session: Seq[Cookie] = Seq.empty): Future[Result] =
    route(
      app,
      FakeRequest(POST, "/userapi/logWebpageActivity")
        .withCookies(session*)
        .withHeaders(CONTENT_TYPE -> "application/json")
        .withBody(body)
        .withCSRFToken
    ).get

  private def log(activity: String, session: Seq[Cookie] = Seq.empty): Future[Result] =
    post(Json.stringify(JsString(activity)), session)

  private def rowsOf(activity: String): Int =
    run(sql"SELECT count(*) FROM webpage_activity WHERE activity = $activity".as[Int]).head

  "POST /userapi/logWebpageActivity" should {
    "413 a body over 8 KiB, session or not" in {
      status(log(marker + "x" * (9 * 1024))) mustBe REQUEST_ENTITY_TOO_LARGE
      status(log(marker + "x" * (9 * 1024), freshAnonSession())) mustBe REQUEST_ENTITY_TOO_LARGE
    }

    "store an activity of exactly 1000 characters" in {
      val activity = (marker + "exact_").padTo(UserController.ActivityMaxChars, 'x')
      status(log(activity, freshAnonSession())) mustBe OK
      eventually(rowsOf(activity) mustBe 1)
    }

    "400 an activity of 1001 characters and store nothing, rather than a clipped event" in {
      val activity = (marker + "long_").padTo(UserController.ActivityMaxChars + 1, 'x')
      status(log(activity, freshAnonSession())) mustBe BAD_REQUEST

      // The insert is fire-and-forget, so give a wrongly accepted one time to land before looking.
      val accepted = marker + "after_long"
      status(log(accepted)) mustBe OK
      eventually(rowsOf(accepted) mustBe 1)
      run(sql"SELECT count(*) FROM webpage_activity WHERE activity LIKE ${marker + "long_%"}".as[Int]).head mustBe 0
    }

    "400 a body that is not a JSON string" in {
      status(post("""{"activity":"Visit"}""")) mustBe BAD_REQUEST
    }

    "still log for a visitor with no session (#4643)" in {
      val activity = marker + "sessionless"
      status(log(activity)) mustBe OK
      eventually(rowsOf(activity) mustBe 1)
    }
  }
}
