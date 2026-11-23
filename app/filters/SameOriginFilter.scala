package filters

import filters.SameOriginFilter.{refuses, SafeMethods}
import controllers.helper.ControllerUtils.publicBaseUrl
import play.api.http.HeaderNames
import play.api.libs.streams.Accumulator
import play.api.mvc.{EssentialAction, EssentialFilter, Results}
import play.api.routing.Router.RequestImplicits.*
import play.api.{Configuration, Logger}

import java.net.URI
import javax.inject.*
import scala.util.Try

/**
 * Refuses a state-changing request that the browser says another origin started.
 *
 * Backs up Play's CSRF token: the browser labels every request with `Sec-Fetch-Site` (older ones send `Origin`),
 * and page script can set neither.
 *
 * A request with neither header passes: it comes from a script, the auto-labeler or curl, which hold no user's
 * session. Routes marked `+ nocsrf` are skipped, as Play's CSRF filter skips them. Listed ahead of Play's own
 * filters so a refusal costs no body parsing.
 */
@Singleton
class SameOriginFilter @Inject() (config: Configuration) extends EssentialFilter {
  private val logger = Logger(this.getClass)

  /** Read from the CSRF filter's own setting so a route exempt from one check is exempt from both. */
  private val exemptModifiers: Seq[String] = config.get[Seq[String]]("play.filters.csrf.routeModifiers.whiteList")

  /** This site's own address, accepted as well as the request's Host in case a proxy in front rewrites Host. */
  private val publicOrigin: Option[String] = Try(publicBaseUrl(config)).toOption

  /**
   * Answers a refused request itself with a plain 403. Not through the app's error handler, which logs the full URI
   * and the session's user; this logs only the method, path and the two headers.
   */
  def apply(next: EssentialAction): EssentialAction = EssentialAction { request =>
    val secFetchSite = request.headers.get("Sec-Fetch-Site")
    val origin       = request.headers.get(HeaderNames.ORIGIN)
    val checked      = !SafeMethods.contains(request.method) && !exemptModifiers.exists(request.hasRouteModifier)
    if (checked && refuses(secFetchSite, origin, request.host, request.secure, publicOrigin)) {
      // Headers are capped because the caller picks them.
      logger.warn(
        s"Refused cross-origin ${request.method.take(20)} ${request.path} " +
          s"(Sec-Fetch-Site=${secFetchSite.map(_.take(40)).getOrElse("<none>")}, " +
          s"Origin=${origin.map(_.take(200)).getOrElse("<none>")})"
      )
      Accumulator.done(Results.Forbidden("Cross-origin request refused."))
    } else next(request)
  }
}

/** The filter's pure decision, split from the wiring so `SameOriginFilterSpec` can pin it header by header. */
object SameOriginFilter {

  /**
   * The methods that never change state. Every other method is checked, including one no route uses yet.
   */
  val SafeMethods: Set[String] = Set("GET", "HEAD", "OPTIONS")

  /** `Sec-Fetch-Site` values for a request this origin's own page, or the user directly, started. */
  private val OwnSiteValues: Set[String] = Set("same-origin", "none")

  /**
   * Whether the browser's own headers say a different origin started the request.
   *
   * `Sec-Fetch-Site` decides whenever it is present, and `same-site` is refused along with `cross-site`: another
   * host under the same registrable domain is still another origin. `Origin` is consulted only when it is absent.
   *
   * @param host         The request's Host header, as `host` or `host:port`.
   * @param secure       Whether the request is known to have arrived over HTTPS.
   * @param publicOrigin This site's own address, e.g. `https://sidewalk-sea.cs.washington.edu`.
   * @return True if the request should be refused; false if it is same-origin or carries neither header.
   */
  def refuses(
      secFetchSite: Option[String],
      origin: Option[String],
      host: String,
      secure: Boolean,
      publicOrigin: Option[String]
  ): Boolean =
    (secFetchSite.map(_.trim.toLowerCase), origin.map(_.trim)) match {
      case (Some(site), _)   => !OwnSiteValues.contains(site)
      case (None, Some(org)) => !publicOrigin.exists(_.equalsIgnoreCase(org)) && !sameOrigin(org, host, secure)
      case (None, None)      => false
    }

  /**
   * Whether an `Origin` value names the scheme, host and port the request was addressed to.
   *
   * Host carries no scheme, so a side with no port is taken to mean the default port of the origin's scheme. An
   * origin that doesn't parse to a host, such as the literal `null` a sandboxed page sends, matches nothing.
   *
   * The scheme is compared one way only. An `http` origin never matches a request known to be HTTPS. A request
   * that looks like plain HTTP may still be an HTTPS one whose TLS ended at a proxy that didn't say so, so an
   * `https` origin is allowed to match it.
   *
   * @param origin The request's `Origin` header.
   * @param host   The request's Host header, as `host` or `host:port`.
   * @param secure Whether the request is known to have arrived over HTTPS.
   * @return True if they name the same origin.
   */
  private def sameOrigin(origin: String, host: String, secure: Boolean): Boolean = {
    val matched = for {
      originUri   <- Try(URI(origin)).toOption
      originHost  <- Option(originUri.getHost)
      scheme      <- Option(originUri.getScheme).map(_.toLowerCase)
      defaultPort <- Map("http" -> 80, "https" -> 443).get(scheme)
      hostUri     <- Try(URI(s"$scheme://$host")).toOption
      requestHost <- Option(hostUri.getHost)
    } yield {
      def port(uri: URI): Int = if (uri.getPort == -1) defaultPort else uri.getPort
      val schemeMatches       = scheme == "https" || !secure
      schemeMatches && originHost.equalsIgnoreCase(requestHost) && port(originUri) == port(hostUri)
    }
    matched.getOrElse(false)
  }
}
