package filters

import models.utils.MyPostgresProfile.api.given
import org.scalatest.concurrent.Eventually
import org.scalatest.time.{Millis, Seconds, Span}
import org.scalatestplus.play.guice.GuiceOneAppPerSuite
import play.api.Application
import play.api.inject.guice.GuiceApplicationBuilder
import play.api.mvc.Cookie
import play.api.test.FakeRequest
import play.api.test.Helpers.*
import util.{RolledBackDb, SidewalkSpec, SignedUpAccounts}

/**
 * Which calls [[ApiRequestLogFilter]] writes to `webpage_activity`: every call to a real `/v3/api/` route, whatever
 * it answers, with the caller's user ID when they're signed in. Each call leaves exactly one row.
 */
// Mixin order matters: GuiceOneAppPerSuite must be rightmost so its run() wraps the afterAll cleanups.
class ApiRequestLogFilterSpec
    extends SidewalkSpec
    with RolledBackDb
    with SignedUpAccounts
    with Eventually
    with GuiceOneAppPerSuite {

  override def fakeApplication(): Application =
    GuiceApplicationBuilder().disable[modules.ActorModule].configure("rate-limit.enabled" -> false).build()

  given PatienceConfig = PatienceConfig(timeout = Span(10, Seconds), interval = Span(100, Millis))

  /** Tags the URLs this suite calls, so its rows can be found and removed. Endpoints ignore unknown parameters. */
  private val marker = s"ApiRequestLogFilterSpec_${System.nanoTime()}_"

  override def afterAll(): Unit = {
    try { val _ = run(sqlu"DELETE FROM webpage_activity WHERE activity LIKE ${"%" + marker + "%"}") }
    finally super.afterAll()
  }

  /** @return The status of a GET with this suite's tag added to the URL, and the row text it's logged under. */
  private def get(path: String, name: String, session: Seq[Cookie] = Seq.empty): (Int, String) = {
    val url = s"$path${if (path.contains('?')) "&" else "?"}spec=$marker$name"
    (status(route(app, FakeRequest(GET, url).withCookies(session*)).get), s"GET $url")
  }

  /** @return The user ID of each row stored for the call, None for a caller with no session. */
  private def rowsFor(activity: String): Seq[Option[String]] =
    run(sql"SELECT user_id FROM webpage_activity WHERE activity = $activity".as[Option[String]])

  "ApiRequestLogFilter" should {
    "log a call with no session once, with no user ID" in {
      val (code, activity) = get("/v3/api/labelTypes", "anon")
      code mustBe OK
      eventually(rowsFor(activity) mustBe Seq(None))
    }

    "log a signed-in caller's user ID" in {
      val (userId, _, session) = signUpFreshUser()
      val (code, activity)     = get("/v3/api/labelTypes", "signedIn", session)
      code mustBe OK
      eventually(rowsFor(activity) mustBe Seq(Some(userId)))
    }

    "log a call the endpoint turns down" in {
      val (code, activity) = get("/v3/api/labelEdits?editTimestamp=not-a-date", "badRequest")
      code mustBe BAD_REQUEST
      eventually(rowsFor(activity) mustBe Seq(None))
    }

    "not log a path under /v3/api/ that matches no route, or a page outside the API" in {
      val (missingCode, missing) = get("/v3/api/notAnEndpoint", "noRoute")
      val (docsCode, docs)       = get("/v3/api-docs/labelTypes", "docsPage")
      missingCode mustBe NOT_FOUND
      docsCode mustBe OK

      // The write happens after the response, so let a logged call land before checking that these weren't.
      val (_, logged) = get("/v3/api/labelTypes", "afterUnlogged")
      eventually(rowsFor(logged) must have size 1)
      rowsFor(missing) mustBe empty
      rowsFor(docs) mustBe empty
    }
  }
}
