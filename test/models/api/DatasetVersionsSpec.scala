package models.api

import models.label.{LabelType, TagTable}
import org.scalatestplus.play.guice.GuiceOneAppPerSuite
import play.api.Application
import play.api.inject.guice.GuiceApplicationBuilder
import util.{RolledBackDb, SidewalkSpec}

import java.security.MessageDigest

/** Holds `DatasetVersions.taxonomy` to the label types and tags it numbers (#5055). */
class DatasetVersionsSpec extends SidewalkSpec with GuiceOneAppPerSuite with RolledBackDb {

  override def fakeApplication(): Application =
    GuiceApplicationBuilder().disable[modules.ActorModule].build()

  /**
   * Every taxonomy version released, oldest first, with the fingerprint of the label types and tags it numbered. A new
   * version is a new last line; an earlier line never changes, since data already went out under that number.
   */
  private val released: Seq[(String, String)] = Seq("1" -> "f5c237db1cfbff6c")

  /** A short hash of every label type and every (label type, tag) pair, whatever order the database returns them in. */
  private def fingerprint: String = {
    val tags  = run(app.injector.instanceOf[TagTable].selectAllTags).map(tag => s"${tag.labelType.name}|${tag.tag}")
    val names = (LabelType.values.map(_.name) ++ tags).sorted.mkString("\n")
    MessageDigest.getInstance("SHA-256").digest(names.getBytes("UTF-8")).take(8).map("%02x".format(_)).mkString
  }

  "DatasetVersions.taxonomy" should {
    "be bumped in the commit that adds, removes, or renames a label type or tag" in {
      withClue(
        "The label types or tags changed. Bump DatasetVersions.taxonomy, then add the new version and this " +
          "fingerprint as a new last line of `released` in DatasetVersionsSpec, leaving the earlier lines as they are: "
      ) {
        (DatasetVersions.taxonomy, fingerprint) mustBe released.last
      }
    }

    "never give two taxonomies one number, or one taxonomy two" in {
      released.map(_._1).distinct must have size released.size
      released.map(_._2).distinct must have size released.size
    }
  }
}
