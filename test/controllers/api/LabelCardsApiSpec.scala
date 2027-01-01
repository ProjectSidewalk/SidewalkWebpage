package controllers.api

import models.label.{LabelCard, LabelCardCatalog, LabelCardKind, LabelType}
import org.apache.pekko.stream.Materializer
import org.scalatestplus.play.guice.GuiceOneAppPerSuite
import play.api.Application
import play.api.inject.guice.GuiceApplicationBuilder
import play.api.libs.json.{JsNull, JsObject, JsValue, Json}
import play.api.test.FakeRequest
import play.api.test.Helpers.*
import service.LabelService
import util.SidewalkSpec

import scala.concurrent.Await
import scala.concurrent.duration.*

/**
 * In-JVM functional tests for `GET /v3/api/labelCards` (#6125): which cards the current city gets, and the snake_case
 * contract of each item, including the keys that are present with a `null` value rather than left out.
 */
class LabelCardsApiSpec extends SidewalkSpec with GuiceOneAppPerSuite {

  override def fakeApplication(): Application =
    GuiceApplicationBuilder().disable[modules.ActorModule].build()

  given mat: Materializer = app.materializer

  private lazy val json: JsValue        = contentAsJson(route(app, FakeRequest(GET, "/v3/api/labelCards")).get)
  private lazy val items: Seq[JsObject] = (json \ "label_cards").as[Seq[JsObject]]

  private def ofKind(kind: String): Seq[JsObject] = items.filter(i => (i \ "kind").as[String] == kind)

  // The tags this city offers, as the API's own tag list publishes them.
  private lazy val cityTags: Set[(String, String)] = Await
    .result(app.injector.instanceOf[LabelService].getTagsForCurrentCity, 60.seconds)
    .map(t => t.labelType.name -> t.tag)
    .toSet

  "GET /v3/api/labelCards" should {
    "answer 200 with a label_cards array" in {
      val result = route(app, FakeRequest(GET, "/v3/api/labelCards")).get
      status(result) mustBe OK
      (json \ "status").as[String] mustBe "OK"
      items must not be empty
    }

    "return one label-type card per label type, in canonical order" in {
      ofKind("label_type").map(i => (i \ "label_type").as[String]) mustBe LabelType.ordered.map(_.name)
    }

    "return the card of exactly each tag the city offers that has one" in {
      val served: Set[(String, String)] =
        ofKind("tag").map(i => (i \ "label_type").as[String] -> (i \ "tag").as[String]).toSet
      val withCard: Set[(String, String)] = LabelCardCatalog.cards
        .filter(_.kind == LabelCardKind.ForTag)
        .map(c => c.labelType.name -> c.tag.get)
        .toSet

      served mustBe (cityTags intersect withCard)
      // A card for a tag the city doesn't have (one awaiting its tag, or one the city excludes) stays out.
      (served diff cityTags) mustBe empty
      served must not contain ("NoSidewalk" -> "paved shoulder")
    }

    "return every reason card" in {
      ofKind("validation_reason").size mustBe LabelCardCatalog.cards.count(_.kind == LabelCardKind.ForReason)
      ofKind("validation_reason").foreach { i =>
        (i \ "tag").get mustBe JsNull
        (i \ "validation_reason").as[String] must not be empty
      }
    }

    "publish every field of a tag card in snake_case" in {
      val narrow = ofKind("tag")
        .find(i => (i \ "label_type").as[String] == "CurbRamp" && (i \ "tag").as[String] == "narrow")
        .get

      narrow.keys mustBe Set("kind", "label_type", "tag", "validation_reason", "language", "title", "headline", "rule",
        "standard_links", "drawing_url", "drawing_alt", "photos", "credits_url")
      (narrow \ "validation_reason").get mustBe JsNull
      (narrow \ "language").as[String] mustBe "en"
      (narrow \ "title").as[String] mustBe "Narrow"
      (narrow \ "headline").as[String] mustBe "Too narrow to roll down"
      (narrow \ "drawing_url").as[String] mustBe "/assets/images/label-cards/CurbRamp/tag-narrow/drawing.svg"
      (narrow \ "credits_url").as[String] mustBe "/labelingGuide/photoCredits#CurbRamp-tag-narrow"

      val link = (narrow \ "standard_links" \ 0).as[JsObject]
      link.keys mustBe Set("label", "url")
      (link \ "label").as[String] mustBe "PROWAG R304.5.1.1"

      val photos = (narrow \ "photos").as[Seq[JsObject]]
      photos.map(p => (p \ "url").as[String]) mustBe
        (1 to 3).map(n => s"/assets/images/label-cards/CurbRamp/tag-narrow/$n.webp")
      photos.foreach { p =>
        p.keys mustBe Set("url", "alt", "credit", "short_credit", "author", "license", "license_url", "source_url")
      }
    }

    "publish every served card's fields from its own card in the catalog" in {
      // Built here field by field rather than through LabelCardForApi, so a field published from the wrong source
      // (a swapped rule, a credit sent as the source link, an author left out) shows up as a difference.
      def expected(c: LabelCard): JsObject = Json.obj(
        "kind"              -> c.kind.name,
        "label_type"        -> c.labelType.name,
        "tag"               -> c.tag,
        "validation_reason" -> c.validationReason.map(_.name),
        "language"          -> "en",
        "title"             -> c.content.title,
        "headline"          -> c.content.headline,
        "rule"              -> c.content.rule,
        "standard_links"    -> c.content.standards.map(l => Json.obj("label" -> l.label, "url" -> l.url)),
        "drawing_url"       -> c.drawingUrl,
        "drawing_alt"       -> c.content.drawingAlt,
        "photos"            -> c.content.photos.zip(c.photoUrls).map { (p, url) =>
          Json.obj(
            "url"          -> url,
            "alt"          -> p.alt,
            "credit"       -> p.credit,
            "short_credit" -> p.shortCredit,
            "author"       -> p.author,
            "license"      -> p.license,
            "license_url"  -> p.licenseUrl,
            "source_url"   -> p.sourceUrl
          )
        },
        "credits_url" -> Option.when(c.content.photos.nonEmpty)(s"/labelingGuide/photoCredits#${c.creditsAnchor}")
      )
      val expectedItems = LabelCardCatalog.forCity(cityTags.map((lt, t) => LabelType.withName(lt) -> t)).map(expected)
      items mustBe expectedItems

      // The comparison must cover photos credited to someone, with a license, not only our own crops.
      val creditedPhotos =
        items.flatMap(i => (i \ "photos").as[Seq[JsObject]]).filter(p => (p \ "license_url").get != JsNull)
      creditedPhotos must not be empty
      creditedPhotos.exists(p => (p \ "author").get != JsNull) mustBe true
    }

    "send null-valued keys rather than leaving them out" in {
      val curbRamp = ofKind("label_type").find(i => (i \ "label_type").as[String] == "CurbRamp").get
      curbRamp.keys must contain allOf ("tag", "validation_reason")
      (curbRamp \ "tag").get mustBe JsNull
      (curbRamp \ "validation_reason").get mustBe JsNull

      // A Street View crop of ours names no author or license; the keys are still there.
      val photo = (curbRamp \ "photos" \ 0).as[JsObject]
      (photo \ "author").get mustBe JsNull
      (photo \ "license").get mustBe JsNull
      (photo \ "license_url").get mustBe JsNull
    }

    "give a card with no photos an empty photos array" in {
      val other = ofKind("label_type").find(i => (i \ "label_type").as[String] == "Other").get
      (other \ "photos").as[Seq[JsObject]] mustBe empty
    }

    "still answer in English, and say so, for a reader of another language" in {
      val es =
        contentAsJson(route(app, FakeRequest(GET, "/v3/api/labelCards").withHeaders(ACCEPT_LANGUAGE -> "es")).get)
      val esItems = (es \ "label_cards").as[Seq[JsObject]]
      esItems.size mustBe items.size
      esItems.foreach(i => (i \ "language").as[String] mustBe "en")
    }
  }
}
