package controllers.helper

import models.api.{
  AiAssessmentForApi,
  AiLabelForApi,
  IntersectionAccessScoreForApi,
  LabelClusterForApi,
  LabelDataForApi,
  RawLabelInClusterDataForApi,
  RegionAccessScoreForApi,
  StreetAccessScoreForApi,
  StreetDataForApi
}
import models.label.{LabelSource, StreetSide}
import models.pano.PanoSource
import models.street.{StreetGradientConfidence, StreetGradientQuality, StreetGradientStats}
import models.utils.AiTagConfidence
import org.apache.pekko.stream.scaladsl.Source
import org.geotools.api.data.{DataStore, DataStoreFinder}
import org.geotools.api.feature.simple.SimpleFeature
import org.geotools.data.shapefile.ShapefileDataStoreFactory
import org.geotools.feature.FeatureTypes
import org.geotools.geopkg.GeoPkgDataStoreFactory
import org.locationtech.jts.geom.{Coordinate, GeometryFactory, PrecisionModel}
import org.scalatest.OptionValues
import org.scalatestplus.play.guice.GuiceOneAppPerSuite
import play.api.Application
import play.api.inject.guice.GuiceApplicationBuilder
import play.api.libs.json.Json
import util.SidewalkSpec

import java.nio.file.{Files, Path}
import java.sql.DriverManager
import java.time.{OffsetDateTime, ZoneOffset}
import scala.concurrent.Await
import scala.concurrent.duration.DurationInt
import scala.jdk.CollectionConverters.*
import scala.util.Using

/**
 * Round-trips `/v3/api/rawLabels`'s two GIS exports through GeoTools and reads the attributes back.
 *
 * The shapefile writers declare their schema as a string and then push values positionally, so a field added to one
 * half and not the other is invisible to the compiler: too many values throw only at write time, and too few silently
 * null the tail of every row. Reading the files back pins the field names -- including that the shapefile's stay
 * inside the DBF's 10-character limit, which is why `street_side` and `centerline_offset_m` become `streetSide` and
 * `ctrOffsetM` there (#2886) -- and pins the values that land under them.
 *
 * It also pins each GeoPackage layer's declared extent, which GeoTools on its own leaves at (0, 0, 0, 0) (#5275), that
 * the shapefile's text survives outside Latin-1 (#5276), and that GeoPackage columns are named, ordered, and filled
 * from the same field list as the JSON and CSV (#5273).
 */
class RawLabelExportSpec extends SidewalkSpec with GuiceOneAppPerSuite with OptionValues {

  override def fakeApplication(): Application =
    GuiceApplicationBuilder().disable[modules.ActorModule].build()

  private val shapefileCreator = app.injector.instanceOf[ShapefilesCreatorHelper]

  private val trainedOn = OffsetDateTime.of(2025, 8, 21, 0, 0, 0, 0, ZoneOffset.UTC)

  private val aiLabel      = AiLabelForApi("rampnet-model@606a11956743", trainedOn, 0.93, "1.0.0")
  private val aiAssessment = AiAssessmentForApi(
    validationResult = "Agree",
    validationConfidence = 0.88,
    validationAccuracy = 0.95,
    validatorModelId = "sidewalk-validator-ai-curbramp",
    validatorTrainingDate = trainedOn,
    validatorRevision = Some("0a1b2c3"),
    taggerModelId = None,
    taggerTrainingDate = None,
    taggerRevision = None,
    tagsConfidence = Some(Seq(AiTagConfidence("narrow", 0.12))),
    apiVersion = "1.0.5",
    assessedAt = trainedOn.plusDays(30)
  )

  /** A label fixture; `streetSide`/`centerlineOffsetM` are the fields under test, the rest are arbitrary but valid. */
  private def sampleLabel(
      labelId: Int,
      streetSide: Option[StreetSide],
      centerlineOffsetM: Option[Double]
  ): LabelDataForApi = LabelDataForApi(
    labelId = labelId,
    userId = "user-uuid",
    panoId = "DsCvWstZYz9JL81V9NloOQ",
    panoSource = PanoSource.Gsv,
    labelType = "CurbRamp",
    severity = Some(1),
    tags = List.empty,
    description = None,
    timeCreated = OffsetDateTime.of(2023, 8, 16, 0, 0, 0, 0, ZoneOffset.UTC),
    highQualityUser = true,
    streetEdgeId = 951,
    osmWayId = 11584845L,
    regionId = 1,
    regionName = "Teaneck",
    streetSide = streetSide,
    centerlineOffsetM = centerlineOffsetM,
    latitude = 40.8839912414551,
    longitude = -74.0243606567383,
    correct = Some(true),
    agreeCount = 2,
    disagreeCount = 0,
    unsureCount = 0,
    validations = Seq.empty,
    comments = Seq.empty,
    aiPlaced = false,
    aiLabel = None,
    aiAssessment = None,
    auditTaskId = Some(6),
    missionId = Some(3),
    imageCaptureDate = Some("2012-08"),
    heading = Some(94.3114318847656),
    pitch = Some(-24.6774997711182),
    zoom = Some(2.0),
    canvasX = Some(395),
    canvasY = Some(151),
    canvasWidth = Some(480),
    canvasHeight = Some(720),
    panoX = Some(1781),
    panoY = Some(3980),
    panoWidth = Some(13312),
    panoHeight = Some(6656),
    cameraHeading = Some(228.928619384766),
    cameraPitch = Some(-0.998329997062683),
    cameraRoll = Some(0.888324597068312)
  )

  // One label on each side of the floor: a left-hand label with an offset, and one with neither.
  private val labels = Seq(
    sampleLabel(8, Some(StreetSide.Left), Some(4.25)),
    sampleLabel(9, None, None)
  )

  // A label the AI placed and then assessed, beside a person's label that the AI never looked at.
  private val aiAndHumanLabels = Seq(
    sampleLabel(8, None, None).copy(aiPlaced = true, aiLabel = Some(aiLabel), aiAssessment = Some(aiAssessment)),
    sampleLabel(9, None, None)
  )

  /** A label-cluster fixture and its raw labels; only their positions and region name vary between tests. */
  private def rawLabel(
      labelId: Int,
      latitude: Double,
      longitude: Double,
      labelSource: LabelSource = LabelSource.Human
  ) = RawLabelInClusterDataForApi(
    labelId = labelId,
    userId = "user-uuid",
    labelSource = labelSource,
    panoId = "DsCvWstZYz9JL81V9NloOQ",
    panoSource = Some(PanoSource.Gsv),
    severity = Some(1),
    timeCreated = OffsetDateTime.of(2023, 8, 16, 0, 0, 0, 0, ZoneOffset.UTC),
    latitude = latitude,
    longitude = longitude,
    correct = None,
    imageCaptureDate = None
  )

  private def cluster(id: Int, latitude: Double, longitude: Double, labels: Seq[RawLabelInClusterDataForApi]) =
    LabelClusterForApi(
      labelClusterId = id,
      labelType = "CurbRamp",
      streetEdgeId = 951,
      intersectionId = None,
      osmWayId = 11584845L,
      regionId = 1,
      regionName = "Teaneck",
      avgImageCaptureDate = None,
      avgLabelDate = None,
      medianSeverity = Some(1),
      agreeCount = 0,
      disagreeCount = 0,
      unsureCount = 0,
      clusterSize = labels.size,
      aiLabelCount = labels.count(_.labelSource == LabelSource.Ai),
      humanLabelCount = labels.count(_.labelSource == LabelSource.Human),
      labelIds = labels.map(_.labelId),
      userIds = Seq("user-uuid"),
      tagCounts = Map.empty,
      labels = Some(labels),
      avgLatitude = latitude,
      avgLongitude = longitude
    )

  private def inTempDir[T](name: String)(body: String => T): T = {
    val dir = Files.createTempDirectory("raw-label-export-spec")
    try body(dir.resolve(name).toString)
    finally Files.walk(dir).sorted(java.util.Comparator.reverseOrder[Path]()).forEach(p => Files.delete(p))
  }

  /**
   * Every feature in one layer of the store, keyed by an id attribute, alongside the schema's attribute names in order.
   *
   * @param idField   The attribute to key features by.
   * @param layerName The layer to read, or None for the store's first.
   */
  private def readBack(
      store: DataStore,
      idField: String,
      layerName: Option[String] = None
  ): (Seq[String], Map[Int, SimpleFeature]) =
    try {
      val typeName = layerName.getOrElse(store.getTypeNames()(0))
      val names    = store.getSchema(typeName).getAttributeDescriptors.asScala.map(_.getLocalName).toSeq
      val reader   = store.getFeatureSource(typeName).getFeatures.features()
      val features =
        try
          Iterator
            .continually(if (reader.hasNext) Some(reader.next()) else None)
            .takeWhile(_.isDefined)
            .flatten
            .map(f => f.getAttribute(idField).asInstanceOf[Number].intValue() -> f)
            .toMap
        finally reader.close()
      (names, features)
    } finally store.dispose()

  /** Reads a feature's attribute as a plain value, so it can be compared against a number or a true/false. */
  private def attr(feature: SimpleFeature, name: String): Any = feature.getAttribute(name)

  /** Reads a shapefile the way GIS tools do, taking its text encoding from the `.cpg`. */
  private def openShapefile(shp: Path): DataStore = ShapefileDataStoreFactory().createDataStore(shp.toUri.toURL)

  private def openGeoPackage(gpkg: Path): DataStore = DataStoreFinder.getDataStore(
    Map[String, Object](
      GeoPkgDataStoreFactory.DBTYPE.key   -> "geopkg",
      GeoPkgDataStoreFactory.DATABASE.key -> gpkg.toString
    ).asJava
  )

  private def cpgOf(shp: Path): String = Files.readString(Path.of(shp.toString.stripSuffix(".shp") + ".cpg"))

  /**
   * The extent a GeoPackage declares for one layer, read straight from `gpkg_contents` the way GDAL and QGIS read it.
   * GeoTools' own reader turns a NULL extent into zeros, so it can't tell "unknown" apart from the (0, 0) bug.
   *
   * @return `(min_x, min_y, max_x, max_y)`, or None when all four are NULL (unknown). Fails on a partly NULL extent.
   */
  private def declaredExtent(gpkg: Path, tableName: String): Option[(Double, Double, Double, Double)] =
    Using.Manager { use =>
      val cx   = use(DriverManager.getConnection(s"jdbc:sqlite:$gpkg"))
      val stmt = use(cx.prepareStatement("SELECT min_x, min_y, max_x, max_y FROM gpkg_contents WHERE table_name = ?"))
      stmt.setString(1, tableName)
      val rs = use(stmt.executeQuery())
      rs.next() mustBe true
      Seq("min_x", "min_y", "max_x", "max_y").map(c => Option(rs.getObject(c)).map(_.asInstanceOf[Number].doubleValue))
    }.get match {
      case Seq(Some(minX), Some(minY), Some(maxX), Some(maxY)) => Some((minX, minY, maxX, maxY))
      case Seq(None, None, None, None)                         => None
      case partial                                             => fail(s"$tableName has a partly NULL extent: $partial")
    }

  /** The CRS a GeoPackage layer is registered under, which QGIS and ArcGIS read to place it on the map. */
  private def declaredSrsId(gpkg: Path, tableName: String): Int =
    Using.Manager { use =>
      val cx   = use(DriverManager.getConnection(s"jdbc:sqlite:$gpkg"))
      val stmt = use(cx.prepareStatement("SELECT srs_id FROM gpkg_geometry_columns WHERE table_name = ?"))
      stmt.setString(1, tableName)
      val rs = use(stmt.executeQuery())
      rs.next() mustBe true
      rs.getInt("srs_id")
    }.get

  private val wgs84 = GeometryFactory(PrecisionModel(), 4326)

  "the rawLabels shapefile" should {
    "carry streetSide and ctrOffsetM under DBF-legal names, with nulls for a label that has no side (#2886)" in {
      inTempDir("labels") { base =>
        val shp = Await
          .result(shapefileCreator.createRawLabelShapefile(Source(labels), base, 2), 60.seconds)
          .value
        val store             = ShapefileDataStoreFactory().createDataStore(shp.toUri.toURL)
        val (names, features) = readBack(store, "labelId")

        names must contain allOf ("streetSide", "ctrOffsetM")
        names.foreach(_.length must be <= 10) // The DBF format truncates anything longer, silently.
        // Nothing fell off the end: the last declared field still holds its own value rather than a shifted one.
        features(8).getAttribute("panoUrl").toString must include("map_action=pano")

        features(8).getAttribute("streetSide") mustBe "left"
        attr(features(8), "ctrOffsetM") mustBe 4.25
        features(9).getAttribute("streetSide") mustBe null
        features(9).getAttribute("ctrOffsetM") mustBe null
      }
    }

    "say who placed each label, and carry the AI's scores where it has them (#5056)" in {
      inTempDir("labels") { base =>
        val shp = Await
          .result(shapefileCreator.createRawLabelShapefile(Source(aiAndHumanLabels), base, 2), 60.seconds)
          .value
        val (names, features) = readBack(openShapefile(shp), "labelId")

        // The columns are written by hand in two places, so their order is checked around the AI ones.
        names.slice(names.indexOf("userId"), names.indexOf("userId") + 3) mustBe Seq("userId", "labelSrc", "panoId")
        names.slice(names.indexOf("validatns"), names.indexOf("validatns") + 5) mustBe
          Seq("validatns", "aiConf", "aiValRslt", "aiValConf", "taskId")

        features(8).getAttribute("labelSrc") mustBe "ai"
        attr(features(8), "aiConf") mustBe 0.93
        features(8).getAttribute("aiValRslt") mustBe "Agree"
        attr(features(8), "aiValConf") mustBe 0.88
        attr(features(8), "taskId") mustBe 6

        features(9).getAttribute("labelSrc") mustBe "human"
        features(9).getAttribute("aiConf") mustBe null
        features(9).getAttribute("aiValRslt") mustBe null
        features(9).getAttribute("aiValConf") mustBe null
      }
    }

    "save non-Latin text as UTF-8 and ship a .cpg saying so, rather than question marks (#5276)" in {
      val taipei = sampleLabel(8, None, None).copy(regionName = "中山區新庄里", description = Some("人行道破損 — ok"))
      inTempDir("labels") { base =>
        val shp =
          Await.result(shapefileCreator.createRawLabelShapefile(Source.single(taipei), base, 1), 60.seconds).value
        cpgOf(shp) mustBe "UTF-8"

        val (_, features) = readBack(openShapefile(shp), "labelId")
        features(8).getAttribute("regionName") mustBe "中山區新庄里"
        features(8).getAttribute("descriptn") mustBe "人行道破損 — ok"
      }
    }

    "cut text too long for its DBF field between characters (#5276)" in {
      val long = sampleLabel(8, None, None).copy(description = Some("破" * 200))
      inTempDir("labels") { base =>
        val shp =
          Await.result(shapefileCreator.createRawLabelShapefile(Source.single(long), base, 1), 60.seconds).value
        val description = readBack(openShapefile(shp), "labelId")._2(8).getAttribute("descriptn").toString
        description mustBe "破" * 84 // 84 three-byte characters is 252 bytes, the most whole ones that fit in 254.
      }
    }

    "fail and delete every part of its half-written file when the data stops partway" in {
      inTempDir("labels") { base =>
        val broken = Source(labels).concat(Source.failed(RuntimeException("stream broke")))
        Await.result(shapefileCreator.createRawLabelShapefile(broken, base, 1), 60.seconds) mustBe None
        Using.resource(Files.list(Path.of(base).getParent))(_.count()) mustBe 0
      }
    }

    "size each text column to its values, not GeoTools' 254 bytes (#4133)" in {
      inTempDir("labels") { base =>
        val shp    = Await.result(shapefileCreator.createRawLabelShapefile(Source(labels), base, 2), 60.seconds).value
        val store  = openShapefile(shp)
        val schema = store.getSchema(store.getTypeNames()(0))
        def width(name: String): Int = FeatureTypes.getFieldLength(schema.getDescriptor(name))
        width("userId") mustBe 36
        width("streetSide") mustBe 8
        width("descriptn") mustBe 254 // Free text keeps the DBF maximum.
        width("pov") mustBe 100       // Three full-precision doubles need up to 86 chars.
      }
    }

    "write pov as JSON a reader can parse" in {
      inTempDir("labels") { base =>
        val shp = Await.result(shapefileCreator.createRawLabelShapefile(Source(labels), base, 2), 60.seconds).value
        val pov = Json.parse(readBack(openShapefile(shp), "labelId")._2(8).getAttribute("pov").toString)
        (pov \ "zoom").as[Double] mustBe 2.0
      }
    }
  }

  "the labelClusters shapefile" should {
    "save both layers as UTF-8, each with its own .cpg (#5276)" in {
      val taipei = cluster(1, 40.88, -74.03, Seq(rawLabel(1, 40.879, -74.031))).copy(regionName = "中山區新庄里")
      inTempDir("clusters") { base =>
        val shps = Await
          .result(shapefileCreator.createLabelClusterShapefileWithLabels(Source.single(taipei), base, 1), 60.seconds)
          .value
        shps.map(_.getFileName.toString) mustBe Seq("clusters.shp", "clusters_labels.shp")
        shps.foreach(cpgOf(_) mustBe "UTF-8")
        readBack(openShapefile(shps.head), "clusterId")._2(1).getAttribute("regionName") mustBe "中山區新庄里"
      }
    }

    "count the AI's labels apart from people's, and say who placed each member label (#5056)" in {
      val mixed = cluster(
        1,
        40.88,
        -74.03,
        Seq(rawLabel(1, 40.879, -74.031, LabelSource.Ai), rawLabel(2, 40.881, -74.029), rawLabel(3, 40.88, -74.03))
      )
      inTempDir("clusters") { base =>
        val shps = Await
          .result(shapefileCreator.createLabelClusterShapefileWithLabels(Source.single(mixed), base, 1), 60.seconds)
          .value

        val (clusterNames, clusters) = readBack(openShapefile(shps.head), "clusterId")
        clusterNames.foreach(_.length must be <= 10)
        attr(clusters(1), "clusterSze") mustBe 3
        attr(clusters(1), "nAiLabels") mustBe 1
        attr(clusters(1), "nHumanLbls") mustBe 2
        // The column after the two counts still holds its own value.
        clusters(1).getAttribute("labelIds") mustBe "[1,2,3]"

        val (labelNames, memberLabels) = readBack(openShapefile(shps(1)), "labelId")
        labelNames.foreach(_.length must be <= 10)
        memberLabels(1).getAttribute("labelSrc") mustBe "ai"
        memberLabels(2).getAttribute("labelSrc") mustBe "human"
        memberLabels(1).getAttribute("panoId") mustBe "DsCvWstZYz9JL81V9NloOQ"

        // Sized to its two values, not GeoTools' 254 bytes on every row (#4133).
        val labelStore  = openShapefile(shps(1))
        val labelSchema = labelStore.getSchema(labelStore.getTypeNames()(0))
        FeatureTypes.getFieldLength(labelSchema.getDescriptor("labelSrc")) mustBe 8
      }
    }
  }

  "the rawLabels GeoPackage" should {
    "carry street_side and centerline_offset_m under their canonical snake_case names (#2886)" in {
      inTempDir("labels") { base =>
        val gpkg = Await
          .result(shapefileCreator.createRawLabelDataGeopackage(Source(labels), base, 2), 60.seconds)
          .value
        val (names, features) = readBack(openGeoPackage(gpkg), "label_id")

        names must contain allOf ("street_side", "centerline_offset_m")
        features(8).getAttribute("pano_url").toString must include("map_action=pano")

        features(8).getAttribute("street_side") mustBe "left"
        attr(features(8), "centerline_offset_m") mustBe 4.25
        features(9).getAttribute("street_side") mustBe null
        features(9).getAttribute("centerline_offset_m") mustBe null
      }
    }

    "name, order, and fill its columns from the same field list as the JSON and CSV (#5273)" in {
      inTempDir("labels") { base =>
        val gpkg =
          Await.result(shapefileCreator.createRawLabelDataGeopackage(Source(labels), base, 2), 60.seconds).value
        val (names, features) = readBack(openGeoPackage(gpkg), "label_id")

        names mustBe "the_geom" +: LabelDataForApi.fields.map(_.geoPackageName)
        features(8).getAttribute("image_capture_date") mustBe "2012-08"
        attr(features(8), "zoom") mustBe 2.0
        features(8).getAttribute("osm_way_id") mustBe "11584845"
        features(8).getAttribute("tags") mustBe "[]" // An array is stored as its JSON text.
      }
    }

    "give the AI label and AI assessment a column per field, empty on a label without one (#5056)" in {
      inTempDir("labels") { base =>
        val gpkg = Await
          .result(shapefileCreator.createRawLabelDataGeopackage(Source(aiAndHumanLabels), base, 2), 60.seconds)
          .value
        val (names, features) = readBack(openGeoPackage(gpkg), "label_id")

        names must contain allOf ("label_source", "ai_label_model_id", "ai_assessment_validation_confidence")
        features(8).getAttribute("label_source") mustBe "ai"
        features(8).getAttribute("ai_label_model_id") mustBe "rampnet-model@606a11956743"
        features(8).getAttribute("ai_label_model_training_date") mustBe "2025-08-21T00:00:00Z"
        attr(features(8), "ai_label_confidence") mustBe 0.93
        features(8).getAttribute("ai_assessment_validation_result") mustBe "Agree"
        attr(features(8), "ai_assessment_validation_accuracy") mustBe 0.95
        features(8).getAttribute("ai_assessment_validator_revision") mustBe "0a1b2c3"
        features(8).getAttribute("ai_assessment_tagger_model_id") mustBe null
        features(8).getAttribute("ai_assessment_tags_confidence") mustBe """[{"tag":"narrow","confidence":0.12}]"""

        features(9).getAttribute("label_source") mustBe "human"
        features(9).getAttribute("ai_label_model_id") mustBe null
        features(9).getAttribute("ai_label_confidence") mustBe null
        features(9).getAttribute("ai_assessment_validation_result") mustBe null
        features(9).getAttribute("ai_assessment_assessed_at") mustBe null
      }
    }

    "declare the bounding box of its labels as the layer extent, not (0, 0, 0, 0) (#5275)" in {
      val spread = Seq(
        sampleLabel(8, None, None).copy(latitude = 40.88, longitude = -74.03),
        sampleLabel(9, None, None).copy(latitude = 40.89, longitude = -74.02)
      )
      inTempDir("labels") { base =>
        // One label per batch, so the extent has to carry over from one batch to the next.
        val gpkg =
          Await.result(shapefileCreator.createRawLabelDataGeopackage(Source(spread), base, 1), 60.seconds).value
        declaredExtent(gpkg, "labels").value mustBe ((-74.03, 40.88, -74.02, 40.89))
      }
    }

    "leave the extent unknown (NULL) when there are no labels, rather than claiming (0, 0) (#5275)" in {
      inTempDir("labels") { base =>
        val gpkg = Await.result(shapefileCreator.createRawLabelDataGeopackage(Source.empty, base, 2), 60.seconds).value
        declaredExtent(gpkg, "labels") mustBe None
      }
    }

    "fail and delete its half-written file when the data stops partway, rather than serve missing rows" in {
      inTempDir("labels") { base =>
        val broken = Source(labels).concat(Source.failed(RuntimeException("stream broke")))
        Await.result(shapefileCreator.createRawLabelDataGeopackage(broken, base, 1), 60.seconds) mustBe None
        Files.exists(Path.of(s"$base.gpkg")) mustBe false
      }
    }
  }

  "the streets GeoPackage" should {
    "declare the extent of its lines, including a bend that reaches past both ends (#5275)" in {
      // The middle point sticks out furthest, so an extent taken from each line's two ends would come up short.
      val bent = GeometryFactory(PrecisionModel(), 4326).createLineString(
        Array(Coordinate(-74.03, 40.88), Coordinate(-74.01, 40.90), Coordinate(-74.02, 40.885))
      )
      val street = StreetDataForApi(
        streetEdgeId = 951, osmWayId = 11584845L, osmWays = Seq.empty, regionId = 1, regionName = "Teaneck",
        wayType = "residential", maxSpeed = None, status = "open", userIds = Seq.empty, labelCount = 0, auditCount = 0,
        outdated = false, geometry = bent
      )
      inTempDir("streets") { base =>
        val gpkg =
          Await.result(shapefileCreator.createStreetDataGeopackage(Source.single(street), base, 1), 60.seconds).value
        declaredExtent(gpkg, "streets").value mustBe ((-74.03, 40.88, -74.01, 40.90))
      }
    }
  }

  "the streets exports" should {
    "carry a sampled street's grade fields, and nulls for an unsampled one, in both GIS formats (#5431)" in {
      val line      = wgs84.createLineString(Array(Coordinate(-74.03, 40.88), Coordinate(-74.02, 40.89)))
      val unsampled = StreetDataForApi(
        streetEdgeId = 952, osmWayId = 11584846L, osmWays = Seq.empty, regionId = 1, regionName = "Teaneck",
        wayType = "residential", maxSpeed = None, status = "open", userIds = Seq.empty, labelCount = 0, auditCount = 0,
        outdated = false, geometry = line
      )
      val sampled = unsampled.copy(
        streetEdgeId = 951,
        gradient = Some(
          StreetGradientStats(
            streetEdgeId = 951, quality = StreetGradientQuality.Measured, confidence = StreetGradientConfidence.High,
            netGrade = Some(-0.04), meanGrade = Some(0.06), maxGrade = Some(0.09), metersOver5pctGrade = Some(40.0),
            metersOver8pctGrade = Some(10.0), climbM = Some(1.5), descentM = Some(5.5), elevStartM = Some(104.0),
            elevEndM = Some(100.0), demSource = "usgs-3dep-10m", demResolutionM = 10.0
          )
        )
      )
      val streets = Seq(sampled, unsampled)

      inTempDir("streets") { base =>
        val gpkg = Await
          .result(shapefileCreator.createStreetDataGeopackage(Source(streets), base, 2), 60.seconds)
          .value
        val (names, features) = readBack(openGeoPackage(gpkg), "street_edge_id")
        names mustBe "the_geom" +: StreetDataForApi.fields.map(_.geoPackageName)
        attr(features(951), "mean_grade") mustBe 0.06
        attr(features(951), "net_grade") mustBe -0.04
        attr(features(951), "meters_over_8pct") mustBe 10.0
        features(951).getAttribute("grade_quality") mustBe "measured"
        features(951).getAttribute("dem_source") mustBe "usgs-3dep-10m"
        features(952).getAttribute("mean_grade") mustBe null
        features(952).getAttribute("grade_quality") mustBe null
      }

      inTempDir("streets-shp") { base =>
        val shp = Await
          .result(shapefileCreator.createStreetDataShapefile(Source(streets), base, 2), 60.seconds)
          .value
        val (names, features) = readBack(openShapefile(shp), "streetId")
        names.foreach(_.length must be <= 10) // The DBF format truncates anything longer, silently.
        // Hand-written columns pushed positionally: reading each back is what catches a value under its neighbor.
        names.takeRight(11) mustBe Seq(
          "osmWays", "meanGrade", "maxGrade", "netGrade", "climbM", "descentM", "mOver5pct", "mOver8pct", "gradeConf",
          "gradeQual", "demSource"
        )
        attr(features(951), "meanGrade") mustBe 0.06
        attr(features(951), "maxGrade") mustBe 0.09
        attr(features(951), "netGrade") mustBe -0.04
        attr(features(951), "climbM") mustBe 1.5
        attr(features(951), "descentM") mustBe 5.5
        attr(features(951), "mOver5pct") mustBe 40.0
        attr(features(951), "mOver8pct") mustBe 10.0
        features(951).getAttribute("gradeConf") mustBe "high"
        features(951).getAttribute("gradeQual") mustBe "measured"
        features(951).getAttribute("demSource") mustBe "usgs-3dep-10m"
        features(952).getAttribute("meanGrade") mustBe null
        features(952).getAttribute("demSource") mustBe null
      }
    }
  }

  "the labelClusters GeoPackage" should {
    "declare each layer's own extent: clusters from their centers, raw labels from the labels (#5275)" in {
      // Each cluster's labels sit a little outside its center, so the two layers' extents differ.
      val clusters = Seq(
        cluster(1, 40.88, -74.03, Seq(rawLabel(1, 40.879, -74.031), rawLabel(2, 40.881, -74.029))),
        cluster(2, 40.89, -74.02, Seq(rawLabel(3, 40.889, -74.021), rawLabel(4, 40.891, -74.019)))
      )
      inTempDir("clusters") { base =>
        val gpkg =
          Await.result(shapefileCreator.createLabelClusterGeopackage(Source(clusters), base, 1), 60.seconds).value
        declaredExtent(gpkg, "label_clusters").value mustBe ((-74.03, 40.88, -74.02, 40.89))
        declaredExtent(gpkg, "raw_labels").value mustBe ((-74.031, 40.879, -74.019, 40.891))
      }
    }

    "give both layers the JSON's field names, each raw label naming its cluster in label_cluster_id (#5273)" in {
      val clusters = Seq(
        cluster(1, 40.88, -74.03, Seq(rawLabel(1, 40.879, -74.031))),
        cluster(2, 40.89, -74.02, Seq(rawLabel(3, 40.889, -74.021)))
      )
      inTempDir("clusters") { base =>
        val gpkg =
          Await.result(shapefileCreator.createLabelClusterGeopackage(Source(clusters), base, 1), 60.seconds).value

        val (clusterNames, _) = readBack(openGeoPackage(gpkg), "label_cluster_id", Some("label_clusters"))
        clusterNames mustBe "the_geom" +: LabelClusterForApi.fields.map(_.geoPackageName)

        val (labelNames, rawLabels) = readBack(openGeoPackage(gpkg), "label_id", Some("raw_labels"))
        labelNames mustBe "the_geom" +: RawLabelInClusterDataForApi.InCluster.fields.map(_.geoPackageName)
        attr(rawLabels(3), "label_cluster_id") mustBe 2
      }
    }
  }

  "the AccessScore streets GeoPackage" should {
    "name each per-type column as the CSV does, with its dots made underscores (#5273)" in {
      val line = GeometryFactory(PrecisionModel(), 4326)
        .createLineString(Array(Coordinate(-74.03, 40.88), Coordinate(-74.02, 40.89)))
      val street = StreetAccessScoreForApi(
        streetEdgeId = 951,
        osmWayId = 11584845L,
        streetName = Some("Cedar Lane"),
        regionId = 1,
        score = Some(0.8),
        segmentScore = Some(0.7),
        startIntersectionId = Some(5),
        endIntersectionId = None,
        startIntersectionScore = Some(0.9),
        endIntersectionScore = None,
        auditCount = 1,
        lengthMeters = 120.5,
        labelCount = 2,
        clusterCounts = Map("CurbRamp" -> 2),
        subScores = Map("CurbRamp" -> 1.5),
        severityCounts = Map("CurbRamp" -> Map("1" -> 2)),
        tagAdjustments = Map.empty,
        gradient = Some(
          StreetGradientStats(
            streetEdgeId = 951, quality = StreetGradientQuality.Measured, confidence = StreetGradientConfidence.High,
            netGrade = Some(-0.04), meanGrade = Some(0.06), maxGrade = Some(0.09), metersOver5pctGrade = Some(40.0),
            metersOver8pctGrade = Some(10.0), climbM = Some(1.5), descentM = Some(5.5), elevStartM = Some(104.0),
            elevEndM = Some(100.0), demSource = "usgs-3dep-10m", demResolutionM = 10.0
          )
        ),
        slopeTerm = -0.25,
        geometry = line
      )
      inTempDir("access-score-streets") { base =>
        val gpkg = Await
          .result(shapefileCreator.createStreetAccessScoreGeopackage(Source.single(street), base, 1), 60.seconds)
          .value
        val (names, features) = readBack(openGeoPackage(gpkg), "street_edge_id")

        names mustBe "the_geom" +: StreetAccessScoreForApi.fields.map(_.geoPackageName)
        names must contain allOf (
          "cluster_counts_CurbRamp",
          "severity_counts_CurbRamp_null",
          "tag_adjustments_CurbRamp"
        )
        attr(features(951), "cluster_counts_CurbRamp") mustBe 2
        attr(features(951), "sub_scores_CurbRamp") mustBe 1.5
        attr(features(951), "severity_counts_CurbRamp_1") mustBe 2
        attr(features(951), "severity_counts_CurbRamp_null") mustBe 0 // Sparse entries are filled with zero.
        features(951).getAttribute("end_intersection_id") mustBe null
        features(951).getAttribute("street_name") mustBe "Cedar Lane"
        // The slope fields (#5223) come off the same field list, as REAL and TEXT columns.
        attr(features(951), "mean_grade") mustBe 0.06
        attr(features(951), "net_grade") mustBe -0.04
        attr(features(951), "total_descent_meters") mustBe 5.5
        attr(features(951), "meters_over_8pct") mustBe 10.0
        features(951).getAttribute("grade_quality") mustBe "measured"
        features(951).getAttribute("dem_source") mustBe "usgs-3dep-10m"
        attr(features(951), "grade_term") mustBe -0.25
        declaredSrsId(gpkg, "access_score_streets") mustBe 4326
      }
      // The shapefile has its own hand-written columns, so the name is checked there too.
      inTempDir("access-score-streets-shp") { base =>
        val shp = Await
          .result(shapefileCreator.createStreetAccessScoreShapefile(Source.single(street), base, 1), 60.seconds)
          .value
        val (names, features) = readBack(openShapefile(shp), "streetId")
        names must contain("streetName")
        features(951).getAttribute("streetName") mustBe "Cedar Lane"
        // The DBF columns are written by hand, in an order `buildFeature` has to repeat: a slip there would land a
        // value under its neighbor's name, which only a read-back of each one catches.
        names.take(25) mustBe Seq(
          "the_geom", "streetId", "osmWayId", "streetName", "regionId", "score", "segScore", "sIntId", "eIntId",
          "sIntScore", "eIntScore", "auditCount", "lengthM", "labelCount", "meanGrade", "maxGrade", "netGrade",
          "climbM", "descentM", "mOver5pct", "mOver8pct", "gradeConf", "gradeQual", "demSource", "gradeTerm"
        )
        attr(features(951), "meanGrade") mustBe 0.06
        attr(features(951), "maxGrade") mustBe 0.09
        attr(features(951), "netGrade") mustBe -0.04
        attr(features(951), "climbM") mustBe 1.5
        attr(features(951), "descentM") mustBe 5.5
        attr(features(951), "mOver5pct") mustBe 40.0
        attr(features(951), "mOver8pct") mustBe 10.0
        features(951).getAttribute("gradeConf") mustBe "high"
        features(951).getAttribute("gradeQual") mustBe "measured"
        features(951).getAttribute("demSource") mustBe "usgs-3dep-10m"
        attr(features(951), "gradeTerm") mustBe -0.25
      }
    }
  }

  "the AccessScore intersections GeoPackage" should {
    "carry the JSON's fields as columns, per-type ones underscored, arrays as JSON text (#5273)" in {
      val intersection = IntersectionAccessScoreForApi(
        intersectionId = 7,
        regionId = Some(1),
        degree = 4,
        gradeSeparated = false,
        streetEdgeIds = Seq(951, 952),
        auditCount = 2,
        score = Some(0.6),
        labelCount = 1,
        clusterCounts = Map("CurbRamp" -> 1),
        subScores = Map("CurbRamp" -> 0.4),
        severityCounts = Map("CurbRamp" -> Map("null" -> 1)),
        tagAdjustments = Map.empty,
        geometry = wgs84.createPoint(Coordinate(-74.03, 40.88))
      )
      inTempDir("access-score-intersections") { base =>
        val gpkg = Await
          .result(
            shapefileCreator.createIntersectionAccessScoreGeopackage(Source.single(intersection), base, 1),
            60.seconds
          )
          .value
        val (names, features) = readBack(openGeoPackage(gpkg), "intersection_id")

        names mustBe "the_geom" +: IntersectionAccessScoreForApi.fields.map(_.geoPackageName)
        attr(features(7), "cluster_counts_CurbRamp") mustBe 1
        attr(features(7), "severity_counts_CurbRamp_null") mustBe 1
        attr(features(7), "severity_counts_CurbRamp_1") mustBe 0
        features(7).getAttribute("street_edge_ids") mustBe "[951,952]"
        attr(features(7), "grade_separated") mustBe false
        declaredSrsId(gpkg, "access_score_intersections") mustBe 4326
      }
    }
  }

  "the AccessScore regions GeoPackage" should {
    "carry the JSON's fields as columns, per-type averages underscored (#5273)" in {
      val corners = Seq((-74.03, 40.88), (-74.02, 40.88), (-74.02, 40.89), (-74.03, 40.89), (-74.03, 40.88))
      val square  = wgs84.createMultiPolygon(
        Array(wgs84.createPolygon(corners.map { case (x, y) => Coordinate(x, y) }.toArray))
      )
      val region = RegionAccessScoreForApi(
        regionId = 1,
        name = "Teaneck",
        score = None,
        coverage = 0.5,
        auditedStreetCount = 1,
        totalStreetCount = 2,
        intersectionScore = Some(0.7),
        intersectionCount = 3,
        scoredIntersectionCount = 1,
        avgClusterCounts = Map("CurbRamp" -> 1.5),
        geometry = square
      )
      inTempDir("access-score-regions") { base =>
        val gpkg = Await
          .result(shapefileCreator.createRegionAccessScoreGeopackage(Source.single(region), base, 1), 60.seconds)
          .value
        val (names, features) = readBack(openGeoPackage(gpkg), "region_id")

        names mustBe "the_geom" +: RegionAccessScoreForApi.fields.map(_.geoPackageName)
        attr(features(1), "avg_cluster_counts_CurbRamp") mustBe 1.5
        attr(features(1), "avg_cluster_counts_NoCurbRamp") mustBe 0.0
        features(1).getAttribute("score") mustBe null
        declaredSrsId(gpkg, "access_score_regions") mustBe 4326
      }
    }
  }
}
