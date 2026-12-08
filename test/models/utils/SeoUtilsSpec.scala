package models.utils

import com.typesafe.config.ConfigFactory
import org.scalatest.funsuite.AnyFunSuite
import org.scalatest.matchers.should.Matchers
import play.api.Configuration

import java.time.LocalDate
import scala.jdk.CollectionConverters.*

/**
 * Pure (no DB, no app boot) tests for the SEO URL helpers behind seoHead, robots.txt, and the sitemap (#4237).
 */
class SeoUtilsSpec extends AnyFunSuite with Matchers {

  private val prodUrl = "https://sidewalk-sea.cs.washington.edu"

  test("isIndexable requires prod, a publicly launched city, and no sign-in wall") {
    SeoUtils.isIndexable("prod", "public", "gsv") shouldBe true
    SeoUtils.isIndexable("prod", "public", "mapillary") shouldBe true
    // A private prod city: a research partnership or pilot that is not ours to publish (#5120).
    SeoUtils.isIndexable("prod", "private", "gsv") shouldBe false
    // Non-prod stages, which would otherwise outrank prod for the same content (#2806).
    SeoUtils.isIndexable("test", "public", "gsv") shouldBe false
    SeoUtils.isIndexable("local", "public", "gsv") shouldBe false
    SeoUtils.isIndexable("staging", "public", "gsv") shouldBe false
    // Infra3D's imagery licence puts every page behind a sign-in, so a crawler can reach nothing (#4643).
    SeoUtils.isIndexable("prod", "public", "infra3d") shouldBe false
  }

  test("isIndexable(config) fails closed on a missing key instead of throwing") {
    // The overload SeoRobotsFilter calls from its constructor, where a throw is a failed boot. Every combination
    // below must answer false, and none may throw.
    val base  = Map[String, Any]("city-id" -> "a", "environment-type" -> "prod")
    val cases = Map(
      "no status, no pano type" -> base,
      "no status"               -> (base + ("city-params.pano-viewer-type.a" -> "gsv")),
      "no pano type"            -> (base + ("city-params.status.a"           -> "public"))
    )
    cases.foreach { case (label, entries) =>
      withClue(s"$label: ") { SeoUtils.isIndexable(Configuration.from(entries)) shouldBe false }
    }
    // The fully-specified public case still answers true, so the above isn't passing for the wrong reason.
    SeoUtils.isIndexable(
      Configuration.from(base ++ Map("city-params.status.a" -> "public", "city-params.pano-viewer-type.a" -> "gsv"))
    ) shouldBe true
  }

  test("every city has a launch date in full ISO form, since /api needs one and publishes it as written") {
    val config = ConfigFactory.load()
    config.getStringList("city-params.city-ids").asScala.foreach { cityId =>
      withClue(s"$cityId: ") {
        noException should be thrownBy LocalDate.parse(config.getString(s"city-params.launch-date.$cityId"))
      }
    }
  }

  test("canonicalPathFor collapses every duplicate route alias to its canonical path") {
    SeoUtils.canonicalPathFor("/home") shouldBe "/"
    SeoUtils.canonicalPathFor("/developer") shouldBe "/api"
    SeoUtils.canonicalPathFor("/v3/api-docs") shouldBe "/api"
    SeoUtils.canonicalPathFor("/citiesDashboard") shouldBe "/cities"
    SeoUtils.canonicalPathFor("/labelmap") shouldBe "/labelMap"
    SeoUtils.canonicalPathFor("/labelingguide") shouldBe "/labelingGuide"
    SeoUtils.canonicalPathFor("/audit") shouldBe "/explore"
    SeoUtils.canonicalPathFor("/adminValidate") shouldBe "/expertValidate"
  }

  test("canonicalPathFor passes non-alias paths through unchanged") {
    SeoUtils.canonicalPathFor("/explore") shouldBe "/explore"
    SeoUtils.canonicalPathFor("/v3/api-docs/rawLabels") shouldBe "/v3/api-docs/rawLabels"
    SeoUtils.canonicalPathFor("/") shouldBe "/"
  }

  test("canonicalUrl joins the prod base and canonical path without doubled or trailing slashes") {
    SeoUtils.canonicalUrl(prodUrl, "/explore") shouldBe s"$prodUrl/explore"
    SeoUtils.canonicalUrl(s"$prodUrl/", "/explore") shouldBe s"$prodUrl/explore"
    SeoUtils.canonicalUrl(prodUrl, "/home") shouldBe s"$prodUrl/"
    // The root keeps its trailing slash — the one canonical spelling of the landing page, shared with the sitemap.
    SeoUtils.canonicalUrl(prodUrl, "/") shouldBe s"$prodUrl/"
  }

  test("robotsDisallowedAliases covers the alias set except /v3/api-docs (a prefix of canonical doc pages)") {
    SeoUtils.robotsDisallowedAliases should not contain "/v3/api-docs"
    SeoUtils.robotsDisallowedAliases should contain allOf ("/home", "/developer", "/citiesDashboard", "/labelmap",
      "/labelingguide", "/audit", "/adminValidate")
    // Every disallowed alias must actually be an alias (canonicalize to something other than itself).
    SeoUtils.robotsDisallowedAliases.foreach { alias => SeoUtils.canonicalPathFor(alias) should not be alias }
  }

  test("apiDocsTitle appends the shared API-docs brand suffix") {
    SeoUtils.apiDocsTitle("Raw Labels API") shouldBe "Raw Labels API — Project Sidewalk API Docs"
  }
}
