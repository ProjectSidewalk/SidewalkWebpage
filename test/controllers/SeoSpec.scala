package controllers

import org.apache.pekko.stream.Materializer
import org.scalatestplus.play.guice.GuiceOneAppPerSuite
import play.api.Application
import play.api.inject.guice.GuiceApplicationBuilder
import play.api.mvc.Cookie
import play.api.test.FakeRequest
import play.api.test.Helpers.*
import util.{AnonSession, SidewalkSpec, UserAgents}

/**
 * Shared helpers for the SEO surface specs below (issue #4237): an anon session (some pages, e.g. /mobile, are still
 * SecuredActions that bounce cookie-less requests through /anonSignUp) and a page fetch that follows that flow. The
 * public pages themselves render cookie-less since #4643 — SessionlessPagesSpec pins that contract.
 */
trait SeoSpecHelpers extends AnonSession { this: SidewalkSpec & GuiceOneAppPerSuite =>

  given mat: Materializer = app.materializer

  /** Cookies from the anonymous-signup flow, giving subsequent requests an authenticated session. */
  private lazy val anonCookies: Seq[Cookie] = freshAnonSession()

  /** Fetches a page as an anonymous-but-authenticated user and returns (status, body). */
  def getPage(path: String): (Int, String) = {
    val resp = route(app, FakeRequest(GET, path).withCookies(anonCookies*)).get
    (status(resp), contentAsString(resp))
  }

  /**
   * Fetches a page as a mobile-browser anonymous user. Needs its own cookie jar: Silhouette fingerprints the session
   * by User-Agent, so the shared desktop-minted cookies are rejected when replayed with a mobile UA.
   */
  def getMobilePage(path: String): (Int, String) = {
    val mobileCookies = freshAnonSession(UserAgents.mobile)
    val resp = route(app, FakeRequest(GET, path).withCookies(mobileCookies*).withHeaders(UserAgents.mobile)).get
    (status(resp), contentAsString(resp))
  }
}

/**
 * SEO surface on non-prod stages (issue #4237): test/local servers must never be indexed, so robots.txt disallows
 * everything and every page carries a noindex meta and no canonical (a canonical pointing at prod would conflict
 * with the noindex signal). Requires the Postgres+PostGIS test DB, like the other functional specs.
 */
class SeoSpec extends SidewalkSpec with GuiceOneAppPerSuite with SeoSpecHelpers {

  override def fakeApplication(): Application =
    GuiceApplicationBuilder()
      .disable[modules.ActorModule]
      .configure("environment-type" -> "test")
      .build()

  "GET /robots.txt on a test stage" should {
    "disallow all crawling and advertise no sitemap" in {
      val resp = route(app, FakeRequest(GET, "/robots.txt")).get
      status(resp) mustBe OK
      contentType(resp) mustBe Some("text/plain")
      val body = contentAsString(resp)
      body must include("Disallow: /")
      body must not include "Sitemap:"
    }
  }

  "GET /sitemap.xml on a test stage" should {
    "404 rather than serve cross-host prod URLs" in {
      status(route(app, FakeRequest(GET, "/sitemap.xml")).get) mustBe NOT_FOUND
    }
  }

  "Pages on a test stage" should {
    "carry noindex and no canonical" in {
      val (sc, body) = getPage("/")
      sc mustBe OK
      body must include("noindex")
      body must not include "rel=\"canonical\""
    }
  }

  "Responses from a test stage" should {
    "carry X-Robots-Tag: noindex, nofollow" in {
      header("X-Robots-Tag", route(app, FakeRequest(GET, "/robots.txt")).get) mustBe Some("noindex, nofollow")
    }
  }
}

/**
 * SEO surface on prod (issue #4237): robots.txt allows crawling (minus admin/auth/alias paths) and points at the
 * sitemap; pages carry canonical + description + Open Graph/Twitter tags and no noindex; the landing page has an h1,
 * JSON-LD, and a viewport meta inside the real head. Requires the Postgres+PostGIS test DB.
 */
class SeoProdSpec extends SidewalkSpec with GuiceOneAppPerSuite with SeoSpecHelpers {

  private lazy val cityId: String = com.typesafe.config.ConfigFactory.load().getString("city-id")

  // All three inputs to indexability are pinned: on a private or Infra3D city every assertion below would invert.
  override def fakeApplication(): Application =
    GuiceApplicationBuilder()
      .disable[modules.ActorModule]
      .configure(
        "environment-type"                      -> "prod",
        s"city-params.status.$cityId"           -> "public",
        s"city-params.pano-viewer-type.$cityId" -> "gsv"
      )
      .build()

  "GET /robots.txt on prod" should {
    "allow crawling, disallow the admin/auth/alias surface, and advertise the sitemap" in {
      val resp = route(app, FakeRequest(GET, "/robots.txt")).get
      val body = contentAsString(resp)
      body must include("Disallow: /admin")
      body must include("Sitemap: http")
      body must not include "Disallow: /\n"
      // The alias Disallow lines are derived from the canonical-alias map, so assert against the same source.
      models.utils.SeoUtils.robotsDisallowedAliases.foreach { alias => body must include(s"Disallow: $alias") }
      // Public pages render sessionlessly since #4643, so /anonSignUp is blocked: a crawler hitting it directly
      // would mint a throwaway anonymous account per hit.
      body must include("Disallow: /anonSignUp")
      // The API is off limits to crawlers (#5533). The trailing slash keeps the docs pages crawlable.
      body must include("Disallow: /v3/api/\n")
      // Only the calls that put searchable text on a public page are let through, so a new endpoint starts blocked.
      val Array(defaultGroup, namedGroup) = body.split("\n\n").take(2)
      defaultGroup.linesIterator.filter(_.startsWith("Allow:")).toSeq mustBe
        Seq(
          "Allow: /v3/api/aggregateStats$",
          "Allow: /v3/api/accessScoreSpotlight",
          "Allow: /v3/api/*utm_source=apiDocs"
        )
      // Every username is its own address, and a profile 303s a crawler into the disallowed /anonSignUp anyway.
      body must include("Disallow: /profile/\n")
      // Aliases are prefix matches, so /v3/api-docs must not appear: it would block the /v3/api-docs/* doc pages.
      body must not include "Disallow: /v3/api-docs"
      // The retired mobile auth routes 301 to the already-disallowed /signIn·/signUp (#4884).
      body must not include "Disallow: /signInMobile"
      body must not include "Disallow: /signUpMobile"
      header(CACHE_CONTROL, resp) mustBe defined
    }

    "keep the named crawlers off the endless addresses, and leave the default group open for link previews (#6170)" in {
      val body                              = contentAsString(route(app, FakeRequest(GET, "/robots.txt")).get)
      val Array(defaultGroup, namedGroup)   = body.split("\n\n").take(2)
      def rules(group: String): Seq[String] = group.linesIterator.filterNot(_.startsWith("User-agent:")).toSeq

      // Link-preview fetchers read the default group, and a shared label, Gallery or AccessScore link must keep its
      // card, so that group blocks none of those pages and no preview fetcher is ever named.
      defaultGroup.linesIterator.next() mustBe "User-agent: *"
      Seq("/label/", "/gallery?", "/accessScore?", "/labelMap?").foreach { page => defaultGroup must not include page }
      Seq("Twitterbot", "facebookexternalhit", "LinkedInBot", "Slackbot", "Discordbot", "WhatsApp", "TelegramBot")
        .foreach { fetcher => body must not include s"User-agent: $fetcher" }

      // Googlebot's rules don't cover GoogleOther, so each crawler is named on its own line.
      namedGroup must include("User-agent: Googlebot\n")
      namedGroup must include("User-agent: GoogleOther\n")
      // A named group replaces the default one for its crawlers, so it has to repeat every default rule.
      rules(namedGroup).take(rules(defaultGroup).size) mustBe rules(defaultGroup)
      // The label data a rendered Gallery or report page fetches stays open, ahead of the rule that blocks label pages.
      rules(namedGroup).drop(rules(defaultGroup).size) mustBe
        Seq(
          "Allow: /label/id/", "Allow: /label/labels", "Allow: /label/tags", "Disallow: /label/",
          "Disallow: /gallery?*labelIds=", "Disallow: /accessScore?*sel=", "Disallow: /accessScore?*unit=",
          "Disallow: /labelMap?*labelId="
        )
    }
  }

  "An indexable prod city" should {
    "send no X-Robots-Tag header at all" in {
      // An indexable city sends none at all: "X-Robots-Tag: all" says nothing an absent header does not (#5120).
      header("X-Robots-Tag", route(app, FakeRequest(GET, "/robots.txt")).get) mustBe None
      header("X-Robots-Tag", route(app, FakeRequest(GET, "/sitemap.xml")).get) mustBe None
    }
  }

  "GET /sitemap.xml" should {
    "list the public pages with absolute prod URLs and no duplicate-alias URLs" in {
      val resp = route(app, FakeRequest(GET, "/sitemap.xml")).get
      status(resp) mustBe OK
      contentType(resp) mustBe Some("application/xml")
      header(CACHE_CONTROL, resp) mustBe defined
      val body = contentAsString(resp)
      body must include("<urlset")
      body must include("/about</loc>")
      body must include("/v3/api-docs/rawLabels</loc>")
      body must include("/v3/api-docs/sidewalkPresence</loc>")
      body must include("/v3/api-docs/places</loc>")
      // Still-SecuredAction pages 303 crawlers into the disallowed /anonSignUp, so promoting them would only
      // manufacture crawl errors; they return to the sitemap if their shells go sessionless (#4643 phase 3).
      body must not include "/explore</loc>"
      body must not include "/validate</loc>"
      // The root <loc> keeps its trailing slash so it matches the landing page's rel=canonical URL exactly; no other
      // sitemap path ends in a slash.
      body must include("/</loc>")
      // Only canonical spellings belong in the sitemap; aliases would compete with their canonical pages.
      models.utils.SeoUtils.robotsDisallowedAliases.foreach { alias => body must not include s"$alias</loc>" }
      body must not include "/v3/api-docs</loc>"
    }

    "list the reports page and every neighborhood's report (#6170)" in {
      val body  = contentAsString(route(app, FakeRequest(GET, "/sitemap.xml")).get)
      val slugs = await(app.injector.instanceOf[service.ReportService].regionSlugs).values
      slugs must not be empty
      body must include("/reports</loc>")
      slugs.foreach { slug => body must include(s"${models.report.ReportLinks.report(slug)}</loc>") }
    }
  }

  "The landing page on prod" should {
    "carry the full SEO head contract" in {
      val (sc, body) = getPage("/")
      sc mustBe OK
      body must include("rel=\"canonical\"")
      body must include("name=\"description\"")
      body must include("og:title")
      body must include("og:image")
      body must include("twitter:card")
      body must include("application/ld+json")
      body must include("<h1")
      body must not include "noindex"
      // The viewport meta must appear before </head> so browsers apply it during initial layout.
      body.indexOf("name=\"viewport\"") must be < body.indexOf("</head>")
    }

    "canonicalize the /home alias to the bare root" in {
      val (sc, body) = getPage("/home")
      sc mustBe OK
      // Scope the check to the canonical tag itself: the sign-in modal legitimately embeds returnUrl="/home".
      val canonicalHref = "rel=\"canonical\" href=\"([^\"]+)\"".r.findFirstMatchIn(body).map(_.group(1))
      canonicalHref.isDefined mustBe true
      canonicalHref.get must not include "/home"
    }

    "canonicalize the /v3/api-docs alias to /api" in {
      val (sc, body) = getPage("/v3/api-docs")
      sc mustBe OK
      val canonicalHref = "rel=\"canonical\" href=\"([^\"]+)\"".r.findFirstMatchIn(body).map(_.group(1))
      canonicalHref.isDefined mustBe true
      canonicalHref.get must endWith("/api")
    }
  }

  "API-docs pages" should {
    "carry the shared per-page title pattern" in {
      val (sc, body) = getPage("/v3/api-docs/rawLabels")
      sc mustBe OK
      body must include(s"<title>${models.utils.SeoUtils.apiDocsTitle("Raw Labels API")}</title>")
    }

    "contain no links to the nonexistent /api-docs/* path family" in {
      Seq("/v3/api-docs/rawLabels", "/v3/api-docs/labelClusters", "/v3/api-docs/regions", "/v3/api-docs/streets")
        .foreach { path =>
          val (sc, body) = getPage(path)
          sc mustBe OK
          withClue(s"$path links to a 404ing /api-docs/... URL: ") { body must not include "href=\"/api-docs/" }
        }
    }
  }

  "The mobile Validate page" should {
    "lay out at the device's own width" in {
      val (sc, body) = getMobilePage("/mobile")
      sc mustBe OK
      // The whole tag, so the width can't come from some other element's attributes. No maximum-scale or
      // user-scalable=no either: pinch zoom is a WCAG 1.4.4 affordance.
      body must include("<meta name=\"viewport\" content=\"width=device-width, initial-scale=1\">")
      // Must appear before </head> so browsers apply it during initial layout.
      body.indexOf("name=\"viewport\"") must be < body.indexOf("</head>")
    }
  }

  "The About page" should {
    "render with an h1 and AboutPage JSON-LD" in {
      val (sc, body) = getPage("/about")
      sc mustBe OK
      body must include("<h1")
      body must include("AboutPage")
    }
  }

  "The language menu (#6163)" should {
    "offer each language as a form button, never as a link for a crawler to follow" in {
      val (sc, body) = getPage("/about")
      sc mustBe OK
      body must include("<button type=\"submit\" form=\"language-form\" name=\"language\" value=\"es\"")
      body must not include "/changeLanguage?"
    }
  }

  "The data license (#5059)" should {
    "be linked from every page where people look for it" in {
      Seq("/api", "/about", "/terms").foreach { path =>
        val (sc, body) = getPage(path)
        sc mustBe OK
        withClue(s"$path: ") { body must include("href=\"https://creativecommons.org/publicdomain/zero/1.0/\"") }
      }
    }
  }

  "The Dataset markup on /api (#5059)" should {
    "say which period the city's data covers and how to identify it" in {
      val (sc, body)  = getPage("/api")
      val launchDate  = app.configuration.get[String](s"city-params.launch-date.$cityId")
      val datasetPage = app.configuration.get[String](s"city-params.landing-page-url.prod.$cityId").stripSuffix("/")
      sc mustBe OK
      body must include(s"\"temporalCoverage\":\"$launchDate/..\"")
      body must include(s"\"identifier\":\"$datasetPage/api\"")
    }
  }
}

/**
 * SEO surface on a sign-in-walled city (#4643). Infra3D's imagery licence keeps every page behind a sign-in, so a
 * cookie-less crawler is bounced to /signIn — a path robots.txt disallows. Promoting pages that redirect into a
 * disallowed path only manufactures crawl errors, so such a city must advertise and serve no sitemap at all. Uses the
 * configured city with its pano source overridden, rather than hard-coding an Infra3D city id, so the spec doesn't
 * depend on which city this environment runs.
 */
class SeoSignInWalledSpec extends SidewalkSpec with GuiceOneAppPerSuite {

  private lazy val cityId: String = com.typesafe.config.ConfigFactory.load().getString("city-id")

  override def fakeApplication(): Application =
    GuiceApplicationBuilder()
      .disable[modules.ActorModule]
      .configure(
        "environment-type"                      -> "prod",
        s"city-params.status.$cityId"           -> "public",
        s"city-params.pano-viewer-type.$cityId" -> "infra3d"
      )
      .build()

  given mat: Materializer = app.materializer

  "GET /sitemap.xml on a sign-in-walled prod city" should {
    "404 rather than promote pages that bounce a crawler to the disallowed /signIn" in {
      status(route(app, FakeRequest(GET, "/sitemap.xml")).get) mustBe NOT_FOUND
    }
  }

  "GET /robots.txt on a sign-in-walled prod city" should {
    "keep the Disallow rules but advertise no sitemap" in {
      val body = contentAsString(route(app, FakeRequest(GET, "/robots.txt")).get)
      body must include("Disallow: /admin")
      body must not include "Sitemap:"
    }
  }

  "Every response from a sign-in-walled prod city" should {
    "carry X-Robots-Tag: noindex, nofollow" in {
      header("X-Robots-Tag", route(app, FakeRequest(GET, "/robots.txt")).get) mustBe Some("noindex, nofollow")
    }
  }
}

/**
 * SEO surface on a private prod city (#5120) — the research partnerships and pilots that run on prod but are not
 * launched publicly. These assertions are the whole of what keeps them out of the search index. Overrides the
 * configured city's status rather than hard-coding a private city id, so the spec runs on any city.
 */
class SeoPrivateCitySpec extends SidewalkSpec with GuiceOneAppPerSuite with SeoSpecHelpers {

  private lazy val cityId: String = com.typesafe.config.ConfigFactory.load().getString("city-id")

  override def fakeApplication(): Application =
    GuiceApplicationBuilder()
      .disable[modules.ActorModule]
      .configure(
        "environment-type"                      -> "prod",
        s"city-params.status.$cityId"           -> "private",
        s"city-params.pano-viewer-type.$cityId" -> "gsv"
      )
      .build()

  "Every response from a private prod city" should {
    "carry X-Robots-Tag: noindex, nofollow" in {
      // One path per response kind a <meta> tag cannot reach, so narrowing the filter to HTML or to routed actions
      // can't pass the suite.
      Seq("/assets/images/psmockup.jpg", "/no-such-path-12345", "/v3/api/labelTypes", "/robots.txt", "/sitemap.xml")
        .foreach { path =>
          withClue(s"$path: ") {
            header("X-Robots-Tag", route(app, FakeRequest(GET, path)).get) mustBe Some("noindex, nofollow")
          }
        }
    }

    "carry it even on a response a security filter short-circuits" in {
      // AllowedHostsFilter rejects before any action runs, so this holds only while SeoRobotsFilter is the outermost
      // entry in play.filters.enabled — the regression pin for that ordering.
      val resp = route(app, FakeRequest(GET, "/robots.txt").withHeaders(HOST -> "evil.example.com")).get
      status(resp) mustBe BAD_REQUEST
      header("X-Robots-Tag", resp) mustBe Some("noindex, nofollow")
    }
  }

  "Pages on a private prod city" should {
    "carry noindex and no canonical" in {
      val (sc, body) = getPage("/")
      sc mustBe OK
      body must include("noindex")
      body must not include "rel=\"canonical\""
    }
  }

  "GET /sitemap.xml on a private prod city" should {
    "404 rather than advertise the city's pages" in {
      status(route(app, FakeRequest(GET, "/sitemap.xml")).get) mustBe NOT_FOUND
    }
  }

  "GET /robots.txt on a private prod city" should {
    "still allow the crawl, so the noindex signal is actually seen" in {
      // Deliberately not `Disallow: /`: a URL blocked by robots.txt is never fetched, so the crawler never sees the
      // noindex and can still list the URL on the strength of an inbound link. Google's own guidance is to allow the
      // crawl and let the noindex land.
      val body = contentAsString(route(app, FakeRequest(GET, "/robots.txt")).get)
      body must include("Disallow: /admin")
      body must not include "Disallow: /\n"
      body must not include "Sitemap:"
    }
  }
}
