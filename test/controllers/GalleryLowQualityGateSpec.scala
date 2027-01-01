package controllers

import models.user.{Role, SidewalkUserWithRole}
import util.SidewalkSpec

/**
 * The gate on Gallery's `includeLowQuality` override (#6105), with no app and no database: only an admin who asked,
 * with `true` in any case, gets low-quality contributors' labels. The page request and the card request both go
 * through these two functions, so this is the pin for "a non-admin's `includeLowQuality` is ignored".
 */
class GalleryLowQualityGateSpec extends SidewalkSpec {

  private def user(role: Role): Option[SidewalkUserWithRole] =
    Some(
      SidewalkUserWithRole("some-user-id", "someone", "someone@example.test", role, communityService = false,
        infra3dAccess = false, measurementSystem = None)
    )

  private def honored(user: Option[SidewalkUserWithRole], raw: String): Boolean =
    GalleryController.honorIncludeLowQuality(user, GalleryController.parseIncludeLowQuality(raw))

  "honorIncludeLowQuality" should {
    "honor true, in any case, for an admin" in {
      honored(user(Role.Administrator), "true") mustBe true
      honored(user(Role.Administrator), "TRUE") mustBe true
      honored(user(Role.Owner), " true ") mustBe true
    }

    "ignore anything but true, even from an admin" in {
      honored(user(Role.Administrator), "yes") mustBe false
      honored(user(Role.Administrator), "") mustBe false
    }

    "ignore the request from anyone who isn't an admin" in {
      for (raw <- Seq("true", "TRUE", "yes", "")) {
        honored(None, raw) mustBe false
        honored(user(Role.Registered), raw) mustBe false
        honored(user(Role.Researcher), raw) mustBe false
      }
    }
  }
}
