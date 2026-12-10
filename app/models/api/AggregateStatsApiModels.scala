/**
 * Models for the Project Sidewalk aggregate stats API (/v3/api/aggregateStats): every deployment's counts summed into
 * one cross-city total.
 */
package models.api

import models.api.ApiModelUtils.{labelTypeOrdering, toCsvKeyValueRows}
import play.api.libs.json.{JsObject, Json}

/**
 * Represents label statistics for a specific label type.
 *
 * @param labels Total number of labels for this type
 * @param labelsValidated Total number of labels validated for this type
 * @param labelsValidatedAgree Number of validated labels that were agreed upon
 * @param labelsValidatedDisagree Number of validated labels that were disagreed upon
 */
case class LabelTypeStats(
    labels: Int,
    labelsValidated: Int,
    labelsValidatedAgree: Int,
    labelsValidatedDisagree: Int
)

/**
 * Represents aggregate statistics across all Project Sidewalk deployments.
 *
 * @param kmExplored Total kilometers explored across all cities, counting a street once per completed audit
 * @param kmExploredNoOverlap Total kilometers of streets with a completed audit across all cities, each counted once
 * @param kmMapped Total kilometers of mapped streets across all cities: the distance the site itself shows (#6092)
 * @param totalLabels Total number of (non-tutorial) labels across all cities. Equals the sum of `byLabelType` label
 *                    counts by construction (#3981), so the per-type breakdown always reconciles with this total.
 * @param aiLabels The part of `totalLabels` placed by AI accounts.
 * @param tutorialLabels Total number of practice/tutorial labels across all cities. Tracked separately because tutorial
 *                       labels are excluded from `totalLabels` and `byLabelType` (they would skew the per-type ratios).
 * @param totalValidations Total number of validations across all cities
 * @param aiValidations The part of `totalValidations` cast by AI accounts.
 * @param totalUsers Number of distinct contributors across all cities — people (AI accounts left out) who added at least
 *                   one (non-tutorial) label or validated at least one label. Counted as distinct people: because
 *                   `user_id` is a global identifier shared across city schemas, a user active in multiple cities is
 *                   counted once (the union of contributor ids, not the sum of per-city counts).
 * @param numCities Number of cities where Project Sidewalk is deployed
 * @param numCountries Number of countries where Project Sidewalk is deployed
 * @param numLanguages Number of distinct languages supported
 * @param byLabelType Map of label type to its statistics
 */
case class AggregateStats(
    kmExplored: Double,
    kmExploredNoOverlap: Double,
    kmMapped: Double,
    totalLabels: Int,
    aiLabels: Int,
    tutorialLabels: Int,
    totalValidations: Int,
    aiValidations: Int,
    totalUsers: Int,
    numCities: Int,
    numCountries: Int,
    numLanguages: Int,
    byLabelType: Map[String, LabelTypeStats]
) {

  /** People's share: the number the site shows big, with AI's in its caption (#6092). */
  def peopleLabels: Int      = totalLabels - aiLabels
  def peopleValidations: Int = totalValidations - aiValidations

  def toJson: JsObject = {
    val labelTypeJson = JsObject(byLabelType.toSeq.sorted(using labelTypeOrdering).map { case (labelType, labelStats) =>
      labelType -> Json.obj(
        "labels"                    -> labelStats.labels,
        "labels_validated"          -> labelStats.labelsValidated,
        "labels_validated_agree"    -> labelStats.labelsValidatedAgree,
        "labels_validated_disagree" -> labelStats.labelsValidatedDisagree
      )
    })

    Json.obj(
      "km_explored"            -> kmExplored,
      "km_explored_no_overlap" -> kmExploredNoOverlap,
      "km_mapped"              -> kmMapped,
      "total_labels"           -> totalLabels,
      "ai_labels"              -> aiLabels,
      "tutorial_labels"        -> tutorialLabels,
      "total_validations"      -> totalValidations,
      "ai_validations"         -> aiValidations,
      "total_users"            -> totalUsers,
      "num_cities"             -> numCities,
      "num_countries"          -> numCountries,
      "num_languages"          -> numLanguages,
      "by_label_type"          -> labelTypeJson
    )
  }

  /** @return One "key,value" line per stat, each key the value's dotted path through the JSON (#3871, #4320). */
  def toCsvRows: Seq[String] = toCsvKeyValueRows(toJson)
}

object AggregateStats {
  val csvHeader: String = ApiModelUtils.keyValueCsvHeader
}
