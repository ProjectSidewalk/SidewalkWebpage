package controllers

import controllers.base.{CustomBaseController, CustomControllerComponents}
import play.api.libs.json.{JsObject, Json}
import play.api.mvc.{Action, AnyContent, RangeResult}
import service.BasemapService

import javax.inject.{Inject, Singleton}

/** Serves the maps' tile archives (#5716, #6164), which MapLibre reads in pieces by byte-range requests. */
@Singleton
class BasemapController @Inject() (cc: CustomControllerComponents, basemapService: BasemapService)
    extends CustomBaseController(cc) {

  /**
   * Each cut gets a new name, so a browser may cache an archive for good.
   *
   * @param name The archive's file name, from [[BasemapController.pageData]].
   * @return     The requested bytes, or 404.
   */
  def archive(name: String): Action[AnyContent] = Action { request =>
    basemapService.archiveFile(name) match {
      case Some(file) =>
        RangeResult
          .ofPath(file.toPath, request.headers.get(RANGE), Some("application/vnd.pmtiles"))
          .withHeaders(CACHE_CONTROL -> "public, max-age=31536000, immutable")
      case None => NotFound
    }
  }
}

object BasemapController {

  /** The glyph URL pattern; its own route, since no fingerprinted asset name can match a pattern. */
  val GlyphsUrl: String = s"${routes.Assets.at("/public/vendor/basemap-glyphs", "").url}{fontstack}/{range}.pbf"

  /** The map icons' URL, less the `.json` or `.png` MapLibre adds; `{flavor}` is the style's `light` or `dark`. */
  val SpriteUrl: String = s"${routes.Assets.at("/public/vendor/basemap-sprites", "").url}{flavor}"

  /**
   * @param archive The current city archive's file name, or None before the city's first build.
   * @return        The minimap's `{tilesUrl, glyphsUrl}`, with `tilesUrl` null when there's no archive.
   */
  def pageData(archive: Option[String]): JsObject =
    Json.obj("tilesUrl" -> archive.map(routes.BasemapController.archive(_).url), "glyphsUrl" -> GlyphsUrl)

  /**
   * @param archives `BasemapService.currentArchives`: file names, most detailed first.
   * @return         A full-page map's `{archives, glyphsUrl, spriteUrl}`.
   */
  def mapData(archives: Seq[String]): JsObject = Json.obj(
    "archives"  -> archives.map(routes.BasemapController.archive(_).url),
    "glyphsUrl" -> GlyphsUrl,
    "spriteUrl" -> SpriteUrl
  )
}
