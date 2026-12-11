package filters

import controllers.helper.ControllerUtils
import models.auth.DefaultEnv
import org.apache.pekko.stream.Materializer
import play.api.mvc.{AnyContentAsEmpty, Filter, Request, RequestHeader, Result}
import play.api.routing.Router
import play.silhouette.api.Silhouette
import play.silhouette.api.util.ExtractableRequest
import service.LoggingService

import javax.inject.*
import scala.concurrent.{ExecutionContext, Future}
import scala.util.control.NonFatal

/**
 * Logs every call to the public API in `webpage_activity`, the rows its usage numbers are counted from (#5533). It
 * lives here rather than in each endpoint so a new endpoint can't be left out (#6144).
 *
 * Every answer is logged, errors included, but only on a path that matched a route, so a scanner's guesses under
 * `/v3/api/` don't show up as endpoints. The row is written as the call arrives, without the call waiting on it, so a
 * slow call keeps its arrival time and a call cut off by a restart is still logged.
 */
@Singleton
class ApiRequestLogFilter @Inject() (silhouette: Silhouette[DefaultEnv], loggingService: LoggingService)(using
    val mat: Materializer,
    ec: ExecutionContext
) extends Filter {

  def apply(next: RequestHeader => Future[Result])(request: RequestHeader): Future[Result] = {
    if (ApiRequestLogFilter.isApiCall(request)) log(request)
    next(request)
  }

  /** A failed user lookup still logs the call, with no user ID; a failed write loses only the row. */
  private def log(request: RequestHeader): Unit = {
    val _ = callerUserId(request)
      .recover { case NonFatal(_) => None }
      .flatMap(userId => loggingService.insertApiRequest(userId, ControllerUtils.clientIp(request), request))
  }

  /**
   * Finds the signed-in caller the same way the endpoint does. With no sign-in cookie this costs nothing; with one, it
   * repeats the endpoint's two small database lookups (the revoked-session check and the user).
   *
   * @return The caller's user ID, or None for a call with no valid session.
   */
  private def callerUserId(request: RequestHeader): Future[Option[String]] =
    silhouette.env.authenticatorService
      .retrieve(using new ExtractableRequest(Request(request, AnyContentAsEmpty)))
      .flatMap {
        case Some(authenticator) if authenticator.isValid =>
          silhouette.env.identityService.retrieve(authenticator.loginInfo).map(_.map(_.userId))
        case _ => Future.successful(None)
      }
}

object ApiRequestLogFilter {

  /** The public API's path prefix, the same one CORS is turned on for in application.conf. */
  val PathPrefix: String = "/v3/api/"

  def isApiCall(request: RequestHeader): Boolean =
    request.path.startsWith(PathPrefix) && request.attrs.contains(Router.Attrs.HandlerDef)
}
