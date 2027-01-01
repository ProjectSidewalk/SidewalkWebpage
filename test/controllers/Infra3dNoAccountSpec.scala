package controllers

import org.scalatestplus.play.guice.GuiceOneAppPerSuite
import play.api.inject.guice.GuiceApplicationBuilder
import play.api.test.FakeRequest
import play.api.test.Helpers.*
import play.api.{Application, Configuration, Environment}
import util.SidewalkSpec

/**
 * In an Infra3D city every page takes imagery permission, which an anonymous account never has. So a visitor with no
 * account is sent to sign in, and not to the Continue page, which would make them an account for nothing (#6145).
 *
 * Requires a Postgres+PostGIS database (via DATABASE_URL / DATABASE_USER / DATABASE_PASSWORD env, as in dev/CI).
 */
class Infra3dNoAccountSpec extends SidewalkSpec with GuiceOneAppPerSuite {

  override def fakeApplication(): Application = {
    val cityId = Configuration.load(Environment.simple()).get[String]("city-id")
    GuiceApplicationBuilder()
      .disable[modules.ActorModule] // No eager background actors during tests.
      .configure(s"city-params.pano-viewer-type.$cityId" -> "infra3d")
      .build()
  }

  private lazy val authCookieName: String = app.configuration.get[String]("silhouette.authenticator.cookieName")

  "A cookie-less visitor to an Infra3D city" should {
    "be sent to sign in by a page that needs an account, with no account made on the way" in {
      Seq("/explore", "/validate").foreach { path =>
        val resp = route(app, FakeRequest(GET, path)).get
        withClue(s"GET $path (cookie-less): ") {
          status(resp) mustBe SEE_OTHER
          redirectLocation(resp).value mustBe s"/signIn?url=${path.replace("/", "%2F")}"
          cookies(resp).get(authCookieName) mustBe None
        }
      }
    }

    "get a 401 for a fetch, as in any city" in {
      val resp = route(app, FakeRequest(GET, "/explore/session").withHeaders("Sec-Fetch-Mode" -> "cors")).get
      status(resp) mustBe UNAUTHORIZED
    }
  }
}
