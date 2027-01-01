package models.label

import models.utils.MyPostgresProfile.api.given
import org.scalatestplus.play.guice.GuiceOneAppPerSuite
import play.api.Application
import play.api.inject.guice.GuiceApplicationBuilder
import util.{RolledBackDb, SidewalkSpec}

/**
 * Pins the tag cards in `conf/label-cards/` to the `tag` table (#6125). Cards are keyed on label type + tag name, so a
 * tag added, renamed or misspelled on either side would otherwise leave a tag with no card, or a card nobody is served.
 */
class LabelCardDbSpec extends SidewalkSpec with GuiceOneAppPerSuite with RolledBackDb {

  override def fakeApplication(): Application =
    GuiceApplicationBuilder().disable[modules.ActorModule].build()

  private lazy val tagRows: Set[(LabelType, String)] =
    run(sql"SELECT label_type::text, tag FROM tag".as[(String, String)])
      .map((lt, t) => LabelType.withName(lt) -> t)
      .toSet

  private lazy val tagCards: Seq[LabelCard] = LabelCardCatalog.cards.filter(_.kind == LabelCardKind.ForTag)

  "Every row in tag" should {
    "have a card, or be listed in its label type's tags_without_card" in {
      val withCard: Set[(LabelType, String)]    = tagCards.map(c => c.labelType -> c.tag.get).toSet
      val withoutCard: Set[(LabelType, String)] =
        LabelCardCatalog.files.flatMap(f => f.tagsWithoutCard.map(f.labelType -> _)).toSet
      (tagRows diff withCard diff withoutCard) mustBe empty
    }
  }

  "tags_without_card" should {
    "name only tags that exist, and none that also has a card" in {
      LabelCardCatalog.files.foreach { f =>
        f.tagsWithoutCard.foreach { t =>
          withClue(s"${f.labelType}/$t: ") {
            tagRows must contain(f.labelType -> t)
            tagCards.exists(c => c.labelType == f.labelType && c.tag.contains(t)) mustBe false
          }
        }
      }
    }
  }

  "Every tag card" should {
    "match a row in tag, or be marked awaiting_tag" in {
      tagCards.filterNot(_.awaitingTag).foreach { c =>
        withClue(s"${c.key}: ") { tagRows must contain(c.labelType -> c.tag.get) }
      }
    }

    "drop awaiting_tag in the change that adds its tag" in {
      tagCards.filter(_.awaitingTag).foreach { c =>
        withClue(s"${c.key} is marked awaiting_tag, but its tag now exists: ") {
          tagRows must not contain (c.labelType -> c.tag.get)
        }
      }
    }
  }
}
