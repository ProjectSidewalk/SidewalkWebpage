package controllers

import models.user.*
import models.utils.MyPostgresProfile.api.given
import org.apache.pekko.stream.Materializer
import org.scalatestplus.play.guice.GuiceOneAppPerSuite
import play.api.Application
import play.api.cache.AsyncCacheApi
import play.api.db.slick.DatabaseConfigProvider
import play.api.inject.bind
import play.api.inject.guice.GuiceApplicationBuilder
import play.api.test.CSRFTokenHelper.*
import play.api.test.FakeRequest
import play.api.test.Helpers.*
import play.silhouette.api.util.PasswordHasher
import service.{AuthenticationService, AuthenticationServiceImpl, ConfigService}
import util.{SidewalkSpec, SignedUpAccounts}

import javax.inject.Inject
import scala.concurrent.{ExecutionContext, Future}

/** The real authentication service, except that recording a sign-in always fails. */
class FailingSignInStampService @Inject() (
    dbProvider: DatabaseConfigProvider,
    hasher: PasswordHasher,
    cache: AsyncCacheApi,
    sidewalkUsers: SidewalkUserTable,
    loginInfos: LoginInfoTable,
    userLoginInfos: UserLoginInfoTable,
    userPasswordInfos: UserPasswordInfoTable,
    userRoles: UserRoleTable,
    userStats: UserStatTable,
    userAccountStates: UserAccountStateTable,
    authTokens: AuthTokenTable,
    config: ConfigService
)(using ec: ExecutionContext)
    extends AuthenticationServiceImpl(dbProvider, hasher, cache, sidewalkUsers, loginInfos, userLoginInfos,
      userPasswordInfos, userRoles, userStats, userAccountStates, authTokens, config) {
  override def recordSignIn(userId: String): Future[Unit] =
    Future.failed(RuntimeException("SignInStampFailureSpec: recording the sign-in failed on purpose"))
}

/**
 * The last-sign-in date is bookkeeping (#6196), so failing to record it must never cost anyone their sign-in.
 *
 * Requires a Postgres+PostGIS database (DATABASE_URL / DATABASE_USER / DATABASE_PASSWORD, as in dev/CI).
 */
class SignInStampFailureSpec extends SidewalkSpec with SignedUpAccounts with GuiceOneAppPerSuite {

  override def fakeApplication(): Application =
    GuiceApplicationBuilder()
      .disable[modules.ActorModule]
      .configure("rate-limit.enabled" -> false)
      .overrides(bind[AuthenticationService].to[FailingSignInStampService])
      .build()

  given mat: Materializer = app.materializer

  "Signing in when the sign-in date can't be saved" should {
    "still sign the person in, with their cookie" in {
      val (userId, email, _) = signUpFreshUser()
      val lastSignIn         = sql"SELECT last_sign_in_at::text FROM sidewalk_login.sidewalk_user WHERE user_id = $userId"
      val atSignUp           = runAccounts(lastSignIn.as[Option[String]]).head

      val response = route(
        app,
        FakeRequest(POST, "/authenticate/credentials")
          .withHeaders("X-Requested-With" -> "XMLHttpRequest")
          .withFormUrlEncodedBody("email" -> email, "password" -> signUpPassword, "rememberMe" -> "false")
          .withCSRFToken
      ).get
      status(response) mustBe OK
      (contentAsJson(response) \ "redirect").asOpt[String] mustBe defined
      cookies(response).exists(_.name.toLowerCase.contains("authenticator")) mustBe true

      // The stub really did stand in for the real service: nothing moved the date.
      runAccounts(lastSignIn.as[Option[String]]).head mustBe atSignUp
    }
  }
}
