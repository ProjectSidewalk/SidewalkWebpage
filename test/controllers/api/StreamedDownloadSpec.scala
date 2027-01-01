package controllers.api

import controllers.base.CustomControllerComponents
import models.api.StreamingApiType
import org.apache.pekko.stream.Materializer
import org.apache.pekko.stream.scaladsl.{Sink, Source}
import org.scalatestplus.play.guice.GuiceOneAppPerSuite
import play.api.Application
import play.api.inject.guice.GuiceApplicationBuilder
import play.api.libs.json.{JsValue, Json}
import play.api.mvc.{RequestHeader, Result}
import play.api.test.FakeRequest
import play.api.test.Helpers.*
import util.SidewalkSpec

import java.util.concurrent.RejectedExecutionException
import java.util.concurrent.atomic.AtomicBoolean
import scala.concurrent.{Await, ExecutionContext, Future}
import scala.concurrent.duration.DurationInt

/**
 * Pins how streamed API downloads are sent (#6207): no answer before the first block, big blocks, same document.
 */
class StreamedDownloadSpec extends SidewalkSpec with GuiceOneAppPerSuite {

  override def fakeApplication(): Application =
    GuiceApplicationBuilder().disable[modules.ActorModule].build()

  given mat: Materializer    = app.materializer
  given ec: ExecutionContext = app.actorSystem.dispatcher

  private case class Row(id: Int) extends StreamingApiType {
    def toJson: JsValue  = Json.obj("id" -> id)
    def toCsvRow: String = id.toString
  }

  /** The smallest controller that can call the protected helpers. */
  private class Probe extends BaseApiController(app.injector.instanceOf[CustomControllerComponents]) {
    def csv(rows: Source[Row, ?])(using RequestHeader): Future[Result]     = outputCSV(rows, "id", None, "rows.csv")
    def geoJson(rows: Source[Row, ?])(using RequestHeader): Future[Result] = outputGeoJSON(rows, None, "rows.geojson")
    def json(rows: Source[Row, ?])(using RequestHeader): Future[Result]    = outputJSON(rows, Some(true), "rows.json")
  }

  /** Each format's helper, with the document it sends for rows 1 to `n`. */
  private val formats: Seq[(String, (Probe, Source[Row, ?]) => RequestHeader ?=> Future[Result], Int => String)] = Seq(
    ("CSV", (p, rows) => p.csv(rows), n => (1 to n).mkString("id\n", "\n", "\n")),
    (
      "GeoJSON",
      (p, rows) => p.geoJson(rows),
      n => (1 to n).map(i => s"""{"id":$i}""").mkString("""{"type":"FeatureCollection","features":[""", ",", "]}")
    ),
    ("JSON", (p, rows) => p.json(rows), n => (1 to n).map(i => s"""{"id":$i}""").mkString("[", ",", "]"))
  )

  private def rows(n: Int): Source[Row, ?] = Source(1 to n).map(Row(_))

  for ((format, output, expected) <- formats) {
    s"A streamed $format download" should {
      "fail before answering when the query is refused, so the error handler can answer with its busy 503" in {
        given RequestHeader = FakeRequest("GET", "/v3/api/rows")
        val refused         = Source.failed[Row](RejectedExecutionException("queue full"))
        Await.result(output(Probe(), refused).failed, 10.seconds) mustBe a[RejectedExecutionException]
      }

      "send every row in one unchanged document, joined into a few large chunks" in {
        given RequestHeader = FakeRequest("GET", "/v3/api/rows")
        val result          = Await.result(output(Probe(), rows(20000)), 10.seconds)
        val chunks          = Await.result(result.body.dataStream.runWith(Sink.seq), 10.seconds)
        chunks.reduce(_ ++ _).utf8String mustBe expected(20000)
        // Unjoined, this is one chunk per row and per separator, which gzip compresses far worse.
        chunks.size must be < 10
      }

      "send the same empty document as a query with no rows always has" in {
        given RequestHeader = FakeRequest("GET", "/v3/api/rows")
        contentAsString(output(Probe(), rows(0))) mustBe expected(0)
      }

      "answer a HEAD with the download's headers without running the query" in {
        given RequestHeader = FakeRequest("HEAD", "/v3/api/rows")
        val queried         = AtomicBoolean(false)
        val watched         = Source.lazySource(() => { queried.set(true); rows(5) })
        val result          = output(Probe(), watched)
        header(CONTENT_DISPOSITION, result).value must include("rows.")
        contentType(result) mustBe defined
        contentAsString(result) mustBe empty
        queried.get mustBe false
      }
    }
  }
}
