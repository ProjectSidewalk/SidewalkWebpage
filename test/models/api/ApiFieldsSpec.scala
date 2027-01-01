package models.api

import models.label.LabelSource
import org.scalatest.funsuite.AnyFunSuite
import org.scalatest.matchers.should.Matchers
import play.api.libs.json.{JsNull, JsNumber, JsObject}

import java.time.{LocalDate, OffsetDateTime}

/**
 * Contract tests for the field lists every record-shaped endpoint's JSON and CSV are built from.
 *
 * The per-endpoint specs check what each one emits; these check the two properties that hold for all of them, and
 * that the shared machinery refuses a field list it would serialize wrongly.
 */
class ApiFieldsSpec extends AnyFunSuite with Matchers {
  import ApiFields.field

  private case class Sample(a: Int, b: Int)

  private val sampleDailyStat = DailyStatRecord(LocalDate.parse("2025-01-15"), "CurbRamp", 1, 2, 3, 4, 5, 6, 7, 8)

  private val sampleRawLabel = RawLabelInClusterDataForApi(
    labelId = 8, userId = "u1", labelSource = LabelSource.Human, panoId = "abc123", panoSource = None,
    severity = Some(2), timeCreated = OffsetDateTime.parse("2023-08-16T23:47:25Z"), latitude = 47.6, longitude = -122.3,
    correct = Some(true), imageCaptureDate = None
  )

  /** These two map one constructor parameter to one field, so arity catches a parameter the list forgot. */
  test("each field list covers every parameter of the case class it serializes") {
    withClue("DailyStatRecord: ")(DailyStatRecord.fields.size shouldBe sampleDailyStat.productArity)
    withClue("RawLabelInClusterDataForApi: ")(RawLabelFields.fields.size shouldBe sampleRawLabel.productArity)
  }

  test("a geometry-backed model's CSV carries its own columns on top of the shared fields") {
    StreetDataForApi.csvFields.size shouldBe StreetDataForApi.fields.size + 2
    // The point columns keep their pre-#5431 positions; the grade fields come after them.
    StreetDataForApi.csvHeader should include("osm_ways,start_point,end_point,mean_grade")
    StreetDataForApi.csvHeader should endWith("dem_source")
    StreetDataForApi.fields.map(_.name) should not contain "start_point"
  }

  test("dotted names become nested JSON, and the CSV keeps them as flat dotted columns") {
    object Nested extends ApiFields[Sample] {
      override val fields: Seq[ApiField[Sample]] =
        Seq(field("a")(_.a), field("group.x")(_.a), field("group.y")(_.b))
    }

    Nested.csvHeader shouldBe "a,group.x,group.y"
    Nested.toJson(Sample(1, 2)) shouldBe JsObject(
      Seq("a" -> JsNumber(1), "group" -> JsObject(Seq("x" -> JsNumber(1), "y" -> JsNumber(2))))
    )
  }

  private case class Optional(a: Int, x: Option[Int], y: Option[Int])

  test("a nested object named in nullWhenEmpty is null only when all its values are, and the CSV is unchanged") {
    object Collapsing extends ApiFields[Optional] {
      override val fields: Seq[ApiField[Optional]] =
        Seq(field("a")(_.a), field("part.x")(_.x), field("part.y")(_.y), field("kept.x")(_.x))
      override val nullWhenEmpty: Set[String] = Set("part")
    }

    val empty = Collapsing.toJson(Optional(1, None, None))
    (empty \ "part").get shouldBe JsNull
    (empty \ "kept").get shouldBe JsObject(Seq("x" -> JsNull)) // Not named, so it stays an object of nulls.

    (Collapsing.toJson(Optional(1, Some(2), None)) \ "part").get shouldBe
      JsObject(Seq("x" -> JsNumber(2), "y" -> JsNull))
    Collapsing.csvHeader shouldBe "a,part.x,part.y,kept.x"
    Collapsing.toCsvRow(Optional(1, None, None)) shouldBe "1,,,"
  }

  test("nullWhenEmpty naming something that is not a nested object is rejected") {
    object Misnamed extends ApiFields[Sample] {
      override val fields: Seq[ApiField[Sample]] = Seq(field("a")(_.a), field("group.x")(_.b))
      override val nullWhenEmpty: Set[String]    = Set("a")
    }

    an[IllegalArgumentException] should be thrownBy Misnamed.toJson(Sample(1, 2))
  }

  test("a name used as both a value and an object is rejected rather than silently dropping the object") {
    object Collides extends ApiFields[Sample] {
      override val fields: Seq[ApiField[Sample]] = Seq(field("score")(_.a), field("score.CurbRamp")(_.b))
    }

    the[IllegalArgumentException] thrownBy Collides.toJson(Sample(1, 2)) should have message
      "requirement failed: field is both a value and an object: List(score)"
  }

  test("a field's GeoPackage column is typed from its Scala type and holds the field's JSON value") {
    case class Mixed(n: Int, x: Option[Double], flag: Boolean, osmWayId: Long, ids: Seq[Int], name: String)
    val fields = Seq[ApiField[Mixed]](
      field("n")(_.n),
      field("x")(_.x),
      field("flag")(_.flag),
      field("osm_way_id")(_.osmWayId),
      field("ids")(_.ids),
      field("name")(_.name)
    )

    fields.map(_.column) shouldBe
      Seq(
        GeoColumn.IntegerColumn, GeoColumn.RealColumn, GeoColumn.BooleanColumn, GeoColumn.TextColumn,
        GeoColumn.TextColumn, GeoColumn.TextColumn
      )
    fields.map(_.geoPackageValue(Mixed(3, None, flag = true, 11584845L, Seq(1, 2), "Teaneck"))) shouldBe
      Seq(Integer.valueOf(3), null, java.lang.Boolean.TRUE, "11584845", "[1,2]", "Teaneck")
  }

  test("a dotted name becomes an underscored GeoPackage column, since ArcGIS rejects dots") {
    field[Sample, Int]("severity_counts.CurbRamp.null")(_.a).geoPackageName shouldBe "severity_counts_CurbRamp_null"
  }

  test("a duplicated field name is rejected") {
    object Duplicated extends ApiFields[Sample] {
      override val fields: Seq[ApiField[Sample]] = Seq(field("a")(_.a), field("a")(_.b))
    }

    an[IllegalArgumentException] should be thrownBy Duplicated.toJson(Sample(1, 2))
  }
}
