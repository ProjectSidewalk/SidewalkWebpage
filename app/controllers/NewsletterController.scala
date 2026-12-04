package controllers

import controllers.base.*
import models.auth.DefaultEnv
import play.api.{Configuration, Logger}
import play.api.mvc.{Action, AnyContent, Result}
import play.silhouette.api.Silhouette
import play.silhouette.api.actions.UserAwareRequest
import play.twirl.api.Html
import service.{ConfigService, NewsletterArchiveService, NewsletterIssue}
import views.NewsletterPane

import javax.inject.{Inject, Singleton}
import scala.concurrent.{ExecutionContext, Future}
import scala.util.control.NonFatal

/**
 * The public newsletter archive (#6083): the issues in the page shell's sidebar, the open one in a frame beside it.
 * It uses Silhouette's own user-aware action, like the unsubscribe page, because emails link here: it has to open
 * without signing in, even on the cities that put the rest of the site behind sign-in.
 */
@Singleton
class NewsletterController @Inject() (
    cc: CustomControllerComponents,
    config: Configuration,
    silhouette: Silhouette[DefaultEnv],
    configService: ConfigService,
    newsletters: NewsletterArchiveService
)(using assets: AssetsFinder, ec: ExecutionContext)
    extends CustomBaseController(cc) {
  import NewsletterController.FrameSandbox

  given Configuration = config

  private val logger = Logger(this.getClass)

  /** Where the site's web fonts are served from, which an issue's styles name. */
  private val fontOrigin: String =
    NewsletterArchiveService.originOf(config.get[String]("newsletter.font-origin"), "newsletter.font-origin")

  /**
   * What the browser may do with an issue's HTML, which comes from outside the app: no scripts or forms, and nothing
   * loaded but inline styles, the bucket's pictures and the site's fonts. Only our own pages may frame it.
   */
  private val contentPolicy: String = Seq(
    s"sandbox $FrameSandbox",
    "default-src 'none'",
    "style-src 'unsafe-inline'",
    s"img-src ${newsletters.bucketOrigin}",
    s"font-src $fontOrigin",
    "base-uri 'none'",
    "form-action 'none'",
    "frame-ancestors 'self'"
  ).mkString("; ")

  /** The list for the sidebar, or None when it can't be loaded; the page still renders without it. */
  private def listedIssues: Future[Option[Seq[NewsletterIssue]]] =
    newsletters.issues.map(Some(_)).recover { case NonFatal(e) =>
      logger.warn(s"The newsletter list could not be loaded: ${e.getMessage}")
      None
    }

  /** The archive page: the issues in the sidebar, and `pane` beside them. */
  private def archivePage(issues: Seq[NewsletterIssue], pane: NewsletterPane)(using
      request: UserAwareRequest[DefaultEnv, AnyContent]
  ): Future[Html] =
    configService
      .getCommonPageData(request2Messages.lang)
      .map(views.html.newsletter.index(_, request.identity, issues, pane, FrameSandbox))

  /** The archive, opened at the newest issue. A bucket that can't be reached is still a page, which says so. */
  def index: Action[AnyContent] = silhouette.UserAwareAction.async { implicit request =>
    for {
      listed <- listedIssues
      newest = listed.flatMap(_.headOption)
      pane <- newest match {
        case Some(issue) =>
          newsletters
            .issueHtml(issue.id)
            .map(html => if (html.isDefined) NewsletterPane.Issue(issue.id) else NewsletterPane.Unavailable)
            .recover { case NonFatal(_) => NewsletterPane.Unavailable }
        case None => Future.successful(if (listed.isDefined) NewsletterPane.Empty else NewsletterPane.Unavailable)
      }
      page <- archivePage(listed.getOrElse(Seq.empty), pane)
    } yield {
      cc.loggingService.insert(request.identity.map(_.userId), request.ipAddress, "Visit_Newsletter")
      if (pane == NewsletterPane.Unavailable) Ok(page).withHeaders("X-Robots-Tag" -> "noindex") else Ok(page)
    }
  }

  /**
   * The archive, opened at one issue, listed or not (a test send's isn't).
   *
   * @param id The issue's id from the URL, like `2026-11`; anything else, or an id with no issue behind it, is a 404.
   */
  def issue(id: String): Action[AnyContent] = silhouette.UserAwareAction.async { implicit request =>
    // Checked here as well as in the service, so text from the URL that isn't an issue id goes no further than this.
    if (!NewsletterArchiveService.isIssueId(id)) Future.successful(notFoundPage(request.path))
    else {
      val listLookup = listedIssues
      // Whether the bucket holds the issue, or None when the bucket couldn't be asked.
      val heldLookup: Future[Option[Boolean]] =
        newsletters.issueHtml(id).map(html => Some(html.isDefined)).recover { case NonFatal(e) =>
          logger.warn(s"Newsletter issue $id could not be loaded: ${e.getMessage}")
          None
        }
      heldLookup.flatMap {
        case Some(false) => Future.successful(notFoundPage(request.path))
        case Some(true)  =>
          for {
            listed <- listLookup
            page   <- archivePage(listed.getOrElse(Seq.empty), NewsletterPane.Issue(id))
          } yield {
            cc.loggingService.insert(request.identity.map(_.userId), request.ipAddress, s"Visit_Newsletter_Issue=$id")
            Ok(page)
          }
        case None =>
          for {
            listed <- listLookup
            page   <- archivePage(listed.getOrElse(Seq.empty), NewsletterPane.Unavailable)
          } yield ServiceUnavailable(page)
      }
    }
  }

  /**
   * An issue's own HTML for the frame on the archive page, locked down by `contentPolicy`.
   *
   * @param id The issue's id from the URL, like `2026-11`.
   */
  def issueContent(id: String): Action[AnyContent] = Action.async { implicit request =>
    val lookup = if (NewsletterArchiveService.isIssueId(id)) newsletters.issueHtml(id) else Future.successful(None)
    lookup
      .map {
        case Some(html) => contentResult(Ok(html).as(HTML))
        case None       => NotFound
      }
      .recover { case NonFatal(_) => ServiceUnavailable }
  }

  /** Adds the headers that lock an issue's HTML down, and let our own pages, and only those, frame it. */
  private def contentResult(result: Result): Result =
    result.withHeaders(CONTENT_SECURITY_POLICY -> contentPolicy, X_FRAME_OPTIONS -> "SAMEORIGIN")
}

object NewsletterController {

  /**
   * What an issue's frame is allowed, shared by the frame's `sandbox` attribute and the HTML's own policy so the two
   * can't drift. Never scripts or forms. `allow-same-origin` lets the page around the frame measure it, and the rest
   * lets a clicked link leave the frame.
   */
  val FrameSandbox: String =
    "allow-same-origin allow-popups allow-popups-to-escape-sandbox allow-top-navigation-by-user-activation"
}
