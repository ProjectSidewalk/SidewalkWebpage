package models.user

import models.utils.MyPostgresProfile.api.*
import org.scalatestplus.play.guice.GuiceOneAppPerSuite
import play.api.Application
import play.api.inject.guice.GuiceApplicationBuilder
import util.{RolledBackDb, SidewalkSpec}

import java.time.temporal.ChronoUnit
import java.time.{Instant, OffsetDateTime}
import java.util.UUID
import scala.util.{Failure, Try}

/**
 * The registration and sign-in writes on `sidewalk_user` (#6196): an account registers once, a sign-in date never moves
 * back, and the schema refuses a registration city without its date. Every case runs in a rolled-back transaction.
 *
 * Requires a Postgres+PostGIS database (DATABASE_URL / DATABASE_USER / DATABASE_PASSWORD, as in dev/CI).
 */
class SidewalkUserTableSpec extends SidewalkSpec with GuiceOneAppPerSuite with RolledBackDb {

  override def fakeApplication(): Application = GuiceApplicationBuilder().disable[modules.ActorModule].build()

  private lazy val table = app.injector.instanceOf[SidewalkUserTable]

  private val firstDay: OffsetDateTime = OffsetDateTime.parse("2024-03-01T10:00:00Z")

  /** A throwaway account with none of the three dates, inside the caller's transaction. */
  private def newAccount: DBIO[String] = {
    val userId = UUID.randomUUID().toString
    table.insert(SidewalkUser(userId, s"spec-$userId", s"spec-$userId@example.com", firstDay))
  }

  private def reload(userId: String): DBIO[SidewalkUser] = table.sidewalkUser.filter(_.userId === userId).result.head

  private def instant(at: Option[OffsetDateTime]): Option[Instant] = at.map(_.toInstant)

  "markRegistered" should {
    "stamp an account once and never overwrite that" in {
      val later                           = firstDay.plus(2, ChronoUnit.DAYS)
      val (firstWrite, secondWrite, user) = runRolledBack(for {
        userId      <- newAccount
        firstWrite  <- table.markRegistered(userId, firstDay.plus(1, ChronoUnit.DAYS), "seattle-wa")
        secondWrite <- table.markRegistered(userId, later, "tucson-az")
        user        <- reload(userId)
      } yield (firstWrite, secondWrite, user))

      (firstWrite, secondWrite) mustBe ((1, 0))
      instant(user.registeredAt) mustBe Some(firstDay.plus(1, ChronoUnit.DAYS).toInstant)
      user.registeredCityId mustBe Some("seattle-wa")
      instant(user.lastSignInAt) mustBe instant(user.registeredAt)
    }
  }

  "recordSignIn" should {
    "move the date forward only" in {
      val (writes, user) = runRolledBack(for {
        userId <- newAccount
        first  <- table.recordSignIn(userId, firstDay.plus(5, ChronoUnit.DAYS))
        older  <- table.recordSignIn(userId, firstDay.plus(3, ChronoUnit.DAYS))
        same   <- table.recordSignIn(userId, firstDay.plus(5, ChronoUnit.DAYS))
        newer  <- table.recordSignIn(userId, firstDay.plus(7, ChronoUnit.DAYS))
        user   <- reload(userId)
      } yield (Seq(first, older, same, newer), user))

      writes mustBe Seq(1, 0, 0, 1)
      instant(user.lastSignInAt) mustBe Some(firstDay.plus(7, ChronoUnit.DAYS).toInstant)
      user.registeredAt mustBe None
    }
  }

  "The sidewalk_user table" should {
    "refuse a registration city without a registration date" in {
      val attempt: Try[Int] = runRolledBack(for {
        userId  <- newAccount
        attempt <- sqlu"""UPDATE sidewalk_login.sidewalk_user SET registered_city_id = 'seattle-wa'
                          WHERE user_id = $userId""".asTry
      } yield attempt)

      attempt match {
        case Failure(e) => e.getMessage must include("sidewalk_user_registered_city_needs_date_check")
        case other      => fail(s"Expected the CHECK to refuse the row, got $other")
      }
    }
  }
}
