package service

import models.utils.{ConfigTable, FunnelStatTable, VersionTable}
import org.apache.pekko.actor.ActorSystem
import org.scalatestplus.play.guice.GuiceOneAppPerSuite
import play.api.cache.AsyncCacheApi
import play.api.db.slick.DatabaseConfigProvider
import play.api.i18n.MessagesApi
import play.api.inject.guice.GuiceApplicationBuilder
import play.api.libs.ws.WSClient
import play.api.{Application, Configuration}
import slick.dbio.DBIO
import util.SidewalkSpec

import java.sql.SQLTransientConnectionException
import java.time.OffsetDateTime
import scala.concurrent.ExecutionContext.Implicits.global
import scala.concurrent.duration.*
import scala.concurrent.{Await, Future}

/**
 * How `getCrossCityNewContributors` joins its two rounds (#6194): the prior-work round runs for every candidate the
 * window round found, its answer decides who is new, and on prod a city failing in it fails the read rather than
 * letting a veteran through as new.
 *
 * Both per-city queries are replaced with canned answers and only this deployment's schema is read, so the cases
 * depend on nothing in the database.
 */
class CrossCityNewContributorsReadSpec extends SidewalkSpec with GuiceOneAppPerSuite {

  override def fakeApplication(): Application =
    GuiceApplicationBuilder().disable[modules.ActorModule].build()

  private def await[T](f: => Future[T]): T = Await.result(f, 60.seconds)

  private lazy val realConfig = app.injector.instanceOf[ConfigService]
  private lazy val ownSchema  = realConfig.getCitySchema(realConfig.getCityId)

  private def row(userId: String, firstDaysAgo: Int): NewContributorCityRow = {
    val now = OffsetDateTime.now()
    NewContributorCityRow(
      userId,
      s"name-$userId",
      "Registered",
      None,
      now.minusDays(60),
      now.minusDays(firstDaysAgo),
      1,
      0
    )
  }

  /** A `ConfigTable` with canned answers for both rounds, recording who the prior-work round was asked about. */
  private class CannedConfigTable(prior: Seq[PriorWork], priorFails: Boolean)
      extends ConfigTable(app.injector.instanceOf[DatabaseConfigProvider]) {
    @volatile var askedAbout: Seq[String] = Seq.empty

    override def getCityNewContributorWindowBySchema(
        schema: String,
        cutoff: OffsetDateTime
    ): DBIO[Seq[NewContributorCityRow]] =
      DBIO.successful(Seq(row("vet", 2), row("mid", 3), row("new", 1)))

    override def getPriorWorkBySchema(
        schema: String,
        userIds: Seq[String],
        cutoff30: OffsetDateTime,
        cutoff7: OffsetDateTime
    ): DBIO[Seq[PriorWork]] = {
      askedAbout = userIds
      if (priorFails) DBIO.failed(SQLTransientConnectionException("Connection is not available, timed out"))
      else DBIO.successful(prior)
    }
  }

  /** The real service over the canned table, reading only this deployment's schema. */
  private class TestConfigService(val table: CannedConfigTable, needEveryCity: Boolean)
      extends ConfigServiceImpl(
        app.injector.instanceOf[DatabaseConfigProvider],
        app.injector.instanceOf[Configuration],
        app.injector.instanceOf[MessagesApi],
        app.injector.instanceOf[AsyncCacheApi],
        app.injector.instanceOf[WSClient],
        table,
        app.injector.instanceOf[FunnelStatTable],
        app.injector.instanceOf[VersionTable],
        app.injector.instanceOf[PanoDataService],
        // Its own instance, so no case shares another's in-flight compute or failure backoff; the stored entry, which
        // lives in the shared AsyncCacheApi, is cleared around each case by `read`.
        SwrCache(app.injector.instanceOf[AsyncCacheApi], app.injector.instanceOf[ActorSystem]),
        app.injector.instanceOf[AssetManifestService]
      ) {
    override protected def readableSchemas(): Future[Set[String]] = Future.successful(Set(ownSchema))
    override protected def totalsNeedEveryCity: Boolean           = needEveryCity
  }

  private val cacheKey = "getCrossCityNewContributors"

  /** Runs the read on a fresh service, with the shared cache entry cleared before and after. */
  private def read(
      prior: Seq[PriorWork] = Seq.empty,
      priorFails: Boolean = false,
      needEveryCity: Boolean = true
  ): (Option[CrossCityNewContributors], Seq[String]) = {
    val cache = app.injector.instanceOf[AsyncCacheApi]
    await(cache.remove(cacheKey)): Unit
    try {
      val service = TestConfigService(CannedConfigTable(prior, priorFails), needEveryCity)
      val result  = await(service.getCrossCityNewContributors(30.seconds))
      (result, service.table.askedAbout)
    } finally { await(cache.remove(cacheKey)): Unit }
  }

  "getCrossCityNewContributors" should {
    "ask the prior-work round about every candidate and list only those it clears" in {
      val (result, askedAbout) = read(
        Seq(PriorWork("vet", before30d = true, before7d = true), PriorWork("mid", before30d = false, before7d = true))
      )
      askedAbout.toSet mustBe Set("vet", "mid", "new")
      val windows = result.get
      windows.past7Days.contributors.map(_.userId) mustBe Seq("new")
      windows.past30Days.contributors.map(_.userId).toSet mustBe Set("mid", "new")
    }

    "fail the read on prod when a city's prior-work query fails, rather than list everyone as new" in {
      val (result, _) = read(priorFails = true)
      result mustBe None
    }

    "skip that city off prod, where the first-contribution bound still keeps the windows honest" in {
      val (result, _) = read(priorFails = true, needEveryCity = false)
      result.get.past7Days.contributors.map(_.userId).toSet mustBe Set("vet", "mid", "new")
    }
  }
}
