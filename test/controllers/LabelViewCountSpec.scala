package controllers

import models.label.{LabelMetadata, LabelViewCount}
import models.user.Role
import models.utils.IpAddress
import org.scalatestplus.play.guice.GuiceOneAppPerSuite
import play.api.Application
import play.api.i18n.{Lang, MessagesApi}
import play.api.inject.bind
import play.api.inject.guice.GuiceApplicationBuilder
import play.api.test.FakeRequest
import play.api.test.Helpers.*
import service.{LabelService, LabelViewService}
import util.{AnonSession, RoleSession, SidewalkSpec}

import java.util.concurrent.atomic.AtomicInteger
import javax.inject.Singleton
import scala.concurrent.duration.*
import scala.concurrent.{Await, Future}

/** Counts set by the test, and a tally of the page loads recorded. */
@Singleton
class StubbedLabelViewService extends LabelViewService {
  @volatile var counts: Option[LabelViewCount] = None
  val pageLoads                                = new AtomicInteger(0)

  def getCounts(labelId: Int): Future[Option[LabelViewCount]]                = Future.successful(counts)
  def recordIfCardOpen(activity: String, ipAddress: IpAddress): Future[Unit] = Future.unit
  def recordPageLoad(labelId: Int): Future[Unit]                             =
    Future.successful { val _ = pageLoads.incrementAndGet() }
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
      .overrides(bind[LabelViewService].to[StubbedLabelViewService])
      .build()

  private lazy val stub: StubbedLabelViewService =
    app.injector.instanceOf[LabelViewService].asInstanceOf[StubbedLabelViewService]

  private def setCounts(views: Int, pageLoads: Int = 0): Unit =
    stub.counts = Some(LabelViewCount(labelId, views, pageLoads))

  private lazy val labelId: Int =
    Await
      .result(app.injector.instanceOf[LabelService].getRecentLabelMetadata(1), 60.seconds)
      .headOption
      .map((l: LabelMetadata) => l.labelId)
      .getOrElse(cancel("No labels in the connected test DB."))

  private lazy val adminCookies = sessionAs(Role.Administrator)

  private def publicPage(query: String = ""): String = {
    val resp = route(app, FakeRequest(GET, s"/label/$labelId$query")).get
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
      setCounts(4)
      publicPage() must not include "spotlight__views"
    }

    "show it from 5, dated from the first month views were logged or the label's own" in {
      setCounts(5)
      publicPage() must include regex """<p class="spotlight__views">Viewed 5 times since \w{3} \d{4}\.</p>"""
    }

    "never show page loads" in {
      setCounts(1234, 98765)
      val body = publicPage()
      body must include("Viewed 1,234 times since")
      body must not include "98,765"
      body must not include "label-detail__admin-views"
    }

    "render without the count when it can't be read" in {
      stub.counts = None
      publicPage() must not include "spotlight__views"
    }
  }

  "GET /label/:labelId?views=strip" should {
    "show the count in the card's metadata strip instead of under the card" in {
      setCounts(1234)
      val body = publicPage("?views=strip")
      body must include regex """(?s)label-detail__meta-cell--views">\s*<span>Views:</span>\s*<span [^>]*>1,234</span>"""
      body must not include "spotlight__views"
    }

    "leave it out below 5" in {
      setCounts(4)
      publicPage("?views=strip") must not include "label-detail__meta-cell--views"
    }
  }

  "a page load" should {
    "be counted for the public page only" in {
      setCounts(0)
      val before = stub.pageLoads.get
      publicPage()
      stub.pageLoads.get mustBe before + 1
      adminPage()
      stub.pageLoads.get mustBe before + 1
    }
  }

  "GET /admin/label/:labelId" should {
    "show both counts however small, and not the public line" in {
      setCounts(1, 1073)
      val body = adminPage()
      body must include("""<dd class="label-detail__admin-views">1 view · 1,073 page loads</dd>""")
      body must not include "spotlight__views"
    }

    "say so when a count can't be read" in {
      stub.counts = None
      adminPage() must include("""<dd class="label-detail__admin-views">Unavailable</dd>""")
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
