package models.utils

import org.scalatest.funsuite.AnyFunSuite
import org.scalatest.matchers.should.Matchers

import java.util.Locale

/**
 * Pure (no DB, no app boot) tests for the short counts in AI captions (#6092). `test/js/statCaption.test.js` holds
 * the browser's half to the same table, so a caption reads the same whichever side filled it in.
 */
class CompactCountSpec extends AnyFunSuite with Matchers {

  private def written(language: String, counts: Int*): Seq[String] =
    counts.map(CompactCount.format(_, Locale.forLanguageTag(language)))

  test("English shortens from a thousand up, with a decimal only after a single digit") {
    written("en", 14, 942, 2907, 9418, 9960, 12962, 123421, 1234567) shouldBe
      Seq("14", "942", "2.9K", "9.4K", "10K", "13K", "123K", "1.2M")
  }

  test("a count that rounds up to the next unit is written in that unit") {
    written("en", 999499, 999500) shouldBe Seq("999K", "1M")
  }

  test("a count exactly halfway rounds up") {
    written("en", 1150, 1450, 9949, 9950, 12500, 1150000) shouldBe Seq("1.2K", "1.5K", "9.9K", "10K", "13K", "1.2M")
    written("zh-TW", 11500) shouldBe Seq("1.2萬")
    written("de", 1150000) shouldBe Seq("1,2 Mio.")
    written("es", 1150) shouldBe Seq("1,2 mil")
  }

  test("each language uses its own units and separators") {
    written("de", 2907, 123421, 1234567) shouldBe Seq("2.907", "123.421", "1,2 Mio.")
    written("es", 123421) shouldBe Seq("123 mil")
    written("fr", 123421) shouldBe Seq("123 k")
    written("nl", 123421) shouldBe Seq("123K")
    written("pt-BR", 123421) shouldBe Seq("123 mil")
    written("zh-TW", 2907, 12962, 123421) shouldBe Seq("2,907", "1.3萬", "12萬")
  }
}
