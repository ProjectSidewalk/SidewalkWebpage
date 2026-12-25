package actor

import models.street.StreetPriorityRecalc
import play.api.libs.json.{JsNull, Json}
import service.CropService.CropRunResult
import service.{
  AiNightlyRun,
  ClusteringResults,
  CropSizingRule,
  IntersectionRebuildResult,
  OsmWayRefreshResult,
  SidewalkPresenceRebuildResult,
  StreetGradientStaleness
}
import util.SidewalkSpec

/**
 * The wire shape of the run details each multi-trigger job records (#5044).
 *
 * Every job's `details` object has one definition that the nightly actor and the admin hand-trigger both pass to
 * `JobRunService.record`, which is what keeps the two triggers recording the same job the same way. The cost of that
 * is that [[controllers.AdminJobTriggerSpec]] compares a recorded row against the very builder that wrote it, so a
 * renamed key passes there. These key names are read back out of `background_job_run.details` by key — as
 * `ImageryFreshnessReportService` does — so they are pinned here as literals, where a rename has to be deliberate.
 *
 * The two jobs whose details live on an imagery result are pinned by `ImageryPollOutcomeSpec` instead.
 *
 * Pure — no database, no application.
 */
class JobRunDetailsSpec extends SidewalkSpec {

  "the run details of a job with both a nightly and a hand trigger" should {
    "record user stats under the key its readers use" in {
      UserStatActor.runDetails(11) mustBe Json.obj("users_updated" -> 11)
    }

    "record funnel stats under the key its readers use" in {
      FunnelStatActor.runDetails(12) mustBe Json.obj("rows_written" -> 12)
    }

    "record the street gradient staleness counts under the keys the Health panel shows" in {
      StreetGradientStaleness(1204, 37).runDetails mustBe Json.obj("streets_unsampled" -> 1204, "streets_stale" -> 37)
    }

    "record the OSM way refresh under the key its readers use" in {
      OsmWayRefreshActor.runDetails(OsmWayRefreshResult(13, 2, 3, 1)) mustBe
        Json.obj("ways_refreshed" -> 13, "ways_missing" -> 2, "tags_recovered" -> 3, "tags_unrecoverable" -> 1)
    }

    "record clustering under the keys its readers use" in {
      ClusteringResults(labelCount = 14, clusterCount = 15).runDetails mustBe
        Json.obj("labels_clustered" -> 14, "clusters_created" -> 15)
    }

    "record the AI validations' every count" in {
      AiNightlyRun(answered = 50, excluded = 51, failed = 52, unreachable = 53, freshFailed = 5).runDetails mustBe
        Json.obj(
          "labels_attempted"     -> 206,
          "validations_returned" -> 50,
          "labels_excluded"      -> 51,
          "labels_failed"        -> 52,
          "labels_unreachable"   -> 53
        )
    }

    "record the intersection rebuild's every count" in {
      IntersectionRebuildResult(
        intersections = 30, inserted = 31, updated = 32, deleted = 33, clustersAttributed = 34
      ).runDetails mustBe Json.obj(
        "intersections"       -> 30,
        "inserted"            -> 31,
        "updated"             -> 32,
        "deleted"             -> 33,
        "clusters_attributed" -> 34
      )
    }

    "record the sidewalk presence rebuild's every count" in {
      SidewalkPresenceRebuildResult(faces = 40, inserted = 41, updated = 42, deleted = 43).runDetails mustBe
        Json.obj("faces" -> 40, "inserted" -> 41, "updated" -> 42, "deleted" -> 43)
    }

    "record crop generation's every count, and the rule that cut the store" in {
      CropRunResult(
        panosOpened = 20, panosWithoutBackup = 21, cropsWritten = 22, shiftedVertically = 23, outOfFrame = 24,
        dimsMismatch = 25, dimsUnverified = 26, provenanceExplore = 31, provenanceWindow = 32,
        provenanceUnresolved = 33, errors = 29
      ).runDetails mustBe Json.obj(
        "crop_rule_version"     -> CropSizingRule.Version,
        "panos_opened"          -> 20,
        "panos_without_backup"  -> 21,
        "crops_written"         -> 22,
        "shifted_vertically"    -> 23,
        "out_of_frame"          -> 24,
        "dims_mismatch"         -> 25,
        "dims_unverified"       -> 26,
        "provenance_explore"    -> 31,
        "provenance_window"     -> 32,
        "provenance_unresolved" -> 33,
        "errors"                -> 29
      )
    }

    "record the street-priority counts, with a null rebuild count where no rebuild ran" in {
      // The hand-trigger runs the recalculation alone. Null rather than 0 so a reader can tell the rebuild that
      // seeded no regions from the trigger that never rebuilt, and rather than a missing key so both triggers write
      // one shape.
      val recalc = StreetPriorityRecalc(streetsChanged = 17, streetsWithoutRow = 2)
      RecalculateStreetPriorityActor.runDetails(recalc, Some(16)) mustBe
        Json.obj("streets_changed" -> 17, "streets_without_row" -> 2, "regions_seeded" -> 16)
      RecalculateStreetPriorityActor.runDetails(recalc, None) mustBe
        Json.obj("streets_changed" -> 17, "streets_without_row" -> 2, "regions_seeded" -> JsNull)
    }
  }
}
