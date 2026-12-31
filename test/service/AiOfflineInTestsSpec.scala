package service

import com.typesafe.config.ConfigFactory
import models.label.{LabelAiAssessmentTable, LabelAiFailureTable, LabelTable}
import models.mission.MissionTable
import models.pano.PanoSource
import models.street.StreetEdgeTable
import play.api.libs.ws.{WSClient, WSRequest}
import play.api.{Configuration, Environment}
import util.{SidewalkSpec, StubService}

import java.nio.file.{Files, Path, Paths}
import scala.collection.mutable.ListBuffer
import scala.concurrent.duration.*
import scala.concurrent.{Await, ExecutionContext}
import scala.jdk.CollectionConverters.*
import scala.util.{Try, Using}

/**
 * That a backend spec sends nothing to the real AI server (#6264): `Test / javaOptions` in build.sbt turns the AI off
 * and gives it an address that refuses every connection, and no spec changes that address. It compares strings and
 * opens no connection, so it is safe to run when it fails.
 */
class AiOfflineInTestsSpec extends SidewalkSpec with AiServiceFixtures {

  private given ec: ExecutionContext = ExecutionContext.global

  private val HostnameKey        = "sidewalk-ai-api-hostname"
  private val UnreachableAddress = "127.0.0.1:1"

  /** What every `GuiceApplicationBuilder` starts from. */
  private lazy val defaultConfig: Configuration = Configuration.load(Environment.simple())

  /** The AI service on a dead DB handle. */
  private def aiService(config: Configuration, ws: WSClient): AiServiceImpl = new AiServiceImpl(
    dbProvider,
    config,
    ws,
    StubService.answering[ConfigService](Map.empty),
    LabelTable(dbProvider, StreetEdgeTable(dbProvider)),
    StubService.answering[ValidationService](Map.empty),
    LabelAiAssessmentTable(dbProvider),
    LabelAiFailureTable(dbProvider),
    MissionTable(dbProvider),
    StubService.answering[PanoDataService](Map.empty)
  )

  "the config a spec starts from" should {
    "have the AI off, at an address that can't be reached" in {
      for ((loader, config) <- Seq("Play" -> defaultConfig, "Typesafe" -> Configuration(ConfigFactory.load())))
        withClue(s"$loader config (if build.sbt already sets these, reload the sbt server): ") {
          config.get[Boolean]("ai-enabled") mustBe false
          config.get[String](HostnameKey) mustBe UnreachableAddress
        }
    }
  }

  "the AI service on that config" should {
    // With the AI on, both calls start with a query, which fails on the dead DB handle.
    "answer without looking for labels to send" in {
      val cityId = defaultConfig.get[String]("city-id")
      // A city can have the AI off by itself; this leaves only `ai-enabled` holding the service back.
      val config  = Configuration(s"city-params.ai-tag-suggestions-enabled.$cityId" -> true).withFallback(defaultConfig)
      val service = aiService(config, StubService.answering[WSClient](Map.empty))
      Await.result(service.validateLabelsWithAi(Seq(labelId)), 60.seconds) mustBe empty
      Await.result(service.validateLabelsWithAiDaily(1), 60.seconds) mustBe AiNightlyRun()
    }

    "address its requests to the unreachable address" in {
      val urls = ListBuffer.empty[String]
      val ws   = new WSClient {
        override def underlying[T]: T            = throw NotImplementedError("underlying")
        override def url(url: String): WSRequest = { urls += url; throw RuntimeException("no AI server in this spec") }
        override def close(): Unit               = ()
      }
      Try(Await.result(aiService(defaultConfig, ws).callAiApi(labelOn(PanoSource.Gsv)), 60.seconds))
      urls.toSeq mustBe Seq(s"https://$UnreachableAddress/process")
    }
  }

  "the specs" should {
    "leave the AI server's address alone" in {
      val specs: Seq[Path] = Using.resource(Files.walk(Paths.get("test"))) {
        _.iterator.asScala.filter(_.toString.endsWith(".scala")).toList
      }
      val thisSpec = Paths.get("test/service/AiOfflineInTestsSpec.scala")
      specs must contain(thisSpec) // Or the scan is looking in the wrong place.

      val changing = specs.filter(path => path != thisSpec && Files.readString(path).contains(HostnameKey))
      withClue(
        s"A spec must not set $HostnameKey. One that needs the AI sets ai-enabled and replaces the WSClient, as " +
          "AiVoteModesDbSpec and AiNightlyQueueSpec do: "
      ) { changing mustBe empty }
    }
  }
}
