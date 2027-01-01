package controllers

import com.google.inject.Provider
import org.apache.pekko.stream.Materializer
import org.scalatestplus.play.guice.GuiceOneAppPerSuite
import play.api.Application
import play.api.inject.bind
import play.api.inject.guice.GuiceApplicationBuilder
import play.api.test.CSRFTokenHelper.*
import play.api.test.FakeRequest
import play.api.test.Helpers.*
import service.{AccountNotAnonymousException, AuthenticationService, AuthenticationServiceImpl}
import util.{AnonSession, RoleSession, SidewalkSpec, SignedUpAccounts}

import java.lang.reflect.{InvocationHandler, InvocationTargetException, Method, Proxy}
import java.util.UUID
import javax.inject.Inject
import scala.concurrent.Future

/**
 * The real authentication service, except that a `createUser` asked to convert an existing account always reports
 * it as no longer anonymous: the state a sign-up finds when another submission converted the account after this
 * one's own role check.
 */
class LostRaceAuthenticationService @Inject() (real: AuthenticationServiceImpl)
    extends Provider[AuthenticationService] {

  /** @return A proxy passing every call but `createUser` to the real service. */
  override def get(): AuthenticationService = {
    val handler = new InvocationHandler {
      override def invoke(proxy: AnyRef, method: Method, args: Array[AnyRef]): AnyRef =
        // A transfer is the call naming an existing account; plain inserts (anonymous sign-ups) go through.
        if (method.getName == "createUser" && args.exists(_.isInstanceOf[Some[?]]))
          Future.failed(AccountNotAnonymousException("raced"))
        else
          try method.invoke(real, Option(args).getOrElse(Array.empty[AnyRef])*)
          catch { case e: InvocationTargetException => throw e.getCause }
    }
    Proxy
      .newProxyInstance(getClass.getClassLoader, Array(classOf[AuthenticationService]), handler)
      .asInstanceOf[AuthenticationService]
  }
}

/**
 * What `POST /signUp` answers when the account it set out to convert stopped being anonymous before the write. Two
 * real requests only land in that window by luck, so the service is made to report it every time.
 *
 * Requires a Postgres+PostGIS database (DATABASE_URL / DATABASE_USER / DATABASE_PASSWORD, as in dev/CI).
 */
class SignUpLostRaceSpec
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
      .overrides(bind[AuthenticationService].toProvider[LostRaceAuthenticationService])
      .build()

  given mat: Materializer = app.materializer

  private val cookieName: String = app.configuration.get[String]("silhouette.authenticator.cookieName")

  "POST /signUp that loses the race for its anonymous account" should {
    "send the caller on to their page, writing nothing and signing nobody in" in {
      val session = freshAnonSession()
      val anonId  = userIdOf(session)
      createdUserIds += anonId
      val tag   = UUID.randomUUID().toString.replace("-", "").take(20)
      val email = s"spec.$tag@example.test"

      def submit(xhr: Boolean) = {
        val request = FakeRequest(POST, "/signUp")
          .withCookies(session*)
          .withFormUrlEncodedBody(
            "username"        -> s"spec$tag",
            "email"           -> email,
            "password"        -> signUpPassword,
            "passwordConfirm" -> signUpPassword,
            "terms"           -> "true",
            "returnUrl"       -> "/explore"
          )
        route(
          app,
          (if (xhr) request.withHeaders("X-Requested-With" -> "XMLHttpRequest") else request).withCSRFToken
        ).get
      }

      val viaDialog = submit(xhr = true)
      status(viaDialog) mustBe OK
      (contentAsJson(viaDialog) \ "redirect").as[String] mustBe "/explore"
      cookies(viaDialog).find(_.name == cookieName) mustBe None

      val viaPage = submit(xhr = false)
      status(viaPage) mustBe SEE_OTHER
      redirectLocation(viaPage) mustBe Some("/explore")
      cookies(viaPage).find(_.name == cookieName) mustBe None

      import models.utils.MyPostgresProfile.api.*
      runAccounts(sql"SELECT user_id FROM sidewalk_login.sidewalk_user WHERE email = $email".as[String]) mustBe empty
    }
  }
}
