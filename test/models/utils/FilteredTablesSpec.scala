package models.utils

import models.api.StreetFiltersForApi
import models.audit.AuditTaskTable
import models.label.LabelTable
import models.street.{StreetEdgePriorityTable, StreetEdgeTable}
import models.utils.MyPostgresProfile.api.*
import models.validation.LabelValidationTable
import org.scalatestplus.play.guice.GuiceOneAppPerSuite
import play.api.Application
import play.api.inject.guice.GuiceApplicationBuilder
import util.{RolledBackDb, SidewalkSpec, StreetFixtures}

/**
 * The shared "what counts" SQL (#5287, #5485) keeps exactly what its Slick twin keeps. Seeded cases are rolled back.
 * They borrow a mission and pano from an existing label, so they need a schema with labels (CI's comes from
 * `test/e2e/fixtures/ci-seed.sql`) and are skipped on one without.
 */
class FilteredTablesSpec extends SidewalkSpec with GuiceOneAppPerSuite with RolledBackDb with StreetFixtures {

  override def fakeApplication(): Application =
    GuiceApplicationBuilder().disable[modules.ActorModule].build()

  private lazy val labelTable: LabelTable           = app.injector.instanceOf[LabelTable]
  private lazy val streetEdgeTable: StreetEdgeTable = app.injector.instanceOf[StreetEdgeTable]
  private lazy val auditTaskTable: AuditTaskTable   = app.injector.instanceOf[AuditTaskTable]
  private lazy val streetEdgePriorityTable          = app.injector.instanceOf[StreetEdgePriorityTable]
  private lazy val labelValidationTable             = app.injector.instanceOf[LabelValidationTable]

  /** Up to 10 ids from each side that the other lacks, so a failure is readable. */
  private def differences(slick: Seq[Int], raw: Seq[Int]): (Seq[Int], Seq[Int]) = {
    val (slickSet, rawSet) = (slick.toSet, raw.toSet)
    ((slickSet -- rawSet).toSeq.sorted.take(10), (rawSet -- slickSet).toSeq.sorted.take(10))
  }

  "FilteredTables.streets" should {
    "keep exactly the streets StreetEdgeTable.streets keeps" in {
      val (slick, raw) = run(for {
        slick <- streetEdgeTable.streets.map(_.streetEdgeId).result
        raw   <- sql"SELECT street_edge_id FROM #${FilteredTables.streets()}".as[Int]
      } yield (slick, raw))

      differences(slick, raw) mustBe ((Seq.empty, Seq.empty))
    }

    "drop streets that aren't open, and the tutorial street" in {
      val (kept, open, noImagery, tutorial) = runRolledBack(for {
        open      <- insertStreet()
        noImagery <- insertStreet(status = "no_imagery")
        tutorial  <- sql"SELECT tutorial_street_edge_id FROM config".as[Int].head
        kept      <- sql"""SELECT street_edge_id FROM #${FilteredTables.streets()}
                           WHERE street_edge_id IN ($open, $noImagery, $tutorial)""".as[Int]
      } yield (kept, open, noImagery, tutorial))

      kept mustBe Seq(open)
    }
  }

  "FilteredTables.labels" should {
    "keep exactly the labels LabelTable.labels keeps" in {
      val (slick, raw) = run(for {
        slick <- labelTable.labels.map(_.labelId).result
        raw   <- sql"SELECT label_id FROM #${FilteredTables.labels()}".as[Int]
      } yield (slick, raw))

      differences(slick, raw) mustBe ((Seq.empty, Seq.empty))
      raw.size mustBe raw.distinct.size
    }
  }

  "FilteredTables.accuracyLabels" should {
    "keep exactly the labels LabelTable.labelsForAccuracy keeps" in {
      val (slick, raw) = run(for {
        slick <- labelTable.labelsForAccuracy.map(_.labelId).result
        raw   <- sql"SELECT label_id FROM #${FilteredTables.accuracyLabels}".as[Int]
      } yield (slick, raw))

      differences(slick, raw) mustBe ((Seq.empty, Seq.empty))
    }
  }

  "FilteredTables.completedAudits" should {
    "keep exactly the audits StreetEdgeTable.countedAuditTasks keeps" in {
      val (slick, raw) = run(for {
        slick <- streetEdgeTable.countedAuditTasks.map(_.auditTaskId).result
        raw   <- sql"SELECT audit_task_id FROM #${FilteredTables.completedAudits()}".as[Int]
      } yield (slick, raw))

      differences(slick, raw) mustBe ((Seq.empty, Seq.empty))
    }

    "keep exactly the audits StreetEdgeTable.completedAuditTasks keeps, once limited to the same streets" in {
      val (slick, raw) = run(for {
        slick <- streetEdgeTable.completedAuditTasks.map(_.auditTaskId).result
        raw   <- sql"""SELECT audit_task.audit_task_id
                       FROM #${FilteredTables.completedAudits()}
                       INNER JOIN #${FilteredTables.streets()}
                           ON audit_task.street_edge_id = street_edge.street_edge_id""".as[Int]
      } yield (slick, raw))

      differences(slick, raw) mustBe ((Seq.empty, Seq.empty))
    }
  }

  "FilteredTables.goodAudits" should {
    "keep exactly the audits StreetEdgeTable.goodAuditTasks keeps" in {
      val (slick, raw) = run(for {
        slick <- streetEdgeTable.goodAuditTasks.map(_.auditTaskId).result
        raw   <- sql"SELECT audit_task_id FROM #${FilteredTables.goodAudits()}".as[Int]
      } yield (slick, raw))

      differences(slick, raw) mustBe ((Seq.empty, Seq.empty))
    }

    "keep only completed, unflagged audits by a high-quality user who isn't excluded" in {
      val (kept, goodAudit) = runRolledBack(for {
        streetEdgeId <- insertStreet()
        good         <- insertUser()
        lowQuality   <- insertUser()
        banned       <- insertUser()
        _            <- sqlu"UPDATE user_stat SET high_quality = FALSE WHERE user_id = $lowQuality"
        _            <- excludeUser(banned)
        goodAudit    <- audit(streetEdgeId, good)
        unfinished   <- audit(streetEdgeId, good, completed = false)
        flagged      <- DBIO.sequence(Seq("low_quality", "incomplete", "stale").map { flag =>
          audit(streetEdgeId, good).flatMap { id =>
            sqlu"UPDATE audit_task SET #$flag = TRUE WHERE audit_task_id = $id".map(_ => id)
          }
        })
        byLowQuality <- audit(streetEdgeId, lowQuality)
        byBanned     <- audit(streetEdgeId, banned)
        seeded = Seq(goodAudit, unfinished, byLowQuality, byBanned) ++ flagged
        kept <- sql"""SELECT audit_task_id FROM #${FilteredTables.goodAudits()}
                      WHERE audit_task.street_edge_id = $streetEdgeId""".as[Int]
        slick <- streetEdgeTable.goodAuditTasks.filter(_.auditTaskId inSet seeded).map(_.auditTaskId).result
      } yield {
        slick mustBe kept
        (kept, goodAudit)
      })

      kept mustBe Seq(goodAudit)
    }
  }

  "FilteredTables.mappedStreets" should {
    "keep exactly the streets StreetEdgePriorityTable.mappedStreets keeps" in {
      val (slick, raw) = run(for {
        slick <- streetEdgePriorityTable.mappedStreets.map(_.streetEdgeId).result
        raw   <- sql"SELECT street_edge_id FROM #${FilteredTables.mappedStreets()}".as[Int]
      } yield (slick, raw))

      differences(slick, raw) mustBe ((Seq.empty, Seq.empty))
      raw.size mustBe raw.distinct.size
    }

    "keep an open street only once its priority is under 1" in {
      val (kept, mapped) = runRolledBack(for {
        mapped   <- insertStreet(withPriority = true, priority = 0.5)
        unmapped <- insertStreet(withPriority = true)
        closed   <- insertStreet(status = "closed", withPriority = true, priority = 0.5)
        kept     <- sql"""SELECT street_edge_id FROM #${FilteredTables.mappedStreets()}
                          WHERE street_edge_id IN ($mapped, $unmapped, $closed)""".as[Int]
      } yield (kept, mapped))

      kept mustBe Seq(mapped)
    }
  }

  "FilteredTables.currentStreets" should {
    "keep exactly the streets StreetEdgePriorityTable.currentStreets keeps" in {
      val (slick, raw) = run(for {
        slick <- streetEdgePriorityTable.currentStreets.map(_.streetEdgeId).result
        raw   <- sql"SELECT street_edge_id FROM #${FilteredTables.currentStreets()}".as[Int]
      } yield (slick, raw))

      differences(slick, raw) mustBe ((Seq.empty, Seq.empty))
    }

    "split mapped streets into current ones and ones needing a re-audit" in {
      val (current, needingReaudit, fresh, outdated) = runRolledBack(for {
        fresh    <- insertStreet(withPriority = true, priority = 0.5)
        outdated <- insertStreet(withPriority = true, priority = 0.5)
        unmapped <- insertStreet(withPriority = true)
        user     <- insertUser()
        _        <- audit(fresh, user)
        _        <- audit(fresh, user, outdated = true)
        _        <- audit(outdated, user, outdated = true)
        _        <- audit(unmapped, user)
        current  <- sql"""SELECT street_edge_id FROM #${FilteredTables.currentStreets()}
                          WHERE street_edge_id IN ($fresh, $outdated, $unmapped)""".as[Int]
        needingReaudit <- sql"""SELECT street_edge_id FROM #${FilteredTables.streetsNeedingReaudit()}
                                WHERE street_edge_id IN ($fresh, $outdated, $unmapped)""".as[Int]
      } yield (current, needingReaudit, fresh, outdated))

      current mustBe Seq(fresh)
      needingReaudit mustBe Seq(outdated)
    }
  }

  "FilteredTables.votesCast" should {
    "keep exactly the votes LabelValidationTable.votesCast keeps" in {
      val (slick, raw) = run(for {
        slick <- labelValidationTable.votesCast.map(_.labelValidationId).result
        raw   <- sql"SELECT label_validation.label_validation_id FROM #${FilteredTables.votesCast()}".as[Int]
      } yield (slick, raw))

      differences(slick, raw) mustBe ((Seq.empty, Seq.empty))
      raw.size mustBe raw.distinct.size
    }
  }

  "FilteredTables.verdictVotes" should {
    "keep only votes on the label's current type, from someone other than its author who isn't excluded" in {
      val (kept, countedVoter) = runRolledBack(for {
        streetEdgeId <- insertStreet()
        author       <- insertUser()
        counted      <- insertUser()
        banned       <- insertUser()
        outdated     <- insertUser()
        _            <- excludeUser(banned)
        auditTaskId  <- audit(streetEdgeId, author)
        labelId      <- seedLabel(streetEdgeId, auditTaskId, author)
        _            <- seedVote(labelId, counted, "Obstacle")
        _            <- seedVote(labelId, author, "Obstacle")
        _            <- seedVote(labelId, banned, "Obstacle")
        _            <- seedVote(labelId, outdated, "CurbRamp")
        kept         <- sql"""SELECT label_validation.user_id
                              FROM #${FilteredTables.verdictVotes()}
                              WHERE label_validation.label_id = $labelId""".as[String]
      } yield (kept, counted))

      kept mustBe Seq(countedVoter)
    }
  }

  "AuditTaskTable.hasUpToDateAuditFor" should {
    "not count a street as up to date when only an excluded user has audited it" in {
      val (bannedOnly, alsoCounted) = runRolledBack(for {
        bannedStreet  <- insertStreet()
        countedStreet <- insertStreet()
        banned        <- insertUser()
        good          <- insertUser()
        _             <- excludeUser(banned)
        _             <- audit(bannedStreet, banned)
        _             <- audit(countedStreet, banned)
        _             <- audit(countedStreet, good)
        bannedOnly    <- auditTaskTable.hasUpToDateAuditFor(bannedStreet)
        alsoCounted   <- auditTaskTable.hasUpToDateAuditFor(countedStreet)
      } yield (bannedOnly, alsoCounted))

      bannedOnly mustBe false
      alsoCounted mustBe true
    }
  }

  "/v3/api/streets" should {
    "leave an excluded user's labels and audits out of every count (#5287)" in {
      val (street, goodUser) = runRolledBack(for {
        regionId     <- insertRegion()
        streetEdgeId <- insertStreet(Some(regionId))
        _            <- sqlu"""INSERT INTO osm_way_street_edge (osm_way_street_edge_id, osm_way_id, street_edge_id)
                               VALUES ((SELECT COALESCE(MAX(osm_way_street_edge_id), 0) + 1 FROM osm_way_street_edge),
                                       900000000100, $streetEdgeId)"""
        good        <- insertUser()
        banned      <- insertUser()
        _           <- excludeUser(banned)
        goodAudit   <- audit(streetEdgeId, good)
        bannedAudit <- audit(streetEdgeId, banned)
        _           <- seedLabel(streetEdgeId, goodAudit, good)
        _           <- seedLabel(streetEdgeId, bannedAudit, banned)
        _           <- seedLabel(streetEdgeId, bannedAudit, banned)
        streets     <- streetEdgeTable.getStreetsForApi(StreetFiltersForApi(regionId = Some(regionId)))
      } yield (streets.find(_.streetEdgeId == streetEdgeId), good))

      street mustBe defined
      street.get.labelCount mustBe 1
      street.get.auditCount mustBe 1
      street.get.userIds mustBe Seq(goodUser)
    }
  }

  "/v3/api/overallStats" should {
    "count the AI's agreement only on high-quality labelers' labels when filterLowQuality is set (#4245)" in {
      // The query aggregates the whole schema, so each count is read before and after seeding and the delta compared.
      def aiConcurs(filterLowQuality: Boolean): DBIO[Int] =
        labelTable.getOverallStatsForApi(filterLowQuality, "2000-01-01", None).map { stats =>
          stats.aiPerformance("Overall")("human_majority_vote").aiYesMajVoteConcurs
        }
      def setHighQuality(userId: String, highQuality: Boolean): DBIO[Int] =
        sqlu"UPDATE user_stat SET high_quality = $highQuality WHERE user_id = $userId"

      val (allBefore, hqBefore, allAfter, hqAfter) = runRolledBack(for {
        allBefore    <- aiConcurs(filterLowQuality = false)
        hqBefore     <- aiConcurs(filterLowQuality = true)
        streetEdgeId <- insertStreet()
        lowQuality   <- insertUser()
        highQuality  <- insertUser()
        human        <- insertUser()
        ai           <- insertUser()
        _            <- setHighQuality(lowQuality, highQuality = false)
        _            <- setHighQuality(highQuality, highQuality = true)
        _            <- setHighQuality(human, highQuality = true)
        _            <- setRole(human, "Registered")
        _            <- setRole(ai, "AI")
        lowAudit     <- audit(streetEdgeId, lowQuality)
        highAudit    <- audit(streetEdgeId, highQuality)
        lowLabel     <- seedLabel(streetEdgeId, lowAudit, lowQuality)
        highLabel    <- seedLabel(streetEdgeId, highAudit, highQuality)
        _            <- DBIO.sequence(
          for {
            labelId <- Seq(lowLabel, highLabel)
            voter   <- Seq(human, ai)
          } yield seedVote(labelId, voter, "Obstacle")
        )
        allAfter <- aiConcurs(filterLowQuality = false)
        hqAfter  <- aiConcurs(filterLowQuality = true)
      } yield (allBefore, hqBefore, allAfter, hqAfter))

      (allAfter - allBefore) mustBe 2
      (hqAfter - hqBefore) mustBe 1
    }
  }
}
