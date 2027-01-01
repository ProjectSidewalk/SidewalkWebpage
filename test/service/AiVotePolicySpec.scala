package service

import com.typesafe.config.{Config, ConfigException, ConfigFactory}
import models.label.LabelType
import models.label.LabelType.*
import models.validation.ValidationOption
import models.validation.ValidationOption.*
import util.SidewalkSpec

import scala.jdk.CollectionConverters.*

/** Which AI verdicts become votes, from the settings in `cityparams.conf` (#5832). Pure: no app and no database. */
class AiVotePolicySpec extends SidewalkSpec {

  private val Defaults = "default { agree = vote, disagree = unsure, below-bar = unsure }"

  /** A config with one city on (`on-city`), one off (`off-city`), and the given `ai-validation-modes`. */
  private def configWith(modes: String): Config = ConfigFactory.parseString(s"""
    city-params {
      city-ids = ["on-city", "off-city"]
      ai-validation-enabled { on-city = true, off-city = false }
      ai-validation-min-accuracy { on-city = "0.92", off-city = "0.92" }
      ai-validation-modes { $modes }
    }""")

  private def policy(modes: String, city: String = "on-city"): AiVotePolicy =
    AiVotePolicy.fromConfig(configWith(modes), city)

  private def errorFrom(modes: String): String =
    intercept[ConfigException](policy(modes)).getMessage

  "voteFor, by default" should {
    "cast a confident Agree and turn every Disagree into Unsure, for all the AI's label types" in {
      LabelType.aiLabelTypes.foreach { labelType =>
        withClue(s"$labelType: ") {
          policy(Defaults).voteFor(labelType, Agree, 0.95) mustBe Some(Agree)
          policy(Defaults).voteFor(labelType, Disagree, 1.0) mustBe Some(Unsure)
          policy(Defaults).voteFor(labelType, Disagree, 0.50) mustBe Some(Unsure)
        }
      }
    }

    "cast an Agree exactly at the bar and turn one just under it into Unsure" in {
      policy(Defaults).voteFor(CurbRamp, Agree, 0.92) mustBe Some(Agree)
      policy(Defaults).voteFor(CurbRamp, Agree, 0.9199) mustBe Some(Unsure)
    }

    "cast nothing for a label type the AI doesn't validate" in {
      policy(Defaults).voteFor(NoSidewalk, Agree, 0.99) mustBe None
    }
  }

  "voteFor, in each mode" should {
    def modesFor(verdict: ValidationOption, mode: String): AiVotePolicy =
      policy(s"$Defaults, on-city { ${verdict.name.toLowerCase} = $mode }")

    "cast either verdict in vote mode, and Unsure under the bar" in {
      Seq(Agree, Disagree).foreach { verdict =>
        modesFor(verdict, "vote").voteFor(Crosswalk, verdict, 0.92) mustBe Some(verdict)
        modesFor(verdict, "vote").voteFor(Crosswalk, verdict, 0.91) mustBe Some(Unsure)
      }
    }

    "cast Unsure in unsure mode, whatever the accuracy and below-bar" in {
      for {
        verdict  <- Seq(Agree, Disagree)
        belowBar <- Seq("unsure", "nothing")
        accuracy <- Seq(0.5, 0.92, 1.0)
      } withClue(s"$verdict $belowBar $accuracy: ") {
        policy(s"$Defaults, on-city { ${verdict.name.toLowerCase} = unsure, below-bar = $belowBar }")
          .voteFor(Crosswalk, verdict, accuracy) mustBe Some(Unsure)
      }
    }

    "cast nothing in shadow or off, whatever the accuracy" in {
      for {
        verdict  <- Seq(Agree, Disagree)
        mode     <- Seq("shadow", "off")
        accuracy <- Seq(0.5, 0.92, 1.0)
      } withClue(s"$verdict $mode $accuracy: ") {
        modesFor(verdict, mode).voteFor(Crosswalk, verdict, accuracy) mustBe None
      }
    }

    "cast nothing under the bar for a type set to below-bar = nothing, and leave the other types alone" in {
      val strict = policy(s"$Defaults, default { Obstacle { below-bar = nothing } }")
      strict.voteFor(Obstacle, Agree, 0.91) mustBe None
      strict.voteFor(Obstacle, Agree, 0.92) mustBe Some(Agree)
      strict.voteFor(CurbRamp, Agree, 0.91) mustBe Some(Unsure)
    }
  }

  "overrides" should {
    "apply most specific first: the city's type, the city, the default's type, the default" in {
      val layered = policy("""
        default { agree = vote, disagree = unsure, below-bar = unsure, Obstacle { agree = off, below-bar = nothing } }
        on-city { agree = shadow, CurbRamp { agree = vote } }
      """)
      layered.byType(CurbRamp) mustBe AiTypePolicy(AiVerdictMode.Vote, AiVerdictMode.Unsure, AiBelowBar.Unsure)
      layered.byType(Crosswalk) mustBe AiTypePolicy(AiVerdictMode.Shadow, AiVerdictMode.Unsure, AiBelowBar.Unsure)
      layered.byType(Obstacle) mustBe AiTypePolicy(AiVerdictMode.Shadow, AiVerdictMode.Unsure, AiBelowBar.Nothing)
    }

    "leave other cities on the defaults" in {
      val config = configWith(s"$Defaults, off-city { agree = off }")
      AiVotePolicy.fromConfig(config, "on-city") mustBe policy(Defaults)
    }

    "never cast or score anything where ai-validation-enabled is false" in {
      val off = policy(s"$Defaults, off-city { agree = vote, disagree = vote }", city = "off-city")
      off.voteFor(CurbRamp, Agree, 1.0) mustBe None
      off.voteFor(CurbRamp, Disagree, 1.0) mustBe None
      off.typesToSend(tagSuggestionsOn = false) mustBe empty
    }
  }

  "typesToSend" should {
    val obstacleOff = s"$Defaults, on-city { Obstacle { agree = off, disagree = off } }"

    "leave out a type with both verdicts off" in {
      policy(obstacleOff).typesToSend(tagSuggestionsOn = false) mustBe LabelType.aiLabelTypes - Obstacle
    }

    "still send it where the city shows tag suggestions, without ever voting on it" in {
      policy(obstacleOff).typesToSend(tagSuggestionsOn = true) mustBe LabelType.aiLabelTypes
      policy(obstacleOff).voteFor(Obstacle, Agree, 1.0) mustBe None
    }

    "send a shadow-only city's labels without tag suggestions" in {
      policy(s"$Defaults, on-city { agree = shadow, disagree = shadow }").typesToSend(tagSuggestionsOn = false) mustBe
        LabelType.aiLabelTypes
    }

    "send a type with only one verdict off, since one call scores both, and never vote that verdict" in {
      Seq("shadow", "unsure", "vote").foreach { mode =>
        withClue(s"disagree = $mode: ") {
          val agreeOff = policy(s"$Defaults, on-city { agree = off, disagree = $mode }")
          agreeOff.typesToSend(tagSuggestionsOn = false) mustBe LabelType.aiLabelTypes
          agreeOff.voteFor(CurbRamp, Agree, 1.0) mustBe None
        }
      }
    }
  }

  "a mistake in the config" should {
    "be refused by name, even in another city's block" in {
      errorFrom(s"$Defaults, on-city { agree = voet }") must include("'voet' is not one of off, shadow, unsure, vote")
      errorFrom(s"$Defaults, on-city { agree = true }") must include("'true' is not one of off, shadow, unsure, vote")
      errorFrom(s"$Defaults, on-city { agree = null }") must include("'null' is not one of off, shadow, unsure, vote")
      errorFrom(s"$Defaults, on-city { below-bar = none }") must include("'none' is not one of unsure, nothing")
      errorFrom(s"$Defaults, on-city { agre = vote }") must include("on-city.agre")
      errorFrom(s"$Defaults, on-city { unsure = vote }") must include("on-city.unsure")
      errorFrom(s"$Defaults, on-city { CurbRmap { agree = vote } }") must include("on-city.CurbRmap")
      errorFrom(s"$Defaults, on-city { CurbRamp { disagre = vote } }") must include("on-city.CurbRamp.disagre")
      errorFrom(s"$Defaults, on-city { CurbRamp = vote }") must include("on-city.CurbRamp")
      errorFrom(s"$Defaults, on-city = vote") must include("expected a { } block")
      errorFrom(s"$Defaults, onn-city { agree = vote }") must include("onn-city")
      errorFrom(s"$Defaults, off-city { agree = voet }") must include("off-city.agree")
    }

    "be refused when it names a label type the AI doesn't validate" in {
      errorFrom(s"$Defaults, on-city { Signal { agree = vote } }") must include("not a label type the AI validates")
    }

    "be refused when a default is missing" in {
      errorFrom("default { agree = vote, below-bar = unsure }") must include("default.disagree")
      errorFrom("on-city { agree = vote }") must include("ai-validation-modes.default")
    }
  }

  "cityparams.conf" should {
    lazy val config: Config       = ConfigFactory.load()
    lazy val cityIds: Seq[String] = config.getStringList("city-params.city-ids").asScala.toSeq

    "have valid settings that never cast an AI Disagree as a Disagree, which is undecided (#5793)" in {
      cityIds must not be empty
      cityIds.foreach { cityId =>
        withClue(s"$cityId: ") {
          val votingDisagree = AiVotePolicy.fromConfig(config, cityId).byType.filter { case (_, p) =>
            p.disagree == AiVerdictMode.Vote
          }
          votingDisagree mustBe empty
        }
      }
    }
  }
}
