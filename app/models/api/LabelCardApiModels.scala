package models.api

import models.label.{LabelCard, LabelCardCatalog}
import play.api.libs.json.{Json, JsonConfiguration, JsonNaming, OWrites, OptionHandlers}

/**
 * A standard a card's rule cites, as `/v3/api/labelCards` publishes it.
 *
 * @param label The standard and clause, e.g. `PROWAG R304.5.1.1`
 * @param url Where the clause can be read
 */
case class StandardLinkForApi(label: String, url: String)

/**
 * One example photo on a card, with its credit.
 *
 * @param url The photo's plain `/assets/...` URL
 * @param alt What the photo shows
 * @param credit The ready-to-show credit line
 * @param shortCredit The name to credit the photo by where there is room for only a name (an author, or the source)
 * @param author Who took or published the photo; `null` when the source names nobody (our Street View crops)
 * @param license The photo's license; `null` when none applies
 * @param licenseUrl Where the license can be read; `null` when there is none to link
 * @param sourceUrl Where the photo came from
 */
case class LabelCardPhotoForApi(
    url: String,
    alt: String,
    credit: String,
    shortCredit: String,
    author: Option[String],
    license: Option[String],
    licenseUrl: Option[String],
    sourceUrl: String
)

/**
 * One card as `/v3/api/labelCards` publishes it (#6125).
 *
 * @param kind `label_type`, `tag` or `validation_reason`
 * @param labelType The label type the card belongs to, e.g. `CurbRamp`
 * @param tag The tag's name for a tag card, `null` otherwise
 * @param validationReason The reason's id for a reason card, `null` otherwise
 * @param language The language the text is in; always `en` until translations exist
 * @param title The card's title
 * @param headline One line saying what the label, tag or reason is
 * @param rule The rule a labeler applies
 * @param standardLinks The standards the rule cites
 * @param drawingUrl The drawing's plain `/assets/...` URL
 * @param drawingAlt What the drawing shows
 * @param photos Three example photos, or none
 * @param creditsUrl The plain URL of this card's section on the credits page, which lists each photo's full credit;
 *   `null` for a card with no photos, which has no section there
 */
case class LabelCardForApi(
    kind: String,
    labelType: String,
    tag: Option[String],
    validationReason: Option[String],
    language: String,
    title: String,
    headline: String,
    rule: String,
    standardLinks: Seq[StandardLinkForApi],
    drawingUrl: String,
    drawingAlt: String,
    photos: Seq[LabelCardPhotoForApi],
    creditsUrl: Option[String]
)

object LabelCardForApi {
  // snake_case per the v3 convention (#3871), and keys that don't apply sent as null rather than left out, so every
  // item has the same shape whatever its kind.
  private given config: JsonConfiguration =
    JsonConfiguration(JsonNaming.SnakeCase, optionHandlers = OptionHandlers.WritesNull)
  private given OWrites[StandardLinkForApi]   = Json.writes[StandardLinkForApi]
  private given OWrites[LabelCardPhotoForApi] = Json.writes[LabelCardPhotoForApi]
  given writes: OWrites[LabelCardForApi]      = Json.writes[LabelCardForApi]

  /**
   * @param card A card from [[LabelCardCatalog]]
   * @return The card as the API publishes it
   */
  def fromCard(card: LabelCard): LabelCardForApi = LabelCardForApi(
    kind = card.kind.name,
    labelType = card.labelType.name,
    tag = card.tag,
    validationReason = card.validationReason.map(_.name),
    language = LabelCardCatalog.Language,
    title = card.content.title,
    headline = card.content.headline,
    rule = card.content.rule,
    standardLinks = card.content.standards.map(s => StandardLinkForApi(s.label, s.url)),
    drawingUrl = card.drawingUrl,
    drawingAlt = card.content.drawingAlt,
    photos = card.content.photos.zip(card.photoUrls).map { (p, url) =>
      LabelCardPhotoForApi(url, p.alt, p.credit, p.shortCredit, p.author, p.license, p.licenseUrl, p.sourceUrl)
    },
    creditsUrl = Option.when(card.content.photos.nonEmpty)(
      s"${controllers.routes.ApplicationController.labelingGuidePhotoCredits.url}#${card.creditsAnchor}"
    )
  )
}
