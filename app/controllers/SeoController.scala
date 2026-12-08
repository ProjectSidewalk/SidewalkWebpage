package controllers

import controllers.base.{CustomBaseController, CustomControllerComponents}
import models.pano.PanoSource
import models.utils.SeoUtils
import play.api.Configuration
import play.api.mvc.{Action, AnyContent}

import javax.inject.*

/**
 * Serves robots.txt and sitemap.xml (issue #4237).
 *
 * Whether this deployment is indexed at all is [[SeoUtils.isIndexable]] — the same predicate that drives the pages'
 * robots meta tag and the `X-Robots-Tag` header from [[filters.SeoRobotsFilter]] (#5120).
 *
 * Both actions are plain (non-Silhouette) Actions on purpose: crawlers hit these URLs constantly, and a SecuredAction
 * would create an anonymous user + session DB writes per hit. Everything here is derived from static config, so no
 * DB access is needed at all.
 */
@Singleton
class SeoController @Inject() (cc: CustomControllerComponents, config: Configuration) extends CustomBaseController(cc) {

  private val envType: String = config.get[String]("environment-type")
  private val cityId: String  = config.get[String]("city-id")

  /** Whether search engines may index this deployment at all: prod, publicly launched, and not sign-in-walled. */
  private val indexable: Boolean = SeoUtils.isIndexable(config)

  /** Prod base URL for this city; the sitemap/canonical surface always points at prod, never a test domain. */
  private val baseUrl: String = config.get[String](s"city-params.landing-page-url.prod.$cityId").stripSuffix("/")

  /**
   * Whether this city's imagery licence puts its whole surface behind a sign-in.
   *
   * Infra3D cities require per-user imagery permission, so `CustomSecurityService` bounces a cookie-less visitor from
   * *every* page to /signIn — which robots.txt disallows. Read straight from config, the same key
   * `ConfigService.getPanoSource` uses, so this controller keeps its build-once, no-DB property.
   */
  private val signInWalled: Boolean =
    config.get[String](s"city-params.pano-viewer-type.$cityId") == PanoSource.Infra3d.name

  /**
   * Public, indexable pages promoted in the sitemap. Duplicate route aliases are excluded (see SeoUtils).
   *
   * The invariant is that every entry renders for a cookie-less crawler. /explore and /validate are absent because
   * they are still SecuredAction pages and 303 into the disallowed /anonSignUp — promoting them would only manufacture
   * "redirect blocked by robots.txt" errors. Re-add them if/when the tool shells render sessionlessly (#4643 phase 3).
   * The same invariant empties the list entirely on a sign-in-walled city, where the redirect target is /signIn.
   */
  private val sitemapPaths: Seq[String] =
    if (signInWalled) Seq.empty
    else
      Seq(
        "/", "/about", "/gallery", "/labelMap", "/labelingGuide", "/labelingGuide/curbRamps",
        "/labelingGuide/surfaceProblems", "/labelingGuide/obstacles", "/labelingGuide/noSidewalk",
        "/labelingGuide/occlusion", "/api", "/leaderboard", "/routeBuilder", "/terms", "/cities"
      ) ++ Seq(
        "labelTypes", "cities", "labelTags", "rawLabels", "labelClusters", "streets", "streetTypes", "sidewalkPresence",
        "streetGrade", "regions", "places", "accessScoreStreets", "accessScoreRegions", "validations",
        "validation-result-types", "user-stats", "overall-stats", "overall-stats-by-day", "aggregate-stats",
        "aggregate-stats-by-day"
      ).map(p => s"/v3/api-docs/$p")

  /** Duplicate-alias Disallow lines, derived from the same alias map that drives canonical URLs (SeoUtils). */
  private val aliasDisallowLines: String = SeoUtils.robotsDisallowedAliases.map(p => s"Disallow: $p").mkString("\n")

  /**
   * The only API calls a crawler may make: the ones whose answer becomes searchable text on a public page. A rule is
   * a prefix match, so the `$` stops the first from also letting aggregateStatsByDay through. The last is the docs
   * pages' previews, which carry that tag and otherwise leave a "Failed to load" box in the crawler's copy.
   */
  private val apiAllowLines: String =
    Seq("aggregateStats$", "accessScoreSpotlight", "*utm_source=apiDocs").map(p => s"Allow: /v3/api/$p").mkString("\n")

  /**
   * A sitemap is served only where there is something crawlable to promote; robots.txt advertises it only then.
   *
   * `sitemapPaths.nonEmpty` is redundant against `indexable` today, and kept as the independent statement of the
   * #4643 contract so a future provider that walls its pages stays covered if only one of the two rules is updated.
   */
  private val hasSitemap: Boolean = indexable && sitemapPaths.nonEmpty

  /**
   * The robots.txt body is fully determined by construction-time config, so build it once.
   *
   * /anonSignUp is disallowed because a crawler hitting it mints a throwaway anonymous account (a DB user + a session
   * write) per hit, and the sitemap surface reaches every indexable page without it (#4643). SecuredAction pages
   * (/explore, /validate) 303 into it, which is why they stay out of the sitemap above.
   *
   * /v3/api/ is disallowed because the docs pages link to example calls, and crawlers following those pulled whole
   * cities of data and drowned out real use in the API numbers (#5533). The trailing slash matters: without it the
   * rule would also block the /v3/api-docs pages. A crawler that renders our pages obeys this for their background
   * fetches too, hence the Allow lines: the totals on /cities and /about, the Spotlight lists on / and /cities, and
   * the docs pages' previews.
   * They come first for the crawlers that stop at the first rule that matches.
   *
   * A **private** prod city keeps this permissive body rather than getting `Disallow: /` (#5120). Its pages are kept
   * out of the index by the noindex meta tag and the `X-Robots-Tag` header instead, and a crawler only ever sees
   * those if it is allowed to fetch the page: a URL blocked by robots.txt is never fetched, so Google can still
   * list it — bare URL, no snippet — on the strength of an inbound link alone. Non-prod hosts do get `Disallow: /`,
   * since nothing links to them and the crawl budget is pure waste there.
   */
  private val robotsBody: String =
    if (envType == "prod")
      s"""User-agent: *
         |Disallow: /admin
         |Disallow: /adminapi/
         |Disallow: /userapi/
         |$apiAllowLines
         |Disallow: /v3/api/
         |Disallow: /anonSignUp
         |Disallow: /signIn
         |Disallow: /signUp
         |Disallow: /signOut
         |Disallow: /forgotPassword
         |Disallow: /resetPassword
         |Disallow: /welcome
         |Disallow: /changeLanguage
         |Disallow: /dashboard
         |$aliasDisallowLines
         |${if (hasSitemap) s"\nSitemap: $baseUrl/sitemap.xml\n" else ""}""".stripMargin
    else "User-agent: *\nDisallow: /\n"

  private val sitemapBody: String = {
    // Each <loc> goes through SeoUtils.canonicalUrl so the sitemap and the pages' rel=canonical tags agree by
    // construction — notably the root, which canonicalizes with a trailing slash ("https://host/").
    val urls = sitemapPaths
      .map(p => s"  <url><loc>${SeoUtils.canonicalUrl(baseUrl, p)}</loc></url>")
      .mkString("\n")
    s"""<?xml version="1.0" encoding="UTF-8"?>
       |<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">
       |$urls
       |</urlset>
       |""".stripMargin
  }

  /**
   * Serves robots.txt: on prod, allow crawling minus the admin/auth/API/duplicate-alias surface, pointing at the
   * sitemap where there is one; on test/local, disallow everything (pages also carry a noindex meta via seoHead).
   */
  def robots: Action[AnyContent] = Action {
    Ok(robotsBody).as("text/plain; charset=utf-8").withHeaders(CACHE_CONTROL -> "public, max-age=86400")
  }

  /**
   * Serves sitemap.xml listing the public pages with absolute prod URLs. Indexable deployments only, and only where
   * a cookie-less crawler can actually reach those pages: a sitemap on a test/local host would list cross-host (prod)
   * URLs, which search engines reject, a private city must not advertise its pages at all (#5120), and a
   * sign-in-walled city has nothing to promote (see `sitemapPaths`).
   */
  def sitemap: Action[AnyContent] = Action {
    if (hasSitemap)
      Ok(sitemapBody).as("application/xml; charset=utf-8").withHeaders(CACHE_CONTROL -> "public, max-age=86400")
    else NotFound
  }
}
