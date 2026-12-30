package service

import com.typesafe.config.{Config, ConfigException, ConfigObject, ConfigValue}
import models.label.LabelType
import models.utils.{NamedEnum, NamedEnumCompanion}
import models.validation.ValidationOption

import scala.jdk.CollectionConverters.*

/** What the AI's Agree, or its Disagree, on one label type does in a city (#5832). */
enum AiVerdictMode(val name: String) extends NamedEnum {

  /**
   * Never voted. Only a type with both verdicts off is kept from the AI server; with one off, this acts like [[Shadow]],
   * since a single call returns whichever verdict the model reaches.
   */
  case Off extends AiVerdictMode("off")

  /** Scored and saved in `label_ai_assessment`, but never voted, so its precision can be checked first. */
  case Shadow extends AiVerdictMode("shadow")

  /**
   * Scored, saved, and always voted as Unsure, whatever the accuracy estimate. People can see that the AI looked, and
   * the verdict itself can never count for or against the label. `below-bar` doesn't apply.
   */
  case Unsure extends AiVerdictMode("unsure")

  /** Scored, saved, and voted when the accuracy estimate reaches the city's bar. */
  case Vote extends AiVerdictMode("vote")
}

object AiVerdictMode extends NamedEnumCompanion[AiVerdictMode]

/** What happens to a verdict in `vote` mode whose accuracy estimate is below the city's bar. */
enum AiBelowBar(val name: String) extends NamedEnum {
  case Unsure  extends AiBelowBar("unsure")
  case Nothing extends AiBelowBar("nothing")
}

object AiBelowBar extends NamedEnumCompanion[AiBelowBar]

/** One label type's settings in one city, with every default filled in. */
case class AiTypePolicy(agree: AiVerdictMode, disagree: AiVerdictMode, belowBar: AiBelowBar) {

  /** Whether validation, as opposed to tag suggestions, needs this type's labels scored. */
  def scored: Boolean = agree != AiVerdictMode.Off || disagree != AiVerdictMode.Off
}

/**
 * Which of the AI's verdicts become votes in one city.
 *
 * @param minAccuracy The accuracy estimate a verdict needs to be voted as is; reaching it exactly is enough.
 * @param byType      Settings per label type. A type that isn't listed is neither scored nor voted on.
 */
case class AiVotePolicy(minAccuracy: Double, byType: Map[LabelType, AiTypePolicy]) {

  /**
   * The vote to cast for one of the AI's verdicts, if any.
   *
   * {{{
   * // With agree = vote, disagree = unsure, below-bar = unsure and a bar of 0.92:
   * policy.voteFor(LabelType.CurbRamp, ValidationOption.Agree, 0.95)    // Some(Agree)
   * policy.voteFor(LabelType.CurbRamp, ValidationOption.Agree, 0.80)    // Some(Unsure)
   * policy.voteFor(LabelType.CurbRamp, ValidationOption.Disagree, 0.99) // Some(Unsure)
   * }}}
   * @param labelType The label's type.
   * @param verdict   The model's own answer, Agree or Disagree.
   * @param accuracy  The AI server's estimate of how often such a verdict is right.
   * @return The vote to save, or None to save the assessment alone.
   */
  def voteFor(labelType: LabelType, verdict: ValidationOption, accuracy: Double): Option[ValidationOption] =
    byType.get(labelType).flatMap { policy =>
      val mode = verdict match {
        case ValidationOption.Agree    => policy.agree
        case ValidationOption.Disagree => policy.disagree
        case ValidationOption.Unsure   => AiVerdictMode.Off // Unsure is only ever our reading of a weak verdict.
      }
      mode match {
        case AiVerdictMode.Off | AiVerdictMode.Shadow      => None
        case AiVerdictMode.Unsure                          => Some(ValidationOption.Unsure)
        case AiVerdictMode.Vote if accuracy >= minAccuracy => Some(verdict)
        case AiVerdictMode.Vote                            =>
          policy.belowBar match {
            case AiBelowBar.Unsure  => Some(ValidationOption.Unsure)
            case AiBelowBar.Nothing => None
          }
      }
    }

  /**
   * The label types whose labels go to the AI server. One call returns both the verdict and the tags, so a city that
   * shows tag suggestions sends every type the server knows, including those whose validation is off.
   *
   * @param tagSuggestionsOn Whether the city shows AI tag suggestions.
   */
  def typesToSend(tagSuggestionsOn: Boolean): Set[LabelType] =
    if (tagSuggestionsOn) LabelType.aiLabelTypes
    else byType.collect { case (labelType, policy) if policy.scored => labelType }.toSet
}

object AiVotePolicy {
  private val ModesPath    = "city-params.ai-validation-modes"
  private val DefaultBlock = "default"
  private val AgreeKey     = "agree"
  private val DisagreeKey  = "disagree"
  private val BelowBarKey  = "below-bar"

  /** The settings written at one level of the config; any left out come from a more general level. */
  private case class Settings(
      agree: Option[AiVerdictMode],
      disagree: Option[AiVerdictMode],
      belowBar: Option[AiBelowBar]
  ) {
    def orElse(general: Settings): Settings =
      Settings(agree.orElse(general.agree), disagree.orElse(general.disagree), belowBar.orElse(general.belowBar))
  }
  private val NoSettings = Settings(None, None, None)

  /** The `default` block or one city's: settings for every type, and those for single types. */
  private case class Block(allTypes: Settings, byType: Map[LabelType, Settings]) {
    def forType(labelType: LabelType): Settings = byType.getOrElse(labelType, NoSettings).orElse(allTypes)
  }

  /**
   * Reads a city's policy from `cityparams.conf`; the comment on `ai-validation-modes` there describes the format.
   *
   * Every city's block is checked, not just this one's, so that a typo stops the first server to start with it.
   *
   * @param config The whole application config.
   * @param cityId The city to read the policy for.
   * @return The policy, which scores and votes on nothing where `ai-validation-enabled` is false.
   * @throws ConfigException If a block names an unknown city, label type, verdict or mode, or a default is missing.
   */
  def fromConfig(config: Config, cityId: String): AiVotePolicy = {
    val cityIds: Set[String]       = config.getStringList("city-params.city-ids").asScala.toSet
    val blocks: Map[String, Block] = config.getObject(ModesPath).asScala.toMap.map { case (key, value) =>
      val path = s"$ModesPath.$key"
      if (key != DefaultBlock && !cityIds.contains(key)) bad(value, path, "not a city in city-params.city-ids")
      key -> readBlock(value, path)
    }
    val default: Block = blocks.getOrElse(DefaultBlock, throw ConfigException.Missing(s"$ModesPath.$DefaultBlock"))
    val city: Block    = blocks.getOrElse(cityId, Block(NoSettings, Map.empty))

    val byType: Map[LabelType, AiTypePolicy] = LabelType.aiLabelTypes.map { labelType =>
      val settings                               = city.forType(labelType).orElse(default.forType(labelType))
      def required[T](v: Option[T], key: String) =
        v.getOrElse(throw ConfigException.Missing(s"$ModesPath.$DefaultBlock.$key"))
      labelType -> AiTypePolicy(
        required(settings.agree, AgreeKey),
        required(settings.disagree, DisagreeKey),
        required(settings.belowBar, BelowBarKey)
      )
    }.toMap

    AiVotePolicy(
      minAccuracy = config.getDouble(s"city-params.ai-validation-min-accuracy.$cityId"),
      byType = if (config.getBoolean(s"city-params.ai-validation-enabled.$cityId")) byType else Map.empty
    )
  }

  /** Reads the `default` block or a city's, whose keys are settings and label types. */
  private def readBlock(value: ConfigValue, path: String): Block = {
    val (typeEntries, settings) = entriesOf(value, path).partition { case (_, v) => v.isInstanceOf[ConfigObject] }
    Block(
      allTypes = readSettings(settings, path),
      byType = typeEntries.map { case (name, v) =>
        val labelType = LabelType
          .withNameOption(name)
          .filter(LabelType.aiLabelTypes.contains)
          .getOrElse(bad(v, s"$path.$name", "not a label type the AI validates"))
        labelType -> readSettings(entriesOf(v, s"$path.$name"), s"$path.$name")
      }
    )
  }

  /** Reads one level's settings, refusing any key or value it doesn't know. */
  private def readSettings(entries: Map[String, ConfigValue], path: String): Settings =
    entries.foldLeft(NoSettings) { case (settings, (key, value)) =>
      def named[E <: NamedEnum](options: NamedEnumCompanion[E]): Option[E] = {
        val name = s"${value.unwrapped}" // Not toString: `key = null` unwraps to null.
        options
          .withNameOption(name)
          .orElse(bad(value, s"$path.$key", s"'$name' is not one of ${options.names.mkString(", ")}"))
      }
      key match {
        case AgreeKey    => settings.copy(agree = named(AiVerdictMode))
        case DisagreeKey => settings.copy(disagree = named(AiVerdictMode))
        case BelowBarKey => settings.copy(belowBar = named(AiBelowBar))
        case _ => bad(value, s"$path.$key", s"not one of $AgreeKey, $DisagreeKey, $BelowBarKey or a label type block")
      }
    }

  /** The entries of a config block, refusing a plain value where a block belongs. */
  private def entriesOf(value: ConfigValue, path: String): Map[String, ConfigValue] = value match {
    case block: ConfigObject => block.asScala.toMap
    case _                   => bad(value, path, "expected a { } block")
  }

  private def bad(value: ConfigValue, path: String, problem: String): Nothing =
    throw ConfigException.BadValue(value.origin, path, problem)
}
