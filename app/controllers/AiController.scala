package controllers

import controllers.base.{CustomBaseController, CustomControllerComponents}
import controllers.helper.ControllerUtils.internalKeyValid
import formats.json.ExploreFormats.AiLabelsSubmission
import play.api.libs.json.*
import play.api.libs.ws.*
import play.api.mvc.*
import play.api.{Configuration, Logger}
import service.AiLabelsConflict

import java.util.Base64
import javax.inject.*
import scala.concurrent.{ExecutionContext, Future}

/**
 * Controller for handling API requests for the Gemini 2.0 Flash model, sending canvas screenshots for visual analysis.
 */
@Singleton
class AiController @Inject() (
    cc: CustomControllerComponents,
    ws: WSClient,
    config: Configuration,
    configService: service.ConfigService,
    exploreService: service.ExploreService,
    panoDataService: service.PanoDataService
)(using ec: ExecutionContext)
    extends CustomBaseController(cc) {
  private val logger = Logger(this.getClass)

  // Retrieve API key from configuration.
  private val geminiApiKey: Option[String] = config.getOptional[String]("gemini-api-key")
  private def internalApiKey: String       = config.getOptional[String]("internal-api-key").getOrElse("")

  /** Body cap for `POST /ai/submitLabelsOnPano`: one pano's labels plus its metadata blob (64 KB at most). */
  private val AiSubmissionMaxBytes: Long = 2L << 20

  private val geminiApiUrl: Option[String] = geminiApiKey.map { key =>
    s"https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash-lite:generateContent?key=$key"
  }

  /**
   * Parse and process the labels the auto-labeler found on one pano.
   *
   * Answers 409 when the pano already holds live AI labels of the submission's type and `overwrite` isn't set, naming
   * the pano and the count so the caller learns it would have duplicated them. Nothing is written in that case.
   * @return 200 on success, 400 on an invalid payload or a city without AI submission, 401 without the internal key,
   *         409 on a refused duplicate, 500 on a failed write (nothing from it is kept).
   */
  def submitAiLabel = Action.async(internalKeyJson(internalApiKey, AiSubmissionMaxBytes)) { implicit request =>
    // Server-to-server write: authenticate the trusted caller (the auto-labeler) with the internal API key before
    // persisting anything. Without this, anyone could POST labels into the dataset (the city check below is not auth).
    // The parser already refused a request without the key; this keeps the rule beside the write.
    if (!internalKeyValid(request, internalApiKey)) {
      Future.successful(
        Unauthorized(Json.obj("status" -> "Error", "message" -> "Invalid or missing internal API key."))
      )
    } else {
      val submission = request.body.validate[AiLabelsSubmission]
      submission.fold(
        errors => { Future.successful(BadRequest(Json.obj("status" -> "Error", "message" -> JsError.toJson(errors)))) },
        submission => {
          if (configService.getAiLabelSubmissionEnabled) {
            exploreService
              .submitAiLabelData(submission)
              .map(_ => Ok("success!"))
              .recover {
                case conflict @ AiLabelsConflict(panoId, labelType, existingCount) =>
                  Conflict(
                    Json.obj(
                      "status"               -> "Error",
                      "message"              -> s"${conflict.getMessage}; resend with overwrite=true to replace them.",
                      "pano_id"              -> panoId,
                      "label_type"           -> labelType.name,
                      "existing_label_count" -> existingCount
                    )
                  )
                case e =>
                  logger.error("AI label submission failed; nothing from it was saved.", e)
                  InternalServerError(Json.obj("status" -> "Error", "message" -> "Failed to save AI label data."))
              }
          } else {
            Future.successful(BadRequest("AI label submission is not enabled for this city."))
          }
        }
      )
    }
  }

  private def generatePrompt(wayType: String, cityName: String): String = {
    s"""You are an expert in pedestrian accessibility assessment. Analyze these images from a street in $cityName, making use of the OSM way_type: $wayType, and provide guidance for auditing this street using Project Sidewalk.
       |
       |Project Sidewalk labels: Curb Ramp, Missing Curb Ramp, Obstacle, Surface Problem, No Sidewalk.
       |
       |Key context-specific guidance:
       |- For pedestrian-only or narrow local roads: Treat the road surface as sidewalk; don't add No Sidewalk/Curb Ramp labels, label road surface issues as if they were issues with the sidewalk
       |- If you see sidewalks in the image, tell users to label them accordingly
       |- If there are no sidewalks, then there is no need for curb ramps, so you don't need to even mention curbs or curb ramps to them
       |- If there are no sidewalks, users should only add Obstacle labels for dangerous obstacles that would make it difficult to get past
       |- Note that in India, sidewalks may not be very high quality, and may be made of brick
       |
       |Use the images to figure out which contexts above apply, and provide guidance accordingly.
       |
       |Your response should be practical, actionable guidance in exactly 2 lines.""".stripMargin
  }

  /**
   * Analyzes a canvas screenshot using Gemini Vision API. Expects JSON payload with base64 image data and text prompt.
   *
   * @return JSON response containing the analysis result
   */
  def analyzeScene(): Action[JsValue] = cc.securityService.SecuredAction(parse.json) { implicit request =>
    // Extract street info from request.
    val wayType      = (request.body \ "way_type").as[String]
    val streetEdgeId = (request.body \ "street_edge_id").as[Int]
    val cityName     = configService.getCityName(request.lang)

    // Create the prompt using the way type and city name.
    val prompt = generatePrompt(wayType, cityName)

    for {
      gsvImageUrls   <- panoDataService.getGsvImageUrlsForStreet(streetEdgeId) // Get image URLs for the street
      imageObjects   <- fetchAndEncodeImages(gsvImageUrls)                     // Fetch and encode images
      geminiResponse <- sendToGeminiApi(prompt, imageObjects)                  // Send to Gemini API
    } yield {
      // Not the URLs: they carry the server key, and this table ships in the dumps developers get.
      val activity = s"Analyzing street $streetEdgeId with ${imageObjects.size} of ${gsvImageUrls.size} images"
      cc.loggingService.insert(request.identity.userId, request.ipAddress, activity)
      geminiResponse
    }
  }

  /**
   * Fetches images from Google Street View URLs and converts them to base64 encoded objects.
   * @param imageUrls Sequence of image URLs
   * @return Future sequence of JSON objects containing base64 encoded image data
   */
  private def fetchAndEncodeImages(imageUrls: Seq[String]): Future[Seq[JsObject]] = {
    if (imageUrls.isEmpty) {
      Future.successful(Seq.empty[JsObject])
    } else {
      val imageFutures: Seq[Future[Option[JsObject]]] = imageUrls.map { url =>
        ws.url(url)
          .get()
          .map { gsvResponse =>
            if (gsvResponse.status == 200) {
              // Convert image bytes to base64.
              val imageBytes: Array[Byte] = gsvResponse.bodyAsBytes.toArray
              val base64Data: String      = Base64.getEncoder.encodeToString(imageBytes)
              Some(
                Json.obj(
                  "inline_data" -> Json.obj(
                    "mime_type" -> "image/jpeg",
                    "data"      -> base64Data
                  )
                )
              )
            } else {
              logger.warn(s"GSV image for street analysis refused: HTTP ${gsvResponse.status}")
              None
            }
          }
          .recover { case ex: Exception =>
            // Log error but don't fail the entire request. Not the URL, which carries the server key.
            logger.warn(s"Failed to fetch pano image: ${ex.getMessage}")
            None
          }
      }

      Future.sequence(imageFutures).map(_.flatten)
    }
  }

  /**
   * Sends the prompt and images to Gemini API for analysis.
   * @param prompt The text prompt for analysis
   * @param imageObjects Sequence of base64 encoded image objects
   * @return Future Result containing the API response
   */
  private def sendToGeminiApi(prompt: String, imageObjects: Seq[JsObject]): Future[Result] = {
    if (imageObjects.isEmpty) {
      Future.successful(
        BadRequest(
          Json.obj(
            "success" -> false,
            "error"   -> "No valid images could be fetched for analysis"
          )
        )
      )
    } else {
      // Construct parts array with prompt and images.
      val promptPart = Json.obj("text" -> prompt)
      val imageParts = JsArray(imageObjects)
      val allParts   = Json.arr(promptPart) ++ imageParts

      // Build Gemini API payload
      val geminiPayload = Json.obj(
        "contents" -> Json.arr(
          Json.obj("parts" -> allParts)
        ),
        "generationConfig" -> Json.obj(
          "temperature"     -> 0.7,
          "maxOutputTokens" -> 2048
        )
      )

      // Send request to Gemini API.
      ws.url(geminiApiUrl.getOrElse(""))
        .withHttpHeaders("Content-Type" -> "application/json")
        .post(geminiPayload)
        .map { response =>
          if (response.status == 200) {
            // Extract text response from Gemini API response.
            val responseText = (((response.json \ "candidates")(0) \ "content" \ "parts")(0) \ "text").as[String]
            Ok(Json.obj("success" -> true, "response" -> responseText))
          } else {
            BadRequest(
              Json.obj(
                "success" -> false,
                "error"   -> s"Gemini API error: ${response.status} - ${response.body}"
              )
            )
          }
        }
        .recover { case ex: Exception =>
          InternalServerError(
            Json.obj(
              "success" -> false,
              "error"   -> s"Gemini API request failed: ${ex.getMessage}"
            )
          )
        }
    }
  }
}
