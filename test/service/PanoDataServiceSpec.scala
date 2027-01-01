package service

import models.label.{LabelPointTable, POV}
import models.pano.{PanoData, PanoSource}
import models.utils.CommonUtils
import org.scalatest.funsuite.AnyFunSuite
import org.scalatest.matchers.should.Matchers
import play.api.libs.json.Json
import service.PanoDataService.Infra3dToken

import java.nio.file.{Files, Path}
import java.time.OffsetDateTime

/**
 * Pure (no DB, no app boot) unit tests for the label lat/lng estimator (#4765/#4766): the saturating-cotangent
 * distance blend and the exact-bearing destination in `PanoDataService.toLatLng`.
 *
 * Every expected value below is pinned from the research, not from running this implementation and recording what it
 * said. Two published summaries in the label-latlng-estimation repo are the source: `final_coefficients` in
 * `data/modern-truth-summary.json` (the camera height and `max_answer_m`) and `provisional_coefficients` +
 * `meta.dist_cap_m` in `data/distance-refit-summary.json` (the blend angle and the distance cap). Distances at
 * specific depressions come from an independent transcription of the blend against those constants, so a
 * transcription error on either side fails loudly here.
 *
 * A refit that changes the constants must re-pin these from the new summary in the same change — and the jsdom
 * suite's fixture with them (test/js/exploreLabelLatLngEstimate.test.js).
 *
 * Also here, pure for the same reason: the two Street View Static API requests (#3095) and the fov curve they and the
 * canvas projection share, held to `util.pano.zoomToFov` and to the measured fixture behind gsvFovContract.test.js.
 */
class PanoDataServiceSpec extends AnyFunSuite with Matchers {

  private val eps = 1e-9

  /** A Graph API error body; the shapes are ones Mapillary sent (sidewalk-panorama-tools, September 2026). */
  private def graphError(kind: String, code: Int, subcode: Option[Int] = None): String =
    Json
      .obj(
        "error" -> (Json.obj("type" -> kind, "code" -> code) ++
          subcode.fold(Json.obj())(s => Json.obj("error_subcode" -> s)))
      )
      .toString

  test("Mapillary existence: a 200 naming the image means it exists, and a 404 means it is gone") {
    PanoDataService.readMapillaryExistence(200, """{"id": "123"}""") shouldBe Some(true)
    PanoDataService.readMapillaryExistence(404, "{}") shouldBe Some(false)
    PanoDataService.readMapillaryExistence(404, "<html>Not Found</html>") shouldBe Some(false)
    PanoDataService.readMapillaryExistence(404, graphError("MLYApiException", 100, Some(33))) shouldBe Some(false)
  }

  test("Mapillary existence: code 100/33 also means missing permissions, so it doesn't say the image is gone") {
    PanoDataService.readMapillaryExistence(400, graphError("MLYApiException", 100, Some(33))) shouldBe None
  }

  test("Mapillary existence: a token error never says the image is gone, whatever its status") {
    for (status <- Seq(400, 401, 403, 404, 500)) withClue(s"$status: ") {
      PanoDataService.readMapillaryExistence(status, graphError("OAuthException", 190)) shouldBe None
    }
  }

  test("Mapillary existence: a bad request, a rate limit, a 5xx or a 200 without the image doesn't say") {
    PanoDataService.readMapillaryExistence(400, graphError("MLYApiException", 100)) shouldBe None
    PanoDataService.readMapillaryExistence(400, "") shouldBe None
    PanoDataService.readMapillaryExistence(429, "{}") shouldBe None
    PanoDataService.readMapillaryExistence(500, "{}") shouldBe None
    PanoDataService.readMapillaryExistence(503, "<html>Service Unavailable</html>") shouldBe None
    PanoDataService.readMapillaryExistence(200, "{}") shouldBe None
    PanoDataService.readMapillaryExistence(200, "not JSON") shouldBe None
  }

  test("cotangent branch: distance is the camera height over tan(depression)") {
    // At 45 degrees the cotangent is 1, so the answer is the fitted camera height itself.
    PanoDataService.estimateDistanceFromPanoM(45.0) shouldBe (2.341219672825709 +- eps)
    PanoDataService.estimateDistanceFromPanoM(15.0) shouldBe (8.737550770665331 +- eps)
    PanoDataService.estimateDistanceFromPanoM(30.0) shouldBe (4.055111425013912 +- eps)
    PanoDataService.estimateDistanceFromPanoM(60.0) shouldBe (1.351703808337971 +- eps)
  }

  test("blend handoff: the two branches agree at the blend angle") {
    val atBlend   = PanoDataService.estimateDistanceFromPanoM(11.25)
    val justBelow = PanoDataService.estimateDistanceFromPanoM(11.25 - 1e-9)
    atBlend shouldBe (11.770106120938644 +- eps)
    justBelow shouldBe (atBlend +- 1e-6)
  }

  test("near-horizon tail: linear down to the horizon, then flat above it") {
    PanoDataService.estimateDistanceFromPanoM(5.0) shouldBe (18.480192309211834 +- eps)
    PanoDataService.estimateDistanceFromPanoM(2.0) shouldBe (21.701033679582963 +- eps)
    // The largest answer the blend can produce for any input, pinned as max_answer_m in the fit's summary.
    PanoDataService.estimateDistanceFromPanoM(0.0) shouldBe (23.848261259830384 +- eps)
    PanoDataService.estimateDistanceFromPanoM(-10.0) shouldBe (23.848261259830384 +- eps)
  }

  test("distance decreases monotonically as the depression angle grows") {
    val distances = (-5 to 85).map(d => PanoDataService.estimateDistanceFromPanoM(d.toDouble))
    distances.zip(distances.tail).foreach { case (nearHorizon, steeper) => steeper should be <= nearHorizon }
  }

  test("toLatLng: a label on the pano's center column lands along the camera heading") {
    val (panoLat, panoLng, cameraHeading) = (47.6553, -122.3035, 90.0)
    val (panoWidth, panoHeight)           = (13312, 6656)
    val (panoX, panoY)                    = (panoWidth / 2, 4160) // 62.5% down the pano = 22.5 degrees depression.
    val expectedDistanceM                 = PanoDataService.estimateDistanceFromPanoM(22.5)
    val (expectedLat, expectedLng)        =
      CommonUtils.calculateDestination(panoLat, panoLng, expectedDistanceM / 1000.0, cameraHeading)
    val (lat, lng) =
      PanoDataService.toLatLng(panoLat, panoLng, panoX, panoY, panoWidth, panoHeight, cameraHeading)
    lat shouldBe (expectedLat +- eps)
    lng shouldBe (expectedLng +- eps)
  }

  test("toLatLng: an off-center label bears away from the camera heading by its share of the pano's width") {
    // The pano's left edge looks 180 degrees behind the camera and each fraction of the width is that fraction of a
    // full turn clockwise from it, so a quarter of the way across is 90 degrees counter-clockwise of the camera
    // heading. Stated from the projection rather than read back out of calculatePovFromPanoXY, so a flipped sign or a
    // dropped half-turn in that mapping fails here.
    val (panoLat, panoLng, cameraHeading) = (47.6553, -122.3035, 237.5)
    val (panoWidth, panoHeight)           = (13312, 6656)
    val panoY                             = 4160 // 62.5% down the pano = 22.5 degrees depression.
    val distanceKm                        = PanoDataService.estimateDistanceFromPanoM(22.5) / 1000.0
    val (expectedLat, expectedLng)        =
      CommonUtils.calculateDestination(panoLat, panoLng, distanceKm, cameraHeading - 90.0)
    val (lat, lng) =
      PanoDataService.toLatLng(panoLat, panoLng, panoWidth / 4, panoY, panoWidth, panoHeight, cameraHeading)
    lat shouldBe (expectedLat +- eps)
    lng shouldBe (expectedLng +- eps)
  }

  test("toLatLng: a bearing that comes out negative lands where its in-range equivalent does") {
    // Scala's % keeps the sign of its left operand, so a westward camera heading leaves the bearing negative rather
    // than wrapping into [0, 360). The destination formula is periodic, so the two must agree.
    val (panoLat, panoLng)      = (47.6553, -122.3035)
    val (panoWidth, panoHeight) = (13312, 6656)
    val panoY                   = 4160
    val distanceKm              = PanoDataService.estimateDistanceFromPanoM(22.5) / 1000.0
    // panoX one eighth across gives 10 - 180 + 45 = -125 degrees, whose in-range equivalent is 235.
    val (expectedLat, expectedLng) = CommonUtils.calculateDestination(panoLat, panoLng, distanceKm, 235.0)
    val (lat, lng)                 =
      PanoDataService.toLatLng(panoLat, panoLng, panoWidth / 8, panoY, panoWidth, panoHeight, 10.0)
    lat shouldBe (expectedLat +- eps)
    lng shouldBe (expectedLng +- eps)
  }

  test("toLatLng is independent of panorama resolution (#4765)") {
    // The same scene at two native resolutions: pano coordinates scaled proportionally must give the same lat/lng.
    val lowRes  = PanoDataService.toLatLng(47.6553, -122.3035, 1440, 1800, 5760, 2880, 237.5)
    val highRes = PanoDataService.toLatLng(47.6553, -122.3035, 3328, 4160, 13312, 6656, 237.5)
    lowRes._1 shouldBe (highRes._1 +- eps)
    lowRes._2 shouldBe (highRes._2 +- eps)
  }

  // Forward projection (calculatePovIfCentered + calculatePanoXYFromPov), the record-consistency math for #4842.
  // Every expected value is pinned from sidewalk-panorama-tools' pov_replay.py — the NumPy port whose fidelity the
  // era-replay study measured at 100% of 438k labels — not from running this implementation. Two fixtures are real
  // production records: Teaneck label 14955's stored record reproducing its stored pano (5217, 4972), and Chicago
  // label 65640's REPAIRED record reproducing its truth (6453, 4688) (off-target-markers report §5-6).

  test("a click at the canvas center is the viewport itself") {
    val pov = PanoDataService.calculatePovIfCentered(POV(123.4, -17.25, 1.0), 360.0, 240.0, 720, 480, PanoSource.Gsv)
    pov.heading shouldBe (123.4 +- eps)
    pov.pitch shouldBe (-17.25 +- eps)
    PanoDataService.calculatePanoXYFromPov(pov, 100.0, 16384, 8192) shouldBe ((9257, 4881))
  }

  test("a real record reproduces its stored pano_x/pano_y (Teaneck 14955)") {
    val pov = PanoDataService.calculatePovIfCentered(POV(298.25, -35.0, 1.0), 451.0, 142.0, 720, 480, PanoSource.Gsv)
    pov.heading shouldBe (312.7293509714128 +- 1e-6) // -47.27065 wrapped into [0, 360)
    pov.pitch shouldBe (-19.252086018069306 +- 1e-6)
    PanoDataService.calculatePanoXYFromPov(pov, 18.107881546020508, 16384, 8192) shouldBe ((5217, 4972))
  }

  test("a repaired record lands on the label's truth coordinate (Chicago 65640)") {
    val pov =
      PanoDataService.calculatePovIfCentered(POV(155.9336, -15.0063, 3.0), 81.0, 195.0, 720, 480, PanoSource.Gsv)
    PanoDataService.calculatePanoXYFromPov(pov, 183.0481719970703, 16384, 8192) shouldBe ((6453, 4688))
  }

  // The frame contract (#5085): only the frame's aspect ratio enters the projection, so a uniformly scaled frame
  // is the same frame, and a frame of a different shape is not (docs/label-latlng-estimation.md, "The frame contract").
  test("the same click fractions in a 720x480 and a 1440x960 frame give one direction") {
    val boxed  = PanoDataService.calculatePovIfCentered(POV(298.25, -35.0, 1.0), 451.0, 142.0, 720, 480, PanoSource.Gsv)
    val scaled =
      PanoDataService.calculatePovIfCentered(POV(298.25, -35.0, 1.0), 902.0, 284.0, 1440, 960, PanoSource.Gsv)
    scaled.heading shouldBe (boxed.heading +- eps)
    scaled.pitch shouldBe (boxed.pitch +- eps)
  }

  test("an off-center click read against a 720x405 frame is a different direction than against 720x480") {
    val boxed = PanoDataService.calculatePovIfCentered(POV(298.25, -35.0, 1.0), 451.0, 142.0, 720, 480, PanoSource.Gsv)
    val wide  = PanoDataService.calculatePovIfCentered(POV(298.25, -35.0, 1.0), 451.0, 142.0, 720, 405, PanoSource.Gsv)
    // The vertical origin moved by 37.5 px, about 5.4 deg of pitch at zoom 1; the heading shifts under a degree, only
    // through the viewport's own tilt.
    wide.heading shouldBe (boxed.heading +- 1.5)
    math.abs(wide.pitch - boxed.pitch) should be > 2.0
  }

  // GSV's vertical-fov clamp (#5083), the same model as util.pano.renderedHFov; test/js/panoProjection.test.js pins
  // the JS half against the same numbers, and test/js/gsvFovContract.test.js pins the JS half against the recording.
  test("renderedHFov is the zoom curve at 3:2 on every source and at any aspect off GSV") {
    for (zoom <- Seq(1.0, 2.0, 3.0)) {
      PanoDataService.renderedHFov(zoom, 1.5, PanoSource.Gsv) shouldBe (PanoDataService.getFov(zoom) +- eps)
      PanoDataService.renderedHFov(zoom, 2.0, PanoSource.Mapillary) shouldBe (PanoDataService.getFov(zoom) +- eps)
    }
  }

  test("renderedHFov follows GSV's clamped vertical field on wide and tall viewports") {
    // 2:1 at zoom 3 implies a 14.05 deg vertical field, under the 14.97 floor: the floor pins and hFov widens to ~29.4.
    PanoDataService.renderedHFov(3.0, 2.0, PanoSource.Gsv) shouldBe (29.44 +- 0.01)
    // 3:4 at zoom 1 implies 106 deg vertically, over the 89.84 ceiling: hFov narrows to ~73.6.
    PanoDataService.renderedHFov(1.0, 0.75, PanoSource.Gsv) shouldBe (73.58 +- 0.01)
    PanoDataService.GSV_VFOV_CLAMP_DEG shouldBe ((14.97, 89.84))
  }

  test("a wide-frame click on GSV is replayed with the clamped fov, not the curve") {
    val clamped = PanoDataService.calculatePovIfCentered(POV(100.0, -10.0, 3.0), 700.0, 200.0, 720, 360, PanoSource.Gsv)
    val curve   =
      PanoDataService.calculatePovIfCentered(POV(100.0, -10.0, 3.0), 700.0, 200.0, 720, 360, PanoSource.Mapillary)
    math.abs(clamped.heading - curve.heading) should be > 0.5 // ~29.4 vs 27.7 deg across 720 px, read 340 px off center.
  }

  test("pano x wraps at the seam instead of going out of range") {
    // A corner click on a viewport just west of north, camera looking almost due north: x must wrap into range.
    val pov = PanoDataService.calculatePovIfCentered(POV(359.5, -10.0, 2.0), 700.0, 460.0, 720, 480, PanoSource.Gsv)
    pov.heading shouldBe (26.307176630462052 +- 1e-6)
    pov.pitch shouldBe (-24.403575993903466 +- 1e-6)
    val (panoX, panoY) = PanoDataService.calculatePanoXYFromPov(pov, 0.25, 13312, 6656)
    (panoX, panoY) shouldBe ((7620, 4230))
    panoX should (be >= 0 and be < 13312)
  }

  test("the forward projection round-trips through calculatePovFromPanoXY") {
    // Project a click to pano pixels, invert with the existing inverse: the label direction must come back
    // (to within the half-pixel the integer pano coordinate quantizes away).
    val pov = PanoDataService.calculatePovIfCentered(POV(210.0, -22.0, 2.0), 500.0, 300.0, 720, 480, PanoSource.Gsv)
    val (px, py)     = PanoDataService.calculatePanoXYFromPov(pov, 47.5, 16384, 8192)
    val roundTripped = PanoDataService.calculatePovFromPanoXY(px, py, 16384, 8192, 47.5)
    roundTripped.heading shouldBe (pov.heading +- 0.05)
    roundTripped.pitch shouldBe (pov.pitch +- 0.05)
  }

  test("the Static API still is requested at Google's 640-px cap, in the Explore canvas's own aspect (#3095)") {
    // A 720x480 request came back 640x480 (each edge clamped on its own), with extra sky and ground around a scaled
    // Explore frame. Every marker is drawn at a fraction of that frame, so the still has to be the frame, not more.
    PanoDataService.StaticStillWidth shouldBe 640
    PanoDataService.StaticStillHeight shouldBe 427
    PanoDataService.StaticStillWidth.toDouble / PanoDataService.StaticStillHeight shouldBe
      (LabelPointTable.canvasWidth.toDouble / LabelPointTable.canvasHeight +- 0.002)
  }

  test("the still's URL asks for 640x427 at the labeling POV and an error code, not a placeholder (#5327)") {
    // return_error_code is load-bearing for every consumer's fallback: drop it and missing imagery arrives as a 200
    // grey card that renders like a photo.
    val url = PanoDataService.staticStillUrl("vlX_YTSWIfEkGRYydxIPuA", 183.9990625, -6.5, 1.0, 720, 480, "KEY")
    url shouldBe "https://maps.googleapis.com/maps/api/streetview?pano=vlX_YTSWIfEkGRYydxIPuA" +
      "&size=640x427&heading=183.9990625&pitch=-6.5&fov=" + PanoDataService.getFov(1.0) + "&return_error_code=true" +
      "&key=KEY"
  }

  test("the still is requested at the fov the label's frame rendered, not the zoom curve alone (#5085)") {
    // A zoom-3 label placed in a maximised immersive window (aspect ~1.98) was rendered under GSV's vertical clamp,
    // wider than the curve; the still has to share that fov for its marker to land where the frame's does.
    val curve   = PanoDataService.getFov(3.0)
    val widened = PanoDataService.renderedHFov(3.0, 720.0 / 364, PanoSource.Gsv)
    widened should be > curve
    PanoDataService.staticStillUrl("p", 0, 0, 3.0, 720, 364, "KEY") should include(s"&fov=$widened&")
    PanoDataService.staticStillUrl("p", 0, 0, 3.0, 720, 480, "KEY") should include(s"&fov=$curve&")
  }

  test("the street-endpoint URL asks for the checked pano by id, never by location (#5464)") {
    // A location request can be answered from another state (#5114), and its image carries no position to check, so
    // the image has to be the pano that metadata already placed within the radius.
    val url = PanoDataService.staticEndpointUrl("abc", 271.5, "KEY")
    url shouldBe "https://maps.googleapis.com/maps/api/streetview?pano=abc" +
      "&size=640x640&heading=271.5&pitch=-10&fov=90&return_error_code=true&key=KEY"
    url should not include "location="
    url should not include "radius="
  }

  // The #5114 response: a 25 m search at a Seattle street point answered with a Syracuse photosphere.
  private val seattleLat = 47.6196811
  private val seattleLng = -122.3100703
  private val syracuseOk = Json.parse(
    """{"copyright":"© Carlos Chavez","date":"2014-05","location":{"lat":43.0917906,"lng":-76.1720131},""" +
      """"pano_id":"CAoSLEFGMVFpcE1","status":"OK"}"""
  )

  test("the #5114 Syracuse answer to a Seattle search is rejected; a pano inside the radius is kept (#5464)") {
    PanoDataService.endpointPanoWithin(syracuseOk, seattleLat, seattleLng, 25) shouldBe None
    val (nearLat, nearLng) = CommonUtils.calculateDestination(seattleLat, seattleLng, 0.010, 0.0)
    val nearLoc            = Json.obj("lat" -> nearLat, "lng" -> nearLng)
    val near               = Json.obj("status" -> "OK", "pano_id" -> "near", "location" -> nearLoc)
    PanoDataService.endpointPanoWithin(near, seattleLat, seattleLng, 25) shouldBe Some("near")
    // Inclusive at the edge, as GsvViewer.isWithinSearchRadius is: a pano at exactly the radius is kept.
    val edgeM = CommonUtils.haversineMeters(seattleLat, seattleLng, nearLat, nearLng)
    PanoDataService.endpointPanoWithin(near, seattleLat, seattleLng, edgeM) shouldBe Some("near")
    PanoDataService.endpointPanoWithin(near, seattleLat, seattleLng, edgeM - 0.01) shouldBe None
  }

  test("a metadata response without OK, a pano id, or a position never yields a pano to fetch") {
    val here     = Json.obj("lat" -> seattleLat, "lng" -> seattleLng)
    val unusable = Seq(
      Json.obj("status" -> "ZERO_RESULTS"),
      Json.obj("status" -> "REQUEST_DENIED", "pano_id" -> "p", "location" -> here),
      Json.obj("status" -> "OK", "pano_id"             -> "p"),
      Json.obj("status" -> "OK", "location"            -> here)
    )
    for (json <- unusable) PanoDataService.endpointPanoWithin(json, seattleLat, seattleLng, 25) shouldBe None
  }

  test("getFov is util.pano.zoomToFov, constant for constant") {
    // The still is only the Explore frame if both sides render the same fov for a zoom, and nothing but this holds
    // the Scala copy to the JS one: read the curve's constants out of the JS source, the way gsvFovContract.test.js
    // reads the analyzer's copy. A refit that changes the curve's shape fails the match, which is the point.
    val js    = Files.readString(Path.of("frontend/js/common/pano-viewer/panoUtilities.js"))
    val curve = """(?s)util\.pano\.zoomToFov = \(zoom\) => \{\s*return zoom <= 2\s*""" +
      """\?\s*([\d.]+) - zoom \* ([\d.]+)\s*(?://[^\n]*)?\s*""" +
      """:\s*([\d.]+) / Math\.pow\(([\d.]+), zoom\)"""
    val m = curve.r
      .findFirstMatchIn(js)
      .getOrElse(fail("util.pano.zoomToFov is not the two-piece curve this spec parses"))
    val (a, b, c, d) = (m.group(1).toDouble, m.group(2).toDouble, m.group(3).toDouble, m.group(4).toDouble)
    for (zoom <- Seq(1.0, 1.5, 2.0, 2.5, 3.0)) {
      val jsFov = if (zoom <= 2) a - zoom * b else c / math.pow(d, zoom)
      PanoDataService.getFov(zoom) shouldBe (jsFov +- 1e-9)
    }
  }

  test("getFov matches the measured GSV curve at zoom 1 and 2, and carries the known zoom-3 gap (#5083)") {
    // The same fixture and tolerance as gsvFovContract.test.js, so the two suites can't drift apart on what "the
    // Explore frame" is. Zoom 3 is pinned as a bounded error in both directions: the fitted constant reads 0.35° low,
    // and when the tracked correction lands this fails, which is the reminder to re-pin both suites together.
    val fixture  = Json.parse(Files.readString(Path.of("test/js/fixtures/gsvFovMeasurements.json")))
    val measured = (zoom: Int) => (fixture \ "controlHFovDeg" \ zoom.toString).as[Double]
    PanoDataService.getFov(1.0) shouldBe (measured(1) +- 0.35)
    PanoDataService.getFov(2.0) shouldBe (measured(2) +- 0.35)
    val zoom3Gap = measured(3) - PanoDataService.getFov(3.0)
    zoom3Gap should be > 0.25
    zoom3Gap should be < 0.45
  }

  test("Infra3d token: re-minted when absent or inside the minimum-remaining window, reused otherwise") {
    val now = OffsetDateTime.parse("2026-09-16T12:00:00Z")
    PanoDataService.infra3dTokenNeedsRemint(None, now) shouldBe true
    PanoDataService.infra3dTokenNeedsRemint(Some(Infra3dToken("t", now.plusMinutes(14))), now) shouldBe true
    PanoDataService.infra3dTokenNeedsRemint(Some(Infra3dToken("t", now.plusMinutes(16))), now) shouldBe false
    // An already-expired token is the case that produced black viewers; it must never be reused.
    PanoDataService.infra3dTokenNeedsRemint(Some(Infra3dToken("t", now.minusMinutes(1))), now) shouldBe true
  }

  test("Infra3d token response: expiry dated from the request, defaulting to Cognito's hour") {
    val now = OffsetDateTime.parse("2026-09-16T12:00:00Z")
    PanoDataService.parseInfra3dTokenResponse(Json.obj("access_token" -> "abc", "expires_in" -> 1800), now) shouldBe
      Infra3dToken("abc", now.plusMinutes(30))
    PanoDataService.parseInfra3dTokenResponse(Json.obj("access_token" -> "abc"), now) shouldBe
      Infra3dToken("abc", now.plusHours(1))
  }

  /** A pano_data row with every column the backup viewer needs, for the tests below to knock columns out of. */
  private val completeBackupRow = PanoData(
    panoId = "complete", width = Some(1024), height = Some(512), tileWidth = None, tileHeight = None,
    captureDate = "2024-05", copyright = None, license = None, lat = Some(47.6), lng = Some(-122.3),
    cameraHeading = Some(90.0), cameraPitch = Some(0.0), cameraRoll = None, expired = true,
    lastViewed = OffsetDateTime.parse("2026-01-01T00:00:00Z"), panoHistorySaved = None,
    lastChecked = OffsetDateTime.parse("2026-01-01T00:00:00Z"), source = PanoSource.Mapillary, hasBackup = Some(true),
    address = None, sourceMetadata = None
  )

  test("missingBackupViewerColumns: nothing missing from a complete row, optional columns aside") {
    // tile size and camera_roll are NULL here and must not count: the viewer does without them.
    completeBackupRow.missingBackupViewerColumns shouldBe Nil
  }

  test("missingBackupViewerColumns: no pose is not missing (#5725), a NaN heading is") {
    completeBackupRow.copy(cameraPitch = None).missingBackupViewerColumns shouldBe Nil
    completeBackupRow.copy(cameraHeading = Some(Double.NaN)).missingBackupViewerColumns shouldBe Seq("camera_heading")
  }

  test("missingBackupViewerColumns lists every missing column, in a fixed order") {
    val row = completeBackupRow.copy(cameraHeading = None, lat = None, width = None)
    row.missingBackupViewerColumns shouldBe Seq("width", "lat", "camera_heading")
  }

  test("missingBackupViewerColumns checks the frontend's BACKUP_IMAGE_REQUIRED_FIELDS, in the same order") {
    // The jsdom suite holds that JS list to PanoData's requiredParams (backupImageDataIsComplete.test.js), so this
    // closes the loop: a column added on any of the three sides fails one of the two suites.
    val src     = Files.readString(Path.of("frontend/js/common/utilitiesSidewalk.js"))
    val literal = """BACKUP_IMAGE_REQUIRED_FIELDS\s*=\s*\[([^\]]*)\]""".r
    val listed = literal.findFirstMatchIn(src).map(_.group(1)).getOrElse(fail("BACKUP_IMAGE_REQUIRED_FIELDS not found"))
    val jsFields = "'([^']+)'".r.findAllMatchIn(listed).map(_.group(1)).toSeq
    val allNull  = completeBackupRow.copy(
      width = None, height = None, lat = None, lng = None, cameraHeading = None
    )
    jsFields shouldBe allNull.missingBackupViewerColumns
  }

  // Mapillary `computed_rotation` → (pitch, roll), #5725. Expected values are pinned from the auto-labeler's
  // `geo.mapillary_pitch_roll`, the other writer of pano_data.camera_pitch (sidewalk-auto-labeler#42), not from this
  // implementation. A level camera facing north is a quarter turn about east; the cap cases pitch it down from there.
  private val levelNorth = math.Pi / 2

  test("Mapillary rotation: a real Richmond pano (2163793620710887) gives the pose the JS viewer stored") {
    val Some((pitch, roll)) =
      PanoDataService.mapillaryPitchRoll(Seq(1.3857263583832, 0.71804330335161, -0.58250746512038)): @unchecked
    pitch shouldBe (2.231776541825151 +- 1e-9)
    roll shouldBe (-6.354952531976069 +- 1e-9)
  }

  test("Mapillary rotation: a level camera is pitch 0, roll 0") {
    val Some((pitch, roll)) = PanoDataService.mapillaryPitchRoll(Seq(levelNorth, 0.0, 0.0)): @unchecked
    pitch shouldBe (0.0 +- 1e-9)
    roll shouldBe (0.0 +- 1e-9)
  }

  test("Mapillary rotation: a tilt up to the cap is a pose, past it is not") {
    val Some((pitch44, _)) =
      PanoDataService.mapillaryPitchRoll(Seq(levelNorth + math.toRadians(44.0), 0.0, 0.0)): @unchecked
    pitch44 shouldBe (-44.0 +- 1e-9)
    PanoDataService.mapillaryPitchRoll(Seq(levelNorth + math.toRadians(46.0), 0.0, 0.0)) shouldBe None
    // Upside down, the failed-reconstruction case the cap exists for.
    PanoDataService.mapillaryPitchRoll(Seq(math.Pi, 0.0, 0.0)) shouldBe None
  }

  test("Mapillary rotation: a malformed vector is no pose") {
    PanoDataService.mapillaryPitchRoll(Seq.empty) shouldBe None
    PanoDataService.mapillaryPitchRoll(Seq(levelNorth, 0.0)) shouldBe None
    PanoDataService.mapillaryPitchRoll(Seq(levelNorth, Double.NaN, 0.0)) shouldBe None
    PanoDataService.mapillaryPitchRoll(Seq(levelNorth, 0.0, Double.PositiveInfinity)) shouldBe None
  }
}
