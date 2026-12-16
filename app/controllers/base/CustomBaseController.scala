package controllers.base

import org.apache.pekko.Done
import org.apache.pekko.stream.{Materializer, OverflowStrategy}
import org.apache.pekko.stream.scaladsl.{Sink, Source}
import play.api.Logger
import play.api.http.ContentTypes
import controllers.AssetsFinder
import controllers.helper.ControllerUtils
import controllers.helper.ControllerUtils.internalKeyValid
import models.utils.IpAddress
import play.api.i18n.{I18nSupport, Messages}
import play.api.libs.json.{JsObject, JsValue, Json}
import play.api.mvc.*

import scala.concurrent.{ExecutionContext, Future}
import scala.util.{Failure, Success}

abstract class CustomBaseController(cc: CustomControllerComponents)
    extends ControllerHelpers
    with BaseController
    with I18nSupport {

  private val logger = Logger(this.getClass)

  // Batch size (JDBC fetchSize) for cursor-based streaming from the db; each batch sits in memory, so keep it modest.
  protected val DEFAULT_BATCH_SIZE: Int = 25000

  // Rows are sent in blocks about this big: gzip compresses each piece apart, and one row alone compresses badly.
  private val STREAM_BLOCK_CHARS: Int = 64 * 1024

  // Blocks that may wait in memory for a slow reader, about 8 MB a download. A feed that fits is read from the db in
  // one go and its connection handed back; a bigger one keeps its connection while the reader catches up.
  private val STREAM_BUFFER_BLOCKS: Int = 128

  // Standard components
  override protected def controllerComponents: ControllerComponents = cc

  // Could make custom components easily accessible. Choosing not to for clarity.
  //  protected def loggingService: LoggingService = cc.loggingService
  //  protected def securityService: CustomControllerComponents = cc.securityService

  // Adds a ipAddress method to RequestHeader for easy access to the client's IP address.
  // See: https://github.com/ProjectSidewalk/SidewalkWebpage/issues/465
  extension (request: RequestHeader) {

    def ipAddress: IpAddress = ControllerUtils.clientIp(request)
  }

  /**
   * A response the browser must never serve from its cache (#5650): the tool pages and the session data they fetch,
   * so a back/forward navigation can't resurrect a mission or task the user already worked through.
   */
  protected def noStore(result: Result): Result = result.withHeaders(CACHE_CONTROL -> "no-store")

  /** [[service.CustomSecurityService.signedInFirst]], for a route's body parser. */
  protected def signedInFirst[B](parser: BodyParser[B]): BodyParser[B] = cc.securityService.signedInFirst(parser)

  /**
   * A JSON body parser that reads the body only once the internal API key has been checked.
   *
   * @param configuredKey The server's `internal-api-key` (pass "" when unset, which refuses everyone).
   */
  protected def internalKeyJson(configuredKey: String, maxLength: Long): BodyParser[JsValue] = parse.using { request =>
    if (internalKeyValid(request, configuredKey)) parse.json(maxLength = maxLength)
    else {
      parse.error(
        Future.successful(
          Unauthorized(Json.obj("status" -> "Error", "message" -> "Invalid or missing internal API key."))
        )
      )
    }
  }

  /**
   * Attaches failure logging to a streaming response body.
   *
   * Chunked API responses (`Ok.chunked`) commit a 200 status and headers *before* the underlying database stream
   * runs. So if the stream fails mid-flight — e.g. a query timeout or dropped connection while serializing a very
   * large city's labels — the body simply ends, and Play cannot retract the status it already sent. Without this hook
   * such failures are completely silent: exactly the #4161 symptom, where large-city `/v3/api/rawLabels` returns a
   * 200 with an empty/truncated body and no server-side trace. This logs the failure so it is at least diagnosable;
   * it does not (and cannot) change the status already sent to the client.
   *
   * Wrap the bare rows, before any header or separators are added, so a cut-off is reported in rows.
   *
   * @param source       The streaming body to monitor.
   * @param label        A short identifier (e.g. the download filename) for the log line.
   * @param warnOnCutOff False logs a cut-off at INFO instead: for in-app feeds like the Label Map, where a user
   *                     leaving the page mid-load is routine.
   * @return             The same source, with logging attached.
   */
  protected def logStreamFailures(source: Source[String, ?], label: String, warnOnCutOff: Boolean = true)(using
      ec: ExecutionContext
  ): Source[String, ?] = {
    val startedAt  = System.nanoTime()
    var chunks     = 0L
    var chars      = 0L
    var reachedEnd = false
    // Plain vars are safe here: they are written on the stream's thread and only read after the stream has ended.
    source
      .map { chunk => chunks += 1; chars += chunk.length; chunk }
      // Pekko reports a client closing early the same as finishing, so this marker, which runs only after the last
      // row, is how the two are told apart. Plain `concat` would run it at the start.
      .concatLazy(Source.lazySource(() => { reachedEnd = true; Source.empty[String] }))
      .watchTermination() { (mat, done) =>
        done.onComplete {
          case Failure(e) =>
            logger.error(
              s"API streaming response failed mid-flight for '$label'; the client received a truncated/empty body " +
                s"after a 200 status was already sent (see #4161).",
              e
            )
          case Success(_: Done) if !reachedEnd =>
            val seconds = (System.nanoTime() - startedAt) / 1e9
            val message =
              f"Streamed response '$label' was cut off after $seconds%.0fs and $chunks rows ($chars chars): the " +
                "client gave up or a proxy/idle timeout closed the connection, so it got a 200 with a partial body " +
                "(see #4161)."
            if (warnOnCutOff) logger.warn(message) else logger.info(message)
          case Success(_: Done) => // Stream completed normally; nothing to log.
        }
        mat
      }
  }

  /**
   * Wraps a stream of serialized GeoJSON Features in the surrounding FeatureCollection document.
   *
   * The envelope is emitted around the stream rather than assembled in memory, so features go out as they arrive from
   * the db. `intersperse` emits both the opening and closing fragments when the upstream is empty, so a zero-row
   * result is still a valid, empty FeatureCollection rather than an empty body.
   *
   * @param features A source of serialized GeoJSON Feature objects.
   * @return         The same features framed as a `{"type":"FeatureCollection","features":[...]}` document.
   */
  protected def geoJsonFeatureCollection(features: Source[String, ?]): Source[String, ?] =
    features.intersperse("""{"type":"FeatureCollection","features":[""", ",", "]}")

  /**
   * Builds an inline chunked JSON response that streams the given GeoJSON Features as a FeatureCollection.
   *
   * Rows are serialized and sent as they arrive from the db instead of materializing the whole result in memory
   * (#3932). For API downloads with a filename and multiple output formats, use `BaseApiController.outputGeoJSON`
   * instead.
   *
   * The response waits for the first row, so a query the db refuses still gets the busy 503 (#5238), not an empty 200.
   *
   * @param features A source of GeoJSON Feature objects, e.g. a streamed db query mapped through a serializer.
   * @param label    A short identifier (e.g. the endpoint path) included in the log line if the stream fails.
   * @return         The chunked response, or a failed future when the query fails before its first row.
   */
  protected def streamGeoJson(features: Source[JsObject, ?], label: String)(using
      ec: ExecutionContext,
      mat: Materializer
  ): Future[Result] =
    features.map(_.toString).prefixAndTail(1).runWith(Sink.head).map { case (first, rest) =>
      val rows: Source[String, ?]       = logStreamFailures(Source(first).concat(rest), label, warnOnCutOff = false)
      val jsonSource: Source[String, ?] = geoJsonFeatureCollection(rows)
        .groupedWeighted(STREAM_BLOCK_CHARS)(_.length.toLong)
        .map(_.mkString)
        .buffer(STREAM_BUFFER_BLOCKS, OverflowStrategy.backpressure)
      Ok.chunked(jsonSource).as(ContentTypes.JSON)
    }

  /**
   * The site's branded 404, for a request that routed fine but named nothing that exists -- a username, a team id.
   *
   * @param path The path that matched nothing, echoed back on the page.
   */
  protected def notFoundPage(path: String)(using messages: Messages, assets: AssetsFinder): Result = {
    NotFound(
      views.html.errors.errorPage(
        NOT_FOUND,
        Messages("error.404.heading"),
        Messages("error.404.message"),
        requestedPath = Some(path)
      )
    )
  }

  // Could add other common controller utilities here. Not sure if they should be here or in ControllerUtils.scala.
}
