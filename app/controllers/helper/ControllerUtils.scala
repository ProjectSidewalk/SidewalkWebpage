package controllers.helper

import models.user.{MeasurementSystem, Role, SidewalkUserWithRole, UserUtm}
import models.utils.IpAddress
import play.api.Configuration
import play.api.data.Form
import play.api.i18n.Messages
import play.api.libs.json.{JsObject, JsString, Json}
import play.api.mvc.Results.{Forbidden, Redirect, Unauthorized}
import play.api.mvc.{Cookie, DiscardingCookie, RequestHeader, Result}
import play.silhouette.api.actions.{SecuredRequestHeader, UserAwareRequestHeader}

import java.net.{URLDecoder, URLEncoder}
import java.nio.charset.StandardCharsets
import java.security.MessageDigest
import java.time.OffsetDateTime
import java.util.concurrent.RejectedExecutionException
import scala.util.Try
import scala.util.matching.Regex

object ControllerUtils {

  /**
   * The user id to query with on behalf of a request that carries no identity.
   *
   * Label reads compute per-user columns — "you already validated this", "this is your own label" — by comparing rows
   * against a user id, and a cookie-less visitor doesn't have one. An id that belongs to nobody makes every such
   * comparison false, which is exactly the answer a brand-new account gets, so the query shape stays the same for both
   * (#4643). Empty string is safe because `user_id` is a text column; it lives here so the read endpoints that need it
   * can't drift apart.
   */
  val NoUserId: String = ""

  /**
   * The answer to an Explore or Validate save that names a mission, task or route walk that isn't the caller's.
   *
   * `refresh_page` has the page reload. An honest page gets here by being left open while the browser signed in or
   * out, and a reload starts it again under the account it has now.
   */
  val NotOwnIds: Result =
    Forbidden(
      Json.obj("status" -> "Error", "message" -> "This save names ids that aren't yours.", "refresh_page" -> true)
    )

  /**
   * The client IP as resolved by Play's forwarded-header processing (`play.http.forwarded.*` in application.conf):
   * `remoteAddress` walks X-Forwarded-For right-to-left past trusted proxies (the prod Apache reverse proxy connects
   * from 127.0.0.1 and appends the true client IP) and yields the first untrusted hop. Unlike taking the header's
   * first value, a client-supplied X-Forwarded-For cannot spoof this, so it is safe to key rate limits on (#1102).
   * With no proxy in front (dev/Docker), it is simply the TCP peer address.
   *
   * Drops an IPv6 zone suffix like `%eth0` (rare), because the database won't accept it as an IP.
   *
   * @return The client's IP address.
   */
  def clientIp(request: RequestHeader): IpAddress = IpAddress(request.remoteAddress.takeWhile(_ != '%'))

  /** Mobile OS/device tokens in a User-Agent. Compiled once: isMobile runs on every page render (the layout stamp). */
  private val mobileOsRegex: Regex =
    "(iPhone|webOS|iPod|Android|BlackBerry|mobile|SAMSUNG|IEMobile|OperaMobi|BB10|iPad|Tablet)".r.unanchored

  /**
   * Whether the request comes from a mobile device, judged by matching its User-Agent against a list of mobile OS
   * and device tokens.
   *
   * Accepts a `RequestHeader`, the widest type carrying headers, so Twirl templates can ask as well — the navbar drops
   * the destinations that would only redirect a mobile visitor to /mobileLanding, and a template holds nothing but the
   * header. A controller's `Request[A]` satisfies it unchanged, being one.
   *
   * @param request The request whose User-Agent header is inspected.
   * @return        True if that header is present and matches a mobile token; false if it is absent or matches none.
   */
  def isMobile(using request: RequestHeader): Boolean = {
    request.headers
      .get("User-Agent")
      .exists(agent => {
        agent match {
          case mobileOsRegex(_) => true
          case _                => false
        }
      })
  }

  /**
   * The user behind a request, whichever kind of action served it.
   *
   * Templates only get a `RequestHeader`, but the one they're handed is the action's own request, which still carries
   * the user Silhouette loaded for it.
   *
   * @param request The request to inspect.
   * @return        The user, or None for a request with no session.
   */
  private def requestUser(request: RequestHeader): Option[SidewalkUserWithRole] = request match {
    case secured: SecuredRequestHeader[?] => Some(secured.identity).collect { case user: SidewalkUserWithRole => user }
    case aware: UserAwareRequestHeader[?] => aware.identity.collect { case user: SidewalkUserWithRole => user }
    case _                                => None
  }

  /**
   * The measurement system this request should render distances in: the units saved to the user's account (shared by
   * every city, #3720), else the site language's.
   *
   * @param request  The request whose user is inspected.
   * @param messages The request's messages, supplying the language default when there is no saved choice.
   * @return         Either `MeasurementSystem.Metric` or `MeasurementSystem.Imperial` — never a language's own wording.
   */
  def measurementSystem(using request: RequestHeader, messages: Messages): MeasurementSystem = {
    requestUser(request).flatMap(_.measurementSystem).getOrElse {
      MeasurementSystem.withNameOption(messages("measurement.system")).getOrElse(MeasurementSystem.Imperial)
    }
  }

  /**
   * Whether this request renders distances in kilometers and meters rather than miles and feet.
   *
   * The one way anything — controller, template, or (via the `<html>` stamp `main.scala.html` writes) client code —
   * should ask, so a user's unit override can't be honored on some pages and ignored on others.
   */
  def isMetric(using request: RequestHeader, messages: Messages): Boolean = {
    measurementSystem == MeasurementSystem.Metric
  }

  /**
   * The words this request names distances with, resolved for its measurement system.
   *
   * These are the *only* translated unit words in the app: `main.scala.html` hands them to i18next as interpolation
   * defaults, so a client-side string embeds `{{unitName}}` instead of the locale files carrying their own metric and
   * imperial copies of every unit word (#4404). Server-rendered templates read the same fields.
   *
   * @param abbr         Distance abbreviation, e.g. "km" / "mi".
   * @param abbrSmall    Abbreviation for the short distances missions are measured in, e.g. "m" / "ft".
   * @param name         Plural distance noun, e.g. "kilometers" / "miles".
   * @param nameSingular Singular distance noun, e.g. "kilometer" / "mile".
   */
  case class DistanceUnitWords(abbr: String, abbrSmall: String, name: String, nameSingular: String)

  /** The distance-unit words for this request, in its measurement system and language. */
  def distanceUnitWords(using request: RequestHeader, messages: Messages): DistanceUnitWords = {
    val system = measurementSystem.name
    DistanceUnitWords(
      abbr = messages(s"unit.distance.abbr.$system"),
      abbrSmall = messages(s"unit.distance.abbr.small.$system"),
      name = messages(s"unit.distance.name.$system"),
      nameSingular = messages(s"unit.distance.name.singular.$system")
    )
  }

  /**
   * Checks if the given user is an Administrator.
   */
  def isAdmin(user: SidewalkUserWithRole): Boolean = {
    Role.ADMIN_ROLES.contains(user.role)
  }
  def isAdmin(user: Option[SidewalkUserWithRole]): Boolean = {
    user.map(isAdmin).getOrElse(false)
  }

  /**
   * This site's own address, for emailed links. From config, so a request's claimed host can't choose it.
   *
   * @return `public-base-url` if set (local dev), else this city's landing page for this stage; no trailing slash.
   */
  def publicBaseUrl(config: Configuration): String = {
    config
      .getOptional[String]("public-base-url")
      .getOrElse {
        val (envType, cityId) = (config.get[String]("environment-type"), config.get[String]("city-id"))
        config.get[String](s"city-params.landing-page-url.$envType.$cityId")
      }
      .stripSuffix("/")
  }

  /** Seconds a client is asked to wait (`Retry-After`) when the city was too busy to take its request. */
  val BusyRetryAfterSeconds: Int = 5

  /**
   * Whether a request failed because the app turned new work away, as a full query queue does (`queueSize`).
   *
   * @return True if `e`, or an exception it wraps, is a `RejectedExecutionException`.
   */
  def isOverloaded(e: Throwable): Boolean =
    Iterator.iterate(e)(_.getCause).takeWhile(_ != null).exists(_.isInstanceOf[RejectedExecutionException])

  /**
   * Extracts a bearer token from the request's `Authorization` header, if present.
   *
   * @param request The incoming request.
   * @return The token following a case-insensitive `Bearer ` prefix (trimmed), or None if there is no such header.
   */
  def bearerToken(request: RequestHeader): Option[String] =
    request.headers.get("Authorization").collect {
      case header if header.regionMatches(true, 0, "Bearer ", 0, 7) => header.substring(7).trim
    }

  /**
   * Constant-time check that the request carries the configured internal API key as a bearer token.
   *
   * Authenticates trusted server-to-server callers (e.g. the AI label ingest) that have no Silhouette session. Fails
   * closed: returns false if the configured key is blank or the header is absent/mismatched. The comparison is
   * constant-time so a caller cannot recover the key byte-by-byte via response timing.
   *
   * @param request       The incoming request.
   * @param configuredKey The server's configured `internal-api-key` (pass "" when unset).
   * @return              True iff a bearer token is present and equals the configured key.
   */
  def internalKeyValid(request: RequestHeader, configuredKey: String): Boolean = {
    if (configuredKey.isEmpty) {
      false
    } else {
      val provided = bearerToken(request).getOrElse("")
      MessageDigest.isEqual(provided.getBytes(StandardCharsets.UTF_8), configuredKey.getBytes(StandardCharsets.UTF_8))
    }
  }

  /** The `regions` URL param, else its old name `neighborhoods` so existing links keep working; empty means absent. */
  def regionsParam(regions: Option[String], neighborhoods: Option[String]): Option[String] =
    regions.filter(_.nonEmpty).orElse(neighborhoods.filter(_.nonEmpty))

  /**
   * Parses a comma-separated list of integers, dropping anything that isn't one and preserving order.
   *
   * Tokens are trimmed, because "8, 9, 10" is how a person writes a list and " 9" is not an integer. An
   * unparseable token has no way to report itself, so an untrimmed list would keep only its first id in silence.
   *
   * @param listOfInts The raw parameter value.
   * @return           The integers it named, deduplicated, in the order given.
   */
  def parseIntegerSeq(listOfInts: String): Seq[Int] = {
    listOfInts.split(",").flatMap(s => Try(s.trim.toInt).toOption).toSeq.distinct
  }

  def parseIntegerSeq(listOfInts: Option[String]): Seq[Int] = {
    listOfInts.map(parseIntegerSeq).getOrElse(Seq())
  }

  /**
   * Builds a URL string from a query string map.
   *
   * Created to help with forwarding to the correct URL after signing in/up.
   * @param queryString A query string map where the base URL is a parameter
   */
  def buildUrlFromQueryString(queryString: Map[String, Seq[String]]): String = {
    val basePath               = queryString.getOrElse("url", Seq("/")).head
    val qString                = queryString - "url"
    val queryStringStr: String = qString
      .map { case (key, values) =>
        values.map(value => s"${key}=${value}").mkString("&")
      }
      .mkString("&")
    if (qString.isEmpty) basePath else basePath + "?" + queryStringStr
  }

  /**
   * Parses a URL string into a path and a map of query parameters.
   *
   * Created to help with forwarding to the correct URL after signing in/up.
   */
  def parseURL(url: String): (String, Map[String, Seq[String]]) = {
    url.split("\\?", 2).toList match {
      case path :: queryString :: Nil =>
        val params = queryString
          .split('&')
          .map { param =>
            param.split('=').toList match {
              case key :: value :: Nil =>
                // Handle comma-separated values by splitting them into a sequence.
                key -> value.split(',').toSeq
              case key :: Nil =>
                key -> Seq.empty[String]
              case _ =>
                throw IllegalArgumentException(s"Invalid query parameter format: $param")
            }
          }
          .toMap
        (path, params)
      case path :: Nil =>
        (path, Map.empty[String, Seq[String]])
      case _ =>
        throw IllegalArgumentException(s"Invalid URL format: $url")
    }
  }

  /**
   * Restricts a caller-supplied redirect target to a same-origin path, guarding against open redirects.
   *
   * Only a single-slash-prefixed relative path is accepted (e.g. `/explore?foo=bar`). A `/\` prefix and control
   * characters are refused because browsers turn `/\host` and `/<tab>/host` into the off-site `//host`; any other
   * character outside printable ASCII is refused because Play rejects it in a `Location` header.
   *
   * @param url     The candidate redirect target.
   * @param default Where to send the user when `url` is not a safe same-origin path.
   * @return        `url` (trimmed) if it is a same-origin relative path, otherwise `default`.
   */
  def safeLocalPath(url: String, default: String = "/"): String = {
    val trimmed = url.trim
    val isLocal = trimmed.startsWith("/") && !trimmed.startsWith("//") && !trimmed.startsWith("/\\")
    if (isLocal && trimmed.forall(c => c > ' ' && c <= '~')) trimmed else default
  }

  /** The cookie `personInput.js` sets at a person's first real input on any page; a crawler never has it (#6145). */
  val PersonActedCookieName: String = "sidewalk_person_acted"

  def personActedEarlier(request: RequestHeader): Boolean =
    request.cookies.get(PersonActedCookieName).exists(_.value == "1")

  /**
   * Whether a request is a browser opening a page (a no-JS form post included), not a fetch/XHR or a subresource:
   * `Sec-Fetch-Mode: navigate`, which browsers send on https and localhost. Without the header (curl, crawlers, the
   * test suite, Safari before 16.4) only a GET counts.
   */
  def isNavigation(request: RequestHeader): Boolean = request.headers.get("Sec-Fetch-Mode") match {
    case Some(mode) => mode == "navigate"
    case None       => request.method == "GET"
  }

  /**
   * Result for a request with no account to an action that needs one.
   *
   * A page being opened ([[isNavigation]]) is 303-redirected to /anonSignUp with the original path as `url`; that
   * page makes an anonymous account once a person has acted and sends the browser back (#6145). A fetch/XHR gets a
   * plain `401` instead: it would follow the 303 to a 200 HTML page and read success while its submission (e.g.
   * `POST /task`) was dropped, where a 401 lets the client ask for an account (`util.lazyIdentityFetch`, #4442).
   *
   * @param request The unauthenticated request header.
   * @return        `401 Unauthorized` for a non-navigation fetch/XHR request, otherwise a 303 redirect to /anonSignUp.
   */
  def anonSignupRedirect(request: RequestHeader): Result = {
    if (isNavigation(request)) Redirect("/anonSignUp", request.queryString + ("url" -> Seq(request.path)))
    else Unauthorized("Not authenticated")
  }

  private val UtmKeys: Set[String] = Set("utm_source", "utm_medium", "utm_campaign", "utm_content", "utm_term")

  /** Holds a visitor's campaign visits until they have an account to save them to; landing makes none (#5611). */
  val UtmCookieName: String = "sidewalk_utm"

  private val UtmCookieMaxAgeSeconds: Int = 7 * 24 * 60 * 60

  /** Keeps the cookie well under browsers' 4 KB limit. */
  private val MaxUtmVisits: Int = 10

  /** @return The UTM params `user_utm` has columns for, first value each, minus the NUL bytes Postgres rejects. */
  def utmParams(qString: Map[String, Seq[String]]): Map[String, String] =
    qString.collect { case (k, v +: _) if UtmKeys.contains(k) => k -> v.replace("\u0000", "") }

  /** @return The campaign visits held in the cookie, oldest first, with no user yet; anything unreadable is skipped. */
  def utmVisitsFromCookie(request: RequestHeader): Seq[UserUtm] = {
    val visits: Seq[Map[String, String]] = request.cookies
      .get(UtmCookieName)
      .flatMap(c => Try(Json.parse(URLDecoder.decode(c.value, StandardCharsets.UTF_8))).toOption)
      .flatMap(_.asOpt[Seq[Map[String, String]]])
      .getOrElse(Seq.empty)
    for {
      visit     <- visits
      cityId    <- visit.get("city_id")
      timestamp <- visit.get("timestamp").flatMap(t => Try(OffsetDateTime.parse(t)).toOption)
    } yield UserUtm.fromParams(NoUserId, utmParams(visit.map((k, v) => k -> Seq(v))), cityId, timestamp)
  }

  /** @return A cookie of the newest visits, on the session cookie's domain so it follows a visitor across cities. */
  def utmCookie(visits: Seq[UserUtm], config: Configuration): Cookie = {
    val json = Json.toJson(visits.takeRight(MaxUtmVisits).map { v =>
      v.params ++ Map("city_id" -> v.cityId, "timestamp" -> v.timestamp.toString)
    })
    Cookie(
      UtmCookieName,
      URLEncoder.encode(Json.stringify(json), StandardCharsets.UTF_8),
      maxAge = Some(UtmCookieMaxAgeSeconds),
      domain = config.getOptional[String]("play.http.session.domain"),
      secure = config.get[Boolean]("play.http.session.secure"),
      httpOnly = true,
      sameSite = Some(Cookie.SameSite.Lax)
    )
  }

  /**
   * Holds a campaign link's params for a visitor with no account, to be saved once they have one. For a page that
   * asks for no account, which would otherwise lose them.
   *
   * @return `result` with the visit added to the campaign cookie, or as it was if the visitor has an account or the
   *         link carries no such params.
   */
  def holdUtmVisit(result: Result, config: Configuration, timestamp: OffsetDateTime = OffsetDateTime.now)(using
      request: RequestHeader
  ): Result = {
    val utm = utmParams(request.queryString)
    if (utm.isEmpty || requestUser(request).isDefined) result
    else {
      val visit = UserUtm.fromParams(NoUserId, utm, config.get[String]("city-id"), timestamp)
      result.withCookies(utmCookie(utmVisitsFromCookie(request) :+ visit, config))
    }
  }

  /** Deletes the campaign cookie once saved, so a later account in the same browser isn't credited too. */
  def clearUtmCookie(result: Result, config: Configuration)(using request: RequestHeader): Result =
    if (request.cookies.get(UtmCookieName).isEmpty) result
    else
      result.discardingCookies(
        DiscardingCookie(
          UtmCookieName,
          domain = config.getOptional[String]("play.http.session.domain"),
          secure = config.get[Boolean]("play.http.session.secure")
        )
      )

  /**
   * Form binding errors as the JSON `AuthModal.js`'s `renderAuthErrors` draws: `{"errors": {field -> message}}`, with
   * form-level errors (like a password mismatch) under `_summary`.
   */
  def formErrorsJson(formWithErrors: Form[?])(using messages: Messages): JsObject = {
    val fields = formWithErrors.errors.groupBy(_.key).toSeq.map { case (key, errs) =>
      (if (key.isEmpty) "_summary" else key) -> JsString(Messages(errs.head.message, errs.head.args*))
    }
    Json.obj("errors" -> JsObject(fields))
  }

  /** The same JSON as [[formErrorsJson]], for one field (or `_summary`). */
  def fieldErrorJson(field: String, message: String): JsObject =
    Json.obj("errors" -> Json.obj(field -> message))
}
