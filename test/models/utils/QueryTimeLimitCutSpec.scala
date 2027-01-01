package models.utils

import models.utils.MyPostgresProfile.api.*
import org.postgresql.util.PSQLException
import org.scalatestplus.play.guice.GuiceOneAppPerSuite
import play.api.Application
import play.api.inject.guice.GuiceApplicationBuilder
import util.{RolledBackDb, SidewalkSpec}

import scala.concurrent.Await

/**
 * DB-backed check, with the query time limit turned down to 2 s, that a query outlasting it is cancelled and that
 * [[SqlFragments.withoutTimeLimit]] lets one finish, as a plain query and as a stream (#5238).
 *
 * Read-only. Requires a Postgres database (DATABASE_URL / DATABASE_USER / DATABASE_PASSWORD, as in dev/CI).
 */
class QueryTimeLimitCutSpec extends SidewalkSpec with GuiceOneAppPerSuite with RolledBackDb {

  override def fakeApplication(): Application =
    GuiceApplicationBuilder()
      .configure("slick.dbs.default.db.connectionInitSql" -> "SET statement_timeout = '2s'")
      .disable[modules.ActorModule]
      .build()

  "A query that outlasts the time limit" should {
    "be cancelled" in {
      val cut = the[PSQLException] thrownBy run(sql"SELECT 1 FROM pg_sleep(6)".as[Int].head)
      cut.getMessage must include("statement timeout")
    }

    "finish inside withoutTimeLimit" in {
      run(SqlFragments.withoutTimeLimit(sql"SELECT 1 FROM pg_sleep(3)".as[Int].head)) mustBe 1
    }

    "finish as a stream inside withoutTimeLimit, though its first batch alone takes longer than the limit" in {
      // Each row takes 1.3 s, so the first batch of two takes 2.6 s.
      val slowRows = sql"SELECT n FROM generate_series(1, 3) AS n WHERE pg_sleep(1.3) IS NOT NULL"
        .as[Int]
        .withStatementParameters(fetchSize = 2)
      var seen = Vector.empty[Int]
      Await.result(dbConfig.db.stream(SqlFragments.withoutTimeLimit(slowRows)).foreach(seen :+= _), dbTimeout)
      seen mustBe Vector(1, 2, 3)
    }
  }
}
