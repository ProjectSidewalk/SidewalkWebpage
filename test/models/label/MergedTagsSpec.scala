package models.label

import util.SidewalkSpec

/** The aliases that keep a retired tag from being dropped as unknown when an old page or old history sends it. */
class MergedTagsSpec extends SidewalkSpec {

  "MergedTags.currentName" should {
    "map Crosswalk's three retired surface tags to bumpy/cracked surface (#4082)" in {
      Seq("broken surface", "uneven surface", "bumpy").foreach { old =>
        MergedTags.currentName(LabelType.Crosswalk, old) mustBe "bumpy/cracked surface"
      }
    }

    "leave every other tag as it is, SurfaceProblem's own bumpy included" in {
      MergedTags.currentName(LabelType.SurfaceProblem, "bumpy") mustBe "bumpy"
      MergedTags.currentName(LabelType.Obstacle, "uneven surface") mustBe "uneven surface"
      MergedTags.currentName(LabelType.Crosswalk, "paint fading") mustBe "paint fading"
      MergedTags.currentName(LabelType.Crosswalk, "bumpy/cracked surface") mustBe "bumpy/cracked surface"
    }
  }

  "MergedTags.currentId" should {
    "map the retired ids to the row that took them over, and leave others alone" in {
      MergedTags.currentId(46) mustBe 45
      MergedTags.currentId(52) mustBe 45
      MergedTags.currentId(45) mustBe 45
      MergedTags.currentId(13) mustBe 13
    }
  }
}
