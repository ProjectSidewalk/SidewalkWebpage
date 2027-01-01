package controllers

import models.utils.{ConfigTable, FunnelStatTable, VersionTable}
import org.scalatestplus.play.guice.GuiceOneAppPerSuite
import play.api.cache.AsyncCacheApi
import play.api.db.slick.DatabaseConfigProvider
import play.api.i18n.MessagesApi
import play.api.inject.bind
import play.api.inject.guice.GuiceApplicationBuilder
import play.api.libs.ws.WSClient
import play.api.test.FakeRequest
import play.api.test.Helpers.*
import play.api.{Application, Configuration}
import service.*
import util.SidewalkSpec

import java.sql.SQLTransientConnectionException
import javax.inject.Inject
import scala.concurrent.{ExecutionContext, Future}

/** A [[ConfigServiceImpl]] whose schema list always fails, as when the database refuses connections. */
class SchemaListFailingConfigService @Inject() (
    dbcp: DatabaseConfigProvider,
    configuration: Configuration,
    messages: MessagesApi,
    cache: AsyncCacheApi,
    wsClient: WSClient,
    table: ConfigTable,
    funnels: FunnelStatTable,
    versions: VersionTable,
    panos: PanoDataService,
    swr: SwrCache,
    manifest: AssetManifestService
)(using executionContext: ExecutionContext)
    extends ConfigServiceImpl(dbcp, configuration, messages, cache, wsClient, table, funnels, versions, panos, swr,
      manifest) {
  override protected def readableSchemas(): Future[Set[String]] =
    Future.failed(SQLTransientConnectionException("Connection is not available, timed out"))
}

/**
 * The Leaderboard when no complete cross-city total exists (#5977): it renders, without the band and the line that
 * would show one, rather than returning a 500 or partial numbers. This city's own band needs no other city (#6092).
 */
class LeaderboardWithoutTotalsSpec extends SidewalkSpec with GuiceOneAppPerSuite {

  override def fakeApplication(): Application =
    GuiceApplicationBuilder()
      .disable[modules.ActorModule]
      .overrides(bind[ConfigService].to[SchemaListFailingConfigService])
      .build()

  "/leaderboard" should {
    "render this city's band, without the cross-city ones, when the totals can't be computed" in {
      val result = route(app, FakeRequest(GET, "/leaderboard")).get
      status(result) mustBe OK
      val body = contentAsString(result)
      body must include("ud-impact-band")
      body must not include "lb-global-section"
      body must not include "ud-impact-bridge"
    }
  }
}
