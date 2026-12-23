package views

import util.SidewalkSpec

/** The shared filter sidebar's section headings, whose level each host page picks to fit its own outline (#5964). */
class FilterSidebarViewSpec extends SidewalkSpec with ViewSpecFixtures {

  /** The heading tags the sidebar renders at a level, in order. */
  private def headingTags(level: Int): Seq[String] = {
    val body =
      views.html.common.filterSidebar(headingLevel = level, sections = Seq("severity", "admin", "streets")).body
    // The admin section's heading is the shared admin-only block's (#6105), which follows the same level.
    """<(h\d)[^>]*class="(?:filter-sidebar|ps-admin-only)__heading[ "]""".r.findAllMatchIn(body).map(_.group(1)).toSeq
  }

  "The filter sidebar" should {
    "render every section heading at the level its host asks for" in {
      headingTags(2) mustBe Seq("h2", "h2", "h2")
      headingTags(3) mustBe Seq("h3", "h3", "h3")
    }

    "keep each heading's id, and its translation key on the words inside the fold button" in {
      val body = views.html.common.filterSidebar(headingLevel = 2).body
      body must include(
        """<h2 class="filter-sidebar__heading ps-disclosure__heading" id="filter-sidebar-severity-heading">"""
      )
      body must include("""<span class="filter-sidebar__heading-text" data-i18n="common:severity">""")
      body must include("""<span class="filter-sidebar__heading-text" data-i18n="labelmap:streets">Streets</span>""")
    }

    "make each section heading a button that names the body it folds, open by default (#6150)" in {
      val body = views.html.common.filterSidebar(headingLevel = 2).body
      for (section <- Seq("severity", "label-type", "label-validations", "streets")) {
        body must include(
          s"""aria-expanded="true" aria-controls="filter-sidebar-$section-body" data-section="$section""""
        )
        body must include(s"""id="filter-sidebar-$section-body"""")
      }
    }

    "offer the streets action that matches whether the streets start shown" in {
      def action(shown: Boolean): String =
        views.html.common.filterSidebar(headingLevel = 2, sections = Seq("streets"), streetsShownByDefault = shown).body
      action(true) must include("""data-section="streets" data-i18n="labelmap:deselect-all">Deselect all<""")
      action(false) must include("""data-section="streets" data-i18n="labelmap:select-all">Select all<""")
    }
  }
}
