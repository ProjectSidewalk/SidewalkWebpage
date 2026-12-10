package controllers.api

import controllers.base.CustomControllerComponents
import models.api.DatasetMetadataForApi
import play.api.Configuration
import play.silhouette.api.Silhouette
import service.{ApiService, ConfigService}

import javax.inject.{Inject, Singleton}
import scala.concurrent.ExecutionContext

/** Serves `/v3/api/dataset`: what this city's data is, how big it is, and which rules produced it (#5055). */
@Singleton
class DatasetApiController @Inject() (
    cc: CustomControllerComponents,
    val silhouette: Silhouette[models.auth.DefaultEnv],
    apiService: ApiService,
    configService: ConfigService,
    config: Configuration
)(using ec: ExecutionContext)
    extends BaseApiController(cc) {

  /** @param filetype "csv" for one "metric,value" line per value; anything else gives JSON. */
  def getDataset(filetype: Option[String]) = silhouette.UserAwareAction.async { implicit request =>
    val cityId   = configService.getCityId
    val city     = configService.getAllCityInfo(request.lang).find(_.cityId == cityId).get
    val messages = request2Messages
    apiService.getDatasetSummary.map { summary =>
      val dataset = DatasetMetadataForApi(
        cityId = cityId,
        cityName = messages(s"city.name.$cityId"),
        stateId = city.stateId,
        stateName = city.stateId.map(stateId => messages(s"state.name.$stateId")),
        countryId = city.countryId,
        countryName = messages(s"country.name.${city.countryId}"),
        visibility = city.visibility,
        launchDate = config.get[String](s"city-params.launch-date.$cityId"),
        languages = DatasetMetadataForApi.distinctLanguages(config.get[Seq[String]]("play.i18n.langs")),
        docsUrl = Option.when(city.isPublic) {
          s"${config.get[String](s"city-params.landing-page-url.prod.$cityId").stripSuffix("/")}/api"
        },
        summary = summary
      )
      logApiRequest()

      filetype match {
        case Some("csv") =>
          val file   = newDownloadFile(s"${timestampedFilename("dataset")}.csv")
          val writer = java.io.PrintStream(file, "UTF-8")
          writer.println(DatasetMetadataForApi.csvHeader)
          dataset.toCsvRows.foreach(writer.println)
          writer.close()
          Ok.sendFile(content = file, onClose = () => deleteDownload(file))
        case _ =>
          Ok(dataset.toJson)
      }
    }
  }
}
