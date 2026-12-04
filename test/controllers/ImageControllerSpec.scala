package controllers

import controllers.helper.CropUploadFixtures
import models.label.LabelType
import org.apache.pekko.stream.Materializer
import org.scalatestplus.play.guice.GuiceOneAppPerSuite
import play.api.Application
import play.api.cache.AsyncCacheApi
import play.api.inject.guice.GuiceApplicationBuilder
import play.api.libs.json.Json
import play.api.test.CSRFTokenHelper.*
import play.api.test.FakeRequest
import play.api.test.Helpers.*
import service.{CropService, ImageSigningService}
import util.SidewalkSpec

import java.awt.Transparency
import java.awt.color.ColorSpace
import java.awt.image.{BufferedImage, ComponentColorModel, DataBuffer}
import java.io.{ByteArrayInputStream, ByteArrayOutputStream, File}
import java.nio.file.Files
import java.util.Base64
import javax.imageio.ImageIO
import scala.concurrent.duration.*
import scala.concurrent.{Await, Future}

/**
 * Functional tests for `POST /saveImage` (#4415, #4726). Boots the real app and drives the endpoint over HTTP, so it
 * exercises routing, auth, the JSON contract, which label a crop may be stored for, the base64 decode + resize, and
 * the share-preview cache invalidation that hangs off a successful write.
 *
 * Two things are under test. The first is the rule: a crop is stored for the caller's own, existing, non-tutorial
 * label of the declared type, while that label has none. Each refusal is asserted together with what it leaves
 * alone: the file, the cached preview, and the `label_crop` row.
 *
 * The second is the invalidation. `/label/:id/image` caches whatever base image it can find — the label's crop, else
 * a fetched Street View still, else a branded placeholder — with no expiry, and Explore lets a labeler share a label
 * the moment they place it, seconds before its crop lands. So the crop that arrives has to drop the preview built
 * without it.
 *
 * The uploads go to labels this suite inserts and removes, and every file goes to a temporary directory
 * ([[CropUploadFixtures]]); the thumbnail tests further down use ids no label has, since they place their files
 * directly.
 *
 * Requires a Postgres+PostGIS database (via DATABASE_URL / DATABASE_USER / DATABASE_PASSWORD env, as in dev/CI).
 */
// Mixin order matters: GuiceOneAppPerSuite must be rightmost so its run() wraps BeforeAndAfterAll's.
class ImageControllerSpec extends SidewalkSpec with CropUploadFixtures with GuiceOneAppPerSuite {

  override def fakeApplication(): Application =
    GuiceApplicationBuilder()
      .disable[modules.ActorModule] // No eager background actors during tests.
      .configure("rate-limit.signup.enabled" -> false, "rate-limit.crop-upload.enabled" -> false)
      .configure(mediaConfig*)
      .build()

  given mat: Materializer = app.materializer

  private val labelType = "CurbRamp"

  /** A 2x2 PNG whose header claims another size, with the IHDR checksum recomputed so a reader trusts the claim. */
  private def pngDataUrlClaiming(width: Int, height: Int): String = {
    val img = BufferedImage(2, 2, BufferedImage.TYPE_INT_RGB)
    val out = ByteArrayOutputStream()
    val _   = ImageIO.write(img, "png", out)
    val png = out.toByteArray
    // Signature (8 bytes), IHDR length (4), "IHDR" (4), then width and height as big-endian ints, then a CRC over
    // the chunk type and data.
    val buf = java.nio.ByteBuffer.wrap(png)
    buf.putInt(16, width)
    buf.putInt(20, height)
    val crc = java.util.zip.CRC32()
    crc.update(png, 12, 4 + 13)
    buf.putInt(12 + 4 + 13, crc.getValue.toInt)
    s"data:image/png;base64,${Base64.getEncoder.encodeToString(png)}"
  }

  private def cropFileFor(labelId: Int): File = panoDataService.cropFile(labelId, labelType)

  /** Writes a stand-in for a preview built before the crop existed. */
  private def seedCachedPreview(labelId: Int): File = {
    val file = shareImageCache.fileFor(labelId)
    val _    = file.getParentFile.mkdirs()
    val _    = file.createNewFile()
    file
  }

  /** Puts a file where a label's crop goes, as an earlier writer would have left it, and returns its bytes. */
  private def placeCrop(file: File): Array[Byte] = {
    val _ = file.getParentFile.mkdirs()
    val _ = ImageIO.write(BufferedImage(1440, 960, BufferedImage.TYPE_INT_RGB), "png", file)
    Files.readAllBytes(file.toPath)
  }

  /** Every crop file stored under the id, whatever the type directory. */
  private def cropFilesOf(labelId: Int): Seq[File] =
    LabelType.labelTypeNames.toSeq.map(panoDataService.cropFile(labelId, _)).filter(_.exists())

  private def cleanUp(labelId: Int): Unit = {
    val _ = cropFileFor(labelId).delete()
    val _ = shareImageCache.fileFor(labelId).delete()
  }

  /** A label type other than the given one. */
  private def anotherType(labelType: String): String = if (labelType == "CurbRamp") "Obstacle" else "CurbRamp"

  /** A refusal's body must not say where on the server crops are kept. */
  private def mustNotLeakPaths(body: String): Unit = {
    body must not include panoDataService.getCropDirectory
    body must not include File.separator
    val _ = body must not include "Exception"
  }

  "POST /saveImage" should {
    "require a session" in {
      val (ownerId, _, _) = signUpFreshUser()
      val label           = createLabel(ownerId)
      val resp            = route(
        app,
        FakeRequest(POST, "/saveImage")
          .withJsonBody(Json.obj("label_id" -> label.labelId, "label_type" -> label.labelType, "b64" -> cropDataUrl))
          .withCSRFToken
      ).get

      // An unauthenticated write is answered 401 rather than bounced, so the client can mint a session and retry it
      // instead of having the submission swallowed by a followed redirect (ControllerUtils.anonSignupRedirect).
      status(resp) mustBe UNAUTHORIZED
      label.cropFile.exists() mustBe false
    }

    "write the creator's crop, record its provenance and drop the cached share preview (#4726)" in {
      val (userId, _, session) = signUpFreshUser()
      val label                = createLabel(userId)
      val preview              = seedCachedPreview(label.labelId)
      preview.exists() mustBe true

      val resp = postCrop(session, label.labelId, label.labelType)

      status(resp) mustBe OK
      contentAsString(resp) must include(s"Got: crop_${label.labelId}")
      label.cropFile.exists() mustBe true
      // The preview was built from a Street View still or the placeholder; the crop it stood in for has arrived,
      // so it must not survive to be served forever.
      preview.exists() mustBe false
      cropRowOf(label.labelId).value must include("explore_frame")
      // The temporary file the crop was written under is gone, so the crop job never mistakes one for a crop.
      label.cropFile.getParentFile.list().filter(_.endsWith(".tmp")) mustBe empty
    }

    "leave other labels' cached previews alone" in {
      val (userId, _, session) = signUpFreshUser()
      val label                = createLabel(userId)
      val other                = createLabel(userId)
      val otherPreview         = seedCachedPreview(other.labelId)

      status(postCrop(session, label.labelId, label.labelType)) mustBe OK
      otherPreview.exists() mustBe true
    }

    "404 a label that doesn't exist, writing nothing under its id" in {
      val (_, _, session) = signUpFreshUser()
      val unusedId        = Int.MaxValue - 4726

      val resp = postCrop(session, unusedId, labelType)

      status(resp) mustBe NOT_FOUND
      mustNotLeakPaths(contentAsString(resp))
      cropFilesOf(unusedId) mustBe empty
      cropRowOf(unusedId) mustBe None
    }

    "403 a label the caller didn't create, leaving its crop, its cached preview and its provenance as they were" in {
      val (ownerId, _, _) = signUpFreshUser()
      val (_, _, session) = signUpFreshUser()
      val label           = createLabel(ownerId)
      val before          = placeCrop(label.cropFile)
      val preview         = seedCachedPreview(label.labelId)

      val resp = postCrop(session, label.labelId, label.labelType)

      status(resp) mustBe FORBIDDEN
      mustNotLeakPaths(contentAsString(resp))
      Files.readAllBytes(label.cropFile.toPath) mustBe before
      preview.exists() mustBe true
      cropRowOf(label.labelId) mustBe None
    }

    "403 a label the caller didn't create when it has no crop yet, too" in {
      val (ownerId, _, _) = signUpFreshUser()
      val (_, _, session) = signUpFreshUser()
      val label           = createLabel(ownerId)

      status(postCrop(session, label.labelId, label.labelType)) mustBe FORBIDDEN
      cropFilesOf(label.labelId) mustBe empty
      cropRowOf(label.labelId) mustBe None
    }

    "400 a label type that isn't the label's, writing nothing in either type's directory" in {
      // Crops are looked up under the label's own type, and a type edit moves the crop with it.
      val (userId, _, session) = signUpFreshUser()
      val label                = createLabel(userId)

      val resp = postCrop(session, label.labelId, anotherType(label.labelType))

      status(resp) mustBe BAD_REQUEST
      mustNotLeakPaths(contentAsString(resp))
      cropFilesOf(label.labelId) mustBe empty
      cropRowOf(label.labelId) mustBe None
    }

    "400 a tutorial label" in {
      val (userId, _, session) = signUpFreshUser()
      val label                = createLabel(userId)
      markTutorial(label)

      status(postCrop(session, label.labelId, label.labelType)) mustBe BAD_REQUEST
      cropFilesOf(label.labelId) mustBe empty
    }

    "accept a label its creator has already deleted" in {
      // A label placed and deleted before the first flush is still inserted, and its upload still fires.
      val (userId, _, session) = signUpFreshUser()
      val label                = createLabel(userId)
      markDeleted(label, userId)

      status(postCrop(session, label.labelId, label.labelType)) mustBe OK
      label.cropFile.exists() mustBe true
    }

    "409 a second upload for the same label, keeping the first crop, its preview and its provenance" in {
      val (userId, _, session) = signUpFreshUser()
      val label                = createLabel(userId)
      status(postCrop(session, label.labelId, label.labelType)) mustBe OK
      val firstBytes = Files.readAllBytes(label.cropFile.toPath)
      val firstRow   = cropRowOf(label.labelId)
      val preview    = seedCachedPreview(label.labelId) // Built from the first crop, so still right.

      val resp = postCrop(session, label.labelId, label.labelType, b64 = pngDataUrl(160, 90))

      status(resp) mustBe CONFLICT
      mustNotLeakPaths(contentAsString(resp))
      Files.readAllBytes(label.cropFile.toPath) mustBe firstBytes
      preview.exists() mustBe true
      cropRowOf(label.labelId) mustBe firstRow
    }

    "409 the creator's upload when a crop is already there, such as one the crop job cut" in {
      val (userId, _, session) = signUpFreshUser()
      val label                = createLabel(userId)
      val before               = placeCrop(label.cropFile)

      status(postCrop(session, label.labelId, label.labelType)) mustBe CONFLICT
      Files.readAllBytes(label.cropFile.toPath) mustBe before
      cropRowOf(label.labelId) mustBe None
    }

    "store exactly one crop when several uploads for a label race, and a whole one" in {
      val (userId, _, session) = signUpFreshUser()
      val label                = createLabel(userId)
      import scala.concurrent.ExecutionContext.Implicits.global

      val responses =
        (1 to 8).map(i => postCrop(session, label.labelId, label.labelType, b64 = pngDataUrl(160, 80 + i)))
      val statuses = Await.result(Future.sequence(responses), 60.seconds).map(_.header.status)

      statuses.count(_ == OK) mustBe 1
      statuses.count(_ == CONFLICT) mustBe 7
      ImageIO.read(label.cropFile).getWidth mustBe 1440
    }

    "403 every upload in a city that keeps no crops" in {
      // Explore never uploads there. The flag is primed in this app's own cache rather than flipped in the
      // database, which the developer's running apps share.
      val (userId, _, session) = signUpFreshUser()
      val label                = createLabel(userId)
      val cache                = app.injector.instanceOf[AsyncCacheApi]
      Await.result(cache.set("getMakeCrops", false), 10.seconds)
      try {
        val resp = postCrop(session, label.labelId, label.labelType)
        status(resp) mustBe FORBIDDEN
        mustNotLeakPaths(contentAsString(resp))
        cropFilesOf(label.labelId) mustBe empty
      } finally {
        val _ = Await.result(cache.remove("getMakeCrops"), 10.seconds)
      }
    }

    "reject an unknown label type without writing anything" in {
      // A label type that isn't the label's own never reaches a file path.
      val (userId, _, session) = signUpFreshUser()
      val label                = createLabel(userId)
      val resp                 = postCrop(session, label.labelId, "../../etc")

      status(resp) mustBe BAD_REQUEST
      contentAsString(resp) must include("does not match")
      cropFilesOf(label.labelId) mustBe empty
    }

    "400 a b64 field that is not a data: URL, or whose payload is not base64 or not an image" in {
      val (userId, _, session) = signUpFreshUser()
      val label                = createLabel(userId)

      Seq("no-comma-here", "data:image/png;base64,***", "data:image/png;base64,aGVsbG8gd29ybGQ=").foreach { b64 =>
        val resp = postCrop(session, label.labelId, label.labelType, b64 = b64)
        status(resp) mustBe BAD_REQUEST
        mustNotLeakPaths(contentAsString(resp))
      }
      cropFilesOf(label.labelId) mustBe empty
    }

    "400 a PNG cut short, as an upload the sender got wrong and not a server error" in {
      val (userId, _, session) = signUpFreshUser()
      val label                = createLabel(userId)
      val whole                = pngDataUrl(1440, 960)
      val truncated            = whole.take(whole.indexOf(',') + 1 + 400) // The header and a little pixel data.

      val resp = postCrop(session, label.labelId, label.labelType, b64 = truncated)

      status(resp) mustBe BAD_REQUEST
      mustNotLeakPaths(contentAsString(resp))
      label.cropFile.exists() mustBe false
    }

    /** Posts a raw JSON body to the route. */
    def postRaw(session: Seq[play.api.mvc.Cookie], raw: String) =
      route(
        app,
        FakeRequest(POST, "/saveImage")
          .withCookies(session*)
          .withHeaders(CONTENT_TYPE -> "application/json")
          .withBody(raw)
          .withCSRFToken
      ).get

    "read its three fields in any order, among other plain fields" in {
      val (userId, _, session) = signUpFreshUser()
      val label                = createLabel(userId)
      val body                 = Json.obj(
        "client"     -> "explore",
        "b64"        -> cropDataUrl,
        "attempt"    -> 2,
        "label_type" -> label.labelType,
        "final"      -> true,
        "note"       -> play.api.libs.json.JsNull,
        "label_id"   -> label.labelId
      )

      status(postRaw(session, Json.stringify(body))) mustBe OK
      label.cropFile.exists() mustBe true
    }

    "400 a body that is JSON but not an object, or not JSON at all" in {
      val (_, _, session) = signUpFreshUser()
      Seq("[" + "0," * 100000 + "0]", "\"just a string\"", "{\"label_id\": 1,", "{} trailing").foreach { raw =>
        withClue(raw.take(20)) { status(postRaw(session, raw)) mustBe BAD_REQUEST }
      }
    }

    "400 a body missing a field" in {
      val (_, _, session) = signUpFreshUser()
      val resp            = route(
        app,
        FakeRequest(POST, "/saveImage")
          .withCookies(session*)
          .withJsonBody(Json.obj("label_id" -> 1, "label_type" -> labelType))
          .withCSRFToken
      ).get
      status(resp) mustBe BAD_REQUEST
    }

    "store an upload at 1440 wide with its own aspect ratio, not squashed to 3:2 (#5085)" in {
      val (userId, _, session) = signUpFreshUser()
      val label                = createLabel(userId)

      status(postCrop(session, label.labelId, label.labelType, b64 = pngDataUrl(160, 90))) mustBe OK
      val stored = ImageIO.read(label.cropFile)
      (stored.getWidth, stored.getHeight) mustBe ((1440, 810))
    }

    "store an upload that is already 1440 wide at the size it came in" in {
      val (userId, _, session) = signUpFreshUser()
      val label                = createLabel(userId)

      status(postCrop(session, label.labelId, label.labelType, b64 = pngDataUrl(1440, 960))) mustBe OK
      val stored = ImageIO.read(label.cropFile)
      (stored.getWidth, stored.getHeight) mustBe ((1440, 960))
    }

    "store a 16-bit PNG, a pixel format Java can read but not create" in {
      val (userId, _, session) = signUpFreshUser()
      val label                = createLabel(userId)
      val model                = ComponentColorModel(
        ColorSpace.getInstance(ColorSpace.CS_sRGB), false, false, Transparency.OPAQUE, DataBuffer.TYPE_USHORT
      )
      val out = ByteArrayOutputStream()
      val _   =
        ImageIO.write(BufferedImage(model, model.createCompatibleWritableRaster(160, 90), false, null), "png", out)
      val b64 = s"data:image/png;base64,${Base64.getEncoder.encodeToString(out.toByteArray)}"
      ImageIO.read(ByteArrayInputStream(out.toByteArray)).getType mustBe BufferedImage.TYPE_CUSTOM

      status(postCrop(session, label.labelId, label.labelType, b64 = b64)) mustBe OK
      ImageIO.read(label.cropFile).getWidth mustBe 1440
    }

    "refuse an upload that is not the shape of a labeling frame, before decoding it" in {
      // The stored height follows the upload's aspect, so this 1x300 file would otherwise become a 1440x432,000
      // raster: about 1.9 GB, from a hundred bytes of base64 and any signed-in session.
      val (userId, _, session) = signUpFreshUser()
      val label                = createLabel(userId)

      status(postCrop(session, label.labelId, label.labelType, b64 = pngDataUrl(1, 300))) mustBe BAD_REQUEST
      label.cropFile.exists() mustBe false
    }

    "refuse an upload whose header declares more pixels than any snapshot has, without decoding it" in {
      // Small PNGs whose IHDR claims a large size: the size check reads the header, so the body is never decoded and
      // no raster is allocated for the claim. 2000x3500 is a legal shape and only 7 megapixels, over the ceiling
      // that the largest real snapshot (1440x2880) sets.
      val (userId, _, session) = signUpFreshUser()
      val label                = createLabel(userId)

      Seq((6000, 4000), (2000, 3500)).foreach { case (width, height) =>
        val resp = postCrop(session, label.labelId, label.labelType, b64 = pngDataUrlClaiming(width, height))
        status(resp) mustBe BAD_REQUEST
      }
      label.cropFile.exists() mustBe false
    }

    "415 a request with no JSON body" in {
      val (_, _, session) = signUpFreshUser()
      val resp            = route(app, FakeRequest(POST, "/saveImage").withCookies(session*).withCSRFToken).get
      status(resp) mustBe UNSUPPORTED_MEDIA_TYPE
    }

    "store a JPEG, the format Explore sends, as a PNG" in {
      val (userId, _, session) = signUpFreshUser()
      val label                = createLabel(userId)

      status(postCrop(session, label.labelId, label.labelType, b64 = imageDataUrl("jpeg"))) mustBe OK
      val stored = ImageIO.read(label.cropFile)
      (stored.getWidth, stored.getHeight) mustBe ((1440, 810))
    }

    "400 any other image format ImageIO could decode, decoding nothing" in {
      val (userId, _, session) = signUpFreshUser()
      val label                = createLabel(userId)

      Seq("bmp", "gif", "tiff").foreach { format =>
        val resp = postCrop(session, label.labelId, label.labelType, b64 = imageDataUrl(format))
        status(resp) mustBe BAD_REQUEST
        contentAsString(resp) must include("not a JPEG or PNG")
      }
      label.cropFile.exists() mustBe false
    }

    "500 without saying where it was writing when the crop can't be stored" in {
      // A plain file where the label type's directory should be makes the write fail the way a full or read-only
      // store would. No other test here uses this label type, so the suite's temporary store has no such directory.
      val (userId, _, session) = signUpFreshUser()
      val label                = createLabel(userId, labelType = "Occlusion")
      val typeDir              = label.cropFile.getParentFile.toPath
      val _                    = Files.createDirectories(typeDir.getParent)
      val _                    = Files.createFile(typeDir)
      try {
        val resp = postCrop(session, label.labelId, label.labelType)
        status(resp) mustBe INTERNAL_SERVER_ERROR
        contentAsString(resp) mustBe "The crop could not be stored."
        cropRowOf(label.labelId) mustBe None
      } finally Files.delete(typeDir)
    }
  }

  // Addresses a label id no label has: these place their crop files directly, in the suite's temporary store.
  "GET /cropImage/:labelType/:labelId/thumbnail" should {
    val labelId = Int.MaxValue - 5876

    def thumbnailFile: File = File(File(shareImageCache.dir, "crop-thumbnails"), s"crop_$labelId.jpg")

    def cleanUpThumbnail(): Unit = {
      cleanUp(labelId)
      val _ = thumbnailFile.delete()
    }

    def writeCrop(width: Int, height: Int): Unit = {
      val _ = cropFileFor(labelId).getParentFile.mkdirs()
      val _ = ImageIO.write(BufferedImage(width, height, BufferedImage.TYPE_INT_RGB), "png", cropFileFor(labelId))
    }

    def thumbnailUrl: String = panoDataService.cropThumbnailUrl(labelId, LabelType.CurbRamp).get

    "serve a small JPEG of the crop's shape, however large the crop" in {
      cleanUpThumbnail()
      try {
        writeCrop(1440, 960)
        val resp = route(app, FakeRequest(GET, thumbnailUrl)).get
        status(resp) mustBe OK
        contentType(resp) mustBe Some("image/jpeg")
        val image = ImageIO.read(ByteArrayInputStream(contentAsBytes(resp).toArray))
        (image.getWidth, image.getHeight) mustBe ((CropService.ThumbnailMaxEdge, 480))
      } finally cleanUpThumbnail()
    }

    "rebuild once the crop is newer than the cached thumbnail, so a re-cut crop doesn't keep its old picture" in {
      cleanUpThumbnail()
      try {
        writeCrop(1440, 960)
        status(route(app, FakeRequest(GET, thumbnailUrl)).get) mustBe OK
        writeCrop(1440, 720)
        val _     = cropFileFor(labelId).setLastModified(thumbnailFile.lastModified() + 5000)
        val image =
          ImageIO.read(ByteArrayInputStream(contentAsBytes(route(app, FakeRequest(GET, thumbnailUrl)).get).toArray))
        (image.getWidth, image.getHeight) mustBe ((CropService.ThumbnailMaxEdge, 360))
      } finally cleanUpThumbnail()
    }

    "be a 404 for a label with no crop, or one too damaged to decode" in {
      cleanUpThumbnail()
      val signed = app.injector.instanceOf[ImageSigningService].signedUrl(s"/cropImage/CurbRamp/$labelId/thumbnail")
      try {
        status(route(app, FakeRequest(GET, signed)).get) mustBe NOT_FOUND
        val _ = cropFileFor(labelId).getParentFile.mkdirs()
        val _ = java.nio.file.Files.writeString(cropFileFor(labelId).toPath, "not an image")
        status(route(app, FakeRequest(GET, signed)).get) mustBe NOT_FOUND
      } finally cleanUpThumbnail()
    }

    "be handed out signed by the crop's metadata, so a page of thumbnails re-signs to one (#5861)" in {
      cleanUpThumbnail()
      try {
        writeCrop(1440, 960)
        val meta = contentAsJson(route(app, FakeRequest(GET, s"/cropImage/CurbRamp/$labelId/metadata")).get)
        status(route(app, FakeRequest(GET, (meta \ "thumbnail_url").as[String])).get) mustBe OK
      } finally cleanUpThumbnail()
    }

    "refuse a missing signature, a signature for the full crop, and another site's Referer" in {
      cleanUpThumbnail()
      try {
        writeCrop(1440, 960)
        status(route(app, FakeRequest(GET, s"/cropImage/CurbRamp/$labelId/thumbnail")).get) mustBe FORBIDDEN
        val fullCrop = panoDataService.cropUrl(labelId, LabelType.CurbRamp).get
        val query    = fullCrop.substring(fullCrop.indexOf('?'))
        status(route(app, FakeRequest(GET, s"/cropImage/CurbRamp/$labelId/thumbnail$query")).get) mustBe FORBIDDEN
        val elsewhere = FakeRequest(GET, thumbnailUrl).withHeaders("Referer" -> "https://example.com/page")
        status(route(app, elsewhere).get) mustBe FORBIDDEN
      } finally cleanUpThumbnail()
    }
  }
}
