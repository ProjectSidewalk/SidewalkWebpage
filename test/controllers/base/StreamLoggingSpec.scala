package controllers.base

import org.apache.pekko.stream.Materializer
import org.apache.pekko.stream.scaladsl.{Sink, Source}
import org.scalatest.Assertion
import org.scalatest.concurrent.Eventually
import org.scalatest.time.{Seconds, Span}
import org.scalatestplus.play.guice.GuiceOneAppPerSuite
import play.api.Application
import play.api.inject.guice.GuiceApplicationBuilder
import play.api.libs.json.{JsObject, JsValue, Json}
import play.api.mvc.Result
import util.{LogCapture, SidewalkSpec}

import java.util.concurrent.RejectedExecutionException
import scala.concurrent.{Await, ExecutionContext, Future}
import scala.concurrent.duration.DurationInt

/**
 * Pins what a streamed response logs when it ends early: to Pekko a client that stops reading looks like a normal
 * finish, so telling the two apart is deliberate work (#4161).
 */
class StreamLoggingSpec extends SidewalkSpec with GuiceOneAppPerSuite with Eventually {

  override def fakeApplication(): Application =
    GuiceApplicationBuilder().disable[modules.ActorModule].build()

  given mat: Materializer    = app.materializer
  given ec: ExecutionContext = app.actorSystem.dispatcher

  /** The smallest controller that can call the protected helper. */
  private class Probe extends CustomBaseController(app.injector.instanceOf[CustomControllerComponents]) {
    def body(rows: Source[String, ?]): Source[String, ?] = Source.futureSource(streamInBlocks(rows, "probe")(identity))
    def stream(features: Source[JsObject, ?]): Future[Result] = streamGeoJson(features, "probe")
  }

  // 5,000 rows of 100 chars fill several 64 KB blocks, so a reader can leave partway through.
  private val rows: Source[String, ?] = Source(1 to 5000).map(i => f"$i%0100d")

  /** Runs `body` with the probe's log captured, then retries `check` on it: the logging runs on another thread. */
  private def logged(body: Probe => Any)(check: Seq[String] => Assertion): Unit =
    LogCapture.capturing(classOf[Probe].getName) { messages =>
      body(Probe())
      val _ = eventually(timeout(Span(5, Seconds)))(check(messages()))
    }

  "streamInBlocks" should {
    "log nothing for a full send, and the rows read for a cut-off" in {
      // One capture for both, so the cut-off's message proves the logging had time to run for the full send too.
      logged { p =>
        Await.result(p.body(rows).runWith(Sink.ignore), 10.seconds)
        Await.result(p.body(rows).take(1).runWith(Sink.ignore), 10.seconds)
      } { messages =>
        messages must have size 1
        messages.head must include("cut off")
        val rowsRead = "with (\\d+) rows read".r.findFirstMatchIn(messages.head).value.group(1).toInt
        rowsRead must (be > 0 and be < 5000)
      }
    }

    "log an error when the source fails after the response has started" in {
      // Lazy, so it fails after the rows: a plain `concat` fails at once, before there is a response to cut short.
      val broken = rows.concatLazy(Source.lazySource(() => Source.failed[String](RuntimeException("db went away"))))
      logged(p => Await.ready(p.body(broken).runWith(Sink.ignore), 10.seconds)) { messages =>
        messages must have size 1
        messages.head must include("failed mid-flight")
      }
    }
  }

  "streamGeoJson" should {
    "fail before answering when the query is refused, so the error handler can answer with its busy 503" in {
      val refused = Source.failed[JsObject](RejectedExecutionException("queue full"))
      Await.result(Probe().stream(refused).failed, 10.seconds) mustBe a[RejectedExecutionException]
    }

    "send every feature in one FeatureCollection, joined into a few large chunks" in {
      val features = Source(1 to 5000).map(i => Json.obj("type" -> "Feature", "id" -> i))
      val result   = Await.result(Probe().stream(features), 10.seconds)
      val chunks   = Await.result(result.body.dataStream.runWith(Sink.seq), 10.seconds)
      (Json.parse(chunks.reduce(_ ++ _).utf8String) \ "features").as[Seq[JsValue]] must have size 5000
      // Unjoined, this is one chunk per feature and per comma, which gzip compresses far worse.
      chunks.size must be < 10
    }

    "send an empty FeatureCollection when there are no rows" in {
      val result = Await.result(Probe().stream(Source.empty[JsObject]), 10.seconds)
      val body   = Await.result(result.body.dataStream.runWith(Sink.seq), 10.seconds).reduce(_ ++ _).utf8String
      (Json.parse(body) \ "features").as[Seq[JsValue]] mustBe empty
    }
  }
}
