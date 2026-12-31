package service

import models.pano.PanoSource
import org.scalatest.funsuite.AnyFunSuite
import org.scalatest.matchers.should.Matchers

/**
 * Only the AI server's own "no imagery" 502 may shut a label out of AI validation for good; a 502 from its proxy while
 * the server is down must leave the label for the next run. So must a pano the API can't download and that just isn't in
 * the scraped store (#5852).
 */
class AiPanoFetchFailedSpec extends AnyFunSuite with Matchers {

  test("the AI server's own no-imagery answer is recognized") {
    AiService.panoFetchFailed("""{"error": "Failed to fetch panorama"}""") shouldBe true
    AiService.panoFetchFailed("""{"error":"Failed to fetch panorama"}""" + "\n") shouldBe true
  }

  test("a proxy error page, an empty body or another error does not") {
    AiService.panoFetchFailed("<html><head><title>502 Proxy Error</title></head></html>") shouldBe false
    AiService.panoFetchFailed("") shouldBe false
    AiService.panoFetchFailed("""{"error": "Inference error: boom"}""") shouldBe false
    AiService.panoFetchFailed("""["Failed to fetch panorama"]""") shouldBe false
  }

  test("a proxy's error page means the AI server is down, whatever its body") {
    for {
      status <- Seq(502, 503, 504)
      body   <- Seq("<html><head><title>Proxy Error</title></head></html>", "", "502 Bad Gateway", "null", "502")
    } AiService.failedAnswer(status, body, "spec") shouldBe AiOutcome.Unreachable("spec")
  }

  test("any answer the AI server itself sends doesn't, with JSON kept as the reason") {
    for {
      status <- Seq(400, 413, 500, 502, 503)
      body = """{"error": "Panorama temporarily unavailable"}"""
    } AiService.failedAnswer(status, body, "spec") shouldBe AiOutcome.Failed(s"spec: $body")
    for (status <- Seq(200, 302, 404, 500))
      AiService.failedAnswer(status, "<!doctype html><title>Internal Server Error</title>", "spec") shouldBe
        AiOutcome.Failed("spec")
  }

  test("a GSV pano the API couldn't fetch is a permanent failure, whatever the existence check says") {
    for (imageExists <- Seq(Some(true), Some(false), None)) withClue(s"$imageExists: ") {
      AiService.fetchFailureIsPermanent(PanoSource.Gsv, imageExists) shouldBe true
    }
  }

  test("on every other source, only an image that is gone is a permanent failure") {
    for (source <- PanoSource.values if source != PanoSource.Gsv) withClue(s"$source: ") {
      AiService.fetchFailureIsPermanent(source, Some(true)) shouldBe false // The image still exists.
      AiService.fetchFailureIsPermanent(source, Some(false)) shouldBe true // The image is gone.
      AiService.fetchFailureIsPermanent(source, None) shouldBe false       // The provider couldn't tell.
    }
  }
}
