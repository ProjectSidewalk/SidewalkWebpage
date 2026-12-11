package controllers.api

import controllers.base.CustomControllerComponents
import controllers.helper.ShapefilesCreatorHelper
import models.api.*
import models.label.{LabelCardCatalog, LabelCardKind, LabelSource, LabelType}
import org.apache.pekko.stream.scaladsl.Source
import play.api.libs.json.Json
import play.silhouette.api.Silhouette
import service.{ApiService, ConfigService, LabelService}

import javax.inject.{Inject, Singleton}
import scala.concurrent.{ExecutionContext, Future}

/**
 * LabelApiController provides API endpoints for accessing and exporting label data.
 *
 * This controller includes methods for retrieving raw label data, metadata for computer vision projects, label types,
 * label tags, and panorama IDs with labels. It supports various output formats such as CSV, GeoJSON, Shapefile, and
 * GeoPackage, and allows filtering by bounding box, label types, tags, severity, validation status, date range, and
 * geographic regions.
 *
 * @constructor Creates a new LabelApiController instance.
 * @param cc Custom controller components for dependency injection.
 * @param silhouette Silhouette authentication environment.
 * @param apiService Service for accessing API-related data.
 * @param configService Service for accessing configuration parameters.
 * @param panoDataService Service for accessing panorama data.
 * @param labelService Service for accessing label-related data.
 * @param shapefileCreator Helper for creating shapefiles.
 * @param ec Execution context for handling asynchronous operations.
 */
@Singleton
class LabelApiController @Inject() (
    cc: CustomControllerComponents,
    val silhouette: Silhouette[models.auth.DefaultEnv],
    apiService: ApiService,
    configService: ConfigService,
    panoDataService: service.PanoDataService,
    labelService: LabelService,
    shapefileCreator: ShapefilesCreatorHelper
)(using ec: ExecutionContext)
    extends BaseApiController(cc) {

  /**
   * Get metadata used for 2022 CV project for all labels, and output as JSON.
   *
   * @param filetype One of "csv" or "json".
   * @param inline Whether to display the file inline or as an attachment.
   */
  def getAllLabelMetadataForCV(
      filetype: Option[String],
      inline: Option[Boolean]
  ) = silhouette.UserAwareAction.async { implicit request =>
    // Set up streaming data from the database.
    val dbDataStream: Source[LabelCVMetadata, ?] = apiService.getLabelCVMetadata(DEFAULT_BATCH_SIZE)
    val baseFileName: String                     = timestampedFilename("labelsWithCVMetadata")
    logApiRequest()

    // Output data in the appropriate file format: CSV or JSON (default).
    filetype match {
      case Some("csv") =>
        outputCSV(dbDataStream, LabelCVMetadata.csvHeader, inline, baseFileName + ".csv")
      case _ =>
        outputJSON(dbDataStream, inline, baseFileName + ".json")
    }
  }

  /**
   * Returns a list of all label types with metadata including icons and colors.
   *
   * @return JSON response containing label type information
   */
  def getLabelTypes = silhouette.UserAwareAction.async { implicit request =>
    logApiRequest()
    Future.successful(Ok(Json.obj("status" -> "OK", "label_types" -> apiService.getLabelTypes(request.lang))))
  }

  /**
   * Returns the label cards (#6125): every label type's card, the card of each tag the current city offers, and every
   * Validate reason card. A tag card is joined to the city's tags on label type + tag name, so a card whose tag the
   * city excludes, or whose tag doesn't exist yet, is left out.
   *
   * The text is English, and each card says so in `language`; a reader of another language gets the same cards.
   *
   * @return JSON response with a `label_cards` array, one item per card.
   */
  def getLabelCards = silhouette.UserAwareAction.async { implicit request =>
    logApiRequest()
    labelService.getTagsForCurrentCity
      .map { tags =>
        val offered: Set[(LabelType, String)] = tags.map(t => t.labelType -> t.tag).toSet
        val cards                             = LabelCardCatalog.cards.filter { c =>
          c.kind != LabelCardKind.ForTag || c.tag.exists(t => offered.contains(c.labelType -> t))
        }
        Ok(Json.obj("status" -> "OK", "label_cards" -> cards.map(LabelCardForApi.fromCard)))
      }
      .recover { case e: Exception =>
        ApiError.toResult(ApiError.internalServerError(s"Failed to retrieve label cards: ${e.getMessage}"))
      }
  }

  /**
   * Returns a list of all label tags with their metadata for the current city.
   *
   * This endpoint provides information about available label tags for the current city, including their IDs, associated
   * label types, tag names, and mutual exclusivity rules.
   *
   * @return JSON response containing label tag information.
   */
  def getLabelTags = silhouette.UserAwareAction.async { implicit request =>
    logApiRequest()
    labelService.getTagsForCurrentCity
      .map { tags =>
        val formattedTags = tags.map { tag =>
          // Convert the mutuallyExclusiveWith Option[String] to Seq[String].
          val mutuallyExclusiveList = tag.mutuallyExclusiveWith
            .map(_.split(",").map(_.trim).filter(_.nonEmpty).toSeq)
            .getOrElse(Seq.empty[String])

          LabelTagForApi(
            id = tag.tagId,
            labelType = tag.labelType.name,
            tag = tag.tag,
            description = messagesApi(s"tag.description.${tag.tagId}")(using request.lang),
            mutuallyExclusiveWith = mutuallyExclusiveList
          )
        }

        Ok(Json.obj("status" -> "OK", "label_tags" -> formattedTags))
      }
      .recover { case e: Exception =>
        ApiError.toResult(ApiError.internalServerError(s"Failed to retrieve label tags: ${e.getMessage}"))
      }
  }

  /**
   * v3 API: Returns all sidewalk labels within the specified parameters.
   *
   * Note that if a bbox is provided, it takes precedence over region filters.
   * If a region ID is provided, it takes precedence over region name.
   *
   * @param bbox Bounding box in format "minLng,minLat,maxLng,maxLat"
   * @param labelType Comma-separated list of label types to include
   * @param tags Repeatable tag filter (`?tags=a&tags=b`), one tag per occurrence; a "LabelType:tag" entry narrows
   *             only that label type. Not comma-separated — tag names may themselves contain commas. Values are
   *             validated against the city's tags (400 on an unknown one), with an entry that fails whole re-read
   *             as an older comma-joined list; see `TagFilterForApi.parse`.
   * @param severity Comma-separated set of severities to include ("1", "2", "3", "none" for unrated); mutually
   *                 exclusive with minSeverity/maxSeverity
   * @param minSeverity Minimum severity score (1-3 scale)
   * @param maxSeverity Maximum severity score (1-3 scale)
   * @param validationStatus Comma-separated validation statuses to include: "validated_correct",
   *                         "validated_incorrect", "unsure" (validated without consensus), "unvalidated" (no
   *                         validations)
   * @param highQualityUserOnly Optional filter to include only labels from high quality users if true
   * @param labelSource Whose labels to keep: "ai", "human" or "all" (default)
   * @param includeTagsConfidence Whether to fill `ai_assessment.tags_confidence` (off by default)
   * @param startDate Start date for filtering (ISO 8601 format)
   * @param endDate End date for filtering (ISO 8601 format)
   * @param regionId Optional region ID to filter by geographic region
   * @param regionName Optional region name to filter by geographic region
   * @param filetype Output format: "geojson" (default), "csv", "shapefile", "geopackage"
   * @param inline Whether to display the file inline or as an attachment
   */
  def getRawLabelsV3(
      bbox: Option[String],
      labelType: Option[String],
      tags: List[String],
      severity: Option[String],
      minSeverity: Option[Int],
      maxSeverity: Option[Int],
      validationStatus: Option[String],
      highQualityUserOnly: Option[Boolean],
      labelSource: Option[String],
      includeTagsConfidence: Option[Boolean],
      startDate: Option[String],
      endDate: Option[String],
      regionId: Option[Int],
      regionName: Option[String],
      filetype: Option[String],
      inline: Option[Boolean]
  ) = silhouette.UserAwareAction.async { implicit request =>
    logApiRequest()

    // Parse and validate the structured params.
    val parsedBbox               = parseBBoxString(bbox)
    val parsedStartDate          = parseDateTimeParam(startDate, "startDate")
    val parsedEndDate            = parseDateTimeParam(endDate, "endDate")
    val parsedValidationStatuses = parseValidationStatuses(validationStatus)
    val parsedLabelSource        = parseLabelSource(labelSource)
    val parsedLabelTypes         = parseAllowlistedList(labelType, LabelType.labelTypeNames, "labelType")
    val parsedSeverity           = parseSeverityParam(severity, minSeverity, maxSeverity)

    // Tag values are validated against the city's full tag list (cached), not the UI-facing one: a tag a city hides
    // from its menus (config's excluded tags) may still be carried by existing labels, so filtering on it is valid.
    labelService.selectAllTagsFuture.flatMap { cityTags =>
      val tagsByLabelType: Map[String, Set[String]] =
        cityTags.groupMap(_.labelType.name)(_.tag).map { case (lt, tagNames) => lt -> tagNames.toSet }
      val parsedTags = TagFilterForApi.parse(tags, LabelType.labelTypeNames, tagsByLabelType)

      // Collect the first invalid-parameter error, if any.
      val firstError: Option[ApiError] = Seq(
        validateBBoxParam(bbox, parsedBbox),
        parsedLabelTypes.left.toOption,
        parsedTags.left.toOption,
        parsedSeverity.left.toOption,
        parsedValidationStatuses.left.toOption,
        parsedLabelSource.left.toOption,
        parsedStartDate.left.toOption,
        parsedEndDate.left.toOption,
        validateRegionId(regionId)
      ).flatten.headOption

      firstError match {
        case Some(error) => Future.successful(badRequest(error))
        case None        =>
          configService.getCityMapParams.flatMap { cityMapParams =>
            val (finalBbox, finalRegionId, finalRegionName) =
              resolveGeoFilters(bbox, parsedBbox, regionId, regionName, cityMapParams)

            // Create filters object.
            val filters = RawLabelFiltersForApi(
              bbox = finalBbox, labelTypes = parsedLabelTypes.toOption.flatten, tags = parsedTags.toOption.flatten,
              severity = parsedSeverity.toOption.flatten, minSeverity = minSeverity, maxSeverity = maxSeverity,
              validationStatuses = parsedValidationStatuses.toOption.flatten,
              highQualityUserOnly = highQualityUserOnly.getOrElse(false),
              labelSource = parsedLabelSource.getOrElse(LabelSource.Default),
              includeTagsConfidence = includeTagsConfidence.getOrElse(false),
              startDate = parsedStartDate.toOption.flatten, endDate = parsedEndDate.toOption.flatten,
              regionId = finalRegionId, regionName = finalRegionName
            )

            // Get the data stream.
            val dbDataStream: Source[LabelDataForApi, ?] = apiService.getRawLabels(filters, DEFAULT_BATCH_SIZE)
            val baseFileName: String                     = timestampedFilename("labels")

            // Output data in the appropriate file format.
            filetype match {
              case Some("csv") =>
                outputCSV(dbDataStream, LabelDataForApi.csvHeader, inline, baseFileName + ".csv")
              case Some("shapefile") =>
                outputShapefile(dbDataStream, baseFileName, shapefileCreator.createRawLabelShapefile, shapefileCreator)
              case Some("geopackage") =>
                outputGeopackage(dbDataStream, baseFileName, shapefileCreator.createRawLabelDataGeopackage, inline)
              case _ => // Default to GeoJSON.
                outputGeoJSON(dbDataStream, inline, baseFileName + ".geojson")
            }
          }
      }
    }
  }

  /**
   * Parses the multi-valued validationStatus parameter into the corresponding enum values.
   *
   * @param raw The optional validationStatus query parameter (comma-separated public tokens).
   * @return `Right(None)` if absent, `Right(Some(statuses))` if every token is valid, or `Left(ApiError)` otherwise.
   */
  private def parseValidationStatuses(raw: Option[String]): Either[ApiError, Option[Set[RawLabelValidationStatus]]] =
    parseAllowlistedList(raw, RawLabelValidationStatus.names.toSet, "validationStatus")
      .map(_.map(_.map(RawLabelValidationStatus.withName).toSet))

  /**
   * Strict, unlike the pages' lenient `LabelSource.fromParam`: an API caller who misspells a filter should be told.
   *
   * @return `Right(source)`, every label when absent, or `Left(ApiError)` for a value that names no source.
   */
  private def parseLabelSource(raw: Option[String]): Either[ApiError, LabelSource] = raw match {
    case None        => Right(LabelSource.Default)
    case Some(value) =>
      LabelSource
        .withNameOption(value)
        .toRight(
          ApiError.invalidParameter(
            s"Invalid labelSource value: '$value'. Must be one of: ${LabelSource.names.mkString(", ")}.",
            "labelSource"
          )
        )
  }

  /**
   * Parses and validates the severity set parameter (comma-separated over "1", "2", "3", "none").
   *
   * @param raw         The optional severity query parameter.
   * @param minSeverity The minSeverity query parameter, checked for the mutual-exclusion rule.
   * @param maxSeverity The maxSeverity query parameter, checked for the mutual-exclusion rule.
   * @return `Right(None)` if absent, `Right(Some(filter))` if valid, or `Left(ApiError)` if a token is invalid or the
   *         parameter is combined with minSeverity/maxSeverity.
   */
  private def parseSeverityParam(
      raw: Option[String],
      minSeverity: Option[Int],
      maxSeverity: Option[Int]
  ): Either[ApiError, Option[SeverityFilterForApi]] =
    if (raw.isDefined && (minSeverity.isDefined || maxSeverity.isDefined))
      Left(
        ApiError
          .invalidParameter("The severity parameter cannot be combined with minSeverity or maxSeverity.", "severity")
      )
    else
      parseAllowlistedList(raw, Set("1", "2", "3", "none"), "severity").map(_.map { tokens =>
        SeverityFilterForApi(tokens.filter(_ != "none").map(_.toInt).toSet, tokens.contains("none"))
      })

  /**
   * Retrieves all panorama IDs that have labels.
   *
   * This method is an asynchronous action that fetches all panoramas with labels from the `panoDataService`. The result
   * is a JSON response containing a list of panorama IDs, where each panorama is serialized into JSON format.
   *
   * @return Asynchronous result containing an HTTP response with a JSON array of pano IDs and their associated labels.
   */
  def getAllPanoIdsWithLabels = Action.async {
    panoDataService.getAllPanos.map { panos => Ok(Json.toJson(panos.map(p => Json.toJson(p)))) }
  }
}
