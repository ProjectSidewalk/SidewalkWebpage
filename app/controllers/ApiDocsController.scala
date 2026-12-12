package controllers

import controllers.base.{CustomBaseController, CustomControllerComponents}
import play.api.Configuration
import service.ConfigService

import javax.inject.*
import scala.concurrent.ExecutionContext

/**
 * Controller for the API documentation pages.
 */
@Singleton
class ApiDocsController @Inject() (
    cc: CustomControllerComponents,
    val config: Configuration,
    configService: ConfigService
)(using assets: AssetsFinder, ec: ExecutionContext)
    extends CustomBaseController(cc) {
  given Configuration = config

  /**
   * Displays API documentation index/introduction page.
   */
  def index = cc.securityService.UserAwareAction { implicit request =>
    configService.getCommonPageData(request2Messages.lang).map { commonData =>
      cc.loggingService.insert(request.identity.map(_.userId), request.ipAddress, "Visit_APIDocs_Introduction")
      Ok(views.html.apiDocs.index(commonData, request.identity))
    }
  }

  /**
   * Displays API documentation for the label types.
   */
  def labelTypes = cc.securityService.UserAwareAction { implicit request =>
    configService.getCommonPageData(request2Messages.lang).map { commonData =>
      cc.loggingService.insert(request.identity.map(_.userId), request.ipAddress, "Visit_APIDocs_LabelTypes")
      Ok(views.html.apiDocs.labelTypes(commonData, request.identity))
    }
  }

  /**
   * Displays API documentation for the label tags.
   */
  def labelTags = cc.securityService.UserAwareAction { implicit request =>
    configService.getCommonPageData(request2Messages.lang).map { commonData =>
      cc.loggingService.insert(request.identity.map(_.userId), request.ipAddress, "Visit_APIDocs_LabelTags")
      Ok(views.html.apiDocs.labelTags(commonData, request.identity))
    }
  }

  /**
   * Displays API documentation for the label cards.
   */
  def labelCards = cc.securityService.UserAwareAction { implicit request =>
    configService.getCommonPageData(request2Messages.lang).map { commonData =>
      cc.loggingService.insert(request.identity.map(_.userId), request.ipAddress, "Visit_APIDocs_LabelCards")
      Ok(views.html.apiDocs.labelCards(commonData, request.identity))
    }
  }

  /**
   * Displays API documentation for the raw labels.
   */
  def rawLabels = cc.securityService.UserAwareAction { implicit request =>
    configService.getCommonPageData(request2Messages.lang).map { commonData =>
      cc.loggingService.insert(request.identity.map(_.userId), request.ipAddress, "Visit_APIDocs_RawLabels")
      Ok(views.html.apiDocs.rawLabels(commonData, request.identity))
    }
  }

  /**
   * Displays API documentation for the label clusters.
   */
  def labelClusters = cc.securityService.UserAwareAction { implicit request =>
    configService.getCommonPageData(request2Messages.lang).map { commonData =>
      cc.loggingService.insert(request.identity.map(_.userId), request.ipAddress, "Visit_APIDocs_LabelClusters")
      Ok(views.html.apiDocs.labelClusters(commonData, request.identity))
    }
  }

  /**
   * Displays API documentation for the streets.
   */
  def streets = cc.securityService.UserAwareAction { implicit request =>
    configService.getCommonPageData(request2Messages.lang).map { commonData =>
      cc.loggingService.insert(request.identity.map(_.userId), request.ipAddress, "Visit_APIDocs_Streets")
      Ok(views.html.apiDocs.streets(commonData, request.identity))
    }
  }

  /**
   * Displays API documentation for the regions.
   */
  def regions = cc.securityService.UserAwareAction { implicit request =>
    configService.getCommonPageData(request2Messages.lang).map { commonData =>
      cc.loggingService.insert(request.identity.map(_.userId), request.ipAddress, "Visit_APIDocs_Regions")
      Ok(views.html.apiDocs.regions(commonData, request.identity))
    }
  }

  /**
   * Displays API documentation for one street's slope and elevation profile (#5223).
   */
  def streetGrade = cc.securityService.UserAwareAction { implicit request =>
    configService.getCommonPageData(request2Messages.lang).map { commonData =>
      cc.loggingService.insert(request.identity.map(_.userId), request.ipAddress, "Visit_APIDocs_StreetGrade")
      Ok(views.html.apiDocs.streetGrade(commonData, request.identity))
    }
  }

  /**
   * Displays API documentation for the street-level AccessScore.
   */
  def accessScoreStreets = cc.securityService.UserAwareAction { implicit request =>
    configService.getCommonPageData(request2Messages.lang).map { commonData =>
      cc.loggingService.insert(request.identity.map(_.userId), request.ipAddress, "Visit_APIDocs_AccessScoreStreets")
      Ok(views.html.apiDocs.accessScoreStreets(commonData, request.identity))
    }
  }

  /**
   * Displays API documentation for the intersection-level AccessScore (#5095).
   */
  def accessScoreIntersections = cc.securityService.UserAwareAction { implicit request =>
    configService.getCommonPageData(request2Messages.lang).map { commonData =>
      cc.loggingService
        .insert(request.identity.map(_.userId), request.ipAddress, "Visit_APIDocs_AccessScoreIntersections")
      Ok(views.html.apiDocs.accessScoreIntersections(commonData, request.identity))
    }
  }

  /**
   * Displays API documentation for the region-level AccessScore.
   */
  def accessScoreRegions = cc.securityService.UserAwareAction { implicit request =>
    configService.getCommonPageData(request2Messages.lang).map { commonData =>
      cc.loggingService.insert(request.identity.map(_.userId), request.ipAddress, "Visit_APIDocs_AccessScoreRegions")
      Ok(views.html.apiDocs.accessScoreRegions(commonData, request.identity))
    }
  }

  /**
   * Displays API documentation for the AccessScore Spotlight feed (#5215).
   */
  def accessScoreSpotlight = cc.securityService.UserAwareAction { implicit request =>
    configService.getCommonPageData(request2Messages.lang).map { commonData =>
      cc.loggingService.insert(request.identity.map(_.userId), request.ipAddress, "Visit_APIDocs_AccessScoreSpotlight")
      Ok(views.html.apiDocs.accessScoreSpotlight(commonData, request.identity))
    }
  }

  /** Displays API documentation for the dataset description (#5055). */
  def dataset = cc.securityService.UserAwareAction { implicit request =>
    configService.getCommonPageData(request2Messages.lang).map { commonData =>
      cc.loggingService.insert(request.identity.map(_.userId), request.ipAddress, "Visit_APIDocs_Dataset")
      Ok(views.html.apiDocs.dataset(commonData, request.identity))
    }
  }

  /**
   * Displays API documentation for the street types.
   */
  def streetTypes = cc.securityService.UserAwareAction { implicit request =>
    configService.getCommonPageData(request2Messages.lang).map { commonData =>
      cc.loggingService.insert(request.identity.map(_.userId), request.ipAddress, "Visit_APIDocs_StreetTypes")
      Ok(views.html.apiDocs.streetTypes(commonData, request.identity))
    }
  }

  /**
   * Displays API documentation for sidewalk presence per block face (#5279).
   */
  def sidewalkPresence = cc.securityService.UserAwareAction { implicit request =>
    configService.getCommonPageData(request2Messages.lang).map { commonData =>
      cc.loggingService.insert(request.identity.map(_.userId), request.ipAddress, "Visit_APIDocs_SidewalkPresence")
      Ok(views.html.apiDocs.sidewalkPresence(commonData, request.identity))
    }
  }

  /**
   * Displays API documentation for places (#5311).
   */
  def places = cc.securityService.UserAwareAction { implicit request =>
    configService.getCommonPageData(request2Messages.lang).map { commonData =>
      cc.loggingService.insert(request.identity.map(_.userId), request.ipAddress, "Visit_APIDocs_Places")
      Ok(views.html.apiDocs.places(commonData, request.identity))
    }
  }

  /**
   * Displays API documentation for the deployed cities.
   */
  def cities = cc.securityService.UserAwareAction { implicit request =>
    configService.getCommonPageData(request2Messages.lang).map { commonData =>
      cc.loggingService.insert(request.identity.map(_.userId), request.ipAddress, "Visit_APIDocs_Cities")
      Ok(views.html.apiDocs.cities(commonData, request.identity))
    }
  }

  /**
   * Displays API documentation for the user stats.
   */
  def userStats = cc.securityService.UserAwareAction { implicit request =>
    configService.getCommonPageData(request2Messages.lang).map { commonData =>
      cc.loggingService.insert(request.identity.map(_.userId), request.ipAddress, "Visit_APIDocs_UserStats")
      Ok(views.html.apiDocs.userStats(commonData, request.identity))
    }
  }

  /**
   * Displays API documentation for the overall stats.
   */
  def overallStats = cc.securityService.UserAwareAction { implicit request =>
    configService.getCommonPageData(request2Messages.lang).map { commonData =>
      cc.loggingService.insert(request.identity.map(_.userId), request.ipAddress, "Visit_APIDocs_OverallStats")
      Ok(views.html.apiDocs.overallStats(commonData, request.identity))
    }
  }

  /**
   * Displays API documentation for the validations.
   */
  def validations = cc.securityService.UserAwareAction { implicit request =>
    configService.getCommonPageData(request2Messages.lang).map { commonData =>
      cc.loggingService.insert(request.identity.map(_.userId), request.ipAddress, "Visit_APIDocs_Validations")
      Ok(views.html.apiDocs.validations(commonData, request.identity))
    }
  }

  /**
   * Displays API documentation for label edits.
   */
  def labelEdits = cc.securityService.UserAwareAction { implicit request =>
    configService.getCommonPageData(request2Messages.lang).map { commonData =>
      cc.loggingService.insert(request.identity.map(_.userId), request.ipAddress, "Visit_APIDocs_LabelEdits")
      Ok(views.html.apiDocs.labelEdits(commonData, request.identity))
    }
  }

  /**
   * Displays API documentation for the validation result types.
   */
  def validationResultTypes = cc.securityService.UserAwareAction { implicit request =>
    configService.getCommonPageData(request2Messages.lang).map { commonData =>
      cc.loggingService.insert(request.identity.map(_.userId), request.ipAddress, "Visit_APIDocs_ValidationResultTypes")
      Ok(views.html.apiDocs.validationResultTypes(commonData, request.identity))
    }
  }

  /**
   * Displays API documentation for the aggregate stats.
   */
  def aggregateStats = cc.securityService.UserAwareAction { implicit request =>
    configService.getCommonPageData(request2Messages.lang).map { commonData =>
      cc.loggingService.insert(request.identity.map(_.userId), request.ipAddress, "Visit_APIDocs_AggregateStats")
      Ok(views.html.apiDocs.aggregateStats(commonData, request.identity))
    }
  }

  /**
   * Displays API documentation for the overall stats by day (time series).
   */
  def overallStatsByDay = cc.securityService.UserAwareAction { implicit request =>
    configService.getCommonPageData(request2Messages.lang).map { commonData =>
      cc.loggingService.insert(request.identity.map(_.userId), request.ipAddress, "Visit_APIDocs_OverallStatsByDay")
      Ok(views.html.apiDocs.overallStatsByDay(commonData, request.identity))
    }
  }

  /**
   * Displays API documentation for the aggregate stats by day (time series).
   */
  def aggregateStatsByDay = cc.securityService.UserAwareAction { implicit request =>
    configService.getCommonPageData(request2Messages.lang).map { commonData =>
      cc.loggingService.insert(request.identity.map(_.userId), request.ipAddress, "Visit_APIDocs_AggregateStatsByDay")
      Ok(views.html.apiDocs.aggregateStatsByDay(commonData, request.identity))
    }
  }
}
