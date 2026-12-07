package service

import com.typesafe.config.{Config, ConfigFactory}
import util.SidewalkSpec

import scala.jdk.CollectionConverters.*

/**
 * Shape checks on the per-city boolean blocks in `cityparams.conf` where an unlisted city is legal, and the rule that
 * picks the default for `ai-label-submission-enabled`.
 *
 * These blocks are deliberately *not* exhaustive: a city omitted from a block just gets the default (false through
 * `ConfigServiceImpl.cityFlag`; for `ai-label-submission-enabled`, on for Mapillary cities, #6102). That design has
 * one failure mode with no other tripwire — a misspelled city id silently reads as "not configured" rather than
 * raising, so e.g. a typo'd `= false` in `ai-label-submission-enabled` would leave a Mapillary city open with no
 * error anywhere. Play never validates these keys, and the flags are consumed one city at a time on a running
 * deployment, so nothing else would catch it.
 *
 * Pure config parsing — no app boot and no database.
 */
class CityFlagConfigSpec extends SidewalkSpec {

  /** The per-city boolean `city-params` blocks where an unlisted city is legal and reads as a default. */
  private val optionalFlagBlocks =
    Seq("ai-label-submission-enabled", "private-profiles-by-default", "global-leaderboard-excluded")

  /**
   * Env-scoped per-city string blocks (`<block>.{prod,test}.<cityId>`) where an unlisted city is also legal (read via
   * `getOptional`, or unreachable for cities never deployed) — the same silent-typo failure mode as the flag blocks.
   */
  private val envScopedStringBlocks = Seq("landing-page-url", "google-analytics-4-id", "google-analytics-property-id")

  private lazy val config: Config       = ConfigFactory.load()
  private lazy val cityIds: Set[String] = config.getStringList("city-params.city-ids").asScala.toSet

  "the optional per-city flag blocks" should {
    "key every entry on a configured city id, so a typo can't silently read as the default" in {
      cityIds must not be empty
      optionalFlagBlocks.foreach { block =>
        val path = s"city-params.$block"
        if (config.hasPath(path)) {
          config.getConfig(path).root().keySet().asScala.foreach { cityId =>
            withClue(s"$block.$cityId is not in city-params.city-ids: ") { cityIds must contain(cityId) }
          }
        }
      }
    }

    "hold boolean values, since they are read as Boolean and anything else would throw" in {
      optionalFlagBlocks.foreach { block =>
        val path = s"city-params.$block"
        if (config.hasPath(path)) {
          config.getConfig(path).root().keySet().asScala.foreach { cityId =>
            withClue(s"$block.$cityId: ") { noException must be thrownBy config.getBoolean(s"$path.$cityId") }
          }
        }
      }
    }
  }

  "the env-scoped per-city string blocks" should {
    "key every prod/test entry on a configured city id, so a typo can't silently read as unconfigured" in {
      envScopedStringBlocks.foreach { block =>
        Seq("prod", "test").foreach { env =>
          val path = s"city-params.$block.$env"
          if (config.hasPath(path)) {
            config.getConfig(path).root().keySet().asScala.foreach { cityId =>
              withClue(s"$block.$env.$cityId is not in city-params.city-ids: ") { cityIds must contain(cityId) }
            }
          }
        }
      }
    }
  }

  "city-params.not-deployed" should {
    "name only configured city ids, so a typo can't silently leave a city in the fleet table as down" in {
      Seq("prod", "test").foreach { env =>
        config.getStringList(s"city-params.not-deployed.$env").asScala.foreach { cityId =>
          withClue(s"not-deployed.$env.$cityId is not in city-params.city-ids: ") { cityIds must contain(cityId) }
        }
      }
    }
  }

  "ai-label-submission-enabled" should {
    // Replacing the old hard-coded `getCityId == "vancouver-wa"` check with this flag (#4760) is only behavior-
    // preserving as long as Vancouver stays listed — dropping the entry would silently close the pilot's gate.
    "keep the vancouver-wa pilot enabled, the city the flag replaced a hard-coded check for (#4760)" in {
      config.getBoolean("city-params.ai-label-submission-enabled.vancouver-wa") mustBe true
    }

    // A two-city fixture rather than cityparams.conf, so the rule is pinned whatever entries the real file holds.
    val fixture = ConfigFactory.parseString(
      """city-params {
        |  pano-viewer-type { map-city = "mapillary", gsv-city = "gsv" }
        |  ai-label-submission-enabled { }
        |}""".stripMargin
    )

    "accept submissions for an unlisted Mapillary city (#6102)" in {
      ConfigService.aiLabelSubmissionEnabled(fixture, "map-city") mustBe true
    }

    "refuse submissions for an unlisted city on any other imagery" in {
      ConfigService.aiLabelSubmissionEnabled(fixture, "gsv-city") mustBe false
    }

    "let an explicit entry decide, so a Mapillary city can be kept closed and a GSV city opened" in {
      val listed = ConfigFactory
        .parseString(
          "city-params.ai-label-submission-enabled { map-city = false, gsv-city = true }"
        )
        .withFallback(fixture)
      ConfigService.aiLabelSubmissionEnabled(listed, "map-city") mustBe false
      ConfigService.aiLabelSubmissionEnabled(listed, "gsv-city") mustBe true
    }
  }
}
