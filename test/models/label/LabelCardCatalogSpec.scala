package models.label

import models.validation.ValidationReason
import play.api.libs.json.{JsArray, JsObject, JsValue, Json}
import util.SidewalkSpec

import java.nio.file.{Files, Path, Paths}
import scala.jdk.CollectionConverters.*
import scala.util.Using

/**
 * Pins the label-card data in `conf/label-cards/` to the images under `public/images/label-cards/` and to the reasons
 * Validate offers (#6125). No database: the files are the whole input, so a malformed or incomplete card fails here, in
 * CI, rather than on the first `/v3/api/labelCards` call.
 */
class LabelCardCatalogSpec extends SidewalkSpec {

  private lazy val cards: Seq[LabelCard] = LabelCardCatalog.cards
  private val imageRoot: Path            = Paths.get("public")

  "LabelCardCatalog" should {
    "load one file per label type, in canonical order" in {
      LabelCardCatalog.files.map(_.labelType) mustBe LabelType.ordered
    }

    "hold exactly one label-type card for each label type" in {
      val typeCards = cards.filter(_.kind == LabelCardKind.ForLabelType)
      typeCards.map(_.labelType) mustBe LabelType.ordered
      typeCards.foreach { c =>
        c.tag mustBe None
        c.validationReason mustBe None
      }
    }

    "never hold two cards for the same tag, or for the same reason, on one label type" in {
      val tagKeys    = cards.filter(_.kind == LabelCardKind.ForTag).map(c => (c.labelType, c.tag))
      val reasonKeys = cards.filter(_.kind == LabelCardKind.ForReason).map(c => (c.labelType, c.validationReason))
      tagKeys.distinct.size mustBe tagKeys.size
      reasonKeys.distinct.size mustBe reasonKeys.size
    }

    "give a reason card only for a reason its label type offers" in {
      cards.filter(_.kind == LabelCardKind.ForReason).foreach { c =>
        withClue(s"${c.labelType}/${c.validationReason}: ") {
          ValidationReason.offersReason(c.labelType, c.validationReason.get) mustBe true
        }
      }
    }

    "give every reason a label type offers either a card or a place in reasons_without_card" in {
      LabelCardCatalog.files.foreach { file =>
        val offered: Set[ValidationReason] =
          ValidationReason.reasonedVotes.flatMap(vote => ValidationReason.offered(file.labelType, vote))
        val withCard: Set[ValidationReason] = file.reasons.map(_.reason).toSet
        withClue(s"${file.labelType}: ") {
          (withCard ++ file.reasonsWithoutCard).toSet mustBe offered
          (withCard intersect file.reasonsWithoutCard.toSet) mustBe empty
        }
      }
    }

    "carry the 116 cards ported from the copy edit" in {
      cards.size mustBe 116
      cards.count(_.kind == LabelCardKind.ForTag) mustBe 86
      cards.count(_.kind == LabelCardKind.ForReason) mustBe 21
    }

    "fill in every text field" in {
      cards.foreach { c =>
        withClue(s"${c.key}: ") {
          c.content.title.trim must not be empty
          c.content.headline.trim must not be empty
          c.content.rule.trim must not be empty
          c.content.drawingAlt.trim must not be empty
        }
      }
    }

    "give each card no photos or three, each with alt text, a credit line and an https source" in {
      cards.foreach { c =>
        withClue(s"${c.key}: ") {
          Set(0, 3) must contain(c.content.photos.size)
          c.content.photos.foreach { p =>
            p.alt.trim must not be empty
            p.credit.trim must not be empty
            p.sourceUrl must startWith("https://")
            // A card prints every photo's short credit on one small line, so each is a name, not a sentence.
            p.shortCredit.trim must not be empty
            p.shortCredit.length must be <= 20
            p.licenseUrl.foreach(_ must startWith("https://"))
          }
        }
      }
    }

    "short-credit our Street View crops to Google Street View, and no other photo to it" in {
      cards.flatMap(c => c.content.photos.map(c.key -> _)).foreach { case (key, p) =>
        withClue(s"$key, ${p.sourceUrl}: ") {
          // Google's attribution has to name Google where the imagery is shown; a card's short line is that place.
          if (p.isStreetView) p.shortCredit mustBe "Google Street View"
          else p.shortCredit must not be "Google Street View"
        }
      }
    }

    "give every Street View source link a viewpoint to fall back on" in {
      val streetView = """.*[?&]map_action=pano&pano=[A-Za-z0-9_-]+&viewpoint=-?\d+\.\d+,-?\d+\.\d+(&.*)?""".r
      cards.flatMap(c => c.content.photos.map(c.key -> _)).filter(_._2.isStreetView).foreach { case (key, p) =>
        withClue(s"$key: ") {
          // Maps shows the nearest pano to `viewpoint` once the pano id is gone; without one it shows a pano-less map.
          p.sourceUrl must fullyMatch regex streetView
        }
      }
    }

    "give each card a credits section id of its own" in {
      cards.map(_.creditsAnchor).distinct.size mustBe cards.size
      cards.find(_.key == "CurbRamp/tag-narrow").get.creditsAnchor mustBe "CurbRamp-tag-narrow"
    }

    "give every standard link a label and an https URL" in {
      cards.flatMap(c => c.content.standards.map(c.key -> _)).foreach { case (key, link) =>
        withClue(s"$key: ") {
          link.label.trim must not be empty
          link.url must startWith("https://")
        }
      }
    }

    "find every image a card implies under public/, and no image that belongs to no card" in {
      val implied: Set[String] = cards.flatMap(c => c.drawingPath +: c.photoPaths).toSet
      val onDisk: Set[String]  = Using.resource(Files.walk(imageRoot.resolve(LabelCardCatalog.AssetDir))) { paths =>
        // Dotfiles (a Finder .DS_Store) are never served as assets, so they aren't strays; build.sbt skips them too.
        paths.iterator.asScala
          .filter(p => Files.isRegularFile(p) && !p.getFileName.toString.startsWith("."))
          .map(p => imageRoot.relativize(p).toString)
          .toSet
      }
      (implied diff onDisk) mustBe empty
      (onDisk diff implied) mustBe empty
    }

    "publish each image as the plain /assets/ URL of its file" in {
      val narrow = cards.find(c => c.labelType == LabelType.CurbRamp && c.tag.contains("narrow")).get
      narrow.drawingPath mustBe "images/label-cards/CurbRamp/tag-narrow/drawing.svg"
      narrow.drawingUrl mustBe "/assets/images/label-cards/CurbRamp/tag-narrow/drawing.svg"
      narrow.photoUrls mustBe (1 to 3).map(n => s"/assets/images/label-cards/CurbRamp/tag-narrow/$n.webp")

      val typeCard = cards.find(c => c.labelType == LabelType.Signal && c.kind == LabelCardKind.ForLabelType).get
      typeCard.drawingUrl mustBe "/assets/images/label-cards/Signal/type/drawing.svg"

      val reasonCard = cards.find(_.validationReason.contains(ValidationReason.Driveway)).get
      reasonCard.drawingUrl mustBe "/assets/images/label-cards/CurbRamp/reason-driveway/drawing.svg"

      cards.foreach { c =>
        c.drawingUrl mustBe "/assets/" + c.drawingPath
        c.photoUrls mustBe c.photoPaths.map("/assets/" + _)
      }
    }

    "hold drawings made of drawing elements only, with no script and no external reference" in {
      val allowed = Set("svg", "g", "path", "circle", "ellipse", "rect", "line", "polyline", "polygon", "defs",
        "linearGradient", "radialGradient", "stop", "clipPath", "filter", "feDropShadow", "feGaussianBlur", "feOffset",
        "feFlood", "feComposite", "feMerge", "feMergeNode")
      cards.foreach { c =>
        val svg = Files.readString(imageRoot.resolve(c.drawingPath))
        withClue(s"${c.drawingPath}: ") {
          svg must startWith("<svg ")
          svg must include("xmlns=\"http://www.w3.org/2000/svg\"")
          ("<([A-Za-z][A-Za-z0-9]*)".r.findAllMatchIn(svg).map(_.group(1)).toSet diff allowed) mustBe empty
          svg.toLowerCase must not include "script"
          svg.toLowerCase must not include "href"
          // The only url() a drawing may hold points inside itself, at its own frame or halo.
          ("""(?i)url\(\s*([^)]*)\)""".r.findAllMatchIn(svg).map(_.group(1)).filterNot(_.startsWith("#")).toSeq) mustBe
            empty
          """\son[a-z]+\s*=""".r.findFirstIn(svg.toLowerCase) mustBe None
          svg must not include "aria-label"
        }
      }
    }

    "give every drawing ids of its own, so drawings inlined on one page can't collide" in {
      val ids = cards.flatMap { c =>
        val svg = Files.readString(imageRoot.resolve(c.drawingPath))
        "\\sid=\"([^\"]+)\"".r.findAllMatchIn(svg).map(_.group(1)).toSeq
      }
      ids must not be empty
      ids.distinct.size mustBe ids.size
    }

    "point every url(#id) in a drawing at an id in the same drawing" in {
      cards.foreach { c =>
        val svg  = Files.readString(imageRoot.resolve(c.drawingPath))
        val ids  = "\\sid=\"([^\"]+)\"".r.findAllMatchIn(svg).map(_.group(1)).toSet
        val refs = """(?i)url\(\s*#([^)\s]+)\s*\)""".r.findAllMatchIn(svg).map(_.group(1)).toSet
        withClue(s"${c.drawingPath}: ") { (refs diff ids) mustBe empty }
      }
    }

    "keep apostrophes and quotes exactly as edited" in {
      val curbRampType = cards.find(c => c.labelType == LabelType.CurbRamp && c.kind == LabelCardKind.ForLabelType).get
      curbRampType.content.rule mustBe
        "Each sidewalk should have a ramp to the street. Don't label driveways or ramps up to buildings."

      val occlusion = cards.find(c => c.labelType == LabelType.Occlusion).get
      occlusion.content.title mustBe "Can't See the Sidewalk"

      // Double quotes survive too, beside the apostrophes that MessageFormat would eat.
      val tactile = cards.find(c => c.labelType == LabelType.CurbRamp && c.tag.contains("tactile warning")).get
      tactile.content.rule mustBe
        "Tag any strip of raised, high-contrast bumps (a \"detectable warning surface\") at the bottom of the ramp. " +
        "Grooves in concrete don't count."
    }

    "name an author or a license for every photo that isn't a Street View crop of ours" in {
      cards.flatMap(c => c.content.photos.zip(c.photoPaths)).foreach { case (p, path) =>
        withClue(s"$path: ") {
          if (!p.isStreetView) (p.author.isDefined || p.license.isDefined) mustBe true
          if (p.licenseUrl.isDefined) p.license mustBe defined
          // Every license we credit links to its text, except public domain, which has none.
          if (p.license.exists(_ != "Public domain")) p.licenseUrl mustBe defined
        }
      }
    }

    "record each photo that isn't a Street View crop of ours in docs/image-credits.md, with its JSON credit" in {
      val rows: Map[String, String] = Files
        .readString(Paths.get("docs/image-credits.md"))
        .linesIterator
        .collect { case line if line.startsWith("| `public/images/label-cards/") => line.split('`')(1) -> line }
        .toMap
      val outside = cards.flatMap(c => c.content.photos.zip(c.photoPaths)).filterNot(_._1.isStreetView)
      outside must not be empty
      rows.keySet mustBe outside.map(o => s"public/${o._2}").toSet
      outside.foreach { case (p, path) =>
        val row = rows(s"public/$path")
        withClue(s"$path: ") {
          row must include(p.credit.replace("|", "\\|"))
          p.author.foreach(a => row must include(a.replace("|", "\\|")))
          p.licenseUrl.foreach(u => row must include(u))
          // The license column: the license's name, or "Published document" for a photo credited without one.
          row must include(s"| ${p.license.fold("Published document")(l => p.licenseUrl.fold(l)(u => s"[$l]($u)"))} |")
          row must include(s"(${p.sourceUrl})")
        }
      }
    }

    "use no key the card files don't define, so a misspelled one isn't read as a missing value" in {
      val photoKeys  = Set("alt", "credit", "short_credit", "author", "license", "license_url", "source_url")
      val cardKeys   = Set("title", "headline", "rule", "standards", "drawing_alt", "photos")
      val linkKeys   = Set("label", "url")
      val fileKeys   = Set("label_type", "card", "tags", "tags_without_card", "reasons", "reasons_without_card")
      val tagKeys    = Set("tag", "awaiting_tag", "card")
      val reasonKeys = Set("reason", "card")
      def keysOf(v: JsValue): Set[String]               = v.as[JsObject].keys.toSet
      def checkCard(card: JsValue, where: String): Unit = withClue(where) {
        keysOf(card) mustBe cardKeys
        (card \ "standards").as[JsArray].value.foreach(l => keysOf(l) mustBe linkKeys)
        (card \ "photos").as[JsArray].value.foreach(p => keysOf(p) mustBe photoKeys)
      }
      LabelType.ordered.foreach { lt =>
        val file = Json.parse(Files.readString(Paths.get(s"conf/label-cards/${lt.name}.json")))
        keysOf(file) mustBe fileKeys
        checkCard((file \ "card").get, s"${lt.name} type card: ")
        (file \ "tags").as[JsArray].value.foreach { t =>
          (keysOf(t) diff tagKeys) mustBe empty
          checkCard((t \ "card").get, s"${lt.name} tag ${(t \ "tag").as[String]}: ")
        }
        (file \ "reasons").as[JsArray].value.foreach { r =>
          keysOf(r) mustBe reasonKeys
          checkCard((r \ "card").get, s"${lt.name} reason ${(r \ "reason").as[String]}: ")
        }
      }
    }

    "refuse a card file that says it is for another label type" in {
      an[IllegalStateException] must be thrownBy LabelCardCatalog.load(LabelType.Obstacle, "/label-cards/CurbRamp.json")
    }
  }

  "LabelCardCatalog.forCity" should {
    "match tag cards on label type and tag name together" in {
      // `narrow` is a tag on CurbRamp and on Obstacle; a city offering only Obstacle's must not get CurbRamp's card.
      val served = LabelCardCatalog.forCity(Set(LabelType.Obstacle -> "narrow"))
      served.filter(_.kind == LabelCardKind.ForTag).map(c => c.labelType -> c.tag.get) mustBe
        Seq(LabelType.Obstacle -> "narrow")
      served.filterNot(_.kind == LabelCardKind.ForTag) mustBe cards.filterNot(_.kind == LabelCardKind.ForTag)
    }
  }

  "LabelCardCatalog.slug" should {
    "lowercase a name and turn every run of other characters into one hyphen" in {
      LabelCardCatalog.slug("narrow") mustBe "narrow"
      LabelCardCatalog.slug("debris / pooled water") mustBe "debris-pooled-water"
      LabelCardCatalog.slug("APS") mustBe "aps"
      LabelCardCatalog.slug("yellow box, accessibility features not visible") mustBe
        "yellow-box-accessibility-features-not-visible"
      LabelCardCatalog.slug("cycle lane: parked car") mustBe "cycle-lane-parked-car"
      LabelCardCatalog.slug("brick/cobblestone") mustBe "brick-cobblestone"
      // Under a Turkish default locale, a default-locale toLowerCase would give "tıtle".
      val defaultLocale = java.util.Locale.getDefault
      try {
        java.util.Locale.setDefault(java.util.Locale.forLanguageTag("tr"))
        LabelCardCatalog.slug("TITLE") mustBe "title"
      } finally java.util.Locale.setDefault(defaultLocale)
    }

    "never start or end with a hyphen" in {
      LabelCardCatalog.slug(" (narrow) ") mustBe "narrow"
    }
  }

  "a card's folder" should {
    "name the kind, so a tag and a reason with the same slug can't share one" in {
      val folders = cards.map(c => c.labelType -> c.folder)
      folders.distinct.size mustBe folders.size
      cards
        .filter(_.kind == LabelCardKind.ForTag)
        .foreach(c => c.folder mustBe s"tag-${LabelCardCatalog.slug(c.tag.get)}")
      cards
        .filter(_.kind == LabelCardKind.ForReason)
        .foreach(c => c.folder mustBe s"reason-${c.validationReason.get.name}")
    }
  }
}
