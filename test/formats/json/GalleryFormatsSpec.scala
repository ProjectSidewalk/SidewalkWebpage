package formats.json

import formats.json.GalleryFormats.*
import models.utils.CommonUtils.UiSource
import play.api.libs.json.{JsBoolean, JsError, JsString, JsSuccess, Json}
import util.SidewalkSpec

/**
 * Pure JSON-contract tests for the Gallery label-request reads and the UiSource wire format, covering the pieces the
 * landing-page validation grid (#1638) depends on: the optional `sort` field and the `LandingPage` source value.
 */
class GalleryFormatsSpec extends SidewalkSpec {

  // The two required fields; everything else in GalleryLabelsRequest is optional.
  private val baseRequest = Json.obj("n" -> 14, "loaded_labels" -> Json.arr())

  "galleryLabelsRequestReads" should {
    "parse sort when present" in {
      val result = (baseRequest + ("sort" -> JsString("recent"))).validate[GalleryLabelsRequest]
      result.map(_.sort) mustBe JsSuccess(Some("recent"))
    }

    "leave sort as None when absent" in {
      baseRequest.validate[GalleryLabelsRequest].map(_.sort) mustBe JsSuccess(None)
    }

    "reject a non-string sort" in {
      (baseRequest + ("sort" -> Json.obj())).validate[GalleryLabelsRequest] mustBe a[JsError]
    }

    "parse static_imagery_only when present" in {
      val result = (baseRequest + ("static_imagery_only" -> JsBoolean(true))).validate[GalleryLabelsRequest]
      result.map(_.staticImageryOnly) mustBe JsSuccess(Some(true))
    }

    "leave static_imagery_only as None when absent" in {
      baseRequest.validate[GalleryLabelsRequest].map(_.staticImageryOnly) mustBe JsSuccess(None)
    }

    // #6105: the wire names the card query sends; the controller reads both leniently, so absent is the default.
    "parse source and include_low_quality when present, and leave them None when absent" in {
      val result = (baseRequest + ("source" -> JsString("ai")) + ("include_low_quality" -> JsBoolean(true)))
        .validate[GalleryLabelsRequest]
      result.map(r => (r.source, r.includeLowQuality)) mustBe JsSuccess((Some("ai"), Some(true)))
      baseRequest.validate[GalleryLabelsRequest].map(r => (r.source, r.includeLowQuality)) mustBe JsSuccess(
        (None, None)
      )
    }
  }

  "uiSourceReads" should {
    "accept the landing-page validation grid's source" in {
      JsString("LandingPage").validate[UiSource] mustBe JsSuccess(UiSource.LandingPage)
    }

    "reject an unknown source" in {
      JsString("NotARealSource").validate[UiSource] mustBe a[JsError]
    }
  }
}
