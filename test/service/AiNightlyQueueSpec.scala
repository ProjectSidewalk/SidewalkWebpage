package service

import com.typesafe.config.ConfigFactory
import models.label.*
import models.mission.MissionTable
import models.pano.PanoSource
import models.user.SidewalkUserTable
import models.utils.MyPostgresProfile.api.*
import org.scalatest.{Args, BeforeAndAfterEach, Status}
import org.scalatestplus.play.guice.GuiceOneAppPerSuite
import play.api.db.slick.DatabaseConfigProvider
import play.api.inject.guice.GuiceApplicationBuilder
import play.api.libs.json.Json
import play.api.libs.ws.WSClient
import play.api.mvc.{Result, Results}
import play.api.routing.sird.*
import play.api.{Application, Configuration}
import play.core.server.Server
import util.{RolledBackDb, SidewalkSpec, StubService}

import java.net.ServerSocket
import java.util.concurrent.ConcurrentLinkedQueue
import scala.concurrent.{Await, Future}
import scala.jdk.CollectionConverters.*
import scala.util.{Failure, Success, Try}

/**
 * Several nights of the AI job in a row against a stand-in AI server: labels that fail must neither hold up the others
 * nor be forgotten, and a night on which nothing worked must fail.
 *
 * The job commits each label on its own and reads its own commits the next night, so a rolled-back transaction can't
 * hold a case. Its labels are copies of a real one, numbered from 0 in the order the job should take them, and the real
 * ones are shut out of the job meanwhile. A run killed halfway would leave them so, which is why every case is canceled
 * unless CI=true, as on GitHub. Set it by hand only against a database you can throw away, seeded like CI's.
 */
class AiNightlyQueueSpec extends SidewalkSpec with GuiceOneAppPerSuite with RolledBackDb with BeforeAndAfterEach {

  override def fakeApplication(): Application =
    GuiceApplicationBuilder().disable[modules.ActorModule].build()

  /** Outside CI, a stand-in with the same case names cancels them, since running this suite would boot an app. */
  override def run(testName: Option[String], args: Args): Status =
    if (sys.env.get("CI").contains("true")) super.run(testName, args)
    else {
      val real = this
      new SidewalkSpec {
        override def suiteName: String = real.suiteName
        override def suiteId: String   = real.suiteId
        real.testNames.foreach(_ in cancel("Only runs with CI=true, since it commits to the connected database."))
      }.run(testName, args)
    }

  private lazy val labelTable   = app.injector.instanceOf[LabelTable]
  private lazy val failureTable = app.injector.instanceOf[LabelAiFailureTable]

  private val PanoPrefix = "spec-ai-"
  private val HideReason = "hidden by AiNightlyQueueSpec"

  // What the stand-in AI server answers for each label number, and the ones it was asked about since the last night.
  @volatile private var answer: Int => Result = _ => good
  private val asked                           = ConcurrentLinkedQueue[Int]()

  private val goodJson = Json.obj(
    "validation_result"             -> "correct",
    "validation_estimated_accuracy" -> 0.95,
    "validation_score"              -> 0.9,
    "api_version"                   -> "spec",
    "validator_model_id"            -> "spec",
    "validator_training_date"       -> "01-01-2026",
    "validator_revision"            -> "spec",
    "image_source"                  -> "cache"
  )
  private val good       = Results.Ok(goodJson)
  private val busy       = Results.ServiceUnavailable(Json.obj("error" -> "Panorama temporarily unavailable"))
  private val broken     = Results.InternalServerError(Json.obj("error" -> "Inference error: boom"))
  private val crashed    = Results.InternalServerError("<!doctype html><title>500 Internal Server Error</title>")
  private val proxyError = Results.BadGateway("<html><head><title>502 Proxy Error</title></head></html>")
  private val noImagery  = Results.BadGateway(Json.obj("error" -> "Failed to fetch panorama"))
  // A revision without a model breaks a CHECK constraint, so saving this one throws.
  private val unsavable = Results.Ok(goodJson + ("tagger_revision" -> Json.toJson("spec")))

  private def cleanUp(): Unit = {
    val ours = s"$PanoPrefix%"
    val _    = run(
      DBIO
        .seq(
          sqlu"DELETE FROM label_ai_failure WHERE reason = $HideReason",
          sqlu"""DELETE FROM label_ai_failure USING label
                 WHERE label_ai_failure.label_id = label.label_id AND label.pano_id LIKE $ours""",
          sqlu"""DELETE FROM label_ai_assessment USING label
                 WHERE label_ai_assessment.label_id = label.label_id AND label.pano_id LIKE $ours""",
          sqlu"""DELETE FROM label_point USING label
                 WHERE label_point.label_id = label.label_id AND label.pano_id LIKE $ours""",
          sqlu"""DELETE FROM label_validation USING label
                 WHERE label_validation.label_id = label.label_id AND label.pano_id LIKE $ours""",
          sqlu"DELETE FROM label WHERE pano_id LIKE $ours",
          sqlu"DELETE FROM pano_data WHERE pano_id LIKE $ours"
        )
        .transactionally
    )
  }

  override def beforeEach(): Unit = { super.beforeEach(); cleanUp(); asked.clear() }
  override def afterEach(): Unit  = { cleanUp(); super.afterEach() }

  /** Adds copies of a waiting label with these numbers, each on a panorama of its own that is older than the next. */
  private def addLabels(numbers: Range, source: PanoSource = PanoSource.Gsv): Unit = {
    val template = run(labelTable.getLabelsToValidateWithAi(1, LabelType.aiLabelTypes)).headOption
      .getOrElse(fail("No label in the connected schema is waiting for the AI."))
      .labelId
    val _ = run(
      DBIO
        .sequence(numbers.map { number =>
          val panoId = f"$PanoPrefix$number%05d"
          for {
            _ <- sqlu"""INSERT INTO pano_data (pano_id, width, height, capture_date, source)
                        VALUES ($panoId, 16384, 8192, ${f"0000-$number%05d"}, $source)"""
            labelId <- sql"""INSERT INTO label (label_id, audit_task_id, mission_id, user_id, pano_id, label_type,
                                                temporary_label_id, street_edge_id)
                             SELECT (SELECT MAX(label_id) + 1 FROM label), audit_task_id, mission_id, user_id, $panoId,
                                    label_type, 0, street_edge_id
                             FROM label
                             WHERE label_id = $template
                             RETURNING label_id""".as[Int].head
            _ <- sqlu"""INSERT INTO label_point (label_point_id, label_id, pano_x, pano_y, canvas_x, canvas_y, heading,
                                                 pitch, zoom)
                        VALUES ((SELECT MAX(label_point_id) + 1 FROM label_point), $labelId, 100, 100, 0, 0, 0, 0, 1)"""
          } yield ()
        })
        .transactionally
    )
    val _ = run(sqlu"""INSERT INTO label_ai_failure (label_id, reason)
                       SELECT label_id, $HideReason FROM label WHERE pano_id NOT LIKE ${s"$PanoPrefix%"}
                       ON CONFLICT (label_id) DO NOTHING""")
  }

  private def labelId(number: Int): Int =
    run(sql"SELECT label_id FROM label WHERE pano_id = ${f"$PanoPrefix$number%05d"}".as[Int].head)

  /** The numbers of the labels with a failure on record that may pass, or with a permanent one. */
  private def failures(retryable: Boolean): Set[Int] =
    run(sql"""SELECT label.pano_id FROM label_ai_failure
              INNER JOIN label ON label_ai_failure.label_id = label.label_id
              WHERE label.pano_id LIKE ${s"$PanoPrefix%"} AND label_ai_failure.retryable = $retryable""".as[String])
      .map(_.stripPrefix(PanoPrefix).toInt)
      .toSet

  private def assessed: Set[Int] =
    run(sql"""SELECT label.pano_id FROM label_ai_assessment
              INNER JOIN label ON label_ai_assessment.label_id = label.label_id
              WHERE label.pano_id LIKE ${s"$PanoPrefix%"}""".as[String]).map(_.stripPrefix(PanoPrefix).toInt).toSet

  /** The voter and verdict of each vote linked to an assessment of ours, and its label's Agree count. */
  private def votes: Seq[(String, String, Int)] =
    run(sql"""SELECT label_validation.user_id, label_validation.validation_result::text, label.agree_count
              FROM label_ai_assessment
              INNER JOIN label ON label_ai_assessment.label_id = label.label_id
              INNER JOIN label_validation
                  ON label_ai_assessment.label_validation_id = label_validation.label_validation_id
              WHERE label.pano_id LIKE ${s"$PanoPrefix%"}""".as[(String, String, Int)])

  /** The failure on record for a label, down to its time. */
  private def failureOf(number: Int): Option[LabelAiFailure] =
    run(failureTable.labelAiFailures.filter(_.labelId === labelId(number)).result.headOption)

  /** A failure table that can't record anything. */
  private lazy val brokenFailureTable: LabelAiFailureTable =
    new LabelAiFailureTable(app.injector.instanceOf[DatabaseConfigProvider]) {
      override def saveRetryable(labelId: Int, reason: String): DBIO[Int] = DBIO.failed(RuntimeException("spec"))
      override def savePermanent(labelId: Int, reason: String): DBIO[Int] = DBIO.failed(RuntimeException("spec"))
    }

  /**
   * The AI service of a city that asks for tags, sending its requests to `url`.
   * @param castVotes   Whether the city also has the AI vote.
   * @param voteModes   The city's `ai-validation-modes`, where they differ from the default.
   * @param showTags    Whether the city asks for tags, which has it send every label type.
   * @param imageExists What the existence check says of every panorama.
   */
  private def aiService(
      url: String,
      castVotes: Boolean = false,
      failures: LabelAiFailureTable = failureTable,
      voteModes: String = "",
      showTags: Boolean = true,
      imageExists: Option[Boolean] = None
  ): AiServiceImpl = {
    val cityId  = app.injector.instanceOf[ConfigService].getCityId
    val changes = ConfigFactory.parseString(s"""
      ai-enabled = true
      city-params.ai-validation-enabled.$cityId = $castVotes
      city-params.ai-tag-suggestions-enabled.$cityId = $showTags
      city-params.ai-validation-modes.$cityId { $voteModes }
    """)
    val ws = app.injector.instanceOf[WSClient]
    new AiServiceImpl(
      app.injector.instanceOf[DatabaseConfigProvider],
      Configuration(changes.withFallback(app.configuration.underlying)),
      StubService.answeringWith[WSClient](Map("url" -> (() => ws.url(url)))),
      app.injector.instanceOf[ConfigService],
      labelTable,
      app.injector.instanceOf[ValidationService],
      app.injector.instanceOf[LabelAiAssessmentTable],
      failures,
      app.injector.instanceOf[MissionTable],
      StubService.answering[PanoDataService](Map("panoExists" -> Future.successful(imageExists)))
    )
  }

  /**
   * Runs one night.
   * @return The labels sent, in order, and the run's counts, or its error if the night failed.
   */
  private def night(service: AiServiceImpl, n: Int): (Seq[Int], Either[String, AiNightlyRun]) = {
    asked.clear()
    val outcome = Try(Await.result(service.validateLabelsWithAiDaily(n), dbTimeout)) match {
      case Success(counts)                   => Right(counts)
      case Failure(e: AiNightlyRunException) => Left(e.getMessage)
      case Failure(e)                        => throw e
    }
    (asked.asScala.toSeq, outcome)
  }

  /** Runs `body` with an AI service whose server is the stand-in. */
  private def withAiServer[T](body: AiServiceImpl => T): T = withAiServerAt(url => body(aiService(url)))

  /** Runs `body` with the address of the stand-in AI server. */
  private def withAiServerAt[T](body: String => T): T =
    Server.withRouterFromComponents() { components =>
      { case POST(p"/process") =>
        components.defaultActionBuilder(components.playBodyParsers.formUrlEncoded) { request =>
          val number = request.body("panorama_id").head.stripPrefix(PanoPrefix).toInt
          asked.add(number)
          answer(number)
        }
      }
    } { port => body(s"http://localhost:${port.value}/process") }

  /** An AI service whose server refuses connections. */
  private def withoutAiServer: AiServiceImpl = {
    val socket = ServerSocket(0)
    val port   = socket.getLocalPort
    socket.close()
    aiService(s"http://localhost:$port/process")
  }

  "the nightly AI job" should {
    "get past 20 labels that fail, the same night" in withAiServer { service =>
      addLabels(0 to 20)
      answer = number => if (number < 20) busy else good
      val (sent, result) = night(service, 30)
      sent mustBe (0 to 20)
      result.map(_.runDetails) mustBe Right(
        Json.obj(
          "labels_attempted"     -> 21,
          "validations_returned" -> 1,
          "labels_excluded"      -> 0,
          "labels_failed"        -> 20,
          "labels_unreachable"   -> 0
        )
      )
      assessed mustBe Set(20)
      failures(retryable = true) mustBe (0 until 20).toSet
    }

    "take a waiting label on the second night when bad ones filled the first" in withAiServer { service =>
      addLabels(0 to 2)
      answer = number => if (number < 2) busy else good
      val (firstSent, firstRun) = night(service, 2)
      firstSent mustBe Seq(0, 1)
      firstRun.left.map(_.contains("0 of 2 labels assessed")) mustBe Left(true)
      val (secondSent, secondRun) = night(service, 2)
      secondSent mustBe Seq(2, 0)
      secondRun.map(_.answered) mustBe Right(1)
    }

    "keep only a tenth of the places for failed labels while others wait" in withAiServer { service =>
      addLabels(0 until 20)
      answer = _ => broken
      night(service, 10)._1 mustBe (0 until 10)
      night(service, 10)._1 mustBe ((10 until 19) :+ 0)
    }

    "give up on a dead server after 20 labels, fail, and start with others the next night" in {
      addLabels(0 until 45)
      withAiServer { service =>
        answer = _ => proxyError
        val (sent, result) = night(service, 40)
        sent mustBe (0 until 20)
        result.left.map(_.contains("0 of 20 labels assessed")) mustBe Left(true)
        failures(retryable = true) mustBe (0 until 20).toSet
      }
      night(withoutAiServer, 40)._2.isLeft mustBe true
      failures(retryable = true) mustBe (0 until 40).toSet
    }

    "get past 20 labels that crash the AI server's code, the same night" in withAiServer { service =>
      addLabels(0 to 20)
      answer = number => if (number < 20) crashed else good
      val (sent, result) = night(service, 30)
      sent mustBe (0 to 20)
      result.map(counts => (counts.answered, counts.failed, counts.unreachable)) mustBe Right((1, 20, 0))
    }

    "still fail a night on which the AI server's code crashed on every label" in withAiServer { service =>
      addLabels(0 until 25)
      answer = _ => crashed
      val (sent, result) = night(service, 25)
      sent mustBe (0 until 25)
      result.left.map(_.contains("0 of 25 labels assessed (25 failed, 0 got no answer")) mustBe Left(true)
    }

    "lose only one night to 20 labels in a row that each look like a dead server" in withAiServer { service =>
      addLabels(0 to 20)
      answer = number => if (number < 20) proxyError else good
      night(service, 30)._2.isLeft mustBe true
      val (sent, result) = night(service, 30)
      sent.head mustBe 20
      result.map(_.answered) mustBe Right(1)
    }

    "not give up when anything else comes between labels without an answer" in withAiServer { service =>
      Seq(crashed, busy, good, noImagery).foreach { between =>
        cleanUp()
        addLabels(0 until 40)
        answer = number => if (number == 19) between else if (number == 39) good else proxyError
        val (sent, result) = night(service, 40)
        sent mustBe (0 until 40)
        result.map(_.unreachable) mustBe Right(38)
      }
    }

    "not fail when only labels known to fail are left" in withAiServer { service =>
      addLabels(0 until 3)
      answer = _ => busy
      night(service, 10)._2.isLeft mustBe true
      val (sent, result) = night(service, 10)
      sent mustBe (0 until 3)
      result.map(counts => (counts.answered, counts.failed)) mustBe Right((0, 3))
    }

    "retry the longest-ago failures first" in withAiServer { service =>
      addLabels(0 until 15)
      answer = _ => busy
      night(service, 15)._1 mustBe (0 until 15)
      night(service, 10)._1 mustBe (0 until 10)
      night(service, 10)._1 mustBe ((10 until 15) ++ (0 until 5))
    }

    "forget a failure once the label is assessed, and carry on after one that can't be saved" in withAiServer {
      service =>
        addLabels(0 to 1)
        answer = number => if (number == 0) unsavable else good
        night(service, 10)._2.map(counts => (counts.answered, counts.failed)) mustBe Right((1, 1))
        failures(retryable = true) mustBe Set(0)
        answer = _ => good
        night(service, 10)._1 mustBe Seq(0)
        failures(retryable = true) mustBe empty
        assessed mustBe Set(0, 1)
    }

    "never send a label without imagery again, whatever else goes wrong with it" in withAiServer { service =>
      addLabels(0 to 1)
      answer = number => if (number == 0) noImagery else busy
      night(service, 10)
      val recorded = failureOf(0)
      recorded.map(_.retryable) mustBe Some(false)
      run(failureTable.saveRetryable(labelId(0), "spec"))
      failureOf(0) mustBe recorded
      night(service, 10)._1 mustBe Seq(1)
      answer = _ => noImagery
      night(service, 10)._2.map(_.excluded) mustBe Right(1)
      failures(retryable = false) mustBe Set(0, 1)
      night(service, 10)._1 mustBe empty
    }

    "fail a night that only shut labels out, and still not send them again" in withAiServer { service =>
      addLabels(0 until 20)
      answer = _ => noImagery
      night(service, 30)._2.left.map(_.contains("20 labels were shut out for good")) mustBe Left(true)
      failures(retryable = false) mustBe (0 until 20).toSet
      night(service, 30) mustBe ((Seq.empty, Right(AiNightlyRun())))
    }

    "carry on when a failure can't be recorded" in withAiServerAt { url =>
      addLabels(0 to 2)
      answer = number => if (number == 0) busy else if (number == 1) noImagery else good
      val (sent, result) = night(aiService(url, failures = brokenFailureTable), 10)
      sent mustBe (0 to 2)
      result.map(counts => (counts.answered, counts.excluded, counts.failed, counts.unreachable)) mustBe
        Right((1, 0, 2, 0))
      failures(retryable = true) ++ failures(retryable = false) mustBe empty
    }

    "cast one vote when a label that failed is assessed, and none when that can't be saved" in withAiServerAt { url =>
      val service = aiService(url, castVotes = true)
      addLabels(0 to 0)
      // The vote also counts towards the labeler's own validated labels, which are a real mapper's.
      val (labelerId, validatedBefore) =
        run(sql"""SELECT user_stat.user_id, own_labels_validated FROM user_stat
                  INNER JOIN label ON user_stat.user_id = label.user_id
                  WHERE label.label_id = ${labelId(0)}""".as[(String, Int)].head)
      try {
        answer = _ => busy
        night(service, 10)
        failures(retryable = true) mustBe Set(0)

        answer = _ => unsavable
        night(service, 10)._2.map(_.failed) mustBe Right(1)
        failures(retryable = true) mustBe Set(0)
        run(sql"SELECT COUNT(*) FROM label_validation WHERE label_id = ${labelId(0)}".as[Int].head) mustBe 0

        answer = _ => good
        night(service, 10)._2.map(_.answered) mustBe Right(1)
        votes mustBe Seq((SidewalkUserTable.aiUserId, "Agree", 1))
        failures(retryable = true) mustBe empty
        night(service, 10)._1 mustBe empty
      } finally {
        val _ = run(sqlu"""UPDATE user_stat SET own_labels_validated = $validatedBefore
                           WHERE user_id = $labelerId""")
      }
    }

    "still look again at a label that failed when its type changes" in withAiServer { service =>
      addLabels(0 to 0)
      answer = _ => busy
      night(service, 10)
      run(labelTable.getLabelsToValidateWithAi(1, LabelType.aiLabelTypes, Some(labelId(0)))) must have size 1
    }

    "not let Mapillary labels on panos not scraped yet hold up the others, and assess them once they are" in
      withAiServer { service =>
        addLabels(0 to 11, PanoSource.Mapillary)
        answer = number => if (number < 11) noImagery else good
        val (firstSent, firstRun) = night(service, 10)
        firstSent mustBe (0 until 10)
        firstRun.left.map(_.contains("0 of 10 labels assessed (10 failed, 0 got no answer")) mustBe Left(true)
        val (secondSent, secondRun) = night(service, 10)
        secondSent mustBe (Seq(10, 11) ++ (0 until 8))
        secondRun.map(run => (run.answered, run.failed, run.excluded)) mustBe Right((1, 9, 0))
        failures(retryable = false) mustBe empty

        answer = _ => good
        (1 to 2).foreach(_ => night(service, 10))
        assessed mustBe (0 to 11).toSet
        failures(retryable = true) mustBe empty
      }

    "never send a Mapillary label again once its image is gone" in withAiServerAt { url =>
      val service = aiService(url, imageExists = Some(false))
      addLabels(0 to 0, PanoSource.Mapillary)
      answer = _ => noImagery
      night(service, 10)._2.map(_.excluded) mustBe Right(1)
      failures(retryable = false) mustBe Set(0)
      night(service, 10)._1 mustBe empty
    }

    "leave alone a type the city stopped sending, and clear its failures once assessed without a vote" in
      withAiServerAt { url =>
        def serviceWith(voteModes: String) = aiService(url, castVotes = true, voteModes = voteModes, showTags = false)
        addLabels(0 to 1)
        answer = _ => busy
        night(serviceWith(""), 10)
        failures(retryable = true) mustBe Set(0, 1)

        answer = _ => good
        val labelType = run(sql"SELECT label_type::text FROM label WHERE label_id = ${labelId(0)}".as[String].head)
        night(serviceWith(s"$labelType { agree = off, disagree = off }"), 10) mustBe
          ((Seq.empty, Right(AiNightlyRun())))
        failures(retryable = true) mustBe Set(0, 1)

        night(serviceWith("agree = shadow"), 10)._2.map(_.answered) mustBe Right(2)
        assessed mustBe Set(0, 1)
        votes mustBe empty
        failures(retryable = true) mustBe empty
      }
  }

  "a long outage" should {
    "not hold up new labels, and drain on its own, when the server answered errors for everything" in withAiServer {
      service =>
        addLabels(0 until 300)
        answer = _ => broken
        (1 to 4).foreach(_ => night(service, 100))
        failures(retryable = true) mustBe (0 until 300).toSet

        addLabels(300 until 420)
        answer = _ => good
        val (sent, _) = night(service, 100)
        sent.take(90) mustBe (300 until 390)
        sent.drop(90).forall(_ < 300) mustBe true
        sent must have size 100

        (1 to 4).foreach(_ => night(service, 100))
        assessed mustBe (0 until 420).toSet
        failures(retryable = true) mustBe empty
    }

    "not leave a city sending mostly failed labels, when the server was down" in {
      addLabels(0 until 300)
      (1 to 10).foreach(_ => night(withoutAiServer, 100)._2.isLeft mustBe true)
      failures(retryable = true) mustBe (0 until 200).toSet
      withAiServer { service =>
        answer = _ => good
        val (sent, result) = night(service, 100)
        sent mustBe ((200 until 290) ++ (0 until 10))
        result.map(_.answered) mustBe Right(100)
      }
    }
  }
}
