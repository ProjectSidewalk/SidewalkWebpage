package service

import models.api.{AggregateStats, ProjectSidewalkStats}
import models.label.LabelTable
import models.street.StreetEdgePriorityTable
import models.utils.MyPostgresProfile.api.*
import models.utils.{CityHeadlineStats, ConfigTable}
import models.validation.LabelValidationTable
import org.scalatestplus.play.guice.GuiceOneAppPerSuite
import play.api.Application
import play.api.inject.guice.GuiceApplicationBuilder
import util.{RolledBackDb, SidewalkSpec, StreetFixtures}

/**
 * Every page reports the same distance, label and validation totals (#6092). The landing page and the Leaderboard
 * once disagreed because each counted its own way, so this seeds one of everything that should and shouldn't count
 * and requires every source to move by the same amount:
 *
 *  - the headline totals behind the landing page and the Leaderboard's city band,
 *  - the per-city totals behind `/v3/api/aggregateStats`, the Leaderboard's all-cities band, About and /cities,
 *  - `/v3/api/overallStats`, which the cities map and the shared-label page read,
 *  - the admin Overview's own queries.
 *
 * Seeded in a rolled-back transaction. A label borrows a mission and pano from an existing one, so the spec is
 * canceled on a schema with no labels.
 */
class HeadlineStatsConsistencySpec extends SidewalkSpec with GuiceOneAppPerSuite with RolledBackDb with StreetFixtures {

  override def fakeApplication(): Application =
    GuiceApplicationBuilder().disable[modules.ActorModule].build()

  private val configTable             = app.injector.instanceOf[ConfigTable]
  private val labelTable              = app.injector.instanceOf[LabelTable]
  private val labelValidationTable    = app.injector.instanceOf[LabelValidationTable]
  private val streetEdgePriorityTable = app.injector.instanceOf[StreetEdgePriorityTable]

  /** One reading of every source. */
  private case class Reading(
      headline: CityHeadlineStats,
      aggregate: AggregateStats,
      overall: ProjectSidewalkStats,
      adminMappedMeters: Double,
      adminLabels: Int,
      adminValidations: Int
  )

  private def read: DBIO[Reading] = for {
    schema            <- currentSchema
    headline          <- configTable.getCityHeadlineStats
    aggregate         <- configTable.getCityAggregateDataBySchema(schema)
    overall           <- labelTable.getOverallStatsForApi(filterLowQuality = false, "2000-01-01", None)
    adminMappedMeters <- streetEdgePriorityTable.mappedStreetDistance
    adminLabelCounts  <- labelTable.countLabelsByType()
    adminValidations  <- labelValidationTable.countVotesCast()
  } yield Reading(
    headline,
    aggregate,
    overall,
    adminMappedMeters,
    adminLabelCounts.find(_.labelType == "All").get.count,
    adminValidations
  )

  /**
   * Seeds a mapped street, an explored but unmapped one, and a closed one, with labels and votes by a person, an AI
   * account and an excluded user.
   *
   * What should count: one mapped street; three labels (the person's two, one of them on the closed street, and the
   * AI's); two votes (the person's and the AI's). The tutorial label and the excluded user's work should not.
   */
  private def seed: DBIO[Unit] = for {
    mapped     <- insertStreet(withPriority = true, priority = 0.5)
    unmapped   <- insertStreet(withPriority = true)
    closed     <- insertStreet(status = "closed", withPriority = true, priority = 0.5)
    person     <- insertUser()
    lowQuality <- insertUser()
    banned     <- insertUser()
    ai         <- insertUser()
    _          <- DBIO.sequence(Seq(person, lowQuality, banned).map(setRole(_, "Registered")))
    _          <- setRole(ai, "AI")
    _          <- sqlu"UPDATE user_stat SET high_quality = FALSE WHERE user_id = $lowQuality"
    _          <- excludeUser(banned)

    personAudit <- audit(mapped, person)
    _           <- audit(unmapped, lowQuality)
    closedAudit <- audit(closed, person)
    bannedAudit <- audit(mapped, banned)
    // An AI submission opens an audit task but never completes it, so AI adds no distance.
    aiAudit <- audit(mapped, ai, completed = false)

    personLabel <- seedLabel(mapped, personAudit, person)
    _           <- seedLabel(closed, closedAudit, person)
    _           <- seedLabel(mapped, aiAudit, ai)
    _           <- seedLabel(mapped, personAudit, person, tutorial = true)
    _           <- seedLabel(mapped, bannedAudit, banned)

    _ <- seedVote(personLabel, lowQuality)
    _ <- seedVote(personLabel, ai)
    _ <- seedVote(personLabel, banned)
  } yield ()

  private lazy val (baseline, seeded) = runRolledBack(for {
    baseline <- read
    _        <- seed
    seeded   <- read
  } yield (baseline, seeded))

  private val streetKm = OneDegreeEquatorMeters / 1000

  "the headline totals behind the landing page and the Leaderboard" should {
    "count the mapped street, people's and AI's labels and votes, and nothing else" in {
      (seeded.headline.kmMapped - baseline.headline.kmMapped) mustBe streetKm +- 0.001
      (seeded.headline.totalLabels - baseline.headline.totalLabels) mustBe 3
      (seeded.headline.aiLabels - baseline.headline.aiLabels) mustBe 1
      (seeded.headline.peopleLabels - baseline.headline.peopleLabels) mustBe 2
      (seeded.headline.totalValidations - baseline.headline.totalValidations) mustBe 2
      (seeded.headline.aiValidations - baseline.headline.aiValidations) mustBe 1
      (seeded.headline.peopleValidations - baseline.headline.peopleValidations) mustBe 1
    }
  }

  "/v3/api/aggregateStats" should {
    "report the headline totals" in {
      for (reading <- Seq(baseline, seeded)) {
        reading.aggregate.kmMapped mustBe reading.headline.kmMapped +- 1e-6
        reading.aggregate.totalLabels mustBe reading.headline.totalLabels
        reading.aggregate.aiLabels mustBe reading.headline.aiLabels
        reading.aggregate.totalValidations mustBe reading.headline.totalValidations
        reading.aggregate.aiValidations mustBe reading.headline.aiValidations
      }
    }

    "count each open street's completed audits in its explored distances, mapped or not" in {
      // The person's audit of the mapped street and the low-quality user's of the unmapped one. The closed street's
      // audit, the excluded user's and the AI's unfinished one add nothing.
      (seeded.aggregate.kmExplored - baseline.aggregate.kmExplored) mustBe 2 * streetKm +- 0.001
      (seeded.aggregate.kmExploredNoOverlap - baseline.aggregate.kmExploredNoOverlap) mustBe 2 * streetKm +- 0.001
    }
  }

  "/v3/api/overallStats" should {
    "report the headline totals" in {
      for (reading <- Seq(baseline, seeded)) {
        reading.overall.kmMapped mustBe reading.headline.kmMapped +- 1e-6
        reading.overall.nLabels mustBe reading.headline.totalLabels
        reading.overall.nAiLabels mustBe reading.headline.aiLabels
      }
      // Its vote totals skip a voter with no role, which only a test fixture has, so only the change is compared.
      def votes(reading: Reading) = reading.overall.validations
      (votes(seeded).combined.nValidations - votes(baseline).combined.nValidations) mustBe 2
      (votes(seeded).human.nValidations - votes(baseline).human.nValidations) mustBe 1
      (votes(seeded).ai.nValidations - votes(baseline).ai.nValidations) mustBe 1
    }

    "report the aggregate API's explored distances" in {
      for (reading <- Seq(baseline, seeded)) {
        reading.overall.kmExplored mustBe reading.aggregate.kmExplored +- 1e-6
        reading.overall.kmExploreNoOverlap mustBe reading.aggregate.kmExploredNoOverlap +- 1e-6
      }
    }
  }

  "the admin Overview" should {
    "report the headline totals" in {
      for (reading <- Seq(baseline, seeded)) {
        reading.adminMappedMeters / 1000 mustBe reading.headline.kmMapped +- 1e-6
        reading.adminLabels mustBe reading.headline.totalLabels
        reading.adminValidations mustBe reading.headline.totalValidations
      }
    }
  }
}
