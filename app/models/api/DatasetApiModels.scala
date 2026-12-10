/** Models for the dataset metadata API (/v3/api/dataset), which describes one city's data as a whole (#5055). */
package models.api

import models.api.ApiModelUtils.toCsvKeyValueRows
import models.utils.{ClusteringThreshold, LatLngBBox}
import play.api.libs.json.*

import java.time.OffsetDateTime

/** The license the data is released under, named once for the API, its docs and the page metadata. */
object DatasetLicense {
  val name: String = "CC0 1.0"
  val url: String  = "https://creativecommons.org/publicdomain/zero/1.0/"
}

/** How to cite the data: the CHI 2019 paper, until a snapshot of the data has a DOI of its own (#5054). */
object DatasetCitation {
  val url: String = "https://doi.org/10.1145/3290605.3300292"

  val authors: String =
    "Manaswi Saha, Michael Saugstad, Hanuma Teja Maddali, Aileen Zeng, Ryan Holland, Steven Bower, Aditya Dash, " +
      "Sage Chen, Anthony Li, Kotaro Hara, and Jon Froehlich. 2019."

  val title: String =
    "Project Sidewalk: A Web-based Crowdsourcing Tool for Collecting Sidewalk Accessibility Data At Scale."

  val venue: String =
    "In Proceedings of the 2019 CHI Conference on Human Factors in Computing Systems (CHI '19). Association for " +
      "Computing Machinery, New York, NY, USA, Paper 62, 1–14."

  /** The whole reference as plain text; the API docs set the same parts with the title as a link. */
  val text: String = s"$authors $title $venue $url"

  val bibtex: String =
    s"""@inproceedings{Saha_ProjectSidewalk_CHI2019,
       |author = {Saha, Manaswi and Saugstad, Michael and Maddali, Hanuma Teja and Zeng, Aileen and Holland, Ryan and
       |Bower, Steven and Dash, Aditya and Chen, Sage and Li, Anthony and Hara, Kotaro and Froehlich, Jon},
       |title = {Project Sidewalk: A Web-based Crowdsourcing Tool for Collecting Sidewalk Accessibility Data At Scale},
       |year = {2019},
       |isbn = {9781450359702},
       |publisher = {Association for Computing Machinery},
       |address = {New York, NY, USA},
       |url = {$url},
       |doi = {10.1145/3290605.3300292},
       |abstract = {We introduce Project Sidewalk, a new web-based tool that enables online crowdworkers to remotely
       |label pedestrian-related accessibility problems by virtually walking through city streets in Google Street
       |View. To train, engage, and sustain users, we apply basic game design principles such as interactive
       |onboarding, mission-based tasks, and progress dashboards. In an 18-month deployment study, 797 online users
       |contributed 205,385 labels and audited 2,941 miles of Washington DC streets. We compare behavioral and
       |labeling quality differences between paid crowdworkers and volunteers, investigate the effects of label type,
       |label severity, and majority vote on accuracy, and analyze common labeling errors. To complement these
       |findings, we report on an interview study with three key stakeholder groups (N=14) soliciting reactions to our
       |tool and methods. Our findings demonstrate the potential of virtually auditing urban accessibility and
       |highlight tradeoffs between scalability and quality compared to traditional approaches.},
       |booktitle = {Proceedings of the 2019 CHI Conference on Human Factors in Computing Systems},
       |pages = {1–14},
       |numpages = {14},
       |keywords = {accessibility, crowdsourcing, gis, mobility impairments, urban informatics},
       |location = {Glasgow, Scotland Uk},
       |series = {CHI '19}
       |}""".stripMargin
}

/**
 * The labels `/v3/api/rawLabels` serves, summed up.
 *
 * @param countBySource     How many were placed on each imagery provider's panoramas, by `pano_source`.
 * @param aiLabels          How many of them AI accounts placed.
 * @param firstImageCapture The oldest panorama under a label, as `YYYY-MM`; `lastImageCapture` is the newest.
 */
case class DatasetLabelSummary(
    countBySource: Seq[(String, Int)],
    aiLabels: Int,
    firstLabel: Option[OffsetDateTime],
    lastLabel: Option[OffsetDateTime],
    firstImageCapture: Option[String],
    lastImageCapture: Option[String],
    humanLabelers: Int,
    aiLabelers: Int,
    labeledStreets: Option[LatLngBBox]
)

/**
 * The votes `/v3/api/validations` serves, summed up.
 *
 * @param aiVotes How many of them AI accounts cast.
 */
case class DatasetValidationSummary(votes: Int, aiVotes: Int, humanValidators: Int, aiValidators: Int)

/**
 * The city's newest clustering run. A region is clustered again only when its labels change, so older runs still hold.
 *
 * @param thresholds Its cutoffs, in kilometers: the farthest apart two labels of a type may be and share a cluster.
 */
case class DatasetClusteringSummary(latestRun: Option[OffsetDateTime], thresholds: Seq[ClusteringThreshold])

/**
 * Everything `/v3/api/dataset` reads from the database.
 *
 * @param bbox            Around the open regions and every labeled street, padded: labels outlive their region.
 * @param labelEdits      How many rows `/v3/api/labelEdits` serves; likewise for the three counts after it.
 * @param readAt          When the numbers were read; the endpoint serves them for a few minutes after.
 */
case class DatasetSummary(
    bbox: Option[LatLngBBox],
    labels: DatasetLabelSummary,
    validations: DatasetValidationSummary,
    labelEdits: Int,
    labelClusters: Int,
    streets: Int,
    regions: Int,
    clustering: DatasetClusteringSummary,
    readAt: OffsetDateTime
)

/**
 * The response of `/v3/api/dataset`.
 *
 * @param cityName  The city's name in the request's language, as are the state's and country's; the ids never change.
 * @param stateId   None outside the United States.
 * @param languages The languages the labeling tool is offered in.
 * @param docsUrl   The city's API docs; None for a city that isn't public, whose address we don't publish (#5259).
 */
case class DatasetMetadataForApi(
    cityId: String,
    cityName: String,
    stateId: Option[String],
    stateName: Option[String],
    countryId: String,
    countryName: String,
    visibility: String,
    launchDate: String,
    languages: Seq[String],
    docsUrl: Option[String],
    summary: DatasetSummary
) {

  private val labels: Int = summary.labels.countBySource.map(_._2).sum

  /** @return The response body, its keys in the order the docs list them; the CSV rows follow the same order. */
  def toJson: JsObject = Json.obj(
    "city_id"      -> cityId,
    "city_name"    -> cityName,
    "state_id"     -> stateId,
    "state_name"   -> stateName,
    "country_id"   -> countryId,
    "country_name" -> countryName,
    "visibility"   -> visibility,
    "launch_date"  -> launchDate,
    "bbox"         -> summary.bbox.map { box =>
      Json.obj("west" -> box.minLng, "south" -> box.minLat, "east" -> box.maxLng, "north" -> box.maxLat)
    },
    "languages"                 -> languages,
    "imagery_sources"           -> JsObject(summary.labels.countBySource.map { (source, n) => source -> JsNumber(n) }),
    "taxonomy_version"          -> DatasetVersions.taxonomy,
    "labeling_protocol_version" -> DatasetVersions.labelingProtocol,
    "clustering"                -> Json.obj(
      "algorithm"    -> DatasetVersions.clusteringAlgorithm,
      "code_version" -> DatasetVersions.clustering,
      "thresholds_m" -> JsObject(summary.clustering.thresholds.map(t => t.labelType -> meters(t.threshold))),
      "latest_run"   -> summary.clustering.latestRun
    ),
    "record_counts" -> Json.obj(
      "labels"            -> labels,
      "human_labels"      -> (labels - summary.labels.aiLabels),
      "ai_labels"         -> summary.labels.aiLabels,
      "validations"       -> summary.validations.votes,
      "human_validations" -> (summary.validations.votes - summary.validations.aiVotes),
      "ai_validations"    -> summary.validations.aiVotes,
      "label_edits"       -> summary.labelEdits,
      "label_clusters"    -> summary.labelClusters,
      "streets"           -> summary.streets,
      "regions"           -> summary.regions
    ),
    "temporal_coverage" -> Json.obj(
      "first_label"         -> summary.labels.firstLabel,
      "last_label"          -> summary.labels.lastLabel,
      "first_image_capture" -> summary.labels.firstImageCapture,
      "last_image_capture"  -> summary.labels.lastImageCapture
    ),
    "contributors" -> Json.obj(
      "labelers"   -> Json.obj("human" -> summary.labels.humanLabelers, "ai" -> summary.labels.aiLabelers),
      "validators" -> Json.obj(
        "human" -> summary.validations.humanValidators,
        "ai"    -> summary.validations.aiValidators
      )
    ),
    "data_as_of" -> summary.readAt,
    "license"    -> Json.obj("name" -> DatasetLicense.name, "url" -> DatasetLicense.url),
    "citation"   -> Json.obj("text" -> DatasetCitation.text, "bibtex" -> DatasetCitation.bibtex),
    "docs_url"   -> docsUrl
  )

  /** @return One "key,value" line per value, each key the value's dotted path through the JSON. */
  def toCsvRows: Seq[String] = toCsvKeyValueRows(toJson)

  /** @return Kilometers as meters, exactly: multiplying the doubles can leave stray digits (12.299999…). */
  private def meters(km: Double): JsNumber =
    JsNumber(BigDecimal((BigDecimal(km) * 1000).bigDecimal.stripTrailingZeros))
}

object DatasetMetadataForApi {
  val csvHeader: String = ApiModelUtils.keyValueCsvHeader

  /** Drops a regional variant of a language that is itself listed (`en-US` beside `en`). */
  def distinctLanguages(configured: Seq[String]): Seq[String] =
    configured.filterNot(tag => tag.contains('-') && configured.contains(tag.takeWhile(_ != '-')))
}
