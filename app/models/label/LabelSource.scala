package models.label

import models.utils.{NamedEnum, NamedEnumCompanion}

import java.util.Locale

/**
 * Who placed a label: the AI account or a person (#6105). Gallery and the Label Map filter on it, and the public API
 * reports it as `label_source` (#5056).
 *
 * This is authorship, and not [[models.utils.CommonUtils.UiSource]] (which page a label or vote came from) or the AI
 * badge, which also requires the label to still have the type the AI placed it with. A label the AI placed and
 * someone later re-typed is still AI-placed, so it shows under [[Ai]] without a badge. The pages read authorship from
 * the labeler's role and the API from the label's `label_ai_info` row, which only the AI's labels have.
 *
 * The enum is the one definition of the option list: both pages render their `<select>` from `values` and hand the
 * browser the value-to-`aiPlaced` map, so the frontend never re-declares it.
 *
 * @param name     How the URL parameter, the card request and the page spell the value.
 * @param aiPlaced Which labels the value keeps: `None` all of them, `Some(true)` only the AI's, `Some(false)` only
 *                 people's.
 */
enum LabelSource(val name: String, val aiPlaced: Option[Boolean]) extends NamedEnum {
  case All   extends LabelSource("all", None)
  case Ai    extends LabelSource("ai", Some(true))
  case Human extends LabelSource("human", Some(false))
}

object LabelSource extends NamedEnumCompanion[LabelSource] {

  /** What a page shows when the URL names no source, or one it doesn't know. */
  val Default: LabelSource = All

  /**
   * The pages' parser for a source from a URL or request body. Lenient like Gallery's `sort`: a link a person typed or
   * edited never 400s, it just shows every label. The public API is strict instead
   * (`LabelApiController.parseLabelSource`).
   *
   * Usage: `LabelSource.fromParam(" AI ")` is [[Ai]]; `LabelSource.fromParam("garbage")` is [[All]].
   *
   * @param raw The value as given, in any case and with any surrounding space.
   * @return    The named value, or [[Default]] for anything else.
   */
  def fromParam(raw: String): LabelSource = withNameOption(raw.trim.toLowerCase(Locale.ROOT)).getOrElse(Default)

  /** [[fromParam]] for an optional value; absent is [[Default]]. */
  def fromParam(raw: Option[String]): LabelSource = raw.map(fromParam).getOrElse(Default)
}
