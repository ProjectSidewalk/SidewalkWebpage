package models.utils

import play.api.http.HeaderNames
import play.api.mvc.RequestHeader

import java.net.URI
import scala.util.Try

/** A browser's `Sec-Fetch-Site` header: where the page behind a request sits relative to this server. */
enum FetchSite(val name: String) extends NamedEnum {
  // NOTE: if adding values here, also update the fetch_site PostgreSQL enum (add via ALTER TYPE).
  case SameOrigin extends FetchSite("same-origin") // A page on this same host.
  case SameSite   extends FetchSite("same-site")   // A page on a sibling host, such as another city's.
  case CrossSite  extends FetchSite("cross-site")  // A page on someone else's website.
  case Direct     extends FetchSite("none")        // No page at all: a typed address or a bookmark.
}

object FetchSite extends PgEnumCompanion[FetchSite]("fetch_site")

/** A browser's `Sec-Fetch-Mode` header. `navigate` is a person opening the address, the rest are a page's script. */
enum FetchMode(val name: String) extends NamedEnum {
  // NOTE: if adding values here, also update the fetch_mode PostgreSQL enum (add via ALTER TYPE).
  case Cors       extends FetchMode("cors")
  case Navigate   extends FetchMode("navigate")
  case NoCors     extends FetchMode("no-cors")
  case SameOrigin extends FetchMode("same-origin")
  case WebSocket  extends FetchMode("websocket")
}

object FetchMode extends PgEnumCompanion[FetchMode]("fetch_mode")

/**
 * What a public API request says about who made it (#5533), stored on its `webpage_activity` row.
 *
 * @param userAgent  The `User-Agent` header, trimmed to fit. Empty when the caller sent none, so that a missing
 *                   value in the table always means "not an API row" or "logged before this was recorded".
 * @param fetchSite  The browser's `Sec-Fetch-Site`, or None from a caller that sent none (most scripts, old Safari).
 * @param fetchMode  The browser's `Sec-Fetch-Mode`, or None likewise.
 * @param originHost The host of the page that made a cross-origin call, from the `Origin` header.
 */
case class ApiCaller(
    userAgent: String,
    fetchSite: Option[FetchSite],
    fetchMode: Option[FetchMode],
    originHost: Option[String]
)

object ApiCaller {
  // Both are CHECKs in the DB too. Real user agents run to about 250 characters, and 253 is the longest host name.
  val MaxUserAgentLength = 512
  val MaxHostLength      = 253

  /** Reads the caller details off a request. Anyone can send any header, so an unknown value is dropped, not stored. */
  def from(request: RequestHeader): ApiCaller = {
    val headers = request.headers
    ApiCaller(
      userAgent = headers.get(HeaderNames.USER_AGENT).getOrElse("").take(MaxUserAgentLength),
      fetchSite = headers.get("Sec-Fetch-Site").flatMap(FetchSite.withNameOption),
      fetchMode = headers.get("Sec-Fetch-Mode").flatMap(FetchMode.withNameOption),
      originHost = headers.get(HeaderNames.ORIGIN).flatMap(hostOf)
    )
  }

  /** The host of a URL or `Origin` value like `https://example.org:8443`, or None for `null` or an unreadable one. */
  def hostOf(origin: String): Option[String] =
    Try(Option(URI(origin).getHost)).toOption.flatten.map(_.toLowerCase).filter(_.length <= MaxHostLength)
}
