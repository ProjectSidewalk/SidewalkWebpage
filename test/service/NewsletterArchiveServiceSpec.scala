package service

import org.apache.pekko.actor.ActorSystem
import org.apache.pekko.stream.{Materializer, StreamLimitReachedException}
import org.apache.pekko.stream.scaladsl.Source
import org.scalatest.concurrent.Eventually
import org.scalatest.time.{Seconds, Span}
import org.scalatestplus.play.guice.GuiceOneAppPerSuite
import play.api.cache.AsyncCacheApi
import play.api.inject.guice.GuiceApplicationBuilder
import play.api.libs.json.Json
import play.api.libs.ws.WSClient
import play.api.mvc.{Result, Results}
import play.api.routing.sird.*
import play.api.{Application, Configuration}
import play.core.server.Server
import util.SidewalkSpec

import java.time.{LocalDate, OffsetDateTime}
import java.util.concurrent.atomic.AtomicInteger
import scala.concurrent.duration.*
import scala.concurrent.{Await, ExecutionContext, Future}

/**
 * How the newsletter archive reads its bucket (#6083), against a local stand-in for it: what it will and won't ask
 * for, how much it will read, and what it serves when the bucket is down. The bucket is outside the app, so these
 * limits are what keep a bad file there from reaching a visitor or the server's memory.
 *
 * Boots the real app for its web client and cache, like the other functional specs; the scheduling actors are off.
 */
class NewsletterArchiveServiceSpec extends SidewalkSpec with GuiceOneAppPerSuite with Eventually {
  import NewsletterArchiveService.*

  override def fakeApplication(): Application =
    GuiceApplicationBuilder().disable[modules.ActorModule].build()

  given ec: ExecutionContext = app.injector.instanceOf[ExecutionContext]
  given mat: Materializer    = app.materializer

  private val cacheApi = app.injector.instanceOf[AsyncCacheApi]

  private val ListKey = "newsletter:issues:v1"

  private def await[T](f: Future[T]): T = Await.result(f, 30.seconds)

  /**
   * Runs `body` against a service whose bucket is a local server, with nothing cached from an earlier case.
   *
   * @param answer What the bucket answers for a file under `issues/`, by file name.
   * @param body   Gets the service, its cache layer, and a count of the requests the bucket has seen.
   */
  private def withBucket[T](
      answer: String => Result
  )(body: (NewsletterArchiveService, SwrCache, AtomicInteger) => T): T = {
    val requests = AtomicInteger(0)
    Server.withRouterFromComponents() { components =>
      { case GET(p"/issues/$file") =>
        components.defaultActionBuilder { _ =>
          requests.incrementAndGet()
          answer(file)
        }
      }
    } { port =>
      await(cacheApi.removeAll())
      // Its own cache layer, so one case's failure backoff can't answer for the next.
      val swrCache = SwrCache(cacheApi, app.injector.instanceOf[ActorSystem])
      val service  = NewsletterArchiveServiceImpl(
        app.injector.instanceOf[WSClient],
        swrCache,
        Configuration("newsletter.bucket-url" -> s"http://localhost:${port.value}")
      )
      body(service, swrCache, requests)
    }
  }

  private def serviceAt(bucketUrl: String): NewsletterArchiveService = NewsletterArchiveServiceImpl(
    app.injector.instanceOf[WSClient],
    app.injector.instanceOf[SwrCache],
    Configuration("newsletter.bucket-url" -> bucketUrl)
  )

  "An issue id" should {
    "be a year and a month and nothing else" in {
      Seq("2026-11", "2026-01", "2099-12").foreach(id => withClue(id)(isIssueId(id) mustBe true))
      Seq("", "2026", "2026-1", "2026-13", "2026-00", "1999-12", "2026-11.html", "2026-11/", "../index", "2026-11 ",
        "index", "２０２６-11", "2026-11\n").foreach(id => withClue(s"[$id]")(isIssueId(id) mustBe false))
    }
  }

  "The list file" should {
    "be read newest first, leaving out entries that don't fit and repeats of an id" in {
      val json = Json.parse("""{"issues": [
        {"id": "2026-11", "title": "  Waltham students lead the way ", "date": "2026-12-03"},
        {"id": "2027-01", "title": "A new year", "date": "2027-01-20"},
        {"id": "2026-12", "title": "December", "date": "2026-12-28"},
        {"id": "2026-11", "title": "A second entry for the same issue", "date": "2026-12-04"},
        {"id": "../etc", "title": "Not an id", "date": "2026-12-03"},
        {"id": "2026-10", "title": "", "date": "2026-10-01"},
        {"id": "2026-09", "title": "No date"},
        {"id": "2026-08", "title": "Not a date", "date": "last Tuesday"},
        {"id": 202607, "title": "A number for an id", "date": "2026-07-01"},
        "not an entry at all"
      ]}""")
      parseIssues(json) mustBe Seq(
        NewsletterIssue("2027-01", "A new year", LocalDate.of(2027, 1, 20)),
        NewsletterIssue("2026-12", "December", LocalDate.of(2026, 12, 28)),
        NewsletterIssue("2026-11", "Waltham students lead the way", LocalDate.of(2026, 12, 3))
      )
    }

    "have its titles cut to a sane length" in {
      val json =
        Json.obj("issues" -> Json.arr(Json.obj("id" -> "2026-11", "title" -> "x" * 5000, "date" -> "2026-12-03")))
      parseIssues(json).map(_.title.length) mustBe Seq(MaxTitleLength)
    }

    "be refused when none of its entries fit, so a changed format can't empty the page" in {
      an[IllegalArgumentException] mustBe thrownBy(parseIssues(Json.parse("""{"issues": [{"id": "nope"}]}""")))
      parseIssues(Json.parse("""{"issues": []}""")) mustBe empty
    }

    "be refused when it has no list of issues, so a broken upload can't empty the page" in {
      an[IllegalArgumentException] mustBe thrownBy(parseIssues(Json.obj("issues" -> "none")))
      an[IllegalArgumentException] mustBe thrownBy(parseIssues(Json.arr()))
    }
  }

  "The archive" should {
    "list what the bucket's list file names" in withBucket {
      case "index.json" =>
        Results.Ok("""{"issues": [{"id": "2026-11", "title": "First", "date": "2026-12-03"}]}""")
      case _ => Results.Forbidden
    } { (service, _, _) =>
      await(service.issues) mustBe Seq(NewsletterIssue("2026-11", "First", LocalDate.of(2026, 12, 3)))
    }

    "fail when the bucket shows no list file, which is also what broken public access looks like" in withBucket(_ =>
      Results.Forbidden
    ) { (service, _, _) => a[NoSuchFile] mustBe thrownBy(await(service.issues)) }

    "keep the list and an issue it holds when the bucket stops showing them" in withBucket(_ => Results.Forbidden) {
      (service, swrCache, _) =>
        val listed    = Seq(NewsletterIssue("2026-11", "From before", LocalDate.of(2026, 12, 3)))
        val anHourAgo = OffsetDateTime.now().minusHours(1)
        await(swrCache.putComputedAt(ListKey, listed, anHourAgo, KeepFor))
        await(swrCache.putComputedAt("newsletter:issue:2026-11:v1", "<html>saved</html>", anHourAgo, KeepFor))

        await(service.issues) mustBe listed
        await(service.issueHtml("2026-11")) mustBe Some("<html>saved</html>")
    }

    "serve an issue's page as the bucket holds it" in withBucket {
      case "2026-11.html" => Results.Ok("<html><body>Issue one</body></html>")
      case _              => Results.Forbidden
    } { (service, _, _) => await(service.issueHtml("2026-11")) mustBe Some("<html><body>Issue one</body></html>") }

    "never ask the bucket for something that isn't shaped like an issue id" in withBucket(_ => Results.Ok("leaked")) {
      (service, _, requests) =>
        Seq("index.json", "../index.json", "2026-13", "2026-11.html", "", "index").foreach { id =>
          withClue(s"[$id]")(await(service.issueHtml(id)) mustBe None)
        }
        requests.get mustBe 0
    }

    "answer None for an issue the bucket doesn't have, whether it says 403 like S3 or 404" in withBucket {
      case "2026-10.html" => Results.Forbidden
      case _              => Results.NotFound
    } { (service, _, _) =>
      await(service.issueHtml("2026-10")) mustBe None
      await(service.issueHtml("2026-09")) mustBe None
    }

    "ask the bucket once for an issue it doesn't have, however often it is requested" in withBucket(_ =>
      Results.Forbidden
    ) { (service, _, requests) =>
      (1 to 5).foreach(_ => await(service.issueHtml("2026-10")) mustBe None)
      requests.get mustBe 1
    }

    "refuse an issue bigger than the size cap, with or without a declared length" in withBucket {
      case "2026-11.html" => Results.Ok("x" * (MaxIssueBytes.toInt + 1))
      // Sent in pieces with no length up front, so only counting the bytes as they arrive can catch it.
      case _ => Results.Ok.chunked(Source.repeat("x" * 8192).take(MaxIssueBytes / 8192 + 8))
    } { (service, _, _) =>
      a[StreamLimitReachedException] mustBe thrownBy(await(service.issueHtml("2026-11")))
      a[StreamLimitReachedException] mustBe thrownBy(await(service.issueHtml("2026-12")))
    }

    "fail, with nothing to show, when the bucket is down and nothing is cached" in withBucket { _ =>
      Results.InternalServerError
    } { (service, _, _) =>
      a[RuntimeException] mustBe thrownBy(await(service.issues))
      a[RuntimeException] mustBe thrownBy(await(service.issueHtml("2026-11")))
    }

    "treat a redirect as a failure instead of following it" in withBucket {
      case "2026-11.html" => Results.Redirect("/issues/elsewhere.html")
      case _              => Results.Ok("somewhere else")
    } { (service, _, requests) =>
      a[RuntimeException] mustBe thrownBy(await(service.issueHtml("2026-11")))
      requests.get mustBe 1
    }

    "keep serving the copy it has when a refresh fails" in withBucket(_ => Results.InternalServerError) {
      (service, swrCache, requests) =>
        val cached = Seq(NewsletterIssue("2026-11", "From before the outage", LocalDate.of(2026, 12, 3)))
        // An hour old: past the fresh window, so the next read also tries the bucket.
        await(swrCache.putComputedAt(ListKey, cached, OffsetDateTime.now().minusHours(1), KeepFor))

        await(service.issues) mustBe cached
        eventually(timeout(Span(10, Seconds)))(swrCache.isBackingOff(ListKey, FailureBackoff) mustBe true)
        await(service.issues) mustBe cached
        requests.get mustBe 1
    }
  }

  "The bucket address" should {
    "be the newsletter's own bucket, over https" in {
      app.injector.instanceOf[NewsletterArchiveService].bucketOrigin mustBe
        "https://projectsidewalk-newsletter.s3.us-west-2.amazonaws.com"
    }

    "give its origin without any path" in {
      serviceAt("https://bucket.example/some/folder/").bucketOrigin mustBe "https://bucket.example"
    }

    "be refused over plain http anywhere but this machine" in {
      an[IllegalArgumentException] mustBe thrownBy(serviceAt("http://projectsidewalk-newsletter.s3.amazonaws.com"))
      an[IllegalArgumentException] mustBe thrownBy(serviceAt("ftp://bucket.example"))
      serviceAt("http://localhost:1234").bucketOrigin mustBe "http://localhost:1234"
    }
  }
}
