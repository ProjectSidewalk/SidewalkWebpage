package controllers

import controllers.base.{CustomBaseController, CustomControllerComponents}
import models.pano.PanoSource
import models.report.ReportLinks
import models.utils.SeoUtils
import play.api.Configuration
import play.api.mvc.{Action, AnyContent}
import service.ReportService

import javax.inject.*
import scala.concurrent.{ExecutionContext, Future}

/**
 * Serves robots.txt and sitemap.xml (issue #4237).
 *
 * Whether this deployment is indexed at all is [[SeoUtils.isIndexable]] — the same predicate that drives the pages'
 * robots meta tag and the `X-Robots-Tag` header from [[filters.SeoRobotsFilter]] (#5120).
 *
 * Both actions are plain (non-Silhouette) Actions on purpose: crawlers hit these URLs constantly, and a SecuredAction
 * would create an anonymous user + session DB writes per hit. robots.txt is derived from static config alone. The
 * sitemap adds the neighborhood report pages from `ReportService.regionSlugs`, which is cached.
 */
@Singleton
class SeoController @Inject() (cc: CustomControllerComponents, config: Configuration, reportService: ReportService)(
    using ec: ExecutionContext
) extends CustomBaseController(cc) {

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
   * Public, indexable pages promoted in the sitemap, before the neighborhood reports are added (see `sitemap`).
   * Duplicate route aliases are excluded (see SeoUtils).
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
        "/labelingGuide/occlusion", "/api", "/leaderboard", "/routeBuilder", "/terms", "/cities", "/reports"
      ) ++ Seq(
        "labelTypes", "cities", "dataset", "labelTags", "labelCards", "rawLabels", "labelClusters", "streets",
        "streetTypes", "sidewalkPresence", "streetGrade", "regions", "places", "accessScoreStreets",
        "accessScoreRegions", "validations", "validation-result-types", "user-stats", "overall-stats",
        "overall-stats-by-day", "aggregate-stats", "aggregate-stats-by-day"
      ).map(p => s"/v3/api-docs/$p")

  /** Duplicate-alias Disallow lines, derived from the same alias map that drives canonical URLs (SeoUtils). */
  private val aliasDisallowLines: String = SeoUtils.robotsDisallowedAliases.map(p => s"Disallow: $p").mkString("\n")

  /**
   * The only API calls a crawler may make, each because its answer becomes text on a public page: the totals on
   * /cities and /about, the Spotlight lists on / and /cities, and the docs pages' previews, which show a "Failed to
   * load" box without it. A rule is a prefix match, so the `$` keeps aggregateStatsByDay out.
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
   * The rules every crawler gets. A group that names a crawler replaces the default group for it, so both groups
   * in `robotsBody` are built from these lines.
   *
   * /anonSignUp is disallowed because a crawler hitting it mints a throwaway anonymous account (a DB user + a session
   * write) per hit, and the sitemap surface reaches every indexable page without it (#4643). SecuredAction pages
   * (/explore, /validate) 303 into it, which is why they stay out of the sitemap above. /profile/ is one of those
   * too, and is listed because every username is its own address.
   *
   * /v3/api/ is disallowed because the docs pages link to example calls, and crawlers following those pulled whole
   * cities of data and drowned out real use in the API numbers (#5533). The trailing slash matters: without it the
   * rule would also block the /v3/api-docs pages. A crawler that renders our pages obeys this for their background
   * fetches too, hence `apiAllowLines`, which come first for the crawlers that stop at the first rule that matches.
   */
  private val sharedRules: String =
    s"""Disallow: /admin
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
       |Disallow: /profile/
       |$aliasDisallowLines""".stripMargin

  /**
   * Search and AI crawlers that name themselves, obey robots.txt, and crawl prod in volume (#6170). They get
   * `sharedRules` plus `endlessUrlRules`; none is blocked outright.
   *
   * Never add a link-preview fetcher (X, LinkedIn, Facebook, Slack, Discord, …). Those read the default group, and
   * a shared label, Gallery or AccessScore link must keep its card. `GoogleOther` is here because Googlebot's rules
   * don't cover it, and `Baiduspider-render` in case Baidu's page renderer reads only its own name.
   *
   * The traffic watch on the server (`traffic-watch.py` in sidewalk-server-tools) emails when a crawler missing
   * from this list turns up in volume. Its `KNOWN_BOTS` holds these names plus the preview fetchers and our uptime
   * monitor, so a crawler added to one list goes in the other too.
   */
  private val namedCrawlers: Seq[String] = Seq(
    "Googlebot", "GoogleOther", "bingbot", "Applebot", "DuckDuckBot", "YandexBot", "Baiduspider", "Baiduspider-render",
    "PetalBot", "SemrushBot", "KeenableBot", "GPTBot", "OAI-SearchBot", "ClaudeBot", "Claude-SearchBot",
    "PerplexityBot", "meta-externalagent", "LinkupBot", "ExaSearchBot", "Bytespider", "pircrawl"
  )

  /**
   * Keeps the named crawlers off addresses where every label, set of labels or street is its own URL, so a crawler
   * never runs out of them; most of their page loads on prod were these (#6170). Label pages don't need to be in
   * search. Neighborhood reports do, so the label data a rendered Gallery or report page fetches stays allowed, and
   * those Allow lines come first for the crawlers that stop at the first rule that matches.
   */
  private val endlessUrlRules: String =
    """Allow: /label/id/
      |Allow: /label/labels
      |Allow: /label/tags
      |Disallow: /label/
      |Disallow: /gallery?*labelIds=
      |Disallow: /accessScore?*sel=
      |Disallow: /accessScore?*unit=
      |Disallow: /labelMap?*labelId=""".stripMargin

  /**
   * The robots.txt body is fully determined by construction-time config, so build it once: the default group, then
   * the group for `namedCrawlers`.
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
         |$sharedRules
         |
         |${namedCrawlers.map(crawler => s"User-agent: $crawler").mkString("\n")}
         |$sharedRules
         |$endlessUrlRules
         |${if (hasSitemap) s"\nSitemap: $baseUrl/sitemap.xml\n" else ""}""".stripMargin
    else "User-agent: *\nDisallow: /\n"

  /**
   * Builds the sitemap document for these paths.
   *
   * @param paths Site-relative paths of the pages to list.
   * @return      The sitemap XML, each page as an absolute prod URL.
   */
  private def sitemapBody(paths: Seq[String]): String = {
    // Each <loc> goes through SeoUtils.canonicalUrl so the sitemap and the pages' rel=canonical tags agree by
    // construction — notably the root, which canonicalizes with a trailing slash ("https://host/").
    val urls = paths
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
   *
   * Every neighborhood's report is listed after the fixed pages (#6170): reports are what we want found in a search,
   * and a crawler has no other list of them.
   */
  def sitemap: Action[AnyContent] = Action.async {
    if (hasSitemap)
      reportService.regionSlugs.map { slugs =>
        val reportPaths = slugs.values.toSeq.sorted.map(slug => ReportLinks.report(slug))
        Ok(sitemapBody(sitemapPaths ++ reportPaths))
          .as("application/xml; charset=utf-8")
          .withHeaders(CACHE_CONTROL -> "public, max-age=86400")
      }
    else Future.successful(NotFound)
  }
}
