package service

import models.label.*
import models.mission.MissionTable
import models.pano.{PanoData, PanoSource}
import models.street.StreetEdgeTable
import models.utils.MyPostgresProfile
import org.scalatest.BeforeAndAfterAll
import play.api.db.slick.DatabaseConfigProvider
import play.api.libs.ws.{WSClient, WSRequest, WSResponse}
import play.api.{Configuration, Environment}
import slick.basic.{BasicProfile, DatabaseConfig}
import slick.dbio.DBIO
import util.{SidewalkSpec, StubService}

import java.time.OffsetDateTime
import scala.collection.mutable.ListBuffer
import scala.concurrent.duration.*
import scala.concurrent.{Await, ExecutionContext, Future}

/**
 * That `callAiApi` acts on what `panoExists` answers when the AI server can't fetch a pano (#5852): a label on imagery
 * the API can't download is shut out of AI validation only when the image is gone. AiPanoFetchFailedSpec covers the
 * rule itself. The AI server and the existence check are stubs and failure rows are only recorded in memory, so it
 * needs no app, network or DB.
 */
class AiFetchFailureSpec extends SidewalkSpec with BeforeAndAfterAll {

  private given ec: ExecutionContext = ExecutionContext.global

  /** Runs the actions here that ask the DB nothing. It would connect only for one that does, and then fail. */
  private lazy val db = MyPostgresProfile.backend.Database.forURL("jdbc:postgresql://localhost:1/none")

  override def afterAll(): Unit = {
    super.afterAll()
    db.close()
  }

  private val dbProvider: DatabaseConfigProvider = new DatabaseConfigProvider {
    override def get[P <: BasicProfile]: DatabaseConfig[P] =
      StubService.answeringWith[DatabaseConfig[P]](Map("db" -> (() => db)))
  }

  private val labelId = 1

  /** A label on a pano from the given source. */
  private def labelOn(source: PanoSource): LabelDataForAi = LabelDataForAi(
    labelId,
    LabelType.CurbRamp,
    LabelPoint(0, labelId, panoX = 100, panoY = 60, canvasX = 0, canvasY = 0, canvasWidth = 720, canvasHeight = 480,
      heading = 0, pitch = 0, zoom = 1, lat = None, lng = None, geom = None, computationMethod = None,
      centerlineOffsetM = None, streetSide = None),
    PanoData("pano", width = Some(200), height = Some(100), tileWidth = None, tileHeight = None,
      captureDate = "2026-01", copyright = None, license = None, lat = None, lng = None, cameraHeading = None,
      cameraPitch = None, cameraRoll = None, expired = false, lastViewed = OffsetDateTime.now, panoHistorySaved = None,
      lastChecked = OffsetDateTime.now, source = source, hasBackup = None, address = None, sourceMetadata = None)
  )

  /** An AI server that answers every request with its own "no imagery" 502. */
  private def aiServerWithoutThePano: WSClient = {
    val response = StubService.answering[WSResponse](
      Map[String, Any]("status" -> 502, "body" -> """{"error": "Failed to fetch panorama"}""")
    )
    lazy val request: WSRequest = StubService.answeringWith[WSRequest](
      Map(
        "withHttpHeaders"     -> (() => request),
        "withFollowRedirects" -> (() => request),
        "post"                -> (() => Future.successful(response))
      )
    )
    StubService.answeringWith[WSClient](Map("url" -> (() => request)))
  }

  /**
   * Sends a label to an AI server that can't fetch its pano.
   * @param source The pano's imagery source.
   * @param imageExists What the existence check answers.
   * @return What became of the label, and the label ids that a permanent label_ai_failure row was saved for.
   */
  private def fetchFailure(source: PanoSource, imageExists: Option[Boolean]): (AiOutcome, Seq[Int]) = {
    val saved    = ListBuffer.empty[Int]
    val failures = new LabelAiFailureTable(dbProvider) {
      override def savePermanent(labelId: Int, reason: String): DBIO[Int] = { saved += labelId; DBIO.successful(1) }
    }
    val service = new AiServiceImpl(
      dbProvider,
      Configuration.load(Environment.simple()),
      aiServerWithoutThePano,
      StubService.answering[ConfigService](Map.empty),
      LabelTable(dbProvider, StreetEdgeTable(dbProvider)),
      StubService.answering[ValidationService](Map.empty),
      LabelAiAssessmentTable(dbProvider),
      failures,
      MissionTable(dbProvider),
      StubService.answering[PanoDataService](Map("panoExists" -> Future.successful(imageExists)))
    )
    val outcome = Await.result(service.callAiApi(labelOn(source)), 60.seconds)
    (outcome, saved.toSeq)
  }

  "a pano the AI server can't fetch" should {
    "count as a failure that may pass on Mapillary while the image exists, or when that can't be told" in {
      for (imageExists <- Seq(Some(true), None)) withClue(s"$imageExists: ") {
        val (outcome, shutOut) = fetchFailure(PanoSource.Mapillary, imageExists)
        outcome mustBe a[AiOutcome.Failed]
        shutOut mustBe empty
      }
    }

    "shut out a Mapillary label whose image is gone" in {
      val (outcome, shutOut) = fetchFailure(PanoSource.Mapillary, Some(false))
      outcome mustBe a[AiOutcome.Excluded]
      shutOut mustBe Seq(labelId)
    }

    "shut out a GSV label whatever the existence check says" in {
      for (imageExists <- Seq(Some(true), Some(false), None)) withClue(s"$imageExists: ") {
        val (outcome, shutOut) = fetchFailure(PanoSource.Gsv, imageExists)
        outcome mustBe a[AiOutcome.Excluded]
        shutOut mustBe Seq(labelId)
      }
    }
  }
}
