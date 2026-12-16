package controllers

import models.user.{Role, SidewalkUserWithRole}
import models.utils.MyPostgresProfile.api.*
import org.apache.pekko.stream.Materializer
import org.scalatestplus.play.guice.GuiceOneAppPerSuite
import play.api.Application
import play.api.inject.guice.GuiceApplicationBuilder
import play.api.mvc.{Cookie, Result}
import play.api.test.CSRFTokenHelper.*
import play.api.test.FakeRequest
import play.api.test.Helpers.*
import play.silhouette.api.util.PasswordInfo
import play.silhouette.impl.providers.CredentialsProvider
import service.{AccountNotAnonymousException, AuthenticationService}
import util.{AnonSession, RoleSession, SidewalkSpec, SignedUpAccounts}

import java.util.UUID
import scala.concurrent.duration.*
import scala.concurrent.{Await, ExecutionContext, Future}

/**
 * Sign-up may hand new credentials to an anonymous session's account and to no other. Pins who `POST /signUp` will
 * convert, that a conversion is all-or-nothing when two race, and that a sign-in cookie is good only for the account
 * it was issued to, even after its email address has moved to another.
 *
 * Requires a Postgres+PostGIS database (DATABASE_URL / DATABASE_USER / DATABASE_PASSWORD, as in dev/CI).
 */
class SignUpTransferSpec
    extends SidewalkSpec
    with SignedUpAccounts
    with RoleSession
    with GuiceOneAppPerSuite
    with AnonSession {

  override def fakeApplication(): Application =
    GuiceApplicationBuilder()
      .disable[modules.ActorModule]
      // Every request here comes from FakeRequest's 127.0.0.1; throttling has its own suite (UserAuthRateLimitSpec).
      .configure("rate-limit.enabled" -> false)
      .build()

  given mat: Materializer    = app.materializer
  given ec: ExecutionContext = app.injector.instanceOf[ExecutionContext]

  private val XHR                        = "X-Requested-With" -> "XMLHttpRequest"
  private lazy val authService           = app.injector.instanceOf[AuthenticationService]
  private val cookieName: String         = app.configuration.get[String]("silhouette.authenticator.cookieName")
  private val somePassword: PasswordInfo = PasswordInfo("bcrypt", "not-a-real-hash", None)

  /** A username and email that can't collide with existing data. */
  private def freshCreds(): (String, String) = {
    val tag = UUID.randomUUID().toString.replace("-", "").take(20)
    (s"spec$tag", s"spec.$tag@example.test")
  }

  /** @return The response to submitting the sign-up form with these cookies; an XHR unless `xhr` is false. */
  private def signUp(
      session: Seq[Cookie],
      username: String,
      email: String,
      returnUrl: String = "/explore",
      xhr: Boolean = true
  ): Future[Result] = {
    val request = FakeRequest(POST, "/signUp")
      .withCookies(session*)
      .withFormUrlEncodedBody(
        "username"        -> username,
        "email"           -> email,
        "password"        -> signUpPassword,
        "passwordConfirm" -> signUpPassword,
        "terms"           -> "true",
        "returnUrl"       -> returnUrl
      )
    route(app, (if (xhr) request.withHeaders(XHR) else request).withCSRFToken).get
  }

  /** A new anonymous session, with its account queued for deletion. */
  private def anonSession(): (String, Seq[Cookie]) = {
    val session = freshAnonSession()
    val userId  = userIdOf(session)
    createdUserIds += userId
    (userId, session)
  }

  /** @return The account's username, email, sign-in key, role and password hash: everything a sign-up writes. */
  private def credentialsOf(userId: String): (String, String, String, String, String) =
    runAccounts(
      sql"""SELECT sidewalk_user.username, sidewalk_user.email, login_info.provider_key, user_role.role::text,
                   user_password_info.password
            FROM sidewalk_login.sidewalk_user
            JOIN sidewalk_login.user_role ON user_role.user_id = sidewalk_user.user_id
            JOIN sidewalk_login.user_login_info ON user_login_info.user_id = sidewalk_user.user_id
            JOIN sidewalk_login.login_info ON login_info.login_info_id = user_login_info.login_info_id
            JOIN sidewalk_login.user_password_info ON user_password_info.login_info_id = login_info.login_info_id
            WHERE sidewalk_user.user_id = $userId""".as[(String, String, String, String, String)]
    ).head

  /** @return The account's registered_at (as text, to compare exactly), registered_city_id and last_sign_in_at. */
  private def registrationOf(userId: String): (Option[String], Option[String], Option[String]) =
    runAccounts(
      sql"""SELECT registered_at::text, registered_city_id, last_sign_in_at::text FROM sidewalk_login.sidewalk_user
            WHERE user_id = $userId""".as[(Option[String], Option[String], Option[String])]
    ).head

  private lazy val cityId: String = app.configuration.get[String]("city-id")

  private def accountsWithEmail(email: String): Seq[String] =
    runAccounts(sql"SELECT user_id FROM sidewalk_login.sidewalk_user WHERE email = $email".as[String])

  private def authCookie(result: Future[Result]): Option[Cookie] = cookies(result).find(_.name == cookieName)

  /** @return The user these cookies sign in as, or None if they count as no session. */
  private def signedInAs(session: Seq[Cookie]): Option[String] = {
    val authenticator =
      Await.result(authenticatorService.retrieve(using FakeRequest().withCookies(session*)), 30.seconds)
    authenticator
      .filter(_.isValid)
      .flatMap(a => Await.result(authService.retrieve(a.loginInfo), 30.seconds))
      .map(_.userId)
  }

  /** Passes if a page that needs a session treats these cookies as none, sending the browser to make an account. */
  private def mustBeLoggedOut(session: Seq[Cookie]) = {
    signedInAs(session) mustBe None
    val page = route(app, FakeRequest(GET, "/dashboard").withCookies(session*)).get
    status(page) mustBe SEE_OTHER
    redirectLocation(page).getOrElse("") must startWith("/anonSignUp")
  }

  /** Passes if these cookies are a working session for `userId`, down to a page that needs one. */
  private def mustBeSignedInAs(session: Seq[Cookie], userId: String) = {
    signedInAs(session) mustBe Some(userId)
    status(route(app, FakeRequest(GET, "/dashboard").withCookies(session*)).get) mustBe OK
  }

  /** Asserts that a signed-in, non-anonymous session posting the sign-up form changes nothing and gets no cookie. */
  private def mustLeaveAccountAlone(userId: String, session: Seq[Cookie]) = {
    val before            = credentialsOf(userId)
    val (username, email) = freshCreds()

    val viaDialog = signUp(session, username, email)
    status(viaDialog) mustBe OK
    (contentAsJson(viaDialog) \ "redirect").as[String] mustBe "/explore"
    authCookie(viaDialog) mustBe None

    val viaPage = signUp(session, username, email, xhr = false)
    status(viaPage) mustBe SEE_OTHER
    redirectLocation(viaPage) mustBe Some("/explore")
    authCookie(viaPage) mustBe None

    // The destination is the caller's own page, never somewhere a crafted form names.
    val offSite = signUp(session, username, email, returnUrl = "https://example.com/elsewhere")
    (contentAsJson(offSite) \ "redirect").as[String] mustBe "/"

    credentialsOf(userId) mustBe before
    accountsWithEmail(email) mustBe empty
    signedInAs(session) mustBe Some(userId)
  }

  "POST /signUp from a signed-in account" should {
    "change nothing for a registered user, and send them back to their page" in {
      val (userId, _, session) = signUpFreshUser()
      credentialsOf(userId)._4 mustBe Role.Registered.name
      mustLeaveAccountAlone(userId, session)
    }

    "change nothing for an administrator" in {
      val session = sessionAs(Role.Administrator)
      val userId  = userIdOf(session)
      createdUserIds += userId
      mustLeaveAccountAlone(userId, session)
      credentialsOf(userId)._4 mustBe Role.Administrator.name
    }
  }

  "POST /signUp from an anonymous session" should {
    "register that account, with a cookie that signs in and the old one that no longer does" in {
      val (anonId, anonCookies) = anonSession()
      val (username, email)     = freshCreds()

      val response = signUp(anonCookies, username, email)
      status(response) mustBe OK
      val (savedUsername, savedEmail, savedKey, savedRole, _) = credentialsOf(anonId)
      (savedUsername, savedEmail, savedKey, savedRole) mustBe ((username, email, email, Role.Registered.name))

      // The guest cookie names the guest email, which no account has any more.
      mustBeSignedInAs(cookies(response).toSeq, anonId)
      mustBeLoggedOut(anonCookies)
    }

    "let exactly one of two identical submissions through, turning the other away cleanly" in {
      val (anonId, anonCookies) = anonSession()
      val (username, email)     = freshCreds()

      val both              = Seq(signUp(anonCookies, username, email), signUp(anonCookies, username, email))
      val (winners, losers) = both.partition(authCookie(_).isDefined)
      winners.size mustBe 1
      status(winners.head) mustBe OK
      // The other is sent on its way if it lost the race for the account, or told the email is taken if it arrived
      // after the winner had finished; never an error page.
      losers.size mustBe 1
      Seq(OK, CONFLICT) must contain(status(losers.head))

      accountsWithEmail(email) mustBe Seq(anonId)
      mustBeSignedInAs(cookies(winners.head).toSeq, anonId)
    }
  }

  "AuthenticationService.createUser" should {
    def userWith(userId: String): SidewalkUserWithRole = {
      val (username, email) = freshCreds()
      SidewalkUserWithRole(userId, username, email, Role.Registered, communityService = false, infra3dAccess = false,
        measurementSystem = None)
    }

    "refuse to transfer an account that is not anonymous, writing nothing" in {
      val (registeredId, _, _) = signUpFreshUser()
      val before               = credentialsOf(registeredId)
      val user                 = userWith(registeredId)

      // oldUserId equal to the user's own id is what selects the transfer; anything else would be a plain insert.
      val attempt = authService.createUser(user, CredentialsProvider.ID, somePassword, Some(registeredId))
      Await.result(attempt.failed, 60.seconds) mustBe an[AccountNotAnonymousException]

      credentialsOf(registeredId) mustBe before
      accountsWithEmail(user.email) mustBe empty
    }

    "convert an anonymous account once when two transfers race, leaving one submission's details whole" in {
      val (anonId, _) = anonSession()
      val candidates  = Seq(userWith(anonId), userWith(anonId))

      val attempts = candidates.map { user =>
        authService
          .createUser(user, CredentialsProvider.ID, somePassword, Some(anonId))
          .map(Right(_))
          .recover { case e: AccountNotAnonymousException => Left(e) }
      }
      val outcomes = Await.result(Future.sequence(attempts), 60.seconds)
      outcomes.count(_.isRight) mustBe 1
      outcomes.count(_.isLeft) mustBe 1

      val winner                          = outcomes.collectFirst { case Right(user) => user }.get
      val (username, email, key, role, _) = credentialsOf(anonId)
      (username, email, key, role) mustBe ((winner.username, winner.email, winner.email, Role.Registered.name))
      val loser = candidates.find(_.email != winner.email).get
      accountsWithEmail(loser.email) mustBe empty

      // The winner registered it, here (#6196), and a later attempt, which fails as the loser did, leaves that alone.
      val registered = registrationOf(anonId)
      registered._1 mustBe defined
      registered._2 mustBe Some(cityId)
      registered._3 mustBe registered._1
      val again = authService.createUser(userWith(anonId), CredentialsProvider.ID, somePassword, Some(anonId))
      Await.result(again.failed, 60.seconds) mustBe an[AccountNotAnonymousException]
      registrationOf(anonId) mustBe registered
    }

    "write no registration when a transfer is refused (#6196)" in {
      // Promoted straight in the DB, so it has no registration date for a wrongly allowed transfer to fill.
      val session = sessionAs(Role.Administrator)
      val adminId = userIdOf(session)
      createdUserIds += adminId
      registrationOf(adminId) mustBe ((None, None, None))

      val attempt = authService.createUser(userWith(adminId), CredentialsProvider.ID, somePassword, Some(adminId))
      Await.result(attempt.failed, 60.seconds) mustBe an[AccountNotAnonymousException]
      registrationOf(adminId) mustBe ((None, None, None))
    }
  }
}
