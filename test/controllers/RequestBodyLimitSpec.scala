package controllers

import org.scalatestplus.play.guice.GuiceOneAppPerSuite
import play.api.{Application, Configuration}
import play.api.inject.guice.GuiceApplicationBuilder
import play.api.mvc.{Cookie, Result}
import play.api.test.CSRFTokenHelper.*
import play.api.test.FakeRequest
import play.api.test.Helpers.*
import util.{AnonSession, SidewalkSpec}

import scala.concurrent.Future

/**
 * How much of a request body the server will read, and for whom.
 *
 * Play buffers and parses a body before the action runs, so before any session or key is checked. The global limit
 * is therefore small, and each route that needs more declares its own limit and makes its parser wait for a session
 * (`signedInFirst`) or the internal API key (`internalKeyJson`). These tests pin both halves: the sizes, and that a
 * caller with neither credential is turned away with the same answer whatever it sent.
 *
 * Every status is exact. A body the limit lets through is valid JSON that the action then refuses as malformed, so a
 * 400 here means "parsed", a 413 "too large to read", and a 401 "not read at all". The first block pins the order
 * itself, with a body that isn't JSON: read before the credential is checked, it would be a 400.
 *
 * The 413s come from the `Content-Length` check, which runs before any of the body is read: Play's test helpers
 * always send the header, as browsers do. A chunked body over the limit is cut off by the same parser as it
 * streams, which these don't exercise.
 */
class RequestBodyLimitSpec extends SidewalkSpec with AnonSession with GuiceOneAppPerSuite {

  private val internalApiKey = "test-internal-api-key"

  override def fakeApplication(): Application =
    GuiceApplicationBuilder()
      .disable[modules.ActorModule]
      .configure(
        "rate-limit.anon-signup.enabled" -> false,
        "internal-api-key"               -> internalApiKey
      )
      .build()

  private val KiB = 1024
  private val MiB = 1024 * 1024

  /** Valid JSON of about `bytes` bytes that no action accepts: an object with one long string. */
  private def jsonOfSize(bytes: Int): String = s"""{"pad":"${"a" * (bytes - 10)}"}"""

  /** Posts a raw JSON body, so its size on the wire is exactly the string's. */
  private def post(
      path: String,
      body: String,
      session: Seq[Cookie] = Seq.empty,
      bearer: Option[String] = None
  ): Future[Result] = {
    val headers = Seq(CONTENT_TYPE -> "application/json") ++ bearer.map(key => AUTHORIZATION -> s"Bearer $key")
    route(app, FakeRequest(POST, path).withCookies(session*).withHeaders(headers*).withBody(body).withCSRFToken).get
  }

  /** Not JSON. A parser that reads it answers 400 by itself, whoever sent it. */
  private val notJson = "{" + "x" * 1024

  "A route with a large body limit" should {
    // Size can't tell a parser that waits for the credential from one that doesn't: under the limit both answer
    // 401, one from the parser and one from the action. A body that isn't JSON can, since reading it is a 400.
    // Each route's status is collected before any is asserted, so a failure names every route that read the body.
    "401 a caller with no session before reading the body, so a body that isn't JSON is never a 400" in {
      val routes = Seq("/task", "/validationTask", "/saveImage")
      routes.map(path => path -> status(post(path, notJson))) mustBe routes.map(_ -> UNAUTHORIZED)
    }

    "401 a caller without the internal key before reading the body, so a body that isn't JSON is never a 400" in {
      val routes = Seq("/clusteringResults?regionId=1", "/ai/submitLabelsOnPano")
      routes.map(path => path -> status(post(path, notJson))) mustBe routes.map(_ -> UNAUTHORIZED)
      routes.map(path => path -> status(post(path, notJson, bearer = Some("wrong-key")))) mustBe
        routes.map(_ -> UNAUTHORIZED)
    }

    "read the body once the credential is there, and then say it isn't JSON" in {
      val session = freshAnonSession()
      Seq("/task", "/validationTask", "/saveImage").foreach { path =>
        withClue(path) { status(post(path, notJson, session)) mustBe BAD_REQUEST }
      }
      Seq("/clusteringResults?regionId=1", "/ai/submitLabelsOnPano").foreach { path =>
        withClue(path) { status(post(path, notJson, bearer = Some(internalApiKey))) mustBe BAD_REQUEST }
      }
    }
  }

  "The global body limit" should {
    "stay small, since it is what a caller with no session can make the server buffer" in {
      val config = app.injector.instanceOf[Configuration]
      config.underlying.getBytes("play.http.parser.maxMemoryBuffer").longValue must be <= MiB.toLong
      config.underlying.getBytes("play.http.parser.maxDiskBuffer").longValue must be <= (2 * MiB).toLong
    }

    "413 a 600 KB body on a route with no limit of its own, session or not" in {
      status(post("/label/labels", jsonOfSize(600 * KiB))) mustBe REQUEST_ENTITY_TOO_LARGE
      status(post("/label/labels", jsonOfSize(600 * KiB), freshAnonSession())) mustBe REQUEST_ENTITY_TOO_LARGE
    }

    "still read a 400 KB body on such a route" in {
      status(post("/label/labels", jsonOfSize(400 * KiB))) mustBe BAD_REQUEST
    }
  }

  "POST /task" should {
    "401 a caller with no session without reading its body, however large" in {
      status(post("/task", jsonOfSize(1 * KiB))) mustBe UNAUTHORIZED
      status(post("/task", jsonOfSize(1 * MiB))) mustBe UNAUTHORIZED
      // Over the route's limit: a 413 would mean the size was looked at before the session.
      status(post("/task", jsonOfSize(9 * MiB))) mustBe UNAUTHORIZED
    }

    "401 a made-up session cookie the same way" in {
      val cookieName = app.configuration.get[String]("silhouette.authenticator.cookieName")
      val forged     = Seq(Cookie(cookieName, "not-a-real-authenticator"))
      status(post("/task", jsonOfSize(9 * MiB), forged)) mustBe UNAUTHORIZED
    }

    "read a signed-in client's backlog of several MiB, which a stalled flush builds up" in {
      // Explore logs every mousemove and a POST can stall for a minute; a 413 here would reload the page after the
      // client had already dropped the batch's labels.
      val session = freshAnonSession()
      status(post("/task", jsonOfSize(1 * MiB), session)) mustBe BAD_REQUEST
      status(post("/task", jsonOfSize(5 * MiB), session)) mustBe BAD_REQUEST
    }

    "413 a signed-in client past 8 MiB" in {
      status(post("/task", jsonOfSize(8 * MiB + 64 * KiB), freshAnonSession())) mustBe REQUEST_ENTITY_TOO_LARGE
    }
  }

  "POST /validationTask" should {
    "401 a caller with no session without reading its body" in {
      status(post("/validationTask", jsonOfSize(2 * MiB))) mustBe UNAUTHORIZED
    }

    "read up to 1 MiB from a signed-in client and 413 beyond it" in {
      val session = freshAnonSession()
      status(post("/validationTask", jsonOfSize(900 * KiB), session)) mustBe BAD_REQUEST
      status(post("/validationTask", jsonOfSize(1 * MiB + 64 * KiB), session)) mustBe REQUEST_ENTITY_TOO_LARGE
    }
  }

  "POST /saveImage" should {
    "401 a caller with no session without reading its body" in {
      status(post("/saveImage", jsonOfSize(1 * MiB))) mustBe UNAUTHORIZED
      status(post("/saveImage", jsonOfSize(9 * MiB))) mustBe UNAUTHORIZED
    }

    "read up to 8 MiB from a signed-in client and 413 beyond it" in {
      val session = freshAnonSession()
      status(post("/saveImage", jsonOfSize(7 * MiB), session)) mustBe BAD_REQUEST
      status(post("/saveImage", jsonOfSize(8 * MiB + 64 * KiB), session)) mustBe REQUEST_ENTITY_TOO_LARGE
    }
  }

  "POST /clusteringResults" should {
    "401 a caller without the internal key before reading its body" in {
      status(post("/clusteringResults?regionId=1", jsonOfSize(1 * KiB))) mustBe UNAUTHORIZED
      status(post("/clusteringResults?regionId=1", jsonOfSize(2 * MiB), bearer = Some("wrong-key"))) mustBe UNAUTHORIZED
    }

    "read a large body from the clustering script, which holds the key" in {
      val resp = post("/clusteringResults?regionId=1", jsonOfSize(2 * MiB), bearer = Some(internalApiKey))
      status(resp) mustBe BAD_REQUEST
    }
  }

  "POST /ai/submitLabelsOnPano" should {
    "401 a caller without the internal key before reading its body" in {
      status(post("/ai/submitLabelsOnPano", jsonOfSize(1 * KiB))) mustBe UNAUTHORIZED
      status(post("/ai/submitLabelsOnPano", jsonOfSize(3 * MiB), bearer = Some("wrong-key"))) mustBe UNAUTHORIZED
    }

    "read up to 2 MiB from the auto-labeler, which holds the key, and 413 beyond it" in {
      val key = Some(internalApiKey)
      status(post("/ai/submitLabelsOnPano", jsonOfSize(1 * MiB), bearer = key)) mustBe BAD_REQUEST
      status(post("/ai/submitLabelsOnPano", jsonOfSize(2 * MiB + 64 * KiB), bearer = key)) mustBe
        REQUEST_ENTITY_TOO_LARGE
    }
  }
}
