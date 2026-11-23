package controllers.helper

import com.typesafe.config.ConfigFactory
import play.api.Configuration
import util.SidewalkSpec

import java.net.URI

/** The address emailed links are built from (`ControllerUtils.publicBaseUrl`). Pure config: no app, no database. */
class PublicBaseUrlSpec extends SidewalkSpec {
  private val bundled = Configuration(ConfigFactory.load())

  private def configFor(envType: String, cityId: String, extra: (String, Any)*): Configuration =
    Configuration
      .from(Map[String, Any]("environment-type" -> envType, "city-id" -> cityId) ++ extra)
      .withFallback(bundled)

  "ControllerUtils.publicBaseUrl" should {
    "read the city's landing page for the stage it runs in" in {
      val prod = ControllerUtils.publicBaseUrl(configFor("prod", "seattle-wa"))
      val test = ControllerUtils.publicBaseUrl(configFor("test", "seattle-wa"))
      prod mustBe bundled.get[String]("city-params.landing-page-url.prod.seattle-wa").stripSuffix("/")
      test mustBe bundled.get[String]("city-params.landing-page-url.test.seattle-wa").stripSuffix("/")
      prod must not be test
    }

    "prefer public-base-url when it is set, without a trailing slash" in {
      val config = configFor("prod", "seattle-wa", "public-base-url" -> "http://localhost:9000/")
      ControllerUtils.publicBaseUrl(config) mustBe "http://localhost:9000"
    }

    "give every city an https address on prod and on test" in {
      val cityIds = bundled.get[Seq[String]]("city-params.city-ids")
      cityIds must not be empty
      for {
        envType <- Seq("prod", "test")
        cityId  <- cityIds
      } withClue(s"$envType / $cityId: ") {
        val url = URI(ControllerUtils.publicBaseUrl(configFor(envType, cityId)))
        url.getScheme mustBe "https"
        url.getHost must not be empty
      }
    }
  }
}
