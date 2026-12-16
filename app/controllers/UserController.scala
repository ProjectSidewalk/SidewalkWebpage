package controllers

import controllers.base.*
import controllers.helper.ControllerUtils
import controllers.helper.ControllerUtils.{
  clearUtmCookie,
  fieldErrorJson,
  formErrorsJson,
  parseURL,
  publicBaseUrl,
  safeLocalPath
}
import forms.*
import models.auth.{DefaultEnv, RememberMeSettings}
import models.user.{NewsEmailOptOutSource, Role, SidewalkUserWithRole, UserUtm}
import models.utils.{IpAddress, ProfanityGuard}
import play.api.i18n.Messages
import play.api.libs.json.Json
import play.api.libs.mailer.{Email, MailerClient}
import play.api.mvc.{AnyContent, DiscardingCookie, Request, RequestHeader, Result}
import play.api.{Configuration, Logger}
import play.silhouette.api.*
import org.postgresql.util.{PSQLException, PSQLState}
import play.silhouette.api.exceptions.ProviderException
import play.silhouette.api.util.PasswordHasher
import play.silhouette.impl.exceptions.IdentityNotFoundException
import play.silhouette.impl.providers.CredentialsProvider

import java.time.OffsetDateTime
import java.util.UUID
import javax.inject.*
import scala.concurrent.{blocking, ExecutionContext, Future}
import scala.util.Random
import scala.util.control.NonFatal

@Singleton
class UserController @Inject() (
    cc: CustomControllerComponents,
    config: Configuration,
    val silhouette: Silhouette[DefaultEnv],
    configService: service.ConfigService,
    authenticationService: service.AuthenticationService,
    userService: service.UserService,
    passwordHasher: PasswordHasher,
    rememberMeSettings: RememberMeSettings,
    mailerClient: MailerClient,
    rateLimiter: service.RateLimiter
)(using ec: ExecutionContext, assets: AssetsFinder)
    extends CustomBaseController(cc) {
  import UserController.*

  given Configuration = config
  private val logger  = Logger(this.getClass)

  /**
   * True when the auth dialog submitted via fetch and wants JSON back instead of a redirect/page.
   */
  private def wantsJson(using request: play.api.mvc.RequestHeader): Boolean =
    request.headers.get("X-Requested-With").contains("XMLHttpRequest")

  /**
   * Counts this attempt against a named rate limit's keys; if any is exceeded, returns a ready 429, else `None`.
   *
   * On by default via `rate-limit.enabled` (see `RateLimiter`). Every key is counted (so IP- and email-scoped limits
   * both register the attempt) before deciding. Suits the endpoints whose cost is the request itself — a bcrypt hash,
   * a mailer send — where a legitimate caller has to pay too; `failureThrottled` covers the ones that should only
   * charge for failures.
   *
   * @param name     The `rate-limit.<name>` block to read the max/window from.
   * @param keys     The keys to count this attempt against (e.g. IP and email scopes).
   * @param redirect Where the no-JS fallback should bounce to when throttled.
   * @return `Some(result)` if throttled, `None` if the attempt is allowed.
   */
  private def rateLimited(name: String, keys: Seq[String], redirect: String)(using
      request: play.api.mvc.RequestHeader
  ): Option[play.api.mvc.Result] = {
    val limit       = rateLimiter.limit(name)
    val blockedKeys = keys.filterNot(k => rateLimiter.allow(k, limit))
    if (blockedKeys.isEmpty) None else Some(throttledResponse(blockedKeys, limit, redirect))
  }

  /**
   * Reports whether `key` has already spent a named limit's budget, without counting the current attempt.
   *
   * The caller is expected to charge the budget itself — via `rateLimiter.record`/`clear` — once it knows the outcome.
   * That is what keeps a per-account sign-in throttle from being tripped by *successful* logins, which would lock out
   * a shared classroom account and would leave the counter running after the right password finally arrived.
   *
   * @param name     The `rate-limit.<name>` block to read the max/window from.
   * @param key      The single key whose budget to inspect.
   * @param redirect Where the no-JS fallback should bounce to when throttled.
   * @return `Some(result)` if already over budget, `None` if there is room.
   */
  private def failureThrottled(name: String, key: String, redirect: String)(using
      request: play.api.mvc.RequestHeader
  ): Option[play.api.mvc.Result] = {
    val limit = rateLimiter.limit(name)
    if (rateLimiter.isBlocked(key, limit)) Some(throttledResponse(Seq(key), limit, redirect)) else None
  }

  /**
   * The throttle response: JSON for async submits, a flashed redirect for the no-JS fallback, so both surfaces show
   * the same message.
   *
   * @param blockedKeys The tripped keys, whose windows set the honest `Retry-After`.
   * @param limit       The limit they tripped; its window is the fallback when a key has no live window.
   * @param redirect    Where the no-JS fallback should bounce to.
   */
  private def throttledResponse(blockedKeys: Seq[String], limit: service.RateLimiter.Limit, redirect: String)(using
      request: play.api.mvc.RequestHeader
  ): play.api.mvc.Result = {
    // Quote the longest wait among the tripped scopes, from when its window actually clears (#4740).
    val retryAfter = blockedKeys.flatMap(rateLimiter.retryAfterSeconds).reduceOption(_ max _)
    val msg        = Messages("authenticate.error.too.many")
    val result     =
      if (wantsJson) TooManyRequests(fieldErrorJson("_summary", msg))
      else Redirect(redirect).flashing("error" -> msg)
    result.withHeaders("Retry-After" -> retryAfter.getOrElse(limit.window.toSeconds).toString)
  }

  /**
   * Handles the Sign In action.
   */
  def signIn() = silhouette.UserAwareAction.async { implicit request =>
    if (request.identity.isEmpty || request.identity.get.role == Role.Anonymous) {
      configService.getCommonPageData(request2Messages.lang).map { commonData =>
        cc.loggingService.insert(request.identity.map(_.userId), request.ipAddress, "Visit_SignIn")
        Ok(views.html.authentication.signIn(SignInForm.form, commonData, request.identity))
      }
    } else Future.successful(Redirect("/"))
  }

  /**
   * Permanent redirect for the retired mobile sign-in page: the responsive /signIn serves all devices (#4884).
   *
   * The query string (e.g. the `url` return-to parameter) is carried over so old bookmarks and links keep working.
   */
  def signInMobile() = Action { (request: Request[AnyContent]) =>
    Redirect(routes.UserController.signIn().url, request.queryString, MOVED_PERMANENTLY)
  }

  /**
   * Handles the sign-up action.
   */
  def signUp() = silhouette.UserAwareAction.async { implicit request =>
    if (request.identity.isEmpty || request.identity.get.role == Role.Anonymous) {
      configService.getCommonPageData(request2Messages.lang).map { commonData =>
        cc.loggingService.insert(request.identity.map(_.userId), request.ipAddress, "Visit_SignUp")
        Ok(views.html.authentication.signUp(SignUpForm.form, commonData, request.identity))
      }
    } else Future.successful(Redirect("/"))
  }

  /**
   * Permanent redirect for the retired mobile sign-up page: the responsive /signUp serves all devices (#4884).
   *
   * The query string (e.g. the `url` return-to parameter) is carried over so old bookmarks and links keep working.
   */
  def signUpMobile() = Action { (request: Request[AnyContent]) =>
    Redirect(routes.UserController.signUp().url, request.queryString, MOVED_PERMANENTLY)
  }

  /**
   * Signs the user out and redirects to `url`.
   *
   * Anyone else goes home instead: `url` is often a tool page, which makes a new account for a visitor without one.
   * A link from another site never signs anyone out, so other sites can't sign users out (#5706).
   */
  def signOut(url: String) = silhouette.UserAwareAction.async { implicit request =>
    val fromOtherSite = request.headers.get("Sec-Fetch-Site").contains("cross-site")
    (request.identity, request.authenticator) match {
      case _ if fromOtherSite                => Future.successful(Redirect("/"))
      case (Some(user), Some(authenticator)) =>
        cc.loggingService.insert(user.userId, request.ipAddress, "SignOut")
        silhouette.env.eventBus.publish(LogoutEvent(user, request))
        silhouette.env.authenticatorService.discard(authenticator, Redirect(safeLocalPath(url)))
      case (None, Some(authenticator)) => silhouette.env.authenticatorService.discard(authenticator, Redirect("/"))
      case _                           => Future.successful(Redirect("/"))
    }
  }

  /** Renders the forgot-password page, for signed-in users too since Settings links here (#2285). */
  def forgotPassword = silhouette.UserAwareAction.async { implicit request =>
    configService.getCommonPageData(request2Messages.lang).map { commonData =>
      cc.loggingService.insert(request.identity.map(_.userId), request.ipAddress, "Visit_ForgotPassword")
      Ok(views.html.authentication.forgotPassword(ForgotPasswordForm.form, commonData, request.identity))
    }
  }

  /**
   * Get the reset password page.
   */
  def resetPasswordPage(token: String) = silhouette.UserAwareAction.async { implicit request =>
    authenticationService.validateToken(token).flatMap {
      case Some(_) =>
        configService.getCommonPageData(request2Messages.lang).map { commonData =>
          cc.loggingService.insert(request.identity.map(_.userId), request.ipAddress, "Visit_ResetPassword")
          Ok(views.html.authentication.resetPassword(ResetPasswordForm.form, commonData, token, request.identity))
        }
      case None =>
        Future.successful(
          Redirect(routes.UserController.signIn()).flashing("error" -> Messages("reset.pw.invalid.reset.link"))
        )
    }
  }

  /**
   * Saves a page's activity string to `webpage_activity`. Works without a session too, logging no user (#4643).
   *
   * Anyone can call this, so the string's length and the rows one caller can add are both limited.
   */
  def logWebpageActivity() = cc.securityService.UserAwareAction(parse.json(maxLength = ActivityMaxBytes)) {
    implicit request =>
      val limitKey = activityLimitKey(request.identity.map(_.userId), request.ipAddress)
      val limit    = rateLimiter.limit("webpage-activity")
      val result   =
        if (!rateLimiter.allow(limitKey, limit)) {
          val retryAfter = rateLimiter.retryAfterSeconds(limitKey).getOrElse(limit.window.toSeconds)
          TooManyRequests(Json.obj("status" -> "Error", "message" -> "Too many activity log requests."))
            .withHeaders(RETRY_AFTER -> retryAfter.toString)
        } else {
          request.body.asOpt[String] match {
            case None => BadRequest(Json.obj("status" -> "Error", "message" -> "Expecting a JSON string."))
            case Some(text) if text.length > ActivityMaxChars =>
              BadRequest(
                Json.obj("status" -> "Error", "message" -> s"An activity is at most $ActivityMaxChars characters.")
              )
            case Some(text) =>
              cc.loggingService.insert(request.identity.map(_.userId), request.ipAddress, text)
              Ok(Json.obj())
          }
        }
      Future.successful(result)
  }

  /**
   * Turns the signed-in user's service-hour tracking on or off, then returns to a same-origin page.
   *
   * Powers the one-click opt-in on `/welcome` and the toggle on `/serviceHoursInstructions` (both plain form POSTs so
   * they work without JS). Anonymous users can't opt in — they're sent to sign-up instead.
   *
   * @param enabled Whether to enable (true) or disable (false) `user_settings.community_service`.
   * @param next    Same-origin path to return to; defaults to (and is constrained to) `/serviceHoursInstructions`.
   */
  def setServiceHours(enabled: Boolean, next: Option[String]) =
    cc.securityService.SecuredAction { implicit request =>
      val target = safeLocalPath(next.getOrElse("/serviceHoursInstructions"), "/serviceHoursInstructions")
      if (request.identity.role == Role.Anonymous) Future.successful(Redirect(routes.UserController.signUp()))
      else
        userService.setCommunityService(request.identity.userId, enabled).map { _ =>
          cc.loggingService.insert(request.identity.userId, request.ipAddress, s"ServiceHours_Set=$enabled")
          Redirect(target)
        }
    }

  /**
   * Authenticates a user.
   */
  def authenticate() = silhouette.UserAwareAction.async { implicit request =>
    val ipAddress: IpAddress       = request.ipAddress
    val currUserId: Option[String] = request.identity.map(_.userId)

    // Two per-IP bounds, both before any work happens. The per-minute one caps how *fast* one address can drive the
    // bcrypt path while staying generous enough for a classroom behind a single NAT; the per-hour one caps how *many*
    // accounts it can work through in a sitting, which is credential stuffing — a shape the per-account limit below is
    // blind to, since every guess there targets a different account. Both are evaluated rather than short-circuited so
    // that each records the attempt.
    val burstLimited     = rateLimited("login", Seq(s"login:ip:$ipAddress"), "/signIn")
    val sustainedLimited = rateLimited("login-ip-hourly", Seq(s"login:ip:hour:$ipAddress"), "/signIn")
    burstLimited.orElse(sustainedLimited).map(Future.successful).getOrElse {
      SignInForm.form
        .bindFromRequest()
        .fold(
          formWithErrors => {
            if (wantsJson) Future.successful(BadRequest(formErrorsJson(formWithErrors)))
            else {
              configService
                .getCommonPageData(request2Messages.lang)
                .map(commonData => {
                  BadRequest(views.html.authentication.signIn(formWithErrors, commonData, request.identity))
                })
            }
          },
          data => {
            // A user may sign in with either their email or their username (#4375). A username is resolved to its
            // email below; an unrecognized identifier passes through unchanged so authentication fails with the same
            // generic "email and password don't match" error — no account-enumeration signal.
            val identifier: String = data.email.trim

            // Per-account throttle keyed on the submitted email-or-username, which only exists after form binding.
            // This is the actual brute-force backstop (#1102): the per-IP bounds above stay generous for classrooms
            // behind one NAT, so a targeted account needs its own, tighter limit. Keyed case-insensitively and
            // length-capped so a flood of giant identifiers can't bloat the limiter's key set.
            //
            // Only *failed* attempts are charged (recorded in the ProviderException branch below, refunded on
            // success): a budget that counted successes too would lock a shared classroom account out of its own
            // logins, and would leave the counter running even after the right password arrived. The remaining
            // tradeoff is deliberate — someone who knows a username can still deny it to its owner for one window by
            // spending the budget on bad guesses, which is inherent to any per-account limit and is bounded by that
            // window. One residual: the key is the submitted string, so an account reachable by both username and
            // email has a bucket for each. Collapsing them would mean a DB lookup before the throttle, i.e. doing the
            // work the throttle exists to avoid.
            val idKey   = s"login:id:${identifier.toLowerCase.take(255)}"
            val idLimit = rateLimiter.limit("login-identifier")

            failureThrottled("login-identifier", idKey, "/signIn") match {
              case Some(throttledResult) =>
                cc.loggingService.insert(currUserId, ipAddress, s"""SignInThrottled_Email="$identifier"""")
                Future.successful(throttledResult)

              case None =>
                cc.loggingService.insert(currUserId, ipAddress, s"""SignInAttempt_Email="$identifier"""")

                // Grab the URL we want to redirect to that was passed as a hidden field in the form.
                val returnUrl = request.body.asFormUrlEncoded
                  .flatMap(_.get("returnUrl"))
                  .flatMap(_.headOption)
                  .getOrElse("/") // Default redirect path if no returnUrl.
                val (returnUrlPath, returnUrlQuery) = parseURL(returnUrl)
                // Constrain to a same-origin path so a crafted returnUrl can't open-redirect a signed-in user
                // off-site. Async submits get the destination as JSON (the dialog navigates itself); the
                // authenticator cookie is embedded into whichever result we hand Silhouette below.
                val redirectTarget = safeLocalPath(returnUrl)
                val result = if (wantsJson) Ok(Json.obj("redirect" -> redirectTarget)) else Redirect(redirectTarget)

                // Resolve the identifier to an email: pass an email through as-is; look a username up to its email;
                // and fall back to the identifier unchanged when it matches nothing, so auth fails with the generic
                // error.
                val emailFut: Future[String] =
                  if (identifier.contains("@")) Future.successful(identifier.toLowerCase)
                  else
                    authenticationService
                      .findByUsername(identifier)
                      .map(_.map(_.email).getOrElse(identifier.toLowerCase))

                // Try to authenticate the user.
                emailFut.flatMap { email =>
                  authenticationService
                    .authenticate(email, data.password)
                    .flatMap { loginInfo =>
                      authenticationService.retrieve(loginInfo).flatMap {
                        case Some(user) =>
                          // Correct credentials: refund the account's budget so a run of typos doesn't follow the
                          // user into their next session.
                          rateLimiter.clear(idKey)
                          silhouette.env.authenticatorService
                            .create(loginInfo)
                            .map { authenticator =>
                              if (data.rememberMe)
                                authenticator.copy(cookieMaxAge = Some(rememberMeSettings.cookieMaxAge))
                              else authenticator
                            }
                            .flatMap { authenticator =>
                              // Log successful sign in attempt.
                              val activity: String = s"""SignInSuccess_Email="${user.email}""""
                              cc.loggingService.insert(user.userId, ipAddress, activity)

                              // Sign in the user.
                              silhouette.env.eventBus.publish(LoginEvent(user, request))
                              for {
                                v      <- silhouette.env.authenticatorService.init(authenticator)
                                signIn <- silhouette.env.authenticatorService.embed(v, result)
                                _      <- saveUtms(user.userId)
                              } yield clearUtmCookie(signIn, config)
                            }
                        case None =>
                          // Log failed sign-in due to a database issue.
                          val activity: String = s"""SignInFailed_Email="$email"_Reason="user not found in db""""
                          cc.loggingService.insert(currUserId, ipAddress, activity)
                          Future.failed(IdentityNotFoundException("Couldn't find the user in db"))
                      }
                    }
                    .recover {
                      case e: ProviderException =>
                        // A rejected credential is exactly what the per-account budget is for, so charge it here and
                        // nowhere else. The generic branch below deliberately doesn't: an outage on our side must not
                        // spend a real user's budget.
                        rateLimiter.record(idKey, idLimit)

                        // Log failed sign-in due to invalid credentials. Should be the only reason for a failure.
                        val activity: String = s"""SignInFailed_Email="$email"_Reason="invalid credentials""""
                        cc.loggingService.insert(currUserId, ipAddress, activity)

                        if (wantsJson)
                          Unauthorized(
                            fieldErrorJson("_summary", Messages("authenticate.error.invalid.credentials.detail"))
                          )
                        else
                          Redirect("/signIn", returnUrlQuery + ("url" -> Seq(returnUrlPath)))
                            .flashing("error" -> Messages("authenticate.error.invalid.credentials"))
                      case e: Exception =>
                        val activity: String = s"""SignInFailed_Email="$email"_Reason="unexpected""""
                        cc.loggingService.insert(currUserId, ipAddress, activity)

                        if (wantsJson)
                          InternalServerError(fieldErrorJson("_summary", Messages("authenticate.error.generic")))
                        else
                          Redirect("/signIn", returnUrlQuery + ("url" -> Seq(returnUrlPath)))
                            .flashing("error" -> "Unexpected error")
                    }
                }
            }
          }
        )
    }
  }

  /**
   * Registers a new user.
   */
  def signUpPost() = silhouette.UserAwareAction.async { implicit request =>
    val ipAddress: IpAddress       = request.ipAddress
    val oldUserId: Option[String]  = request.identity.map(_.userId)
    val anonUserId: Option[String] = request.identity.filter(_.role == Role.Anonymous).map(_.userId)

    // Grab the URL we want to redirect to that was passed as a hidden field in the form.
    val returnUrl: String = request.body.asFormUrlEncoded
      .flatMap(_.get("returnUrl"))
      .flatMap(_.headOption)
      .getOrElse("/") // Default redirect path if no returnUrl.
    val (returnUrlPath, returnUrlQuery) = parseURL(returnUrl)

    /** Sends a caller who already has a registered account on to the page they were on, writing nothing. */
    def alreadySignedIn(): Future[play.api.mvc.Result] = {
      cc.loggingService.insert(oldUserId, ipAddress, "SignUp_Rejected_AlreadySignedIn")
      val target = safeLocalPath(returnUrl)
      Future.successful(if (wantsJson) Ok(Json.obj("redirect" -> target)) else Redirect(target))
    }
    val isSignedIn: Boolean = request.identity.exists(_.role != Role.Anonymous)

    // Per-IP throttle on account creation, checked pre-bind so rejected POSTs count too — each one still costs a form
    // bind and, past it, a bcrypt hash.
    val refusal = rateLimited("signup", Seq(s"signup:ip:$ipAddress"), "/signUp")
      .map(Future.successful)
      .orElse(Option.when(isSignedIn)(alreadySignedIn()))
    refusal.getOrElse {
      SignUpForm.form
        .bindFromRequest()
        .fold(
          formWithErrors => {
            // Errors determined by the form validation in SignUpForm.scala show up here.
            if (wantsJson) Future.successful(BadRequest(formErrorsJson(formWithErrors)))
            else
              Future.successful(
                Redirect("/signUp", returnUrlQuery + ("url" -> Seq(returnUrlPath)))
                  .flashing(
                    "error" -> Messages(formWithErrors.errors.headOption.map(_.message).getOrElse("unknown.error"))
                  )
              )
          },
          data => {
            val email: String = data.email.toLowerCase

            // Every new registration lands on /welcome, which hands the interrupted page back via ?next=.
            // safeLocalPath constrains returnUrl to a same-origin path (open-redirect guard).
            val resumeUrl: String   = safeLocalPath(returnUrl)
            val redirectUrl: String = s"/welcome?next=${java.net.URLEncoder.encode(resumeUrl, "UTF-8")}"
            val result              = if (wantsJson) Ok(Json.obj("redirect" -> redirectUrl)) else Redirect(redirectUrl)

            /** One rejection shape for both submit modes: JSON for the dialog, flash-redirect for the no-JS pages. */
            def rejection(logLabel: String, field: String, message: String, status: Status = BadRequest) = {
              cc.loggingService.insert(oldUserId, ipAddress, logLabel)
              if (wantsJson) Future.successful(status(fieldErrorJson(field, message)))
              else
                Future.successful(
                  Redirect("/signUp", returnUrlQuery + ("url" -> Seq(returnUrlPath))).flashing("error" -> message)
                )
            }

            (for {
              userFromEmail: Option[SidewalkUserWithRole]    <- authenticationService.findByEmail(email)
              userFromUsername: Option[SidewalkUserWithRole] <- authenticationService.findByUsername(data.username)
            } yield {
              // Cheap, pure moderation check first; then uniqueness. "user.exists" is overriding a Play default key.
              if (!ProfanityGuard.isClean(data.username)) {
                rejection(
                  "Inappropriate_Username_Error",
                  "username",
                  Messages("authenticate.error.username.inappropriate")
                )
              } else if (userFromEmail.isDefined) {
                rejection("Duplicate_Email_Error", "email", Messages("user.exists"), Conflict)
              } else if (userFromUsername.isDefined) {
                rejection(
                  "Duplicate_Username_Error",
                  "username",
                  Messages("authenticate.error.username.exists"),
                  Conflict
                )
              } else {
                // If username and email are unique, create the new user.
                val loginInfo         = LoginInfo(CredentialsProvider.ID, email)
                val newUserId: String = anonUserId.getOrElse(UUID.randomUUID().toString)
                val newUser           =
                  SidewalkUserWithRole(newUserId, data.username, email, Role.Registered, communityService = false,
                    false, measurementSystem = None)
                val pwInfo              = passwordHasher.hash(data.password)
                val newsEmailPreChecked = configService.getNewsEmailPreChecked

                (for {
                  user          <- authenticationService.createUser(newUser, CredentialsProvider.ID, pwInfo, anonUserId)
                  authenticator <- silhouette.env.authenticatorService.create(loginInfo)
                  value         <- silhouette.env.authenticatorService.init(authenticator)
                  result        <- silhouette.env.authenticatorService.embed(value, result)
                  _             <- saveUtms(user.userId)
                  // A box left at its default writes nothing. Ticking a box that started unchecked is consent; an
                  // unchecked box is an opt-out, recorded as turned off or left off.
                  _ <- (data.newsEmail, newsEmailPreChecked) match {
                    case (true, true)  => Future.successful(0)
                    case (true, false) => userService.consentToNewsEmail(user.userId)
                    case (false, true) =>
                      userService.optOutOfNewsEmail(user.userId, NewsEmailOptOutSource.SignUpOptedOut)
                    case (false, false) =>
                      userService.optOutOfNewsEmail(user.userId, NewsEmailOptOutSource.SignUpNotOptedIn)
                  }
                } yield {
                  // Log the sign-up/in.
                  cc.loggingService.insert(user.userId, ipAddress, "SignUp")
                  cc.loggingService.insert(user.userId, ipAddress, "SignIn")
                  if (data.newsEmail != newsEmailPreChecked) {
                    val _ = cc.loggingService.insert(
                      user.userId,
                      ipAddress,
                      s"Click_module=NewsEmail_subscribed=${data.newsEmail}_source=SignUp"
                    )
                  }

                  silhouette.env.eventBus.publish(SignUpEvent(user, request))
                  silhouette.env.eventBus.publish(LoginEvent(user, request))
                  clearUtmCookie(result, config)
                }).recoverWith {
                  // Two sign-ups for one email or username at once both pass the checks above, or the account holding
                  // it has no role row and is invisible to them; either way the schema rejects the second insert.
                  case e: PSQLException if e.getSQLState == PSQLState.UNIQUE_VIOLATION.getState =>
                    if (e.getServerErrorMessage.getConstraint == "sidewalk_user_username_key")
                      rejection(
                        "Duplicate_Username_Error",
                        "username",
                        Messages("authenticate.error.username.exists"),
                        Conflict
                      )
                    else rejection("Duplicate_Email_Error", "email", Messages("user.exists"), Conflict)
                  // Lost a race, e.g. a double submit whose other half registered the account first.
                  case _: service.AccountNotAnonymousException => alreadySignedIn()
                }
              }
            }).flatMap(identity) // Flatten the Future[Future[T]] to Future[T].
          }
        )
    }
  }

  /**
   * The post-registration welcome page: confirms the account and shows what it unlocks (#4375).
   *
   * Rendered only for signed-in, non-anonymous users so a stray hit (or an anonymous auto-signup) can't land here.
   *
   * @param next Same-origin path to resume via the "Keep exploring" CTA; defaults to /explore.
   */
  def welcome(next: Option[String]) = silhouette.UserAwareAction.async { implicit request =>
    request.identity match {
      case Some(user) if user.role != Role.Anonymous =>
        for {
          commonData <- configService.getCommonPageData(request2Messages.lang)
          privacy    <- userService.getPrivacySettings(user.userId)
        } yield {
          cc.loggingService.insert(user.userId, request.ipAddress, "Visit_Welcome")
          val resumeUrl = safeLocalPath(next.getOrElse("/explore"), "/explore")
          // Landing on a generic entry point isn't an interruption worth naming; anything else is a page the user
          // was pulled out of mid-task, and the CTA should say so rather than read as "go start something new".
          val resumedPath                    = resumeUrl.takeWhile(_ != '?')
          val resumed                        = resumedPath != "/" && resumedPath != "/explore"
          val (onLeaderboard, publicProfile) = privacy.getOrElse(configService.defaultPrivacyFlags)
          Ok(
            views.html.authentication.welcome(commonData, user, resumeUrl, resumed, onLeaderboard, publicProfile,
              configService.getPrivateProfilesByDefault)
          )
        }
      case _ => Future.successful(Redirect("/"))
    }
  }

  /**
   * Where a visitor with no account is sent on the way to a page that needs one (#6145). A crawler gets the
   * "Continue" page, which makes nothing by being opened: its script asks [[createAnonAccount]] once a person has
   * acted. A visitor whose browser says a person already has is given the account here and never sees the page.
   *
   * @param url The page the visitor asked for.
   */
  def signUpAnon(url: String) = silhouette.UserAwareAction.async { implicit request =>
    val qString = request.queryString.-("url")
    val target  = safeLocalPath(url)
    request.identity match {
      case Some(_) => Future.successful(Redirect(target, qString))
      // Over the limit, they get the page, whose own request is the one that reports it.
      case None if ControllerUtils.personActedEarlier(request) && anonSignUpRetryAfter.isEmpty =>
        signUpAnonUser(target, qString, actedEarlier = true)
      case None =>
        configService
          .getCommonPageData(request2Messages.lang)
          .map(commonData => noStore(Ok(views.html.authentication.anonSignUp(commonData))))
    }
  }

  /**
   * Makes an anonymous account for a visitor who has none, and signs them in.
   *
   * @param url The page to go to next. A form post is redirected there; a fetch is told it as JSON.
   */
  def createAnonAccount(url: String) = silhouette.UserAwareAction.async { implicit request =>
    val qString = request.queryString.-("url") // Query string to pass along; remove the url parameter.
    val target  = safeLocalPath(url)
    request.identity match {
      case Some(_) => Future.successful(nextPage(target, qString))
      case None    =>
        anonSignUpRetryAfter match {
          // Not rateLimited(), whose no-JS branch redirects: the Continue page shows this answer as its error, so
          // it must stay a plain 429.
          case Some(retryAfter) =>
            Future.successful(
              TooManyRequests(Messages("authenticate.error.too.many"))
                .withHeaders("Retry-After" -> retryAfter.toString)
            )
          case None => signUpAnonUser(target, qString)
        }
    }
  }

  /**
   * Counts one anonymous sign-up against the caller's address. Each costs a bcrypt hash and inserts across several
   * tables, unauthenticated, so it needs its own IP bound.
   *
   * @return How many seconds to wait, if this address has asked too often; None if it may go ahead.
   */
  private def anonSignUpRetryAfter(using request: RequestHeader): Option[Long] = {
    val anonKey   = s"anon-signup:ip:${request.ipAddress}"
    val anonLimit = rateLimiter.limit("anon-signup")
    if (rateLimiter.allow(anonKey, anonLimit)) None
    else Some(rateLimiter.retryAfterSeconds(anonKey).getOrElse(anonLimit.window.toSeconds))
  }

  /**
   * @return Where a visitor who asked for an account goes next: as JSON for a fetch, which can't read where a
   *         redirect points without following it, else as the redirect itself.
   */
  private def nextPage(target: String, qString: Map[String, Seq[String]])(using request: RequestHeader): Result = {
    val redirect = Redirect(target, qString)
    if (wantsJson) Ok(Json.obj("next" -> redirect.header.headers(LOCATION))) else redirect
  }

  /**
   * Creates an anon user with a random username and password, signs them in, and sends them on to `target`.
   *
   * @param actedEarlier Whether the account is given on the browser's word that a person acted on an earlier page.
   */
  private def signUpAnonUser(target: String, qString: Map[String, Seq[String]], actedEarlier: Boolean = false)(using
      request: play.silhouette.api.actions.UserAwareRequest[DefaultEnv, play.api.mvc.AnyContent]
  ): Future[play.api.mvc.Result] = {
    val randomPassword: String = Random.alphanumeric take 16 mkString ""
    val pwInfo                 = passwordHasher.hash(randomPassword)

    for {
      newAnonUser: SidewalkUserWithRole <- authenticationService.generateUniqueAnonUser()
      loginInfo: LoginInfo = LoginInfo(CredentialsProvider.ID, newAnonUser.email)

      user          <- authenticationService.createUser(newAnonUser, loginInfo.providerID, pwInfo, oldUserId = None)
      authenticator <- silhouette.env.authenticatorService.create(loginInfo)
      value         <- silhouette.env.authenticatorService.init(authenticator)
      // Strip UTM params from the next page's URL to avoid double-capture in index().
      qStringNoUtm = qString.filterNot { case (k, _) => k.startsWith("utm_") }
      result <- silhouette.env.authenticatorService.embed(value, nextPage(target, qStringNoUtm))

      _ <- saveUtms(user.userId, ControllerUtils.utmParams(qString))
    } yield {
      // Log the anon sign-up along with url and query string of the page they came from.
      val activityStr =
        if (qString.isEmpty) s"""AnonAutoSignUp_url="$target""""
        else s"""AnonAutoSignUp_url="$target?${qString.map { case (k, v) => k + "=" + v.mkString }.mkString("&")}""""
      cc.loggingService.insert(user.userId, request.ipAddress, activityStr)
      // Tells who never saw the Continue page, who passed it unnoticed, and who had to find its button (#6145).
      val sawNoPage = Option.when(actedEarlier)("AnonSignUp_ActedEarlier")
      val waited    = request.headers.get("X-Waited-Ms").flatMap(_.toIntOption).filter(_ >= 0)
      (sawNoPage ++ waited.map(ms => s"AnonSignUp_WaitedMs=$ms")).foreach { activity =>
        cc.loggingService.insert(user.userId, request.ipAddress, activity)
      }

      silhouette.env.eventBus.publish(SignUpEvent(user, request))
      silhouette.env.eventBus.publish(LoginEvent(user, request))

      // The cookie that says a person acted is spent on this one account. If the browser then drops the account's
      // own cookie and comes back, it gets the Continue page and its message, not another account and redirect.
      clearUtmCookie(result, config).discardingCookies(DiscardingCookie(ControllerUtils.PersonActedCookieName))
    }
  }

  /**
   * Credits campaign visits to an account that just signed up or in: those held in the cookie, then the link's own.
   * Best-effort, since analytics must never block an account; rows go in oldest first so their ids follow visit order.
   *
   * @param linkUtm Campaign params on the current request's link.
   * @return        Completes even if the write fails.
   */
  private def saveUtms(userId: String, linkUtm: Map[String, String] = Map.empty)(using
      request: RequestHeader
  ): Future[Unit] = {
    val linkVisit = Option.when(linkUtm.nonEmpty)(
      UserUtm.fromParams(userId, linkUtm, configService.getCityId, OffsetDateTime.now)
    )
    val visits = ControllerUtils.utmVisitsFromCookie(request).map(_.copy(userId = userId)) ++ linkVisit
    visits
      .foldLeft(Future.unit)((prev, visit) => prev.flatMap(_ => userService.insertUserUtm(visit).map(_ => ())))
      .recover { case e => logger.error(s"Failed to save campaign visits for user $userId", e) }
  }

  /**
   * Sends password reset instructions to the submitted email when it belongs to an account.
   *
   * The confirmation is the same whether or not the address is registered; only a failed send is reported to the
   * user (#4531).
   */
  def submitForgottenPassword = silhouette.UserAwareAction.async { implicit request =>
    val ipAddress: IpAddress   = request.ipAddress
    val userId: Option[String] = request.identity.map(_.userId)

    // Per-IP throttle on reset requests; the per-target-email one is post-bind, further down.
    rateLimited("forgot", Seq(s"forgot:ip:$ipAddress"), "/forgotPassword").map(Future.successful).getOrElse {

      ForgotPasswordForm.form
        .bindFromRequest()
        .fold(
          form =>
            configService.getCommonPageData(request2Messages.lang).map { commonData =>
              BadRequest(views.html.authentication.forgotPassword(form, commonData, request.identity))
            },
          email => {
            // Per-target-email throttle (only possible after form binding) so one address can't be reset-mail bombed
            // from many IPs; the pre-bind check above bounds per-IP volume. Same block, disjoint key namespaces.
            rateLimited("forgot", Seq(s"forgot:email:${email.trim.toLowerCase.take(255)}"), "/forgotPassword")
              .map(Future.successful)
              .getOrElse(submitForgottenPasswordForEmail(email, userId, ipAddress))
          }
        )
    }
  }

  /**
   * Emails password reset instructions to `email` if it belongs to an account.
   *
   * An unknown address and a delivered email get the same confirmation, so the response never says whether an
   * address is registered. A send that fails is the one exception: the user is told it did not go out rather than
   * left waiting for mail that will never arrive (#4531). That does differ from the unknown-address response while
   * the mailer is down, a signal the per-IP and per-email `forgot` throttles keep expensive to probe.
   *
   * @param email The address the user typed into the form.
   * @param userId The signed-in user making the request, if any.
   * @param ipAddress The requester's IP address, for the webpage_activity log.
   * @return A redirect back to the form carrying an `info` flash when the reset link was sent or the address is
   *         unknown, or an `error` flash when the send failed.
   */
  private def submitForgottenPasswordForEmail(email: String, userId: Option[String], ipAddress: IpAddress)(using
      request: play.silhouette.api.actions.UserAwareRequest[DefaultEnv, play.api.mvc.AnyContent]
  ): Future[play.api.mvc.Result] = {
    val sentResult = Redirect(routes.UserController.forgotPassword)
      .flashing("info" -> Messages("reset.pw.email.reset.pw.sent"))
    cc.loggingService.insert(userId, ipAddress, s"""PasswordResetAttempt_Email="$email"""")

    authenticationService.findByEmail(email).flatMap {
      case Some(user) =>
        authenticationService.createToken(user.userId).flatMap { authTokenID =>
          val url = publicBaseUrl(config) + routes.UserController.resetPasswordPage(authTokenID).url

          val resetEmail = Email(
            Messages("reset.pw.email.reset.title"),
            s"Project Sidewalk <${config.get[String]("noreply-email-address")}>",
            Seq(email),
            bodyHtml = Some(views.html.authentication.resetPasswordEmail(user, url).body)
          )

          // The SMTP client blocks for up to play.mailer.connectiontimeout + play.mailer.timeout; `blocking` lets the
          // pool compensate rather than starve other requests on it. An unsent token is harmless: nobody knows it,
          // it expires on its own, and a retry creates a fresh one.
          Future(blocking(mailerClient.send(resetEmail)))
            .map { _ =>
              cc.loggingService.insert(userId, ipAddress, s"""PasswordResetSuccess_Email="$email"""")
              sentResult
            }
            .recover { case NonFatal(e) =>
              cc.loggingService.insert(
                userId,
                ipAddress,
                s"""PasswordResetFail_Email="$email"_Reason=${e.getClass.getCanonicalName}"""
              )
              logger.error(s"Failed to send password reset email to $email", e)
              Redirect(routes.UserController.forgotPassword)
                .flashing("error" -> Messages("reset.pw.email.send.failed"))
            }
        }

      // Nothing is sent for an unknown address, so nothing can fail: same confirmation as a delivery.
      case None =>
        cc.loggingService
          .insert(userId, ipAddress, s"""PasswordResetFail_Email="$email"_Reason=EmailNotFound""")
        Future.successful(sentResult)
    }
  }

  /**
   * Resets the password.
   * @param token The token to identify a user.
   */
  def resetPassword(token: String) = silhouette.UserAwareAction.async { implicit request =>
    // Per-IP throttle before the token lookup and bcrypt hash; bounds reset-token guessing (#1102). Reset links point
    // at /resetPassword/:token (a GET page), so bouncing the no-JS fallback to /signIn is a safe, loop-free target.
    rateLimited("reset-password", Seq(s"reset-password:ip:${request.ipAddress}"), "/signIn")
      .map(Future.successful)
      .getOrElse(resetPasswordWithToken(token))
  }

  /** Validates the reset `token` and updates the account's password from the submitted form. */
  private def resetPasswordWithToken(token: String)(using
      request: play.silhouette.api.actions.UserAwareRequest[DefaultEnv, play.api.mvc.AnyContent]
  ): Future[play.api.mvc.Result] = {
    authenticationService.validateToken(token).flatMap {
      case Some(authToken) =>
        ResetPasswordForm.form
          .bindFromRequest()
          .fold(
            form =>
              configService.getCommonPageData(request2Messages.lang).map { commonData =>
                cc.loggingService.insert(request.identity.map(_.userId), request.ipAddress, "Visit_ResetPassword")
                BadRequest(views.html.authentication.resetPassword(form, commonData, token, request.identity))
              },
            passwordData =>
              authenticationService.findByUserId(authToken.userID).flatMap {
                case Some(user) =>
                  val passwordInfo = passwordHasher.hash(passwordData.password)
                  authenticationService.updatePassword(user.userId, passwordInfo).flatMap { _ =>
                    authenticationService.removeToken(token)
                    cc.loggingService.insert(user.userId, request.ipAddress, "PasswordReset")
                    val flash = "success" -> Messages("reset.pw.successful")
                    // A browser signed in to this account keeps a new cookie and goes to Settings, because /signIn
                    // bounces a signed-in user to the homepage, losing the message.
                    (request.identity, request.authenticator) match {
                      case (Some(identity), Some(authenticator)) if identity.userId == user.userId =>
                        val settings = routes.UserDashboardController.settings.withFragment("change-password")
                        silhouette.env.authenticatorService.renew(authenticator, Redirect(settings).flashing(flash))
                      case _ =>
                        Future.successful(Redirect(routes.UserController.signIn()).flashing(flash))
                    }
                  }
                case _ =>
                  Future.successful(
                    Redirect(routes.UserController.signIn())
                      .flashing("error" -> Messages("reset.pw.invalid.reset.link"))
                  )
              }
          )
      case None =>
        Future.successful(
          Redirect(routes.UserController.signIn()).flashing("error" -> Messages("reset.pw.invalid.reset.link"))
        )
    }
  }
}

object UserController {

  /** Longest activity string `POST /userapi/logWebpageActivity` stores. The app's own are under 300 characters. */
  val ActivityMaxChars: Int = 1000

  /** Largest body that route reads: 8 KB, room for [[ActivityMaxChars]] escaped characters. */
  val ActivityMaxBytes: Long = 8L * 1024

  /** @return The `rate-limit.webpage-activity` key for a caller: their account, or their address with no session. */
  def activityLimitKey(userId: Option[String], ipAddress: IpAddress): String =
    s"webpage-activity:${userId.fold(s"ip:$ipAddress")(id => s"user:$id")}"
}
