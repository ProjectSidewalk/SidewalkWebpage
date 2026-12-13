package models.region

import util.SidewalkSpec

/** The two rates `/regions/completionRates` reports for a region (#6150). */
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

  "upToDateRate" should {
    "leave out the explored streets whose imagery was replaced" in {
      region(total = 2000, audited = 2000).upToDateRate(outdatedDistance = 1100) mustBe 0.45
    }

    "equal the explored rate where nothing needs a re-audit" in {
      val r = region(total = 2000, audited = 500)
      r.upToDateRate(outdatedDistance = 0) mustBe r.rate
    }

    "never go below zero when the two distances disagree" in {
      region(total = 2000, audited = 100).upToDateRate(outdatedDistance = 300) mustBe 0.0
    }

    "be 1 for a region with no streets" in {
      region(total = 0, audited = 0).upToDateRate(outdatedDistance = 0) mustBe 1.0
    }
  }
}
