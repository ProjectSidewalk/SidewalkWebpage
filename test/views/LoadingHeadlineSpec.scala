package views

import org.scalatest.funsuite.AnyFunSuite
import org.scalatest.matchers.should.Matchers

import scala.io.Source
import scala.util.Using

/** The start-up overlay's random headings (#6244): a key and its message live apart, so check they agree. */
class LoadingHeadlineSpec extends AnyFunSuite with Matchers {

  private val messageKeys: Seq[String] = Using.resource(Source.fromFile("conf/messages/messages.en", "UTF-8")) {
    _.getLines().filter(_.startsWith("loading.headline.")).map(_.takeWhile(_ != ' ')).toSeq
  }

  test("every heading in messages.en is in the pool, and every key in the pool has a message") {
    ViewHelpers.LoadingHeadlines should contain theSameElementsAs messageKeys
  }

  test("repeated page loads get different headings, all from the pool") {
    val picks = Seq.fill(200)(ViewHelpers.randomLoadingHeadline()).toSet
    picks.size should be > 1
    ViewHelpers.LoadingHeadlines should contain allElementsOf picks
  }
}
