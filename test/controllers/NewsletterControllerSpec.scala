package controllers

import org.apache.pekko.stream.Materializer
import org.scalatest.OptionValues
import org.scalatestplus.play.guice.GuiceOneAppPerSuite
import play.api.Application
import play.api.inject.bind
import play.api.inject.guice.GuiceApplicationBuilder
import play.api.test.FakeRequest
import play.api.test.Helpers.*
import service.{NewsletterArchiveService, NewsletterIssue}
import util.SidewalkSpec

import java.time.LocalDate
import java.util.concurrent.ConcurrentLinkedQueue
import scala.concurrent.Future
import scala.jdk.CollectionConverters.*

/**
 * The newsletter archive (#6083), with a stand-in for the bucket reader so each case decides what the bucket "holds".
 * An issue's HTML comes from outside the app and is served under our address, so the headers that lock it down, and
 * the frame it is shown in, are pinned here word for word: loosening them should take changing this spec on purpose.
 *
 * Every request is cookie-less, since the pages are reached from an email. Requires the Postgres+PostGIS test DB,
 * like the other functional specs.
 */
class NewsletterControllerSpec extends SidewalkSpec with GuiceOneAppPerSuite with OptionValues {

  /** A bucket reader that answers what the current case tells it to, and remembers which issues it was asked for. */
  private class FakeArchive extends NewsletterArchiveService {
    @volatile var listed: Future[Seq[NewsletterIssue]]    = Future.successful(Seq.empty)
    @volatile var pages: String => Future[Option[String]] = _ => Future.successful(None)
    val askedFor                                          = ConcurrentLinkedQueue[String]()

    def issues: Future[Seq[NewsletterIssue]]          = listed
    def issueHtml(id: String): Future[Option[String]] = {
      askedFor.add(id)
      pages(id)
    }
    val bucketOrigin: String = "https://bucket.example"
  }

  private val archive = FakeArchive()

  override def fakeApplication(): Application =
    GuiceApplicationBuilder()
      .disable[modules.ActorModule]
      .overrides(bind[NewsletterArchiveService].toInstance(archive))
      .build()

  given mat: Materializer = app.materializer

  private def get(path: String) = route(app, FakeRequest(GET, path)).get

  private val IssueHtml = "<!DOCTYPE html><html><body><h1>Issue one</h1><script>alert(1)</script></body></html>"

  /** What an issue's frame is allowed, in the frame's attribute and in the HTML's own policy alike. */
  private val Sandbox =
    "allow-same-origin allow-popups allow-popups-to-escape-sandbox allow-top-navigation-by-user-activation"

  private val January  = NewsletterIssue("2027-01", "A new year", LocalDate.of(2027, 1, 20))
  private val November = NewsletterIssue("2026-11", "Waltham students lead the way", LocalDate.of(2026, 12, 3))

  /** The bucket holds these issues' pages and lists them, newest first. */
  private def holding(issues: NewsletterIssue*): Unit = {
    archive.listed = Future.successful(issues)
    archive.pages = id => Future.successful(Option.when(issues.exists(_.id == id))(IssueHtml))
  }

  private val BadIds = Seq("2026-13", "2026-1", "index", "2026-11.html", "..%2Findex.json", "2026-11%0A", "1999-01")

  "GET /newsletter/:id/content" should {
    "serve the bucket's page untouched, locked down by its own Content-Security-Policy" in {
      holding(November)
      val result = get("/newsletter/2026-11/content")

      status(result) mustBe OK
      contentType(result) mustBe Some("text/html")
      charset(result) mustBe Some("utf-8")
      contentAsString(result) mustBe IssueHtml
      // sandbox: no scripts and no forms, whatever the page holds. The rest: nothing loads but inline styles, the
      // bucket's pictures and the site's fonts, and only our own pages may frame it.
      header(CONTENT_SECURITY_POLICY, result) mustBe Some(
        s"sandbox $Sandbox; default-src 'none'; style-src 'unsafe-inline'; img-src https://bucket.example; " +
          "font-src 'self'; base-uri 'none'; form-action 'none'; " +
          "frame-ancestors 'self'"
      )
      // The bare issue is not a page of its own for search engines.
      header("X-Robots-Tag", result).value must include("noindex")
    }

    "never let the page run scripts or post forms" in {
      Sandbox.split(' ') must contain noneOf ("allow-scripts", "allow-forms", "allow-top-navigation", "allow-modals")
      NewsletterController.FrameSandbox mustBe Sandbox
    }

    "be frameable by our own pages only, with no second, looser policy" in {
      holding(November)
      val result = get("/newsletter/2026-11/content")

      header(X_FRAME_OPTIONS, result) mustBe Some("SAMEORIGIN")
      header(X_CONTENT_TYPE_OPTIONS, result) mustBe Some("nosniff")
      headers(result).keys.filter(_.toLowerCase.startsWith("content-security-policy")).toSeq mustBe
        Seq(CONTENT_SECURITY_POLICY)
    }

    "answer 404 for anything not shaped like an issue id, without asking the bucket" in {
      archive.pages = _ => Future.successful(Some(IssueHtml))
      archive.askedFor.clear()
      BadIds.foreach(id => withClue(s"[$id]")(status(get(s"/newsletter/$id/content")) mustBe NOT_FOUND))
      archive.askedFor.asScala mustBe empty
    }

    "answer 404 for an issue the bucket doesn't have, and 503 when the bucket can't be reached" in {
      archive.pages = _ => Future.successful(None)
      status(get("/newsletter/2031-05/content")) mustBe NOT_FOUND

      archive.pages = _ => Future.failed(RuntimeException("bucket down"))
      status(get("/newsletter/2031-05/content")) mustBe SERVICE_UNAVAILABLE
    }
  }

  "GET /newsletter/:id" should {
    "show the issue in a frame that can run no script, never as part of the page itself" in {
      holding(January, November)
      val result = get("/newsletter/2026-11")
      status(result) mustBe OK
      val body = contentAsString(result)

      body must include("""<iframe class="newsletter-frame" src="/newsletter/2026-11/content"""")
      body must include(s"""title="Waltham students lead the way" sandbox="$Sandbox"></iframe>""")
      body must not include "<h1>Issue one</h1>"
      body must not include "alert(1)"
      // The archive page is an ordinary page of ours: nothing else may frame it.
      header(X_FRAME_OPTIONS, result) mustBe Some("DENY")
    }

    "list every issue beside it, newest first, with the open one marked" in {
      holding(January, November)
      val body = contentAsString(get("/newsletter/2026-11"))

      body.indexOf("""href="/newsletter/2027-01"""") must be > 0
      body.indexOf("""href="/newsletter/2027-01"""") must be < body.indexOf("""href="/newsletter/2026-11"""")
      body must include("""<time class="newsletter-nav-date" datetime="2026-12-03">December 3, 2026</time>""")
      "aria-current=\"page\"".r.findAllIn(body).length mustBe 1
      body.indexOf("aria-current=\"page\"") must be > body.indexOf("""href="/newsletter/2026-11"""")
      body must include("<title>Waltham students lead the way — Project Sidewalk</title>")
    }

    "answer a HEAD like a GET, since the send script checks an issue's address that way before sending" in {
      holding(November)
      status(route(app, FakeRequest(HEAD, "/newsletter/2026-11")).get) mustBe OK
    }

    "open an issue the list doesn't name yet, with none marked as open" in {
      archive.listed = Future.successful(Seq(November))
      archive.pages = _ => Future.successful(Some(IssueHtml))
      val result = get("/newsletter/2026-12")

      status(result) mustBe OK
      contentAsString(result) must include("""src="/newsletter/2026-12/content"""")
      contentAsString(result) must not include "aria-current=\"page\""
    }

    "answer 404 for anything not shaped like an issue id, without asking the bucket" in {
      holding(November)
      archive.askedFor.clear()
      BadIds.foreach(id => withClue(s"[$id]")(status(get(s"/newsletter/$id")) mustBe NOT_FOUND))
      archive.askedFor.asScala mustBe empty
    }

    "answer 404 for an issue the bucket doesn't have" in {
      holding(November)
      status(get("/newsletter/2031-05")) mustBe NOT_FOUND
    }

    "say the newsletters can't be loaded, as a 503, when the bucket can't be reached" in {
      archive.listed = Future.failed(RuntimeException("bucket down"))
      archive.pages = _ => Future.failed(RuntimeException("bucket down"))
      val result = get("/newsletter/2026-11")

      status(result) mustBe SERVICE_UNAVAILABLE
      contentAsString(result) must include("The newsletters can&#x27;t be loaded right now")
      contentAsString(result) must not include "<iframe"
    }
  }

  "GET /newsletter" should {
    "open the newest issue" in {
      holding(January, November)
      val result = get("/newsletter")
      status(result) mustBe OK
      val body = contentAsString(result)

      body must include("""src="/newsletter/2027-01/content"""")
      "aria-current=\"page\"".r.findAllIn(body).length mustBe 1
      body.indexOf("aria-current=\"page\"") must be < body.indexOf("""href="/newsletter/2026-11"""")
    }

    "render a title as text, whatever the list file put in it" in {
      holding(NewsletterIssue("2026-11", """<script>alert("x")</script><img src=x onerror=alert(2)>""", November.date))
      val body = contentAsString(get("/newsletter"))

      body must include("&lt;script&gt;alert(&quot;x&quot;)&lt;/script&gt;&lt;img src=x onerror=alert(2)&gt;")
      body must not include """<script>alert("x")"""
      body must not include "<img src=x"
    }

    "write the dates in the reader's language" in {
      holding(November)
      val result = route(app, FakeRequest(GET, "/newsletter").withHeaders(ACCEPT_LANGUAGE -> "es")).get
      contentAsString(result) must include("3 de diciembre de 2026")
    }

    "say so when there are no issues yet" in {
      holding()
      val result = get("/newsletter")
      status(result) mustBe OK
      contentAsString(result) must include("No newsletters yet")
      contentAsString(result) must not include "<iframe"
    }

    "still be a page when the bucket can't be reached, saying so and kept out of search engines" in {
      archive.listed = Future.failed(RuntimeException("bucket down"))
      archive.pages = _ => Future.failed(RuntimeException("bucket down"))
      val result = get("/newsletter")

      status(result) mustBe OK
      header("X-Robots-Tag", result).value must include("noindex")
      contentAsString(result) must include("The newsletters can&#x27;t be loaded right now")
    }

    "say the same when the newest listed issue has no page in the bucket" in {
      archive.listed = Future.successful(Seq(November))
      archive.pages = _ => Future.successful(None)
      val result = get("/newsletter")

      status(result) mustBe OK
      contentAsString(result) must include("The newsletters can&#x27;t be loaded right now")
      contentAsString(result) must not include "<iframe"
    }

    "be linked from the site's footer" in {
      holding()
      contentAsString(get("/newsletter")) must include("""<a href='/newsletter' id="sidewalk-newsletter-link">""")
    }
  }
}
