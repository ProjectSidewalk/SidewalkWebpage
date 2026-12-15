package views

import util.SidewalkSpec

/** The label card's headings, which start at h1 where the card is the page and at h2 where a page hosts it (#6167). */
class LabelDetailViewSpec extends SidewalkSpec with ViewSpecFixtures {

  /** The card's heading levels in order: title, five sections, admin section. */
  private def headingLevels(pageTitle: Option[String]): Seq[Int] =
    """<h(\d) class="label-detail__(?:title|col-title|flag-title)""".r
      .findAllMatchIn(views.html.common.labelDetail(admin = true, pageTitle = pageTitle).body)
      .map(_.group(1).toInt)
      .toSeq

  "The label card" should {
    "step its headings down from the title without skipping a level" in {
      headingLevels(pageTitle = Some("Curb Ramp")) mustBe Seq(1, 2, 2, 2, 2, 2, 3)
      headingLevels(pageTitle = None) mustBe Seq(2, 3, 3, 3, 3, 3, 4)
    }

    "keep the comments heading focusable by script, where focus lands after a comment is deleted" in {
      views.html.common.labelDetail().body must include(
        """<h3 class="label-detail__col-title label-detail__comments-title" tabindex="-1">"""
      )
    }
  }
}
