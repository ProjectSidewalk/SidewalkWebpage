package filters

import filters.SameOriginFilter.refuses
import org.apache.pekko.stream.Materializer
import org.scalatestplus.play.guice.GuiceOneAppPerSuite
import play.api.Application
import play.api.inject.guice.GuiceApplicationBuilder
import play.api.mvc.Result
import play.api.test.CSRFTokenHelper.*
import play.api.test.FakeRequest
import play.api.test.Helpers.*
import util.SidewalkSpec

import scala.concurrent.Future

/**
 * Which requests [[SameOriginFilter]] turns away: a state-changing one the browser marks as started by another
 * origin, and nothing else. The header table needs no app; the rest runs real requests through the filter chain, so
 * it also pins that the filter is enabled and reads the routes' `+ nocsrf` modifier.
 *
 * Requires a Postgres+PostGIS database (DATABASE_URL / DATABASE_USER / DATABASE_PASSWORD, as in dev/CI).
 */
class SameOriginFilterSpec extends SidewalkSpec with GuiceOneAppPerSuite {

  private val PublicOrigin = "https://sidewalk-example.cs.washington.edu"

  override def fakeApplication(): Application =
    GuiceApplicationBuilder()
      .disable[modules.ActorModule]
      // Every request here comes from FakeRequest's 127.0.0.1; throttling has its own suite (UserAuthRateLimitSpec).
      .configure("rate-limit.enabled" -> false, "public-base-url" -> PublicOrigin)
      .build()

  given mat: Materializer = app.materializer

  private val RefusalBody = "Cross-origin request refused."

  /**
   * An empty forgot-password form: a POST behind the CSRF filter that answers 400 without writing anything, so a 403
   * can only be this filter's.
   */
  private def post(headers: (String, String)*): Future[Result] =
    route(app, FakeRequest(POST, "/forgotPassword").withHeaders(headers*).withFormUrlEncodedBody().withCSRFToken).get

  private def mustBeRefused(response: Future[Result]) = {
    status(response) mustBe FORBIDDEN
    contentAsString(response) mustBe RefusalBody
  }

  private def mustReachTheAction(response: Future[Result]) = status(response) mustBe BAD_REQUEST

  "SameOriginFilter.refuses" should {
    val host = "sidewalk-sea.cs.washington.edu"

    "let Sec-Fetch-Site decide when it is present" in {
      refuses(Some("same-origin"), None, host, secure = false, None) mustBe false
      refuses(Some("none"), None, host, secure = false, None) mustBe false
      refuses(Some("Same-Origin "), None, host, secure = false, None) mustBe false
      refuses(Some("cross-site"), None, host, secure = false, None) mustBe true
      // Another host under the same registrable domain is same-site, and still another origin.
      refuses(Some("same-site"), None, host, secure = false, None) mustBe true
      refuses(Some("something-new"), None, host, secure = false, None) mustBe true
      // It outranks Origin in both directions.
      refuses(Some("same-origin"), Some("https://elsewhere.example"), host, secure = false, None) mustBe false
      refuses(Some("same-site"), Some(s"https://$host"), host, secure = false, None) mustBe true
    }

    "fall back to comparing Origin with the Host when Sec-Fetch-Site is absent" in {
      refuses(None, Some(s"https://$host"), host, secure = false, None) mustBe false
      refuses(None, Some(s"https://${host.toUpperCase}"), host, secure = false, None) mustBe false
      refuses(None, Some(s"https://$host:443"), host, secure = false, None) mustBe false
      refuses(None, Some(s"http://$host"), s"$host:80", secure = false, None) mustBe false
      refuses(None, Some("http://localhost:9000"), "localhost:9000", secure = false, None) mustBe false

      refuses(None, Some("https://other.cs.washington.edu"), host, secure = false, None) mustBe true
      refuses(None, Some(s"https://$host.evil.example"), host, secure = false, None) mustBe true
      refuses(None, Some(s"https://$host:8443"), host, secure = false, None) mustBe true
      refuses(None, Some("http://localhost:9001"), "localhost:9000", secure = false, None) mustBe true
      refuses(None, Some("null"), host, secure = false, None) mustBe true
      refuses(None, Some(""), host, secure = false, None) mustBe true
    }

    "not take an http origin for a request known to be HTTPS, while allowing for TLS that ended at a proxy" in {
      refuses(None, Some(s"http://$host"), host, secure = true, None) mustBe true
      refuses(None, Some(s"https://$host"), host, secure = true, None) mustBe false
      refuses(None, Some(s"https://$host"), host, secure = false, None) mustBe false
    }

    "accept the deployment's own public origin when a proxy has rewritten the Host" in {
      refuses(None, Some(PublicOrigin), "localhost:9005", secure = false, Some(PublicOrigin)) mustBe false
      refuses(None, Some("https://other.cs.washington.edu"), "localhost:9005", secure = false,
        Some(PublicOrigin)) mustBe true
    }

    "let a request with neither header through, as no browser sent it" in {
      refuses(None, None, host, secure = false, None) mustBe false
    }
  }

  "The filter chain" should {
    "allow a same-origin POST" in {
      mustReachTheAction(post("Sec-Fetch-Site" -> "same-origin"))
      mustReachTheAction(post("Sec-Fetch-Site" -> "none"))
      mustReachTheAction(post("Origin" -> "http://localhost"))
      mustReachTheAction(post("Origin" -> PublicOrigin))
    }

    "refuse a POST another site started" in {
      mustBeRefused(post("Sec-Fetch-Site" -> "cross-site"))
      mustBeRefused(post("Sec-Fetch-Site" -> "same-site"))
      mustBeRefused(post("Origin" -> "https://other.cs.washington.edu"))
      mustBeRefused(post("Sec-Fetch-Site" -> "same-site", "Origin" -> "http://localhost"))
    }

    "refuse every other method that isn't a read, including one no route uses" in {
      Seq(PUT, PATCH, DELETE, "PROPFIND").foreach { method =>
        val response = route(app, FakeRequest(method, "/forgotPassword").withHeaders("Sec-Fetch-Site" -> "cross-site"))
        mustBeRefused(response.get)
      }
    }

    "allow a POST with neither header" in {
      mustReachTheAction(post())
    }

    "skip a route marked nocsrf" in {
      // A browser sends its own CSP reports, and a mail client posts a one-click unsubscribe from its own origin.
      val report = route(
        app,
        FakeRequest(POST, "/cspReport")
          .withHeaders("Sec-Fetch-Site" -> "cross-site", CONTENT_TYPE -> "application/csp-report")
          .withTextBody("""{"csp-report":{"document-uri":"http://localhost/","violated-directive":"img-src"}}""")
      ).get
      status(report) must not be FORBIDDEN

      val unsubscribe = route(
        app,
        FakeRequest(POST, "/unsubscribe?token=not-a-token")
          .withHeaders("Sec-Fetch-Site" -> "cross-site", "Origin" -> "https://mail.example")
      ).get
      status(unsubscribe) mustBe NOT_FOUND
    }

    "leave a GET, HEAD or OPTIONS alone whatever its headers say" in {
      val response =
        route(app, FakeRequest(GET, "/forgotPassword").withHeaders("Sec-Fetch-Site" -> "cross-site")).get
      status(response) mustBe OK
      Seq(HEAD, OPTIONS).foreach { method =>
        val other = route(app, FakeRequest(method, "/forgotPassword").withHeaders("Sec-Fetch-Site" -> "cross-site"))
        withClue(s"$method: ")(status(other.get) must not be FORBIDDEN)
      }
    }
  }
}
