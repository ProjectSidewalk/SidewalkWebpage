package service

import models.utils.{HealthTable, MyPostgresProfile}
import org.scalatestplus.play.guice.GuiceOneAppPerSuite
import play.api.Application
import play.api.cache.AsyncCacheApi
import play.api.db.slick.DatabaseConfigProvider
import play.api.inject.guice.GuiceApplicationBuilder
import slick.dbio.DBIO
import util.SidewalkSpec

import java.util.concurrent.CountDownLatch
import java.util.concurrent.atomic.AtomicInteger
import scala.concurrent.ExecutionContext.Implicits.global
import scala.concurrent.duration.*
import scala.concurrent.{Await, Future}

/**
 * DB-backed safety tests for the Owner-only Health dashboard's data source (#4561).
 *
 * The dashboard polls these Postgres catalog queries every ~20s from every open Owner tab, so its single most
 * important property is that it never becomes the load problem it exists to surface. Two things are checked:
 *
 *  1. Every catalog query actually executes against a real Postgres+PostGIS instance (a `GetResult` column-order slip
 *     or a bad cast throws here — `HealthService` swallows per-section failures for graceful degradation, so the
 *     query-shape check has to run at the DAO layer, below that recovery).
 *  2. A burst of concurrent `getDbHealth` calls stays within the connection pool. A regression to a per-schema
 *     evolution fan-out (one query per city schema) would demand ~one-connection-per-schema per call and, on a
 *     many-city database, exhaust the connection pool with a `RejectedExecutionException` (#4559). The single-query
 *     fan-out plus caching keeps every call within budget.
 *
 * Read-only. Requires a Postgres+PostGIS database (DATABASE_URL / DATABASE_USER / DATABASE_PASSWORD, as in dev/CI).
 * Scheduling actors are disabled so background actors can't contend for the pool during the run.
 */
class HealthServiceSpec extends SidewalkSpec with GuiceOneAppPerSuite {

  override def fakeApplication(): Application =
    GuiceApplicationBuilder().disable[modules.ActorModule].build()

  private val healthService = app.injector.instanceOf[HealthService]
  private val healthTable   = app.injector.instanceOf[HealthTable]
  // Keep the DatabaseConfig as a stable val and call .db.run inline; binding .db to its own val would infer a
  // path-dependent existential type that needs -language:existentials.
  private val dbConfig = app.injector.instanceOf[DatabaseConfigProvider].get[MyPostgresProfile]

  private def await[T](f: Future[T], d: Duration = 60.seconds): T = Await.result(f, d)
  private def run[T](action: DBIO[T]): T                          = Await.result(dbConfig.db.run(action), 60.seconds)

  "HealthTable catalog queries" should {
    // Each of these asserts the SQL executes and maps into its DTO against a real PostGIS DB; the result may legitimately
    // be empty (a healthy DB has no blocking locks), so the value is that `run` completes without throwing.
    "run getBlockingSessions without error" in {
      noException must be thrownBy run(healthTable.getBlockingSessions)
    }
    "run getIdleInTransactionSessions without error" in {
      noException must be thrownBy run(healthTable.getIdleInTransactionSessions)
    }
    "run getActiveQueries without error" in {
      noException must be thrownBy run(healthTable.getActiveQueries(30))
    }
    "run getTableBloat without error" in {
      noException must be thrownBy run(healthTable.getTableBloat)
    }
    "run getPanoBackupStats without error" in {
      noException must be thrownBy run(healthTable.getPanoBackupStats)
    }
    "report the connecting database and role via getDbEnvInfo" in {
      val env = run(healthTable.getDbEnvInfo)
      env.database must not be empty
      env.role must not be empty
    }
    "count this session against a limit above zero via getConnectionSlots" in {
      val slots = run(healthTable.getConnectionSlots)
      slots.inUse must be > 0
      slots.usable must be > 0
    }
    "report at least one client backend via getConnectionCounts (its own)" in {
      // The query that produces this census is itself a client backend, so the total is never zero.
      run(healthTable.getConnectionCounts).map(_.count).sum must be > 0
    }
    "read every schema's play_evolutions in one union query" in {
      val schemas = run(healthTable.getEvolutionSchemas).filter(_.matches("^[A-Za-z0-9_]+$"))
      assume(schemas.nonEmpty, "connected DB has no play_evolutions schemas to test against")
      // The single UNION-ALL query must execute across all discovered schemas at once (the fan-out safety property).
      run(healthTable.getStuckEvolutionsForSchemas(schemas)).size must be >= 0
    }
  }

  "HealthService.getDbHealth" should {
    "assemble a payload with sane, self-consistent thresholds" in {
      val data = await(healthService.getDbHealth)
      data.generatedAt must not be empty
      data.currentDatabase must not be empty
      data.currentRole must not be empty

      val t = data.thresholds
      data.connectionSlots.map(_.usable).getOrElse(0) must be > 0
      t.connPoolMax must be > 0
      t.connBadFraction must be >= t.connWarnFraction
      t.connPoolMaxByRole("sidewalk_knox") must be < t.connPoolMaxByRole("sidewalk_seattle")
      t.connPoolMaxByRole("sidewalk_seattle") mustBe t.connPoolMax
      t.idleTxnBadSeconds must be >= t.idleTxnWarnSeconds
      t.lockWaitBadSeconds must be >= t.lockWaitWarnSeconds
      t.bloatBadRatio must be >= t.bloatWarnRatio
      val day = 24L * 60 * 60 * 1000
      (t.backupNewestWarnMs, t.backupNewestBadMs) mustBe (2 * day, 4 * day)
      (t.backupKindWarnMs, t.backupKindBadMs) mustBe (3 * day, 6 * day)
      t.backupSmallRatio mustBe 0.25
      t.backupMinBytes mustBe 1_000_000_000L

      // No backups.dir in the test config, so the panel must read neutral rather than red (#4571).
      data.backups.state mustBe "not_configured"
      data.backups.status mustBe "neutral"
    }

    "survive a burst of concurrent polls without exhausting the connection pool" in {
      // Simulate many Owner tabs polling at once, from a cold cache (the worst case). If getDbHealth fanned out one
      // query per city schema, 30 concurrent calls would each demand ~one-connection-per-schema and, on a many-city
      // DB, blow the connection pool; the single-query fan-out + caching keeps every call within budget. (On a
      // single-schema test DB this proves general concurrency-safety; the fan-out regression bites hardest on a
      // realistic multi-city DB, where this same test would fail pre-fix.)
      val results = await(Future.sequence((1 to 30).map(_ => healthService.getDbHealth)), 90.seconds)
      results must have size 30
      results.foreach(_.thresholds.connPoolMax must be > 0)
    }
  }

  "HealthServiceImpl.backupFreshness" should {
    val impl  = healthService.asInstanceOf[HealthServiceImpl]
    val cache = app.injector.instanceOf[AsyncCacheApi]
    def fresh(scan: => BackupFreshnessReport): Future[BackupFreshnessReport] =
      cache.remove("health.backups").flatMap(_ => impl.backupFreshness(scan, 200.millis))

    "read a scan that throws as unavailable, without failing the page" in {
      await(fresh(throw new RuntimeException("disk"))).state mustBe "unavailable"
    }

    "give up on storage that never answers, and start no other scan until that one returns" in {
      val started = new CountDownLatch(1)
      val release = new CountDownLatch(1)
      val scans   = new AtomicInteger
      def stalled = {
        scans.incrementAndGet()
        started.countDown()
        release.await(30, SECONDS)
        BackupFreshness.notConfigured(0)
      }
      try {
        val report = await(fresh(stalled), 5.seconds)
        report.state mustBe "unavailable"
        report.error.get must include("did not answer")
        started.await(10, SECONDS) mustBe true
        // Each `fresh` is another cache expiry.
        await(fresh(stalled), 5.seconds).state mustBe "unavailable"
        await(fresh(stalled), 5.seconds).state mustBe "unavailable"
        scans.get mustBe 1
      } finally release.countDown()

      // Scans resume once the stalled one has returned.
      def recovered = await(fresh(BackupFreshness.notConfigured(0))).state == "not_configured"
      Iterator.continually { Thread.sleep(50); recovered }.take(100).contains(true) mustBe true
      await(cache.remove("health.backups")): Unit
    }
  }
}
