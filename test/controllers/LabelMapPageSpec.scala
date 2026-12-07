package controllers

import models.label.LabelSource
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
