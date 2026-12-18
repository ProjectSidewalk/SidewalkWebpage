package service

import models.label.LabelType
import models.pano.PanoSource
import org.scalatest.funsuite.AnyFunSuite
import org.scalatest.matchers.should.Matchers

/**
 * Which frame a label's pixel is sent in, and whether the rig pose goes with it (#5852): GSV clicks are levelled and
 * corrected by the API; Mapillary clicks are already image pixels and must never be corrected.
 */
class AiPoseFieldsSpec extends AnyFunSuite with Matchers {

  test("a GSV label is sent levelled, with its rig pose") {
    AiService.poseFields(PanoSource.Gsv, Some(2.5), Some(-1.0)) shouldBe
      Map("coord_frame" -> "level", "camera_pitch" -> "2.5", "camera_roll" -> "-1.0")
  }

  test("a GSV pose that the API would reject is dropped, not sent") {
    AiService.poseFields(PanoSource.Gsv, Some(Double.NaN), Some(31.0)) shouldBe Map("coord_frame" -> "level")
    AiService.poseFields(PanoSource.Gsv, Some(Double.PositiveInfinity), None) shouldBe Map("coord_frame" -> "level")
    AiService.poseFields(PanoSource.Gsv, None, None) shouldBe Map("coord_frame" -> "level")
  }

  test("a Mapillary label is sent in the rig frame with no pose, whatever pose is stored") {
    AiService.poseFields(PanoSource.Mapillary, Some(12.0), Some(3.0)) shouldBe Map("coord_frame" -> "rig")
    AiService.poseFields(PanoSource.Mapillary, None, None) shouldBe Map("coord_frame" -> "rig")
  }

  test("only GSV and Mapillary labels are sent to the AI") {
    PanoSource.aiValidatableSources shouldBe Set(PanoSource.Gsv, PanoSource.Mapillary)
  }

  test("SurfaceProblem is held back on Mapillary; every other AI type goes to the AI on both sources") {
    PanoSource.aiValidates(PanoSource.Mapillary, LabelType.SurfaceProblem) shouldBe false
    PanoSource.aiValidates(PanoSource.Gsv, LabelType.SurfaceProblem) shouldBe true
    for {
      t <- LabelType.aiLabelTypes - LabelType.SurfaceProblem
      s <- Seq(PanoSource.Gsv, PanoSource.Mapillary)
    }
      PanoSource.aiValidates(s, t) shouldBe true
    PanoSource.aiValidates(PanoSource.Panoramax, LabelType.CurbRamp) shouldBe false
    PanoSource.aiValidates(PanoSource.Gsv, LabelType.NoSidewalk) shouldBe false
  }
}
