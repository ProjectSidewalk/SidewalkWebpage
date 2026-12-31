package controllers

import models.label.LabelMetadata
import models.user.Role
import models.utils.WebpageActivityTable
import org.scalatestplus.play.guice.GuiceOneAppPerSuite
import play.api.Application
import play.api.db.slick.DatabaseConfigProvider
import play.api.i18n.{Lang, MessagesApi}
import play.api.inject.bind
import play.api.inject.guice.GuiceApplicationBuilder
import play.api.test.FakeRequest
import play.api.test.Helpers.*
import service.{LabelService, LoggingService, LoggingServiceImpl}
import util.{AnonSession, RoleSession, SidewalkSpec}

import javax.inject.{Inject, Singleton}
import scala.concurrent.duration.*
import scala.concurrent.{Await, Future}

/** The real logging service, with the two counts set by the test. */
@Singleton
class StubbedCountsLoggingService @Inject() (configProvider: DatabaseConfigProvider, table: WebpageActivityTable)
    extends LoggingServiceImpl(configProvider, table) {
  @volatile var views: Future[Int]     = Future.successful(0)
  @volatile var pageLoads: Future[Int] = Future.successful(0)

  override def getLabelViews(labelId: Int): Future[Int]     = views
  override def getSharePageLoads(labelId: Int): Future[Int] = pageLoads
}

/**
 * Tests for the view count on a label's share page (#6260): the public line and its floor, the admin's row, and that a
 * count that can't be read never costs the page.
 *
 * Requires a Postgres+PostGIS database (DATABASE_URL / DATABASE_USER / DATABASE_PASSWORD, as in dev/CI).
 */
class LabelViewCountSpec extends SidewalkSpec with RoleSession with GuiceOneAppPerSuite with AnonSession {

  override def fakeApplication(): Application =
    GuiceApplicationBuilder()
      .disable[modules.ActorModule]
      .configure("rate-limit.anon-signup.enabled" -> false)
      .overrides(bind[LoggingService].to[StubbedCountsLoggingService])
      .build()

  private lazy val logging: StubbedCountsLoggingService =
    app.injector.instanceOf[LoggingService].asInstanceOf[StubbedCountsLoggingService]

  private lazy val labelId: Int =
    Await
      .result(app.injector.instanceOf[LabelService].getRecentLabelMetadata(1), 60.seconds)
      .headOption
      .map((l: LabelMetadata) => l.labelId)
      .getOrElse(cancel("No labels in the connected test DB."))

  private lazy val adminCookies = sessionAs(Role.Administrator)

  private def publicPage(): String = {
    val resp = route(app, FakeRequest(GET, s"/label/$labelId")).get
    status(resp) mustBe OK
    contentAsString(resp)
  }

  private def adminPage(): String = {
    val resp = route(app, FakeRequest(GET, s"/admin/label/$labelId").withCookies(adminCookies*)).get
    status(resp) mustBe OK
    contentAsString(resp)
  }

  "GET /label/:labelId" should {
    "leave the view count out below 5" in {
      logging.views = Future.successful(4)
      publicPage() must not include "spotlight__views"
    }

    "show it from 5, dated from the first month views were logged or the label's own" in {
      logging.views = Future.successful(5)
      publicPage() must include regex """<p class="spotlight__views">Viewed 5 times since \w{3} \d{4}\.</p>"""
    }

    "never show page loads" in {
      logging.views = Future.successful(1234)
      logging.pageLoads = Future.successful(98765)
      val body = publicPage()
      body must include("Viewed 1,234 times since")
      body must not include "98,765"
      body must not include "label-detail__admin-views"
    }

    "render without the count when it can't be read" in {
      logging.views = Future.failed(new RuntimeException("count failed"))
      publicPage() must not include "spotlight__views"
    }
  }

  "GET /admin/label/:labelId" should {
    "show both counts however small, and not the public line" in {
      logging.views = Future.successful(1)
      logging.pageLoads = Future.successful(1073)
      val body = adminPage()
      body must include("""<dd class="label-detail__admin-views">1 view · 1,073 page loads</dd>""")
      body must not include "spotlight__views"
    }

    "say so when a count can't be read" in {
      logging.views = Future.successful(7)
      logging.pageLoads = Future.failed(new RuntimeException("count failed"))
      adminPage() must include("7 views · page load count unavailable")
    }
  }

  "the public line" should {
    "be translated in every language" in {
      val messagesApi = app.injector.instanceOf[MessagesApi]
      for (code <- Seq("en", "en-US", "en-NZ", "es", "nl", "de", "pt-BR", "zh-TW", "fr")) {
        val line = messagesApi("sharedlabel.views", 7, "DATE")(using Lang(code))
        withClue(s"$code: ") {
          line must include("7")
          line must include("DATE")
        }
      }
    }
  }
}
