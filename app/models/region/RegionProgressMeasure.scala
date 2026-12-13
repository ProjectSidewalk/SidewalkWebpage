package models.region

import models.utils.{NamedEnum, NamedEnumCompanion}

import java.util.Locale

/**
 * What "progress" counts on the Label Map's Progress view (#6150).
 *
 * A street explored before its imagery was replaced still counts as explored (#4384), so a neighborhood can read
 * 100% and still be full of streets to redo. The two measures keep those apart: [[Explored]] is the number the site
 * has always reported, [[UpToDate]] counts only streets explored on the imagery in use now.
 *
 * The enum is the one definition of the measures and of which `/regions/completionRates` field each one reads; the
 * page renders its switch from `values`, so the frontend re-declares neither.
 *
 * @param name      How the `measure` URL parameter and the page spell the value.
 * @param rateField The field of a `/regions/completionRates` row holding this measure's share, from 0 to 1.
 */
enum RegionProgressMeasure(val name: String, val rateField: String) extends NamedEnum {
  case Explored extends RegionProgressMeasure("explored", "rate")
  case UpToDate extends RegionProgressMeasure("uptodate", "up_to_date_rate")
}

object RegionProgressMeasure extends NamedEnumCompanion[RegionProgressMeasure] {

  /** The measure the view opens on when the URL names none, or one it doesn't know. */
  val Default: RegionProgressMeasure = Explored

  /**
   * The page's lenient parser for a measure from the URL.
   *
   * Usage: `RegionProgressMeasure.fromParam(Some("UpToDate"))` is [[UpToDate]]; anything unknown is [[Explored]].
   *
   * @param raw The value as given, in any case and with any surrounding space.
   * @return    The named measure, or [[Default]] for anything else.
   */
  def fromParam(raw: Option[String]): RegionProgressMeasure =
    raw.flatMap(value => withNameOption(value.trim.toLowerCase(Locale.ROOT))).getOrElse(Default)
}
