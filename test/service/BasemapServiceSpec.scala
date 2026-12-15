package service

import controllers.BasemapController
import org.scalatest.OptionValues
import play.api.libs.json.{JsNull, JsObject, Json}
import util.SidewalkSpec

import java.io.File
import java.nio.file.Files
import java.time.{Instant, LocalDate}
import scala.concurrent.duration.*

/** The basemap refresh's pure logic (#5716, #6164): when to build, which build, archive names. No app or network. */
class BasemapServiceSpec extends SidewalkSpec with OptionValues {

  private def date(text: String) = LocalDate.parse(text)

  "isDue" should {
    "build for a city that has no archive" in {
      BasemapService.isDue(None, date("2026-10-15")) mustBe true
    }

    "build on the first of a refresh month, but not on the first of another month" in {
      BasemapService.isDue(Some(date("2026-07-02")), date("2026-10-01")) mustBe true
      BasemapService.isDue(Some(date("2026-10-02")), date("2026-11-01")) mustBe false
    }

    "not rebuild on a refresh date when the archive was already cut that day" in {
      // An admin's rebuild that morning, or the startup tick's.
      BasemapService.isDue(Some(date("2026-10-01")), date("2026-10-01")) mustBe false
    }

    "keep trying every night after a refresh date that a failed or missed run let pass" in {
      BasemapService.isDue(Some(date("2026-07-01")), date("2026-10-02")) mustBe true
      BasemapService.isDue(Some(date("2026-07-01")), date("2026-12-31")) mustBe true
    }

    "carry the latest refresh date across the new year" in {
      BasemapService.isDue(Some(date("2026-10-01")), date("2026-12-31")) mustBe false
      BasemapService.isDue(Some(date("2025-12-31")), date("2026-01-01")) mustBe true
    }
  }

  "latestBuild" should {
    "pick the newest build in the style's schema version" in {
      val builds = Json.arr(
        Json.obj("key" -> "20261013.pmtiles", "version" -> "4.15.2"),
        Json.obj("key" -> "20261015.pmtiles", "version" -> "4.15.2"),
        Json.obj("key" -> "20261014.pmtiles", "version" -> "4.15.1")
      )
      BasemapService.latestBuild(builds).value mustBe "20261015"
    }

    "skip a newer build in a schema version the style isn't written for" in {
      val builds = Json.arr(
        Json.obj("key" -> "20261014.pmtiles", "version" -> s"${BasemapService.SchemaMajorVersion}.15.2"),
        Json.obj("key" -> "20261015.pmtiles", "version" -> s"${BasemapService.SchemaMajorVersion + 1}.0.0")
      )
      BasemapService.latestBuild(builds).value mustBe "20261014"
    }

    "find nothing in a listing it can't read" in {
      BasemapService.latestBuild(Json.obj("error" -> "gone")) mustBe None
      BasemapService.latestBuild(Json.arr(Json.obj("key" -> "planet.pmtiles", "version" -> "4.1.0"))) mustBe None
    }
  }

  "archive names" should {
    "carry the build date and when it was cut, read back for the age check" in {
      val cut  = Instant.ofEpochSecond(1760572800L)
      val name = BasemapService.archiveName(BasemapArchive.City, "20261015", cut)
      name mustBe "basemap-20261015-1760572800.pmtiles"
      BasemapService.cutAt(name).value mustBe cut
      BasemapService.buildDate("20261015").value mustBe date("2026-10-15")
    }

    "say which kind of archive a file is, each kind under its own prefix" in {
      BasemapArchive.values.foreach { archive =>
        BasemapService.archiveOf(BasemapService.archiveName(archive, "20261015", Instant.EPOCH)).value mustBe archive
      }
      BasemapArchive.values.map(_.prefix).distinct.length mustBe BasemapArchive.values.length
    }

    "be the only names the archive route serves" in {
      BasemapService.archiveOf(".basemap-20261015-1760572800.pmtiles.part") mustBe None
      BasemapService.archiveOf("../tools/pmtiles-1.31.2/pmtiles") mustBe None
      BasemapService.archiveOf("planet-20261015-1760572800.pmtiles") mustBe None
    }

    "sort newest cut first, ignoring other files and names whose number won't read" in {
      // A forced rebuild from an older build is still the newest cut, so it's the one served.
      val names = Seq(
        "basemap-20261015-100.pmtiles", ".basemap-20261016-300.pmtiles.part", "basemap-20260701-900.pmtiles",
        "basemap-20261015-200.pmtiles", "notes.txt", "basemap-20261015-99999999999999999999.pmtiles"
      )
      BasemapService.newestFirst(names, BasemapArchive.City) mustBe Seq(
        "basemap-20260701-900.pmtiles",
        "basemap-20261015-200.pmtiles",
        "basemap-20261015-100.pmtiles"
      )
    }

    "sort each kind on its own, so a newer file of one kind never hides another kind's" in {
      val names = Seq("basemap-20261015-100.pmtiles", "world-20261015-900.pmtiles", "surroundings-20261015-500.pmtiles")
      BasemapService.newestFirst(names, BasemapArchive.City) mustBe Seq("basemap-20261015-100.pmtiles")
      BasemapService.newestFirst(names, BasemapArchive.Surroundings) mustBe Seq("surroundings-20261015-500.pmtiles")
      BasemapService.newestFirst(names, BasemapArchive.World) mustBe Seq("world-20261015-900.pmtiles")
    }
  }

  "the three archives" should {
    "cover every zoom between them, the world file stopping where the surroundings start" in {
      // A gap would leave a full-page map blank at that zoom anywhere outside the city's own archive.
      BasemapArchive.World.minZoom mustBe None
      BasemapArchive.Surroundings.minZoom.value mustBe BasemapArchive.World.maxZoom.value + 1
      BasemapArchive.City.minZoom mustBe None
      BasemapArchive.City.maxZoom mustBe None
    }

    "be listed most detailed first, the order a full-page map reads them in" in {
      BasemapArchive.values.toSeq mustBe Seq(BasemapArchive.City, BasemapArchive.Surroundings, BasemapArchive.World)
    }
  }

  "a run's details" should {
    "list what was cut, and count as skipped only when nothing was" in {
      val built = BasemapRefreshResult(
        Some("basemap-20261015-1.pmtiles"),
        Some("20261015"),
        Seq("basemap-20261015-1.pmtiles" -> 7000000L, "surroundings-20261015-1.pmtiles" -> 9000000L)
      )
      built.skipped mustBe false
      built.runDetails mustBe Json.obj(
        "skipped" -> false,
        "archive" -> "basemap-20261015-1.pmtiles",
        "build"   -> "20261015",
        "cut"     -> Json.obj("basemap-20261015-1.pmtiles" -> 7000000L, "surroundings-20261015-1.pmtiles" -> 9000000L)
      )

      val fresh = BasemapRefreshResult(Some("basemap-20261015-1.pmtiles"), None, Seq.empty)
      fresh.skipped mustBe true
      (fresh.runDetails \ "skipped").as[Boolean] mustBe true
      (fresh.runDetails \ "cut").as[JsObject] mustBe Json.obj()
    }
  }

  "a cut into a folder cities share" should {
    def sharedDir(): File = {
      val dir = Files.createTempDirectory("basemap-world").toFile
      dir.deleteOnExit()
      dir
    }
    def marker(dir: File) = File(dir, BasemapService.CuttingMarker)

    "run, and leave no marker behind" in {
      val dir = sharedDir()
      BasemapService.unlessBeingCut(dir, 15.minutes)(marker(dir).isFile) mustBe Some(true)
      marker(dir).exists mustBe false
    }

    "be left to a city that is already at it" in {
      val dir = sharedDir()
      marker(dir).createNewFile() mustBe true
      var ran = false
      BasemapService.unlessBeingCut(dir, 15.minutes) { ran = true } mustBe None
      ran mustBe false
      marker(dir).exists mustBe true
      marker(dir).delete()
    }

    "take over from a cut that died and left its marker" in {
      val dir = sharedDir()
      marker(dir).createNewFile() mustBe true
      marker(dir).setLastModified(System.currentTimeMillis - 20.minutes.toMillis) mustBe true
      BasemapService.unlessBeingCut(dir, 15.minutes)("cut") mustBe Some("cut")
      marker(dir).exists mustBe false
    }

    "clear its marker when the cut fails, so the next city can try" in {
      val dir = sharedDir()
      an[IllegalStateException] must be thrownBy
        BasemapService.unlessBeingCut(dir, 15.minutes)(throw IllegalStateException("download failed"))
      marker(dir).exists mustBe false
    }
  }

  "the first build after startup" should {
    "spread cities over an hour, so a deploy doesn't start every city's download at once" in {
      val delays = Seq("seattle-wa", "chicago-il", "taipei", "amsterdam", "teaneck-nj", "zurich")
        .map(actor.BasemapRefreshActor.firstBuildDelay)
      delays.foreach(delay => delay.toMinutes must (be >= 2L and be < 62L))
      delays.distinct.size must be > 1
    }
  }

  "cliArch" should {
    "name the release file for the processors pmtiles builds for, and nothing for others" in {
      BasemapService.cliArch("amd64").value mustBe "x86_64"
      BasemapService.cliArch("aarch64").value mustBe "arm64"
      BasemapService.cliArch("ppc64le") mustBe None
      BasemapService.CliSha256.keySet mustBe Set("x86_64", "arm64")
    }
  }

  "BasemapController.pageData" should {
    "hand the minimap the archive's URL, or null before the first build, and the glyph pattern either way" in {
      val glyphs = "/basemap/glyphs/{fontstack}/{range}.pbf"
      BasemapController.pageData(Some("basemap-20261015-1.pmtiles")) mustBe
        Json.obj("tilesUrl" -> "/basemap/basemap-20261015-1.pmtiles", "glyphsUrl" -> glyphs)
      BasemapController.pageData(None) mustBe Json.obj("tilesUrl" -> JsNull, "glyphsUrl" -> glyphs)
    }
  }

  "BasemapController.mapData" should {
    "hand a full-page map every archive's URL in order, with the glyph and icon patterns" in {
      val data = BasemapController.mapData(Seq("basemap-20261015-1.pmtiles", "world-20261015-1.pmtiles"))
      data mustBe Json.obj(
        "archives"  -> Json.arr("/basemap/basemap-20261015-1.pmtiles", "/basemap/world-20261015-1.pmtiles"),
        "glyphsUrl" -> "/basemap/glyphs/{fontstack}/{range}.pbf",
        "spriteUrl" -> "/basemap/sprites/{flavor}"
      )
    }

    "send an empty list before the first build, which the map draws as a plain background" in {
      (BasemapController.mapData(Seq.empty) \ "archives").as[Seq[String]] mustBe empty
    }
  }
}
