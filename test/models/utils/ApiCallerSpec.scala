package models.utils

import org.scalatest.funsuite.AnyFunSuite
import org.scalatest.matchers.should.Matchers
import play.api.test.FakeRequest

/** Pure (no DB, no app boot) tests for reading who made an API request off its headers (#5533). */
class ApiCallerSpec extends AnyFunSuite with Matchers {

  private def callerWith(headers: (String, String)*): ApiCaller =
    ApiCaller.from(FakeRequest("GET", "/v3/api/labelTypes").withHeaders(headers*))

  test("a browser's own page is read from its fetch headers") {
    val caller =
      callerWith("User-Agent" -> "Mozilla/5.0", "Sec-Fetch-Site" -> "same-origin", "Sec-Fetch-Mode" -> "cors")
    caller shouldBe ApiCaller("Mozilla/5.0", Some(FetchSite.SameOrigin), Some(FetchMode.Cors), None)
  }

  test("a script sends no fetch headers, and no user agent is stored as empty") {
    callerWith("User-Agent" -> "python-requests/2.31") shouldBe ApiCaller("python-requests/2.31", None, None, None)
    callerWith() shouldBe ApiCaller("", None, None, None)
  }

  test("every value a browser can send is known") {
    Seq("same-origin", "same-site", "cross-site", "none").foreach { site =>
      callerWith("Sec-Fetch-Site" -> site).fetchSite.map(_.name) shouldBe Some(site)
    }
    Seq("cors", "navigate", "no-cors", "same-origin", "websocket").foreach { mode =>
      callerWith("Sec-Fetch-Mode" -> mode).fetchMode.map(_.name) shouldBe Some(mode)
    }
  }

  test("a made-up header value is dropped, since the columns only take known ones") {
    val caller = callerWith("Sec-Fetch-Site" -> "my-own-site", "Sec-Fetch-Mode" -> "'; DROP TABLE label")
    caller.fetchSite shouldBe None
    caller.fetchMode shouldBe None
  }

  test("an over-long user agent is trimmed to what the column holds") {
    callerWith("User-Agent" -> ("a" * 2000)).userAgent should have length ApiCaller.MaxUserAgentLength
  }

  test("the calling page's host comes from the Origin header, without scheme or port") {
    callerWith("Origin" -> "https://Maps.Example.org:8443").originHost shouldBe Some("maps.example.org")
    callerWith("Origin" -> "http://localhost:9000").originHost shouldBe Some("localhost")
  }

  test("an Origin with no usable host is left out") {
    callerWith("Origin" -> "null").originHost shouldBe None
    callerWith("Origin" -> "not a url").originHost shouldBe None
    callerWith("Origin" -> s"https://${"a" * 300}.org").originHost shouldBe None
  }
}
