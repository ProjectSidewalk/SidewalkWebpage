package models.utils

import models.utils.MyPostgresProfile.api.*
import org.scalatestplus.play.guice.GuiceOneAppPerSuite
import play.api.Application
import play.api.inject.guice.GuiceApplicationBuilder
import util.{RolledBackDb, SidewalkSpec}

import scala.concurrent.Await

/**
 * DB-backed check that the app's connections carry the default query time limit (#5238), and that
 * [[SqlFragments.withoutTimeLimit]] lifts it for one action only.
 *
 * Read-only. Requires a Postgres database (DATABASE_URL / DATABASE_USER / DATABASE_PASSWORD, as in dev/CI).
 */
class QueryTimeLimitSpec extends SidewalkSpec with GuiceOneAppPerSuite with RolledBackDb {

  override def fakeApplication(): Application =
    GuiceApplicationBuilder().disable[modules.ActorModule].build()

  private val showLimit: DBIO[String] = sql"SHOW statement_timeout".as[String].head

  "The app's database connections" should {
    "start with the default query time limit" in {
      run(showLimit) mustBe "5min"
    }

    "have no limit inside withoutTimeLimit, and the default again after it" in {
      run(SqlFragments.withoutTimeLimit(showLimit).zip(showLimit)) mustBe ("0", "5min")
    }

    "stream a query through withoutTimeLimit" in {
      val rows = sql"SELECT generate_series(1, 25)".as[Int].withStatementParameters(fetchSize = 10)
      var seen = Vector.empty[Int]
      Await.result(dbConfig.db.stream(SqlFragments.withoutTimeLimit(rows)).foreach(seen :+= _), dbTimeout)
      seen mustBe (1 to 25).toVector
    }
  }
}
