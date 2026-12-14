package models.region

import util.SidewalkSpec

/** What `/regions/completionRates` derives from a region's two distances (#6150). */
class NamedRegionCompletionSpec extends SidewalkSpec {

  private def region(total: Double, audited: Double) = NamedRegionCompletion(1, "Cedar Lane", total, audited)

  "rate" should {
    "be the explored share of the street distance" in {
      region(total = 2000, audited = 500).rate mustBe 0.25
    }

    "be 1 for a region with no streets" in {
      region(total = 0, audited = 0).rate mustBe 1.0
    }
  }

  "exploredPercent" should {
    "round the explored share to the nearest whole percent" in {
      region(total = 2000, audited = 500).exploredPercent mustBe 25
      region(total = 1000, audited = 644).exploredPercent mustBe 64
      region(total = 1000, audited = 646).exploredPercent mustBe 65
    }

    "read 100 for a region a few meters short of its total" in {
      region(total = 10050, audited = 10048.1).exploredPercent mustBe 100
    }

    "stay within 0 to 100 when the cached distances overshoot" in {
      region(total = 1000, audited = 1010).exploredPercent mustBe 100
      region(total = 1000, audited = -5).exploredPercent mustBe 0
    }
  }

  "needsExploring" should {
    "follow the percent shown, never the raw distances" in {
      region(total = 10050, audited = 10048.1).needsExploring mustBe false
      region(total = 1000, audited = 994).needsExploring mustBe true
      region(total = 1000, audited = 995).needsExploring mustBe false
    }

    "be false for a region with no streets" in {
      region(total = 0, audited = 0).needsExploring mustBe false
    }
  }
}
