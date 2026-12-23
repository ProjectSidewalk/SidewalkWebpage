package service

import com.google.inject.ImplementedBy
import org.apache.pekko.stream.Materializer
import org.apache.pekko.stream.scaladsl.Sink
import org.apache.pekko.util.ByteString
import play.api.Configuration
import play.api.libs.json.{JsValue, Json}
import play.api.libs.ws.WSClient

import java.net.URI
import java.time.LocalDate
import javax.inject.{Inject, Singleton}
import scala.concurrent.duration.*
import scala.concurrent.{ExecutionContext, Future}
import scala.util.Try
import scala.util.control.NoStackTrace

/**
 * One past newsletter, as the archive's list names it.
 *
 * @param id    The issue's id, shaped like `2026-11`; also its address under `/newsletter/`.
 * @param title The email's subject line. Plain text from outside the app, so it is only ever rendered escaped.
 * @param date  The day the issue was sent.
 */
case class NewsletterIssue(id: String, title: String, date: LocalDate)

/**
 * Reads past newsletters from the public bucket the send script uploads them to (#6083), so a new issue needs no
 * deploy. Nothing from the bucket is trusted: only well-shaped addresses are fetched, with a size cap and a timeout.
 */
@ImplementedBy(classOf[NewsletterArchiveServiceImpl])
trait NewsletterArchiveService {

  /**
   * @return The listed issues, newest first. Fails when the list can't be read and no earlier copy is cached.
   */
  def issues: Future[Seq[NewsletterIssue]]

  /**
   * @param id An id from the URL. Anything not shaped like an issue id is answered without asking the bucket.
   * @return   The issue's whole HTML page, or None when there is no such issue. Fails when the bucket can't be
   *           reached and no earlier copy is cached.
   */
  def issueHtml(id: String): Future[Option[String]]

  /** @return The bucket's origin (`https://host`), the one place an issue's pictures may load from. */
  def bucketOrigin: String
}

@Singleton
class NewsletterArchiveServiceImpl @Inject() (ws: WSClient, swrCache: SwrCache, config: Configuration)(using
    ec: ExecutionContext,
    mat: Materializer
) extends NewsletterArchiveService {
  import NewsletterArchiveService.*

  private val bucketUrl: String = config.get[String]("newsletter.bucket-url").stripSuffix("/")

  // Plain http is for a stand-in on this machine only, which the specs use.
  val bucketOrigin: String = originOf(bucketUrl, "newsletter.bucket-url", allowLocalHttp = true)

  def issues: Future[Seq[NewsletterIssue]] =
    swrCache.staleWhileRevalidate("newsletter:issues:v1", FreshFor, KeepFor, FailureBackoff) {
      fetch("issues/index.json", MaxListBytes).map(body => parseIssues(Json.parse(body)))
    }

  def issueHtml(id: String): Future[Option[String]] =
    if (!isIssueId(id)) Future.successful(None)
    else
      swrCache
        .staleWhileRevalidate(s"newsletter:issue:$id:v1", FreshFor, KeepFor, FailureBackoff) {
          fetch(s"issues/$id.html", MaxIssueBytes)
        }
        .map(Some(_))
        .recover { case _: NoSuchFile => None }

  /**
   * Fetches one file from the bucket, reading no more than `maxBytes` of it.
   *
   * @param path     The file's path under the bucket address, always built here and never from request text.
   * @param maxBytes The most the file may weigh; a bigger one fails the fetch instead of filling memory.
   * @return         The file as text. Fails with [[NoSuchFile]] when the bucket has none, and on any other answer.
   */
  private def fetch(path: String, maxBytes: Long): Future[String] =
    ws.url(s"$bucketUrl/$path")
      .addHttpHeaders("User-Agent" -> OutboundHttp.UserAgent)
      // A redirect could point the server anywhere, so one is treated as a failure rather than followed.
      .withFollowRedirects(false)
      .withRequestTimeout(RequestTimeout)
      .withMethod("GET")
      .stream()
      .flatMap { response =>
        response.status match {
          case 200 =>
            response.bodyAsSource
              .limitWeighted(maxBytes)(_.size.toLong)
              .runFold(ByteString.empty)(_ ++ _)
              .map(_.utf8String)
          // S3 answers 403, not 404, for a missing file in a bucket that doesn't let the public list its contents.
          case 403 | 404 =>
            val _ = response.bodyAsSource.runWith(Sink.cancelled)
            Future.failed(NoSuchFile(path))
          case status =>
            val _ = response.bodyAsSource.runWith(Sink.cancelled)
            Future.failed(RuntimeException(s"Newsletter bucket answered $status for $path"))
        }
      }
}

object NewsletterArchiveService {

  /**
   * The bucket has no such file, or won't show it. A failure rather than an answer, because S3 says the same thing
   * when public access breaks: the cache then keeps the copy it holds, and asks again after `FailureBackoff`.
   */
  class NoSuchFile(path: String) extends RuntimeException(s"The newsletter bucket has no $path") with NoStackTrace

  /** How long a fetched list or issue is served before the next request also refreshes it in the background. */
  val FreshFor: FiniteDuration = 10.minutes

  /** How long the last good copy keeps being served when the bucket can't be reached. */
  val KeepFor: FiniteDuration = 7.days

  /** After a failed fetch, how long before the bucket is asked again, so an outage isn't hammered. */
  val FailureBackoff: FiniteDuration = 1.minute

  val RequestTimeout: FiniteDuration = 5.seconds

  /** The list is a few lines per issue; this leaves room for decades of them. */
  val MaxListBytes: Long = 256L * 1024

  /** An issue is an email, tens of kilobytes with its pictures linked rather than embedded. */
  val MaxIssueBytes: Long = 1024L * 1024

  val MaxTitleLength: Int = 200

  /**
   * @param url            An address from the config.
   * @param setting        The config key it came from, for the error message.
   * @param allowLocalHttp Whether plain http is accepted when the host is this machine.
   * @return               Its origin (`https://host`), as a Content-Security-Policy names it. Refuses anything that
   *                       isn't https, since http would let the network rewrite what is loaded.
   */
  def originOf(url: String, setting: String, allowLocalHttp: Boolean = false): String = {
    val uri      = URI.create(url)
    val host     = Option(uri.getHost).getOrElse("")
    val loopback = allowLocalHttp && uri.getScheme == "http" && Set("localhost", "127.0.0.1").contains(host)
    require(host.nonEmpty && (uri.getScheme == "https" || loopback), s"$setting must be an https address, got $url")
    s"${uri.getScheme}://$host${if (uri.getPort >= 0) s":${uri.getPort}" else ""}"
  }

  /** A year and a month, like `2026-11`. Kept this tight so the ids that can ever be fetched or cached are few. */
  private val IssueId = """20\d{2}-(0[1-9]|1[0-2])""".r

  /** Whether `id` is shaped like an issue id; anything else never reaches the bucket. */
  def isIssueId(id: String): Boolean = IssueId.matches(id)

  /**
   * Reads the list file, `{"issues": [{"id": "2026-11", "title": "…", "date": "2026-12-03"}]}`. An entry that doesn't
   * fit is left out, but a file with no `issues` list, or with entries and none that fit, is an error, so a broken
   * upload can't empty a good cached list.
   *
   * @param json The parsed list file.
   * @return     The usable issues, newest first.
   */
  def parseIssues(json: JsValue): Seq[NewsletterIssue] = {
    val entries = (json \ "issues").asOpt[Seq[JsValue]].getOrElse {
      throw IllegalArgumentException("The newsletter list file has no \"issues\" list")
    }
    val usable = entries.flatMap { entry =>
      for {
        id    <- (entry \ "id").asOpt[String].filter(isIssueId)
        title <- (entry \ "title").asOpt[String].map(_.trim.take(MaxTitleLength)).filter(_.nonEmpty)
        date  <- (entry \ "date").asOpt[String].flatMap(text => Try(LocalDate.parse(text)).toOption)
      } yield NewsletterIssue(id, title, date)
    }
    if (entries.nonEmpty && usable.isEmpty) throw IllegalArgumentException("No entry in the newsletter list fits")
    usable
      .distinctBy(_.id)
      .sortBy(issue => (issue.date.toEpochDay, issue.id))
      .reverse
  }
}
