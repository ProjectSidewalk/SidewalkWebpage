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

  "currentImageryDistance" should {
    "be the explored length less the part on replaced imagery" in {
      region(total = 10000, audited = 2600).currentImageryDistance(2200) mustBe 400.0
      region(total = 10000, audited = 2600).currentImageryDistance(0) mustBe 2600.0
    }

    "stay within 0 and the explored length when the two were computed a moment apart" in {
      region(total = 10000, audited = 2600).currentImageryDistance(2700) mustBe 0.0
      region(total = 10000, audited = 2600).currentImageryDistance(-50) mustBe 2600.0
    }
  }

  "currentImageryPercent" should {
    "round the share explored on current imagery by the same rule as the explored percent" in {
      region(total = 97600, audited = 25400).currentImageryPercent(21600) mustBe 4
      region(total = 97600, audited = 25400).exploredPercent mustBe 26
    }

    "equal the explored percent when no imagery was replaced" in {
      for (audited <- Seq(0.0, 644.0, 989.0, 995.0, 1000.0)) {
        val completion = region(total = 1000, audited = audited)
        completion.currentImageryPercent(0) mustBe completion.exploredPercent
      }
    }

    "never read 100 for an explored region with blocks on replaced imagery" in {
      val explored = region(total = 100000, audited = 100000)
      explored.exploredPercent mustBe 100
      explored.currentImageryPercent(450) mustBe 99
      explored.currentImageryPercent(100000) mustBe 0
    }

    "read 100 when what is on replaced imagery is under the tolerance" in {
      region(total = 10000, audited = 10000).currentImageryPercent(9.5) mustBe 100
      region(total = 10000, audited = 10000).currentImageryPercent(10) mustBe 99
    }

    "never read above the explored percent" in {
      for {
        audited  <- Seq(0.0, 250.0, 9894.0, 9950.0, 9991.0, 10000.0, 10200.0)
        outdated <- Seq(0.0, 5.0, 12.0, 400.0, 20000.0)
      } {
        val completion = region(total = 10000, audited = audited)
        completion.currentImageryPercent(outdated) must be <= completion.exploredPercent
      }
    }

    "read 100 for a region with no streets" in {
      region(total = 0, audited = 0).currentImageryPercent(0) mustBe 100
    }
  }

  "needsCurrentImagery" should {
    "agree with the percent shown: done exactly when it reads 100" in {
      for {
        audited  <- Seq(0.0, 9950.0, 9991.0, 10000.0)
        outdated <- Seq(0.0, 5.0, 10.0, 400.0)
      } {
        val completion = region(total = 10000, audited = audited)
        completion.needsCurrentImagery(outdated) mustBe (completion.currentImageryPercent(outdated) < 100)
      }
    }

    "be true wherever streets are left to explore at all" in {
      region(total = 10000, audited = 5000).needsCurrentImagery(0) mustBe true
    }

    "be false for a region with no streets" in {
      region(total = 0, audited = 0).needsCurrentImagery(0) mustBe false
    }
  }
}
