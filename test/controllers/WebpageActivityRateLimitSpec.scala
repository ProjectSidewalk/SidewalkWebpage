package controllers

import models.utils.MyPostgresProfile.api.given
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
import util.{RolledBackDb, SidewalkSpec, SignedUpAccounts}

import scala.concurrent.Future

/**
 * Functional tests for the rate limit on `POST /userapi/logWebpageActivity`.
 *
 * The route is open to everyone and each accepted request is a row in `webpage_activity`, so the property under
 * test is that past the budget nothing is written. The limit is switched on here by name: a deployment can turn
 * rate limiting off globally (`RATE_LIMIT_ENABLED=false`), and a suite that inherited that would pass without ever
 * seeing a 429.
 *
 * The budget is [[MaxEvents]] per minute so a test can spend it in a few requests. It is keyed by user when the
 * request has a session and by IP only when it has none, and each test here signs up its own account, so only the
 * sessionless test touches the budget of the loopback address every request in the run shares.
 */
// Mixin order matters: GuiceOneAppPerSuite must be rightmost so its run() wraps BeforeAndAfterAll's.
class WebpageActivityRateLimitSpec
    extends SidewalkSpec
    with RolledBackDb
    with SignedUpAccounts
    with Eventually
    with GuiceOneAppPerSuite {

  /** Events allowed per caller per minute in this suite. */
  private val MaxEvents = 3

  override def fakeApplication(): Application =
    GuiceApplicationBuilder()
      .disable[modules.ActorModule]
      .configure(
        "rate-limit.signup.enabled"                  -> false,
        "rate-limit.webpage-activity.enabled"        -> true,
        "rate-limit.webpage-activity.max-attempts"   -> MaxEvents,
        "rate-limit.webpage-activity.window-seconds" -> 60
      )
      .build()

  given PatienceConfig = PatienceConfig(timeout = Span(10, Seconds), interval = Span(100, Millis))

  /** Tags the rows this suite writes for sessionless requests, which no account's cleanup would catch. */
  private val marker = s"WebpageActivityRateLimitSpec_${System.nanoTime()}_"

  override def afterAll(): Unit = {
    try { val _ = run(sqlu"DELETE FROM webpage_activity WHERE activity LIKE ${marker + "%"}") }
    finally super.afterAll()
  }

  private def log(activity: String, session: Seq[Cookie] = Seq.empty): Future[Result] =
    route(
      app,
      FakeRequest(POST, "/userapi/logWebpageActivity")
        .withCookies(session*)
        .withHeaders(CONTENT_TYPE -> "application/json")
        .withBody(Json.stringify(JsString(activity)))
        .withCSRFToken
    ).get

  private def rowsOf(activity: String): Int =
    run(sql"SELECT count(*) FROM webpage_activity WHERE activity = $activity".as[Int]).head

  "POST /userapi/logWebpageActivity" should {
    "429 with Retry-After past the user's budget, and write nothing for the refused event" in {
      val (_, _, session) = signUpFreshUser()
      for (i <- 1 to MaxEvents) status(log(s"${marker}within_$i", session)) mustBe OK

      val refusedActivity = marker + "refused"
      val refused         = log(refusedActivity, session)
      status(refused) mustBe TOO_MANY_REQUESTS
      header(RETRY_AFTER, refused).value.toLong must (be >= 1L and be <= 60L)

      // Inserts are fire-and-forget, so wait for the last accepted one before reading an absence.
      eventually(rowsOf(s"${marker}within_$MaxEvents") mustBe 1)
      rowsOf(refusedActivity) mustBe 0
    }

    "charge refused strings too, so over-long ones can't be sent for free" in {
      val (_, _, session) = signUpFreshUser()
      val tooLong         = marker + "x" * UserController.ActivityMaxChars
      for (_ <- 1 to MaxEvents) status(log(tooLong, session)) mustBe BAD_REQUEST
      status(log(tooLong, session)) mustBe TOO_MANY_REQUESTS
    }

    "budget one user at a time, so volunteers behind one address don't share a limit" in {
      val (_, _, exhausted) = signUpFreshUser()
      for (i <- 1 to MaxEvents) status(log(s"${marker}busy_$i", exhausted)) mustBe OK
      status(log(marker + "busy_over", exhausted)) mustBe TOO_MANY_REQUESTS

      val (_, _, bystander) = signUpFreshUser()
      status(log(marker + "bystander", bystander)) mustBe OK
    }

    "budget a visitor with no session by address, without touching signed-in users on the same address" in {
      for (i <- 1 to MaxEvents) status(log(s"${marker}sessionless_$i")) mustBe OK
      val refused = log(marker + "sessionless_over")
      status(refused) mustBe TOO_MANY_REQUESTS
      header(RETRY_AFTER, refused) mustBe defined

      val (_, _, session) = signUpFreshUser()
      status(log(marker + "signed_in", session)) mustBe OK
    }
  }

  "POST /changeLanguage" should {
    "spend the same budget, and past it still change the language but write no row (#6163)" in {
      val (_, _, session) = signUpFreshUser()
      for (i <- 1 to MaxEvents) status(log(s"${marker}language_$i", session)) mustBe OK

      val tag      = marker + "language_refused"
      val form     = Seq("url" -> "/explore", "language" -> "es", "clickLocation" -> tag)
      val switched = route(
        app,
        FakeRequest(POST, "/changeLanguage").withCookies(session*).withFormUrlEncodedBody(form*).withCSRFToken
      ).get
      status(switched) mustBe SEE_OTHER
      cookies(switched).find(_.name.endsWith("PLAY_LANG")).map(_.value) mustBe Some("es")

      eventually(rowsOf(s"${marker}language_$MaxEvents") mustBe 1)
      run(sql"SELECT count(*) FROM webpage_activity WHERE activity LIKE ${s"%$tag%"}".as[Int]).head mustBe 0
    }
  }
}
