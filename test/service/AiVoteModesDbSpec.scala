package service

import com.typesafe.config.ConfigFactory
import models.label.*
import models.mission.MissionTable
import models.pano.PanoSource
import models.utils.MyPostgresProfile.api.*
import models.validation.ValidationOption
import org.scalatestplus.play.guice.GuiceOneAppPerSuite
import play.api.db.slick.DatabaseConfigProvider
import play.api.inject.guice.GuiceApplicationBuilder
import play.api.libs.ws.WSClient
import play.api.{Application, Configuration}
import util.{RolledBackDb, SidewalkSpec, StubService}

import java.time.OffsetDateTime
import scala.concurrent.Await
import scala.util.Try

/**
 * What the AI vote modes (#5832) save and send, on a real label: whether an assessment brings a vote with it, and which
 * labels go to the AI server at all. Writes are rolled back and the AI server is a stub, so nothing leaves the machine.
 */
class AiVoteModesDbSpec extends SidewalkSpec with GuiceOneAppPerSuite with RolledBackDb {

  override def fakeApplication(): Application =
    GuiceApplicationBuilder().disable[modules.ActorModule].build()

  private lazy val labelTable   = app.injector.instanceOf[LabelTable]
  private lazy val failureTable = app.injector.instanceOf[LabelAiFailureTable]
  private lazy val cityId       = app.injector.instanceOf[ConfigService].getCityId

  /** A label the nightly sweep would pick. */
  private lazy val target: LabelDataForAi =
    run(labelTable.getLabelsToValidateWithAi(1, LabelType.aiLabelTypes)).headOption
      .getOrElse(cancel("No label in the connected schema is waiting for the AI."))

  /** The AI service with its config changed: this city's vote modes, and whether it shows tag suggestions. */
  private def aiService(
      cityModes: String = "",
      tagSuggestions: Boolean = false,
      ws: WSClient = StubService.answering[WSClient](Map.empty)
  ): AiServiceImpl = {
    val changes = ConfigFactory.parseString(s"""
      ai-enabled = true
      city-params.ai-validation-enabled.$cityId = true
      city-params.ai-tag-suggestions-enabled.$cityId = $tagSuggestions
      city-params.ai-validation-modes.$cityId { $cityModes }
    """)
    new AiServiceImpl(
      app.injector.instanceOf[DatabaseConfigProvider],
      Configuration(changes.withFallback(app.configuration.underlying)),
      ws,
      app.injector.instanceOf[ConfigService],
      labelTable,
      app.injector.instanceOf[ValidationService],
      app.injector.instanceOf[LabelAiAssessmentTable],
      failureTable,
      app.injector.instanceOf[MissionTable],
      app.injector.instanceOf[PanoDataService]
    )
  }

  private def assessment(verdict: ValidationOption, accuracy: Double): LabelAiAssessment =
    LabelAiAssessment(
      labelAiAssessmentId = 0, labelId = target.labelId, labelType = target.labelType, validationResult = verdict,
      validationAccuracy = accuracy, validationConfidence = 0.9, tags = None, tagsNotPresent = None,
      tagsConfidence = None, apiVersion = "test", validatorModelId = "test", validatorTrainingDate = OffsetDateTime.now,
      validatorRevision = None, taggerModelId = None, taggerTrainingDate = None, taggerRevision = None,
      timestamp = OffsetDateTime.now, labelValidationId = None, aiImageSource = AiImageSource.Cache
    )

  /** The label's (agree, disagree, unsure) counts. */
  private def counts: DBIO[(Int, Int, Int)] =
    sql"SELECT agree_count, disagree_count, unsure_count FROM label WHERE label_id = ${target.labelId}"
      .as[(Int, Int, Int)]
      .head

  /**
   * Saves a verdict and rolls it back.
   * @return The saved assessment's verdict, the vote linked to it if any, how much each of the label's counts grew, and
   *         whether the sweep would pick the label again.
   */
  private def save(service: AiServiceImpl, verdict: ValidationOption, accuracy: Double) = runRolledBack(for {
    before <- counts
    _      <- service.saveAiResults(target, assessment(verdict, accuracy), OffsetDateTime.now)
    saved  <-
      sql"""SELECT label_ai_assessment.validation_result::text, label_validation.validation_result::text
            FROM label_ai_assessment
            LEFT JOIN label_validation
              ON label_ai_assessment.label_validation_id = label_validation.label_validation_id
            WHERE label_ai_assessment.label_id = ${target.labelId}
                AND label_ai_assessment.label_type = ${target.labelType}""".as[(String, Option[String])].head
    after <- counts
    again <- labelTable.getLabelsToValidateWithAi(1, LabelType.aiLabelTypes, Some(target.labelId))
  } yield (saved._1, saved._2, (after._1 - before._1, after._2 - before._2, after._3 - before._3), again.nonEmpty))

  "saveAiResults" should {
    "save a Disagree with an Unsure vote by default, however accurate, and not pick the label again" in {
      save(aiService(), ValidationOption.Disagree, 0.99) mustBe (("Disagree", Some("Unsure"), (0, 0, 1), false))
      save(aiService(), ValidationOption.Disagree, 0.80) mustBe (("Disagree", Some("Unsure"), (0, 0, 1), false))
    }

    "save an Agree with its vote by default, or with an Unsure under the bar" in {
      save(aiService(), ValidationOption.Agree, 0.95) mustBe (("Agree", Some("Agree"), (1, 0, 0), false))
      save(aiService(), ValidationOption.Agree, 0.80) mustBe (("Agree", Some("Unsure"), (0, 0, 1), false))
    }

    "save a verdict without a vote in shadow, or an Agree under the bar with below-bar = nothing" in {
      save(aiService("agree = shadow"), ValidationOption.Agree, 0.95) mustBe (("Agree", None, (0, 0, 0), false))
      save(aiService("disagree = shadow"), ValidationOption.Disagree, 0.95) mustBe
        (("Disagree", None, (0, 0, 0), false))
      save(aiService("below-bar = nothing"), ValidationOption.Agree, 0.80) mustBe (("Agree", None, (0, 0, 0), false))
    }
  }

  "an assessment" should {
    "clear the label's retryable failure whether or not the city's modes have the AI vote" in {
      for (modes <- Seq("agree = vote", "agree = unsure", "agree = shadow", "agree = off")) withClue(s"$modes: ") {
        runRolledBack(for {
          _      <- failureTable.saveRetryable(target.labelId, "spec")
          before <- failureTable.labelAiFailures.filter(_.labelId === target.labelId).length.result
          _      <- aiService(modes)
            .saveAiResults(target, assessment(ValidationOption.Agree, 0.95), OffsetDateTime.now)
          after <- failureTable.labelAiFailures.filter(_.labelId === target.labelId).length.result
        } yield (before, after)) mustBe ((1, 0))
      }
    }
  }

  "getLabelsToValidateWithAi" should {

    /** Whether each half of the nightly queue, labels never failed on and labels failed before, holds the target. */
    def halvesWithTarget(labelTypes: Set[LabelType] = LabelType.aiLabelTypes): DBIO[(Boolean, Boolean)] = for {
      fresh   <- labelTable.getLabelsToValidateWithAi(1, labelTypes, Some(target.labelId), Some(false))
      retries <- labelTable.getLabelsToValidateWithAi(1, labelTypes, Some(target.labelId), Some(true))
    } yield (fresh.nonEmpty, retries.nonEmpty)

    "hold a label in one half of the queue, on GSV and Mapillary alike, until it is shut out for good" in {
      for (source <- PanoSource.values if source != PanoSource.Tutorial) withClue(s"$source: ") {
        val sent = PanoSource.aiValidates(source, target.labelType)
        runRolledBack(for {
          _         <- sqlu"DELETE FROM label_ai_failure WHERE label_id = ${target.labelId}"
          _         <- sqlu"UPDATE pano_data SET source = $source WHERE pano_id = ${target.panoData.panoId}"
          untried   <- halvesWithTarget()
          _         <- failureTable.saveRetryable(target.labelId, "spec")
          failed    <- halvesWithTarget()
          _         <- failureTable.savePermanent(target.labelId, "spec")
          permanent <- halvesWithTarget()
        } yield (untried, failed, permanent)) mustBe (((sent, false), (false, sent), (false, false)))
      }
    }

    "leave a type the city doesn't send out of both halves" in {
      val others = LabelType.aiLabelTypes - target.labelType
      runRolledBack(for {
        untried <- halvesWithTarget(others)
        _       <- failureTable.saveRetryable(target.labelId, "spec")
        failed  <- halvesWithTarget(others)
      } yield (untried, failed)) mustBe (((false, false), (false, false)))
    }

    "pick only the label types it is given" in {
      val others = LabelType.aiLabelTypes - target.labelType
      run(labelTable.getLabelsToValidateWithAi(1000, others)).map(_.labelType).toSet must not contain target.labelType
      run(labelTable.getLabelsToValidateWithAi(1, others, Some(target.labelId))) mustBe empty
      run(labelTable.getLabelsToValidateWithAi(1, Set(target.labelType))).map(_.labelType) mustBe Seq(target.labelType)
    }
  }

  "the AI server" should {

    /** How many requests a just-placed label, a retyped one, and the nightly sweep each make under these settings. */
    def requests(cityModes: String, tagSuggestions: Boolean): (Int, Int, Int) = {
      def countCalls(body: AiServiceImpl => scala.concurrent.Future[?]): Int = {
        var calls = 0
        // Failing at the first step of the request keeps the run from getting as far as saving anything.
        val ws = StubService.answeringWith[WSClient](Map("url" -> { () =>
          calls += 1
          throw RuntimeException("no AI server in this spec")
        }))
        Try(Await.result(body(aiService(cityModes, tagSuggestions, ws)), dbTimeout))
        calls
      }
      (
        countCalls(_.validateLabelsWithAi(Seq(target.labelId))),
        countCalls(_.reassessAfterTypeChange(target.labelId)),
        countCalls(_.validateLabelsWithAiDaily(1))
      )
    }

    lazy val typeOff = s"${target.labelType.name} { agree = off, disagree = off }"

    "be asked about a label in a shadow-only city that shows no tag suggestions" in {
      requests("agree = shadow, disagree = shadow", tagSuggestions = false) mustBe ((1, 1, 1))
    }

    "not be asked about a type with both verdicts off" in {
      val (onSubmit, onRetype, _) = requests(typeOff, tagSuggestions = false)
      (onSubmit, onRetype) mustBe ((0, 0))
      requests("agree = off, disagree = off", tagSuggestions = false) mustBe ((0, 0, 0))
    }

    "still be asked about it for the tags where the city shows tag suggestions" in {
      requests(typeOff, tagSuggestions = true) mustBe ((1, 1, 1))
    }
  }
}
