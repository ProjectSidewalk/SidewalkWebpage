package service

import models.label.{AiImageSource, LabelAiAssessment, LabelType}
import models.validation.ValidationOption
import org.scalatest.OptionValues
import util.SidewalkSpec

import java.time.OffsetDateTime

/** How a nightly AI run shares out its places, when it gives up, and when it counts as failed. No database. */
class AiNightlyRunSpec extends SidewalkSpec with OptionValues {

  private val failed      = AiOutcome.Failed("AI API returned 503")
  private val unreachable = AiOutcome.Unreachable("connection refused")
  private val excluded    = AiOutcome.Excluded("Failed to fetch panorama")

  private val answered = AiOutcome.Answered(
    LabelAiAssessment(
      labelAiAssessmentId = 0, labelId = 1, labelType = LabelType.CurbRamp, validationResult = ValidationOption.Agree,
      validationAccuracy = 0.95, validationConfidence = 0.9, tags = None, tagsNotPresent = None, tagsConfidence = None,
      apiVersion = "spec", validatorModelId = "spec", validatorTrainingDate = OffsetDateTime.now,
      validatorRevision = None, taggerModelId = None, taggerTrainingDate = None, taggerRevision = None,
      timestamp = OffsetDateTime.now, labelValidationId = None, aiImageSource = AiImageSource.Cache
    )
  )

  /** A run in which each outcome happened to a label that had not failed before. */
  private def runOf(outcomes: AiOutcome*): AiNightlyRun =
    outcomes.foldLeft(AiNightlyRun())((run, outcome) => run.add(outcome, fresh = true))

  "AiNightlyRun.failure" should {
    "fail a night on which every label failed, with the counts and the first error" in {
      val message = runOf(Seq.fill(799)(failed) :+ AiOutcome.Failed("another")*).failure.value
      message must include("0 of 800 labels assessed")
      message must include("AI API returned 503")
      message must not include "another"
    }

    "fail a night on which no label got an answer, even if all had failed before" in {
      AiNightlyRun().add(unreachable, fresh = false).failure mustBe defined
    }

    "fail a night on which 20 labels were shut out for good and none assessed, and say so" in {
      runOf(Seq.fill(19)(excluded)*).failure mustBe None
      val message = runOf(Seq.fill(20)(excluded)*).failure.value
      message must include("0 of 20 labels assessed")
      message must include("20 labels were shut out for good")
      message must not include "First error"
      runOf(Seq.fill(800)(excluded) :+ answered*).failure mustBe None
      runOf(Seq.fill(19)(excluded) :+ failed*).failure.value must not include "shut out for good"
    }

    "not fail a night with nothing to do, only a few shut-out labels, or some assessed" in {
      AiNightlyRun().failure mustBe None
      runOf(excluded, excluded).failure mustBe None
      AiNightlyRun(answered = 5, failed = 795, freshFailed = 795).failure mustBe None
      AiNightlyRun(answered = 5, unreachable = 20).failure mustBe None
    }

    "not fail a night on which only labels known to fail failed again" in {
      AiNightlyRun().add(failed, fresh = false).failure mustBe None
      AiNightlyRun().add(failed, fresh = false).add(failed, fresh = true).failure mustBe defined
    }
  }

  "AiNightlyRun.shouldStop" should {
    "give up after 20 labels in a row without an answer, and not before" in {
      runOf(Seq.fill(19)(unreachable)*).shouldStop mustBe false
      runOf(Seq.fill(20)(unreachable)*).shouldStop mustBe true
    }

    "start counting again after any answer from the AI server" in {
      Seq(failed, excluded, answered).foreach { answer =>
        runOf((Seq.fill(19)(unreachable) :+ answer) ++ Seq.fill(19)(unreachable)*).shouldStop mustBe false
      }
      runOf(Seq.fill(800)(failed)*).shouldStop mustBe false
    }
  }

  "AiService.nightlyBatch" should {
    "keep a tenth of the places for labels that failed before, and at least one" in {
      val (fresh, retries) = AiService.nightlyBatch(1 to 1000, 2001 to 3000, 800)
      fresh mustBe (1 to 720)
      retries mustBe (2001 to 2080)
      AiService.nightlyBatch(1 to 5, 11 to 15, 2) mustBe ((Seq(1), Seq(11)))
    }

    "give places one group can't fill to the other" in {
      AiService.nightlyBatch(1 to 30, Seq(99), 20) mustBe ((1 to 19, Seq(99)))
      AiService.nightlyBatch(1 to 30, Seq.empty, 20) mustBe ((1 to 20, Seq.empty))
      AiService.nightlyBatch(1 to 3, 11 to 40, 20) mustBe ((1 to 3, 11 to 27))
      AiService.nightlyBatch(Seq.empty, 11 to 40, 20) mustBe ((Seq.empty, 11 to 30))
    }
  }
}
