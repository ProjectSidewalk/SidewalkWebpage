package controllers

import controllers.base.*
import controllers.helper.SignedMediaUtils
import formats.json.LabelFormats
import models.label.LabelType
import play.api.mvc.{RequestHeader, Result}
import play.api.{Configuration, Logger}
import service.CropService.SnapshotOutcome
import service.ImageSigningService

import java.io.File
import javax.inject.{Inject, Singleton}
import scala.concurrent.{ExecutionContext, Future}
import scala.util.Try
import scala.util.control.NonFatal

@Singleton
class ImageController @Inject() (
    cc: CustomControllerComponents,
    panoDataService: service.PanoDataService,
    displayCopyService: service.PanoDisplayCopyService,
    cropService: service.CropService,
    signingService: ImageSigningService,
    config: Configuration,
    rateLimiter: service.RateLimiter
)(using ec: ExecutionContext)
    extends CustomBaseController(cc) {
  import ImageController.*

  private val logger = Logger(this.getClass)

  /** The response for each way an upload can end; no body here names a path or an exception. */
  private def snapshotResult(outcome: SnapshotOutcome, labelId: Int): Result = outcome match {
    case SnapshotOutcome.Stored(_, _)     => Ok("Got: crop_" + labelId)
    case SnapshotOutcome.Rejected(reason) => BadRequest(reason)
    case SnapshotOutcome.WrongType        => BadRequest("The label type does not match the label.")
    case SnapshotOutcome.TutorialLabel    => BadRequest("Tutorial labels have no crop.")
    case SnapshotOutcome.NotOwner         => Forbidden("Only a label's creator may upload its crop.")
    case SnapshotOutcome.CropsDisabled    => Forbidden("This city does not store crops.")
    case SnapshotOutcome.LabelNotFound    => NotFound("No such label.")
    case SnapshotOutcome.AlreadyHasCrop   => Conflict("This label already has a crop.")
    case SnapshotOutcome.Failed           => InternalServerError("The crop could not be stored.")
  }

  // Allowed characters in a pano ID: GSV uses base64url-style (alphanumeric + - + _); Mapillary uses digits.
  private val PANO_ID_PATTERN = "^[A-Za-z0-9_-]+$".r

  private def refererAllowed(request: RequestHeader): Boolean =
    SignedMediaUtils.refererAllowed(request, config)

  private def verifySignature(request: RequestHeader, path: String): Option[play.api.mvc.Result] =
    SignedMediaUtils.verifySignature(request, path, signingService)

  /**
   * Returns the backup image metadata for a pano as JSON, used by PopupPanoManager's lazy-fetch fallback.
   *
   * User-aware (#4643): read-only, referer-gated, and served on pages that render for cookie-less visitors.
   * Every refusal is a 404 (the viewer only reads `res.ok`) whose body names the cause (#5183).
   */
  def getBackupImageMetadata(panoId: String) = cc.securityService.UserAwareAction { implicit request =>
    if (!refererAllowed(request)) {
      Future.successful(Forbidden("Request origin not allowed."))
    } else if (PANO_ID_PATTERN.findFirstIn(panoId).isEmpty) {
      Future.successful(BadRequest(s"Invalid pano ID: $panoId"))
    } else {
      panoDataService.getLocalBackupImage(panoId).map {
        case Right(p) =>
          val url = signingService.signedUrl(s"/backupImage/$panoId")
          Ok(LabelFormats.localBackupImagePayload(p, url))
        case Left(reason) =>
          logger.info(reason)
          NotFound(reason)
      }
    }
  }

  /**
   * Serves a self-hosted equirectangular panorama image.
   *
   * `?maxWidth=` is how a viewer says what its GPU can actually texture (#5256): Pannellum uploads an equirect as two
   * halves and refuses outright above `2 x MAX_TEXTURE_SIZE`, so a device advertising 4096 asks for 8192 and gets a
   * copy cut to it, on demand and cached. Without the parameter — every device that can render the pano as stored —
   * this serves the native file.
   *
   * A width that was asked for is a bound, never a preference: a copy that can't be cut right now (the cut pool is
   * full, or the cut failed) is a 503 with Retry-After, not the native file. A phone asks for 8192 because the native
   * file's decode is more memory than iOS lets a tab have (#5561), so handing it the native file "as a fallback"
   * would be handing it the crash; the viewer's own ladder steps down to a smaller width on the refusal instead.
   *
   * The pano's metadata (`width`/`height`) always describes the native file, since that is the frame label positions
   * are stored in; the viewer places markers by angle, so a smaller image is transparent to it.
   *
   * Requires a valid HMAC signature (?exp=...&sig=...) and an allowed Referer/Origin. User-aware (#4643): read-only
   * and already protected by the signature + referer checks, so no session is required to load the image.
   */
  def serveBackupImage(panoId: String) = cc.securityService.UserAwareAction { implicit request =>
    val earlyReject =
      if (!refererAllowed(request)) Some(Forbidden("Request origin not allowed."))
      else if (PANO_ID_PATTERN.findFirstIn(panoId).isEmpty) Some(BadRequest(s"Invalid pano ID: $panoId"))
      else verifySignature(request, s"/backupImage/$panoId")

    earlyReject match {
      case Some(result) => Future.successful(result)
      case None         =>
        panoDataService.localBackupImageFile(panoId) match {
          case Some(native) =>
            // Fire-and-forget: keep pano_data.has_backup in sync with what's on disk. No-op when already true.
            panoDataService.markHasBackup(panoId).failed.foreach { e =>
              logger.warn(s"Failed to update has_backup for pano $panoId: ${e.getMessage}")
            }
            // A width the viewer asked for is snapped down to an allowed one, so a malformed or unknown value
            // still yields something the device can render rather than a 400 it can't act on.
            val requested = request.getQueryString("maxWidth").flatMap(w => Try(w.toInt).toOption).filter(_ > 0)
            val chosen    = requested.map(service.PanoDisplayCopyService.snapToAllowed)
            val fileF: Future[Option[File]] = chosen match {
              case Some(maxWidth) =>
                // The service answers Unavailable rather than failing, but the refusal is the route's contract, so
                // it is stated here too: no way for a copy to go wrong may hand the caller more than it asked for.
                displayCopyService
                  .displayCopy(panoId, native, maxWidth)
                  .recover { case NonFatal(_) => service.DisplayCopy.Unavailable }
                  .map {
                    case service.DisplayCopy.Ready(copy) => Some(copy)
                    case service.DisplayCopy.NativeFits  => Some(native)
                    case service.DisplayCopy.Unavailable => None
                  }
              case None => Future.successful(Some(native))
            }
            fileF.map {
              case Some(file) =>
                val contentType = if (file.getName.toLowerCase.endsWith(".png")) "image/png" else "image/jpeg"
                Ok.sendFile(file, inline = true).as(contentType)
              case None =>
                ServiceUnavailable(s"No display copy of pano $panoId could be cut right now.")
                  .withHeaders(RETRY_AFTER -> "5")
            }
          case None =>
            Future.successful(NotFound(s"Pano image not found: $panoId"))
        }
    }
  }

  /**
   * Returns the crop image metadata (a signed serving URL) for a label as JSON, used to lazily fetch a  /cropImage URL.
   *
   * User-aware (#4643): read-only, referer-gated, and served on pages that render for cookie-less visitors.
   */
  def getCropImageMetadata(labelType: String, labelId: Int) = cc.securityService.UserAwareAction { implicit request =>
    if (!refererAllowed(request)) {
      Future.successful(Forbidden("Request origin not allowed."))
    } else {
      LabelType.withNameOption(labelType).map(panoDataService.cropUrl(labelId, _)) match {
        case None            => Future.successful(BadRequest(invalidLabelTypeMessage(labelType)))
        case Some(None)      => Future.successful(NotFound(s"No crop image found for label: $labelId"))
        case Some(Some(url)) =>
          val thumbnailUrl = signingService.signedUrl(s"/cropImage/$labelType/$labelId/thumbnail")
          cropService
            .cropMarker(labelId)
            .map(m => Ok(LabelFormats.cropImagePayload(labelId, labelType, url, thumbnailUrl, m)))
      }
    }
  }

  private def invalidLabelTypeMessage(labelType: String): String =
    s"Invalid label type provided: $labelType. Valid label types are: ${LabelType.names.mkString(", ")}."

  /**
   * Serves a previously-saved crop image for a label.
   *
   * Requires a valid HMAC signature (?exp=...&sig=...) and an allowed Referer/Origin. User-aware (#4643): read-only
   * and already protected by the signature + referer checks, so no session is required to load the image.
   */
  def serveCropImage(labelType: String, labelId: Int) = cc.securityService.UserAwareAction { implicit request =>
    val earlyReject =
      if (!refererAllowed(request)) Some(Forbidden("Request origin not allowed."))
      else if (!LabelType.labelTypeNames.contains(labelType)) Some(BadRequest(invalidLabelTypeMessage(labelType)))
      else verifySignature(request, s"/cropImage/$labelType/$labelId")

    earlyReject match {
      case Some(result) => Future.successful(result)
      case None         =>
        val file = panoDataService.cropFile(labelId, labelType)
        if (file.exists()) {
          Future.successful(Ok.sendFile(file, inline = true).as("image/png"))
        } else {
          Future.successful(NotFound("Crop image not found"))
        }
    }
  }

  /**
   * Serves a crop's thumbnail, for a page that shows many crops at once. Gated like the crop itself, since it is the
   * same imagery.
   *
   * @param labelType The label's type, which names its crop's directory.
   * @param labelId   The label.
   * @return `Ok` with an `image/jpeg`, or `NotFound` if the label has no usable crop.
   */
  def serveCropThumbnail(labelType: String, labelId: Int) = cc.securityService.UserAwareAction { implicit request =>
    val earlyReject =
      if (!refererAllowed(request)) Some(Forbidden("Request origin not allowed."))
      else if (!LabelType.labelTypeNames.contains(labelType)) Some(BadRequest(invalidLabelTypeMessage(labelType)))
      else verifySignature(request, s"/cropImage/$labelType/$labelId/thumbnail")

    earlyReject match {
      case Some(result) => Future.successful(result)
      case None         =>
        cropService.cropThumbnail(labelId, LabelType.withName(labelType)).map {
          case Some(file) => Ok.sendFile(file, inline = true).as("image/jpeg")
          case None       => NotFound("Crop image not found")
        }
    }
  }

  /**
   * Stores the browser's snapshot of the Explore canvas as a label's crop, but only for the caller's own, existing,
   * non-tutorial label of the declared type that has no crop yet (`CropService.storeExploreSnapshot`).
   *
   * @return 200 once stored; 400 for a bad body or image; 403 for someone else's label or a city without crops; 404
   *         for an unknown label; 409 when the label already has a crop; 413 or 429 over a limit; 500 on a failed
   *         write.
   */
  def saveImage = cc.securityService.SecuredAction(
    signedInFirst(parse.json(maxLength = SaveImageMaxBytes))
  ) { request =>
    val userId    = request.identity.userId
    val limitKey  = s"crop-upload:user:$userId"
    val cropLimit = rateLimiter.limit("crop-upload")
    // `b64` is a data: URL; the image is what follows its comma.
    val upload = for {
      labelId   <- (request.body \ "label_id").asOpt[Int]
      labelType <- (request.body \ "label_type").asOpt[String]
      image     <- (request.body \ "b64").asOpt[String].map(_.split(",", 2)).collect { case Array(_, b64) => b64 }
    } yield (labelId, labelType, image)
    if (!rateLimiter.allow(limitKey, cropLimit)) {
      val retryAfter = rateLimiter.retryAfterSeconds(limitKey).getOrElse(cropLimit.window.toSeconds)
      Future.successful(TooManyRequests("Too many crop uploads.").withHeaders(RETRY_AFTER -> retryAfter.toString))
    } else {
      upload match {
        case None => Future.successful(BadRequest("Expecting label_id, label_type and a data: URL in b64."))
        case Some((labelId, labelType, image)) =>
          cropService
            .storeExploreSnapshot(labelId, userId, labelType, image)
            .map { outcome =>
              outcome match {
                case SnapshotOutcome.Stored(_, _) | SnapshotOutcome.Failed => ()
                case refusal => logger.warn(s"Refused crop upload for label $labelId from user $userId: $refusal")
              }
              snapshotResult(outcome, labelId)
            }
            // The detail stays in the log: an exception's text can carry the crop store's path.
            .recover { case e: Exception =>
              logger.error(s"Exception while storing the crop of label $labelId", e)
              InternalServerError("The crop could not be stored.")
            }
      }
    }
  }
}

object ImageController {

  /**
   * The largest `POST /saveImage` body read. The biggest real one is a 1440x2880 JPEG at quality 1, about 4.2 MiB
   * as base64 (`Canvas.CROP_MAX_WIDTH`, `CropService.SnapshotAspectRange`).
   */
  val SaveImageMaxBytes: Long = 8L << 20
}
