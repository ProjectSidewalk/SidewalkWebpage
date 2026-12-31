package controllers

import controllers.base.*
import models.auth.{DefaultEnv, WithAdmin}
import models.label.AccessImpact
import models.label.{CropMarker, LabelMetadata, LabelType}
import models.pano.PanoSource
import models.story.StoryForView
import models.user.SidewalkUserWithRole
import models.utils.ImageUtils
import play.api.i18n.Messages
import play.api.libs.ws.WSClient
import play.api.mvc.*
import play.api.{Configuration, Environment, Logger}
import play.silhouette.api.Silhouette
import play.twirl.api.Html
import service.{
  AuthenticationService,
  ConfigService,
  CropService,
  GoldExampleService,
  LabelService,
  PanoDataService,
  ShareImageCache,
  StoryService
}

import java.awt.RenderingHints
import java.awt.image.BufferedImage
import java.io.{ByteArrayInputStream, File}
import java.time.{LocalDate, YearMonth}
import java.time.format.DateTimeFormatter
import javax.imageio.ImageIO
import javax.inject.*
import scala.concurrent.{ExecutionContext, Future}
import scala.util.Try
import scala.util.control.NonFatal

/**
 * Public social-share surface for a single label (issue #456).
 *
 * Exposes two account-free, crawler-reachable endpoints: `/label/:labelId` renders a lightweight single-label spotlight
 * page (label crop + read-only metadata + a small map of nearby labels) with Open Graph / Twitter Card meta so a pasted
 * link produces a rich preview, and `/label/:labelId/image` serves the unsigned, marker-composited preview image that
 * crawlers embed. The spotlight page deliberately does NOT load the full LabelMap: that page's `/labels/all` fetch is a
 * city's single most expensive endpoint, so pointing bot-crawled share URLs at it is wasteful (#456, Mikey review). The
 * nearby-labels map instead reads the cheap, bbox-bounded public `/v3/api/rawLabels` API. Neither endpoint creates a
 * user or sets a cookie; when there is no signed-in identity the shared default "anonymous" user is used for display.
 *
 * The admin's view of a label, `/admin/label/:labelId`, is the same page rendered in admin mode (#4633).
 */
@Singleton
class ShareController @Inject() (
    cc: CustomControllerComponents,
    val silhouette: Silhouette[DefaultEnv],
    config: Configuration,
    environment: Environment,
    ws: WSClient,
    configService: ConfigService,
    labelService: LabelService,
    panoDataService: PanoDataService,
    cropService: CropService,
    authenticationService: AuthenticationService,
    shareImageCache: ShareImageCache,
    storyService: StoryService,
    goldExampleService: GoldExampleService
)(using ec: ExecutionContext, assets: AssetsFinder)
    extends CustomBaseController(cc) {
  given Configuration = config
  private val logger  = Logger(this.getClass)

  // Fewest views the public page shows (#6260): a smaller number makes a label look ignored.
  private val MIN_PUBLIC_VIEWS = 5

  // When opens of the label card began being logged (#5139), so the earliest a view count can reach back to.
  private val VIEWS_LOGGED_SINCE = YearMonth.of(2026, 10)

  // The preview image is the same 3:2 shape as a stored crop (2x for retina), which suits summary_large_image cards.
  private val SHARE_IMAGE_WIDTH  = 1440
  private val SHARE_IMAGE_HEIGHT = 960

  // JPEG for the cached previews: the base imagery is already lossy (GSV/Mapillary JPEGs), every platform re-encodes
  // the card image into its own CDN, and 0.85 is visually transparent at card sizes while ~10-20x smaller than PNG —
  // which matters for crawler fetch timeouts and per-city cache volume.
  private val SHARE_IMAGE_JPEG_QUALITY = 0.85f

  // Ceiling on cached previews per city. The image endpoint is public and label ids are enumerable, so without a
  // ceiling a crawler sweep could write one JPEG per label id and fill the volume; at ~250KB each this caps the cache
  // near 2.5GB. Past it, the least-recently-served files are evicted (see evictStaleShareImages).
  private val MAX_CACHED_SHARE_IMAGES = 10000

  /**
   * Renders the public single-label spotlight page: the label's crop and read-only metadata as a hero, a small map of
   * nearby labels (fed by the cheap public `/v3/api/rawLabels` API), and per-label OG/Twitter meta in the <head>.
   * Reachable anonymously (no account created, no cookie set) so social crawlers can read the preview.
   *
   * A story share (#4722) appends `?storyId=<id>`; when it names a visible story on this label, the OG description
   * leads with that story's words and the client scrolls to and highlights it. Parsed leniently — share links live
   * in the wild for years, so any unusable value (malformed, deleted, hidden, another label's story) just renders
   * the plain label page rather than erroring.
   *
   * @param labelId The label to share.
   * @return `Ok` with the spotlight page, or `NotFound` if no such label exists.
   */
  def label(labelId: Int) = silhouette.UserAwareAction.async { implicit request =>
    val displayUser: Future[SidewalkUserWithRole] =
      request.identity.map(Future.successful).getOrElse(authenticationService.getDefaultAnonUser)
    displayUser.flatMap { user => renderLabelPage(labelId, user, request.identity, isAdmin = false) }
  }

  /**
   * Admin view of a label at /admin/label/:labelId: same as /label/:labelId, with the label detail card in admin mode.
   *
   * @param labelId The label to show.
   * @return `Ok` with the spotlight page in admin mode, or `NotFound` if no such label exists.
   */
  def adminLabel(labelId: Int) = cc.securityService.SecuredAction(WithAdmin()) { implicit request =>
    renderLabelPage(labelId, request.identity, Some(request.identity), isAdmin = true)
  }

  /**
   * Renders the spotlight page for a label, shared by the public share route and the admin's view of a label.
   *
   * @param labelId  The label to show.
   * @param user     The display user (the signed-in identity, or the shared anonymous user for a logged-out visit),
   *                 whose id resolves the label's metadata.
   * @param viewer   The request's real identity, if any: the visit log's user, and what the navbar is told, so a
   *                 sessionless visitor isn't reported as having a session (#6095).
   * @param isAdmin  Whether to render the label detail card in admin mode.
   * @return `Ok` with the page, or `NotFound` if no such label exists.
   */
  private def renderLabelPage(
      labelId: Int,
      user: SidewalkUserWithRole,
      viewer: Option[SidewalkUserWithRole],
      isAdmin: Boolean
  )(using
      request: RequestHeader
  ): Future[Result] = {
    val storyIdOpt: Option[Int] =
      request.getQueryString("storyId").flatMap(s => Try(s.trim.toInt).toOption).filter(_ > 0)

    labelService.getSingleLabelMetadata(labelId, user.userId).flatMap {
      case None       => Future.successful(NotFound(s"No label found with ID: $labelId"))
      case Some(meta) =>
        for {
          commonData  <- configService.getCommonPageData(request2Messages.lang)
          labelLatLng <- labelService.getLabelLatLng(labelId)
          // Resolved anonymously: the linked story feeds crawler-visible meta, so an author-only (hidden) story
          // must not surface even if its author is the one loading the page.
          linkedStory <- storyIdOpt
            .map(sid =>
              storyService
                .getStoriesForLabel(labelId, viewerUserId = None, isAdmin = false)
                .map(_.find(s => s.storyId == sid && !s.hidden))
            )
            .getOrElse(Future.successful(None))
          viewCount <- orNone(labelId, "views")(cc.loggingService.getLabelViews(labelId))
          pageLoads <-
            if (isAdmin) orNone(labelId, "page loads")(cc.loggingService.getSharePageLoads(labelId))
            else Future.successful(None)
          goldExample <- if (isAdmin) goldExampleService.find(labelId) else Future.successful(None)
        } yield {
          val visitSuffix: String = linkedStory.map(s => s"_storyId=${s.storyId}").getOrElse("")
          val visitEvent: String  =
            if (isAdmin) s"Visit_LabelView_Label=${labelId}_Admin=true" else s"Visit_SharedLabel=$labelId$visitSuffix"
          cc.loggingService.insert(viewer.map(_.userId), request.ipAddress, visitEvent)
          val shareMeta: Html = buildShareMeta(commonData, meta, linkedStory)
          val title: String   =
            if (isAdmin) s"Sidewalk - Label $labelId"
            else Messages("seo.title.label", Messages(meta.labelType.nameKey), commonData.currentCity.cityNameShort)
          Ok(
            views.html.apps.sharedLabel(
              commonData,
              title,
              viewer,
              meta,
              labelLatLng,
              cityNameOf(commonData),
              shareMeta,
              isAdmin,
              goldExample.map(_.reason.name),
              viewCaption = viewCount.filter(_ => !isAdmin).flatMap(viewCaption(_, meta.timestamp.toLocalDate)),
              adminViews = adminViews(viewCount, pageLoads)
            )
          )
        }
    }
  }

  /** The count, or None if it can't be read: a share page is worth showing without its view count (#6260). */
  private def orNone(labelId: Int, what: String)(count: Future[Int]): Future[Option[Int]] =
    count.map(Option(_)).recover { case NonFatal(e) =>
      logger.warn(s"Could not count the $what of label $labelId", e)
      None
    }

  /**
   * The line under the label's card that says how often it was viewed (#6260).
   *
   * @param views   How many times the label's card was opened.
   * @param labeled The day the label was made. Views of a newer label are counted from then.
   * @return The line in the page's language, or None when there are too few views to show.
   */
  private def viewCaption(views: Int, labeled: LocalDate)(using messages: Messages): Option[String] =
    Option.when(views >= MIN_PUBLIC_VIEWS) {
      val since     = Seq(VIEWS_LOGGED_SINCE, YearMonth.from(labeled)).max
      val sinceText =
        since.atDay(1).format(DateTimeFormatter.ofLocalizedPattern("yMMM").withLocale(messages.lang.toLocale))
      Messages("sharedlabel.views", views, sinceText)
    }

  /** The admin card's views row, e.g. "7 views · 73 page loads" (#6260). English, like the rest of that section. */
  private def adminViews(views: Option[Int], pageLoads: Option[Int]): String = {
    def count(n: Option[Int], noun: String): String =
      n.fold(s"$noun count unavailable")(n => f"$n%,d $noun${if (n == 1) "" else "s"}")
    s"${count(views, "view")} · ${count(pageLoads, "page load")}"
  }

  /**
   * Serves the label's social-preview image: the stored crop (or a fetched Google Street View still, or a branded
   * fallback) with the label-type marker composited on so the accessibility problem is highlighted. Public and unsigned
   * — this is the crawler-facing `og:image`, unlike the auth-gated `/cropImage` route. Results are cached to disk so
   * repeat crawler fetches are cheap and the URL stays stable.
   *
   * @param labelId The label whose preview image to serve.
   * @return `Ok` with an `image/jpeg`, or `NotFound` if no such label exists.
   */
  def shareImage(labelId: Int) = Action.async { implicit request =>
    val cachedFile = shareImageCache.fileFor(labelId)
    if (cachedFile.exists()) {
      Future.successful(serveImage(cachedFile))
    } else {
      for {
        commonData <- configService.getCommonPageData(request2Messages.lang)
        metaOpt    <- labelService.getSingleLabelMetadata(labelId, "")
        result     <- metaOpt match {
          case None       => Future.successful(NotFound(s"No label found with ID: $labelId"))
          case Some(meta) =>
            buildAndCacheShareImage(meta, commonData.imagerySource, cachedFile).map {
              case Some(file) => serveImage(file)
              case None       => serveLegacyOrFallbackImage(labelId)
            }
        }
      } yield result
    }
  }

  /**
   * Builds the localized share title. Problems ("I found an accessibility issue...") and everything else (positive
   * features like curb ramps, neutral types like occlusions — "Look what I found...") take opposite framings.
   */
  private def shareTitle(meta: LabelMetadata)(using messages: Messages): String = {
    val isProblem   = meta.labelType.accessImpact == AccessImpact.Problem
    val key: String = if (isProblem) "share.meta.title.issue" else "share.meta.title.feature"
    Messages(key, Messages(meta.labelType.nameKey))
  }

  /**
   * Builds the OG/Twitter meta block for a label's share page from localized, prod-absolute values. When the visit
   * came from a story-anchored share link (#4722), `linkedStory` carries that (visible) story: the shared URL keeps
   * its `?storyId=` anchor and the description leads with the storyteller's words — the scrape-based platforms
   * (Facebook, LinkedIn) build their card entirely from these tags, so client-side share text can't reach them.
   */
  private def buildShareMeta(
      commonData: service.CommonPageData,
      meta: LabelMetadata,
      linkedStory: Option[StoryForView]
  )(using messages: Messages): Html = {
    val base: String    = commonData.prodUrl.stripSuffix("/")
    val pageUrl: String =
      s"$base/label/${meta.labelId}" + linkedStory.map(s => s"?storyId=${s.storyId}").getOrElse("")
    // The generation rides along as a query param: platforms cache og:image by URL (Facebook until a manual
    // re-scrape), so a bumped cache on disk reaches an already-scraped card only if its URL changes too.
    val imageUrl: String = s"$base/label/${meta.labelId}/image?g=${ShareImageCache.Generation}"
    val typeName: String = Messages(meta.labelType.nameKey)
    val cityName: String = cityNameOf(commonData)
    // The description is short, fully-localized sentences joined in a fixed order, with the data-dependent ones
    // (address, severity, tags) included only when present. The address is Google's street-level string for the
    // label's pano, captured during Explore (#4489); it stays untranslated like tag names. Severity is stated only
    // for access-issue types — on positive features the same column encodes quality, not badness. Tag names are
    // stored untranslated; server-side tag localization is #4445.
    // A story-anchored share instead leads with the story excerpt; severity/tags would bury the person's words.
    val description: String = linkedStory match {
      case Some(story) =>
        Seq(
          Messages("share.meta.description.story", storyExcerpt(story.storyText)),
          Messages("share.meta.description.spotted", cityName),
          Messages("share.meta.description.cta")
        ).mkString(" ")
      case None =>
        Seq(
          Some(Messages("share.meta.description.spotted", cityName)),
          meta.panoMetadata.flatMap(_.address).map(a => Messages("share.meta.description.address", a)),
          meta.severity
            .filter(_ => meta.labelType.accessImpact == AccessImpact.Problem)
            .map(s => Messages("share.meta.description.severity", s)),
          Option(meta.tags)
            .filter(_.nonEmpty)
            .map(t => Messages("share.meta.description.tags", t.take(3).mkString(", "))),
          Some(Messages("share.meta.description.cta"))
        ).flatten.mkString(" ")
    }
    val imageAlt: String = Messages("share.meta.image.alt", typeName)
    views.html.common.shareMeta(
      shareTitle(meta), description, pageUrl, imageUrl, SHARE_IMAGE_WIDTH, SHARE_IMAGE_HEIGHT, imageAlt
    )
  }

  /**
   * A story's opening words at preview length: whitespace collapsed, cut at a word boundary near the cap (platforms
   * truncate OG descriptions around 160-200 characters anyway).
   */
  private[controllers] def storyExcerpt(text: String, cap: Int = 160): String = {
    val clean: String = text.trim.replaceAll("\\s+", " ")
    if (clean.length <= cap) clean
    else {
      val cut: String = clean.take(cap)
      // Break at the last word boundary unless it lands absurdly early (or nowhere — CJK text has no spaces).
      val lastSpace: Int = cut.lastIndexOf(' ')
      cut.take(if (lastSpace > cap - 30) lastSpace else cap).replaceAll("\\s+$", "") + "…"
    }
  }

  /** The formatted display name of the current deployment city (e.g. "Seattle, WA"), or "" if it can't be resolved. */
  private def cityNameOf(commonData: service.CommonPageData): String =
    commonData.allCityInfo.find(_.cityId == commonData.cityId).map(_.cityNameFormatted).getOrElse("")

  /** Where the cached previews live; resolved by ShareImageCache, which ImageController also invalidates through. */
  private[controllers] def shareImageDir: File = shareImageCache.dir

  /**
   * Resolves the base image for a label (stored crop → fetched GSV still → none), composites the label-type marker onto
   * it, and writes the result to the cache file.
   *
   * @return The written file, or `None` if no base image could be resolved (caller serves a branded fallback).
   */
  private def buildAndCacheShareImage(
      meta: LabelMetadata,
      imagerySource: PanoSource,
      cacheFile: File
  ): Future[Option[File]] = {
    // A build that had to fall back to a Street View still is only cacheable while the crop is still missing.
    // `ImageController` drops this cache as each crop lands (#4726), but that can only delete a file that already
    // exists — an invalidation arriving mid-build has nothing to delete and would be undone by the write below,
    // baking the stand-in in permanently. So note whether the crop was there when we started, and rebuild from the
    // real thing if it showed up while we were fetching.
    val cropFile: File             = panoDataService.cropFile(meta.labelId, meta.labelType.name)
    val cropExistedBefore: Boolean = cropFile.exists()

    baseImage(meta, imagerySource).flatMap {
      case Some(_) if !cropExistedBefore && cropFile.exists() =>
        buildAndCacheShareImage(meta, imagerySource, cacheFile) // Terminates: the retry sees the crop up front.
      case Some(base) =>
        markerFor(meta, onCrop = cropExistedBefore).map { marker =>
          val composited: BufferedImage = compositeMarker(base, meta.labelType, marker)
          cacheFile.getParentFile.mkdirs()
          writeJpeg(composited, cacheFile)
          if (cacheFile.exists()) {
            shareImageCache.dropLegacy(meta.labelId)
            evictStaleShareImages(cacheFile.getParentFile)
            Some(cacheFile)
          } else {
            logger.error(s"Failed to write share image: ${cacheFile.getPath}")
            None
          }
        }
      case None => Future.successful(None)
    }
  }

  /**
   * The marker for the base image: the `label_crop` row's for a stored crop (#2660), else the canvas fraction of the
   * label's frame for a crop nothing has recorded yet, else where the frame's point lands on the 3:2 Street View
   * still, which is only the frame itself for a boxed label (#5085).
   */
  private def markerFor(meta: LabelMetadata, onCrop: Boolean): Future[CropMarker] = {
    val (x, y, w, h) = (meta.canvasXY.x, meta.canvasXY.y, meta.canvasWidth, meta.canvasHeight)
    if (onCrop) cropService.cropMarker(meta.labelId).map(_.getOrElse(CropService.exploreFrameMarker(x, y, w, h)))
    else Future.successful(CropService.stillMarker(x, y, w, h))
  }

  /**
   * Evicts the least-recently-served cached previews once the per-city cache holds more than `maxFiles` of them.
   *
   * serveImage touches each file's mtime on every hit, so sorting by mtime approximates LRU. Runs on the cache-miss
   * path only (right after a build), where the O(n) directory listing is noise next to the imagery fetch + composite
   * it follows.
   *
   * Only previews count and only previews go — never the branded fallback or a `.tmp` another request is still
   * writing (unlinking that makes its atomic rename fail). Earlier-generation previews are ordinary candidates: they
   * are dropped per label as their replacement is built, and one that is still the only imagery left for its label
   * keeps getting served, so its mtime keeps it in; the rest are the oldest files here and age out first.
   */
  private[controllers] def evictStaleShareImages(dir: File, maxFiles: Int = MAX_CACHED_SHARE_IMAGES): Unit = {
    val cached =
      Option(dir.listFiles())
        .getOrElse(Array.empty[File])
        .filter(f => f.isFile && ShareImageCache.generationOf(f).isDefined)
    if (cached.length > maxFiles) {
      cached.sortBy(_.lastModified()).take(cached.length - maxFiles).foreach { f =>
        val _ = f.delete()
      }
    }
  }

  /** Reads the stored crop if present, else fetches the Google Street View still (GSV imagery only), else `None`. */
  private def baseImage(meta: LabelMetadata, imagerySource: PanoSource): Future[Option[BufferedImage]] = {
    val crop: File = panoDataService.cropFile(meta.labelId, meta.labelType.name)
    if (crop.exists()) {
      Future.successful(Option(ImageIO.read(crop)))
    } else {
      panoDataService.getServerImageUrl(meta.panoId, imagerySource, meta.pov.heading, meta.pov.pitch, meta.pov.zoom,
        meta.canvasWidth, meta.canvasHeight) match {
        case Some(url) =>
          ws.url(url)
            .get()
            .map { r =>
              // The still is requested with `return_error_code`, so missing imagery arrives as a 404 rather than as a
              // placeholder photo: any non-200 means there is no base image and the caller serves the branded fallback.
              if (r.status != 200) {
                // Anything but a 404 is Google refusing the request, which a wrong server key looks like.
                if (r.status != 404) logger.warn(s"GSV still for label ${meta.labelId} refused: HTTP ${r.status}")
                None
              } else Option(ImageIO.read(ByteArrayInputStream(r.bodyAsBytes.toArray)))
            }
            .recover { case e =>
              logger.warn(s"Failed to fetch GSV still for label ${meta.labelId}: ${e.getMessage}"); None
            }
        case None => Future.successful(None)
      }
    }
  }

  /**
   * Renders the base image onto a fixed SHARE_IMAGE_WIDTH×HEIGHT canvas and draws the label-type icon at the label's
   * canvas position so the shared preview points at the labeled spot. The output size is fixed (cover-scale, center-
   * crop) so the og:image:width/height the meta advertises is always true regardless of the base image's source
   * (stored crops are 1440×960 but GSV stills are 640×427), and cards stay high-res on every platform.
   */
  private[controllers] def compositeMarker(
      base: BufferedImage,
      labelType: LabelType,
      marker: CropMarker
  ): BufferedImage = {
    // RGB (not ARGB): the canvas is fully covered by the base photo, and ImageIO's JPEG writer rejects alpha.
    val out: BufferedImage = BufferedImage(SHARE_IMAGE_WIDTH, SHARE_IMAGE_HEIGHT, BufferedImage.TYPE_INT_RGB)
    val g                  = out.createGraphics()
    g.setRenderingHint(RenderingHints.KEY_INTERPOLATION, RenderingHints.VALUE_INTERPOLATION_BILINEAR)

    // Cover-scale: fill the canvas and center-crop the overflow rather than letterbox or stretch.
    val scale: Double = math.max(
      SHARE_IMAGE_WIDTH.toDouble / base.getWidth,
      SHARE_IMAGE_HEIGHT.toDouble / base.getHeight
    )
    val scaledW: Int = math.round(base.getWidth * scale).toInt
    val scaledH: Int = math.round(base.getHeight * scale).toInt
    val offX: Int    = (scaledW - SHARE_IMAGE_WIDTH) / 2
    val offY: Int    = (scaledH - SHARE_IMAGE_HEIGHT) / 2
    g.drawImage(base, -offX, -offY, scaledW, scaledH, null)

    // The colored "small" icon variant is the same marker family Gallery overlays on card photos, carrying the
    // label type's canonical color (the large `{name}.png` illustrations are grayscale).
    val iconFile: File = environment.getFile(s"public/${labelType.smallIconPath}")
    if (iconFile.exists()) {
      Option(ImageIO.read(iconFile)).foreach { icon =>
        val centerX: Int = (marker.x * scaledW).toInt - offX
        val centerY: Int = (marker.y * scaledH).toInt - offY
        // ~65px on the 2x-retina canvas = a 32px marker at display size, matching the map-marker scale.
        val iconW: Int = math.max(24, (SHARE_IMAGE_WIDTH * 0.045).toInt)
        val iconH: Int = (icon.getHeight.toDouble / icon.getWidth * iconW).toInt
        g.drawImage(icon, centerX - iconW / 2, centerY - iconH / 2, iconW, iconH, null)
      }
    }
    g.dispose()
    out
  }

  /**
   * Serves a cached JPEG with a long cache lifetime: a label's preview only changes when a crop lands (`invalidate`)
   * or the generation is bumped (a new `og:image` URL), and neither needs a client to re-fetch the same URL sooner.
   */
  private def serveImage(file: File): Result = {
    // Best-effort mtime touch so evictStaleShareImages approximates LRU; eviction order degrades gracefully if the
    // filesystem refuses.
    val _ = file.setLastModified(System.currentTimeMillis())
    Ok.sendFile(file, inline = true).as("image/jpeg").withHeaders("Cache-Control" -> "public, max-age=86400")
  }

  /** Writes the image to the given file as a quality-controlled, atomically-placed JPEG (see ImageUtils.writeJpeg). */
  private def writeJpeg(img: BufferedImage, file: File): Unit =
    ImageUtils.writeJpeg(img, file, SHARE_IMAGE_JPEG_QUALITY)

  /**
   * Branded fallback served when no pano image is available for a label: the logo centered on a white
   * SHARE_IMAGE_WIDTH×HEIGHT canvas, so even the fallback matches the dimensions the meta advertises. Built once per
   * city and cached alongside the per-label images, which the sweep leaves alone (it only evicts previews).
   */
  private def serveFallbackImage(): Result = {
    val cached: File = File(shareImageDir, "share_fallback.jpg")
    if (!cached.exists()) buildFallbackImage(cached)
    if (cached.exists()) serveImage(cached) else NotFound("No preview image available.")
  }

  /**
   * What to serve when no current-generation preview can be built: the label's preview from an earlier generation
   * if one survives (promoted to current, so the next request is a disk hit), else the branded fallback. A rebuild
   * only fails for a crop-less label whose still is gone too, so the old preview — the same photo, marker a little
   * off — is the last imagery there is for it.
   */
  private[controllers] def serveLegacyOrFallbackImage(labelId: Int): Result =
    shareImageCache.promoteLegacy(labelId).map(serveImage).getOrElse(serveFallbackImage())

  /** Renders the logo centered on a white fixed-size canvas to the given cache file (no-op if the logo is missing). */
  private[controllers] def buildFallbackImage(cached: File): Unit = {
    val logo: File = environment.getFile("public/images/sidewalk-logo.png")
    Option(if (logo.exists()) ImageIO.read(logo) else null).foreach { mark =>
      val out = BufferedImage(SHARE_IMAGE_WIDTH, SHARE_IMAGE_HEIGHT, BufferedImage.TYPE_INT_RGB)
      val g   = out.createGraphics()
      g.setRenderingHint(RenderingHints.KEY_INTERPOLATION, RenderingHints.VALUE_INTERPOLATION_BILINEAR)
      g.setColor(java.awt.Color.WHITE)
      g.fillRect(0, 0, SHARE_IMAGE_WIDTH, SHARE_IMAGE_HEIGHT)
      val markW: Int = (SHARE_IMAGE_WIDTH * 0.55).toInt
      val markH: Int = (mark.getHeight.toDouble / mark.getWidth * markW).toInt
      g.drawImage(mark, (SHARE_IMAGE_WIDTH - markW) / 2, (SHARE_IMAGE_HEIGHT - markH) / 2, markW, markH, null)
      g.dispose()
      cached.getParentFile.mkdirs()
      writeJpeg(out, cached)
    }
  }
}
