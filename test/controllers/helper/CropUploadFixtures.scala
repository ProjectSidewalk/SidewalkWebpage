package controllers.helper

import models.utils.MyPostgresProfile.api.given
import org.scalatest.BeforeAndAfterAll
import org.scalatestplus.play.guice.GuiceOneAppPerSuite
import play.api.libs.json.Json
import play.api.mvc.{Cookie, Result}
import play.api.test.CSRFTokenHelper.*
import play.api.test.FakeRequest
import play.api.test.Helpers.*
import service.{PanoDataService, ShareImageCache}
import util.{RolledBackDb, SidewalkSpec, SignedUpAccounts}

import java.awt.image.BufferedImage
import java.io.{ByteArrayOutputStream, File}
import java.nio.file.{Files, Path}
import java.util.{Base64, Comparator}
import javax.imageio.ImageIO
import scala.concurrent.Future

/**
 * Labels and media directories for the `POST /saveImage` specs, none of them anyone else's.
 *
 * The route stores a crop only for a label that exists and belongs to the caller, so the specs need real rows. The
 * database is the developer's, shared with running apps, so the suite makes its own: [[createLabel]] inserts a label
 * (and its `label_point`) copied from an existing one's street, task and pano, owned by one of the suite's accounts
 * and tagged with [[SyntheticTemporaryLabelId]]. Rows with that tag are deleted when the suite ends and again
 * before it starts, so a run that died leaves nothing a later run doesn't remove. No existing row is updated.
 *
 * Crops and cached previews go to a temporary directory ([[mediaConfig]]), deleted when the suite ends, so no crop
 * store an app is serving from is touched.
 *
 * Mix in before `GuiceOneAppPerSuite`, and pass [[mediaConfig]] to `GuiceApplicationBuilder.configure`.
 */
trait CropUploadFixtures extends RolledBackDb with SignedUpAccounts with BeforeAndAfterAll {
  this: SidewalkSpec & GuiceOneAppPerSuite =>

  /** Marks the labels this trait inserts. Real values count up from zero per audit task, so none is negative. */
  protected val SyntheticTemporaryLabelId: Int = -20261121

  /** Holds this suite's crop store and share-preview cache. */
  protected lazy val mediaRoot: Path = Files.createTempDirectory("sidewalk-crop-spec-")

  /** Points the app's two writable image directories into [[mediaRoot]]. */
  protected def mediaConfig: Seq[(String, Any)] = Seq(
    "cropped.image.directory" -> mediaRoot.resolve("crops").toString,
    "share.image.directory"   -> mediaRoot.resolve("share").toString
  )

  protected lazy val panoDataService: PanoDataService = app.injector.instanceOf[PanoDataService]
  protected lazy val shareImageCache: ShareImageCache = app.injector.instanceOf[ShareImageCache]

  /** A label this suite inserted. */
  protected case class TestLabel(labelId: Int, labelType: String) {
    def cropFile: File = panoDataService.cropFile(labelId, labelType)
  }

  /**
   * Inserts a label owned by `userId`, with a `label_point`, and nothing else about it borrowed but the foreign keys
   * a label must have. Cancels when the connected schema has no label to copy those from.
   */
  protected def createLabel(userId: String, labelType: String = "CurbRamp"): TestLabel = {
    val labelId = run(
      sql"""INSERT INTO label (audit_task_id, pano_id, label_type, deleted, temporary_label_id, time_created,
                               mission_id, tutorial, street_edge_id, agree_count, disagree_count, unsure_count,
                               tags, user_id)
            SELECT label.audit_task_id, label.pano_id, $labelType::label_type, FALSE, $SyntheticTemporaryLabelId,
                   now(), label.mission_id, FALSE, label.street_edge_id, 0, 0, 0, '{}', $userId
            FROM label
            INNER JOIN label_point ON label.label_id = label_point.label_id
            ORDER BY label.label_id
            LIMIT 1
            RETURNING label_id""".as[Int]
    ).headOption.getOrElse(cancel("No label in the connected schema to copy a street, task and pano from."))
    val _ = run(
      sqlu"""INSERT INTO label_point (label_id, pano_x, pano_y, canvas_x, canvas_y, heading, pitch, zoom, lat, lng,
                                      geom, computation_method, canvas_width, canvas_height)
             SELECT $labelId, pano_x, pano_y, canvas_x, canvas_y, heading, pitch, zoom, lat, lng, geom,
                    computation_method, canvas_width, canvas_height
             FROM label_point
             ORDER BY label_point_id
             LIMIT 1"""
    )
    TestLabel(labelId, labelType)
  }

  /** The label's `label_crop` row as JSON text, so two reads can be compared whole. */
  protected def cropRowOf(labelId: Int): Option[String] =
    run(sql"SELECT row_to_json(label_crop)::text FROM label_crop WHERE label_id = $labelId".as[String]).headOption

  protected def markTutorial(label: TestLabel): Unit = {
    val _ = run(sqlu"""UPDATE label SET tutorial = TRUE
                       WHERE label_id = ${label.labelId} AND temporary_label_id = $SyntheticTemporaryLabelId""")
  }

  protected def markDeleted(label: TestLabel, byUserId: String): Unit = {
    val _ = run(sqlu"""UPDATE label
                       SET deleted = TRUE, deleted_by = $byUserId, deleted_at = now(), deleted_source = 'Explore'
                       WHERE label_id = ${label.labelId} AND temporary_label_id = $SyntheticTemporaryLabelId""")
  }

  /** Deletes every row this trait has ever inserted and not removed, this run's or a dead one's. */
  private def removeSyntheticLabels(): Unit = {
    val _ = run(
      sqlu"""DELETE FROM label_crop
             WHERE label_id IN (SELECT label_id FROM label WHERE temporary_label_id = $SyntheticTemporaryLabelId)""" >>
        sqlu"""DELETE FROM label_point
               WHERE label_id IN (SELECT label_id FROM label WHERE temporary_label_id = $SyntheticTemporaryLabelId)""" >>
        sqlu"DELETE FROM label WHERE temporary_label_id = $SyntheticTemporaryLabelId"
    )
  }

  override def beforeAll(): Unit = {
    super.beforeAll()
    removeSyntheticLabels()
  }

  // Runs before SignedUpAccounts' own afterAll, which deletes the accounts these labels point at.
  override def afterAll(): Unit = {
    try {
      removeSyntheticLabels()
      if (Files.exists(mediaRoot)) {
        val paths = Files.walk(mediaRoot)
        try paths.sorted(Comparator.reverseOrder[Path]()).forEach(p => Files.delete(p))
        finally paths.close()
      }
    } finally super.afterAll()
  }

  /** A real PNG of the given size as the `data:` URL the canvas sends; the server decodes and re-encodes it. */
  protected def pngDataUrl(width: Int, height: Int): String = {
    val img = BufferedImage(width, height, BufferedImage.TYPE_INT_RGB)
    img.setRGB(0, 0, 0x00ff00)
    val out = ByteArrayOutputStream()
    val _   = ImageIO.write(img, "png", out)
    s"data:image/png;base64,${Base64.getEncoder.encodeToString(out.toByteArray)}"
  }

  protected lazy val cropDataUrl: String = pngDataUrl(2, 2)

  /** An image of the given ImageIO format as a `data:` URL. */
  protected def imageDataUrl(format: String, width: Int = 160, height: Int = 90): String = {
    val out = ByteArrayOutputStream()
    if (!ImageIO.write(BufferedImage(width, height, BufferedImage.TYPE_INT_RGB), format, out))
      fail(s"No ImageIO writer for $format")
    s"data:image/$format;base64,${Base64.getEncoder.encodeToString(out.toByteArray)}"
  }

  /** Posts a crop the way `Label.js` does. */
  protected def postCrop(
      session: Seq[Cookie],
      labelId: Int,
      labelType: String,
      b64: String = cropDataUrl
  ): Future[Result] =
    route(
      app,
      FakeRequest(POST, "/saveImage")
        .withCookies(session*)
        .withJsonBody(Json.obj("label_id" -> labelId, "label_type" -> labelType, "b64" -> b64))
        .withCSRFToken
    ).get
}
