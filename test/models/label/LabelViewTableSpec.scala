package models.label

import models.utils.IpAddress
import models.utils.MyPostgresProfile.api.*
import org.scalatestplus.play.guice.GuiceOneAppPerSuite
import play.api.Application
import play.api.inject.guice.GuiceApplicationBuilder
import service.LabelViewService
import util.{RolledBackDb, SidewalkSpec}

import java.time.LocalDate

/**
 * Tests for how label views are counted (#6260). Every write is rolled back.
 *
 * Requires a Postgres+PostGIS database (DATABASE_URL / DATABASE_USER / DATABASE_PASSWORD, as in dev/CI).
 */
class LabelViewTableSpec extends SidewalkSpec with RolledBackDb with GuiceOneAppPerSuite {

  override def fakeApplication(): Application =
    GuiceApplicationBuilder().disable[modules.ActorModule].build()

  private lazy val table: LabelViewTable = app.injector.instanceOf[LabelViewTable]

  /** Two labels whose counts the test starts from nothing. */
  private lazy val (labelId: Int, otherId: Int) =
    run(TableQuery[LabelTableDef].map(_.labelId).sortBy(identity).take(2).result) match {
      case Seq(first, second) => (first, second)
      case _                  => cancel("Fewer than two labels in the connected test DB.")
    }

  private def clear: DBIO[Unit] = DBIO.seq(
    table.labelViews.filter(_.labelId.inSet(Set(labelId, otherId))).delete,
    table.labelViewCounts.filter(_.labelId.inSet(Set(labelId, otherId))).delete
  )

  private val visitor = IpAddress("203.0.113.1")

  "LabelViewTable" should {
    "count an IP address once a day per label" in {
      val (counts, other) = runRolledBack(for {
        _      <- clear
        _      <- table.labelViews += LabelView(labelId, visitor, LocalDate.of(2026, 10, 1)) // An earlier day's view.
        _      <- table.recordView(labelId, visitor)
        _      <- table.recordView(labelId, visitor)
        _      <- table.recordView(labelId, IpAddress("2001:db8::1"))
        _      <- table.recordView(otherId, visitor)
        counts <- table.getCounts(labelId)
        other  <- table.getCounts(otherId)
      } yield (counts, other))
      counts mustBe Some(LabelViewCount(labelId, viewCount = 2, pageLoadCount = 0))
      other mustBe Some(LabelViewCount(otherId, viewCount = 1, pageLoadCount = 0))
    }

    "count every page load, apart from the views" in {
      val counts = runRolledBack(for {
        _      <- clear
        _      <- table.recordPageLoad(labelId)
        _      <- table.recordView(labelId, visitor)
        _      <- table.recordPageLoad(labelId)
        counts <- table.getCounts(labelId)
      } yield counts)
      counts mustBe Some(LabelViewCount(labelId, viewCount = 1, pageLoadCount = 2))
    }

    "ignore a view of a label that doesn't exist" in {
      val (added, counts) = runRolledBack(for {
        added  <- table.recordView(999999999, visitor)
        counts <- table.getCounts(999999999)
      } yield (added, counts))
      added mustBe 0
      counts mustBe None
    }
  }

  "LabelViewService.cardOpenLabelId" should {
    "read the label off a card open, and nothing off any other activity" in {
      LabelViewService.cardOpenLabelId("LabelDetail_Show_labelId=42_source=LabelMap") mustBe Some(42)
      for (
        other <- Seq(
          "Visit_SharedLabel=42", "LabelDetail_Show_labelId=42", "LabelDetail_Show_labelId=99999999999_source=X",
          "x_LabelDetail_Show_labelId=42_source=LabelMap", ""
        )
      ) LabelViewService.cardOpenLabelId(other) mustBe None
    }
  }
}
