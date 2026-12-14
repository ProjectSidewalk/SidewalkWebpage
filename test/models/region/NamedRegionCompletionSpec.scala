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

    "read 100 for a region a stub of street short of its total" in {
      region(total = 10050, audited = 10048.1).exploredPercent mustBe 100
    }

    "never read 100 while blocks are left, however small their share" in {
      // 99.55% of 100 km rounds to 100, and leaves 450 m unexplored.
      region(total = 100000, audited = 99550).exploredPercent mustBe 99
      region(total = 1000, audited = 989).exploredPercent mustBe 99
    }

    "stay within 0 to 100 when the cached distances are out of range" in {
      region(total = 1000, audited = 1010).exploredPercent mustBe 100
      region(total = 1000, audited = -5).exploredPercent mustBe 0
      region(total = 1000, audited = -1e300).exploredPercent mustBe 0
      region(total = 1e-300, audited = 1e300).exploredPercent mustBe 100
    }

    "read 100 for a region with no streets" in {
      region(total = 0, audited = 0).exploredPercent mustBe 100
    }
  }

  "needsExploring" should {
    "be true from the tolerance up, and false under it" in {
      val tolerance = NamedRegionCompletion.DoneToleranceMeters
      region(total = 10050, audited = 10048.1).needsExploring mustBe false
      region(total = 10000, audited = 10000 - tolerance + 0.5).needsExploring mustBe false
      region(total = 10000, audited = 10000 - tolerance).needsExploring mustBe true
      region(total = 100000, audited = 99550).needsExploring mustBe true
    }

    "agree with the percent shown: done exactly when it reads 100" in {
      for (audited <- Seq(0.0, 250.0, 9894.0, 9950.0, 9989.0, 9990.0, 9991.0, 9999.0, 10000.0, 10200.0)) {
        val completion = region(total = 10000, audited = audited)
        completion.needsExploring mustBe (completion.exploredPercent < 100)
      }
    }

    "count a region with less street than the tolerance as unexplored until all of it is" in {
      region(total = 6, audited = 0).needsExploring mustBe true
      region(total = 6, audited = 0).exploredPercent mustBe 0
      region(total = 6, audited = 6).needsExploring mustBe false
    }

    "be false for a region with no streets" in {
      region(total = 0, audited = 0).needsExploring mustBe false
    }
  }
}
