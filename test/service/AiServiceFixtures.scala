package service

import models.label.{LabelDataForAi, LabelPoint, LabelType}
import models.pano.{PanoData, PanoSource}
import models.utils.MyPostgresProfile
import org.scalatest.{BeforeAndAfterAll, Suite}
import play.api.db.slick.DatabaseConfigProvider
import slick.basic.{BasicProfile, DatabaseConfig}
import util.StubService

import java.time.OffsetDateTime

/** What a spec needs to build an `AiServiceImpl` with no app and no DB: a dead DB handle, and a label to send. */
trait AiServiceFixtures extends BeforeAndAfterAll { this: Suite =>

  /** Runs the actions here that ask the DB nothing. It would connect only for one that does, and then fail. */
  private lazy val db = MyPostgresProfile.backend.Database.forURL("jdbc:postgresql://localhost:1/none")

  override def afterAll(): Unit = {
    super.afterAll()
    db.close()
  }

  protected val dbProvider: DatabaseConfigProvider = new DatabaseConfigProvider {
    override def get[P <: BasicProfile]: DatabaseConfig[P] =
      StubService.answeringWith[DatabaseConfig[P]](Map("db" -> (() => db)))
  }

  protected val labelId = 1

  /** A label on a pano from the given source. */
  protected def labelOn(source: PanoSource): LabelDataForAi = LabelDataForAi(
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
}
