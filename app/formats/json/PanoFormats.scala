package formats.json

import play.api.libs.json.{Json, JsonConfiguration, JsonNaming, JsonValidationError, Reads}

import java.time.OffsetDateTime

object PanoFormats {
  private given jsonConfig: JsonConfiguration = JsonConfiguration(JsonNaming.SnakeCase)

  /** A pano id becomes a file name in the pano store, so it may hold no slash and may not start with a dot. */
  def isPanoId(id: String): Boolean = id.matches("[A-Za-z0-9_-][A-Za-z0-9_.-]{0,127}")

  val panoIdReads: Reads[String] = Reads.StringReads.filter(JsonValidationError("Invalid pano_id"))(isPanoId)

  case class PanoDate(panoId: String, date: String)
  case class PanoHistorySubmission(currPanoId: String, history: Seq[PanoDate], panoHistorySaved: OffsetDateTime)

  given panoDateReads: Reads[PanoDate] = Json.reads[PanoDate]

  given panoHistorySubmissionReads: Reads[PanoHistorySubmission] = Json.reads[PanoHistorySubmission]
}
