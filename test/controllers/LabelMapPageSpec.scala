package controllers

import models.label.{LabelMapView, LabelSource}
import models.user.Role
import models.utils.MyPostgresProfile.api.given
import org.scalatest.concurrent.Eventually
import org.scalatest.time.{Millis, Seconds, Span}
import org.scalatestplus.play.guice.GuiceOneAppPerSuite
import play.api.Application
import play.api.inject.guice.GuiceApplicationBuilder
import play.api.libs.json.{JsValue, Json}
import play.api.mvc.Cookie
import play.api.test.FakeRequest
import play.api.test.Helpers.*
import util.{AnonSession, RoleSession, RolledBackDb, SidewalkSpec}

import java.time.OffsetDateTime

/**
 * Locks the Label Map's admin-only block and its `?source=` contract (#6105).
 *
 * Only an admin gets the "Placed by" select and the low-quality toggle, but anyone's link may carry `?source=`, and
 * the browser filters on what the sidebar's `data-label-source` says. A wrong value there narrows the map with no
 * error anywhere, so the attribute is read back here as the browser reads it.
 *
 * Requires a Postgres+PostGIS database (via DATABASE_URL / DATABASE_USER / DATABASE_PASSWORD env, as in dev/CI).
 */
class LabelMapPageSpec
    extends SidewalkSpec
    with RoleSession
    with GuiceOneAppPerSuite
    with AnonSession
    with RolledBackDb
    with Eventually {

  override def fakeApplication(): Application =
    GuiceApplicationBuilder()
      .disable[modules.ActorModule] // No eager background actors during tests.
      // RoleSession mints its accounts through the real anonymous signup, which the limiter would refuse mid-suite.
      .configure("rate-limit.anon-signup.enabled" -> false)
      .build()

  private lazy val adminCookies: Seq[Cookie] = sessionAs(Role.Administrator)

  /** Fetches the given path, as whoever the cookies say (signed out by default), and returns its HTML. */
  private def page(path: String, cookies: Seq[Cookie] = Seq.empty): String = {
    val resp = route(app, FakeRequest(GET, path).withCookies(cookies*)).get
    status(resp) mustBe OK
    contentAsString(resp)
  }

  /** The sidebar's `data-label-source`, unescaped and parsed as the browser does. */
  private def labelSource(html: String): JsValue = {
    val raw = """data-label-source="([^"]*)"""".r.findFirstMatchIn(html).map(_.group(1))
    assert(raw.isDefined, "the sidebar carries no data-label-source")
    Json.parse(raw.get.replace("&quot;", "\"").replace("&amp;", "&"))
  }

  /** The view the sidebar says the page opened on (#6150). */
  private def mapView(html: String): String =
    """data-map-view="([^"]*)"""".r.findFirstMatchIn(html).map(_.group(1)).getOrElse(fail("no data-map-view"))

  /** The sidebar's `data-map-views`, unescaped and parsed as the browser does. */
  private def mapViews(html: String): JsValue = {
    val raw = """data-map-views="([^"]*)"""".r.findFirstMatchIn(html).map(_.group(1))
    assert(raw.isDefined, "the sidebar carries no data-map-views")
    Json.parse(raw.get.replace("&quot;", "\"").replace("&amp;", "&"))
  }

  /** The ids of the street rows rendered checked, in page order. */
  private def checkedStreets(html: String): Seq[String] =
    """<input type="checkbox" id="([a-z-]+)"[^>]*data-filter-type="streets" checked""".r
      .findAllMatchIn(html)
      .map(_.group(1))
      .toSeq

  /** The admin block from its opening tag to its closing one, so a control elsewhere can't satisfy a test. */
  private def adminBlock(html: String): String = {
    val start = html.indexOf("""class="ps-admin-only""")
    assert(start >= 0, "the page has no .ps-admin-only block")
    html.substring(start, html.indexOf("</section>", start))
  }

  "GET /labelMap" should {
    "give an admin the source select with every LabelSource and the low-quality toggle, but not the admin tab's filter" in {
      val block = adminBlock(page("/labelMap", adminCookies))
      block must include("""id="labelmap-source"""")
      LabelSource.values.foreach(s => block must include(s"""value="${s.name}""""))
      block must include("""data-filter-type="admin-quality"""")
      // The public feed doesn't say whether an admin validated a label, so that filter is the admin tab's only.
      block must not include "not-admin-validated"
    }

    // Guard: no one but an admin ever had an admin section here.
    "render no admin block for a signed-out or registered visitor" in {
      page("/labelMap") must not include "ps-admin-only"
      page("/labelMap", sessionAs(Role.Registered)) must not include "ps-admin-only"
    }

    "carry ?source= and each value's aiPlaced to the browser for anyone, falling back to the default" in {
      val ai = labelSource(page("/labelMap?source=AI"))
      (ai \ "value").as[String] mustBe "ai"
      (ai \ "default").as[String] mustBe LabelSource.Default.name
      LabelSource.values.foreach(s => (ai \ "aiPlaced" \ s.name).asOpt[Boolean] mustBe s.aiPlaced)

      (labelSource(page("/labelMap?source=garbage")) \ "value").as[String] mustBe LabelSource.Default.name
    }

    // Non-admins have no control, so the visit is the only record of a shared source link being used.
    "log a non-default source on the visit, for anyone" in {
      val cookies = sessionAs(Role.Registered)
      val userId  = userIdOf(cookies)
      val before  = OffsetDateTime.now().minusSeconds(1)
      page("/labelMap?source=ai", cookies)
      val visit = eventually(timeout(Span(10, Seconds)), interval(Span(200, Millis))) {
        val rows = run(
          sql"""SELECT activity FROM webpage_activity
                WHERE user_id = $userId AND activity LIKE 'Visit_LabelMap%' AND timestamp >= $before
                ORDER BY webpage_activity_id DESC LIMIT 1""".as[String]
        )
        rows must not be empty
        rows.head
      }
      visit mustBe "Visit_LabelMap_Source=ai"
    }

    "open on the labels, with the Progress view's sections there but not showing (#6150)" in {
      val html = page("/labelMap")
      mapView(html) mustBe "labels"
      // `data-default` is how the browser learns which view a URL leaves out.
      html must include("""id="labelmap-view-labels" value="labels" data-default="true" checked>""")
      html must include regex """id="labelmap-view-progress" value="progress" data-default="false"\s*>"""
      html must include("""data-map-view-only="progress"""")
      // The Progress list's search field is rendered labelled and hidden; the browser shows it in a big city.
      html must include regex """<div class="ps-region-progress__find" hidden>\s*<label class="sr-only" for="""
      html must include("""<label class="sr-only" for="labelmap-progress-find" data-i18n=""")
      html must include("""class="ps-input ps-region-progress__find-input" id="labelmap-progress-find"""")
      // Labels view's untouched default: the unexplored streets, which the browser holds back until zoomed in.
      checkedStreets(html) mustBe Seq("unaudited-street")
    }

    "open on Progress for ?view=progress, with that view's streets (#6150)" in {
      val html = page("/labelMap?view=Progress")
      mapView(html) mustBe "progress"
      html must include("""id="labelmap-view-progress" value="progress" data-default="false" checked>""")
      checkedStreets(html) mustBe Seq("outdated-street", "unaudited-street")
    }

    // Progress is counted one way. A parameter the page does not know must not keep a shared link from opening.
    "ignore a measure an older link carries (#6150)" in {
      val html = page("/labelMap?view=progress&measure=uptodate")
      mapView(html) mustBe "progress"
      html must not include "labelmap-measure"
    }

    "tell the browser every view's street defaults, so it declares none itself (#6150)" in {
      val views = mapViews(page("/labelMap"))
      LabelMapView.values.foreach { view =>
        (views \ view.name \ "defaultStreets").as[Seq[String]] mustBe view.defaultStreets.map(_ + "-street")
        (views \ view.name \ "streetsFromZoom").as[Double] mustBe view.streetsFromZoom
      }
    }

    // The label card points into the label layer, and a route has no neighborhoods to show progress for.
    "open on the labels for a link to one label or to routes, whatever view it asks for (#6150)" in {
      mapView(page("/labelMap?view=progress&labelId=1")) mustBe "labels"
      // A routes link has no views at all, so the page is the label map it always was.
      val routes = page("/labelMap?view=progress&routes=1")
      routes must not include "data-map-view="
      routes must not include """name="labelmap-view""""
      checkedStreets(routes) mustBe empty
    }

    "log the view a visit opened on when it is not the default (#6150)" in {
      val cookies = sessionAs(Role.Registered)
      val userId  = userIdOf(cookies)
      val before  = OffsetDateTime.now().minusSeconds(1)
      page("/labelMap?view=progress", cookies)
      val visit = eventually(timeout(Span(10, Seconds)), interval(Span(200, Millis))) {
        val rows = run(
          sql"""SELECT activity FROM webpage_activity
                WHERE user_id = $userId AND activity LIKE 'Visit_LabelMap%' AND timestamp >= $before
                ORDER BY webpage_activity_id DESC LIMIT 1""".as[String]
        )
        rows must not be empty
        rows.head
      }
      visit mustBe "Visit_LabelMap_View=progress"
    }

    "start the admin's select on the source the link carries" in {
      val block = adminBlock(page("/labelmap?source=human", adminCookies))
      """<option value="human"[^>]*selected""".r.findFirstIn(block) mustBe defined
    }
  }

  "GET /admin's map tab" should {
    "keep the not-admin-validated filter beside the source select" in {
      val block = adminBlock(page("/admin/label-map", adminCookies))
      block must include("""id="labelmap-source"""")
      block must include("""id="not-admin-validated"""")
    }
  }
}
