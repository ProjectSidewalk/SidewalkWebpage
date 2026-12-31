package controllers

import controllers.helper.ControllerUtils.PersonActedCookieName
import models.utils.MyPostgresProfile.api.given
import models.utils.WebpageActivityTable
import org.apache.pekko.stream.Materializer
import org.scalatest.concurrent.Eventually
import org.scalatest.time.{Millis, Seconds, Span}
import org.scalatestplus.play.guice.GuiceOneAppPerSuite
import play.api.Application
import play.api.inject.guice.GuiceApplicationBuilder
import play.api.libs.json.Json
import play.api.mvc.Cookie
import play.api.test.CSRFTokenHelper.*
import play.api.test.FakeRequest
import play.api.test.Helpers.*
import util.{RolledBackDb, SidewalkSpec, UserAgents}

/**
 * Public pages must render for cookie-less requests WITHOUT minting an anonymous account (issue #4643).
 *
 * Historically every public page was a `SecuredAction`, so a cookie-less visit (every crawler hit, every first-time
 * visitor) 303-bounced through /anonSignUp and created a DB user + authenticator per hit. These specs pin the new
 * contract for the converted pages and the data endpoints they call on load: a bare GET (no cookies at all) returns
 * the page's normal status and sets no Silhouette authenticator cookie. Mirrors the /label/:id assertions in
 * ShareControllerSpec.
 *
 * The pages that do need an account make none for being opened either (#6145): /anonSignUp is a page that asks for
 * the account once a person acts, and a visitor an anonymous account could not help is sent to sign in instead.
 *
 * Requires a Postgres+PostGIS database (via DATABASE_URL / DATABASE_USER / DATABASE_PASSWORD env, as in dev/CI).
 */
class SessionlessPagesSpec extends SidewalkSpec with GuiceOneAppPerSuite with RolledBackDb with Eventually {

  override def fakeApplication(): Application =
    GuiceApplicationBuilder()
      .disable[modules.ActorModule] // No eager background actors during tests.
      .build()

  given mat: Materializer = app.materializer

  override given patienceConfig: PatienceConfig =
    PatienceConfig(timeout = Span(10, Seconds), interval = Span(100, Millis))

  /** The Silhouette authenticator cookie name ("test-authenticator" here); setting it means a session was minted. */
  private lazy val authCookieName: String = app.configuration.get[String]("silhouette.authenticator.cookieName")

  /** A representative set of the converted pages: landing, static/docs pages, and the JS-app pages. */
  private val publicPages: Seq[String] = Seq(
    "/", "/about", "/api", "/terms", "/cities", "/leaderboard", "/gallery", "/labelMap", "/routeBuilder",
    "/mobileLanding", "/labelingGuide", "/labelingGuide/curbRamps", "/v3/api-docs/rawLabels", "/stories", "/routes",
    "/serviceHoursInstructions"
  )

  "Converted public pages" should {
    "render 200 for a cookie-less GET without setting the authenticator cookie" in {
      publicPages.foreach { path =>
        val resp = route(app, FakeRequest(GET, path)).get
        withClue(s"GET $path (cookie-less): ") {
          status(resp) mustBe OK
          cookies(resp).get(authCookieName) mustBe None
        }
      }
    }

    "keep the volunteer supervisor's address off /serviceHoursInstructions until the visitor has signed in" in {
      val body = contentAsString(route(app, FakeRequest(GET, "/serviceHoursInstructions")).get)
      body must not include app.configuration.get[String]("volunteer-email-address")
      body must include("""href="/signIn?url=%2FserviceHoursInstructions"""")
    }

    "return 404 for /help, which is not a route" in {
      val resp = route(app, FakeRequest(GET, "/help")).get
      status(resp) mustBe NOT_FOUND
      cookies(resp).get(authCookieName) mustBe None
    }

    "redirect a cookie-less mobile visitor from / to /mobileLanding without setting the authenticator cookie" in {
      val resp = route(app, FakeRequest(GET, "/").withHeaders(UserAgents.mobile)).get
      status(resp) mustBe SEE_OTHER
      redirectLocation(resp).value mustBe "/mobileLanding"
      cookies(resp).get(authCookieName) mustBe None
    }

    "serve /labelMap to a mobile visitor instead of redirecting to /mobileLanding" in {
      val resp = route(app, FakeRequest(GET, "/labelMap").withHeaders(UserAgents.mobile)).get
      status(resp) mustBe OK
      cookies(resp).get(authCookieName) mustBe None
    }

    "redirect a mobile visitor from /accessScore to /mobileLanding, as the desktop-only Route Builder does" in {
      val resp = route(app, FakeRequest(GET, "/accessScore").withHeaders(UserAgents.mobile)).get
      status(resp) mustBe SEE_OTHER
      redirectLocation(resp).value mustBe "/mobileLanding"
      status(route(app, FakeRequest(GET, "/accessScore")).get) mustBe OK
    }
  }

  "Data endpoints the public pages call on load" should {
    "serve /regions to a cookie-less request without setting the authenticator cookie" in {
      val resp = route(app, FakeRequest(GET, "/regions")).get
      status(resp) mustBe OK
      contentType(resp) mustBe Some("application/json")
      (contentAsJson(resp) \ "type").as[String] mustBe "FeatureCollection"
      cookies(resp).get(authCookieName) mustBe None
    }

    "serve the gallery/landing-grid label read (POST /label/labels) to a cookie-less request" in {
      val body = Json.obj(
        "n"                  -> 5,
        "loaded_labels"      -> Json.arr(),
        "validation_options" -> Json.arr("unvalidated", "unsure")
      )
      val resp = route(app, FakeRequest(POST, "/label/labels").withJsonBody(body).withCSRFToken).get
      status(resp) mustBe OK
      (contentAsJson(resp) \ "labelsOfType").toOption mustBe defined
      cookies(resp).get(authCookieName) mustBe None
    }

    "accept a cookie-less activity beacon (POST /userapi/logWebpageActivity) and log it with no user" in {
      val activities = app.injector.instanceOf[WebpageActivityTable].activities
      val activity   = s"Test_SessionlessBeacon_${System.nanoTime}"
      // Only rows added after this, so the lookup stays fast.
      val lastId = run(activities.map(_.webpageActivityId).max.result).getOrElse(0)
      val mine   = activities.filter(a => a.webpageActivityId > lastId && a.activity === activity)
      try {
        val resp = route(
          app,
          FakeRequest(POST, "/userapi/logWebpageActivity").withJsonBody(Json.toJson(activity)).withCSRFToken
        ).get
        status(resp) mustBe OK
        cookies(resp).get(authCookieName) mustBe None

        // The beacon answers before its row is written.
        eventually { run(mine.map(_.userId).result) mustBe Seq(None) }
      } finally { run(mine.delete): Unit }
    }
  }

  "A cookie-less request to an endpoint that still requires an account" should {
    "answer a write with 401 rather than a bounce, so the submission isn't swallowed" in {
      // Following a bounce turns the write into a GET and lands it on a 200 HTML page, so the caller reads success
      // while nothing was submitted. A 401 lets the client mint a session and retry it (util.lazyIdentityFetch,
      // #4442). FakeRequest sends no Sec-Fetch-Mode, which is the case the method has to decide.
      val resp = route(app, FakeRequest(POST, "/labelmap/validate").withJsonBody(Json.obj()).withCSRFToken).get
      status(resp) mustBe UNAUTHORIZED
      header(LOCATION, resp) mustBe empty
    }

    "still bounce a navigation through /anonSignUp, which is what the flow is for" in {
      val resp = route(app, FakeRequest(GET, "/explore")).get
      status(resp) mustBe SEE_OTHER
      redirectLocation(resp).value must startWith("/anonSignUp")
      cookies(resp).get(authCookieName) mustBe None
    }

    "send a phone from /explore to /mobileLanding before any account is asked for" in {
      val resp = route(app, FakeRequest(GET, "/explore").withHeaders(UserAgents.mobile)).get
      status(resp) mustBe SEE_OTHER
      redirectLocation(resp).value mustBe "/mobileLanding"
      cookies(resp).get(authCookieName) mustBe None
    }
  }

  "A cookie-less request to a page that takes a signed-in role" should {
    "go straight to the sign-in page, since an anonymous account could not open the page" in {
      Seq("/dashboard", "/dashboard/settings", "/admin").foreach { path =>
        val resp = route(app, FakeRequest(GET, s"$path?tab=x")).get
        withClue(s"GET $path (cookie-less): ") {
          status(resp) mustBe SEE_OTHER
          redirectLocation(resp).value mustBe s"/signIn?tab=x&url=${path.replace("/", "%2F")}"
          flash(resp).get("error") mustBe defined
          cookies(resp).get(authCookieName) mustBe None
        }
      }
    }

    "answer a fetch with 401, as any page that needs an account does" in {
      val resp = route(app, FakeRequest(GET, "/dashboard").withHeaders("Sec-Fetch-Mode" -> "cors")).get
      status(resp) mustBe UNAUTHORIZED
      header(LOCATION, resp) mustBe empty
    }
  }

  "The anonymous-signup flow itself" should {
    "make no account when its page is opened, which is all a crawler does" in {
      Seq(GET, HEAD).foreach { method =>
        val resp = route(app, FakeRequest(method, "/anonSignUp?url=%2Fexplore&regionId=5")).get
        withClue(s"$method /anonSignUp (cookie-less): ") {
          status(resp) mustBe OK
          cookies(resp).get(authCookieName) mustBe None
          header(CACHE_CONTROL, resp) mustBe Some("no-store")
        }
      }
    }

    "serve a form that posts back to the same address, for a visitor without scripts" in {
      val body = contentAsString(route(app, FakeRequest(GET, "/anonSignUp?url=%2Fexplore").withCSRFToken).get)
      body must include("""<form class="au-form" id="continue-form" method="post">""")
      body must include("""name="csrfToken"""")
    }

    // Control test: proves the cookie assertions above are falsifiable (the cookie machinery does mint one here).
    "make the account when it is asked to, and send a form post on to the page the visitor wanted" in {
      val resp = route(app, FakeRequest(POST, "/anonSignUp?url=%2Fexplore&regionId=5")).get
      status(resp) mustBe SEE_OTHER
      redirectLocation(resp).value mustBe "/explore?regionId=5"
      cookies(resp).get(authCookieName) mustBe defined
      // Spent on this account, so a browser that drops the account's cookie isn't handed another on its way back.
      cookies(resp).get(PersonActedCookieName).value.maxAge.value must be <= 0
    }

    "tell a fetch where to go next as JSON, since it can't read where a redirect points" in {
      val request = FakeRequest(POST, "/anonSignUp?url=%2Fexplore&regionId=5&utm_source=spec")
        .withHeaders("X-Requested-With" -> "XMLHttpRequest")
      val resp = route(app, request).get
      status(resp) mustBe OK
      // The campaign params are saved to the new account, so they don't ride on to be counted twice.
      contentAsJson(resp) mustBe Json.obj("next" -> "/explore?regionId=5")
      cookies(resp).get(authCookieName) mustBe defined
    }

    "log how long the Continue page was open, beside the sign-up it asked for" in {
      val activities = app.injector.instanceOf[WebpageActivityTable].activities
      val marker     = s"spec${System.nanoTime}"
      val lastId     = run(activities.map(_.webpageActivityId).max.result).getOrElse(0)
      val request    = FakeRequest(POST, s"/anonSignUp?url=%2F&m=$marker").withHeaders("X-Waited-Ms" -> "1234")
      status(route(app, request).get) mustBe SEE_OTHER

      // The sign-up answers before its rows are written.
      eventually {
        val signUp = activities.filter(a => a.webpageActivityId > lastId && a.activity.like(s"%m=$marker%"))
        val waited = activities.filter(a => a.userId in signUp.map(_.userId)).filter(_.activity.like("AnonSignUp_%"))
        run(waited.map(_.activity).result) mustBe Seq("AnonSignUp_WaitedMs=1234")
      }
    }

    "give the account without the Continue page to a visitor whose browser says a person has acted" in {
      val activities = app.injector.instanceOf[WebpageActivityTable].activities
      val marker     = s"spec${System.nanoTime}"
      val lastId     = run(activities.map(_.webpageActivityId).max.result).getOrElse(0)
      val request    = FakeRequest(GET, s"/anonSignUp?url=%2Fexplore&regionId=5&m=$marker")
      val resp       = route(app, request.withCookies(Cookie(PersonActedCookieName, "1"))).get

      status(resp) mustBe SEE_OTHER
      redirectLocation(resp).value mustBe s"/explore?regionId=5&m=$marker"
      cookies(resp).get(authCookieName) mustBe defined
      // Taken back, so a browser that drops the account's cookie gets the page next time and can't loop.
      cookies(resp).get(PersonActedCookieName).value.maxAge.value must be <= 0

      // The sign-up answers before its rows are written.
      eventually {
        val signUp = activities.filter(a => a.webpageActivityId > lastId && a.activity.like(s"%m=$marker%"))
        val how    = activities.filter(a => a.userId in signUp.map(_.userId)).filter(_.activity.like("AnonSignUp_%"))
        run(how.map(_.activity).result) mustBe Seq("AnonSignUp_ActedEarlier")
      }
    }

    "still show the Continue page when that cookie says anything else" in {
      val resp = route(app, FakeRequest(GET, "/anonSignUp?url=%2F").withCookies(Cookie(PersonActedCookieName, "0"))).get
      status(resp) mustBe OK
      cookies(resp).get(authCookieName) mustBe None
    }

    "make nothing more for a visitor who already has an account, and send them on" in {
      val session = cookies(route(app, FakeRequest(POST, "/anonSignUp")).get).toSeq
      Seq(GET, POST).foreach { method =>
        val resp =
          route(app, FakeRequest(method, "/anonSignUp?url=%2Fvalidate").withCookies(session*).withCSRFToken).get
        withClue(s"$method /anonSignUp (with a session): ") {
          status(resp) mustBe SEE_OTHER
          redirectLocation(resp).value mustBe "/validate"
          cookies(resp).get(authCookieName) mustBe None
        }
      }
    }
  }
}
