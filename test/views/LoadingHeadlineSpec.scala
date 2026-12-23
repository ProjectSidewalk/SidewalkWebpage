package views

import org.scalatest.funsuite.AnyFunSuite
import org.scalatest.matchers.should.Matchers

import scala.io.Source
import scala.util.Using

/** The start-up overlay's random headings (#6244). A key missing from a language would show raw, unnoticed. */
class LoadingHeadlineSpec extends AnyFunSuite with Matchers {

  /** @return The headings in one language's message file, as key -> raw message. */
  private def headlines(language: String): Map[String, String] =
    Using.resource(Source.fromFile(s"conf/messages/messages.$language", "UTF-8")) {
      _.getLines().filter(_.startsWith("loading.headline.")).map(_.split(" = ", 2)).map(kv => kv(0) -> kv(1)).toMap
    }

  for (language <- Seq("en", "es", "nl", "de", "pt-BR", "zh-TW", "fr")) {
    test(s"$language has a message for every heading in the pool and no others, each different") {
      headlines(language).keys should contain theSameElementsAs ViewHelpers.LoadingHeadlines
      headlines(language).values.toSeq.distinct should have size ViewHelpers.LoadingHeadlines.size
    }
  }

  test("en-NZ overrides only headings in the pool") {
    ViewHelpers.LoadingHeadlines should contain allElementsOf headlines("en-NZ").keys
  }

  test("every apostrophe is doubled, since MessageFormat drops a single one") {
    for {
      language    <- Seq("en", "en-NZ", "es", "nl", "de", "pt-BR", "zh-TW", "fr")
      (key, text) <- headlines(language)
    }
      withClue(s"$language $key: ")(text.replace("''", "") should not include "'")
  }

  test("repeated page loads get different headings, all from the pool") {
    val picks = Seq.fill(200)(ViewHelpers.randomLoadingHeadline()).toSet
    picks.size should be > 1
    ViewHelpers.LoadingHeadlines should contain allElementsOf picks
  }
}
