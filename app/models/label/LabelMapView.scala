package models.label

import models.utils.{NamedEnum, NamedEnumCompanion}

import java.util.Locale

/**
 * What the Label Map shows (#6150): the labels themselves, or how much of each neighborhood has been explored.
 *
 * The enum is the one definition of the two views and of what each does with the street layer. The page renders its
 * view switch from `values` and hands the browser each view's street defaults, so the frontend declares neither.
 *
 * Street rows start in an automatic state: the rows in `defaultStreets` are checked, and their streets are drawn only
 * from `streetsFromZoom` up, so a city's whole street network does not bury what the view is about. A reader who
 * changes a street row, or a link that carries `streets=`, has chosen, and the choice is drawn at every zoom.
 *
 * @param name            How the `view` URL parameter and the page spell the value.
 * @param defaultStreets  The street states shown before the reader chooses, as the sidebar's rows name them.
 * @param streetsFromZoom The zoom from which those default streets are drawn.
 */
enum LabelMapView(val name: String, val defaultStreets: Seq[String], val streetsFromZoom: Double) extends NamedEnum {

  /** Labels are the subject, so unexplored streets appear only once the map is close enough to read a block. */
  case Labels extends LabelMapView("labels", Seq("unaudited"), 15.0)

  /** The neighborhood shading carries the city-wide picture; the streets left to do join it a little sooner. */
  case Progress extends LabelMapView("progress", Seq("outdated", "unaudited"), 13.5)
}

object LabelMapView extends NamedEnumCompanion[LabelMapView] {

  /** What the page opens on when the URL names no view, or one it doesn't know. */
  val Default: LabelMapView = Labels

  /**
   * The page's parser for a view from the URL. Lenient like [[LabelSource.fromParam]]: a link a person typed or edited
   * never 400s, it opens on the labels.
   *
   * Usage: `LabelMapView.fromParam(Some(" Progress "))` is [[Progress]]; `LabelMapView.fromParam(Some("x"))` and
   * `LabelMapView.fromParam(None)` are [[Labels]].
   *
   * @param raw The value as given, in any case and with any surrounding space.
   * @return    The named view, or [[Default]] for anything else.
   */
  def fromParam(raw: Option[String]): LabelMapView =
    raw.flatMap(value => withNameOption(value.trim.toLowerCase(Locale.ROOT))).getOrElse(Default)

  /**
   * The view a request actually gets. A link to one label needs the label layer its card points into, and a route is
   * a set of streets, not of neighborhoods, so both open on the labels whatever `view` says.
   *
   * @param requested   The view the URL asked for.
   * @param hasLabelId  Whether the link names a label to open.
   * @param hasRoutes   Whether the link narrows the map to routes.
   * @return            The view to render.
   */
  def effective(requested: LabelMapView, hasLabelId: Boolean, hasRoutes: Boolean): LabelMapView =
    if (hasLabelId || hasRoutes) Labels else requested
}
