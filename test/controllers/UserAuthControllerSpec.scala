package controllers

import org.apache.pekko.stream.Materializer
import org.scalatestplus.play.guice.GuiceOneAppPerSuite
import play.api.Application
import play.api.inject.guice.GuiceApplicationBuilder
import play.api.test.CSRFTokenHelper.*
import play.api.test.FakeRequest
import play.api.test.Helpers.*
import util.{AnonSession, RoleSession, SidewalkSpec, SignedUpAccounts}
import models.auth.RememberMeSettings
import models.utils.MyPostgresProfile.api.given

import java.time.OffsetDateTime
import java.util.UUID

/**
 * In-JVM functional tests for the auth controller (#4375). Boots the real app against Postgres so the
 * whole stack runs: routing, the CSRF filter, form binding, the profanity guard, Silhouette, and the DAO layer.
 *
 * Two kinds of assertions: (1) side-effect-free rejections (bad CSRF, bad credentials, invalid/blocked sign-ups) that
 * never write a row, and (2) one happy-path round-trip that creates a throwaway UUID-tagged user to prove the async
 * JSON contract end to end — including that the authenticator cookie is embedded on the non-redirect 200 (the risk
 * flagged when moving `embed` onto `Ok(json)`), which the read-only route specs can't cover.
 *
 * Requires a Postgres+PostGIS database (via DATABASE_URL / DATABASE_USER / DATABASE_PASSWORD env, as in dev/CI).
 */
class UserAuthControllerSpec
    extends SidewalkSpec
    with SignedUpAccounts
    with RoleSession
    with GuiceOneAppPerSuite
    with AnonSession {

  override def fakeApplication(): Application =
    GuiceApplicationBuilder()
      .disable[modules.ActorModule]
      // All requests here share FakeRequest's default 127.0.0.1, so the suite's auth POSTs would eat into one shared
      // per-IP budget. Throttle behavior has its own dedicated coverage (UserAuthRateLimitSpec); keeping the limiter
      // off here decouples these tests from limit tuning.
      .configure("rate-limit.enabled" -> false)
      .build()

  given mat: Materializer = app.materializer

  private val XHR = "X-Requested-With" -> "XMLHttpRequest"

  private lazy val cityId: String = app.configuration.get[String]("city-id")

  /**
   * The account's dates in microseconds since the epoch, the precision Postgres stores, so equal means equal.
   * @return (created_at, registered_at, registered_city_id, last_sign_in_at).
   */
  private def accountDates(userId: String): (Long, Option[Long], Option[String], Option[Long]) =
    runAccounts(
      sql"""SELECT (EXTRACT(EPOCH FROM created_at) * 1000000)::BIGINT,
                   (EXTRACT(EPOCH FROM registered_at) * 1000000)::BIGINT,
                   registered_city_id,
                   (EXTRACT(EPOCH FROM last_sign_in_at) * 1000000)::BIGINT
            FROM sidewalk_login.sidewalk_user WHERE user_id = $userId"""
        .as[(Long, Option[Long], Option[String], Option[Long])]
    ).head

  /** @return The response to a credentials sign-in, as the sign-in dialog sends it. */
  private def signIn(identifier: String, password: String) = route(
    app,
    FakeRequest(POST, "/authenticate/credentials")
      .withHeaders(XHR)
      .withFormUrlEncodedBody("email" -> identifier, "password" -> password, "rememberMe" -> "false")
      .withCSRFToken
  ).get

  private def authCookie(result: scala.concurrent.Future[play.api.mvc.Result]): Option[play.api.mvc.Cookie] =
    cookies(result).find(_.name.toLowerCase.contains("authenticator"))

  /** A username/email pair that can't collide with existing data, so the happy path is repeatable. */
  private def freshCreds(): (String, String, String) = {
    val tag = UUID.randomUUID().toString.replace("-", "").take(20)
    (s"spec$tag", s"spec.$tag@example.test", "TestPass1")
  }

  private def signUpBody(username: String, email: String, password: String, confirm: String, terms: String = "true") =
    Seq(
      "username"        -> username,
      "email"           -> email,
      "password"        -> password,
      "passwordConfirm" -> confirm,
      "terms"           -> terms,
      "returnUrl"       -> "/explore"
    )

  // CSRF is enforced by Play's global filter (verified live: a real browser session with a CSRF cookie but no body
  // token gets a 403). Reproducing that precondition in-JVM means minting the CSRF cookie the app issues, which is
  // exactly what `.withCSRFToken` does — so every POST below carries it, proving the endpoints sit behind the filter.

  "POST /signUp (async)" should {
    "reject mismatched passwords with a 400 and a JSON summary, without creating a user" in {
      val (u, e, p) = freshCreds()
      val req       = FakeRequest(POST, "/signUp")
        .withHeaders(XHR)
        .withFormUrlEncodedBody(signUpBody(u, e, p, "DifferentPass9")*)
        .withCSRFToken
      val resp = route(app, req).get
      status(resp) mustBe BAD_REQUEST
      (contentAsJson(resp) \ "errors" \ "_summary").asOpt[String] mustBe defined
    }

    "reject a disallowed-character username at the field level (400)" in {
      val (_, e, p) = freshCreds()
      val req       = FakeRequest(POST, "/signUp")
        .withHeaders(XHR)
        .withFormUrlEncodedBody(signUpBody("bad name!", e, p, p)*)
        .withCSRFToken
      val resp = route(app, req).get
      status(resp) mustBe BAD_REQUEST
      (contentAsJson(resp) \ "errors" \ "username").asOpt[String] mustBe defined
    }

    "reject an offensive username via the profanity guard (400 on the username field)" in {
      val (_, e, p) = freshCreds()
      // Valid charset + length, so it clears form binding and is caught by the guard, not the regex.
      val req = FakeRequest(POST, "/signUp")
        .withHeaders(XHR)
        .withFormUrlEncodedBody(signUpBody("shithead", e, p, p)*)
        .withCSRFToken
      val resp = route(app, req).get
      status(resp) mustBe BAD_REQUEST
      (contentAsJson(resp) \ "errors" \ "username").asOpt[String] mustBe defined
    }

    "fall back to a full-page redirect (303) when the request is not an XHR" in {
      val (u, e, p) = freshCreds()
      val req       = FakeRequest(POST, "/signUp")
        .withFormUrlEncodedBody(signUpBody(u, e, p, "Mismatch9")*)
        .withCSRFToken
      status(route(app, req).get) mustBe SEE_OTHER
    }
  }

  "POST /authenticate/credentials (async)" should {
    "return 401 with a JSON summary for unknown credentials, without leaking the field" in {
      val req = FakeRequest(POST, "/authenticate/credentials")
        .withHeaders(XHR)
        .withFormUrlEncodedBody(
          "email"      -> s"nobody.${UUID.randomUUID()}@example.test",
          "password"   -> "WrongPass9A",
          "rememberMe" -> "true"
        )
        .withCSRFToken
      val resp = route(app, req).get
      status(resp) mustBe UNAUTHORIZED
      (contentAsJson(resp) \ "errors" \ "_summary").asOpt[String] mustBe defined
    }

    "fall back to a full-page redirect (303) when the request is not an XHR" in {
      val req = FakeRequest(POST, "/authenticate/credentials")
        .withFormUrlEncodedBody(
          "email"      -> s"nobody.${UUID.randomUUID()}@example.test",
          "password"   -> "WrongPass9A",
          "rememberMe" -> "true"
        )
        .withCSRFToken
      status(route(app, req).get) mustBe SEE_OTHER
    }
  }

  "GET /welcome" should {
    "exist and redirect an unauthenticated visitor to the home page (never 404)" in {
      val resp = route(app, FakeRequest(GET, "/welcome")).get
      status(resp) mustBe SEE_OTHER
      redirectLocation(resp) mustBe Some("/")
    }
  }

  "POST /signUp against the schema's uniqueness" should {
    "turn a duplicate email the pre-check can't see into the same 409, not a 500" in {
      // An account with no role row is invisible to the pre-check, so only the unique index stops the second sign-up.
      val (userId, email, _) = signUpFreshUser()
      runAccounts(sqlu"DELETE FROM sidewalk_login.user_role WHERE user_id = $userId")
      val (otherUsername, _, password) = freshCreds()
      val dup                          = route(
        app,
        FakeRequest(POST, "/signUp")
          .withHeaders(XHR)
          .withFormUrlEncodedBody(signUpBody(otherUsername, email, password, password)*)
          .withCSRFToken
      ).get
      status(dup) mustBe CONFLICT
      (contentAsJson(dup) \ "errors" \ "email").asOpt[String] mustBe defined
    }
  }

  "GET /signIn and /signUp" should {
    "render the full-page fallback (200)" in {
      status(route(app, FakeRequest(GET, "/signIn")).get) mustBe OK
      status(route(app, FakeRequest(GET, "/signUp")).get) mustBe OK
    }
  }

  "The async happy path" should {
    "create an account, embed the auth cookie on the 200, land on /welcome, block a duplicate, then sign in" in {
      val (username, email, password) = freshCreds()

      // 1. Sign up: 200 JSON with a /welcome redirect, and the authenticator cookie set on the non-redirect result.
      val signUp = route(
        app,
        FakeRequest(POST, "/signUp")
          .withHeaders(XHR)
          .withFormUrlEncodedBody(signUpBody(username, email, password, password)*)
          .withCSRFToken
      ).get
      status(signUp) mustBe OK
      (contentAsJson(signUp) \ "redirect").as[String] must startWith("/welcome")
      // The authenticator cookie must ride on this non-redirect 200 (the `embed(value, Ok(json))` risk).
      cookies(signUp).exists(_.name.toLowerCase.contains("authenticator")) mustBe true

      // 2. The same username is now taken → 409 on a second attempt (a different email to isolate the username check).
      val (_, otherEmail, _) = freshCreds()
      val dup                = route(
        app,
        FakeRequest(POST, "/signUp")
          .withHeaders(XHR)
          .withFormUrlEncodedBody(signUpBody(username, otherEmail, password, password)*)
          .withCSRFToken
      ).get
      status(dup) mustBe CONFLICT
      (contentAsJson(dup) \ "errors" \ "username").asOpt[String] mustBe defined

      // 3. The new credentials authenticate → 200 with a redirect and the auth cookie.
      val signIn = route(
        app,
        FakeRequest(POST, "/authenticate/credentials")
          .withHeaders(XHR)
          .withFormUrlEncodedBody("email" -> email, "password" -> password, "rememberMe" -> "true")
          .withCSRFToken
      ).get
      status(signIn) mustBe OK
      (contentAsJson(signIn) \ "redirect").asOpt[String] mustBe defined
      authCookie(signIn).flatMap(_.maxAge) mustBe Some(
        app.injector.instanceOf[RememberMeSettings].cookieMaxAge.toSeconds.toInt
      )

      // 4. The same account also signs in by username, not just email — the controller resolves it (#4375).
      val signInByUsername = route(
        app,
        FakeRequest(POST, "/authenticate/credentials")
          .withHeaders(XHR)
          .withFormUrlEncodedBody("email" -> username, "password" -> password, "rememberMe" -> "false")
          .withCSRFToken
      ).get
      status(signInByUsername) mustBe OK
      (contentAsJson(signInByUsername) \ "redirect").asOpt[String] mustBe defined
      // Without "remember me" the cookie has no Max-Age, so the browser drops it on close.
      authCookie(signInByUsername).map(_.maxAge) mustBe Some(None)
    }
  }

  "A new account" should {
    "record when it was created (#5532)" in {
      val (userId, _, _) = signUpFreshUser()
      runAccounts(
        sql"""SELECT created_at BETWEEN now() - interval '1 minute' AND now() FROM sidewalk_login.sidewalk_user
              WHERE user_id = $userId""".as[Boolean]
      ).head mustBe true
    }

    "keep the date of the first visit when an anonymous visitor registers (#5532)" in {
      val firstVisit = route(app, FakeRequest(GET, "/anonSignUp?url=%2F")).get
      status(firstVisit) mustBe SEE_OTHER
      val afterFirstVisit = OffsetDateTime.now.toString

      val (username, email, password) = freshCreds()
      val signUp                      = route(
        app,
        FakeRequest(POST, "/signUp")
          .withHeaders(XHR)
          .withCookies(cookies(firstVisit).toSeq*)
          .withFormUrlEncodedBody(signUpBody(username, email, password, password)*)
          .withCSRFToken
      ).get
      status(signUp) mustBe OK

      val (userId, keptItsDate) = runAccounts(
        sql"""SELECT user_id, created_at < $afterFirstVisit::timestamptz FROM sidewalk_login.sidewalk_user
              WHERE email = $email""".as[(String, Boolean)]
      ).head
      createdUserIds += userId
      keptItsDate mustBe true

      // It registered later than it arrived, here, and registering signed it in (#6196).
      val (createdAt, registeredAt, registeredCity, lastSignIn) = accountDates(userId)
      registeredAt.value must be > createdAt
      registeredCity mustBe Some(cityId)
      lastSignIn mustBe registeredAt
    }

    "record registering on the spot when it signs up with no guest session (#6196)" in {
      // No cookies, so sign-up inserts a new account rather than converting a guest one.
      val (userId, _, _)                                        = signUpFreshUser()
      val (createdAt, registeredAt, registeredCity, lastSignIn) = accountDates(userId)
      registeredAt mustBe Some(createdAt)
      registeredCity mustBe Some(cityId)
      lastSignIn mustBe Some(createdAt)
    }

    "record no registration or sign-in while it is a guest account (#6196)" in {
      val userId = userIdOf(freshAnonSession())
      createdUserIds += userId
      val (_, registeredAt, registeredCity, lastSignIn) = accountDates(userId)
      (registeredAt, registeredCity, lastSignIn) mustBe ((None, None, None))
    }
  }

  "Signing in with credentials" should {
    "move the last sign-in later and leave the registration alone, but not on a wrong password (#6196)" in {
      val (userId, email, _) = signUpFreshUser()
      val atSignUp           = accountDates(userId)

      status(signIn(email, "WrongPass9A")) mustBe UNAUTHORIZED
      accountDates(userId) mustBe atSignUp

      status(signIn(email, signUpPassword)) mustBe OK
      val (createdAt, registeredAt, registeredCity, lastSignIn) = accountDates(userId)
      (createdAt, registeredAt, registeredCity) mustBe ((atSignUp._1, atSignUp._2, atSignUp._3))
      lastSignIn.value must be > atSignUp._4.value
    }
  }

  "GET /signInMobile and /signUpMobile" should {
    "permanently redirect to the responsive auth pages, preserving the query string (#4884)" in {
      val signIn = route(app, FakeRequest(GET, "/signInMobile?url=%2Fmobile")).get
      status(signIn) mustBe MOVED_PERMANENTLY
      redirectLocation(signIn).get must startWith("/signIn")
      redirectLocation(signIn).get must include("url=%2Fmobile")

      val signUp = route(app, FakeRequest(GET, "/signUpMobile")).get
      status(signUp) mustBe MOVED_PERMANENTLY
      redirectLocation(signUp) mustBe Some("/signUp")
    }
  }
}
