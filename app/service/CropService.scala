package service

import com.google.inject.ImplementedBy
import executors.CpuIntensiveExecutionContext
import models.label.{
  CropCandidate,
  CropMarker,
  CropSource,
  Label,
  LabelCrop,
  LabelCropTable,
  LabelPointTable,
  LabelTable,
  LabelType,
  ProvenanceCandidate
}
import models.pano.PanoDataTable
import models.utils.MyPostgresProfile.api.given
import models.utils.{ImageUtils, MyPostgresProfile}
import org.apache.pekko.stream.Materializer
import org.apache.pekko.stream.scaladsl.{Sink, Source}
import play.api.db.slick.{DatabaseConfigProvider, HasDatabaseConfigProvider}
import play.api.libs.json.{JsObject, Json}
import play.api.Logger
import service.CropGeometry.CropBox
import service.CropService.*

import java.awt.Image
import java.awt.image.BufferedImage
import java.io.File
import java.nio.file.{FileAlreadyExistsException, Files, StandardOpenOption}
import java.time.{Duration, Instant, OffsetDateTime}
import java.util.{Base64, UUID}
import java.util.concurrent.atomic.AtomicBoolean
import javax.imageio.{ImageIO, ImageReader}
import javax.inject.{Inject, Singleton}
import scala.concurrent.{ExecutionContext, Future}
import scala.jdk.CollectionConverters.*
import scala.util.{Try, Using}
import scala.util.control.NonFatal

object CropService {

  /** The longest edge of a crop thumbnail: twice the width a report photo is shown at, so it stays sharp on a phone. */
  val ThumbnailMaxEdge: Int = 720

  val ThumbnailJpegQuality: Float = 0.8f

  val ThumbnailDirName: String = "crop-thumbnails"

  /**
   * What one run did. The disjoint outcomes for a label are: cropped, skipped for a pano with no self-hosted image,
   * skipped on a dimension mismatch, skipped as out of frame, or errored; `shiftedVertically` and `dimsUnverified`
   * annotate crops that were written, the first with the label off-centre and the second without a recorded frame to
   * check the label's position against.
   *
   * The `provenance*` counts are the reconcile pass over crops that had no `label_crop` row: how many it recorded as
   * Explore-frame snapshots, as pano windows, and how many it could not tell apart and left for a later run (#2660).
   */
  case class CropRunResult(
      panosOpened: Int,
      panosWithoutBackup: Int,
      cropsWritten: Int,
      shiftedVertically: Int,
      outOfFrame: Int,
      dimsMismatch: Int,
      dimsUnverified: Int,
      provenanceExplore: Int,
      provenanceWindow: Int,
      provenanceUnresolved: Int,
      errors: Int
  ) {

    /** One-line account of the run, for the log and the admin trigger's response. */
    def summary: String =
      s"Crop generation (rule ${CropSizingRule.Version}): opened $panosOpened panos, wrote $cropsWritten crops " +
        s"($shiftedVertically shifted to stay inside the pano, $dimsUnverified against a pano whose dimensions the " +
        s"database doesn't record); skipped $panosWithoutBackup panos with no self-hosted image, " +
        s"$dimsMismatch labels " +
        s"on a dimension mismatch and $outOfFrame labels outside the image; recorded provenance for " +
        s"$provenanceExplore Explore-frame and $provenanceWindow pano-window crops, $provenanceUnresolved " +
        s"unresolved; $errors errors."

    /** The counts as stored against the run's `background_job_run` row, shared by the nightly and manual triggers. */
    def runDetails: JsObject = Json.obj(
      "crop_rule_version"     -> CropSizingRule.Version,
      "panos_opened"          -> panosOpened,
      "panos_without_backup"  -> panosWithoutBackup,
      "crops_written"         -> cropsWritten,
      "shifted_vertically"    -> shiftedVertically,
      "out_of_frame"          -> outOfFrame,
      "dims_mismatch"         -> dimsMismatch,
      "dims_unverified"       -> dimsUnverified,
      "provenance_explore"    -> provenanceExplore,
      "provenance_window"     -> provenanceWindow,
      "provenance_unresolved" -> provenanceUnresolved,
      "errors"                -> errors
    )
  }

  /**
   * The width `POST /saveImage` stores the Explore-canvas snapshot at (2x the 720-wide logical canvas, for retina
   * density); the height follows the frame the label was placed in (`exploreSnapshotSize`), 960 for the boxed 720x480
   * tool. The same 1440 as [[CropGeometry.MaxStoredWidth]], which is why a wide pano window is not told from a
   * snapshot by size.
   */
  val ExploreFrameCropWidth: Int  = 1440
  val ExploreFrameCropHeight: Int = 960 // The boxed 720x480 frame's snapshot height; the specs plant crops at it.

  /**
   * The size a snapshot of a labeling frame is stored at: [[ExploreFrameCropWidth]] wide, the frame's aspect ratio
   * kept (#5085). The one place the height is rounded, so the stored file and the reconcile pass agree.
   */
  def exploreSnapshotSize(canvasWidth: Int, canvasHeight: Int): (Int, Int) =
    (ExploreFrameCropWidth, math.max(1, math.round(ExploreFrameCropWidth.toDouble * canvasHeight / canvasWidth).toInt))

  /**
   * The shapes a browser snapshot may have, as width:height: a phone-tall portrait window through an ultrawide one.
   * The stored size follows the upload's aspect ratio, so `POST /saveImage` refuses an upload outside this band, or
   * over [[SnapshotMaxSourcePixels]], on its declared size before decoding it: a 1x300 file of a hundred bytes would
   * otherwise become a 1440x432,000 raster.
   */
  val SnapshotAspectRange: (Double, Double) = (0.5, 4.0)

  /**
   * The tallest real snapshot is 1440x2880, 4.15 megapixels (`Canvas.CROP_MAX_WIDTH`, the aspect floor above); little
   * headroom over that, since each decode holds the whole raster in memory.
   */
  val SnapshotMaxSourcePixels: Long = 6000000L

  /**
   * The formats a browser canvas produces. ImageIO would otherwise also decode TIFF, BMP, GIF and WBMP.
   */
  val SnapshotFormats: Set[String] = Set("jpeg", "png")

  /** Whether an upload of this declared size is worth decoding as a snapshot of a labeling frame. */
  def acceptsSnapshot(width: Int, height: Int): Boolean = {
    val aspect                 = width.toDouble / height
    val (minAspect, maxAspect) = SnapshotAspectRange
    width > 0 && height > 0 && aspect >= minAspect && aspect <= maxAspect &&
    width.toLong * height <= SnapshotMaxSourcePixels
  }

  /**
   * How `POST /saveImage` ended. Everything but [[SnapshotOutcome.Stored]] left the crop store, the cached share
   * preview and `label_crop` exactly as they were.
   */
  enum SnapshotOutcome {

    /** Written at this size. */
    case Stored(width: Int, height: Int)

    /** The city doesn't keep crops (`config.make_crops`), so its Explore never uploads one. */
    case CropsDisabled

    /** No label has the id the upload names. */
    case LabelNotFound

    /** The label is someone else's. */
    case NotOwner

    /** The declared label type isn't the label's. */
    case WrongType

    /** The label was placed in the tutorial, whose labels have no crops. */
    case TutorialLabel

    /** The label already has a crop, the labeler's or the job's; a crop is written once. */
    case AlreadyHasCrop

    /** The upload isn't a picture of a labeling frame; `reason` is safe to send back. */
    case Rejected(reason: String)

    /** The write failed; the cause is in the server log. */
    case Failed
  }

  /**
   * Why a snapshot may not be stored for this label, before anything is decoded; `None` when it may.
   *
   * Only the label's creator, only its real type, and only while it has no crop: every card and share preview shows
   * what the crop store holds. A deleted label is accepted on purpose: one placed and deleted before the first flush
   * is still inserted and its upload still fires.
   *
   * @param cropExists Whether a crop file is already stored for the label under its real type.
   */
  def snapshotRefusal(
      label: Option[Label],
      userId: String,
      declaredType: String,
      cropExists: Boolean
  ): Option[SnapshotOutcome] = label match {
    case None                                        => Some(SnapshotOutcome.LabelNotFound)
    case Some(l) if l.userId != userId               => Some(SnapshotOutcome.NotOwner)
    case Some(l) if l.labelType.name != declaredType => Some(SnapshotOutcome.WrongType)
    case Some(l) if l.tutorial                       => Some(SnapshotOutcome.TutorialLabel)
    case Some(_) if cropExists                       => Some(SnapshotOutcome.AlreadyHasCrop)
    case Some(_)                                     => None
  }

  /**
   * An Explore-frame crop is uploaded in the labeler's session, so a crop written later than this was cut by the job.
   *
   * Read off mtime, a property of the filesystem rather than of the crop: a store restored from backup, `cp`'d, or
   * `rsync`'d without `-t`/`-a` carries the copy's time and every snapshot then looks job-cut, so moving a store is
   * a decision about `label_crop` too (`docs/deployment-and-stages.md`).
   */
  val ExploreUploadWindow: Duration = Duration.ofDays(1)

  /**
   * Cuts a window out of the panorama behind `reader`, keeping only the window's own pixels and stitching the two
   * runs of a window that crosses the equirectangular seam.
   *
   * What a region read saves is memory, not decoding: ImageIO walks the compressed stream from the start every time
   * ([[ImageUtils.readRegion]]), so a pano costs one pass per window. Bounding the peak raster is the whole point —
   * cutting a second window is cheap in memory and is not free in CPU.
   *
   * @param reader    A reader from [[ImageUtils.withReader]].
   * @param box       The window, per [[CropGeometry.computeCropBox]].
   * @param panoWidth The pano's width, which decides where the seam is.
   * @return          The window, `box.width` x `box.height`, opaque RGB.
   */
  def cutWindow(reader: ImageReader, box: CropBox, panoWidth: Int): BufferedImage = {
    val out = BufferedImage(box.width, box.height, BufferedImage.TYPE_INT_RGB)
    val g   = out.createGraphics()
    try {
      CropGeometry.segments(box, panoWidth).foreach { segment =>
        val run = ImageUtils.readRegion(reader, segment.srcX, box.top, segment.width, box.height)
        val _   = g.drawImage(run, segment.dstX, 0, null)
      }
    } finally g.dispose()
    out
  }

  /**
   * The stored form of a cut window: at most [[CropGeometry.MaxStoredWidth]] wide, never upscaled. A 3:2 window's
   * long edge is its width, so the shared longest-edge cap is exactly the width cap.
   */
  def storedCrop(window: BufferedImage): BufferedImage =
    ImageUtils.scaleToMaxEdge(window, CropGeometry.MaxStoredWidth)

  /**
   * The size [[storedCrop]] writes a window of `box`'s size at, without cutting it: the width cap applied, the
   * height rounded as `ImageUtils.scaleToMaxEdge` rounds it.
   */
  def storedSize(box: CropBox): (Int, Int) = {
    val scale = math.min(1.0, CropGeometry.MaxStoredWidth.toDouble / math.max(box.width, box.height))
    (math.max(1, math.round(box.width * scale).toInt), math.max(1, math.round(box.height * scale).toInt))
  }

  /** The window the crop job cuts for a label, and the label's `(x, y)` in it as fractions. */
  def windowFor(panoX: Int, panoY: Int, panoWidth: Int, panoHeight: Int): (CropBox, (Double, Double)) = {
    val window = CropSizingRule.windowWidth(panoY.toDouble, panoWidth, panoHeight)
    val box    = CropGeometry.computeCropBox(panoX.toDouble, panoY.toDouble, window, panoWidth, panoHeight)
    (box, CropGeometry.labelFractionInCrop(panoX.toDouble, panoY.toDouble, box, panoWidth))
  }

  /**
   * Where a label is in its Explore-frame crop: the canvas click as a fraction of the frame it was made in (720x480
   * for the boxed tool; the window's aspect in immersive mode, #5085). Clamped, because a few historic rows carry a
   * canvas position outside the frame (a click recorded mid-pan), and a marker pinned to the nearest edge is the same
   * thing those rows have always drawn.
   */
  def exploreFrameMarker(canvasX: Int, canvasY: Int, canvasWidth: Int, canvasHeight: Int): CropMarker = CropMarker(
    clampFraction(canvasX.toDouble / canvasWidth),
    clampFraction(canvasY.toDouble / canvasHeight)
  )

  /**
   * Where a label is on the Street View still that stands in for a missing crop. The still is requested at the boxed
   * frame's 3:2 (`PanoDataService.staticStillUrl`, rounded to whole pixels) at the label's horizontal field of view
   * whatever the frame was, so a frame of another aspect sits in it vertically centered: the port of
   * `util.misc.labelMarkerFraction`'s still case (#5085), which reads the still's aspect as the same exact 3:2. The
   * identity for the boxed 720x480 frame.
   */
  def stillMarker(canvasX: Int, canvasY: Int, canvasWidth: Int, canvasHeight: Int): CropMarker = {
    val stillAspect = LabelPointTable.canvasWidth.toDouble / LabelPointTable.canvasHeight
    val frameAspect = canvasWidth.toDouble / canvasHeight
    CropMarker(
      clampFraction(canvasX.toDouble / canvasWidth),
      clampFraction(0.5 + (canvasY.toDouble / canvasHeight - 0.5) * (stillAspect / frameAspect))
    )
  }

  private def clampFraction(f: Double): Double = math.min(1.0, math.max(0.0, f))
}

/**
 * Per-label crop images cut from the self-hosted panorama store (#4865).
 *
 * Derived data, regenerated by a nightly reconciliation job rather than written inline with any submission:
 * generation is idempotent and order-independent, so a label can't be stranded by arriving before its pano's pixels,
 * and a change to the crop geometry is a matter of deleting the store and letting the job rebuild it. The job cuts
 * label-sized windows only — never a whole-pano display copy. Precomputing one for every wide pano nightly is what
 * OOM-killed prod JVMs (#5239): not because the app can't downscale a pano ([[PanoDisplayCopyService]] does it in
 * ~105 MB) but because doing it for a whole store, for copies almost nothing displays, was never worth it.
 */
@ImplementedBy(classOf[CropServiceImpl])
trait CropService {

  /**
   * Records the provenance of every crop on disk that has none, and cuts a crop for every live label that has none
   * and whose pano has a self-hosted image. At most one run at a time: a second call while one is in flight fails
   * with [[IllegalStateException]].
   */
  def generateMissingCrops(): Future[CropRunResult]

  /** Whether a run is in flight. */
  def isRunning: Boolean

  /**
   * Stores the browser's snapshot of the Explore canvas as a label's crop (`POST /saveImage`), if
   * [[CropService.snapshotRefusal]] allows. Create-only: two uploads for one label store exactly one.
   *
   * @param declaredType The label type the upload names, which has to be the label's own.
   * @param base64Image  The image, base64 without the `data:` prefix.
   * @return What happened; never a failed future for anything the upload itself can cause.
   */
  def storeExploreSnapshot(
      labelId: Int,
      userId: String,
      declaredType: String,
      base64Image: String
  ): Future[SnapshotOutcome]

  /**
   * Records that a label's crop is the browser's snapshot of the Explore canvas (`POST /saveImage`), so the label is
   * at its canvas fraction in it. A label with no `label_point` row yet is logged and skipped: the reconcile pass
   * records it on the next run.
   */
  def recordExploreFrameCrop(labelId: Int, width: Int, height: Int): Future[Unit]

  /** Where the label is in its crop, or `None` when nothing has recorded it yet. */
  def cropMarker(labelId: Int): Future[Option[CropMarker]]

  /** [[cropMarker]] for many labels at once, keyed by label id; a label with no row is absent. */
  def cropMarkers(labelIds: Seq[Int]): Future[Map[Int, CropMarker]]

  /**
   * A label's crop scaled down to [[CropService.ThumbnailMaxEdge]] as a JPEG, for a page showing many at once: a crop
   * is a PNG of a few MB, so a page of them, or a PDF saved from one, runs to around a hundred MB. Built on first request
   * and cached beside the share previews, since it can always be rebuilt; rebuilt if the crop has changed since.
   *
   * @return The thumbnail, or None when the label has no crop.
   */
  def cropThumbnail(labelId: Int, labelType: LabelType): Future[Option[File]]
}

@Singleton
class CropServiceImpl @Inject() (
    protected val dbConfigProvider: DatabaseConfigProvider,
    panoDataService: PanoDataService,
    labelTable: LabelTable,
    labelPointTable: LabelPointTable,
    labelCropTable: LabelCropTable,
    panoDataTable: PanoDataTable,
    shareImageCache: ShareImageCache,
    configService: ConfigService,
    cpuEc: CpuIntensiveExecutionContext
)(using ec: ExecutionContext, mat: Materializer)
    extends CropService
    with HasDatabaseConfigProvider[MyPostgresProfile] {

  private val logger = Logger(this.getClass)

  private val cropsDir: File = File(panoDataService.getCropDirectory)

  private val running = AtomicBoolean(false)

  /** Mutable tallies for one run; `result` freezes them. The crop pass also collects the rows it has to write. */
  private class Counts {
    var panosOpened, panosWithoutBackup, cropsWritten, shiftedVertically, outOfFrame, dimsMismatch, dimsUnverified,
        provenanceExplore, provenanceWindow, provenanceUnresolved, errors = 0

    val provenance = Seq.newBuilder[LabelCrop]

    def result: CropRunResult = CropRunResult(
      panosOpened, panosWithoutBackup, cropsWritten, shiftedVertically, outOfFrame, dimsMismatch, dimsUnverified,
      provenanceExplore, provenanceWindow, provenanceUnresolved, errors
    )
  }

  def isRunning: Boolean = running.get()

  def generateMissingCrops(): Future[CropRunResult] = {
    if (!running.compareAndSet(false, true)) {
      Future.failed(IllegalStateException("A crop generation run is already in progress."))
    } else {
      val counts = Counts()
      // Future.delegate so that a synchronous throw (an unreadable crop store, say) still releases the guard.
      Future
        .delegate {
          for {
            existing   <- Future(existingCropIds())(using cpuEc)
            _          <- reconcileProvenance(existing, counts)
            candidates <- cropCandidates(existing)
            backed     <- Future(cutCrops(candidates, counts))(using cpuEc)
            _          <- writeProvenance(counts.provenance.result())
            _          <- markHasBackup(backed)
          } yield counts.result
        }
        .andThen { case _ => running.set(false) }
    }
  }

  def storeExploreSnapshot(
      labelId: Int,
      userId: String,
      declaredType: String,
      base64Image: String
  ): Future[SnapshotOutcome] = {
    configService.getMakeCrops.flatMap {
      case false => Future.successful(SnapshotOutcome.CropsDisabled)
      case true  =>
        db.run(labelTable.find(labelId)).flatMap {
          case None        => Future.successful(SnapshotOutcome.LabelNotFound)
          case Some(label) =>
            val cropExists = panoDataService.cropExists(labelId, label.labelType)
            snapshotRefusal(Some(label), userId, declaredType, cropExists) match {
              case Some(refusal) => Future.successful(refusal)
              case None          => writeAndRecord(labelId, label.labelType, base64Image)
            }
        }
    }
  }

  /** Decodes and writes off the request threads, then drops the stale share preview and records the crop. */
  private def writeAndRecord(labelId: Int, labelType: LabelType, base64Image: String): Future[SnapshotOutcome] = {
    Future(writeSnapshot(labelId, labelType, base64Image))(using cpuEc).flatMap {
      case stored @ SnapshotOutcome.Stored(width, height) =>
        // The label's social-preview image may have been built and cached before this crop existed, from a Street
        // View still or the branded placeholder. That cache never expires, so drop it here (#4726).
        shareImageCache.invalidate(labelId)
        // Best effort: the crop is on disk either way, and the reconcile pass records any row this misses.
        recordExploreFrameCrop(labelId, width, height)
          .recover { case NonFatal(e) => logger.warn(s"Could not record crop provenance for label $labelId: $e") }
          .map(_ => stored)
      case other => Future.successful(other)
    }
  }

  /**
   * Decodes an upload and stores it [[ExploreFrameCropWidth]] wide, keeping its aspect ratio.
   *
   * The width is normalized; the height is not, because the marker every card draws is a fraction of the crop and
   * squashing an immersive-mode frame to 3:2 would move the labeled spot (#5085).
   *
   * The file appears complete or not at all, and only if the label has none, since the job skips a label that has a
   * crop (#5229): the PNG is written under a temporary name and hard-linked to the real one, which fails if the name
   * is taken (a rename would replace). So the crop store needs a filesystem with hard links.
   */
  private def writeSnapshot(labelId: Int, labelType: LabelType, base64Image: String): SnapshotOutcome = {
    val target = panoDataService.cropFile(labelId, labelType.name).toPath
    try {
      // Checked again here because two uploads for one label can run at once.
      if (Files.exists(target)) SnapshotOutcome.AlreadyHasCrop
      else {
        Try(Base64.getDecoder.decode(base64Image)).toOption match {
          case None             => SnapshotOutcome.Rejected("The upload is not base64.")
          case Some(imageBytes) =>
            ImageUtils.decodeAccepted(imageBytes, SnapshotFormats, acceptsSnapshot) match {
              case Left(ImageUtils.DecodeRefusal.NotAccepted) =>
                SnapshotOutcome.Rejected("The upload is not a JPEG or PNG image.")
              case Left(ImageUtils.DecodeRefusal.BadSize(srcW, srcH)) =>
                SnapshotOutcome.Rejected(s"Refusing a ${srcW}x$srcH upload: not the shape of a labeling frame.")
              case Left(ImageUtils.DecodeRefusal.Undecodable(_)) =>
                SnapshotOutcome.Rejected("The upload could not be decoded as an image.")
              case Right(source) =>
                val (w, h) = exploreSnapshotSize(source.getWidth, source.getHeight)
                // The usual snapshot is already 1440 wide; rescaling it would only cost a second raster.
                val sized = if (source.getWidth == w && source.getHeight == h) source else resize(source, w, h)
                if (linkIntoPlace(target, ImageUtils.writePngBytes(sized), labelId)) SnapshotOutcome.Stored(w, h)
                else SnapshotOutcome.AlreadyHasCrop
            }
        }
      }
    } catch {
      case NonFatal(e) =>
        logger.error(s"Could not store the snapshot crop of label $labelId at $target", e)
        SnapshotOutcome.Failed
    }
  }

  /**
   * Publishes `png` at `target` only if nothing is there, all of it or none of it.
   *
   * @return False when `target` already exists; it is left untouched.
   */
  private def linkIntoPlace(target: java.nio.file.Path, png: Array[Byte], labelId: Int): Boolean = {
    val dir = target.getParent
    val _   = Files.createDirectories(dir)
    // Not Files.createTempFile: it creates the file owner-only, and the crop keeps the mode it was linked with.
    val temp = dir.resolve(s".crop_$labelId.${UUID.randomUUID()}.tmp")
    try {
      val _ = Files.write(temp, png, StandardOpenOption.CREATE_NEW, StandardOpenOption.WRITE)
      try {
        val _ = Files.createLink(target, temp)
        true
      } catch { case _: FileAlreadyExistsException => false }
    } finally {
      val _ = Files.deleteIfExists(temp)
    }
  }

  /** Scales to exactly `newWidth` x `newHeight`, keeping the source's pixel format. */
  private def resize(img: BufferedImage, newWidth: Int, newHeight: Int): BufferedImage = {
    val scaled = img.getScaledInstance(newWidth, newHeight, Image.SCALE_SMOOTH)
    val out    = BufferedImage(newWidth, newHeight, img.getType)
    val g2d    = out.createGraphics()
    try { val _ = g2d.drawImage(scaled, 0, 0, null) }
    finally g2d.dispose()
    out
  }

  def recordExploreFrameCrop(labelId: Int, width: Int, height: Int): Future[Unit] = {
    db.run(
      labelPointTable.labelPoints
        .filter(_.labelId === labelId)
        .map(p => (p.canvasX, p.canvasY, p.canvasWidth, p.canvasHeight))
        .result
        .headOption
    ).flatMap {
      case Some((canvasX, canvasY, canvasWidth, canvasHeight)) =>
        val marker = exploreFrameMarker(canvasX, canvasY, canvasWidth, canvasHeight)
        val row    = LabelCrop(
          labelId, CropSource.ExploreFrame, marker.x, marker.y, width, height, None, OffsetDateTime.now
        )
        db.run(labelCropTable.upsert(row)).map(_ => ())
      case None =>
        logger.warn(s"Label $labelId has a crop but no label_point row yet; its provenance waits for the crop job.")
        Future.unit
    }
  }

  def cropMarker(labelId: Int): Future[Option[CropMarker]] = db.run(labelCropTable.get(labelId)).map(_.map(_.marker))

  def cropMarkers(labelIds: Seq[Int]): Future[Map[Int, CropMarker]] =
    db.run(labelCropTable.getMany(labelIds)).map(_.view.mapValues(_.marker).toMap)

  def cropThumbnail(labelId: Int, labelType: LabelType): Future[Option[File]] = {
    val crop      = panoDataService.cropFile(labelId, labelType.name)
    val thumbnail = File(File(shareImageCache.dir, ThumbnailDirName), s"crop_$labelId.jpg")
    if (!crop.isFile) Future.successful(None)
    // A missing thumbnail's lastModified is 0, so this also covers the first request.
    else if (thumbnail.lastModified() >= crop.lastModified()) Future.successful(Some(thumbnail))
    else
      Future {
        // A crop too damaged to decode (#5229) is the same to a caller as no crop: there's nothing to show.
        Try(Option(ImageIO.read(crop)))
          .recover { case NonFatal(e) =>
            logger.warn(s"Couldn't decode the crop of label $labelId for a thumbnail.", e)
            None
          }
          .toOption
          .flatten
          .map { image =>
            val _ = thumbnail.getParentFile.mkdirs()
            ImageUtils.writeJpeg(ImageUtils.scaleToMaxEdge(image, ThumbnailMaxEdge), thumbnail, ThumbnailJpegQuality)
            thumbnail
          }
      }(using cpuEc)
  }

  private val CropFileName = """crop_(\d+)\.png""".r

  /** The labels that already have a crop, by listing each type's directory once rather than stat-ing per label. */
  private def existingCropIds(): Map[LabelType, Set[Int]] = {
    LabelType.ordered.iterator.map { labelType =>
      val dir = File(cropsDir, labelType.name)
      val ids =
        if (!dir.isDirectory) Set.empty[Int]
        else
          Using.resource(Files.list(dir.toPath)) { paths =>
            paths.iterator().asScala.map(_.getFileName.toString).collect { case CropFileName(id) => id.toInt }.toSet
          }
      labelType -> ids
    }.toMap
  }

  /** Every live label without a crop, streamed from the whole label table and filtered as rows arrive. */
  private def cropCandidates(existing: Map[LabelType, Set[Int]]): Future[Seq[CropCandidate]] = {
    Source
      .fromPublisher(
        db.stream(labelTable.getCropCandidates.transactionally.withStatementParameters(fetchSize = 1000))
      )
      .filterNot(c => existing.getOrElse(c.labelType, Set.empty).contains(c.labelId))
      .runWith(Sink.seq)
  }

  /**
   * Records the provenance of every crop on disk with no `label_crop` row (#2660), a batch at a time: the first run
   * over a large city visits every crop it has, so nothing here holds the whole store in memory.
   */
  private def reconcileProvenance(existing: Map[LabelType, Set[Int]], counts: Counts): Future[Unit] = {
    Source
      .fromPublisher(
        db.stream(labelTable.getLabelsWithoutCropProvenance.transactionally.withStatementParameters(fetchSize = 1000))
      )
      .filter(c => existing.getOrElse(c.labelType, Set.empty).contains(c.labelId))
      .grouped(labelCropTable.UpsertBatchSize)
      .mapAsync(parallelism = 1) { batch =>
        Future(batch.flatMap(classifyProvenance(_, counts)))(using cpuEc).flatMap(writeProvenance)
      }
      .runWith(Sink.ignore)
      .map(_ => ())
  }

  /**
   * Decides which writer produced a crop with no row, and where its label is (#2660).
   *
   * Two writers share the path. The browser's snapshot is [[ExploreFrameCropWidth]] wide at the aspect ratio of the
   * label's frame ([[exploreSnapshotSize]]), give or take the pixels the upload path's rounding can add
   * ([[snapshotSizeAgrees]]); the job's window is stored at the size [[storedSize]] gives its box — which is the
   * same 1440x960 whenever the window was at least that wide, so size settles most cases and not all. Where it
   * cannot, the file's age does: an Explore upload lands within [[ExploreUploadWindow]] of the label, and an AI label
   * never had a browser to upload one. A pano whose frame is recorded nowhere, not in `pano_data`, not in the store,
   * leaves the window uncomputable, so the crop is counted unresolved and left for a run that can read it.
   *
   * No branch calls a crop a snapshot on size alone: the window is recomputed from `pano_data` and the store *as they
   * are now*, so a re-scrape, a replaced file or a later rule can make a real job window disagree on size. The two
   * errors are not symmetric — an unresolved crop costs a warning a night, while a wrongly resolved one writes the
   * canvas fraction this table exists to end and then stops the pass ever looking again.
   *
   * @return The row to write, or `None` when the crop could not be classified.
   */
  private def classifyProvenance(c: ProvenanceCandidate, counts: Counts): Option[LabelCrop] = {
    val file = panoDataService.cropFile(c.labelId, c.labelType.name)
    try {
      val (fileW, fileH) = ImageUtils.withReader(file)((_, w, h) => (w, h))
      val isExploreSize  = snapshotSizeAgrees(exploreSnapshotSize(c.canvasWidth, c.canvasHeight), (fileW, fileH))
      val panoDims       = (c.panoWidth, c.panoHeight) match {
        case (Some(w), Some(h)) => Some((w, h))
        case _                  => storedPanoDims(c.panoId)
      }
      // `cutCrop` refuses a y outside the pano, so the job cannot have produced this file and no window registers it.
      val frame               = panoDims.filter { case (_, ph) => c.panoY >= 0 && c.panoY < ph }
      val window              = frame.map { case (pw, ph) => windowFor(c.panoX, c.panoY, pw, ph) }
      val windowSizeMatch     = window.exists { case (box, _) => sizesAgree(storedSize(box), (fileW, fileH)) }
      val writtenAfterSession =
        Duration
          .between(c.timeCreated.toInstant, Instant.ofEpochMilli(file.lastModified()))
          .compareTo(ExploreUploadWindow) > 0

      def explore: Option[LabelCrop] = {
        counts.provenanceExplore += 1
        val m = exploreFrameMarker(c.canvasX, c.canvasY, c.canvasWidth, c.canvasHeight)
        Some(LabelCrop(c.labelId, CropSource.ExploreFrame, m.x, m.y, fileW, fileH, None, OffsetDateTime.now))
      }
      def panoWindow: Option[LabelCrop] = window.flatMap { case (_, (fx, fy)) =>
        // A fraction outside the image fails `label_crop`'s CHECK, and one rejected row fails its whole batch.
        if (!isFraction(fx) || !isFraction(fy)) unresolved(f"its window does not contain it ($fx%.3f, $fy%.3f)")
        else {
          counts.provenanceWindow += 1
          shareImageCache.invalidate(c.labelId) // Composited with the marker at the canvas fraction.
          Some(
            LabelCrop(
              c.labelId, CropSource.PanoWindow, fx, fy, fileW, fileH, Some(CropSizingRule.Version), OffsetDateTime.now
            )
          )
        }
      }
      def unresolved(reason: String): Option[LabelCrop] = {
        counts.provenanceUnresolved += 1
        logger.warn(s"Label ${c.labelId}: cannot tell what wrote its ${fileW}x$fileH crop ($reason); leaving it.")
        None
      }

      val couldBeSnapshot = isExploreSize && !c.aiGenerated && !writtenAfterSession
      if (window.isEmpty) {
        if (couldBeSnapshot) explore
        else if (frame.isEmpty && panoDims.nonEmpty)
          unresolved(s"pano_y ${c.panoY} is outside the pano, so neither writer's window can be recomputed")
        else unresolved("no pano frame to recompute the window from")
      } else if (windowSizeMatch && !isExploreSize) panoWindow
      else if (!windowSizeMatch && isExploreSize) {
        if (couldBeSnapshot) explore
        else unresolved("snapshot-sized, but the job's window disagrees and nothing says a browser wrote it")
      } else if (windowSizeMatch) { // Both writers would have produced this size; the same three signals decide.
        if (couldBeSnapshot) explore else panoWindow
      } else unresolved("neither writer produces this size")
    } catch {
      case NonFatal(e) =>
        counts.errors += 1
        logger.warn(s"Label ${c.labelId}: cannot read its crop ${file.getPath}: $e")
        None
    }
  }

  /** What `label_crop`'s marker CHECK constraints accept. */
  private def isFraction(f: Double): Boolean = f >= 0.0 && f <= 1.0

  /** The stored file's height is rounded by the resampler, so a unit of slack; the width cap is exact. */
  private def sizesAgree(expected: (Int, Int), actual: (Int, Int), slack: Int = 1): Boolean = {
    val (expectedWidth, expectedHeight) = expected
    val (actualWidth, actualHeight)     = actual
    expectedWidth == actualWidth && math.abs(expectedHeight - actualHeight) <= slack
  }

  /**
   * Whether a file is the browser's snapshot of a frame, to within the rounding the upload path can add: the
   * browser rounds its canvas to whole pixels, and `POST /saveImage` scales a canvas narrower than 1440 up, which
   * multiplies that rounding (a 584-wide boxed canvas stores as 1440x962).
   */
  private def snapshotSizeAgrees(expected: (Int, Int), actual: (Int, Int)): Boolean =
    sizesAgree(expected, actual, slack = 2)

  /** The pano's frame from its header in the store, for a `pano_data` row that records none. */
  private def storedPanoDims(panoId: String): Option[(Int, Int)] =
    panoDataService.localBackupImageFile(panoId).flatMap { file =>
      try Some(ImageUtils.withReader(file)((_, w, h) => (w, h)))
      catch { case NonFatal(_) => None }
    }

  private def writeProvenance(rows: Seq[LabelCrop]): Future[Unit] =
    if (rows.isEmpty) Future.unit
    else
      db.run(labelCropTable.upsertAll(rows)).map(_ => ()).recover { case NonFatal(e) =>
        logger.warn(s"Failed to record crop provenance for ${rows.size} labels: ${e.getMessage}")
      }

  /**
   * Cuts the candidates' crops, one pano at a time so each file is opened once and never held whole in memory.
   *
   * @return The panos that turned out to be in the store, for [[markHasBackup]].
   */
  private def cutCrops(candidates: Seq[CropCandidate], counts: Counts): Seq[String] = {
    val backed = Seq.newBuilder[String]
    candidates.groupBy(_.panoId).foreach { case (panoId, labels) =>
      panoDataService.localBackupImageFile(panoId) match {
        case None       => counts.panosWithoutBackup += 1
        case Some(file) =>
          backed += panoId
          try {
            ImageUtils.withReader(file) { (reader, width, height) =>
              counts.panosOpened += 1
              // A pano never changes size, so a stored image of another size was stitched at the wrong size (the old
              // scraper upscaled small panos to 13312×6656): skip loudly rather than mis-centre.
              val recorded = labels.head
              if (recorded.panoWidth.exists(_ != width) || recorded.panoHeight.exists(_ != height)) {
                counts.dimsMismatch += labels.size
                logger.warn(
                  s"Pano $panoId: pano_data says ${recorded.panoWidth}x${recorded.panoHeight} but the stored image " +
                    s"is ${width}x$height; skipping its ${labels.size} labels rather than mis-centring their crops."
                )
              } else {
                // With no recorded dimensions the stored image is taken as the label's frame; a mis-stitched file
                // (above) can't be ruled out, so the run counts how often it had to assume.
                if (recorded.panoWidth.isEmpty || recorded.panoHeight.isEmpty) {
                  counts.dimsUnverified += labels.size
                  logger.warn(
                    s"Pano $panoId: pano_data records no dimensions, so nothing confirms its ${labels.size} labels " +
                      s"were placed on a ${width}x$height frame; cropping against the stored image anyway."
                  )
                }
                labels.foreach(label => cutCrop(reader, width, height, label, counts))
              }
            }
          } catch {
            case NonFatal(e) =>
              counts.errors += labels.size
              logger.warn(s"Pano $panoId: cannot read ${file.getPath}, skipping its ${labels.size} labels: $e")
          }
      }
    }
    backed.result()
  }

  private def cutCrop(reader: ImageReader, width: Int, height: Int, label: CropCandidate, counts: Counts): Unit = {
    // The poles are not adjacent, so a y outside the image would clamp to one and yield clean imagery of a place the
    // label is not in. x needs no such check: column 0 and column `width` are the same place, so any x wraps correctly.
    if (label.panoY < 0 || label.panoY >= height) {
      counts.outOfFrame += 1
      logger.warn(s"Label ${label.labelId} on pano ${label.panoId}: pano_y ${label.panoY} is outside the image.")
    } else {
      try {
        val (box, (fx, fy)) = windowFor(label.panoX, label.panoY, width, height)
        val crop            = storedCrop(cutWindow(reader, box, width))
        val target          = panoDataService.cropFile(label.labelId, label.labelType.name)
        val _               = target.getParentFile.mkdirs()
        ImageUtils.writePng(crop, target)
        // A share preview built before the crop existed would otherwise be served forever (#4726).
        shareImageCache.invalidate(label.labelId)
        // The row is written after the pass, in one batch; a run that dies in between leaves a crop the reconcile
        // pass classifies next time.
        counts.provenance += LabelCrop(
          label.labelId, CropSource.PanoWindow, fx, fy, crop.getWidth, crop.getHeight, Some(CropSizingRule.Version),
          OffsetDateTime.now
        )
        counts.cropsWritten += 1
        if (box.shifted) counts.shiftedVertically += 1
      } catch {
        case NonFatal(e) =>
          counts.errors += 1
          logger.warn(s"Failed to crop label ${label.labelId} on pano ${label.panoId}: $e")
      }
    }
  }

  /**
   * Records what the store turned out to hold: the disk is the truth about which panos are backed up and the row is
   * a cache of it (#4865). One statement rather than a round trip per pano — the crop pass is a single thread of the
   * CPU-intensive pool, and awaiting a network hop per pano would spend that thread on latency.
   */
  private def markHasBackup(panoIds: Seq[String]): Future[Unit] = {
    db.run(panoDataTable.markHasBackup(panoIds))
      .map(_ => ())
      .recover { case NonFatal(e) =>
        logger.warn(s"Failed to update has_backup for ${panoIds.size} panos: ${e.getMessage}")
      }
  }
}
