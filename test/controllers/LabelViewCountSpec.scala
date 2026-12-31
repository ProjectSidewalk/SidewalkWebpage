package controllers

import models.label.{LabelMetadata, LabelViewCount}
import models.user.Role
import models.utils.IpAddress
import org.scalatestplus.play.guice.GuiceOneAppPerSuite
import play.api.Application
import play.api.inject.bind
import play.api.inject.guice.GuiceApplicationBuilder
import play.api.libs.json.{JsNull, JsObject, JsValue, Json}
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

  def getCounts(labelIds: Set[Int]): Future[Map[Int, LabelViewCount]] =
    Future.successful(counts.filter(c => labelIds(c.labelId)).map(c => c.labelId -> c).toMap)
  def recordIfCardOpen(activity: String, ipAddress: IpAddress): Future[Unit] = Future.unit
  def recordPageLoad(labelId: Int): Future[Unit]                             =
    Future.successful { val _ = pageLoads.incrementAndGet() }
}

/**
 * Tests for the view count the label card is sent (#6260): the public count and its floor, the admin's two counts, that
 * a count that can't be read never costs the label, and which page loads are counted.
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

  private def labelJson(admin: Boolean = false): JsValue = {
    val request = FakeRequest(GET, s"${if (admin) "/adminapi" else ""}/label/id/$labelId")
    val resp    = route(app, if (admin) request.withCookies(adminCookies*) else request).get
    status(resp) mustBe OK
    contentAsJson(resp)
  }

  /** The labels Gallery serves for a request, each with the view count it was sent. */
  private def galleryViews(filters: JsObject): Map[Int, Option[Int]] = {
    val body = Json.obj("n" -> 20, "loaded_labels" -> Json.arr()) ++ filters
    val resp = route(app, FakeRequest(POST, "/label/labels").withJsonBody(body)).get
    status(resp) mustBe OK
    (contentAsJson(resp) \ "labelsOfType")
      .as[Seq[JsValue]]
      .map(card => (card \ "label" \ "label_id").as[Int] -> (card \ "label" \ "view_count").asOpt[Int])
      .toMap
  }

  "GET /label/id/:labelId" should {
    "send the view count from 5 up" in {
      setCounts(4)
      (labelJson() \ "view_count").asOpt[Int] mustBe None
      setCounts(5)
      (labelJson() \ "view_count").asOpt[Int] mustBe Some(5)
    }

    "never send page loads" in {
      setCounts(1234, 98765)
      val body = labelJson().toString
      body must include("\"view_count\":1234")
      body must not include "admin_views"
      body must not include "page_load"
    }

    "send the label without a count when it can't be read" in {
      stub.counts = None
      (labelJson() \ "view_count").asOpt[Int] mustBe None
    }
  }

  "GET /adminapi/label/id/:labelId" should {
    "send both counts however small, holding the public one to its floor" in {
      setCounts(1, 1073)
      val json = labelJson(admin = true)
      (json \ "admin_views").get mustBe Json.obj("views" -> 1, "page_loads" -> 1073)
      (json \ "view_count").asOpt[Int] mustBe None
    }

    "send no counts when they can't be read" in {
      stub.counts = None
      (labelJson(admin = true) \ "admin_views").get mustBe JsNull
    }
  }

  "POST /label/labels" should {
    "send each Gallery card its own label's view count" in {
      val validationOptions = Json.arr("correct", "incorrect", "unsure", "unvalidated")
      val ids               = galleryViews(Json.obj("validation_options" -> validationOptions)).keys.take(2).toSeq
      if (ids.size < 2) cancel("Gallery serves fewer than two labels from the connected test DB.")
      stub.counts = Some(LabelViewCount(ids.head, viewCount = 12, pageLoadCount = 0))
      galleryViews(Json.obj("label_ids" -> ids)) mustBe Map(ids.head -> Some(12), ids(1) -> None)
    }
  }

  "a page load" should {
    "be counted for the public share page only" in {
      val before = stub.pageLoads.get
      status(route(app, FakeRequest(GET, s"/label/$labelId")).get) mustBe OK
      stub.pageLoads.get mustBe before + 1
      status(route(app, FakeRequest(GET, s"/admin/label/$labelId").withCookies(adminCookies*)).get) mustBe OK
      stub.pageLoads.get mustBe before + 1
    }
  }
}
