package service

import com.google.inject.ImplementedBy
import formats.json.PanoFormats.PanoHistorySubmission
import models.label.{LabelPointTable, LabelType, POV}
import models.pano.*
import models.street.StreetEdge
import models.utils.{CommonUtils, MyPostgresProfile}
import org.apache.pekko.stream.Materializer
import org.apache.pekko.stream.scaladsl.{Sink, Source}
import org.locationtech.jts.geom.Point
import play.api.cache.AsyncCacheApi
import play.api.db.slick.{DatabaseConfigProvider, HasDatabaseConfigProvider}
import play.api.http.ContentTypes
import play.api.libs.json.{JsNull, JsNumber, JsObject, JsValue, Json}
import play.api.libs.ws.WSClient
import play.api.libs.ws.WSBodyWritables.*
import play.api.libs.ws.WSBodyReadables.*
import play.api.{Configuration, Environment, Logger}
import service.PanoDataService.{
  endpointPanoWithin,
  infra3dTokenNeedsRemint,
  mapillaryPitchRoll,
  parseInfra3dTokenResponse,
  staticEndpointUrl,
  staticStillUrl,
  GsvSearchRadiusMeters,
  ImageryCheckConcurrency,
  ImageryCheckResult,
  Infra3dToken,
  LiveImageryTtlDays,
  MaxUnexpiredPanosPerSweep
}
import slick.dbio.DBIO

import java.io.{File, IOException}
import java.net.SocketTimeoutException
import java.nio.file.{Files, StandardCopyOption}
import java.time.OffsetDateTime
import java.util.Base64
import javax.crypto.Mac
import javax.crypto.spec.SecretKeySpec
import javax.inject.*
import scala.concurrent.duration.{Duration, DurationInt, FiniteDuration}
import scala.concurrent.{ExecutionContext, Future}
import scala.util.Try
import scala.util.control.NonFatal

/**
 * Companion object with constants and functions that are shared throughout codebase, that shouldn't require injection.
 */
object PanoDataService {

  /**
   * The key for requests the server sends Google itself. Blank counts as unset, since a deploy that exports the
   * variable before its value is filled in hands the app an empty string.
   * @return The server key, else the browser key, else `None`.
   */
  def googleServerKey(config: Configuration): Option[String] =
    config
      .getOptional[String]("google-maps-server-key")
      .filter(_.nonEmpty)
      .orElse(config.getOptional[String]("google-maps-api-key"))

  /**
   * How long a "the imagery is still there" answer stays good before we ask the provider again (#3004).
   *
   * The window bounds how long a pano that has since disappeared can keep being handed to users, so it trades page
   * load time against that exposure. A pano's odds of vanishing in any given week are on the order of 0.1%, small
   * enough to keep bad hand-outs rare, and a window this wide covers a whole mapathon rather than only the day a
   * label was placed.
   */
  val LiveImageryTtlDays: Long = 7

  /**
   * Reads what Mapillary's Graph API answered about whether an image exists.
   *
   * An image id Mapillary doesn't have gets a 400 with code 100 and subcode 33 (measured 2026-09-06,
   * sidewalk-panorama-tools docs/downloader.md), whose message covers both "does not exist" and "missing permissions".
   * A token that lost its permissions could get the same answer for every image, so it counts as "couldn't tell": reading
   * it as gone could mark every pano the nightly sweep checks as expired. MapillaryViewer.js does read it as gone, but
   * there it only skips one label for one viewer. A 404 has never been seen; it counts as gone unless its error is
   * about the token.
   *
   * {{{
   * readMapillaryExistence(200, "{\"id\": \"123\"}")  // Some(true)
   * readMapillaryExistence(404, "{}")                 // Some(false)
   * readMapillaryExistence(429, "{}")                 // None
   * }}}
   * @param status The response's HTTP status.
   * @param body   The response's body.
   * @return       `Some(true)` if the image exists, `Some(false)` if it is gone, `None` if the answer doesn't say.
   */
  def readMapillaryExistence(status: Int, body: String): Option[Boolean] = {
    val json: Option[JsValue] = Try(Json.parse(body)).toOption
    val isTokenError: Boolean = json.map(_ \ "error").exists { error =>
      (error \ "code").asOpt[Int].contains(190) || (error \ "type").asOpt[String].contains("OAuthException")
    }
    status match {
      case 200 if json.exists(image => (image \ "id").toOption.isDefined) => Some(true)
      case 404 if !isTokenError                                           => Some(false)
      case _                                                              => None
    }
  }

  /**
   * An Infra3d access token and when Cognito said it stops working. The expiry travels with the token because the
   * SDK has no refresh path of its own: a token that dies mid-session turns the viewer black with no error.
   * @param accessToken The bearer token the SDK is initialized with.
   * @param expiresAt   From the token endpoint's `expires_in`.
   */
  case class Infra3dToken(accessToken: String, expiresAt: OffsetDateTime)

  /**
   * Minimum life left on an Infra3d token for it to be handed out rather than re-minted. Infra3dViewer renews five
   * minutes before expiry with retries, so this only has to cover a page load plus that window; fifteen minutes does
   * against a 60-minute token while keeping the cache hit rate high.
   */
  val Infra3dTokenMinRemaining: FiniteDuration = 15.minutes

  /** Assumed when Cognito's response omits `expires_in`; its client-credentials tokens are issued for an hour. */
  val Infra3dTokenDefaultLifetimeSeconds: Long = 3600L

  /** Whether a cached token is absent or has less than [[Infra3dTokenMinRemaining]] left. */
  def infra3dTokenNeedsRemint(cached: Option[Infra3dToken], now: OffsetDateTime): Boolean =
    cached.forall(_.expiresAt.isBefore(now.plusSeconds(Infra3dTokenMinRemaining.toSeconds)))

  /**
   * Reads a Cognito `oauth2/token` response.
   * @param mintedAt When the request was sent, so the expiry errs early rather than late.
   * @return         The token and its expiry.
   */
  def parseInfra3dTokenResponse(json: JsValue, mintedAt: OffsetDateTime): Infra3dToken = {
    val expiresIn: Long = (json \ "expires_in").asOpt[Long].getOrElse(Infra3dTokenDefaultLifetimeSeconds)
    Infra3dToken((json \ "access_token").as[String], mintedAt.plusSeconds(expiresIn))
  }

  /**
   * How many panos the nightly expiry sweep may have in flight at once (#4559).
   */
  val ImageryCheckConcurrency: Int = 10

  /** Ceiling on the unexpired panos one nightly expiry sweep will check. */
  val MaxUnexpiredPanosPerSweep: Int = 5000

  /** Google clamps each edge of a Street View Static API image to this on its own; a larger request is not an error. */
  val StaticApiMaxEdgePx: Int = 640

  /**
   * The size to ask the Static API for a label's still (#3095): the cap on width, at the Explore canvas's own aspect.
   *
   * Asking for the canvas's 720x480 came back as a 640x480 still — the frame the label was placed in, scaled by 8/9,
   * with about 27 px of extra sky and ground around it (`fov` is horizontal, so the surplus height goes into extra
   * rows). Every consumer places the marker at the label's fraction of the Explore frame, which is only right when
   * the still *is* that frame. At 640x427 it is, at zoom 1 and 2 (registered against Explore-uploaded crops,
   * 2026-09-12); at zoom 3 the shared fov curve reads 0.35° low (#5083, ~4 px at the frame edge) and at a fractional
   * wheel zoom about 2% off, which the still inherits along with every other projection.
   */
  val StaticStillWidth: Int = StaticApiMaxEdgePx

  /** The still's height at the Explore canvas's aspect: 427 for a 720x480 canvas, the 0.33 px of rounding invisible. */
  val StaticStillHeight: Int =
    math.rint(StaticStillWidth.toDouble * LabelPointTable.canvasHeight / LabelPointTable.canvasWidth).toInt

  /**
   * The unsigned Static API URL for a label's still: the labeling POV at `StaticStillWidth x StaticStillHeight`, with
   * the horizontal fov the label's frame was rendered at (`renderedHFov`: the zoom curve, widened where GSV's
   * vertical clamp bound in a wide immersive frame, #5085). The still keeps the boxed 3:2 whatever the frame was, so
   * every consumer's marker math (`CropService.stillMarker`, `util.misc.labelMarkerFraction`) rests on the two sharing
   * the fov, which this is what guarantees. Pure so the request can be pinned without an app; the URL getters sign it.
   *
   * `return_error_code` is what makes missing imagery legible downstream: without it Google answers 200 with a flat
   * "no imagery" placeholder that nothing can tell from a photo, while a 404 lands in the `error` handler every
   * `<img>` consumer already has (a replacement card, a hidden thumb, a text-only card) and in the non-200 branch
   * `ShareController` serves its branded fallback from.
   */
  def staticStillUrl(
      panoId: String,
      heading: Double,
      pitch: Double,
      zoom: Double,
      canvasWidth: Int,
      canvasHeight: Int,
      apiKey: String
  ): String =
    staticApiUrl(
      Seq(
        "pano"              -> panoId,
        "size"              -> s"${StaticStillWidth}x$StaticStillHeight",
        "heading"           -> heading,
        "pitch"             -> pitch,
        "fov"               -> renderedHFov(zoom, canvasWidth.toDouble / canvasHeight, PanoSource.Gsv),
        "return_error_code" -> true // An expired or removed pano is a 404, not a placeholder image.
      ),
      apiKey
    )

  // The frontend's PanoViewer.SEARCH_RADIUS_M: how far from a point a pano may sit and still count as imagery of it.
  val GsvSearchRadiusMeters: Int = 25

  /**
   * The pano a Street View metadata response names, if it really lies within `radiusM` of the searched point. Google
   * treats `radius` as a hint and has answered from another state (#5114); the inclusive edge matches
   * `GsvViewer.isWithinSearchRadius`, so client and server reject the same panos.
   * @return The pano id when it is verifiably within the radius, else None.
   */
  def endpointPanoWithin(json: JsValue, lat: Double, lng: Double, radiusM: Double): Option[String] =
    for {
      _       <- (json \ "status").asOpt[String].filter(_ == "OK")
      panoId  <- (json \ "pano_id").asOpt[String].filter(_.nonEmpty)
      panoLat <- (json \ "location" \ "lat").asOpt[Double]
      panoLng <- (json \ "location" \ "lng").asOpt[Double]
      if CommonUtils.haversineMeters(lat, lng, panoLat, panoLng) <= radiusM
    } yield panoId

  /**
   * The unsigned Static API URL for a street-endpoint image of one pano, facing `heading`. Requested by pano id, not
   * location, so the picture is the pano [[endpointPanoWithin]] checked (#5464). Pure for the same reason as
   * `staticStillUrl`.
   */
  def staticEndpointUrl(panoId: String, heading: Double, apiKey: String): String =
    staticApiUrl(
      Seq(
        "pano"              -> panoId,
        "size"              -> s"${StaticApiMaxEdgePx}x$StaticApiMaxEdgePx",
        "heading"           -> heading,
        "pitch"             -> -10, // Slightly toward the ground, where the sidewalk is.
        "fov"               -> 90,
        "return_error_code" -> true // An expired pano is a 404, not a placeholder image.
      ),
      apiKey
    )

  /** One place spells the endpoint and the key's position, so the two builders can only differ in their params. */
  private def staticApiUrl(params: Seq[(String, Any)], apiKey: String): String =
    "https://maps.googleapis.com/maps/api/streetview?" +
      params.map { case (name, value) => s"$name=$value" }.mkString("&") +
      "&key=" + apiKey

  /**
   * Outcome of one nightly expiry sweep.
   *
   * `errors` is the number the sweep could not get a conclusive answer for, and is the signal worth watching: a
   * provider key that has expired or hit its quota turns every check inconclusive, which leaves the expired counts
   * looking reassuringly quiet while the sweep has in fact stopped learning anything.
   *
   * @param stillThere Panos the provider confirmed still serve imagery.
   * @param gone       Panos the provider confirmed it has no imagery for.
   * @param errors     Panos the provider gave no usable answer for (timeout, auth failure, unexpected status).
   * @param reconciled Panos whose `pano_imagery_change` log disagreed with `pano_data.expired`, healed after the
   *                   checks (#5007). `None` when the repair itself failed — a plain `0` would file "nothing was
   *                   wrong" and "we never looked" as the same run.
   */
  case class ImageryCheckResult(stillThere: Int, gone: Int, errors: Int, reconciled: Option[Int]) {

    /** Total panos the sweep asked the providers about. */
    def checked: Int = stillThere + gone + errors

    /** One line for the actor log and the admin endpoint's response body. */
    def summary: String =
      s"Not expired: $stillThere. Expired: $gone. Errors: $errors. " +
        s"Reconciled: ${reconciled.map(_.toString).getOrElse("failed")}."

    /**
     * The counts as they are stored against a `background_job_run` row.
     *
     * Defined on the result rather than at each call site so the nightly sweep and the admin hand-trigger can't
     * record the same sweep under two different shapes.
     */
    def runDetails: JsObject = Json.obj(
      "panos_checked" -> checked,
      "still_there"   -> stillThere,
      "gone"          -> gone,
      "errors"        -> errors,
      "reconciled"    -> reconciled.fold[JsValue](JsNull)(count => JsNumber(count))
    )
  }

  /**
   * The horizontal fov the Explore canvas renders at a zoom: the same experimentally fitted curve as
   * `util.pano.zoomToFov`, so a still requested with it is the frame the label was placed in. `PanoDataServiceSpec`
   * holds the two to each other and to the measured curve in `test/js/fixtures/gsvFovMeasurements.json`.
   * @param zoom Zoom level of the canvas.
   * @return Horizontal field of view in degrees.
   */
  def getFov(zoom: Double): Double = {
    if (zoom <= 2) {
      126.5 - zoom * 36.75
    } else {
      195.93 / scala.math.pow(1.92, zoom * 1.0)
    }
  }

  /**
   * Returns the pov of this label if it were centered based on panorama's POV using panorama XY coordinates.
   *
   * @param x The x-coordinate within the panorama image
   * @param y The y-coordinate within the panorama image
   * @param width The total width of the panorama image
   * @param height The total height of the panorama image
   * @param cameraHeading The heading of the camera in degrees
   * @return A tuple containing the calculated heading (0-360 degrees), pitch (-90 to 90 degrees), and zoom (default 1)
   */
  def calculatePovFromPanoXY(x: Int, y: Int, width: Int, height: Int, cameraHeading: Double): POV = {
    // Mikey Sep 2025 - I tested out taking into account camera_roll. Sometimes it helped, sometimes it made it worse.
    // val rawPitch = 90d - 180d * y / height
    // val horizontalOffset = (x.toDouble / width - 0.5) * 360 // -180 to +180 degrees from center
    // Apply roll correction: roll affects pitch based on horizontal position.
    // val correctedPitch = rawPitch - cameraRoll * math.sin(math.toRadians(horizontalOffset))
    POV(
      (cameraHeading - 180 + (x.toDouble / width) * 360) % 360,
      90d - 180d * y / height,
      1d // Just defaulting to a zoom level of 1 since the AI looked at the whole pano and had no zoom.
    )
  }

  /**
   * GSV's silent vertical field-of-view clamp, in degrees, measured in #5083: the same two numbers as
   * `util.pano.GSV_VFOV_CLAMP_DEG` (frontend/js/common/pano-viewer/panoUtilities.js), which documents the model.
   */
  val GSV_VFOV_CLAMP_DEG: (Double, Double) = (14.97, 89.84)

  /**
   * The horizontal field of view a pano viewer renders for a zoom in a viewport of the given aspect ratio: GSV spans
   * `getFov(zoom)` across the width but clamps the implied vertical field to `GSV_VFOV_CLAMP_DEG`, and when a bound
   * binds the horizontal field follows from the aspect instead. Every other source renders the curve itself. Port of
   * `util.pano.renderedHFov`, so the server's replay of a click (#4842) uses the fov the client projected with (#5085).
   *
   * @param zoom   The zoom level (GSV's scale).
   * @param aspect Width:height of the frame the click was made in.
   * @param source The imagery the frame rendered.
   * @return       The rendered horizontal field of view, in degrees.
   */
  def renderedHFov(zoom: Double, aspect: Double, source: PanoSource): Double = {
    val curve = getFov(zoom)
    if (source != PanoSource.Gsv || !(aspect > 0)) curve
    else {
      val (floor, ceiling) = GSV_VFOV_CLAMP_DEG
      val vFov             = math.toDegrees(2 * math.atan(math.tan(math.toRadians(curve / 2)) / aspect))
      if (vFov > ceiling) math.toDegrees(2 * math.atan(math.tan(math.toRadians(ceiling / 2)) * aspect))
      else if (vFov < floor) math.toDegrees(2 * math.atan(math.tan(math.toRadians(floor / 2)) * aspect))
      else curve
    }
  }

  /**
   * How far a submitted label record may miss its own pano_x/pano_y before the submission guard logs it, in degrees
   * of angular disagreement (0.18 deg is ~8 px on a 16384-px pano). Above integer-rounding noise (~0.02 deg) and the
   * few-hundredths-of-a-degree jitter of Google's metadata, below anything a user could notice on screen.
   */
  val RECORD_MISMATCH_TOLERANCE_DEG: Double = 0.18

  /**
   * The POV at which a canvas click would sit at the viewport's center: the forward projection the Explore client
   * runs when a label is placed.
   *
   * Port of `util.pano.canvasCoordToCenteredPov` (frontend/js/common/pano-viewer/panoUtilities.js) — the viewport
   * is modeled as a rectilinear camera aimed at (heading, pitch) with focal length `(canvasWidth/2) / tan(fov/2)`,
   * the click's canvas offset is projected through it, and the result is the label's own direction. Together with
   * `calculatePanoXYFromPov` this recomputes a label's `pano_x`/`pano_y` from its stored viewport record, which is
   * how the submission guard detects a record that does not reproduce its own coordinate (issue #4842; the
   * off-target-markers study in sidewalk-panorama-tools reports/2026-08-10-off-target-markers-validate.md).
   *
   * The click has to be projected through the frame it was made in (#5085): the frame's width sets the focal length
   * and its center is the offset origin, so the same fractions in a 720x480 and a 1440x960 frame give one direction,
   * while a 720x480 and a 720x405 frame do not. Callers pass the label's own `canvas_width/canvas_height`.
   *
   * @param viewport     Viewport POV when the click happened (heading/pitch in degrees; zoom sets the fov).
   * @param canvasX      Click x on the labeling canvas, in the frame's px (origin top-left).
   * @param canvasY      Click y on the labeling canvas.
   * @param canvasWidth  Width of the frame the click is expressed in, in px.
   * @param canvasHeight Height of that frame, in px.
   * @param source       The imagery the frame rendered, which decides the fov it rendered at (`renderedHFov`).
   * @return             The label's own POV: heading in [0, 360), pitch in [-90, 90], zoom carried through.
   */
  def calculatePovIfCentered(
      viewport: POV,
      canvasX: Double,
      canvasY: Double,
      canvasWidth: Int,
      canvasHeight: Int,
      source: PanoSource
  ): POV = {
    val fov = math.toRadians(renderedHFov(viewport.zoom, canvasWidth.toDouble / canvasHeight, source))
    val h0  = math.toRadians(viewport.heading)
    val p0  = math.toRadians(viewport.pitch)
    val f   = 0.5 * canvasWidth / math.tan(0.5 * fov)
    val du  = canvasX - canvasWidth / 2.0
    val dv  = canvasHeight / 2.0 - canvasY
    // The sign factor is the JS's beyond-vertical guard; it never fires for real viewer pitch but is kept verbatim.
    val sg = if (math.cos(p0) >= 0) 1.0 else -1.0

    val x = f * math.cos(p0) * math.sin(h0) + du * sg * math.cos(h0) - dv * math.sin(p0) * math.sin(h0)
    val y = f * math.cos(p0) * math.cos(h0) - du * sg * math.sin(h0) - dv * math.sin(p0) * math.cos(h0)
    val z = f * math.sin(p0) + dv * math.cos(p0)
    val r = math.sqrt(x * x + y * y + z * z)

    val heading = (math.toDegrees(math.atan2(x, y)) % 360 + 360) % 360
    POV(heading, math.toDegrees(math.asin(z / r)), viewport.zoom)
  }

  /**
   * The pano-pixel coordinate a POV points at, on a heading-centred equirectangular pano: the inverse of
   * `calculatePovFromPanoXY` and the second half of the client's `pano_x`/`pano_y` computation.
   *
   * Port of `util.pano.povToPanoCoord` (frontend/js/common/pano-viewer/panoUtilities.js) with the client's
   * round-then-wrap: column zero sits at bearing `cameraHeading - 180`, and the y mapping is linear in elevation.
   *
   * @param pov           The direction to locate (heading wrt true north, pitch positive above the horizon).
   * @param cameraHeading Bearing of the pano's center column, degrees wrt true north.
   * @param panoWidth     Width of the full pano image in pixels.
   * @param panoHeight    Height of the full pano image in pixels.
   * @return              (pano_x, pano_y) integer pixels; x wrapped into [0, panoWidth).
   */
  def calculatePanoXYFromPov(pov: POV, cameraHeading: Double, panoWidth: Int, panoHeight: Int): (Int, Int) = {
    val headingWrapped   = (pov.heading           % 360 + 360) % 360
    val headingPixelZero = ((cameraHeading + 180) % 360 + 360) % 360
    val panoX = (((panoWidth + math.round(panoWidth * (headingWrapped - headingPixelZero) / 360.0)) % panoWidth)
      + panoWidth) % panoWidth
    val panoY = panoHeight / 2 - math.round(panoHeight / 2.0 * pov.pitch / 90.0)
    (panoX.toInt, panoY.toInt)
  }

  /**
   * Parameters of the label distance estimator ("approximation3"): a saturating-cotangent blend on a single
   * camera-to-ground height.
   *
   * A label whose click sits `d` degrees below the horizon is `CAMERA_HEIGHT_M / tan(d)` meters away on flat ground.
   * Within `BLEND_DEG` of the horizon the cotangent is ill-conditioned (a fraction of a degree of click noise moves
   * the answer by meters), so a linear tail continues it with matched value and slope, bounding the estimate at
   * 23.85 m.
   *
   * Every constant here is fitted, not chosen — each carries its own derivation below. They come from the
   * **label-latlng-estimation** repo, which holds the notebooks, the held-out splits, and the reports:
   *
   *  - Form (cotangent + matched-slope tail, and `BLEND_DEG`):
   *    [[https://github.com/ProjectSidewalk/label-latlng-estimation/blob/main/reports/2026-08-07-distance-refit.md]]
   *    (PR #12). Won a 12-rung bake-off on 316,118 training rows of GSV depth truth, scored on a held-out 79,029.
   *  - Falsification on a second imagery source (Mapillary), which located the residual scale error in the camera
   *    rigs rather than the form:
   *    [[https://github.com/ProjectSidewalk/label-latlng-estimation/blob/main/reports/2026-08-07-mapillary-falsification.md]]
   *    (PR #13).
   *  - Headroom for a learned model, checked twice with opposite-looking answers. A LightGBM given the same inputs
   *    and split beat this form by 74% on 2017-2020 truth:
   *    [[https://github.com/ProjectSidewalk/label-latlng-estimation/blob/main/reports/2026-08-07-gbm-ceiling.md]]
   *    (PR #14). Scored against truth it was never fitted on, that gap inverts — with one calibration parameter on
   *    each side this two-parameter form answers 0.410 m against 0.459-0.542 m for every recalibrated booster,
   *    including one trained on modern truth directly:
   *    [[https://github.com/ProjectSidewalk/label-latlng-estimation/blob/main/reports/2026-08-10-gbm-transfer.md]]
   *    (PR #21). The booster's apparent edge was the era truth's own resolution-conditioned scale, not scene
   *    structure. So there is no headroom for a learned model to recover here — but read the second report for that,
   *    not the first, which measures only what the 2017-2020 truth frame supports.
   *  - Absolute scale (`CAMERA_HEIGHT_M`), and the evidence for one height rather than a per-label-type table:
   *    [[https://github.com/ProjectSidewalk/label-latlng-estimation/blob/main/reports/2026-08-07-modern-truth.md]]
   *    (PR #16, §7 mechanism and §9 decision). Canonical values: `final_coefficients` in
   *    `data/modern-truth-summary.json`.
   *
   * Measured against fresh GSV depth for 2,655 post-2021 human labels across 36 cities (13 with enough rows to
   * score individually), as median absolute distance error on a held-out half (1,362 rows, split by pano): this
   * estimator lands at **0.41 m**, where the same blend carrying the earlier per-label-type heights lands at 1.28 m
   * and the linear regression this supersedes at 1.17 m. Known limits, from the modern-truth report: the reference
   * ground planes are Google's own measurements, so the scale is internally consistent but externally unanchored
   * (bearing-only triangulation, label-latlng-estimation#7, is the independent check); clicks within 2 degrees of
   * the horizon are undershot by any bounded model; and the residual signed median runs about -0.17 m.
   *
   * Issues: [[https://github.com/ProjectSidewalk/SidewalkWebpage/issues/4765]] (resolution dependence) and
   * [[https://github.com/ProjectSidewalk/SidewalkWebpage/issues/4766]] (near/far compression). The in-repo summary,
   * with the geodesy decision, the parity fixture and the viewport frame contract: `docs/label-latlng-estimation.md`.
   */
  object LatLngEstimation {

    /**
     * Depression angle (degrees below the horizon) where the cotangent hands off to its linear tail.
     *
     * Fitted, not picked: `era_fit_coefficients.params.blend_deg` in `data/distance-refit-summary.json` (that block
     * was called `provisional_coefficients` when this comment was written), from the rung (`D_blend_type_l1`) that
     * won the distance refit's bake-off on train-half median absolute distance error. Only the angle carries over
     * from that rung — `CAMERA_HEIGHT_M` is calibrated separately.
     */
    val BLEND_DEG: Double = 11.25

    /**
     * Hard ceiling on the estimated distance in meters — `meta.dist_cap_m` in `data/distance-refit-summary.json`,
     * the clamp the fit's own reference implementation applies.
     *
     * It cannot bind at the height below: the tail is a line evaluated no further than the horizon, so its largest
     * value is `CAMERA_HEIGHT_M * 10.186`, i.e. 23.85 m (`PanoDataServiceSpec` pins that maximum). It would only
     * start clipping if a refit pushed the height past ~4.9 m, which is not a camera height any of our imagery
     * sources has. Kept so the estimator stays bounded by construction rather than by the calibration.
     */
    val MAX_DISTANCE_M: Double = 50.0

    /**
     * Drop in meters from the camera to the ground plane, and the estimator's only calibrated quantity.
     *
     * `final_coefficients.params.height_m` in `data/modern-truth-summary.json`: the median of
     * `truth_distance * tan(depression)` over the 2,488 gated human-label rows at depression >= 5 degrees, where
     * truth is fresh GSV depth for post-2021 labels. A disjoint-half split (by pano, seed 666) puts the held-out
     * median absolute error at 0.41 m.
     *
     * One height serves every label type. Giving each type its own is tempting — users do click some types above
     * their ground contact — but on current imagery the implied per-type heights span only 2.27–2.37 m and their
     * ordering does not reproduce the one an earlier fit found on 2017–2020 truth, which is the signature of a
     * spread that tracked the era's depth payloads rather than the label types. Only 31% of today's payloads carry
     * the pinned ground-plane default the era's mostly did, and today's measured plane sits near 2.35 m.
     * Modern-truth report §7 has the mechanism, §9 the decision and its tradeoffs.
     */
    val CAMERA_HEIGHT_M: Double = 2.341219672825709

    /** The constants above as JSON for the Explore front end, which runs the identical estimator (see Label.js). */
    val asJson: JsObject = Json.obj(
      "blendDeg"      -> BLEND_DEG,
      "maxDistanceM"  -> MAX_DISTANCE_M,
      "cameraHeightM" -> CAMERA_HEIGHT_M
    )
  }

  /**
   * Estimates a label's distance from the panorama in meters, given its depression angle below the horizon.
   *
   * Flat-ground cotangent geometry down to `LatLngEstimation.BLEND_DEG`, then a linear tail whose slope is the
   * cotangent's derivative at the blend angle, so value and slope match at the handoff. Above the horizon the answer
   * is the horizon's, keeping the estimate bounded for any input.
   *
   * @param depressionDeg Degrees below the horizon (negative when above the horizon).
   * @return              Estimated distance in meters.
   */
  def estimateDistanceFromPanoM(depressionDeg: Double): Double = {
    val heightM  = LatLngEstimation.CAMERA_HEIGHT_M
    val blendRad = math.toRadians(LatLngEstimation.BLEND_DEG)
    if (depressionDeg >= LatLngEstimation.BLEND_DEG) {
      heightM / math.tan(math.toRadians(depressionDeg))
    } else {
      val tailM = heightM / math.tan(blendRad) +
        heightM * (math.Pi / 180.0) / math.pow(math.sin(blendRad), 2) *
        (LatLngEstimation.BLEND_DEG - math.max(depressionDeg, 0.0))
      math.min(tailM, LatLngEstimation.MAX_DISTANCE_M)
    }
  }

  /**
   * Get the label's estimated latitude/longitude position from its pixel position within the panorama.
   *
   * The bearing to the label is exact projection geometry (`calculatePovFromPanoXY`), and the distance comes from
   * `estimateDistanceFromPanoM` — both depend only on the label's angular position, so the estimate is independent of
   * the panorama's resolution. The Explore front end runs the identical computation client-side (Label.js), fed the
   * same constants through the explore view; this server-side path serves AI label submissions.
   *
   * @param panoLat       The latitude of the panorama location
   * @param panoLng       The longitude of the panorama location
   * @param panoX         The x-coordinate of the label within the panorama image
   * @param panoY         The y-coordinate of the label within the panorama image
   * @param panoWidth     The width of the panorama image
   * @param panoHeight    The height of the panorama image
   * @param cameraHeading The heading of the camera with respect to true north in degrees
   * @return              A LatLng containing the estimated latitude and longitude
   */
  def toLatLng(
      panoLat: Double,
      panoLng: Double,
      panoX: Int,
      panoY: Int,
      panoWidth: Int,
      panoHeight: Int,
      cameraHeading: Double
  ): (Double, Double) = {
    val pov          = calculatePovFromPanoXY(panoX, panoY, panoWidth, panoHeight, cameraHeading)
    val estDistanceM = estimateDistanceFromPanoM(-pov.pitch)

    // Calculate destination point using haversine formula.
    CommonUtils.calculateDestination(panoLat, panoLng, estDistanceM / 1000.0, pov.heading)
  }

  /**
   * Largest camera-up vs world-up angle at which a Mapillary `computed_rotation` is taken as the rig's real pose.
   *
   * Past this it is a failed reconstruction, not a tilted rig: the auto-labeler's study of 191,286 Mapillary panos
   * (sidewalk-auto-labeler#42) found 30 over it, reaching 170° (25 in Clovis, i.e. upside down). The auto-labeler
   * leaves pitch and roll NULL for those, and the server's fill mirrors it so the two writers of `camera_pitch` never
   * disagree about one image: an honest "unknown" beats a confidently wrong pose.
   */
  val MapillaryMaxPoseTiltDeg: Double = 45.0

  /**
   * Camera pitch and roll in degrees from Mapillary's `computed_rotation`, or `None` when the vector is malformed or
   * tilted past [[MapillaryMaxPoseTiltDeg]].
   *
   * `MapillaryViewer.extractPitchRoll` (frontend/js/common/pano-viewer/MapillaryViewer.js) is a line-for-line copy,
   * which is what a labeler's session stores for the same image, so a value filled from here is the one a human visit
   * would have written; change them together.
   *
   * The vector is OpenSfM's world→camera axis-angle rotation (world = east/north/up, camera = x right, y down,
   * z forward); negating it gives camera→world, and rotating the camera's forward and up axes into the world frame
   * gives the elevation of the view (pitch) and the turn of the camera's up about the view axis (roll, positive
   * clockwise from behind the camera).
   *
   * @param rotation Mapillary's `computed_rotation`: three finite numbers.
   * @return         `(pitch, roll)` in degrees, or `None`.
   */
  def mapillaryPitchRoll(rotation: Seq[Double]): Option[(Double, Double)] = {
    type Vec3 = (Double, Double, Double)
    def dot(a: Vec3, b: Vec3): Double = a._1 * b._1 + a._2 * b._2 + a._3 * b._3
    def cross(a: Vec3, b: Vec3): Vec3 =
      (a._2 * b._3 - a._3 * b._2, a._3 * b._1 - a._1 * b._3, a._1 * b._2 - a._2 * b._1)
    def scale(a: Vec3, s: Double): Vec3 = (a._1 * s, a._2 * s, a._3 * s)
    def add(a: Vec3, b: Vec3): Vec3     = (a._1 + b._1, a._2 + b._2, a._3 + b._3)
    // A zero vector stays zero, so a camera pointing straight up or down gets roll 0.
    def unit(a: Vec3): Vec3      = { val len = math.sqrt(dot(a, a)); if (len > 0) scale(a, 1 / len) else a }
    def clamp(v: Double): Double = math.max(-1.0, math.min(1.0, v))

    if (rotation.length != 3 || rotation.exists(v => v.isNaN || v.isInfinite)) {
      None
    } else {
      val inverted: Vec3 = (-rotation(0), -rotation(1), -rotation(2))
      val angle          = math.sqrt(dot(inverted, inverted))
      val axis           = unit(inverted)
      // Rodrigues: v cos θ + (k × v) sin θ + k (k · v)(1 − cos θ).
      def rotate(v: Vec3): Vec3 =
        add(
          add(scale(v, math.cos(angle)), scale(cross(axis, v), math.sin(angle))),
          scale(axis, dot(axis, v) * (1 - math.cos(angle)))
        )

      val viewDir = rotate((0.0, 0.0, 1.0))
      val upDir   = rotate((0.0, -1.0, 0.0))
      val tiltDeg = math.toDegrees(math.acos(clamp(upDir._3)))
      if (tiltDeg > MapillaryMaxPoseTiltDeg) {
        None
      } else {
        val worldUp: Vec3 = (0.0, 0.0, 1.0)
        val right         = unit(cross(viewDir, worldUp))
        val expectedUp    = unit(cross(right, viewDir))
        val pitch         = math.toDegrees(math.asin(clamp(viewDir._3)))
        val roll          = math.toDegrees(math.atan2(dot(upDir, right), dot(upDir, expectedUp)))
        Some((pitch, roll))
      }
    }
  }
}

@ImplementedBy(classOf[PanoDataServiceImpl])
trait PanoDataService {

  /**
   * The Infra3d access token for a city, reused until it nears expiry ([[PanoDataService.Infra3dTokenMinRemaining]]).
   * @param cityId One of "zurich-infra3d" or "winterthur-infra3d", as they have separate credentials.
   * @return       The bearer token.
   */
  def getInfra3dToken(cityId: String): Future[String]

  /**
   * Same as [[getInfra3dToken]], with the expiry the token endpoint reported.
   * @param cityId One of "zurich-infra3d" or "winterthur-infra3d".
   * @return       The token and when it stops working.
   */
  def getInfra3dTokenWithExpiry(cityId: String): Future[Infra3dToken]
  def panoExists(panoId: String, panoSource: PanoSource): Future[Option[Boolean]]
  def signUrl(urlString: String): String
  def getReusableImageryStatus(panoIds: Set[String]): Future[Map[String, Boolean]]
  def getBrowserImageUrl(
      panoId: String,
      panoSrc: PanoSource,
      heading: Double,
      pitch: Double,
      zoom: Double,
      canvasWidth: Int,
      canvasHeight: Int
  ): Option[String]

  /**
   * Same as [[getBrowserImageUrl]], for a still the server downloads itself rather than hands to a browser.
   * @return Image URL signed with the server key.
   */
  def getServerImageUrl(
      panoId: String,
      panoSrc: PanoSource,
      heading: Double,
      pitch: Double,
      zoom: Double,
      canvasWidth: Int,
      canvasHeight: Int
  ): Option[String]

  /**
   * Signed Static API URLs for a street's endpoint images (start, then end). An endpoint whose nearest pano can't be
   * verified within [[PanoDataService.GsvSearchRadiusMeters]] is left out, so the result holds zero to two URLs.
   */
  def getGsvImageUrlsForStreet(streetEdgeId: Int): Future[Seq[String]]
  def insertPanoHistories(histories: Seq[PanoHistorySubmission]): Future[Unit]
  def getAllPanos: Future[Seq[PanoDataSlim]]
  def checkForImagery: Future[PanoDataService.ImageryCheckResult]
  def backupExists(panoId: String): Boolean
  def backupImageUrl(panoId: String): Option[String]
  def markHasBackup(panoId: String): Future[Int]
  def getCropDirectory: String
  def cropFile(labelId: Int, labelType: String): File
  def cropExists(labelId: Int, labelType: LabelType): Boolean
  def cropUrl(labelId: Int, labelType: LabelType): Option[String]
  def cropThumbnailUrl(labelId: Int, labelType: LabelType): Option[String]

  /** The attribution owed for each pano's imagery, keyed by pano id; a pano with nothing to attribute is absent. */
  def getAttributions(panoIds: Seq[String]): Future[Map[String, ImageryAttribution.Line]]

  def moveCrop(labelId: Int, from: LabelType, to: LabelType): Boolean
  def localBackupImageFile(panoId: String): Option[File]

  /** @return The pano_data row when a stored backup can be served, or the reason it can't (the route's 404 body). */
  def getLocalBackupImage(panoId: String): Future[Either[String, PanoData]]
}

@Singleton
class PanoDataServiceImpl @Inject() (
    protected val dbConfigProvider: DatabaseConfigProvider,
    config: Configuration,
    environment: Environment,
    cacheApi: AsyncCacheApi,
    ws: WSClient,
    panoDataTable: PanoDataTable,
    panoHistoryTable: PanoHistoryTable,
    panoImageryChangeTable: PanoImageryChangeTable,
    streetEdgeTable: models.street.StreetEdgeTable,
    signingService: ImageSigningService
)(using ec: ExecutionContext, mat: Materializer)
    extends PanoDataService
    with HasDatabaseConfigProvider[MyPostgresProfile] {

  private val logger = Logger(this.getClass)

  private val mapillaryGraphUrl: String = config.get[String]("mapillary-graph-url")

  // Grab API keys and secret from ENV variable. The browser key only works where a browser sends its Referer.
  val googleApiKey: String    = config.get[String]("google-maps-api-key")
  val googleServerKey: String = PanoDataService.googleServerKey(config).getOrElse(googleApiKey)
  val secretKeyString: String = config.get[String]("google-maps-secret")

  // Decode secret key as Byte[].
  val secretKey: Array[Byte] = Base64.getDecoder().decode(secretKeyString.replace('-', '+').replace('_', '/'))

  // Get an HMAC-SHA1 signing key from the raw key bytes.
  val sha1Key: SecretKeySpec = SecretKeySpec(secretKey, "HmacSHA1")

  // Both resolved through MediaDirs, the same resolver PersistentMediaDirCheck models the write paths with (#4925).
  private val cropsDir: File     = MediaDirs.cityDir(config, environment, "cropped.image.directory")
  private val panosBaseDir: File = MediaDirs.cityDir(config, environment, "pano.images.directory")

  def getInfra3dToken(cityId: String): Future[String] = getInfra3dTokenWithExpiry(cityId).map(_.accessToken)

  def getInfra3dTokenWithExpiry(cityId: String): Future[Infra3dToken] = {
    val cacheKey = s"getInfra3dToken:$cityId" // Zurich and Winterthur have separate credentials, so separate tokens.
    val now      = OffsetDateTime.now
    cacheApi.get[Infra3dToken](cacheKey).flatMap {
      case Some(cached) if !infra3dTokenNeedsRemint(Some(cached), now) => Future.successful(cached)
      case _                                                           =>
        mintInfra3dToken(cityId, now).flatMap { token =>
          // Cached for its whole remaining life; the minimum-remaining check above retires it early.
          val ttlSeconds: Long = math.max(1L, java.time.Duration.between(now, token.expiresAt).getSeconds)
          cacheApi.set(cacheKey, token, Duration(ttlSeconds, "seconds")).map(_ => token)
        }
    }
  }

  /**
   * Requests a fresh token from Cognito with the city's client credentials.
   * @return The new token, or a failed Future when the token endpoint refuses.
   */
  private def mintInfra3dToken(cityId: String, mintedAt: OffsetDateTime): Future[Infra3dToken] = {
    val cityName: String     = if (cityId == "winterthur-infra3d") "winterthur" else "zurich"
    val clientId: String     = config.get[String](s"infra3d-client-id-$cityName")
    val clientSecret: String = config.get[String](s"infra3d-client-secret-$cityName")
    val body                 = Map(
      "client_id"     -> clientId,
      "client_secret" -> clientSecret,
      "grant_type"    -> "client_credentials"
    )
    ws.url("https://uzh.auth.eu-west-1.amazoncognito.com/oauth2/token")
      .addHttpHeaders(
        "Content-Type" -> ContentTypes.FORM,
        "Accept"       -> "application/json"
      )
      .post(body)
      .map { response =>
        if (response.status == 200) {
          val token = parseInfra3dTokenResponse(response.json, mintedAt)
          // The expiry, never the token: lets a client-side TokenExpired event be lined up against the mints.
          logger.info(s"Minted Infra3d token for $cityName; expires ${token.expiresAt}.")
          token
        } else {
          throw RuntimeException(s"Token request failed with status ${response.status}: ${response.body}")
        }
      }
  }

  /**
   * Checks whether the imagery for a label's panorama is still available, dispatching per imagery source.
   *
   * GSV, Mapillary, and Panoramax are verified against their respective provider APIs. Infra3d (and any other source)
   * is assumed to always be available. A miss is only ever reported when the provider explicitly says the image is
   * gone — network errors, timeouts, auth failures, and other inconclusive responses return `None`.
   *
   * @param panoId     Panorama ID.
   * @param panoSource Imagery source the label was placed on.
   * @return           `Some(true)` if the imagery exists, `Some(false)` if not, `None` if inconclusive.
   */
  def panoExists(panoId: String, panoSource: PanoSource): Future[Option[Boolean]] = {
    panoSource match {
      case PanoSource.Gsv       => gsvPanoExists(panoId)
      case PanoSource.Mapillary => mapillaryPanoExists(panoId)
      case PanoSource.Panoramax => panoramaxPanoExists(panoId)
      case _                    => Future.successful(Some(true))
    }
  }

  /**
   * Looks up which of the given panos we already know the imagery-existence answer for, skipping a provider call.
   *
   * See `PanoDataTable.getReusableImageryStatus` for which rows qualify and why.
   *
   * @param panoIds Panos to look up.
   * @return        Pano ID -> whether its imagery exists, holding only the panos an answer is reusable for.
   */
  def getReusableImageryStatus(panoIds: Set[String]): Future[Map[String, Boolean]] = {
    if (panoIds.isEmpty) Future.successful(Map.empty)
    else db.run(panoDataTable.getReusableImageryStatus(panoIds, OffsetDateTime.now.minusDays(LiveImageryTtlDays)))
  }

  /**
   * Checks whether a GSV panorama still exists via the Street View metadata API.
   *
   * @param panoId Panorama ID.
   * @return       `Some(true)` if the imagery exists, `Some(false)` if not, `None` if inconclusive.
   */
  private def gsvPanoExists(panoId: String): Future[Option[Boolean]] = {
    val url = signUrl(s"https://maps.googleapis.com/maps/api/streetview/metadata?pano=$panoId&key=$googleServerKey")
    ws.url(url)
      .withRequestTimeout(5.seconds)
      .get()
      .flatMap { response =>
        val imageStatus          = (Json.parse(response.body) \ "status").as[String]
        val imageExists: Boolean = imageStatus == "OK"

        if (imageExists || imageStatus == "ZERO_RESULTS") {
          val timestamp = OffsetDateTime.now
          val hasBackup = Some(backupExists(panoId))
          db.run(panoDataTable.updateExpiredStatus(panoId, !imageExists, hasBackup, timestamp))
            .map(_ => Some(imageExists))
        } else {
          // For any other response status, we don't want to assume that the panorama doesn't exist. Log it for now.
          logger.info(s"$imageStatus - $panoId")
          Future.successful(None)
        }
      }
      .recover {
        // Transient network errors don't mean the imagery is gone; treat as inconclusive.
        case _: SocketTimeoutException => None
        case _: IOException            => None
        // Anything else is unexpected: still inconclusive, but log it so the swallow is visible.
        case e: Exception =>
          logger.warn(s"Unexpected error checking GSV imagery for $panoId; treating as inconclusive.", e)
          None
      }
  }

  /**
   * Checks whether a Mapillary image still exists via the Graph API (`GET /:imageId`).
   *
   * The same request asks for `computed_rotation`, and a missing camera pitch is filled from it before the answer is
   * returned (#5725; the AI pipeline sent none before sidewalk-auto-labeler#42). That holds for every caller, not
   * only the nightly sweep: a Validate mission being built pays the one guarded primary-key UPDATE too, which is
   * cheap enough that keeping the fill sequenced, and so deterministic for the specs, wins.
   *
   * @param panoId Mapillary image ID.
   * @return       `Some(true)` if the imagery exists, `Some(false)` if not, `None` if inconclusive.
   */
  private def mapillaryPanoExists(panoId: String): Future[Option[Boolean]] = {
    config.getOptional[String]("mapillary-access-token") match {
      case None =>
        logger.warn(s"No mapillary-access-token configured; cannot verify Mapillary imagery for $panoId.")
        Future.successful(None)
      case Some(accessToken) =>
        ws.url(s"$mapillaryGraphUrl/$panoId?fields=id,computed_rotation")
          .addHttpHeaders("Authorization" -> s"OAuth $accessToken")
          .withRequestTimeout(5.seconds)
          .get()
          .flatMap { response =>
            val timestamp = OffsetDateTime.now
            PanoDataService.readMapillaryExistence(response.status, response.body) match {
              case Some(true) =>
                db.run(
                  panoDataTable.updateExpiredStatus(panoId, expired = false, Some(backupExists(panoId)), timestamp)
                ).flatMap(_ => fillMissingCameraOrientation(panoId, Json.parse(response.body)))
                  .map(_ => Some(true))
              case Some(false) =>
                db.run(panoDataTable.updateExpiredStatus(panoId, expired = true, Some(backupExists(panoId)), timestamp))
                  .map(_ => Some(false))
              case None =>
                // Logged so we can see how often this is the answer for a missing image.
                logger.info(
                  s"Mapillary existence check inconclusive (${response.status}) for $panoId: ${response.body}"
                )
                Future.successful(None)
            }
          }
          .recover {
            // A transient network error doesn't mean the image is gone; treat as inconclusive.
            case _: SocketTimeoutException => None
            case _: IOException            => None
            // Anything else is unexpected: still inconclusive, but log it so the swallow is visible.
            case e: Exception =>
              logger.warn(s"Unexpected error checking Mapillary imagery for $panoId; treating as inconclusive.", e)
              None
          }
    }
  }

  /**
   * Stores the pitch and roll a Mapillary image entity's `computed_rotation` yields, if the pano has none. It never
   * fails the caller: the pose is a by-product of the existence check, not its purpose.
   */
  private def fillMissingCameraOrientation(panoId: String, image: JsValue): Future[Unit] = {
    (image \ "computed_rotation").asOpt[Seq[Double]].flatMap(mapillaryPitchRoll) match {
      case None                => Future.unit
      case Some((pitch, roll)) =>
        db.run(panoDataTable.fillMissingCameraOrientation(panoId, pitch, roll))
          .map(_ => ())
          .recover { case NonFatal(e) =>
            logger.warn(s"Could not fill the camera orientation of Mapillary pano $panoId.", e)
          }
    }
  }

  /**
   * Checks whether a Panoramax picture still exists via the federated meta-catalog (`GET /api/pictures/:id`), which
   * needs no credential. The catalog answers 404 for a deleted or hidden picture and 200 with the STAC item otherwise.
   *
   * @param panoId Panoramax picture ID (a UUID).
   * @return       `Some(true)` if the imagery exists, `Some(false)` if not, `None` if inconclusive.
   */
  private def panoramaxPanoExists(panoId: String): Future[Option[Boolean]] = {
    ws.url(s"https://api.panoramax.xyz/api/pictures/$panoId")
      .addHttpHeaders("User-Agent" -> OutboundHttp.UserAgent)
      .withRequestTimeout(5.seconds)
      .get()
      .flatMap { response =>
        val timestamp = OffsetDateTime.now
        response.status match {
          case 200 if (Json.parse(response.body) \ "id").toOption.isDefined =>
            db.run(
              panoDataTable.updateExpiredStatus(panoId, expired = false, Some(backupExists(panoId)), timestamp)
            ).map(_ => Some(true))
          case 404 =>
            db.run(panoDataTable.updateExpiredStatus(panoId, expired = true, Some(backupExists(panoId)), timestamp))
              .map(_ => Some(false))
          case other =>
            // Inconclusive (rate limit, 5xx, unexpected body). Don't assume the picture is gone.
            logger.info(
              s"Panoramax existence check inconclusive ($other) for $panoId: ${response.body[String].take(200)}"
            )
            Future.successful(None)
        }
      }
      .recover {
        // A transient network error doesn't mean the picture is gone; treat as inconclusive.
        case _: SocketTimeoutException => None
        case _: IOException            => None
        case e: Exception              =>
          logger.warn(s"Unexpected error checking Panoramax imagery for $panoId; treating as inconclusive.", e)
          None
      }
  }

  /**
   * Signs a Google Maps request using a signing secret.
   * https://developers.google.com/maps/documentation/maps-static/get-api-key#dig-sig-manual
   */
  def signUrl(urlString: String): String = {
    // The signed part is everything after the host. Sliced rather than parsed: java.net.URI rejects characters a stored
    // pano id can carry, and a throw here would fail the whole batch of lookups instead of only that pano's.
    val resource: String = urlString.substring(urlString.indexOf('/', urlString.indexOf("://") + 3))

    // Get an HMAC-SHA1 Mac instance and initialize it with the HMAC-SHA1 key.
    val mac: Mac = Mac.getInstance("HmacSHA1")
    mac.init(sha1Key)

    // Compute the binary signature for the request.
    val sigBytes: Array[Byte] = mac.doFinal(resource.getBytes())

    // Base 64 encode the binary signature and convert the signature to 'web safe' base 64.
    val signature: String = Base64.getEncoder().encodeToString(sigBytes).replace('+', '-').replace('/', '_')

    // Return signed url.
    urlString + "&signature=" + signature
  }

  /**
   * Creates a URL that will retrieve a static image of the label's panorama from the Google Street View Static API.
   * The still is the Explore frame the label was placed in at `StaticStillWidth x StaticStillHeight`, so a marker
   * drawn at the label's canvas fraction lands on the feature; it does not include the label itself.
   * More information here: https://developers.google.com/maps/documentation/streetview/intro
   *
   * @param panoId Id of gsv pano.
   * @param panoSrc The type of pano viewer the labels must have been added on (GSV, Mapillary, etc).
   * @param heading Compass heading of the camera.
   * @param pitch Up or down angle of the camera relative to the vehicle.
   * @param zoom Zoom level of the canvas (for fov calculation).
   * @param canvasWidth With `canvasHeight`, the frame the label was placed in (#5085), which sets the fov it rendered at.
   * @param canvasHeight Height of that frame.
   * @return Image URL that represents the background of the label.
   */
  def getBrowserImageUrl(
      panoId: String,
      panoSrc: PanoSource,
      heading: Double,
      pitch: Double,
      zoom: Double,
      canvasWidth: Int,
      canvasHeight: Int
  ): Option[String] = gsvStillUrl(panoId, panoSrc, heading, pitch, zoom, canvasWidth, canvasHeight, googleApiKey)

  def getServerImageUrl(
      panoId: String,
      panoSrc: PanoSource,
      heading: Double,
      pitch: Double,
      zoom: Double,
      canvasWidth: Int,
      canvasHeight: Int
  ): Option[String] = gsvStillUrl(panoId, panoSrc, heading, pitch, zoom, canvasWidth, canvasHeight, googleServerKey)

  /**
   * Builds the signed Street View still behind [[getBrowserImageUrl]] and [[getServerImageUrl]].
   * @param apiKey The browser key or the server key, depending on who will load the URL.
   * @return       Signed image URL, or `None` for imagery that isn't from GSV.
   */
  private def gsvStillUrl(
      panoId: String,
      panoSrc: PanoSource,
      heading: Double,
      pitch: Double,
      zoom: Double,
      canvasWidth: Int,
      canvasHeight: Int,
      apiKey: String
  ): Option[String] =
    if (panoSrc != PanoSource.Gsv) None
    else Some(signUrl(staticStillUrl(panoId, heading, pitch, zoom, canvasWidth, canvasHeight, apiKey)))

  def getGsvImageUrlsForStreet(streetEdgeId: Int): Future[Seq[String]] = {
    db.run(for {
      streetOption: Option[StreetEdge] <- streetEdgeTable.getStreet(streetEdgeId)
      startDir: Option[Double]         <- streetEdgeTable.directionFromStart(streetEdgeId)
      endDir: Option[Double]           <- streetEdgeTable.directionFromEnd(streetEdgeId)
    } yield {
      streetOption.toSeq.flatMap { street =>
        val startPoint: Point = street.geom.getStartPoint
        val endPoint: Point   = street.geom.getEndPoint
        Seq(
          startDir.map(sd => (startPoint.getY, startPoint.getX, Math.toDegrees(sd))),
          endDir.map(ed => (endPoint.getY, endPoint.getX, Math.toDegrees(ed)))
        ).flatten
      }
    }).flatMap { endpoints =>
      Future.traverse(endpoints) { case (lat, lng, heading) => verifiedEndpointUrl(lat, lng, heading) }.map(_.flatten)
    }
  }

  /**
   * The signed image URL for one street endpoint, or None when its nearest pano can't be verified as near it. A
   * location-based Static request can't be checked (the image carries no position), so the free metadata call places
   * the pano first and the image is then requested by id (#5464).
   */
  private def verifiedEndpointUrl(lat: Double, lng: Double, heading: Double): Future[Option[String]] = {
    val url = signUrl(
      s"https://maps.googleapis.com/maps/api/streetview/metadata?source=outdoor" +
        s"&location=$lat,$lng&radius=$GsvSearchRadiusMeters&key=$googleServerKey"
    )
    ws.url(url)
      .withRequestTimeout(5.seconds)
      .get()
      .map { response =>
        endpointPanoWithin(Json.parse(response.body), lat, lng, GsvSearchRadiusMeters)
          .map(panoId => signUrl(staticEndpointUrl(panoId, heading, googleServerKey)))
      }
      .recover { case NonFatal(_) => None } // Unverifiable (timeout, non-JSON body) is dropped: unchecked is the bug.
  }

  def insertPanoHistories(histories: Seq[PanoHistorySubmission]): Future[Unit] = {
    db.run(DBIO.traverse(histories) { panoHist =>
      DBIO.seq(
        panoDataTable.updatePanoHistorySaved(panoHist.currPanoId, Some(panoHist.panoHistorySaved)),
        DBIO.sequence(panoHist.history.map { h =>
          panoHistoryTable.insertIfNew(PanoHistory(h.panoId, h.date, panoHist.currPanoId))
        })
      )
    }).map { _ => () }
  }

  def getAllPanos: Future[Seq[PanoDataSlim]] = db.run(panoDataTable.getAllPanos)

  /**
   * Checks if panos are expired on a nightly basis. Called from CheckImageExpiryActor.scala.
   *
   * Get as many as 5% of the panos with labels on them, or 5000, whichever is smaller (but at least
   * `minPanosToCheck`). Check if the panos are expired and update the database accordingly. Also re-check panos that
   * are already marked as expired to make sure that they weren't marked so incorrectly: a budget of 2.5% or 2500
   * (whichever is smaller) minus the number of unexpired panos checked, but at least `minPanosToCheck`.
   */
  def checkForImagery: Future[ImageryCheckResult] = {
    // Nightly floor for both sample sizes, so that checking always makes some progress: the percentage-based sizes
    // round to 0 on small corpora, and the expired budget zeroes out on nights when the unexpired queue is full.
    // getPanoIdsToCheckExpiration's take(n) caps at the stale pool, so the floor never overshoots (#4638).
    val minPanosToCheck: Int = 100
    db.run(
      for {
        // Choose a bunch of panos that haven't been checked in the past 3 months to check.
        nPanos: Int <- panoDataTable.countCheckablePanosWithLabels
        nUnexpiredPanosToCheck: Int =
          Math.max(minPanosToCheck, Math.min(MaxUnexpiredPanosPerSweep, (0.05 * nPanos).toInt))
        panosToCheck: Seq[(String, PanoSource)] <- panoDataTable
          .getPanoIdsToCheckExpiration(nUnexpiredPanosToCheck, expired = false)
        _ = logger.info(s"Checking ${panosToCheck.length} unexpired panos.")

        // Choose some panos that are already marked as expired to double-check.
        nExpiredPanosToCheck: Int =
          Math.max(minPanosToCheck, Math.min(2500, (0.025 * nPanos).toInt) - panosToCheck.length)
        expiredPanosToCheck: Seq[(String, PanoSource)] <-
          panoDataTable.getPanoIdsToCheckExpiration(nExpiredPanosToCheck, expired = true)
      } yield {
        logger.info(s"Checking ${expiredPanosToCheck.length} expired panos.")

        // Check each pano against whichever provider it came from, then tally the three outcomes.
        checkImageryBounded(panosToCheck ++ expiredPanosToCheck).flatMap { responses =>
          // Heal any pano whose log disagrees with pano_data.expired, so a missed transition dangles for at most a
          // day (#5007). The sweep's own updates have already committed by here, so a failed repair must not
          // propagate: that would mark a successful sweep failed on /admin/health and lose the counts it learned.
          db.run(panoImageryChangeTable.reconcile())
            .map { healedPanoIds =>
              if (healedPanoIds.nonEmpty) {
                val preview = healedPanoIds.take(20).mkString(", ") + (if (healedPanoIds.length > 20) ", ..." else "")
                logger.warn(
                  s"Healed ${healedPanoIds.length} missed imagery transition(s) — either a writer of " +
                    s"pano_data.expired is skipping the pano_imagery_change log, or the snapshot race documented " +
                    s"on PanoDataTable.updateExpiredStatus fired: $preview"
                )
              }
              Some(healedPanoIds.length)
            }
            .recover { case NonFatal(e) =>
              logger.error("Imagery-log reconciliation failed; the sweep's own results stand.", e)
              None
            }
            .map { reconciled =>
              ImageryCheckResult(
                stillThere = responses.count(_.contains(true)),
                gone = responses.count(_.contains(false)),
                errors = responses.count(_.isEmpty),
                reconciled = reconciled
              )
            }
        }
      }
    ).flatten
  }

  /**
   * Runs `panoExists` over a batch of panos with at most `ImageryCheckConcurrency` checks in flight at once.
   *
   * @param panos Pano IDs paired with the imagery source to check each one against.
   * @return      One result per pano, in completion order: `Some(true)` exists, `Some(false)` gone, `None` unknown.
   */
  private def checkImageryBounded(panos: Seq[(String, PanoSource)]): Future[Seq[Option[Boolean]]] = {
    Source(panos.toVector)
      .mapAsyncUnordered(ImageryCheckConcurrency) { case (panoId, source) =>
        // One bad pano must not abort the sweep: the stream's default supervision would drop every pano not yet
        // pulled. The providers recover their own exceptions, so this only catches a throw before their Future exists.
        Future(panoExists(panoId, source)).flatten.recover { case NonFatal(e) =>
          logger.warn(s"Imagery check for $panoId threw; treating as inconclusive.", e)
          None
        }
      }
      .runWith(Sink.seq)
  }

  def getCropDirectory: String = cropsDir.getPath

  /** Checks whether a locally-hosted equirectangular backup image exists for the given pano. */
  def backupExists(panoId: String): Boolean = localBackupImageFile(panoId).isDefined

  /** Returns a signed URL for a pano's backup image if it exists, or None otherwise. */
  def backupImageUrl(panoId: String): Option[String] =
    if (backupExists(panoId)) Some(signingService.signedUrl(s"/backupImage/$panoId")) else None

  /** Sets has_backup = true for the given pano (no-op when it's already true). */
  def markHasBackup(panoId: String): Future[Int] = db.run(panoDataTable.markHasBackup(panoId))

  /** Returns the on-disk file where a label's crop image is (or would be) stored. */
  def cropFile(labelId: Int, labelType: String): File =
    File(File(cropsDir, labelType), s"crop_$labelId.png")

  /** Checks whether a crop image file exists for the given label. */
  def cropExists(labelId: Int, labelType: LabelType): Boolean =
    cropFile(labelId, labelType.name).exists()

  /** Returns a signed crop image URL if a crop file exists for the given label, or None otherwise. */
  def cropUrl(labelId: Int, labelType: LabelType): Option[String] =
    if (cropExists(labelId, labelType)) Some(signingService.signedUrl(s"/cropImage/${labelType.name}/$labelId"))
    else None

  /** Returns a signed URL for a crop's thumbnail if a crop file exists for the given label, or None otherwise. */
  def cropThumbnailUrl(labelId: Int, labelType: LabelType): Option[String] =
    if (cropExists(labelId, labelType))
      Some(signingService.signedUrl(s"/cropImage/${labelType.name}/$labelId/thumbnail"))
    else None

  def getAttributions(panoIds: Seq[String]): Future[Map[String, ImageryAttribution.Line]] =
    db.run(panoDataTable.getAttributions(panoIds))

  /**
   * Moves a label's crop to the directory of its new type (#3671), since crops are filed by type. A missing source is
   * fine (no crop yet, or already moved by a retried write), and a failed move is only logged: CropService cuts a
   * fresh crop under the new type on its next run either way.
   * @return Whether a file was moved.
   */
  def moveCrop(labelId: Int, from: LabelType, to: LabelType): Boolean = {
    val source = cropFile(labelId, from.name)
    val target = cropFile(labelId, to.name)
    if (from == to || !source.isFile) false
    else {
      try {
        Files.createDirectories(target.getParentFile.toPath)
        Files.move(source.toPath, target.toPath, StandardCopyOption.REPLACE_EXISTING)
        true
      } catch {
        case NonFatal(e) =>
          logger.warn(s"Could not move crop for label $labelId from ${from.name} to ${to.name}: ${e.getMessage}")
          false
      }
    }
  }

  /**
   * Returns the on-disk file for a self-hosted pano image if one exists on the filesystem. Images are stored at
   * `<pano.images.directory>/<city-id>/<panoId[0:2]>/<panoId>.<ext>`. Tries jpg/jpeg/png in order.
   */
  def localBackupImageFile(panoId: String): Option[File] = {
    val dir = File(panosBaseDir, panoId.take(2))
    Seq("jpg", "jpeg", "png").iterator
      .map(ext => File(dir, s"$panoId.$ext"))
      .find(_.exists())
  }

  /**
   * Checks the file before the row, so the common miss (no stored image) never touches the DB. Each refusal names its
   * own cause (#5183) because each points somewhere different: the store and the scraper, or whatever wrote pano_data.
   * A served row needs `PanoData.hasBackupViewerFields`; a NaN pitch or roll is handed on as absent: JSON has no NaN,
   * and the viewer treats the two alike.
   */
  def getLocalBackupImage(panoId: String): Future[Either[String, PanoData]] = {
    if (localBackupImageFile(panoId).isEmpty) {
      Future.successful(Left(s"No stored image for pano $panoId."))
    } else {
      db.run(panoDataTable.getPano(panoId)).map {
        case None => Left(s"Stored image for pano $panoId cannot be served: no pano_data row.")
        case Some(p) if p.hasBackupViewerFields =>
          Right(p.copy(cameraPitch = p.cameraPitch.filterNot(_.isNaN), cameraRoll = p.cameraRoll.filterNot(_.isNaN)))
        case Some(p) =>
          val missing = p.missingBackupViewerColumns.mkString(", ")
          Left(s"Stored image for pano $panoId cannot be served: pano_data is missing $missing.")
      }
    }
  }
}
