package views

import play.api.libs.json.{Json, Writes}
import play.twirl.api.Html

import scala.util.Random

/**
 * A call-to-action button on the shared error page: where an error leaves the user is often more useful than an
 * apology, and only the raising controller knows where that is (a dead /r/ link belongs at the route list, #5164).
 * `label` arrives already localized.
 */
case class ErrorPageAction(label: String, href: String)

/** Helpers shared across Twirl templates. */
object ViewHelpers {

  /**
   * Serialize a value as JSON for embedding directly inside an inline `<script>` block.
   *
   * Use this instead of `Html(Json.stringify(...))` for **any** value interpolated into inline JavaScript. JSON
   * escaping alone is not sufficient there: it escapes quotes and backslashes but leaves `<` untouched, so a value
   * containing a literal `</script>` closes the surrounding block early and everything after it is parsed as markup.
   * Any value reaching a template from a URL parameter, a form, or the database can carry that sequence.
   *
   * Escaping `<` as its `\u003c` form closes the hole while keeping the output valid JSON — and therefore valid
   * JavaScript — because a JSON string may encode any character as a `\uXXXX` escape.
   *
   * @param value Value to serialize; any type with a `Writes` (a `JsValue` passes through unchanged).
   * @return      The JSON, safe to drop into a `<script>` block.
   */
  def jsonForScript[A](value: A)(using writes: Writes[A]): Html =
    Html(Json.stringify(Json.toJson(value)).replace("<", "\\u003c"))

  /** Keys for the headings the start-up overlay picks from (#6244). Each may take two lines on a phone, no more. */
  val LoadingHeadlines: Seq[String] =
    Seq("motion", "ramping", "way", "both-ways", "corner", "ramps", "block", "missing", "scout", "ready", "on-map",
      "streets", "sidewalks", "sizing", "connecting", "touring", "clues").map(name => s"loading.headline.$name")

  /** @return One of [[LoadingHeadlines]], drawn anew for each page load. */
  def randomLoadingHeadline(): String = LoadingHeadlines(Random.nextInt(LoadingHeadlines.size))
}
