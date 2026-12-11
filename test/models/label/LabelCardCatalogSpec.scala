package models.label

import models.validation.ValidationReason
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
            p.licenseUrl.foreach(_ must startWith("https://"))
          }
        }
      }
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
        paths.iterator.asScala.filter(Files.isRegularFile(_)).map(p => imageRoot.relativize(p).toString).toSet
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
          svg.toLowerCase must not include "url(http"
          """\son[a-z]+\s*=""".r.findFirstIn(svg.toLowerCase) mustBe None
          svg must not include "aria-label"
        }
      }
    }

    "keep apostrophes and quotes exactly as edited" in {
      val curbRampType = cards.find(c => c.labelType == LabelType.CurbRamp && c.kind == LabelCardKind.ForLabelType).get
      curbRampType.content.rule mustBe
        "Each crosswalk needs its own ramp. Don't label driveways or ramps up to buildings."

      val occlusion = cards.find(c => c.labelType == LabelType.Occlusion).get
      occlusion.content.title mustBe "Can't See the Sidewalk"

      // Double quotes survive too, beside the apostrophes that MessageFormat would eat.
      val tactile = cards.find(c => c.labelType == LabelType.CurbRamp && c.tag.contains("tactile warning")).get
      tactile.content.rule mustBe
        "Tag any strip of raised, high-contrast bumps (a \"detectable warning surface\") at the bottom of the ramp. " +
        "Grooves in concrete don't count."
    }

    "record a credit row in docs/image-credits.md for every photo that isn't a Street View crop of ours" in {
      val credits = Files.readString(Paths.get("docs/image-credits.md"))
      val outside = cards.flatMap(c => c.content.photos.zip(c.photoPaths)).filterNot(_._1.isStreetView)
      outside.size mustBe 47
      outside.foreach { case (_, path) =>
        withClue(s"$path: ") { credits must include(s"`public/$path`") }
      }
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
