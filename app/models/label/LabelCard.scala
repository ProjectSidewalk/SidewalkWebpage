package models.label

import models.utils.{JsonResource, NamedEnum, NamedEnumCompanion}
import models.validation.ValidationReason
import play.api.libs.json.{Json, JsonConfiguration, JsonNaming, Reads}

import java.util.Locale

/**
 * A citation a card's rule rests on, such as a PROWAG or MUTCD clause.
 *
 * @param label The standard and clause, written out (`PROWAG R304.5.1.1`), so no reader has to guess the standard
 * @param url Where the clause can be read
 */
final case class StandardLink(label: String, url: String)

/**
 * One example photo on a card, with everything needed to credit it.
 *
 * @param alt What the photo shows, for screen readers
 * @param credit The ready-to-show credit line; it says so when the photo was cropped
 * @param shortCredit The name to credit the photo by where a card has room for only a name: its author, shortened to
 *                    the name they go by, or the source (`Google Street View`) when the source names nobody. A card
 *                    shows these on one small line and links to the full credits on the credits page (#6148)
 * @param author Who took or published the photo, when the source names them
 * @param license The license the photo is published under, when the source names one
 * @param licenseUrl Where that license can be read
 * @param sourceUrl Where the photo came from: the Street View pano, the photo's page, or the published document
 */
final case class LabelCardPhoto(
    alt: String,
    credit: String,
    shortCredit: String,
    author: Option[String],
    license: Option[String],
    licenseUrl: Option[String],
    sourceUrl: String
) {

  /** @return Whether this is one of our own Street View crops, which need no row in `docs/image-credits.md`. */
  def isStreetView: Boolean = sourceUrl.startsWith("https://www.google.com/maps/")
}

/**
 * The text and photo credits of one card, as `conf/label-cards/<LabelType>.json` holds them. Image files are not named
 * here: their paths follow from the card's label type, kind and key (see [[LabelCard]]), so a card can't point at
 * another card's files.
 *
 * @param title The card's title, usually the label type's or tag's name
 * @param headline One line saying what the label or tag is for
 * @param rule The rule a labeler applies, often citing a standard
 * @param standards The standards the rule cites, in the order shown
 * @param drawingAlt What the drawing shows, for screen readers; kept out of the SVG so it can be translated
 * @param photos Three example photos, or none
 */
final case class LabelCardContent(
    title: String,
    headline: String,
    rule: String,
    standards: Seq[StandardLink],
    drawingAlt: String,
    photos: Seq[LabelCardPhoto]
)

/**
 * A tag's entry in a label type's card file.
 *
 * @param tag The tag's name exactly as the `tag` table spells it; cards are keyed on label type + tag name, never
 *            `tag_id`, which differs between databases
 * @param awaitingTag True for a card written ahead of its tag; it is served once an evolution adds the tag, and the
 *                    flag must go in that same change (`LabelCardDbSpec` fails otherwise)
 * @param card The card itself
 */
final case class LabelCardTagEntry(tag: String, awaitingTag: Option[Boolean], card: LabelCardContent)

/**
 * A Validate reason's entry in a label type's card file.
 *
 * @param reason The reason this card explains
 * @param card The card itself
 */
final case class LabelCardReasonEntry(reason: ValidationReason, card: LabelCardContent)

/**
 * One `conf/label-cards/<LabelType>.json` file: every card for one label type, and the tags and reasons it knowingly
 * leaves without one, so a gap is a decision written down rather than an oversight.
 *
 * @param labelType The label type the file is for; must match the file's name
 * @param card The label type's own card
 * @param tags The tag cards, in the order the copy edit settled
 * @param tagsWithoutCard Tags in the `tag` table that have no card yet
 * @param reasons The Validate reason cards
 * @param reasonsWithoutCard Reasons this label type offers that have no card (the generic ones by design)
 */
final case class LabelCardFile(
    labelType: LabelType,
    card: LabelCardContent,
    tags: Seq[LabelCardTagEntry],
    tagsWithoutCard: Seq[String],
    reasons: Seq[LabelCardReasonEntry],
    reasonsWithoutCard: Seq[ValidationReason]
)

/**
 * What a card explains: a whole label type, one of its tags, or one of the reasons Validate offers for disagreeing or
 * being unsure about it.
 *
 * @param name The value the API publishes as the card's `kind`
 */
enum LabelCardKind(val name: String) extends NamedEnum {
  case ForLabelType extends LabelCardKind("label_type")
  case ForTag       extends LabelCardKind("tag")
  case ForReason    extends LabelCardKind("validation_reason")
}

object LabelCardKind extends NamedEnumCompanion[LabelCardKind]

/**
 * One card, placed: what it explains, and where its images live.
 *
 * Images sit under `public/images/label-cards/<LabelType>/<folder>/`, where the folder is `type`, `tag-<slug>` or
 * `reason-<id>`. The kind is part of the folder name so a tag and a reason with the same slug can never share one.
 *
 * @param kind Whether this is a label-type, tag or reason card
 * @param labelType The label type the card belongs to
 * @param tag The tag's name, for a tag card
 * @param validationReason The reason, for a reason card
 * @param awaitingTag True for a tag card whose tag doesn't exist yet
 * @param content The card's text and photo credits
 */
final case class LabelCard(
    kind: LabelCardKind,
    labelType: LabelType,
    tag: Option[String],
    validationReason: Option[ValidationReason],
    awaitingTag: Boolean,
    content: LabelCardContent
) {

  /** @return The folder under the label type's directory that holds this card's images. */
  def folder: String = kind match {
    case LabelCardKind.ForLabelType => "type"
    case LabelCardKind.ForTag       => s"tag-${LabelCardCatalog.slug(tag.get)}"
    case LabelCardKind.ForReason    => s"reason-${validationReason.get.name}"
  }

  /** @return A short name for this card in error messages and test clues, e.g. `CurbRamp/tag-narrow`. */
  def key: String = s"${labelType.name}/$folder"

  /** @return The id of this card's section on the credits page, e.g. `CurbRamp-tag-narrow`. */
  def creditsAnchor: String = s"${labelType.name}-$folder"

  /** @return The drawing's logical path under `public/`. */
  def drawingPath: String = s"${LabelCardCatalog.AssetDir}/$key/drawing.svg"

  /** @return Each photo's logical path under `public/`, in order. */
  def photoPaths: Seq[String] = content.photos.indices.map(i => s"${LabelCardCatalog.AssetDir}/$key/${i + 1}.webp")

  /** @return The drawing's plain, un-fingerprinted URL, which a consumer can store across our deploys. */
  def drawingUrl: String = LabelType.assetUrlPrefix + drawingPath

  /** @return Each photo's plain, un-fingerprinted URL, in order. */
  def photoUrls: Seq[String] = photoPaths.map(LabelType.assetUrlPrefix + _)
}

/**
 * The label cards (#6125): for each label type, its tags and its Validate reasons, a short definition with a drawing,
 * three example photos and the standard it rests on. Read from `conf/label-cards/<LabelType>.json`.
 *
 * The text is English, kept in these files verbatim rather than in `conf/messages`, whose `MessageFormat` would drop
 * every apostrophe that isn't doubled. A translation or a country variant goes in a file beside the base one
 * (`CurbRamp.es.json`, `CurbRamp.new-zealand.json`) overriding text per card; nothing reads those yet
 * (`docs/architecture.md`, "Label cards").
 *
 * The files can't change while the app runs, so they are parsed once, on first use, and a malformed file throws
 * there. `LabelCardCatalogSpec` loads them in CI, so a bad file fails the build rather than the endpoint.
 */
object LabelCardCatalog {

  /** The cards' image directory, as a logical path under `public/`. */
  inline val AssetDir = "images/label-cards"

  /** The language the card text is written in. Translations will add others (`docs/internationalization.md`). */
  inline val Language = "en"

  private given JsonConfiguration               = JsonConfiguration(JsonNaming.SnakeCase)
  private given Reads[StandardLink]             = Json.reads[StandardLink]
  private given Reads[LabelCardPhoto]           = Json.reads[LabelCardPhoto]
  private given Reads[LabelCardContent]         = Json.reads[LabelCardContent]
  private given Reads[LabelCardTagEntry]        = Json.reads[LabelCardTagEntry]
  private given Reads[LabelCardReasonEntry]     = Json.reads[LabelCardReasonEntry]
  private given fileReads: Reads[LabelCardFile] = Json.reads[LabelCardFile]

  /**
   * The one slug rule for tag names in card paths: lowercase, and every run of anything but a letter or digit becomes
   * one hyphen, with none at either end. Only the backend applies it; clients get finished URLs from the API.
   *
   * {{{
   * slug("debris / pooled water")  // "debris-pooled-water"
   * slug("cycle lane: parked car") // "cycle-lane-parked-car"
   * }}}
   *
   * @param name A tag name
   * @return The name as a folder-safe slug
   */
  def slug(name: String): String =
    name.toLowerCase(Locale.ROOT).replaceAll("[^a-z0-9]+", "-").stripPrefix("-").stripSuffix("-")

  /** Every label type's card file, in canonical label-type order. Throws on a missing or malformed file. */
  lazy val files: Seq[LabelCardFile] = LabelType.ordered.map(lt => load(lt, s"/label-cards/${lt.name}.json"))

  /**
   * Reads one card file and checks it is the file for `labelType`, so a file copied under another type's name can't
   * hand that type the wrong cards.
   *
   * @param labelType The label type the file must be for
   * @param path The file's classpath path
   * @return The parsed file. Throws if it is missing, malformed, or for another label type.
   */
  private[label] def load(labelType: LabelType, path: String): LabelCardFile = {
    val file = JsonResource.load[LabelCardFile](path)
    if (file.labelType != labelType) throw IllegalStateException(s"$path says it is for ${file.labelType}")
    file
  }

  /**
   * The cards one city gets: every label-type and reason card, and the card of each tag the city offers. A tag card
   * matches on label type and tag name together, since one name can be a tag on two types (`narrow`, `bumpy`).
   *
   * @param offered The city's tags, as (label type, tag name)
   * @return The matching cards, in catalog order
   */
  def forCity(offered: Set[(LabelType, String)]): Seq[LabelCard] =
    cards.filter(c => c.kind != LabelCardKind.ForTag || c.tag.exists(t => offered.contains(c.labelType -> t)))

  /** Every card, label type by label type: the type's own card, then its tags, then its reasons. */
  lazy val cards: Seq[LabelCard] = files.flatMap { f =>
    val typeCard = LabelCard(LabelCardKind.ForLabelType, f.labelType, None, None, awaitingTag = false, f.card)
    val tagCards = f.tags.map { t =>
      LabelCard(LabelCardKind.ForTag, f.labelType, Some(t.tag), None, t.awaitingTag.contains(true), t.card)
    }
    val reasonCards = f.reasons.map { r =>
      LabelCard(LabelCardKind.ForReason, f.labelType, None, Some(r.reason), awaitingTag = false, r.card)
    }
    typeCard +: (tagCards ++ reasonCards)
  }
}
