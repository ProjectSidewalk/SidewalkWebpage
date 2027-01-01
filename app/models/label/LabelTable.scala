package models.label

import com.google.inject.ImplementedBy
import models.api.{
  AiAssessmentForApi,
  AiConcurrence,
  AiLabelForApi,
  DailyLabelStat,
  DatasetLabelSummary,
  LabelAccuracy,
  LabelCVMetadata,
  LabelCommentForApi,
  LabelDataForApi,
  LabelSevStats,
  LabelValidationSummaryForApi,
  ProjectSidewalkStats,
  RawLabelFiltersForApi,
  RawLabelValidationStatus,
  TagFilterForApi,
  ValidationSourceStats,
  ValidationStats,
  ValidatorType
}
import models.audit.{AuditTask, AuditTaskTableDef}
import models.gallery.GalleryOrder
import models.label.LabelTable.{given, *}
import models.mission.MissionTableDef
import models.pano.{PanoData, PanoDataTable, PanoDataTableDef, PanoSource, PanoViewerMetadata}
import models.route.RouteStreetTableDef
import models.street.{StreetEdgeRegionTableDef, StreetEdgeTable, StreetEdgeTableDef}
import models.user.*
import models.utils.MyPostgresProfile.api.{given, *}
import models.utils.CommonUtils.UiSource
import models.utils.{
  AiTagConfidence,
  ConfigTableDef,
  Contributors,
  FilteredTables,
  LatLngBBox,
  LiftedRow,
  MyPostgresProfile,
  SqlFragments
}
import models.validation.{
  GoldExampleResponseTableDef,
  GoldExampleTable,
  GoldExampleTableDef,
  LabelValidation,
  LabelValidationTableDef,
  ValidationLabelFilter,
  ValidationOption,
  ValidationQueuePolicy,
  ValidationReason,
  ValidationResultCounts,
  ValidationTaskCommentTableDef
}
import org.geotools.geometry.jts.JTSFactoryFinder
import org.locationtech.jts.geom.GeometryFactory
import play.api.db.slick.{DatabaseConfigProvider, HasDatabaseConfigProvider}
import service.TimeInterval
import slick.jdbc.{GetResult, PositionedResult, SQLActionBuilder}
import slick.lifted.{FlatShapeLevel, Shape}
import slick.sql.SqlStreamingAction

import java.time.*
import javax.inject.{Inject, Singleton}
import scala.concurrent.ExecutionContext

case class Label(
    labelId: Int,
    auditTaskId: Int,
    missionId: Int,
    userId: String,
    panoId: String,
    labelType: LabelType,
    deleted: Boolean,
    temporaryLabelId: Int,
    timeCreated: OffsetDateTime,
    tutorial: Boolean,
    streetEdgeId: Int,
    agreeCount: Int,
    disagreeCount: Int,
    unsureCount: Int,
    correct: Option[Boolean],
    severity: Option[Int],
    description: Option[String],
    tags: List[String],
    deletedBy: Option[String] = None,
    deletedAt: Option[OffsetDateTime] = None,
    deletedSource: Option[UiSource] = None
)

/** Who deleted a label, when, and from which page; the DB CHECK ties all three to `deleted` (#3591). */
object LabelDeletion {

  /** The provenance values for a delete happening now, or all empty for a live label. */
  def fields(userId: String, deleteFrom: Option[UiSource]): (Option[String], Option[OffsetDateTime], Option[UiSource]) =
    deleteFrom match {
      case Some(source) => (Some(userId), Some(OffsetDateTime.now), Some(source))
      case None         => (None, None, None)
    }

  /** Who may undo a delete: whoever did it, or an admin. One rule for the endpoints, the card, and the DB write. */
  def canRestore(deleted: Boolean, deletedBy: Option[String], user: Option[SidewalkUserWithRole]): Boolean =
    deleted && user.exists(u => Role.ADMIN_ROLES.contains(u.role) || deletedBy.contains(u.userId))
}

case class LabelValidationInfo(
    agreeCount: Int,
    disagreeCount: Int,
    unsureCount: Int,
    correct: Option[Boolean],
    userValidation: Option[ValidationOption],
    aiValidation: Option[ValidationOption]
)
case class POV(heading: Double, pitch: Double, zoom: Double)
case class Dimensions(width: Int, height: Int)
case class LocationXY(x: Int, y: Int)
case class LatLng(lat: Double, lng: Double)

case class LabelLocation(
    labelId: Int,
    auditTaskId: Int,
    panoId: String,
    labelType: String,
    lat: Double,
    lng: Double,
    correct: Option[Boolean],
    hasValidations: Boolean,
    expired: Boolean,
    severity: Option[Int],
    tags: List[String]
)

case class LabelForLabelMap(
    labelId: Int,
    auditTaskId: Int,
    labelType: String,
    lat: Double,
    lng: Double,
    correct: Option[Boolean],
    hasValidations: Boolean,
    hasAdminValidation: Boolean,
    aiValidation: Option[ValidationOption],
    expired: Boolean,
    hasBackup: Boolean,
    highQualityUser: Boolean,
    severity: Option[Int],
    tags: List[String],
    aiGenerated: Boolean
)

case class TagCount(labelType: String, tag: String, count: Int)

/**
 * Per-type counts of what one user could validate, broken down by queue.
 *
 * @param labelType            The label type these counts describe.
 * @param validationsAvailable Labels of this type the user could be served at all.
 * @param needsVotes           Of those, the ones the crowd should still be asked about.
 * @param triage               Of those, the ones the crowd cannot finish (see `ValidationQueuePolicy.triage`); 0 when
 *                             the counts were taken for a cascade without a `Triage` queue, since nothing reads it.
 * @param facesNeedingVotes    NoSidewalk's distinct block faces among `needsVotes` that still lack
 *                             `ValidationQueuePolicy.FaceSettledSupport` agreeing votes (#5285); None for every other
 *                             type, and for NoSidewalk when the counts were taken for a cascade that could not serve
 *                             it from `NeedsVotes`. `needsVotes` stays label-based so the mission-length gate means
 *                             the same thing for every type.
 */
case class LabelTypeValidationsLeft(
    labelType: LabelType,
    validationsAvailable: Int,
    needsVotes: Int,
    triage: Int,
    facesNeedingVotes: Option[Int] = None
) {

  /** How many labels of this type the given queue holds; this is what gates a type on the mission length. */
  def countFor(queue: ValidationQueuePolicy.ValidationQueue): Int = queue match {
    case ValidationQueuePolicy.ValidationQueue.NeedsVotes => needsVotes
    case ValidationQueuePolicy.ValidationQueue.Triage     => triage
    case ValidationQueuePolicy.ValidationQueue.Any        => validationsAvailable
  }

  /**
   * This type's weight in the mission lottery when the given queue is drawn from.
   *
   * `Any` is the endless-game fallback rather than a statement about what needs validating, so every type weighs the
   * same; the other queues weigh a type by the work it has left there. For NoSidewalk in the crowd's queue that work
   * is block faces, not labels (#5285): its labels are placed every pano or two along a sidewalk-less stretch, so
   * counting them would hand it most missions for work that is finite per face. `Triage` stays label-based for it
   * too, since an expert clearing a stuck label is per-label work.
   */
  def weightFor(queue: ValidationQueuePolicy.ValidationQueue): Int = queue match {
    case ValidationQueuePolicy.ValidationQueue.Any        => 1
    case ValidationQueuePolicy.ValidationQueue.Triage     => triage
    case ValidationQueuePolicy.ValidationQueue.NeedsVotes =>
      if (labelType == LabelType.NoSidewalk) facesNeedingVotes.getOrElse(0) else needsVotes
  }

  /**
   * Whether the queue can fill a mission of this type: enough labels for it, and at least one unit of the weight the
   * lottery would hand it. The second clause only ever bites NoSidewalk, whose labels can all sit on faces the crowd
   * has settled; serving those as the sole `NeedsVotes` winner would put every mission on finished faces, so the
   * cascade falls through to `Any` instead.
   */
  def canFill(queue: ValidationQueuePolicy.ValidationQueue, missionLength: Int): Boolean =
    countFor(queue) >= missionLength && weightFor(queue) > 0
}

/**
 * One sided block face's NoSidewalk evidence, as `LabelTable.noSidewalkFaceEvidence` computes it live (#5285).
 *
 * @param streetEdgeId The face's street edge.
 * @param streetSide   Which side of it.
 * @param labelerCount Distinct human labelers with a NoSidewalk label on the face.
 * @param support      Agreeing human votes across those labels (the AI's Agree subtracted out).
 * @param labelCount   NoSidewalk labels on the face, AI-placed ones included.
 */
case class NoSidewalkFaceEvidence(
    streetEdgeId: Int,
    streetSide: StreetSide,
    labelerCount: Int,
    support: Int,
    labelCount: Int
)

case class LabelCount(count: Int, timeInterval: TimeInterval, labelType: String) {
  require((LabelType.labelTypeNames ++ Seq("All")).contains(labelType))
}

// Defines some common fields for a label metadata, which allows us to create generic functions using these fields.
trait BasicLabelMetadata {
  val labelId: Int
  val labelType: LabelType
  val panoId: String
  val panoSource: PanoSource
  val pov: POV
}

case class LabelMetadata(
    labelId: Int,
    panoId: String,
    tutorial: Boolean,
    imageCaptureDate: String,
    pov: POV,
    canvasXY: LocationXY,
    canvasWidth: Int,
    canvasHeight: Int,
    auditTaskId: Int,
    streetEdgeId: Int,
    regionId: Int,
    userId: String,
    username: String,
    timestamp: OffsetDateTime,
    labelType: LabelType,
    severity: Option[Int],
    description: Option[String],
    userValidation: Option[ValidationOption],
    aiValidation: Option[ValidationOption],
    validations: Map[String, Int],
    tags: List[String],
    taskFlags: AuditTaskFlags,
    comments: Seq[LabelComment],
    location: Option[LatLng],
    cameraLocation: Option[LatLng],
    aiGenerated: Boolean,
    expired: Boolean,
    fromCurrentUser: Boolean,
    panoMetadata: Option[PanoViewerMetadata],
    panoSource: PanoSource,
    deleted: Boolean,
    deletedBy: Option[String]
)

/**
 * A validator comment on a label, as the shared label-detail card consumes it.
 *
 * @param username    Who left the comment.
 * @param comment     The comment text.
 * @param timeCreated When it was left.
 * @param validation  The commenter's current vote on the label ("Agree"/"Disagree"/"Unsure"), joined per
 *                    (label_id, user_id) rather than stored with the comment, so it is `None` when they have no
 *                    vote on the label.
 */
case class LabelComment(
    username: String,
    comment: String,
    timeCreated: Option[OffsetDateTime],
    validation: Option[String],
    reason: Option[String]
)

// Extra data to include with validations for Expert Validate. Includes usernames and previous validators.
case class AdminValidationData(labelId: Int, username: String, previousValidations: Seq[PreviousValidation])

/** One earlier vote on a label. */
case class PreviousValidation(username: String, validation: ValidationOption)

/** The admin-set flags on the audit task a label was placed during. */
case class AuditTaskFlags(lowQuality: Boolean, incomplete: Boolean, stale: Boolean)

/**
 * One of the user's labels in a region, with what Explore needs to put it back on the canvas and the minimap.
 *
 * @param fromOutdatedImagery Whether the audit task that placed the label is flagged `outdated_imagery` (#4384): the
 *                            imagery it was placed on has since been replaced, so during a re-audit the minimap can
 *                            show it as an earlier era rather than as current work (#4945).
 */
case class ResumeLabelMetadata(
    labelData: Label,
    labelType: String,
    pointData: LabelPoint,
    panoLat: Option[Double],
    panoLng: Option[Double],
    cameraHeading: Option[Double],
    cameraPitch: Option[Double],
    panoWidth: Option[Int],
    panoHeight: Option[Int],
    fromOutdatedImagery: Boolean
)

case class LabelDataForAi(labelId: Int, labelType: LabelType, labelPoint: LabelPoint, panoData: PanoData)

case class LabelMetadataUserDash(
    labelId: Int,
    panoId: String,
    panoSource: PanoSource,
    copyright: Option[String],
    license: Option[String],
    pov: POV,
    canvasX: Int,
    canvasY: Int,
    canvasWidth: Int,
    canvasHeight: Int,
    labelType: LabelType,
    timeValidated: OffsetDateTime,
    validatorComment: Option[String]
) extends BasicLabelMetadata

// NOTE: canvas_x and canvas_y are null when the label is not visible when validation occurs.
case class LabelValidationMetadata(
    labelId: Int,
    labelType: LabelType,
    panoId: String,
    panoSource: PanoSource,
    expired: Boolean,
    imageCaptureDate: String,
    timestamp: OffsetDateTime,
    location: LatLng,
    pov: POV,
    canvasXY: LocationXY,
    canvasWidth: Int,
    canvasHeight: Int,
    severity: Option[Int],
    description: Option[String],
    streetEdgeId: Int,
    regionId: Int,
    // Which side of its street the label sits on; a NoSidewalk mission holds one label per (street, side) (#5285).
    streetSide: Option[StreetSide],
    validationInfo: LabelValidationInfo,
    tags: Seq[String],
    cameraLocation: Option[LatLng],
    aiTags: Option[Seq[String]],
    aiTagsNotPresent: Option[Seq[String]],
    aiGenerated: Boolean,
    comments: Seq[LabelComment] = Seq.empty,
    fromCurrentUser: Boolean = false,
    panoMetadata: Option[PanoViewerMetadata] = None,
    // Set when the label is the mission's training example (#1445): its reason, explained on a miss over its crop.
    goldReason: Option[ValidationReason] = None,
    goldCropUrl: Option[String] = None
) extends BasicLabelMetadata

class LabelTableDef(tag: slick.lifted.Tag) extends Table[Label](tag, "label") {
  def labelId: Rep[Int]         = column[Int]("label_id", O.PrimaryKey, O.AutoInc)
  def auditTaskId: Rep[Int]     = column[Int]("audit_task_id")
  def missionId: Rep[Int]       = column[Int]("mission_id")
  def userId: Rep[String]       = column[String]("user_id")
  def panoId: Rep[String]       = column[String]("pano_id")
  def labelType: Rep[LabelType] = column[LabelType]("label_type")
  // The enum's label as text, for the many queries that group or report by label type name.
  def labelTypeName: Rep[String] = labelType.asColumnOf[String]
  def deleted: Rep[Boolean]      = column[Boolean]("deleted", O.Default(false))
  def temporaryLabelId: Rep[Int] = column[Int]("temporary_label_id")
  // DEFAULT now() in the DB (O.Default holds a value, not an expression).
  def timeCreated: Rep[OffsetDateTime]       = column[OffsetDateTime]("time_created")
  def tutorial: Rep[Boolean]                 = column[Boolean]("tutorial", O.Default(false))
  def streetEdgeId: Rep[Int]                 = column[Int]("street_edge_id")
  def agreeCount: Rep[Int]                   = column[Int]("agree_count", O.Default(0))
  def disagreeCount: Rep[Int]                = column[Int]("disagree_count", O.Default(0))
  def unsureCount: Rep[Int]                  = column[Int]("unsure_count", O.Default(0))
  def correct: Rep[Option[Boolean]]          = column[Option[Boolean]]("correct")
  def severity: Rep[Option[Int]]             = column[Option[Int]]("severity")
  def description: Rep[Option[String]]       = column[Option[String]]("description")
  def tags: Rep[List[String]]                = column[List[String]]("tags", O.Default(List()))
  def deletedBy: Rep[Option[String]]         = column[Option[String]]("deleted_by")
  def deletedAt: Rep[Option[OffsetDateTime]] = column[Option[OffsetDateTime]]("deleted_at")
  def deletedSource: Rep[Option[UiSource]]   = column[Option[UiSource]]("deleted_source")

  def * = (labelId, auditTaskId, missionId, userId, panoId, labelType, deleted, temporaryLabelId, timeCreated, tutorial,
    streetEdgeId, agreeCount, disagreeCount, unsureCount, correct, severity, description, tags, deletedBy, deletedAt,
    deletedSource).mapTo[Label]

  /** The `deleted` flag with its provenance, which the DB CHECK makes change together. */
  def deletion = (deleted, deletedBy, deletedAt, deletedSource)

  def auditTask     = foreignKey("label_audit_task_id_fkey", auditTaskId, TableQuery[AuditTaskTableDef])(_.auditTaskId)
  def mission       = foreignKey("label_mission_id_fkey", missionId, TableQuery[MissionTableDef])(_.missionId)
  def user          = foreignKey("label_user_id_fkey", userId, TableQuery[SidewalkUserTableDef])(_.userId)
  def deletedByUser =
    foreignKey("label_deleted_by_fkey", deletedBy, TableQuery[SidewalkUserTableDef])(_.userId.?)
  def streetEdge =
    foreignKey("label_street_edge_id_fkey", streetEdgeId, TableQuery[StreetEdgeTableDef])(_.streetEdgeId)
  def panoData = foreignKey("label_pano_id_fkey", panoId, TableQuery[PanoDataTableDef])(_.panoId)
}

/** [[LabelMetadataUserDash]] while it is still part of a query; `pov` is (heading, pitch, zoom). */
case class LabelMetadataUserDashRep(
    labelId: Rep[Int],
    panoId: Rep[String],
    panoSource: Rep[PanoSource],
    copyright: Rep[Option[String]],
    license: Rep[Option[String]],
    pov: (Rep[Double], Rep[Double], Rep[Double]),
    canvasX: Rep[Int],
    canvasY: Rep[Int],
    canvasWidth: Rep[Int],
    canvasHeight: Rep[Int],
    labelType: Rep[String],
    timeValidated: Rep[OffsetDateTime],
    validatorComment: Rep[Option[String]]
)
object LabelMetadataUserDashRep {
  given Shape[FlatShapeLevel, LabelMetadataUserDashRep, LabelMetadataUserDash, LabelMetadataUserDashRep] =
    LiftedRow.shape(LabelMetadataUserDashRep.apply.tupled) {
      case (
            labelId,
            panoId,
            panoSource,
            copyright,
            license,
            (heading, pitch, zoom),
            canvasX,
            canvasY,
            canvasWidth,
            canvasHeight,
            labelType,
            timeValidated,
            validatorComment
          ) =>
        LabelMetadataUserDash(
          labelId,
          panoId,
          panoSource,
          copyright,
          license,
          POV(heading, pitch, zoom),
          canvasX,
          canvasY,
          canvasWidth,
          canvasHeight,
          LabelType.valueOf(labelType),
          timeValidated,
          validatorComment
        )
    }
}

/**
 * [[LabelForLabelMap]] while it is still part of a query, plus the street id that route filtering needs.
 *
 * `lat`/`lng` can't be unwrapped inside the query (Slick fails at runtime), so a row with a missing one throws when
 * fetched rather than silently dropping the label off the map.
 */
case class LabelForLabelMapRep(
    labelId: Rep[Int],
    streetEdgeId: Rep[Int],
    auditTaskId: Rep[Int],
    labelType: Rep[String],
    lat: Rep[Option[Double]],
    lng: Rep[Option[Double]],
    correct: Rep[Option[Boolean]],
    hasValidations: Rep[Boolean],
    hasAdminValidation: Rep[Boolean],
    aiValidation: Rep[Option[ValidationOption]],
    expired: Rep[Boolean],
    hasBackup: Rep[Boolean],
    highQualityUser: Rep[Boolean],
    severity: Rep[Option[Int]],
    tags: Rep[List[String]],
    aiGenerated: Rep[Boolean]
)
object LabelForLabelMapRep {
  given Shape[FlatShapeLevel, LabelForLabelMapRep, LabelForLabelMap, LabelForLabelMapRep] =
    LiftedRow.shape(LabelForLabelMapRep.apply.tupled) {
      case (
            labelId,
            _,
            auditTaskId,
            labelType,
            Some(lat),
            Some(lng),
            correct,
            hasValidations,
            hasAdminValidation,
            aiValidation,
            expired,
            hasBackup,
            highQualityUser,
            severity,
            tags,
            aiGenerated
          ) =>
        LabelForLabelMap(labelId, auditTaskId, labelType, lat, lng, correct, hasValidations, hasAdminValidation,
          aiValidation, expired, hasBackup, highQualityUser, severity, tags, aiGenerated)
      case (labelId, _, _, _, lat, lng, _, _, _, _, _, _, _, _, _, _) =>
        throw IllegalStateException(
          s"Label $labelId has a NULL lat ($lat) or lng ($lng); getLabelsForLabelMap must filter them out."
        )
    }
}

/**
 * [[LabelValidationMetadata]] while it is still part of a query. Related columns are grouped into tuples because Slick
 * can map at most 22 fields; the shape below names what is in each group.
 */
case class LabelValidationMetadataRep(
    labelId: Rep[Int],
    labelType: Rep[String],
    panoId: Rep[String],
    panoSource: Rep[PanoSource],
    expired: Rep[Boolean],
    imageCaptureDate: Rep[String],
    timestamp: Rep[OffsetDateTime],
    location: (Rep[Option[Double]], Rep[Option[Double]]),
    pov: (Rep[Double], Rep[Double], Rep[Double]),
    canvas: (Rep[Int], Rep[Int], Rep[Int], Rep[Int]),
    severity: Rep[Option[Int]],
    description: Rep[Option[String]],
    street: (Rep[Int], Rep[Int], Rep[Option[StreetSide]]),
    validationInfo: (
        Rep[Int],
        Rep[Int],
        Rep[Int],
        Rep[Option[Boolean]],
        Rep[Option[ValidationOption]],
        Rep[Option[ValidationOption]]
    ),
    tags: Rep[List[String]],
    cameraLocation: (Rep[Option[Double]], Rep[Option[Double]]),
    aiTags: Rep[Option[List[String]]],
    aiTagsNotPresent: Rep[Option[List[String]]],
    aiGenerated: Rep[Boolean],
    comments: Rep[Option[String]],
    fromCurrentUser: Rep[Boolean],
    pano: (
        Rep[Option[Int]],
        Rep[Option[Int]],
        Rep[Option[Int]],
        Rep[Option[Int]],
        Rep[Option[Double]],
        Rep[Option[Double]],
        Rep[Option[Double]],
        Rep[Option[String]],
        Rep[Option[String]],
        Rep[Option[String]]
    )
)
object LabelValidationMetadataRep {
  given Shape[FlatShapeLevel, LabelValidationMetadataRep, LabelValidationMetadata, LabelValidationMetadataRep] =
    LiftedRow.shape(LabelValidationMetadataRep.apply.tupled) {
      case (
            labelId,
            labelType,
            panoId,
            panoSource,
            expired,
            imageCaptureDate,
            timestamp,
            (lat, lng),
            (heading, pitch, zoom),
            (canvasX, canvasY, canvasWidth, canvasHeight),
            severity,
            description,
            (streetEdgeId, regionId, streetSide),
            (agreeCount, disagreeCount, unsureCount, correct, userValidation, aiValidation),
            tags,
            (cameraLat, cameraLng),
            aiTags,
            aiTagsNotPresent,
            aiGenerated,
            comments,
            fromCurrentUser,
            (panoWidth, panoHeight, tileWidth, tileHeight, cameraHeading, cameraPitch, cameraRoll, copyright, license,
              address)
          ) =>
        LabelValidationMetadata(
          labelId = labelId,
          labelType = LabelType.valueOf(labelType),
          panoId = panoId,
          panoSource = panoSource,
          expired = expired,
          imageCaptureDate = imageCaptureDate,
          timestamp = timestamp,
          location = LatLng(lat.get, lng.get),
          pov = POV(heading, pitch, zoom),
          canvasXY = LocationXY(canvasX, canvasY),
          canvasWidth = canvasWidth,
          canvasHeight = canvasHeight,
          severity = severity,
          description = description,
          streetEdgeId = streetEdgeId,
          regionId = regionId,
          streetSide = streetSide,
          validationInfo =
            LabelValidationInfo(agreeCount, disagreeCount, unsureCount, correct, userValidation, aiValidation),
          tags = tags,
          cameraLocation = (cameraLat, cameraLng) match {
            case (Some(lat), Some(lng)) => Some(LatLng(lat, lng))
            case _                      => None
          },
          aiTags = aiTags,
          aiTagsNotPresent = aiTagsNotPresent,
          aiGenerated = aiGenerated,
          comments = comments.map(LabelTable.parseCommentsJson).getOrElse(Seq.empty),
          fromCurrentUser = fromCurrentUser,
          panoMetadata = Some(
            PanoViewerMetadata(panoWidth, panoHeight, tileWidth, tileHeight, cameraHeading, cameraPitch, cameraRoll,
              copyright, license, address)
          )
        )
    }
}

/** [[NoSidewalkFaceEvidence]] while it is still part of a query. */
case class NoSidewalkFaceEvidenceRep(
    streetEdgeId: Rep[Int],
    streetSide: Rep[Option[StreetSide]],
    labelerCount: Rep[Int],
    support: Rep[Int],
    labelCount: Rep[Int]
)
object NoSidewalkFaceEvidenceRep {
  given Shape[FlatShapeLevel, NoSidewalkFaceEvidenceRep, NoSidewalkFaceEvidence, NoSidewalkFaceEvidenceRep] =
    LiftedRow.shape(NoSidewalkFaceEvidenceRep.apply.tupled) {
      case (streetEdgeId, streetSide, labelerCount, support, labelCount) =>
        val side = streetSide.getOrElse(
          throw IllegalStateException(
            s"NoSidewalk face on street $streetEdgeId has no side; unsided labels must be filtered out."
          )
        )
        NoSidewalkFaceEvidence(streetEdgeId, side, labelerCount, support, labelCount)
    }
}

/** One row of the admin Activity stream. */
case class RecentLabel(labelId: Int, labelType: String, username: String, timeCreated: OffsetDateTime)

/** How many labels of one type a user has placed. */
case class UserLabelTypeCount(userId: String, labelType: String, count: Int)

/** How many labels a user has placed at one severity rating. */
case class UserSeverityCount(userId: String, severity: Option[Int], count: Int)

/** A user's label count and when they placed their most recent one. */
case class UserLabelCount(userId: String, count: Int, latest: Option[OffsetDateTime])

/**
 * Label counts for one label type, from either the AI or every human labeler.
 *
 * @param validated How many have a validation verdict (`correct` set).
 * @param correct   How many were judged correct.
 */
case class LabelStatsByAuthorRole(isAi: Boolean, labelType: String, total: Int, validated: Int, correct: Int)

/** How many labels the AI (or humans) placed at one severity rating. */
case class SeverityCountByAuthorRole(isAi: Boolean, severity: Option[Int], count: Int)

/** How many labels of one type carry a tag at one severity rating. */
case class TagSeverityCountRow(labelType: String, tag: String, severity: Option[Int], count: Int)

/** Which street, and which side of it, a label sits on. */
case class LabelFace(labelId: Int, streetEdgeId: Int, streetSide: Option[StreetSide])

/** The pano and camera angle a label was placed from, for building its preview image. */
case class LabelPanoMetadata(
    labelId: Int,
    panoId: String,
    panoSource: PanoSource,
    heading: Double,
    pitch: Double,
    zoom: Double,
    canvasWidth: Int,
    canvasHeight: Int
)

/**
 * Companion object with constants and types that are shared throughout codebase.
 */
object LabelTable {

  /**
   * Whether a `label` row counts toward its labeler's accuracy (#3591). A deleted label counts only when it was deleted
   * outside Explore (where the user never saw a verdict) and judged incorrect, so deleting can never raise accuracy.
   */
  val countsTowardAccuracySql: String =
    "(NOT label.deleted OR (label.deleted_source <> 'Explore' AND label.correct = FALSE))"

  /** [[countsTowardAccuracySql]] for Slick queries. */
  def countsTowardAccuracy(label: LabelTableDef): Rep[Boolean] =
    !label.deleted ||
      (label.deletedSource.map(_ =!= UiSource.Explore).getOrElse(false) && !label.correct.getOrElse(true))

  // Ordered list of (columnPrefix, labelTypeName) groups used by the validation-stats portion of
  // getOverallStatsForApi and its result parser (projectSidewalkStatsConverter). "overall" applies no label_type
  // filter (i.e., all types). ORDER MATTERS: the SQL emits columns in this order and the parser reads them in the same
  // order, so the two stay in lockstep.
  val validationStatLabelTypes: Seq[(String, String)] = Seq(
    "overall"    -> "Overall",
    "ramp"       -> LabelType.CurbRamp.name,
    "noramp"     -> LabelType.NoCurbRamp.name,
    "obs"        -> LabelType.Obstacle.name,
    "surf"       -> LabelType.SurfaceProblem.name,
    "nosidewalk" -> LabelType.NoSidewalk.name,
    "crswlk"     -> LabelType.Crosswalk.name,
    "signal"     -> LabelType.Signal.name,
    "occlusion"  -> LabelType.Occlusion.name,
    "other"      -> LabelType.Other.name
  )

  // Ordered list of (columnPrefix, SQL role filter) for the three validation-vote sources: combined (all votes),
  // human (non-AI votes), and ai (AI votes). ORDER MATTERS (see validationStatLabelTypes).
  val validationStatSources: Seq[(String, String)] = Seq(
    "comb"  -> "TRUE",
    "human" -> "user_role.role <> 'AI'",
    "ai"    -> "user_role.role = 'AI'"
  )

  // The types the AI validates, each broken out in getOverallStatsForApi's AI stats. ORDER MATTERS (see
  // validationStatLabelTypes).
  val aiStatLabelTypes: Seq[LabelType] = LabelType.ordered.filter(LabelType.aiLabelTypes.contains)

  /**
   * Builds the `WHERE` fragment for the Raw Labels API's `tags` filter.
   *
   * Every entry contributes to the set of tags that narrows one or more label types, and a label is kept when it
   * carries any tag from the set that applies to *its* type:
   *
   *   - an unscoped entry applies to every label type;
   *   - an entry scoped to a type (`CurbRamp:narrow`) applies only to that type;
   *   - a type that ends up with an empty applicable set is not narrowed at all.
   *
   * That last rule is what lets the LabelMap's download reproduce what the map shows: the sidebar narrows each label
   * type by its own tag pills and leaves the untagged types alone, so scoping a tag to `CurbRamp` must not drop every
   * `Obstacle` (#4095). With no scoped entries the clause reduces to a flat OR over the tags, which is the behavior
   * unscoped callers have always had.
   *
   * @param tags Parsed tag filters; must be non-empty.
   * @return A parenthesized SQL condition over `label.tags` and `label.label_type`.
   */
  def tagWhereClause(tags: Seq[TagFilterForApi]): SQLActionBuilder = {
    // `&&` is true when the label shares at least one tag with the list.
    def anyOf(tagsToMatch: Seq[String]): SQLActionBuilder = sql"label.tags && ${tagsToMatch.distinct}::text[]"

    val unscopedTags: Seq[String]            = tags.collect { case TagFilterForApi(None, tag) => tag }
    val scopedTags: Map[String, Seq[String]] = tags
      .collect { case TagFilterForApi(Some(labelType), tag) =>
        labelType -> tag
      }
      .groupMap { case (labelType, _) => labelType } { case (_, tag) => tag }

    // Sorted so the emitted SQL is deterministic regardless of the order the caller listed the entries in.
    val scopedConditions: Seq[SQLActionBuilder] =
      scopedTags.toSeq.sortBy { case (labelType, _) => labelType }.map { case (labelType, tagsForType) =>
        sql"(label.label_type = $labelType::label_type AND ".concat(anyOf(tagsForType ++ unscopedTags)).concat(sql")")
      }

    val otherTypesCondition: SQLActionBuilder = if (scopedTags.isEmpty) {
      anyOf(unscopedTags)
    } else {
      val notScoped = sql"label.label_type <> ALL(${SqlFragments.enumList(scopedTags.keys.toSeq.sorted)}::label_type[])"
      // No unscoped tags means the types nobody scoped are left unnarrowed, so they pass on type alone.
      if (unscopedTags.isEmpty) notScoped
      else sql"(".concat(notScoped).concat(sql" AND ").concat(anyOf(unscopedTags)).concat(sql")")
    }

    sql"(".concat(SqlFragments.join(scopedConditions :+ otherTypesCondition, " OR ")).concat(sql")")
  }

  /**
   * Parses the label_comments_agg view's JSON into LabelComment objects — the single Scala-side reader of that wire
   * shape, used by both Gallery and getRecentLabelsMetadata.
   */
  private[label] def parseCommentsJson(json: String): Seq[LabelComment] = {
    play.api.libs.json.Json.parse(json).as[Seq[play.api.libs.json.JsObject]].map { obj =>
      LabelComment(
        (obj \ "username").as[String],
        (obj \ "comment").as[String],
        (obj \ "time_created").asOpt[OffsetDateTime],
        (obj \ "validation").asOpt[String],
        (obj \ "reason").asOpt[String]
      )
    }
  }

  /**
   * Parses one label's comment aggregate from getLabelDataWithFilters. Keyed by `user_id` rather than the `username`
   * the label card shows, so it is its own reader and user_ids never reach the card's payload. Postgres renders a
   * timestamptz in the session's time zone, so the time is moved to UTC to match the label's own `time_created`.
   *
   * @param json One label's `comments` aggregate.
   * @return The label's comments, oldest first.
   */
  private[label] def parseCommentsForApiJson(json: String): Seq[LabelCommentForApi] = {
    play.api.libs.json.Json.parse(json).as[Seq[play.api.libs.json.JsObject]].map { obj =>
      LabelCommentForApi(
        (obj \ "user_id").as[String],
        (obj \ "comment").as[String],
        (obj \ "reason").asOpt[String],
        (obj \ "validation").asOpt[String],
        (obj \ "time_created").as[OffsetDateTime].withOffsetSameInstant(ZoneOffset.UTC)
      )
    }
  }

  /** @return The votes in one label's `validations` aggregate, each as the Raw Labels API reports it. */
  private def parseValidationsJson(json: String): Seq[LabelValidationSummaryForApi] = {
    play.api.libs.json.Json.parse(json).as[Seq[play.api.libs.json.JsObject]].map { obj =>
      LabelValidationSummaryForApi(
        (obj \ "user_id").as[String],
        (obj \ "result").as[String],
        ValidatorType.fromIsAi((obj \ "is_ai").as[Boolean])
      )
    }
  }

  private def nextUtcTimeOption(r: PositionedResult): Option[OffsetDateTime] =
    r.nextTimestampOption().map(timestamp => OffsetDateTime.ofInstant(timestamp.toInstant, ZoneOffset.UTC))

  /**
   * Reads all four `label_ai_info` columns even when the label has no row, so the columns after them stay in step.
   *
   * @return The model that placed the label, or None for a label with none on record.
   */
  private def readAiLabel(r: PositionedResult): Option[AiLabelForApi] = {
    val modelId      = r.nextStringOption()
    val trainingDate = nextUtcTimeOption(r)
    val confidence   = r.nextDoubleOption()
    val apiVersion   = r.nextStringOption()
    for {
      id      <- modelId
      date    <- trainingDate
      score   <- confidence
      version <- apiVersion
    } yield AiLabelForApi(id, date, score, version)
  }

  /**
   * Reads all twelve `label_ai_assessment` columns, as [[readAiLabel]] does its four.
   *
   * @return The AI validator's assessment, or None for a label it has not assessed as its current type.
   */
  private def readAiAssessment(r: PositionedResult): Option[AiAssessmentForApi] = {
    val result                = r.nextStringOption()
    val confidence            = r.nextDoubleOption()
    val accuracy              = r.nextDoubleOption()
    val validatorModelId      = r.nextStringOption()
    val validatorTrainingDate = nextUtcTimeOption(r)
    val validatorRevision     = r.nextStringOption()
    val taggerModelId         = r.nextStringOption()
    val taggerTrainingDate    = nextUtcTimeOption(r)
    val taggerRevision        = r.nextStringOption()
    val tagsConfidence        = r.nextStringOption().map(play.api.libs.json.Json.parse(_).as[Seq[AiTagConfidence]])
    val apiVersion            = r.nextStringOption()
    val assessedAt            = nextUtcTimeOption(r)
    for {
      validationResult <- result
      score            <- confidence
      estimate         <- accuracy
      modelId          <- validatorModelId
      trainingDate     <- validatorTrainingDate
      version          <- apiVersion
      time             <- assessedAt
    } yield AiAssessmentForApi(validationResult, score, estimate, modelId, trainingDate, validatorRevision,
      taggerModelId, taggerTrainingDate, taggerRevision, tagsConfidence, version, time)
  }

  /**
   * Implicit converter from SQL results to LabelDataForApi objects.
   */
  given labelDataConverter: GetResult[LabelDataForApi] = { r =>
    LabelDataForApi(
      labelId = r.nextInt(),
      userId = r.nextString(),
      panoId = r.nextString(),
      panoSource = PanoSource.withName(r.nextString()),
      labelType = r.nextString(),
      severity = r.nextIntOption(),
      tags = r.nextStringArray().toList,
      description = r.nextStringOption(),
      timeCreated = {
        val timestamp = r.nextTimestamp()
        if (timestamp != null) {
          OffsetDateTime.ofInstant(timestamp.toInstant, ZoneOffset.UTC)
        } else {
          // Use current time as a fallback
          OffsetDateTime.now(ZoneOffset.UTC)
        }
      },
      highQualityUser = r.nextBoolean(),
      streetEdgeId = r.nextInt(),
      osmWayId = r.nextLong(),
      regionId = r.nextInt(),
      regionName = r.nextString(),
      streetSide = r.nextStringOption().flatMap(StreetSide.withNameOption),
      centerlineOffsetM = r.nextDoubleOption(),
      correct = r.nextBooleanOption(),
      agreeCount = r.nextInt(),
      disagreeCount = r.nextInt(),
      unsureCount = r.nextInt(),
      validations = r.nextStringOption().map(parseValidationsJson).getOrElse(Seq.empty),
      comments = r.nextStringOption().map(parseCommentsForApiJson).getOrElse(Seq.empty),
      aiPlaced = r.nextBoolean(),
      aiLabel = readAiLabel(r),
      aiAssessment = readAiAssessment(r),
      auditTaskId = r.nextIntOption(),
      missionId = r.nextIntOption(),
      imageCaptureDate = r.nextStringOption(),
      heading = r.nextDoubleOption(),
      pitch = r.nextDoubleOption(),
      zoom = r.nextDoubleOption(),
      canvasX = r.nextIntOption(),
      canvasY = r.nextIntOption(),
      canvasWidth = r.nextIntOption(),
      canvasHeight = r.nextIntOption(),
      panoX = r.nextIntOption(),
      panoY = r.nextIntOption(),
      panoWidth = r.nextIntOption(),
      panoHeight = r.nextIntOption(),
      cameraHeading = r.nextDoubleOption(),
      cameraPitch = r.nextDoubleOption(),
      cameraRoll = r.nextDoubleOption(),
      latitude = r.nextDouble(),
      longitude = r.nextDouble()
    )
  }
}

@ImplementedBy(classOf[LabelTable])
trait LabelTableRepository {}

@Singleton
class LabelTable @Inject() (protected val dbConfigProvider: DatabaseConfigProvider, streetEdgeTable: StreetEdgeTable)(
    using ec: ExecutionContext
) extends LabelTableRepository
    with HasDatabaseConfigProvider[MyPostgresProfile] {

  val gf: GeometryFactory = JTSFactoryFinder.getGeometryFactory

  /**
   * Slick mapping for the label_comments_agg VIEW, which pre-aggregates validation comments per label via json_agg.
   * Each row contains a label_id and a JSON array string of comment objects, as parseCommentsJson reads them.
   */
  private class LabelCommentsAggTableDef(tag: Tag) extends Table[(Int, Option[String])](tag, "label_comments_agg") {
    def labelId: Rep[Int]             = column[Int]("label_id")
    def comments: Rep[Option[String]] = column[Option[String]]("comments")
    def *                             = (labelId, comments)
  }
  private val commentsAggregated = TableQuery[LabelCommentsAggTableDef]

  val labelsUnfiltered       = TableQuery[LabelTableDef]
  val auditTasks             = TableQuery[AuditTaskTableDef]
  val panoData               = TableQuery[PanoDataTableDef]
  val labelPoints            = TableQuery[LabelPointTableDef]
  val labelCrops             = TableQuery[LabelCropTableDef]
  val labelValidations       = TableQuery[LabelValidationTableDef]
  val labelAiAssessments     = TableQuery[LabelAiAssessmentTableDef]
  val labelAiFailures        = TableQuery[LabelAiFailureTableDef]
  val missions               = TableQuery[MissionTableDef]
  val usersUnfiltered        = TableQuery[SidewalkUserTableDef]
  val userStats              = TableQuery[UserStatTableDef]
  val userRoles              = TableQuery[UserRoleTableDef]
  val userTeams              = TableQuery[UserTeamTableDef]
  val configTable            = TableQuery[ConfigTableDef]
  val streetEdgeRegions      = TableQuery[StreetEdgeRegionTableDef]
  val routeStreets           = TableQuery[RouteStreetTableDef]
  val validationTaskComments = TableQuery[ValidationTaskCommentTableDef]
  val mistakeResponses       = TableQuery[MistakeResponseTableDef]
  val goldExamples           = TableQuery[GoldExampleTableDef]
  val goldExampleResponses   = TableQuery[GoldExampleResponseTableDef]
  val labelEdits             = TableQuery[LabelEditTableDef]

  // Note that we are assuming only a single AI assessment and validation per label.
  val aiData        = labelAiAssessments.joinLeft(labelValidations).on(_.labelValidationId === _.labelValidationId)
  val aiValidations = aiData.map { case (_, validation) => validation }

  /**
   * Whether an AI assessment still speaks to the label: the AI was asked about one type, so an assessment of a type
   * the label has since lost says nothing about it now (#3671).
   */
  private def aiAssessmentIsCurrent(l: LabelTableDef, assessment: LabelAiAssessmentTableDef): Rep[Boolean] =
    assessment.labelType === l.labelType

  val usersWithoutExcluded = usersUnfiltered
    .join(userStats)
    .on(_.userId === _.userId)
    .filterNot { case (_, userStat) => userStat.excluded }
    .map { case (user, _) => user }

  val tutorialStreetId: Query[Rep[Int], Int, Seq] = configTable.map(_.tutorialStreetEdgeID)

  /**
   * Validations cast on each street's labels, for the AccessScore Spotlight's street tie-break (#5215).
   *
   * Sums the cached per-label vote counters rather than joining `label_validation`, so this stays one pass over
   * `label` at city scale. A street with no labels, or none anybody has voted on, is simply absent from the map.
   *
   * @return `street_edge_id -> total agree + disagree + unsure votes` over the labels that count everywhere else
   *         (not deleted, not the tutorial, not from an excluded contributor).
   */
  def validationCountsByStreet: DBIO[Map[Int, Int]] = {
    labels
      .groupBy(_.streetEdgeId)
      .map { case (streetEdgeId, group) =>
        (streetEdgeId, group.map(l => l.agreeCount + l.disagreeCount + l.unsureCount).sum)
      }
      .result
      .map(_.map { case (streetEdgeId, votes) => streetEdgeId -> votes.getOrElse(0) }.toMap)
  }

  // This subquery gets the most commonly accessed set of labels. It removes labels that have been deleted, labels from
  // the tutorial, and labels from users where `excluded=TRUE` in the `user_stat` table. The first version also includes
  // the joined tables, bc doing an additional join with the same table in the future can drastically slow queries.
  val labelsWithAuditTasksAndUserStats = labelsUnfiltered
    .join(auditTasks)
    .on(_.auditTaskId === _.auditTaskId)
    .join(userStats)
    .on { case ((_, _at), _us) => _at.userId === _us.userId }
    .filterNot { case ((_l, _), _) => _l.streetEdgeId in tutorialStreetId }
    .filterNot { case ((_, _at), _) => _at.streetEdgeId in tutorialStreetId }
    .filterNot { case ((_l, _at), _us) => _l.deleted || _l.tutorial || _us.excluded }
    .map { case ((_l, _at), _us) => (_l, _at, _us) }
  val labels = labelsWithAuditTasksAndUserStats.map { case (_l, _, _) => _l }

  // Subquery for labels without deleted or tutorial ones, but includes "excluded" users. You might need to include
  // these users if you're displaying a page for one of those users (like the user dashboard).
  val labelsWithExcludedUsers = labelsUnfiltered
    .join(auditTasks)
    .on(_.auditTaskId === _.auditTaskId)
    .filterNot { case (_l, _) => _l.streetEdgeId in tutorialStreetId }
    .filterNot { case (_, _at) => _at.streetEdgeId in tutorialStreetId }
    .filterNot { case (_l, _at) => _l.deleted || _l.tutorial }
    .map { case (_l, _) => _l }

  /** Slick twin of [[FilteredTables.accuracyLabels]]. */
  val labelsForAccuracy = labelsUnfiltered
    .join(auditTasks)
    .on(_.auditTaskId === _.auditTaskId)
    .filterNot { case (_l, _) => _l.streetEdgeId in tutorialStreetId }
    .filterNot { case (_, _at) => _at.streetEdgeId in tutorialStreetId }
    .filter { case (_l, _) => !_l.tutorial && LabelTable.countsTowardAccuracy(_l) }
    .map { case (_l, _) => _l }

  // Every non-deleted label, tutorial and excluded users' included. For looking one up by id, never for counting.
  val labelsWithTutorialAndExcludedUsers = labelsUnfiltered.filter(_.deleted === false)

  given labelMetadataConverter: GetResult[LabelMetadata] = { r =>
    LabelMetadata(
      r.nextInt(),
      r.nextString(),
      r.nextBoolean(),
      r.nextString(),
      POV(r.nextDouble(), r.nextDouble(), r.nextDouble()),
      LocationXY(r.nextInt(), r.nextInt()),
      r.nextInt(), // canvasWidth
      r.nextInt(), // canvasHeight
      r.nextInt(),
      r.nextInt(),
      r.nextInt(),
      r.nextString(),
      r.nextString(),
      OffsetDateTime.ofInstant(r.nextTimestamp().toInstant, ZoneOffset.UTC),
      LabelType.valueOf(r.nextString()),
      r.nextIntOption(),
      r.nextStringOption(),
      r.nextStringOption().map(ValidationOption.withName), // userValidation
      r.nextStringOption().map(ValidationOption.withName), // aiValidation
      Map("agree" -> r.nextInt(), "disagree" -> r.nextInt(), "unsure" -> r.nextInt()),
      r.nextStringArray().toList,
      AuditTaskFlags(r.nextBoolean(), r.nextBoolean(), r.nextBoolean()),
      r.nextStringOption().map(LabelTable.parseCommentsJson).getOrElse(Seq.empty),
      (r.nextDoubleOption(), r.nextDoubleOption()) match {
        case (Some(lat), Some(lng)) => Some(LatLng(lat, lng))
        case _                      => None
      },
      (r.nextDoubleOption(), r.nextDoubleOption()) match {
        case (Some(lat), Some(lng)) => Some(LatLng(lat, lng))
        case _                      => None
      },
      r.nextBoolean(),
      r.nextBoolean(),
      r.nextBoolean(),
      Some(
        PanoViewerMetadata(
          r.nextIntOption(),    // width
          r.nextIntOption(),    // height
          r.nextIntOption(),    // tileWidth
          r.nextIntOption(),    // tileHeight
          r.nextDoubleOption(), // cameraHeading
          r.nextDoubleOption(), // cameraPitch
          r.nextDoubleOption(), // cameraRoll
          r.nextStringOption(), // copyright
          r.nextStringOption(), // license
          r.nextStringOption()  // address
        )
      ),
      PanoSource.withName(r.nextString()),
      r.nextBoolean(),
      r.nextStringOption()
    )
  }

  given projectSidewalkStatsConverter: GetResult[ProjectSidewalkStats] = { r =>
    // Read the leading scalar columns into locals (rather than inline constructor args) so we can derive
    // kmExploredSingleUser. Reads must stay in SELECT order; GetResult is positional. km_explored_no_overlap counts
    // streets with ≥1 completed audit and km_explored_multiple_users counts streets with ≥2 distinct auditors, so
    // single-user = no_overlap − multiple_users by construction.
    val launchDate                = r.nextString()
    val avgTimestampLast100Labels = r.nextOffsetDateTimeOption()
    val kmExplored                = r.nextDouble()
    val kmExploreNoOverlap        = r.nextDouble()
    val kmExploredMultipleUsers   = r.nextDouble()
    val kmExploredSingleUser      = kmExploreNoOverlap - kmExploredMultipleUsers
    val kmMapped                  = r.nextDouble()
    val kmNeedsReaudit            = r.nextDouble()
    val kmOpen                    = r.nextDouble()
    val kmNoImagery               = r.nextDouble()
    val kmClosed                  = r.nextDouble()
    val kmDisabled                = r.nextDouble()
    ProjectSidewalkStats(
      launchDate,
      avgTimestampLast100Labels,
      kmExplored,
      kmExploreNoOverlap,
      kmExploredMultipleUsers,
      kmExploredSingleUser,
      kmMapped,
      kmNeedsReaudit,
      kmOpen,
      kmNoImagery,
      kmClosed,
      kmDisabled,
      r.nextInt(),
      r.nextInt(),
      r.nextInt(),
      r.nextInt(),
      r.nextInt(),
      r.nextInt(),
      r.nextInt(),
      r.nextInt(),
      r.nextInt(),
      r.nextInt(),
      r.nextOffsetDateTimeOption(),
      r.nextDurationOption(),
      r.nextDurationOption(),
      r.nextDurationOption(),
      // Read by position, so this must follow the column order getOverallStatsForApi writes.
      LabelType.ordered.map { lt =>
        lt.name -> LabelSevStats(r.nextInt(), r.nextIntOption(), r.nextDoubleOption(), r.nextDoubleOption())
      }.toMap, {
        // Read the combined/human/ai validation breakdowns in the exact order getOverallStatsForApi emits them: for
        // each source, the total validation count followed by one LabelAccuracy per validationStatLabelTypes entry.
        // Seq.map is strict and left-to-right, so this reads columns positionally in sync with the SELECT.
        def readSource(): ValidationSourceStats =
          ValidationSourceStats(
            r.nextInt(),
            validationStatLabelTypes.map { case (_, labelType) =>
              labelType -> LabelAccuracy(r.nextInt(), r.nextInt(), r.nextInt(), r.nextDoubleOption(), r.nextInt())
            }.toMap
          )
        // validationStatSources order is (comb, human, ai); read in that exact order.
        val combined = readSource()
        val human    = readSource()
        val ai       = readSource()
        ValidationStats(combined, human, ai)
      },
      // Read by position, so this must follow the column order getOverallStatsForApi writes.
      ("Overall" +: aiStatLabelTypes.map(_.name)).map { group =>
        group -> Map(
          "human_majority_vote" -> AiConcurrence(r.nextInt(), r.nextInt(), r.nextInt(), r.nextInt()),
          "admin_majority_vote" -> AiConcurrence(r.nextInt(), r.nextInt(), r.nextInt(), r.nextInt())
        )
      }.toMap
    )
  }

  def find(labelId: Int): DBIO[Option[Label]] = {
    labelsUnfiltered.filter(_.labelId === labelId).result.headOption
  }

  /**
   * Find a label based on temp_label_id and user_id.
   */
  def find(tempLabelId: Int, userId: String): DBIO[Option[Label]] = {
    labelsUnfiltered.filter(l => l.temporaryLabelId === tempLabelId && l.userId === userId).result.headOption
  }

  /**
   * Count number of labels of each label type in the specific time range. Includes an entry for all labels across type.
   * @param timeInterval can be "today" or "week". If anything else, defaults to "all_time".
   */
  def countLabelsByType(timeInterval: TimeInterval = TimeInterval.AllTime): DBIO[Seq[LabelCount]] = {
    val labelsInTimeInterval = TimeInterval.start(timeInterval).fold(labels)(s => labels.filter(_.timeCreated >= s))

    labelsInTimeInterval
      .groupBy(_.labelType)
      .map { case (labelType, rows) => (labelType.asColumnOf[String], rows.length) }
      .result
      .map { labelCounts =>
        val countByTypeName: Map[String, Int] = labelCounts.toMap

        // Put data into LabelCount objects, and add an entry for any nonexistent label types with count=0.
        val countsByType: Seq[LabelCount] = LabelType.names.map { labelType =>
          LabelCount(countByTypeName.getOrElse(labelType, 0), timeInterval, labelType)
        }

        // Create an "All" entry that sums all the counts.
        countsByType ++ Seq(LabelCount(countByTypeName.values.sum, timeInterval, "All"))
      }
  }

  /** @return Each user's label count as [[countLabelsFromUser]] counts it, so admins see the user's own number. */
  def countLabelsByUser: DBIO[Seq[(String, Int)]] = {
    labelsWithExcludedUsers.groupBy(_.userId).map { case (_userId, rows) => (_userId, rows.length) }.result
  }

  /**
   * Counts labels that have not yet received a single validation (agree/disagree/unsure all zero), for the admin
   * Overview's "needs attention" panel. Uses the standard `labels` base, so it counts real, non-excluded labels.
   *
   * @return Number of labels awaiting their first validation.
   */
  def countLabelsAwaitingValidation: DBIO[Int] = {
    labels
      .filter(label => label.agreeCount === 0 && label.disagreeCount === 0 && label.unsureCount === 0)
      .length
      .result
  }

  /**
   * Per-user label counts scoped to the given users (cheap version of `countLabelsByUser` for a small batch). Uses the
   * same label base as `countLabelsByUser` so the totals agree with the rest of the admin pages.
   *
   * @param userIds User ids to count for.
   * @return Per user with any labels: (userId, labelCount). Users with none are absent.
   */
  def countLabelsForUsers(userIds: Seq[String]): DBIO[Seq[(String, Int)]] = {
    labelsWithExcludedUsers
      .filter(_.userId inSet userIds)
      .groupBy(_.userId)
      .map { case (_userId, rows) => (_userId, rows.length) }
      .result
  }

  /**
   * Returns the number of labels submitted by the given user.
   * @param userId ID of user whose labels we're counting
   * @return A number of labels submitted by the user
   */
  def countLabelsFromUser(userId: String): DBIO[Int] = {
    labelsWithExcludedUsers.filter(_.userId === userId).length.result
  }

  /**
   * Counts labels the way [[countLabelsFromUser]] does -- an excluded user's own work still counted -- so a member row
   * on the admin team page reads the same as that member's own dashboard (#5381).
   *
   * @param userIds The users to count for.
   * @return One entry per user who has placed a label.
   */
  def countLabelsAndLatestByUsers(userIds: Seq[String]): DBIO[Seq[UserLabelCount]] = {
    labelsWithExcludedUsers
      .filter(_.userId inSet userIds)
      .groupBy(_.userId)
      .map { case (_userId, rows) => (_userId, rows.length, rows.map(_.timeCreated).max).mapTo[UserLabelCount] }
      .result
  }

  /**
   * Counts all non-deleted, non-tutorial labels in the given region across all (non-excluded) users.
   * @param regionId ID of the region whose labels we're counting
   */
  def countLabelsInRegion(regionId: Int): DBIO[Int] = {
    labels
      .join(streetEdgeRegions)
      .on(_.streetEdgeId === _.streetEdgeId)
      .filter { case (_, streetEdgeRegion) => streetEdgeRegion.regionId === regionId }
      .length
      .result
  }

  /**
   * Lightweight feed of the most recently placed labels, for the admin Activity stream.
   *
   * Excludes AI-placed labels (role "AI") so the stream reads as people's activity; deleted/tutorial/excluded-user
   * labels are already excluded by the `labels` subquery. Returns just what the feed renders, not full metadata.
   *
   * @param n Number of labels to retrieve.
   * @return The labels, most recent first.
   */
  def getRecentLabels(n: Int): DBIO[Seq[RecentLabel]] = {
    (for {
      _label    <- labels
      _user     <- usersUnfiltered if _label.userId === _user.userId
      _userRole <- userRoles if _user.userId === _userRole.userId && _userRole.role =!= Role.Ai
    } yield (_label, _user))
      .sortBy { case (_label, _) => _label.timeCreated.desc }
      .take(n)
      .map { case (_label, _user) =>
        (_label.labelId, _label.labelTypeName, _user.username, _label.timeCreated).mapTo[RecentLabel]
      }
      .result
  }

  /**
   * Label counts broken down by label type for a single street (#5258).
   *
   * Uses the `labels` subquery, so deleted/tutorial/excluded-user labels are already excluded -- the same population
   * the map and the Gallery report, so the street's card can't claim labels the rest of the site won't show.
   *
   * @param streetEdgeId The street to break down.
   * @return DBIO[Seq[(labelType, count)]], for the label types actually present on the street.
   */
  def getLabelTypeCountsForStreet(streetEdgeId: Int): DBIO[Seq[(String, Int)]] = {
    labels
      .filter(_.streetEdgeId === streetEdgeId)
      .groupBy(_.labelTypeName)
      .map { case (labelType, group) => (labelType, group.length) }
      .result
  }

  /**
   * Per-user label counts broken down by label type, for the given users (the Contributors leaderboard's top labelers).
   *
   * Scoped to a small set of user ids so it stays cheap. Uses the `labels` subquery, so deleted/tutorial/excluded-user
   * labels are already excluded.
   *
   * @param userIds The users to break down.
   * @return One row per (user, label type) pair that has labels.
   */
  def getLabelTypeCountsForUsers(userIds: Seq[String]): DBIO[Seq[UserLabelTypeCount]] = {
    (for {
      _label <- labels if _label.userId inSet userIds
    } yield (_label.userId, _label.labelTypeName))
      .groupBy(x => x)
      .map { case ((userId, labelType), group) => (userId, labelType, group.length).mapTo[UserLabelTypeCount] }
      .result
  }

  /**
   * Per-user counts of labels at each severity rating, for the given users (the Contributors leaderboard's top
   * labelers). Labels with no severity are excluded.
   *
   * @param userIds The users to break down.
   * @return One row per (user, severity) pair that has labels.
   */
  def getSeverityCountsForUsers(userIds: Seq[String]): DBIO[Seq[UserSeverityCount]] = {
    (for {
      _label <- labels if (_label.userId inSet userIds) && _label.severity.isDefined
    } yield (_label.userId, _label.severity))
      .groupBy(x => x)
      .map { case ((userId, severity), group) => (userId, severity, group.length).mapTo[UserSeverityCount] }
      .result
  }

  /**
   * Per-label-type label counts split by whether the author is the AI user, for the Humans-vs-AI dashboard's labeler
   * lens. For each (isAi, labelType) returns the total placed, how many have a validation verdict (`correct` set),
   * and how many were judged correct — so the page can compare AI's acceptance rate against humans' per type.
   *
   * Built on `labelsWithExcludedUsers` rather than `labels` on purpose: that base does not inner-join `user_stat`, so
   * AI-placed labels (whose AI user may have no `user_stat` row) are counted instead of silently dropped. The tradeoff
   * is that excluded human users' labels are included; for an aggregate human-vs-AI split that is acceptable.
   * @return One row per (AI or human, label type) pair that has labels.
   */
  def getLabelStatsByAuthorRole: DBIO[Seq[LabelStatsByAuthorRole]] = {
    (for {
      _label    <- labelsWithExcludedUsers
      _userRole <- userRoles if _label.userId === _userRole.userId
    } yield (_userRole.role === Role.Ai, _label.labelTypeName, _label.correct))
      .groupBy { case (isAi, labelType, _) => (isAi, labelType) }
      .map { case ((isAi, labelType), group) =>
        (
          isAi,
          labelType,
          group.length,
          group.map { case (_, _, correct) => Case.If(correct.isDefined).Then(1).Else(0) }.sum.getOrElse(0),
          group
            .map { case (_, _, correct) => Case.If(correct.getOrElse(false) === true).Then(1).Else(0) }
            .sum
            .getOrElse(0)
        ).mapTo[LabelStatsByAuthorRole]
      }
      .result
  }

  /**
   * Per-severity-rating label counts split by whether the author is the AI user, for the Humans-vs-AI labeler lens'
   * severity-distribution comparison. Labels with no severity are excluded; the raw rating is returned (callers bucket
   * it to the canonical 1–3 scale). Uses `labelsWithExcludedUsers` for the same AI-safe reason as
   * [[getLabelStatsByAuthorRole]].
   * @return One row per (AI or human, severity) pair that has labels.
   */
  def getSeverityCountsByAuthorRole: DBIO[Seq[SeverityCountByAuthorRole]] = {
    (for {
      _label    <- labelsWithExcludedUsers if _label.severity.isDefined
      _userRole <- userRoles if _label.userId === _userRole.userId
    } yield (_userRole.role === Role.Ai, _label.severity))
      .groupBy(isAiAndSeverity => isAiAndSeverity)
      .map { case ((isAi, severity), group) => (isAi, severity, group.length).mapTo[SeverityCountByAuthorRole] }
      .result
  }

  /**
   * Tag-application counts on human-authored labels, for the Humans-vs-AI tagger lens' baseline (the AI tagger's tag
   * distribution is compared against this). AI-authored labels are excluded so the baseline is purely human tagging.
   *
   * @return DBIO[Seq[(tag, count)]].
   */
  def getHumanTagCounts: DBIO[Seq[(String, Int)]] = {
    (for {
      _label    <- labelsWithExcludedUsers
      _userRole <- userRoles if _label.userId === _userRole.userId && _userRole.role =!= Role.Ai
    } yield _label.tags.unnest)
      .groupBy(tag => tag)
      .map { case (tag, group) => (tag, group.length) }
      .result
  }

  /**
   * Gets metadata for the `takeN` most recent labels.
   * @param takeN Number of labels to retrieve
   * @param validatorId optionally include this user's validation info for each label in the userValidation field
   * @param labelId optionally include this if you only want the metadata for the single given label
   * @return
   */
  def getRecentLabelsMetadata(
      takeN: Int,
      validatorId: Option[String] = None,
      labelId: Option[Int] = None
  ): DBIO[Seq[LabelMetadata]] = {
    // Either filter for the given labelId or filter out deleted and tutorial labels.
    val labelFilter: SQLActionBuilder =
      labelId.map(id => sql"lb1.label_id = $id").getOrElse(sql"lb1.deleted = FALSE AND lb1.tutorial = FALSE")

    sql"""
      SELECT lb1.label_id,
             lb1.pano_id,
             lb1.tutorial,
             pano_data.capture_date,
             lp.heading,
             lp.pitch,
             lp.zoom,
             lp.canvas_x,
             lp.canvas_y,
             lp.canvas_width,
             lp.canvas_height,
             lb1.audit_task_id,
             lb1.street_edge_id,
             ser.region_id,
             u.user_id,
             u.username,
             lb1.time_created,
             lb_big.label_type,
             lb_big.severity,
             lb_big.description,
             lb_big.validation_result, -- userValidation
             ai_val.validation_result, -- aiValidation
             lb1.agree_count,
             lb1.disagree_count,
             lb1.unsure_count,
             lb_big.tags,
             at.low_quality,
             at.incomplete,
             at.stale,
             label_comments_agg.comments,
             lp.lat,
             lp.lng,
             pano_data.lat AS camera_lat,
             pano_data.lng AS camera_lng,
             -- The AI badge (see hasPlacedType). Not an EXISTS on user_role, which scans that whole shared table.
             (SELECT role FROM user_role WHERE user_role.user_id = lb1.user_id) = 'AI' AND COALESCE((
               SELECT label_edit.old_label_type FROM label_edit
               WHERE label_edit.label_id = lb1.label_id
               ORDER BY label_edit.edit_time, label_edit.label_edit_id
               LIMIT 1
             ) = lb1.label_type, TRUE) AS ai_generated,
             pano_data.expired,
             COALESCE(u.user_id = $validatorId, FALSE) AS from_current_user,
             pano_data.width AS pano_width,
             pano_data.height AS pano_height,
             pano_data.tile_width,
             pano_data.tile_height,
             pano_data.camera_heading,
             pano_data.camera_pitch,
             pano_data.camera_roll,
             pano_data.copyright,
             pano_data.license,
             pano_data.address,
             pano_data.source,
             lb1.deleted,
             lb1.deleted_by
      FROM label AS lb1
      INNER JOIN pano_data ON lb1.pano_id = pano_data.pano_id
      INNER JOIN audit_task AS at ON lb1.audit_task_id = at.audit_task_id
      INNER JOIN street_edge_region AS ser ON lb1.street_edge_id = ser.street_edge_id
      INNER JOIN sidewalk_user AS u ON at.user_id = u.user_id
      INNER JOIN label_point AS lp ON lb1.label_id = lp.label_id
      INNER JOIN (
          SELECT lb.label_id,
                 lb.pano_id,
                 lb.label_type::text AS label_type,
                 lb.severity,
                 lb.description,
                 user_validation.validation_result,
                 lb.tags
          FROM label AS lb
          -- With no validator this matches nothing, leaving userValidation empty.
          LEFT JOIN (
              SELECT label_id, validation_result, label_type
              FROM label_validation WHERE user_id = $validatorId
          ) AS user_validation ON lb.label_id = user_validation.label_id
              AND user_validation.label_type = lb.label_type
      ) AS lb_big ON lb1.label_id = lb_big.label_id
      LEFT JOIN (
          SELECT label_validation.label_id, label_validation.validation_result, label_validation.label_type
          FROM label_validation
          INNER JOIN user_role ON label_validation.user_id = user_role.user_id
          WHERE user_role.role = 'AI'
      ) AS ai_val ON lb1.label_id = ai_val.label_id AND ai_val.label_type = lb1.label_type
      LEFT JOIN label_comments_agg ON lb1.label_id = label_comments_agg.label_id
      WHERE """
      .concat(labelFilter)
      .concat(sql"""
      ORDER BY lb1.label_id DESC
      LIMIT $takeN
    """)
      .as[LabelMetadata]
  }

  private def imageryViewable(pd: PanoDataTableDef): Rep[Boolean] = PanoDataTable.imageryViewable(pd)

  /**
   * Labels this user could be served: not their own, not already validated by them, with imagery their viewer can
   * render. The `unvalidatedOnly` filter has to match the label query's, or type selection can pick a type whose pool
   * is empty.
   *
   * @param userId          User ID for the current user.
   * @param viewer          The type of pano viewer the labels must have been added on (GSV, Mapillary, etc).
   * @param unvalidatedOnly Keep only labels with no decision recorded.
   */
  private def servableLabels(
      userId: String,
      viewer: PanoSource,
      unvalidatedOnly: Boolean,
      filter: ValidationLabelFilter
  ): Query[LabelTableDef, Label, Seq] = {
    for {
      _lb <- labels
      _pd <- panoData if _pd.panoId === _lb.panoId
      if imageryViewable(_pd) && _pd.source === viewer && _lb.userId =!= userId
      if !unvalidatedOnly.asColumnOf[Boolean] || _lb.correct.isEmpty
      if matchesFilter(_lb, filter)
      if !validatedByUser(_lb, userId) && !isGoldExample(_lb)
    } yield _lb
  }

  /**
   * Whether the label passes Expert Validate's user, region, and team filters.
   *
   * Region and team are `EXISTS`, not joins, so a label is never counted twice.
   */
  private def matchesFilter(l: LabelTableDef, filter: ValidationLabelFilter): Rep[Boolean] = {
    val always: Rep[Boolean] = true
    filter.userIds.fold(always)(ids => l.userId inSetBind ids) &&
    filter.regionIds.fold(always)(ids =>
      streetEdgeRegions.filter(ser => ser.streetEdgeId === l.streetEdgeId && (ser.regionId inSetBind ids)).exists
    ) &&
    filter.teamIds.fold(always)(ids =>
      userTeams.filter(ut => ut.userId === l.userId && (ut.teamId inSetBind ids)).exists
    )
  }

  /**
   * Whether this user has already validated the label, as a `NOT EXISTS`-shaped predicate.
   *
   * The shape matters more than it looks (#5285): written as a left join with an `IS NULL` test, Postgres estimates
   * about one label surviving, and with that estimate it nests the NoSidewalk face aggregate on the inner side of the
   * join and re-runs it once per label — 3 s on Teaneck's 6.9k NoSidewalk labels. The anti-join form is estimated
   * sensibly, and the same query then hashes one pass of the aggregate in 0.1 s.
   */
  private def validatedByUser(l: LabelTableDef, userId: String): Rep[Boolean] =
    labelValidations.filter(v => v.userId === userId && v.labelId === l.labelId && v.isCurrent(l)).exists

  /**
   * Pinned as a training example (#1445), so never served as an ordinary label: it is known wrong, and a beginner's
   * Agree would count toward voting it back to correct.
   */
  private def isGoldExample(l: LabelTableDef): Rep[Boolean] =
    goldExamples.filter(_.labelId === l.labelId).exists

  /**
   * Answered as a training example (#1445): they were told the answer, so it is never served to them again, even once
   * unpinned. An unanswered serve doesn't count, so an abandoned mission can offer it again.
   */
  private def answeredAsGoldExample(l: LabelTableDef, userId: String): Rep[Boolean] =
    goldExampleResponses
      .filter(r => r.userId === userId && r.labelId === l.labelId && r.validationResult.isDefined)
      .exists

  /**
   * Whether the AI placed the label, as an `EXISTS` rather than a join on `user_role`, so it reads as the predicate it
   * is and can never fan the labels out.
   */
  private def isAiLabeler(l: LabelTableDef): Rep[Boolean] =
    userRoles.filter(r => r.userId === l.userId && r.role === Role.Ai).exists

  /**
   * Whether the label still has the type it was placed with, which an AI label needs to keep the AI badge (#5925): a
   * new type means a person decided what is there. The placed type is the first edit's old type, since undoing an
   * edit moves the next edit's old state back to it.
   *
   * @return Whether the label's type is the one it was placed with.
   */
  private def hasPlacedType(l: LabelTableDef): Rep[Boolean] =
    !labelEdits
      .filter(_.labelId === l.labelId)
      .sortBy(e => (e.editTime.asc, e.labelEditId.asc))
      .take(1)
      .filter(_.oldLabelType =!= l.labelType)
      .exists

  /**
   * Returns how many labels this user has available to validate for each label type, and how many of those each
   * queue holds.
   *
   * The per-queue counts run the same `ValidationQueuePolicy` predicates the label query does, so type selection and
   * label selection can never disagree about what still needs validating. NoSidewalk's entry also carries how many
   * block faces still need votes, which is what the mission lottery weights it by (#5285).
   *
   * This runs on every Validate page load and mission completion, so the two dearer counts are only taken when the
   * caller's cascade can read them: the triage count joins the AI's vote onto every servable label, and the face
   * count is a city-wide aggregate over every NoSidewalk label.
   *
   * @param userId            User ID for the current user
   * @param viewer            The type of pano viewer the labels must have been added on (GSV, Mapillary, etc)
   * @param unvalidatedOnly   Count only labels with no decision recorded, the same filter the label query applies.
   * @param queues            The cascade the counts are for; decides which of the per-queue counts are worth taking.
   * @param requiredLabelType A type the mission is pinned to, if any; the face count is skipped unless NoSidewalk
   *                          could be served.
   * @param filter            Expert Validate's filters, so a type is only picked if it has labels matching them.
   */
  def getAvailableValidationsLabelsByType(
      userId: String,
      viewer: PanoSource,
      unvalidatedOnly: Boolean,
      queues: Seq[ValidationQueuePolicy.ValidationQueue],
      requiredLabelType: Option[LabelType],
      filter: ValidationLabelFilter
  ): DBIO[Seq[LabelTypeValidationsLeft]] = {
    val servable = servableLabels(userId, viewer, unvalidatedOnly, filter)

    val countsByType = servable
      .groupBy(_.labelType)
      .map { case (labType, group) =>
        (
          labType,
          group.length,
          group.map(l => Case.If(ValidationQueuePolicy.needsVotes(l)).Then(1).Else(0)).sum.getOrElse(0)
        )
      }
      .result

    val triageByType: DBIO[Map[LabelType, Int]] =
      if (!queues.contains(ValidationQueuePolicy.ValidationQueue.Triage)) DBIO.successful(Map.empty)
      else
        servable
          .joinLeft(aiData)
          .on { case (_lb, (_laa, _)) => _lb.labelId === _laa.labelId }
          .map { case (_lb, _ai) => (_lb, _ai.flatMap { case (_, _aiv) => _aiv }.map(_.validationResult)) }
          .filter { case (l, aiv) => ValidationQueuePolicy.triage(l, aiv) }
          .groupBy { case (l, _) => l.labelType }
          .map { case (labType, group) => (labType, group.length) }
          .result
          .map(_.toMap)

    val canServeNoSidewalkFromNeedsVotes: Boolean =
      queues.contains(ValidationQueuePolicy.ValidationQueue.NeedsVotes) &&
        requiredLabelType.forall(_ == LabelType.NoSidewalk)
    val facesNeedingVotes: DBIO[Option[Int]] =
      if (canServeNoSidewalkFromNeedsVotes)
        countNoSidewalkFacesNeedingVotes(userId, viewer, unvalidatedOnly, filter).map(Some(_))
      else DBIO.successful(None)

    for {
      counts <- countsByType
      triage <- triageByType
      faces  <- facesNeedingVotes
    } yield counts.map { case (labType, available, needsVotes) =>
      LabelTypeValidationsLeft(
        labType,
        available,
        needsVotes,
        triage.getOrElse(labType, 0),
        if (labType == LabelType.NoSidewalk) faces else None
      )
    }
  }

  /**
   * One row per sided NoSidewalk block face — `(street_edge_id, street_side)` — with the evidence the NoSidewalk score
   * reads (#5285). Computed live rather than read from the nightly `sidewalk_presence` table so that a vote cast a
   * minute ago already lowers its face's priority; otherwise the same face would be served to every validator online
   * that day.
   *
   * Labelers are counted among humans only, and the AI's Agree is subtracted from the face's support: both sit in the
   * same tables as the human evidence, and a face whose labels were all AI-agreed must not sink before a human has
   * looked (the branch's rule that nothing is retired on the AI's word alone). Disagreeing votes are not aggregated
   * here at all; see `ValidationQueuePolicy.noSidewalkPriorityScore` for why.
   *
   * Unsided labels (within 1 m of the centerline, about 3% of NoSidewalk labels) produce no row, so a left join on
   * this gives them NULL evidence.
   * @param filter Validate's filters. With any set, only streets with a NoSidewalk label passing them are counted
   *               (every label on them, whoever placed it), which covers every face a filtered query can serve.
   *               Postgres expects such a query to serve one label and rebuilds this per label it serves (#6109).
   * @return A query with one row per sided NoSidewalk block face.
   */
  def noSidewalkFaceEvidence(
      filter: ValidationLabelFilter = ValidationLabelFilter()
  ): Query[NoSidewalkFaceEvidenceRep, NoSidewalkFaceEvidence, Seq] = {
    val filteredStreets = labels
      .filter(l => l.labelType === LabelType.NoSidewalk && matchesFilter(l, filter))
      .map(_.streetEdgeId)
    val sidedNoSidewalk = for {
      _lb <- labels if _lb.labelType === LabelType.NoSidewalk
      if (if (filter.isEmpty) true: Rep[Boolean] else _lb.streetEdgeId in filteredStreets)
      _lp <- labelPoints if _lb.labelId === _lp.labelId && _lp.streetSide.isDefined
    } yield (_lb, _lp.streetSide, isAiLabeler(_lb))

    sidedNoSidewalk
      .joinLeft(aiData)
      .on { case ((_lb, _, _), (_laa, _)) => _lb.labelId === _laa.labelId }
      .map { case ((_lb, side, isAiLabeler), _ai) =>
        (_lb, side, isAiLabeler, _ai.flatMap { case (_, _aiv) => _aiv }.map(_.validationResult))
      }
      .groupBy { case (_lb, side, _, _) => (_lb.streetEdgeId, side) }
      .map { case ((streetEdgeId, side), group) =>
        NoSidewalkFaceEvidenceRep(
          streetEdgeId = streetEdgeId,
          streetSide = side,
          // COUNT(DISTINCT …) skips NULLs, so a Case with no Else excludes the AI's labels from the labeler count.
          labelerCount =
            group.map { case (l, _, isAiLabeler, _) => Case.If(!isAiLabeler).Then(l.userId) }.countDistinct,
          support = group
            .map { case (l, _, _, aiv) =>
              l.agreeCount - Case.If((aiv === ValidationOption.Agree).getOrElse(false)).Then(1).Else(0)
            }
            .sum
            .getOrElse(0),
          labelCount = group.length
        )
      }
  }

  /** `noSidewalkFaceEvidence` as rows, for specs and tooling. */
  def getNoSidewalkFaceEvidence: DBIO[Seq[NoSidewalkFaceEvidence]] = noSidewalkFaceEvidence().result

  /**
   * How many sided NoSidewalk block faces this user could still be served a label from that lack
   * `ValidationQueuePolicy.FaceSettledSupport` agreeing votes (#5285). This is NoSidewalk's weight in the mission
   * lottery: faces, not labels, are the finite unit of NoSidewalk work.
   *
   * Counted over the same servable labels as `getAvailableValidationsLabelsByType`, narrowed to the `NeedsVotes`
   * queue, so a face whose every label the user has already validated, or placed, does not count for them. Under
   * `unvalidatedOnly` a face can have nonzero support yet no servable label (one AI Agree flips `correct`); that is the
   * flag's behaviour for every type, not something special here.
   *
   * @param userId          User ID for the current user.
   * @param viewer          The type of pano viewer the labels must have been added on (GSV, Mapillary, etc).
   * @param unvalidatedOnly Count only labels with no decision recorded, the same filter the label query applies.
   * @param filter          Expert Validate's filters, the same ones the label query applies.
   */
  def countNoSidewalkFacesNeedingVotes(
      userId: String,
      viewer: PanoSource,
      unvalidatedOnly: Boolean,
      filter: ValidationLabelFilter
  ): DBIO[Int] = {
    val sidedServable = for {
      _lb <- servableLabels(userId, viewer, unvalidatedOnly, filter)
      if _lb.labelType === LabelType.NoSidewalk && ValidationQueuePolicy.needsVotes(_lb)
      _lp <- labelPoints if _lb.labelId === _lp.labelId && _lp.streetSide.isDefined
    } yield (_lb.streetEdgeId, _lp.streetSide)

    sidedServable
      .joinLeft(noSidewalkFaceEvidence(filter))
      .on { case ((edge, side), face) => edge === face.streetEdgeId && side === face.streetSide }
      .filter { case (_, face) => ValidationQueuePolicy.faceNeedsVotes(face.map(_.support)) }
      .map { case ((edge, side), _) => (edge, side) }
      .distinct
      .length
      .result
  }

  /**
   * The block faces of the given labels, so a NoSidewalk top-up can avoid faces the mission already holds (#5285).
   *
   * @param labelIds Labels the client already has.
   * @return         One face per label.
   */
  def getFacesOfLabels(labelIds: Set[Int]): DBIO[Seq[LabelFace]] = {
    if (labelIds.isEmpty) DBIO.successful(Seq.empty)
    else
      labelsUnfiltered
        .join(labelPoints)
        .on(_.labelId === _.labelId)
        .filter { case (l, _) => l.labelId inSetBind labelIds }
        .map { case (l, lp) => (l.labelId, l.streetEdgeId, lp.streetSide).mapTo[LabelFace] }
        .result
  }

  /**
   * Returns a query to get the set of labels matching the filters, restricted to one queue and ordered by priority.
   *
   * `queue` decides which labels are eligible at all: `NeedsVotes` is the crowd's queue (a label the crowd can still
   * settle), `Triage` is what the crowd could not finish, and `Any` is everything the viewer can render. The
   * predicates are `ValidationQueuePolicy`'s, shared with the per-type counts.
   *
   * Within the queue, each label gets the deterministic score in `ValidationQueuePolicy.priorityScore` — a new
   * labeler's still-unconfirmed label, a high-quality labeler's label, distance from consensus, and a label added in
   * the past week each add their bonus — and the rows are then drawn as a weighted random sample with pick
   * probability proportional to score², via `ValidationQueuePolicy.pickKey`. Priority therefore sets how often a label
   * is served rather than merely nudging an otherwise random order.
   *
   * NoSidewalk alone is scored per block face (`ValidationQueuePolicy.noSidewalkPriorityScore`, #5285): the query
   * left-joins `noSidewalkFaceEvidence` for that type only, so every other type's query is unchanged.
   *
   * @param userId           User ID for the current user.
   * @param labelType        Label type of labels requested.
   * @param queue            Which subset of labels to draw from.
   * @param filter           Expert Validate's user, region, and team filters.
   * @param excludedLabelIds Labels the caller already holds and must not be handed again (#4810).
   * @param excludedFaces    Block faces, as (street edge, side), whose labels must not be handed out (#5285): a
   *                         NoSidewalk mission holds one label per face, and a face's other labels are dropped here
   *                         rather than after the fetch so a face with many high-scoring labels cannot fill every
   *                         batch with rows the one-per-face rule would discard.
   * @return                 Seq[LabelValidationMetadata]
   */
  def retrieveLabelListForValidationQuery(
      userId: String,
      viewer: PanoSource,
      labelType: LabelType,
      queue: ValidationQueuePolicy.ValidationQueue,
      includeAiTags: Boolean = true,
      filter: ValidationLabelFilter,
      unvalidatedOnly: Boolean = false,
      excludedLabelIds: Set[Int] = Set.empty,
      excludedFaces: Set[(Int, StreetSide)] = Set.empty
  ): Query[LabelValidationMetadataRep, LabelValidationMetadata, Seq] = {
    val candidates =
      validationCandidates(userId, viewer, labelType, filter, unvalidatedOnly, excludedLabelIds, excludedFaces)

    // The queue filter comes after the AI join because it reads the AI's vote.
    val inQueue = candidates.filter { case (l, _, _, _, _, _, _, _, _, aiv) =>
      ValidationQueuePolicy.inQueue(queue, l, aiv.map(_.validationResult))
    }

    // Weighted random sample, each label's odds proportional to score²; see the method comment.
    scoredForQueue(labelType, inQueue, filter)
      .sortBy { case (_, score) => ValidationQueuePolicy.pickKey(score).desc }
      .map { case (row, _) => asValidationMetadata(row, includeAiTags) }
  }

  /**
   * The pinned examples of this type the user could be shown (#1445): those passing every rule the mission's own
   * labels pass and teaching a lesson they aren't done with. The reason rides as a second column, since the metadata
   * projection is the ordinary queue's.
   * @param pending The mission's own unanswered example, to lead the otherwise random order (#6075).
   */
  def goldExampleForValidationQuery(
      userId: String,
      viewer: PanoSource,
      labelType: LabelType,
      includeAiTags: Boolean,
      pending: Option[Int] = None
  ): Query[(LabelValidationMetadataRep, Rep[ValidationReason]), (LabelValidationMetadata, ValidationReason), Seq] = {
    val open = validationCandidates(userId, viewer, labelType, ValidationLabelFilter(), unvalidatedOnly = false,
      Set.empty, Set.empty, asGoldExample = true)
      .join(goldExamples)
      .on { case ((l, _, _, _, _, _, _, _, _, _), g) => g.labelId === l.labelId }
      .filter { case ((l, _, _, _, _, _, _, _, _, _), g) =>
        !GoldExampleTable.reasonSettled(userId, g.reason, l.labelType)
      }
    // A rebuild keeps the mission's unanswered example rather than swapping in a new pick (#6075).
    pending
      .fold(open.sortBy(_ => random)) { id =>
        open.sortBy { case ((l, _, _, _, _, _, _, _, _, _), _) => ((l.labelId =!= id).asc, random.asc) }
      }
      .map { case (row, g) => (asValidationMetadata(row, includeAiTags), g.reason) }
  }

  // The row the Validate queue's stages pass along, lifted and plain: the label, its point, pano, labeler's stats and
  // audit task, then the type name, region, whether it shows the AI badge, and the AI's assessment and vote if any.
  private type ValidationCandidateRep = (
      LabelTableDef,
      LabelPointTableDef,
      PanoDataTableDef,
      UserStatTableDef,
      AuditTaskTableDef,
      Rep[String],
      Rep[Int],
      Rep[Boolean],
      Rep[Option[LabelAiAssessmentTableDef]],
      Rep[Option[LabelValidationTableDef]]
  )
  private type ValidationCandidate = (
      Label,
      LabelPoint,
      PanoData,
      UserStat,
      AuditTask,
      String,
      Int,
      Boolean,
      Option[LabelAiAssessment],
      Option[LabelValidation]
  )

  /**
   * The labels a user could be asked to validate, with the AI's current assessment, before any queue is applied.
   * Parameters are those of `retrieveLabelListForValidationQuery`, documented there.
   *
   * @param asGoldExample Keep the pinned training examples (#1445), minus those this user has answered, instead of
   *                      leaving every pinned label out as the ordinary queue does; see [[isGoldExample]].
   * @return One row per candidate; see [[ValidationCandidateRep]].
   */
  private def validationCandidates(
      userId: String,
      viewer: PanoSource,
      labelType: LabelType,
      filter: ValidationLabelFilter,
      unvalidatedOnly: Boolean,
      excludedLabelIds: Set[Int],
      excludedFaces: Set[(Int, StreetSide)],
      asGoldExample: Boolean = false
  ): Query[ValidationCandidateRep, ValidationCandidate, Seq] = {
    // Join all necessary tables and filter potential labels according to the given parameters.
    val labelInfo = for {
      (_lb, _at, _us) <- labelsWithAuditTasksAndUserStats
      _lp             <- labelPoints if _lb.labelId === _lp.labelId
      _pd             <- panoData if _lb.panoId === _pd.panoId
      _ser            <- streetEdgeRegions if _lb.streetEdgeId === _ser.streetEdgeId
      if _lb.labelType === labelType && _lp.lat.isDefined && _lp.lng.isDefined && _lb.userId =!= userId
      if _pd.source === viewer && imageryViewable(_pd)
      if !unvalidatedOnly.asColumnOf[Boolean] || _lb.correct.isEmpty // Filter out validated labels.
      // Skip labels the caller already holds. An empty set would render as `IN ()`, which Postgres rejects, so it
      // short-circuits.
      if (if (excludedLabelIds.isEmpty) true: Rep[Boolean] else !(_lb.labelId inSetBind excludedLabelIds))
      if !onExcludedFace(_lb, _lp, StreetSide.Left, excludedFaces) &&
        !onExcludedFace(_lb, _lp, StreetSide.Right, excludedFaces)
      if matchesFilter(_lb, filter)
      if !validatedByUser(_lb, userId) // Anti-join; see validatedByUser.
      if !answeredAsGoldExample(_lb, userId) && (asGoldExample.asColumnOf[Boolean] || !isGoldExample(_lb))
    } yield (_lb, _lp, _pd, _us, _at, _lb.labelTypeName, _ser.regionId, isAiLabeler(_lb) && hasPlacedType(_lb))

    // Get any AI suggested tags and validation. An assessment is about one label type, so one whose vote predates a
    // type change is left out along with the vote (#3671).
    labelInfo
      .joinLeft(aiData)
      .on { case ((l, _, _, _, _, _, _, _), (laa, _)) => laa.labelId === l.labelId && aiAssessmentIsCurrent(l, laa) }
      .map { case ((_lb, _lp, _pd, _us, _at, labelType, regionId, showAiBadge), _ai) =>
        (
          _lb,
          _lp,
          _pd,
          _us,
          _at,
          labelType,
          regionId,
          showAiBadge,
          _ai.map { case (_laa, _) => _laa },
          _ai.flatMap { case (_, _aiv) => _aiv }
        )
      }
  }

  /**
   * Whether a label sits on one of the excluded block faces, checked for one side (#5285). A face is a street edge
   * plus a side. An empty list short-circuits, since `inSetBind` would render an `IN ()` that Postgres rejects.
   *
   * @return A predicate on the label and its point.
   */
  private def onExcludedFace(
      l: LabelTableDef,
      lp: LabelPointTableDef,
      side: StreetSide,
      excludedFaces: Set[(Int, StreetSide)]
  ): Rep[Boolean] = {
    val edges: Set[Int] = excludedFaces.collect { case (edge, s) if s == side => edge }
    if (edges.isEmpty) false: Rep[Boolean]
    else (l.streetEdgeId inSetBind edges) && (lp.streetSide === side).getOrElse(false)
  }

  /**
   * Pairs each candidate with its priority score. Only NoSidewalk needs the block-face evidence, so only its query
   * joins the face subquery.
   *
   * @param filter The filters the candidates were drawn under, which narrow the face subquery to match.
   * @return The candidates with their `ValidationQueuePolicy` score.
   */
  private def scoredForQueue(
      labelType: LabelType,
      candidates: Query[ValidationCandidateRep, ValidationCandidate, Seq],
      filter: ValidationLabelFilter
  ): Query[(ValidationCandidateRep, Rep[Double]), (ValidationCandidate, Double), Seq] = {
    if (labelType == LabelType.NoSidewalk)
      candidates
        .joinLeft(noSidewalkFaceEvidence(filter))
        .on { case ((l, lp, _, _, _, _, _, _, _, _), face) =>
          l.streetEdgeId === face.streetEdgeId && lp.streetSide === face.streetSide
        }
        .map { case (row @ (l, _, _, us, at, _, _, _, _, aiv), face) =>
          val evidence = ValidationQueuePolicy.FaceEvidenceRep(face.map(_.labelerCount), face.map(_.support))
          (row, ValidationQueuePolicy.noSidewalkPriorityScore(l, at, us, countedAiResult(l, aiv), evidence))
        }
    else
      candidates.map { case row @ (l, _, _, us, at, _, _, _, _, aiv) =>
        (row, ValidationQueuePolicy.priorityScore(l, at, us, countedAiResult(l, aiv)))
      }
  }

  /** The AI's vote, when it is in the label's counts; a vote by the label's own author never is. */
  private def countedAiResult(
      l: LabelTableDef,
      aiv: Rep[Option[LabelValidationTableDef]]
  ): Rep[Option[ValidationOption]] =
    aiv.filter(_.userId =!= l.userId).map(_.validationResult)

  /**
   * Each candidate label's priority score, without the queue filter or the random draw, so a spec can check the
   * score itself. Parameters are those of [[retrieveLabelListForValidationQuery]].
   *
   * @return `(label id, score)` per label the user could be asked to validate.
   */
  def validationPriorityScoresQuery(
      userId: String,
      viewer: PanoSource,
      labelType: LabelType,
      filter: ValidationLabelFilter
  ): Query[(Rep[Int], Rep[Double]), (Int, Double), Seq] = {
    val candidates =
      validationCandidates(userId, viewer, labelType, filter, unvalidatedOnly = false, Set.empty, Set.empty)
    scoredForQueue(labelType, candidates, filter).map { case (row, score) => (row._1.labelId, score) }
  }

  /**
   * Narrows a candidate row to the columns `LabelValidationMetadata` reads.
   *
   * @param includeAiTags Whether to carry the AI's tag suggestions, or leave both lists empty.
   * @return              The lifted row for one label.
   */
  private def asValidationMetadata(row: ValidationCandidateRep, includeAiTags: Boolean): LabelValidationMetadataRep = {
    val (l, lp, pd, _, _, labelType, regionId, showAiBadge, laa, aiv) = row
    LabelValidationMetadataRep(
      labelId = l.labelId,
      labelType = labelType,
      panoId = l.panoId,
      panoSource = pd.source,
      expired = pd.expired,
      imageCaptureDate = pd.captureDate,
      timestamp = l.timeCreated,
      location = (lp.lat, lp.lng),
      pov = (lp.heading.asColumnOf[Double], lp.pitch.asColumnOf[Double], lp.zoom.asColumnOf[Double]),
      canvas = (lp.canvasX, lp.canvasY, lp.canvasWidth, lp.canvasHeight),
      severity = l.severity,
      description = l.description,
      street = (l.streetEdgeId, regionId, lp.streetSide),
      // userValidation is always None here bc we only show labels the user hasn't already validated.
      validationInfo = (
        l.agreeCount,
        l.disagreeCount,
        l.unsureCount,
        l.correct,
        Option.empty[ValidationOption].bind,
        aiv.map(_.validationResult)
      ),
      tags = l.tags,
      cameraLocation = (pd.lat, pd.lng),
      // Include AI tag suggestions (present and not present) if requested.
      aiTags =
        if (includeAiTags) laa.flatMap(_.tags).getOrElse(List.empty[String].bind).asColumnOf[Option[List[String]]]
        else None.asInstanceOf[Option[List[String]]].asColumnOf[Option[List[String]]],
      aiTagsNotPresent =
        if (includeAiTags)
          laa.flatMap(_.tagsNotPresent).getOrElse(List.empty[String].bind).asColumnOf[Option[List[String]]]
        else None.asInstanceOf[Option[List[String]]].asColumnOf[Option[List[String]]],
      aiGenerated = showAiBadge,
      comments = None.asInstanceOf[Option[String]].asColumnOf[Option[String]], // Not needed for validation rn.
      fromCurrentUser = false.bind,
      pano = (pd.width, pd.height, pd.tileWidth, pd.tileHeight, pd.cameraHeading, pd.cameraPitch, pd.cameraRoll,
        pd.copyright, pd.license, pd.address)
    )
  }

  /**
   * Get additional info about a label for use by admins on Expert Validate.
   * @param labelIds Seq of label IDs to get extra info for.
   */
  def getExtraAdminValidateData(labelIds: Seq[Int]): DBIO[Seq[AdminValidationData]] = {
    labelsUnfiltered
      .filter(_.labelId inSetBind labelIds)
      // Inner join label -> sidewalk_user to get username of person who placed the label.
      .join(usersUnfiltered)
      .on(_.userId === _.userId)
      // Left join label -> label_validation -> sidewalk_user to get username & validation result of ppl who validated.
      .joinLeft(labelValidations)
      .on { case ((label, _), validation) => label.labelId === validation.labelId && validation.isCurrent(label) }
      .joinLeft(usersWithoutExcluded)
      .on { case ((_, validation), validator) => validation.map(_.userId) === validator.userId }
      .map { case (((label, labeler), validation), validator) =>
        (label.labelId, labeler.username, validator.map(_.username), validation.map(_.validationResult))
      }
      .result
      .map { results => // This starts the in-memory operations.
        results
          .groupBy { case (labelId, username, _, _) => (labelId, username) }
          .map { case ((labelId, username), rows) =>
            val previousValidations = rows.collect { case (_, _, Some(validator), Some(result)) =>
              PreviousValidation(validator, result)
            }
            AdminValidationData(labelId, username, previousValidations)
          }
          .toSeq
      }
  }

  /**
   * Retrieves Gallery's labels of the given types, severities, and tags, in the given order.
   *
   * The random Gallery runs this once per type (the service spreads its request across the types), so for it the set
   * is one type. A sorted Gallery (#2705) runs it once over every selected type, because a global order can only come
   * from one query: the top of each type's own ranking, merged, is not the top of the union.
   *
   * @param viewer            The type of pano viewer the labels must have been added on (GSV, Mapillary, etc).
   * @param labelTypes        Label types to grab; must be non-empty.
   * @param loadedLabelIds    Set of labelIds already grabbed as to not grab them again.
   * @param valOptions        Set of correctness values to filter for: correct, incorrect, unsure, and/or unvalidated.
   * @param regionIds         Set of regions to get labels from. All regions if empty.
   * @param severity          Set of severities the labels grabbed can have.
   * @param tagsByLabelType   Tags each type is narrowed to. A type absent from the map, or mapped to an empty set, is
   *                          not narrowed: a tag belongs to a type, so a curb ramp's tag says nothing about an obstacle.
   * @param aiValOptions      Set of AI validations to filter for: correct, incorrect, unsure, and/or unvalidated.
   * @param userId            User ID of the user requesting the labels.
   * @param order             Random, the landing grid's newest-first pool, or a strict [[GallerySort]].
   * @param source            Whose labels (#6105): the AI's, people's, or all, by the labeler's role. A label the AI
   *                          placed and someone re-typed is still the AI's here, though it no longer shows the badge.
   * @param includeLowQuality Drop the contributor-quality gate (#6105), for an admin who asked; the caller checks that.
   * @param votableOnly       Leave out labels this user placed or has already voted on (#6242).
   * @return                  Query object to get the labels.
   */
  def getGalleryLabelsQuery(
      viewer: PanoSource,
      labelTypes: Set[LabelType],
      loadedLabelIds: Set[Int],
      valOptions: Set[String],
      regionIds: Set[Int],
      severity: Set[Option[Int]],
      tagsByLabelType: Map[LabelType, Set[String]],
      aiValOptions: Set[String],
      userId: String,
      order: GalleryOrder = GalleryOrder.Random,
      source: LabelSource = LabelSource.All,
      includeLowQuality: Boolean = false,
      votableOnly: Boolean = false
  ): Query[LabelValidationMetadataRep, LabelValidationMetadata, Seq] = {
    require(labelTypes.nonEmpty, "getGalleryLabelsQuery needs at least one label type")
    val severityRatings: Set[Int]   = severity.flatten
    val severityAllowsNull: Boolean = severity.contains(None)
    val anyTags: Boolean            = labelTypes.exists(lt => tagsByLabelType.getOrElse(lt, Set.empty).nonEmpty)
    // The disagree-ratio gate below keeps the public Gallery from showing labels the crowd has already rejected. A
    // sorted order is admin tooling, and "most disputed" exists to find exactly those labels, so the gate is waived
    // there (#2705). A sort does not waive the contributor-quality gate, since a low-quality contributor's label is
    // noise, not a dispute; only an admin's explicit `includeLowQuality` does (#6105), to look at that noise on purpose.
    val waiveDisagreeGate: Boolean = order match {
      case GalleryOrder.Sorted(_)                        => true
      case GalleryOrder.Random | GalleryOrder.RecentPool => false
    }

    // One disjunct per type: the type alone, or the type and an overlap (postgres `&&`, Slick `@&`) with its tags.
    // Sorted so the SQL is the same whatever order the set iterates in.
    def typeAndTags(lb: LabelTableDef): Rep[Boolean] = labelTypes.toSeq
      .sortBy(_.name)
      .map { lt =>
        val tags = tagsByLabelType.getOrElse(lt, Set.empty)
        if (tags.isEmpty) lb.labelType === lt else lb.labelType === lt && (lb.tags @& tags.toList)
      }
      .reduce(_ || _)
    // Filter labels based on correctness.
    val _labelsFilteredByCorrectness = {
      var query = labels
      if (!valOptions.contains("correct")) query = query.filter(l => l.correct.isEmpty || !l.correct)
      if (!valOptions.contains("incorrect")) query = query.filter(l => l.correct.isEmpty || l.correct)
      if (!valOptions.contains("unsure"))
        query =
          query.filter(l => l.correct.isDefined || (l.agreeCount === 0 && l.disagreeCount === 0 && l.unsureCount === 0))
      if (!valOptions.contains("unvalidated"))
        query = query.filter(l => l.agreeCount > 0 || l.disagreeCount > 0 || l.unsureCount > 0)
      query
    }

    val _labelInfo = for {
      _lb  <- _labelsFilteredByCorrectness if !(_lb.labelId inSetBind loadedLabelIds)
      _lp  <- labelPoints if _lb.labelId === _lp.labelId
      _pd  <- panoData if _lb.panoId === _pd.panoId
      _us  <- userStats if _lb.userId === _us.userId
      _ser <- streetEdgeRegions if _lb.streetEdgeId === _ser.streetEdgeId
      _ur  <- userRoles if _us.userId === _ur.userId
      if _pd.source === viewer
      if _lp.lat.isDefined && _lp.lng.isDefined
      if typeAndTags(_lb)
      if (_ser.regionId inSetBind regionIds) || regionIds.isEmpty
      // When the severity filter is non-empty, require a match against the requested ratings or (if allowed) null.
      if (_lb.severity inSetBind severityRatings) || (_lb.severity.isEmpty && severityAllowsNull) || severity.isEmpty
      if _us.highQuality || (_lb.correct.isDefined && _lb.correct === true) || includeLowQuality
      if (_lb.disagreeCount < 3 || _lb.disagreeCount < _lb.agreeCount * 2) || waiveDisagreeGate
      // Authorship (#6105), off the role already joined for the badge, so no new join.
      if source.aiPlaced match {
        case None        => LiteralColumn(true)
        case Some(true)  => _ur.role === Role.Ai
        case Some(false) => _ur.role =!= Role.Ai
      }
    } yield (_lb, _lp, _pd, _lb.labelTypeName, _ser.regionId, _ur.role === Role.Ai && hasPlacedType(_lb))

    val _galleryLabels = galleryProjection(_labelInfo, aiValOptions, userId, votableOnly)

    // Remove duplicates if needed, then order. Callers that batch through this query (findValidLabelsForType) shuffle
    // each batch themselves when randomizing, so RecentPool yields a shuffled recent pool; a Sorted order is kept as
    // is, and the service restores it after the imagery check.
    val _uniqueLabels =
      if (anyTags) _galleryLabels.groupBy(x => x).map { case (label, _) => label } else _galleryLabels
    order match {
      case GalleryOrder.Random       => _uniqueLabels.sortBy(_ => random)
      case GalleryOrder.RecentPool   => _uniqueLabels.sortBy(_.timestamp.desc)
      case GalleryOrder.Sorted(sort) => _uniqueLabels.sortBy(sort.orderBy)
    }
  }

  /**
   * Retrieves exactly the labels named by `labelIds`, for Gallery's review-list mode (#5444).
   *
   * A review list is explicit: the rater asked for these ids and has to be shown every one of them, so this applies
   * none of the quality gates `getGalleryLabelsQuery` does (contributor quality, the disagree ratio, the label type,
   * severity, tags, region, validation status, already-loaded ids). Only the filters that decide whether a label can
   * be *rendered* in this city survive: `labels` already drops deleted, tutorial, and excluded-contributor labels,
   * and the pano has to be from this deployment's viewer with a located label point. Callers order the result; the
   * query does not, so the list keeps the order it was asked for.
   *
   * @param viewer   The type of pano viewer the labels must have been added on (GSV, Mapillary, etc).
   * @param labelIds The requested label ids. Ids this city does not have simply do not come back.
   * @param userId   User ID of the user requesting the labels, for their own vote on each label.
   * @return         Query object to get the labels.
   */
  def getGalleryLabelsByIdQuery(
      viewer: PanoSource,
      labelIds: Seq[Int],
      userId: String
  ): Query[LabelValidationMetadataRep, LabelValidationMetadata, Seq] = {
    val _labelInfo = for {
      _lb  <- labels if _lb.labelId inSetBind labelIds
      _lp  <- labelPoints if _lb.labelId === _lp.labelId
      _pd  <- panoData if _lb.panoId === _pd.panoId
      _us  <- userStats if _lb.userId === _us.userId
      _ser <- streetEdgeRegions if _lb.streetEdgeId === _ser.streetEdgeId
      _ur  <- userRoles if _us.userId === _ur.userId
      if _pd.source === viewer
      if _lp.lat.isDefined && _lp.lng.isDefined
    } yield (_lb, _lp, _pd, _lb.labelTypeName, _ser.regionId, _ur.role === Role.Ai && hasPlacedType(_lb))

    galleryProjection(_labelInfo, Set.empty, userId)
  }

  // The label and its joins that every Gallery query starts from, before galleryProjection adds the rest: the label,
  // its point and pano data, its type name, the region it sits in, and whether it shows the AI badge.
  private type GalleryLabelInfoRep =
    (LabelTableDef, LabelPointTableDef, PanoDataTableDef, Rep[String], Rep[Int], Rep[Boolean])
  private type GalleryLabelInfo = (Label, LabelPoint, PanoData, String, Int, Boolean)

  /**
   * Turns a Gallery base query into the rows Gallery's label metadata is read from.
   *
   * Shared by the filtered query and the by-id review-list query (#5444) so the two can never drift into returning
   * differently-shaped rows. The AI validation is joined in either way — Gallery shows it — while filtering on
   * it is the caller's business, and an empty `aiValOptions` means no filtering at all.
   *
   * @param labelInfo    The label and its point/pano/region/AI-author joins.
   * @param aiValOptions Set of AI validations to filter for: correct, incorrect, unsure, and/or unvalidated. Empty
   *                     applies no AI-validation filtering.
   * @param userId       User ID of the user requesting the labels, for their own vote on each label.
   * @param votableOnly  Keep only labels this user can still vote on: not their own, and without a vote of theirs on
   *                     the type the label has now (#6242).
   * @return             Query object yielding the labels, unordered.
   */
  private def galleryProjection(
      labelInfo: Query[GalleryLabelInfoRep, GalleryLabelInfo, Seq],
      aiValOptions: Set[String],
      userId: String,
      votableOnly: Boolean = false
  ): Query[LabelValidationMetadataRep, LabelValidationMetadata, Seq] = {
    val _labelInfoWithAIValidation = labelInfo
      .joinLeft(aiValidations)
      .on { case ((lb, _, _, _, _, _), aiv) => lb.labelId === aiv.map(_.labelId) }
      .map { case ((lb, lp, pd, labelType, regionId, showAiBadge), aiv) =>
        (lb, lp, pd, labelType, regionId, showAiBadge, aiv.flatMap(v => v))
      }

    // Filter labels based on how the AI validated them. If no filters provided, do no filtering here.
    val _labelsFilteredByAiValidation = {
      var query = _labelInfoWithAIValidation
      if (aiValOptions.nonEmpty) {
        // Remove labels whose AI validation matches a result that wasn't requested (keeping unvalidated labels).
        if (!aiValOptions.contains("correct"))
          query = query.filterNot { case (_, _, _, _, _, _, aiv) =>
            aiv.map(_.validationResult === ValidationOption.Agree).getOrElse(false)
          }
        if (!aiValOptions.contains("incorrect"))
          query = query.filterNot { case (_, _, _, _, _, _, aiv) =>
            aiv.map(_.validationResult === ValidationOption.Disagree).getOrElse(false)
          }
        if (!aiValOptions.contains("unsure"))
          query = query.filterNot { case (_, _, _, _, _, _, aiv) =>
            aiv.map(_.validationResult === ValidationOption.Unsure).getOrElse(false)
          }
        if (!aiValOptions.contains("unvalidated"))
          query = query.filter { case (_, _, _, _, _, _, aiv) => aiv.isDefined }
      }
      query
    }

    // Join with user validations and pre-aggregated comments.
    val _userValidations       = labelValidations.filter(_.userId === userId)
    val _labelInfoWithUserVals = for {
      (((lb, lp, pd, labelType, regionId, showAiBadge, aiv), uv), comments) <-
        _labelsFilteredByAiValidation
          .joinLeft(_userValidations)
          // Only the vote cast on the type the label has now: votes on a type it lost don't count, and a validator
          // who voted on both would otherwise list the label twice (#3671).
          .on { case ((lb, _, _, _, _, _, _), v) => lb.labelId === v.labelId && v.isCurrent(lb) }
          .joinLeft(commentsAggregated)
          .on { case (((lb, _, _, _, _, _, _), _), comments) => lb.labelId === comments.labelId }
      if (uv.isEmpty && lb.userId =!= userId) || !votableOnly
    } yield LabelValidationMetadataRep(
      labelId = lb.labelId,
      labelType = labelType,
      panoId = lb.panoId,
      panoSource = pd.source,
      expired = pd.expired,
      imageCaptureDate = pd.captureDate,
      timestamp = lb.timeCreated,
      location = (lp.lat, lp.lng),
      pov = (lp.heading.asColumnOf[Double], lp.pitch.asColumnOf[Double], lp.zoom),
      canvas = (lp.canvasX, lp.canvasY, lp.canvasWidth, lp.canvasHeight),
      severity = lb.severity,
      description = lb.description,
      street = (lb.streetEdgeId, regionId, lp.streetSide),
      validationInfo = (lb.agreeCount, lb.disagreeCount, lb.unsureCount, lb.correct, uv.map(_.validationResult),
        aiv.map(_.validationResult)),
      tags = lb.tags,
      cameraLocation = (pd.lat, pd.lng),
      // Placeholder for AI tags (present and not present), since we don't show those on Gallery right now.
      aiTags = None.asInstanceOf[Option[List[String]]].asColumnOf[Option[List[String]]],
      aiTagsNotPresent = None.asInstanceOf[Option[List[String]]].asColumnOf[Option[List[String]]],
      aiGenerated = showAiBadge,
      comments = comments.flatMap(_.comments), // pre-aggregated comments string from VIEW
      fromCurrentUser = lb.userId === userId.bind,
      pano = (pd.width, pd.height, pd.tileWidth, pd.tileHeight, pd.cameraHeading, pd.cameraPitch, pd.cameraRoll,
        pd.copyright, pd.license, pd.address)
    )

    _labelInfoWithUserVals
  }

  /**
   * Records (or updates) a user's agree/contest vote on their own incorrectly-validated label (#2996). Preserves any
   * existing note on the row — the vote and the note are independent.
   *
   * @param labelId The label being voted on.
   * @param userId  The voting user; must own the label or this is a no-op.
   * @param agrees  True = agrees it was a mistake; false = contests it (claims it was correct).
   * @return        True if the vote was recorded; false if the label isn't the user's.
   */
  def recordMistakeVote(labelId: Int, userId: String, agrees: Boolean): DBIO[Boolean] = {
    labelsUnfiltered.filter(l => l.labelId === labelId && l.userId === userId).exists.result.flatMap { owns =>
      if (!owns) DBIO.successful(false)
      else
        sqlu"""
          INSERT INTO user_mistake_response (label_id, user_id, agrees)
          VALUES ($labelId, $userId, $agrees)
          ON CONFLICT (label_id, user_id)
          DO UPDATE SET agrees = EXCLUDED.agrees, created_at = now()
        """.map(_ => true)
    }
  }

  /**
   * Records (or updates) a user's note on their own incorrectly-validated label (#2996). The note stands alone — it
   * preserves any existing vote and does not require one (a note-only row has `agrees` NULL).
   *
   * @param labelId The label being annotated.
   * @param userId  The user; must own the label or this is a no-op.
   * @param comment The note (None clears it).
   * @return        True if the note was recorded; false if the label isn't the user's.
   */
  def recordMistakeNote(labelId: Int, userId: String, comment: Option[String]): DBIO[Boolean] = {
    labelsUnfiltered.filter(l => l.labelId === labelId && l.userId === userId).exists.result.flatMap { owns =>
      if (!owns) DBIO.successful(false)
      else
        sqlu"""
          INSERT INTO user_mistake_response (label_id, user_id, comment)
          VALUES ($labelId, $userId, $comment)
          ON CONFLICT (label_id, user_id)
          DO UPDATE SET comment = EXCLUDED.comment, created_at = now()
        """.map(_ => true)
    }
  }

  /**
   * Get user's labels most recently validated as incorrect.
   * @param userId    ID of the user who made these mistakes.
   * @param labelType Label types where we are looking for mistakes.
   * @return          Query object to get the labels.
   */
  def getValidatedLabelsForUserQuery(
      userId: String,
      labelType: LabelType
  ): Query[LabelMetadataUserDashRep, LabelMetadataUserDash, Seq] = {
    // Attach comments to validations using a left join.
    val _validationsWithComments = labelValidations
      .joinLeft(validationTaskComments)
      .on((v, c) => v.missionId === c.missionId && v.labelId === c.labelId && v.labelType === c.labelType)

    // Grab validations and associated label information for the given user's labels.
    val _validations = for {
      _lb      <- labelsWithExcludedUsers
      _lp      <- labelPoints if _lb.labelId === _lp.labelId
      _pd      <- panoData if _lb.panoId === _pd.panoId
      (_v, _c) <- _validationsWithComments if _lb.labelId === _v.labelId && _v.labelType === _lb.labelType
      _us      <- userStats if _v.userId === _us.userId
      if _lb.userId === userId &&                            // Only include the given user's labels.
        _v.userId =!= userId &&                              // Exclude cases where the user validated their own label.
        _v.validationResult === ValidationOption.Disagree && // Only times when users validated as incorrect.
        _us.excluded === false &&                            // Don't use validations from excluded users
        _us.highQuality === true && // For now, we only include validations from high quality users.
        _pd.expired === false &&    // Only include those with non-expired imagery.
        _lb.correct.isDefined && _lb.correct === false && // Exclude outlier validations on a correct label.
        _lb.labelType === labelType &&                    // Only include given label types.
        // Drop labels the user has already agreed/disagreed on, so answered mistakes don't reappear (#2996).
        !mistakeResponses.filter(r => r.labelId === _lb.labelId && r.userId === userId).exists
    } yield LabelMetadataUserDashRep(
      labelId = _lb.labelId,
      panoId = _lb.panoId,
      panoSource = _pd.source,
      copyright = _pd.copyright,
      license = _pd.license,
      pov = (_lp.heading.asColumnOf[Double], _lp.pitch.asColumnOf[Double], _lp.zoom.asColumnOf[Double]),
      canvasX = _lp.canvasX,
      canvasY = _lp.canvasY,
      canvasWidth = _lp.canvasWidth,
      canvasHeight = _lp.canvasHeight,
      labelType = _lb.labelTypeName,
      timeValidated = _v.endTimestamp,
      validatorComment = _c.map(_.comment)
    )

    // Don't drop `.subquery`: without it the two sorts flatten into one ORDER BY that Postgres rejects.
    _validations
      .sortBy(r => (r.labelId, r.timeValidated.desc))
      .distinctOn(_.labelId)
      .subquery
      .sortBy(_.timeValidated.desc)
  }

  /**
   * Query for all submitted labels with the metadata needed for the label map. If provided, filters for only the
   * given regions/routes/AI-validation results and/or labels within the given bounding box. Returns the query so
   * callers can stream it from the db with `db.stream` (#3932).
   */
  def getLabelsForLabelMap(
      regionIds: Seq[Int],
      routeIds: Seq[Int],
      aiValOptions: Seq[String],
      bbox: Option[LatLngBBox]
  ): Query[LabelForLabelMapRep, LabelForLabelMap, Seq] = {
    // Label IDs with at least one validation from an Administrator or Owner.
    val _adminValidatedLabelIds = for {
      _lv <- labelValidations
      _ur <- userRoles if _lv.userId === _ur.userId && (_ur.role inSet Role.ADMIN_ROLES)
    } yield _lv.labelId

    // Filtering on geom rather than lat/lng so the GIST index (label_point_geom_idx) serves the bbox; safe because
    // geom is NULL iff lat/lng are NULL (338.sql), which the lat/lng guard below already excludes.
    val _labelPointsInBbox: Query[LabelPointTableDef, LabelPoint, Seq] = bbox match {
      case Some(b) =>
        labelPoints.filter(_.geom.within(makeEnvelope(b.minLng, b.minLat, b.maxLng, b.maxLat, Some(4326))))
      case None => labelPoints
    }

    val _labels = for {
      (_l, _at, _us) <- labelsWithAuditTasksAndUserStats
      _lp            <- _labelPointsInBbox if _l.labelId === _lp.labelId
      _pd            <- panoData if _l.panoId === _pd.panoId
      _ser           <- streetEdgeRegions if _l.streetEdgeId === _ser.streetEdgeId
      _ur            <- userRoles if _us.userId === _ur.userId
      if (_ser.regionId inSetBind regionIds) || regionIds.isEmpty
      if _lp.lat.isDefined && _lp.lng.isDefined // LabelForLabelMapRep's shape relies on these being NOT NULL.
    } yield (_l, _lp, _us.highQuality, _l.labelTypeName, _pd.expired, _pd.hasBackup, _ur.role === Role.Ai)

    // Get AI validations.
    val _labelInfoWithAIValidation = _labels
      .joinLeft(aiValidations)
      .on { case ((l, _, _, _, _, _, _), aiv) => l.labelId === aiv.map(_.labelId) }
      .map { case ((l, lp, highQuality, labelType, expired, hasBackup, isAiUser), aiv) =>
        (l, lp, highQuality, labelType, expired, hasBackup, isAiUser, aiv.flatMap(v => v))
      }

    // Filter labels based on how the AI validated them. If no filters provided, do no filtering here.
    val _labelsFilteredByAiValidation = {
      var query = _labelInfoWithAIValidation
      if (aiValOptions.nonEmpty) {
        // Remove labels whose AI validation matches a result that wasn't requested (keeping unvalidated labels).
        if (!aiValOptions.contains("correct"))
          query = query.filterNot { case (_, _, _, _, _, _, _, aiv) =>
            aiv.map(_.validationResult === ValidationOption.Agree).getOrElse(false)
          }
        if (!aiValOptions.contains("incorrect"))
          query = query.filterNot { case (_, _, _, _, _, _, _, aiv) =>
            aiv.map(_.validationResult === ValidationOption.Disagree).getOrElse(false)
          }
        if (!aiValOptions.contains("unsure"))
          query = query.filterNot { case (_, _, _, _, _, _, _, aiv) =>
            aiv.map(_.validationResult === ValidationOption.Unsure).getOrElse(false)
          }
        if (!aiValOptions.contains("unvalidated"))
          query = query.filter { case (_, _, _, _, _, _, _, aiv) => aiv.isDefined }
      }

      // Grab the columns that we need for the LabelForLabelMap case class.
      query.map { case (l, lp, highQuality, labelType, expired, hasBackup, isAiUser, aiv) =>
        LabelForLabelMapRep(
          labelId = l.labelId,
          streetEdgeId = l.streetEdgeId,
          auditTaskId = l.auditTaskId,
          labelType = labelType,
          lat = lp.lat,
          lng = lp.lng,
          correct = l.correct,
          hasValidations = l.agreeCount > 0 || l.disagreeCount > 0 || l.unsureCount > 0,
          hasAdminValidation = l.labelId.in(_adminValidatedLabelIds),
          aiValidation = aiv.map(_.validationResult),
          expired = expired,
          hasBackup = hasBackup.getOrElse(false),
          highQualityUser = highQuality,
          severity = l.severity,
          tags = l.tags,
          aiGenerated = isAiUser
        )
      }
    }

    // Filter for labels along the given route. Distance experimentally set to 30 meters.
    val _labelsNearRoute = if (routeIds.nonEmpty) {
      (for {
        _rs <- routeStreets if _rs.routeId inSetBind routeIds
        _se <- streetEdgeTable.streetsUnfiltered if _rs.streetEdgeId === _se.streetEdgeId
        _l  <- _labelsFilteredByAiValidation if _se.streetEdgeId === _l.streetEdgeId ||
          _se.geom.distanceSphereD(makePoint(_l.lng.asColumnOf[Double], _l.lat.asColumnOf[Double]).setSRID(4326)) < 30d
      } yield _l).distinct
    } else {
      _labelsFilteredByAiValidation
    }

    _labelsNearRoute
  }

  /**
   * Returns all tags with a count of their usage.
   */
  def getTagCounts: DBIO[Seq[TagCount]] = {
    val _tags = for {
      _l      <- labels
      _lPoint <- labelPoints if _l.labelId === _lPoint.labelId
    } yield (_l.labelTypeName, _l.tags.unnest)

    // Count usage of tags by grouping by (labelType, tag).
    _tags
      .groupBy(labelTypeAndTag => labelTypeAndTag)
      .map { case ((labelType, tag), group) => (labelType, tag, group.length).mapTo[TagCount] }
      .result
  }

  /**
   * Counts of (label type, tag, severity) over labels that carry a severity, for the Data Quality tag-severity heatmap.
   *
   * Tags are a label array column, so they're unnested — a label contributes to one row per tag it carries. Severity is
   * returned raw (callers bucket it to the 1–3 scale). Deleted/tutorial/excluded-user labels are excluded via `labels`.
   * @return One row per (label type, tag, severity) combination in use.
   */
  def getTagSeverityCounts: DBIO[Seq[TagSeverityCountRow]] = {
    val rows = for {
      _l <- labels if _l.severity.isDefined
    } yield (_l.labelTypeName, _l.tags.unnest, _l.severity)

    rows
      .groupBy(row => row)
      .map { case ((labelType, tag, severity), group) =>
        (labelType, tag, severity, group.length).mapTo[TagSeverityCountRow]
      }
      .result
  }

  /**
   * Returns a list of labels submitted by the given user, either everywhere or just in the given region.
   */
  def getLabelLocations(userId: String, regionId: Option[Int] = None): DBIO[Seq[LabelLocation]] = {
    val _labels = for {
      _l   <- labelsWithExcludedUsers
      _lp  <- labelPoints if _l.labelId === _lp.labelId
      _at  <- auditTasks if _l.auditTaskId === _at.auditTaskId
      _ser <- streetEdgeRegions if _at.streetEdgeId === _ser.streetEdgeId
      _pd  <- panoData if _l.panoId === _pd.panoId
      if _l.userId === userId
      if regionId.isEmpty.asColumnOf[Boolean] || _ser.regionId === regionId.getOrElse(-1)
      if _lp.lat.isDefined && _lp.lng.isDefined
    } yield (
      _l.labelId,
      _l.auditTaskId,
      _l.panoId,
      _l.labelTypeName,
      _lp.lat,
      _lp.lng,
      _l.correct,
      _l.agreeCount > 0 || _l.disagreeCount > 0 || _l.unsureCount > 0,
      _pd.expired,
      _l.severity,
      _l.tags
    )

    // lat/lng are unwrapped here because doing it inside the query fails at runtime.
    _labels.result.map(_.map {
      case (labelId, auditTaskId, panoId, labelType, lat, lng, correct, hasValidations, expired, severity, tags) =>
        LabelLocation(labelId, auditTaskId, panoId, labelType, lat.get, lng.get, correct, hasValidations, expired,
          severity, tags)
    })
  }

  /**
   * Returns the geographic location (lat/lng) of a single label from its label point, if recorded.
   *
   * Backs the public shared-label spotlight page, which centers its nearby-labels minimap on the label. Reads the
   * label_point's stored lat/lng — the same coordinate the v3 rawLabels API emits as the label's geometry — so the
   * minimap and the API-fed markers agree on where the label sits.
   *
   * @param labelId The label whose location to look up.
   * @return `Some(LatLng)` if the label exists and has a recorded point location, `None` otherwise.
   */
  def getLabelLatLng(labelId: Int): DBIO[Option[LatLng]] = {
    labelPoints
      .filter(_.labelId === labelId)
      .map(lp => (lp.lat, lp.lng))
      .result
      .headOption
      .map {
        case Some((Some(lat), Some(lng))) => Some(LatLng(lat, lng))
        case _                            => None
      }
  }

  /**
   * Returns a count of the number of labels placed on each day there were labels placed.
   */
  def getLabelCountsByDate: DBIO[Seq[(OffsetDateTime, Int)]] = {
    labels
      .map(_.timeCreated.trunc("day"))
      .groupBy(day => day)
      .map { case (day, labelsThatDay) => (day, labelsThatDay.length) }
      .sortBy { case (day, _) => day }
      .result
  }

  /**
   * Select street_edge_id of street closest to lat/lng position.
   */
  def getStreetEdgeIdClosestToLatLng(lat: Double, lng: Double): DBIO[Int] = {
    streetEdgeTable.streetsWithTutorial
      .map(s => (s.streetEdgeId, s.geom.distanceSphereD(makePoint(lng.bind, lat.bind).setSRID(4326))))
      .sortBy { case (_, distance) => distance }
      .map { case (streetEdgeId, _) => streetEdgeId }
      .take(1)
      .result
      .head
  }

  /**
   * Select street_edge_id of the street closest to the lat/lng position, if one is within maxDistM meters.
   *
   * Unlike the uncapped variant above, this excludes the tutorial street (an exploreAddress session shouldn't drop a
   * user on it) and returns None rather than the globally-nearest street for a point far from the street network.
   */
  def getStreetEdgeIdClosestToLatLng(lat: Double, lng: Double, maxDistM: Double): DBIO[Option[Int]] = {
    streetEdgeTable.streets
      .map(s => (s.streetEdgeId, s.geom.distanceSphereD(makePoint(lng.bind, lat.bind).setSRID(4326))))
      .filter { case (_, distance) => distance < maxDistM }
      .sortBy { case (_, distance) => distance }
      .map { case (streetEdgeId, _) => streetEdgeId }
      .take(1)
      .result
      .headOption
  }

  /**
   * Select street_edge_id of the street closest to the lat/lng position for every lat/lng.
   *
   * Note that an attempt to take copy the Slick code from the function above and take a union between all the lat/lngs
   * to turn it into one query was unsuccessful, resulting in a stack overflow error. Maybe there is some other way to
   * use Slick syntax that more closely mirrors what we're doing in raw SQL below. Ultimately resorted to batching.
   * @param latLngs Seq of lat/lng pairs to find the closest street for.
   * @return Seq of street_edge_ids that are the closest street to the corresponding lat/lng in the input Seq.
   */
  def getStreetEdgeIdClosestToLatLngs(latLngs: Seq[(Double, Double)]): DBIO[Seq[Int]] = {
    if (latLngs.isEmpty) {
      DBIO.successful(Seq.empty)
    } else {
      // Build a VALUES clause with all points.
      val pointDataSql = latLngs.zipWithIndex
        .map { case ((lat, lng), idx) =>
          s"($idx, ST_SetSRID(ST_MakePoint($lng, $lat), 4326))"
        }
        .mkString(", ")

      sql"""
        SELECT closest_street.street_edge_id
        FROM (VALUES #$pointDataSql) AS point_data(idx, geom)
        CROSS JOIN LATERAL (
          SELECT street_edge_id
          FROM street_edge
          WHERE status = 'open'
          ORDER BY geom <-> point_data.geom
          LIMIT 1
        ) closest_street
        ORDER BY point_data.idx;
      """.as[Int]
    }
  }

  /**
   * Gets every label the user has placed in a set of regions, across all of their missions there, so Explore can show
   * them again instead of letting the user label the same thing twice.
   *
   * A label counts when either the mission it was placed in is filed under one of the regions, or the street it sits
   * on belongs to one. The two differ whenever a walk leaves its mission's region: a route is filed under the region
   * it starts in however far it runs (#3488), so going by the mission alone would hide a route's labels from a later
   * visit to the neighborhood they are actually in, and going by the street alone would drop a label that sits just
   * across a boundary from the mission it was placed in.
   *
   * Deliberately unscoped by mission or date: Explore loads these on every page load (not only on a resume) and uses
   * the whole set for the mission-complete "your labels" count and for the minimap, where the current pass and
   * earlier ones are told apart client-side by mission id and by `fromOutdatedImagery` (#4945). Narrowing the query
   * would silently change that count.
   *
   * @param regionIds Regions to get labels from.
   * @param userId    User to find labels for.
   * @return          The user's labels in those regions that have a lat/lng, with their audit task's freshness flag.
   */
  def getLabelsFromUserInRegions(regionIds: Seq[Int], userId: String): DBIO[Seq[ResumeLabelMetadata]] = {
    // Two index-driven branches under a UNION: a single join with an OR across mission and street region can't use an
    // index on either side, so Postgres would scan the whole mission table on every Explore load.
    val byMission = labels
      .join(missions)
      .on(_.missionId === _.missionId)
      .filter { case (_, _mission) => _mission.userId === userId && (_mission.regionId inSet regionIds) }
      .map(_._1.labelId)
    val byStreet = labels
      .join(streetEdgeRegions)
      .on(_.streetEdgeId === _.streetEdgeId)
      .filter { case (_label, _streetRegion) => _label.userId === userId && (_streetRegion.regionId inSet regionIds) }
      .map(_._1.labelId)
    val labelIds = byMission.union(byStreet)

    (for {
      // The base query's own audit_task join carries the outdated_imagery flag (#4945); a second join to audit_task
      // would slow a query Explore runs on every page load (see labelsWithAuditTasksAndUserStats). It also drops
      // tutorial labels, which sit on the tutorial street and would otherwise count for that street's region.
      (_label, _auditTask, _) <- labelsWithAuditTasksAndUserStats if _label.labelId in labelIds
      _labelPoint             <- labelPoints if _label.labelId === _labelPoint.labelId
      _panoData               <- panoData if _label.panoId === _panoData.panoId
      if _label.userId === userId && _labelPoint.lat.isDefined && _labelPoint.lng.isDefined
    } yield (_label, _label.labelTypeName, _labelPoint, _panoData.lat, _panoData.lng, _panoData.cameraHeading,
      _panoData.cameraPitch, _panoData.width, _panoData.height, _auditTask.outdatedImagery)
      .mapTo[ResumeLabelMetadata]).result
  }

  /**
   * Get the raw label data with filters applied.
   * This includes filters for bounding box, label types, tags, severity,
   * validation status, date ranges, and region information.
   *
   * @param filters The filters to apply to the label data
   * @return A query for label data that matches the filters
   */
  def getLabelDataWithFilters(
      filters: RawLabelFiltersForApi
  ): SqlStreamingAction[Vector[LabelDataForApi], LabelDataForApi, Effect] = {
    // TODO convert to Slick syntax now that we can use .makeEnvelope, .within, and array aggregation.
    var whereConditions = Seq.empty[SQLActionBuilder]

    // Apply filter precedence logic for location filters:
    // - If bbox is defined, it takes precedence over region filters
    // - If regionId is defined, it takes precedence over regionName

    if (filters.bbox.isDefined) {
      // BBox filter takes precedence over region filters.
      whereConditions :+= apiLabelsInBBox(filters.bbox.get)
    } else if (filters.regionId.isDefined) {
      // Region ID filter takes precedence over region name.
      whereConditions :+= sql"street_edge_region.region_id = ${filters.regionId.get}"
    } else if (filters.regionName.isDefined) {
      // Use region name if no bbox or region ID is provided.
      whereConditions :+= sql"region.name = ${filters.regionName.get}"
    }

    // Apply the rest of the existing filters.
    if (filters.labelTypes.isDefined && filters.labelTypes.get.nonEmpty) {
      whereConditions :+= sql"label.label_type = ANY(${SqlFragments.enumList(filters.labelTypes.get)}::label_type[])"
    }

    if (filters.tags.isDefined && filters.tags.get.nonEmpty) {
      whereConditions :+= tagWhereClause(filters.tags.get)
    }

    filters.severity.foreach { severityFilter =>
      val severityConditions = Seq(
        Option.when(severityFilter.severities.nonEmpty)(
          sql"label.severity = ANY(${severityFilter.severities.toSeq.sorted})"
        ),
        Option.when(severityFilter.includeNullSeverity)(sql"label.severity IS NULL")
      ).flatten
      if (severityConditions.nonEmpty) {
        whereConditions :+= sql"(".concat(SqlFragments.join(severityConditions, " OR ")).concat(sql")")
      }
    }

    if (filters.minSeverity.isDefined) {
      whereConditions :+= sql"label.severity >= ${filters.minSeverity.get}"
    }

    if (filters.maxSeverity.isDefined) {
      whereConditions :+= sql"label.severity <= ${filters.maxSeverity.get}"
    }

    filters.validationStatuses.foreach { statuses =>
      def condition(status: RawLabelValidationStatus): String = status match {
        case RawLabelValidationStatus.ValidatedCorrect   => "label.correct = TRUE"
        case RawLabelValidationStatus.ValidatedIncorrect => "label.correct = FALSE"
        case RawLabelValidationStatus.Unsure             =>
          "(label.correct IS NULL AND (label.agree_count > 0 OR label.disagree_count > 0 OR label.unsure_count > 0))"
        case RawLabelValidationStatus.Unvalidated =>
          "(label.correct IS NULL AND label.agree_count = 0 AND label.disagree_count = 0 AND label.unsure_count = 0)"
      }
      whereConditions :+= sql"(#${statuses.toSeq.sortBy(_.ordinal).map(condition).mkString(" OR ")})"
    }

    if (filters.startDate.isDefined) {
      whereConditions :+= sql"label.time_created >= ${filters.startDate.get}"
    }

    if (filters.endDate.isDefined) {
      whereConditions :+= sql"label.time_created <= ${filters.endDate.get}"
    }

    filters.labelSource.aiPlaced.foreach { aiPlaced =>
      whereConditions :+= sql"#${if (aiPlaced) "" else "NOT "}#${FilteredTables.isAiUser("label.user_id")}"
    }

    val contributors = Contributors(filters.highQualityUserOnly)

    // About 700 characters a label, so they are read only when asked for.
    val tagsConfidence = if (filters.includeTagsConfidence) "ai_assessment.tags_confidence::text" else "NULL"

    // In the order readAiLabel and readAiAssessment read them.
    val aiColumns: Seq[String] = Seq(
      "label_ai_info.model_id", "label_ai_info.model_training_date", "label_ai_info.confidence",
      "label_ai_info.api_version", "ai_assessment.validation_result::text", "ai_assessment.validation_confidence",
      "ai_assessment.validation_accuracy", "ai_assessment.validator_model_id", "ai_assessment.validator_training_date",
      "ai_assessment.validator_revision", "ai_assessment.tagger_model_id", "ai_assessment.tagger_training_date",
      "ai_assessment.tagger_revision", tagsConfidence, "ai_assessment.api_version", "ai_assessment.timestamp"
    )

    // Without the AI fields: a NULL for each and no joins, which add about a third to a whole-city read.
    val aiSelect: String = (if (filters.aiProvenance) aiColumns else aiColumns.map(_ => "NULL")).mkString(", ")
    val aiJoins: String  =
      if (!filters.aiProvenance) ""
      else
        """-- The model behind a label the AI placed, written with the label (ExploreService.submitAiLabelData).
          |LEFT JOIN label_ai_info ON label.label_id = label_ai_info.label_id
          |-- Only an assessment of the label's current type speaks to it (#3671), the newest if there are two.
          |-- LATERAL so a small request reads only its own labels' assessments.
          |LEFT JOIN LATERAL (
          |    SELECT label_ai_assessment.*
          |    FROM label_ai_assessment
          |    WHERE label_ai_assessment.label_id = label.label_id
          |      AND label_ai_assessment.label_type = label.label_type
          |    ORDER BY label_ai_assessment.timestamp DESC, label_ai_assessment.label_ai_assessment_id DESC
          |    LIMIT 1
          |) AS "ai_assessment" ON TRUE""".stripMargin

    sql"""
      SELECT label.label_id,
             label.user_id,
             label.pano_id,
             pano_data.source::text,
             label.label_type::text,
             label.severity,
             label.tags,
             label.description,
             label.time_created,
             user_stat.high_quality,
             label.street_edge_id,
             osm_way_at_fraction(label.street_edge_id, ST_LineLocatePoint(street_edge.geom, label_point.geom)) AS osm_way_id,
             region.region_id,
             region.name,
             label_point.street_side::text,
             label_point.centerline_offset_m,
             label.correct,
             label.agree_count,
             label.disagree_count,
             label.unsure_count,
             vals.validations,
             comms.comments,
             #${FilteredTables.isAiUser("label.user_id")},
             #$aiSelect,
             label.audit_task_id,
             label.mission_id,
             pano_data.capture_date,
             label_point.heading,
             label_point.pitch,
             label_point.zoom,
             label_point.canvas_x,
             label_point.canvas_y,
             label_point.canvas_width,
             label_point.canvas_height,
             label_point.pano_x,
             label_point.pano_y,
             pano_data.width AS pano_width,
             pano_data.height AS pano_height,
             pano_data.camera_heading,
             pano_data.camera_pitch,
             pano_data.camera_roll,
             label_point.lat,
             label_point.lng
      FROM #${apiLabelRows(contributors)}
      LEFT JOIN (
          -- Only votes that count, so the list adds up to agree/disagree/unsure_count.
          SELECT label_validation.label_id,
                 json_agg(json_build_object(
                   'user_id', label_validation.user_id,
                   'result', label_validation.validation_result,
                   'is_ai', EXISTS (
                     SELECT 1
                     FROM sidewalk_login.user_role
                     WHERE user_role.user_id = label_validation.user_id AND user_role.role = 'AI'
                   )
                 ) ORDER BY label_validation.label_validation_id)::text AS validations
          FROM #${FilteredTables.verdictVotes()}
          GROUP BY label_validation.label_id
      ) AS "vals" ON label.label_id = vals.label_id
      LEFT JOIN (
          -- Only commenters whose votes count, like vals above, so every user_id here could appear there (#5849).
          -- The label card's label_comments_agg view shows everyone, so this is its own aggregate. Comments are
          -- unique per (label, user, label_type), so the current-type join below is what makes it one per user.
          SELECT validation_task_comment.label_id,
                 json_agg(json_build_object(
                   'user_id', validation_task_comment.user_id,
                   'comment', validation_task_comment.comment,
                   'reason', validation_task_comment.reason,
                   'validation', label_validation.validation_result,
                   'time_created', validation_task_comment.timestamp
                 ) ORDER BY validation_task_comment.timestamp)::text AS comments
          FROM validation_task_comment
          INNER JOIN label ON validation_task_comment.label_id = label.label_id
              AND validation_task_comment.label_type = label.label_type
          LEFT JOIN label_validation ON validation_task_comment.label_id = label_validation.label_id
              AND validation_task_comment.user_id = label_validation.user_id
              AND validation_task_comment.label_type = label_validation.label_type
          WHERE validation_task_comment.user_id <> label.user_id
            AND #${FilteredTables.userCounts(None, "validation_task_comment.user_id", Contributors.NotExcluded)}
          GROUP BY validation_task_comment.label_id
      ) AS "comms" ON label.label_id = comms.label_id
      #$aiJoins
      WHERE """
      .concat(SqlFragments.allOf(whereConditions))
      .concat(sql"""
      ORDER BY label.label_id;
    """)
      .as[LabelDataForApi]
  }

  /** The labels `/v3/api/rawLabels` serves, as a FROM clause it shares with every count of them so none can drift. */
  private def apiLabelRows(contributors: Contributors): String =
    s"""${FilteredTables.labels(contributors = contributors)}
       |INNER JOIN label_point ON label.label_id = label_point.label_id
       |INNER JOIN street_edge ON label.street_edge_id = street_edge.street_edge_id
       |-- A street without a linked way yields no label; the way named is the one under the label (#5741).
       |INNER JOIN osm_way_street_edge_primary ON label.street_edge_id = osm_way_street_edge_primary.street_edge_id
       |INNER JOIN street_edge_region ON label.street_edge_id = street_edge_region.street_edge_id
       |INNER JOIN region ON street_edge_region.region_id = region.region_id
       |INNER JOIN pano_data ON label.pano_id = pano_data.pano_id
       |INNER JOIN user_stat ON label.user_id = user_stat.user_id""".stripMargin

  /** How `/v3/api/rawLabels` limits labels to a box, shared with their summary. A label with no position fails it. */
  private def apiLabelsInBBox(bbox: LatLngBBox): SQLActionBuilder =
    SqlFragments.overlapsBBox("label_point.geom", bbox)

  /** @return The labels `/v3/api/rawLabels` serves in the box, summed up. */
  def getLabelSummaryForApi(bbox: LatLngBBox): DBIO[DatasetLabelSummary] = {
    val captureDate: String = PanoDataTable.captureDateSql("pano_data.capture_date")
    case class SourceRow(
        source: String,
        labels: Int,
        aiLabels: Int,
        firstLabel: Option[OffsetDateTime],
        lastLabel: Option[OffsetDateTime],
        firstCapture: Option[String],
        lastCapture: Option[String],
        humanLabelers: Int,
        aiLabelers: Int,
        streets: LatLngBBox
    )
    given GetResult[SourceRow] = r =>
      SourceRow(
        r.nextString(),
        r.nextInt(),
        r.nextInt(),
        nextUtcTimeOption(r),
        nextUtcTimeOption(r),
        r.nextStringOption(),
        r.nextStringOption(),
        r.nextInt(),
        r.nextInt(),
        LatLngBBox(minLng = r.nextDouble(), minLat = r.nextDouble(), maxLng = r.nextDouble(), maxLat = r.nextDouble())
      )

    // Grouped by labeler first, so one pass over the labels gives both the counts and the labelers.
    sql"""
      WITH per_labeler AS (
          SELECT pano_data.source::text AS source,
                 label.user_id,
                 COUNT(*) AS labels,
                 MIN(label.time_created) AS first_label,
                 MAX(label.time_created) AS last_label,
                 MIN(#$captureDate) AS first_capture,
                 MAX(#$captureDate) AS last_capture,
                 ST_Extent(street_edge.geom) AS streets
          FROM #${apiLabelRows(Contributors.NotExcluded)}
          WHERE """
      .concat(apiLabelsInBBox(bbox))
      .concat(sql"""
          GROUP BY pano_data.source, label.user_id
      ), labelers AS (
          SELECT COUNT(*) FILTER (WHERE NOT labeler.is_ai) AS human, COUNT(*) FILTER (WHERE labeler.is_ai) AS ai
          FROM (
              SELECT DISTINCT per_labeler.user_id, #${FilteredTables.isAiUser("per_labeler.user_id")} AS is_ai
              FROM per_labeler
          ) AS labeler
      )
      SELECT per_labeler.source,
             SUM(per_labeler.labels),
             COALESCE(SUM(per_labeler.labels) FILTER (WHERE #${FilteredTables.isAiUser("per_labeler.user_id")}), 0),
             MIN(per_labeler.first_label),
             MAX(per_labeler.last_label),
             to_char(MIN(per_labeler.first_capture), 'YYYY-MM'),
             to_char(MAX(per_labeler.last_capture), 'YYYY-MM'),
             labelers.human,
             labelers.ai,
             ST_XMin(ST_Extent(per_labeler.streets::geometry)),
             ST_YMin(ST_Extent(per_labeler.streets::geometry)),
             ST_XMax(ST_Extent(per_labeler.streets::geometry)),
             ST_YMax(ST_Extent(per_labeler.streets::geometry))
      FROM per_labeler
      CROSS JOIN labelers
      GROUP BY per_labeler.source, labelers.human, labelers.ai
      ORDER BY per_labeler.source""")
      .as[SourceRow]
      .map { bySource =>
        DatasetLabelSummary(
          countBySource = bySource.map(row => row.source -> row.labels),
          aiLabels = bySource.map(_.aiLabels).sum,
          firstLabel = bySource.flatMap(_.firstLabel).minOption,
          lastLabel = bySource.flatMap(_.lastLabel).maxOption,
          firstImageCapture = bySource.flatMap(_.firstCapture).minOption,
          lastImageCapture = bySource.flatMap(_.lastCapture).maxOption,
          humanLabelers = bySource.headOption.fold(0)(_.humanLabelers),
          aiLabelers = bySource.headOption.fold(0)(_.aiLabelers),
          labeledStreets = bySource.map(_.streets).reduceOption(_.union(_))
        )
      }
  }

  def recentLabelsAvgLabelDate(n: Int): DBIO[Option[OffsetDateTime]] = {
    labels.sortBy(_.timeCreated.desc).take(n).map(_.timeCreated).result.map { dates =>
      if (dates.nonEmpty) {
        val avgDate: Long = dates.map(_.toInstant.toEpochMilli).sum / dates.length
        Some(Instant.ofEpochMilli(avgDate).atOffset(ZoneOffset.UTC))
      } else {
        None
      }
    }
  }

  def getOverallStatsForApi(
      filterLowQuality: Boolean,
      launchDate: String,
      avgRecentLabels: Option[OffsetDateTime]
  ): DBIO[ProjectSidewalkStats] = {
    val contributors = Contributors(filterLowQuality)
    val userFilter   = FilteredTables.contributorFilter(contributors)

    // The validation stats are reported three ways: combined (all votes), human (non-AI votes), and ai (AI votes).
    // Rather than hand-write ~150 nearly-identical SQL columns (and risk drift from projectSidewalkStatsConverter), we
    // generate the repetitive column lists from the shared, ordered LabelTable.validationStatSources and
    // LabelTable.validationStatLabelTypes. The parser reads columns in the same order, keeping the two in lockstep.
    val valSources: Seq[(String, String)] = LabelTable.validationStatSources
    val valTypes: Seq[(String, String)]   = LabelTable.validationStatLabelTypes
    // Per-label-type filter used in the outer aggregation; "overall" matches all label types.
    def ltCond(prefix: String, labelType: String): String =
      if (prefix == "overall") "" else s"label_type = '$labelType' AND "

    // (a) Top-level SELECT: for each source, the total validation count then validated/agreed/disagreed/accuracy/
    // has-a-validation per label type, in the exact order projectSidewalkStatsConverter reads them.
    val validationSelectCols: String = valSources
      .map { case (src, _) =>
        val perType = valTypes
          .map { case (pfx, _) =>
            s"""val_counts.${src}_${pfx}_validated,
               |             val_counts.${src}_${pfx}_agree,
               |             val_counts.${src}_${pfx}_disagree,
               |             1.0 * val_counts.${src}_${pfx}_agree / NULLIF(val_counts.${src}_${pfx}_validated, 0) AS ${src}_${pfx}_accuracy,
               |             val_counts.${src}_${pfx}_with_val""".stripMargin
          }
          .mkString(",\n             ")
        s"total_val_count.${src}_total,\n             $perType"
      }
      .mkString(",\n             ")

    // (b) Totals subquery: raw label_validation row counts split by source.
    val validationTotalsCols: String = valSources
      .map { case (src, filter) => s"COUNT(CASE WHEN $filter THEN 1 END) AS ${src}_total" }
      .mkString(",\n                 ")

    // (c) Inner per-label verdict subquery: for each source, the majority vote (1=agree, 2=disagree, 3=tie/none) and a
    // raw vote count (>0 means this source weighed in, used for has_a_validation).
    val validationVerdictCols: String = valSources
      .map { case (src, filter) =>
        s"""CASE
           |                         WHEN COUNT(CASE WHEN $filter AND validation_result = 'Agree' THEN 1 END)
           |                             > COUNT(CASE WHEN $filter AND validation_result = 'Disagree' THEN 1 END) THEN 1
           |                         WHEN COUNT(CASE WHEN $filter AND validation_result = 'Disagree' THEN 1 END)
           |                             > COUNT(CASE WHEN $filter AND validation_result = 'Agree' THEN 1 END) THEN 2
           |                         ELSE 3
           |                         END AS ${src}_mv,
           |                     COUNT(CASE WHEN $filter THEN 1 END) AS ${src}_votes""".stripMargin
      }
      .mkString(",\n                     ")

    // (d) Outer aggregation: per source and label type, count labels by their majority verdict.
    val validationAggCols: String = valSources
      .map { case (src, _) =>
        valTypes
          .map { case (pfx, labelType) =>
            val cond = ltCond(pfx, labelType)
            s"""COUNT(CASE WHEN ${cond}${src}_mv IN (1, 2) THEN 1 END) AS ${src}_${pfx}_validated,
               |                 COUNT(CASE WHEN ${cond}${src}_mv = 1 THEN 1 END) AS ${src}_${pfx}_agree,
               |                 COUNT(CASE WHEN ${cond}${src}_mv = 2 THEN 1 END) AS ${src}_${pfx}_disagree,
               |                 COUNT(CASE WHEN ${cond}${src}_votes > 0 THEN 1 END) AS ${src}_${pfx}_with_val""".stripMargin
          }
          .mkString(",\n                 ")
      }
      .mkString(",\n                 ")

    // One (alias, expression) list feeds both a subquery's columns and the top-level SELECT's, so they can't drift.
    def subqueryCols(cols: Seq[(String, String)]): String =
      cols.map { case (alias, expr) => s"$expr AS $alias" }.mkString(",\n                 ")
    def topLevelCols(subquery: String, cols: Seq[(String, String)]): String =
      cols.map { case (alias, _) => s"$subquery.$alias" }.mkString(",\n             ")

    // (e) Count and rating stats per label type, in the order projectSidewalkStatsConverter reads them. Unrated types
    // have no ratings to summarize, so their rating columns are NULL.
    val sevStatCols: Seq[(String, String)] = LabelType.ordered.flatMap { lt =>
      val col        = lt.name.toLowerCase
      val isType     = s"label.label_type = '${lt.name}'"
      val ratingCols = Seq(
        s"n_${col}_with_sev" -> s"COUNT(CASE WHEN $isType AND severity IS NOT NULL THEN 1 END)",
        s"${col}_sev_mean"   -> s"AVG(CASE WHEN $isType THEN severity END)",
        s"${col}_sev_sd"     -> s"STDDEV(CASE WHEN $isType THEN severity END)"
      )
      val ratingColsOrNull =
        if (lt.ratingScale == RatingScale.Unrated) ratingCols.map { case (alias, _) => alias -> "NULL" } else ratingCols
      (s"n_$col" -> s"COUNT(CASE WHEN $isType THEN 1 END)") +: ratingColsOrNull
    }

    // (f) How often the AI's vote matched the human and admin majority votes (1 = agree, 2 = disagree), across all
    // types and then per aiStatLabelTypes entry, in the order projectSidewalkStatsConverter reads them.
    val aiComparisons: Seq[(String, String)] = Seq(
      "ai_yes_mv_yes"    -> "ai_mv = 1 AND human_mv = 1",
      "ai_yes_mv_no"     -> "ai_mv = 1 AND human_mv = 2",
      "ai_no_mv_yes"     -> "ai_mv = 2 AND human_mv = 1",
      "ai_no_mv_no"      -> "ai_mv = 2 AND human_mv = 2",
      "ai_yes_admin_yes" -> "ai_mv = 1 AND admin_mv = 1",
      "ai_yes_admin_no"  -> "ai_mv = 1 AND admin_mv = 2",
      "ai_no_admin_yes"  -> "ai_mv = 2 AND admin_mv = 1",
      "ai_no_admin_no"   -> "ai_mv = 2 AND admin_mv = 2"
    )
    val aiStatCols: Seq[(String, String)] = (None +: LabelTable.aiStatLabelTypes.map(Some(_))).flatMap { labelType =>
      val prefix   = labelType.map(lt => s"${lt.name.toLowerCase}_").getOrElse("")
      val typeCond = labelType.map(lt => s"label_type = '${lt.name}' AND ").getOrElse("")
      aiComparisons.map { case (name, cond) => s"$prefix$name" -> s"COUNT(CASE WHEN $typeCond$cond THEN 1 END)" }
    }

    // Named here, not spliced in place: scalafmt gives up on the query below once it holds too many `#${...}` splices.
    val countedStreets  = FilteredTables.streets()
    val countedAudits   = FilteredTables.completedAudits(contributors = contributors)
    val aiLabelCountSql =
      FilteredTables.countWithAi(FilteredTables.labels(contributors = contributors), "label.user_id")

    // How old the imagery was when each label was placed; NULL (and so skipped) when the pano has no usable date.
    val ageWhenLabeled =
      s"(time_created - TO_TIMESTAMP(EXTRACT(epoch from ${PanoDataTable.captureDateSql("pano_data.capture_date")})))"

    sql"""
      SELECT '#$launchDate' AS launch_date,
             #${avgRecentLabels.map(avg => s"'$avg'").getOrElse("NULL")} AS avg_timestamp_last_100_labels,
             km_audited.km_audited AS km_audited,
             km_audited_no_overlap.km_audited_no_overlap AS km_audited_no_overlap,
             km_explored_multiple_users.km_explored_multiple_users AS km_explored_multiple_users,
             km_mapped.km_mapped AS km_mapped,
             km_needs_reaudit.km_needs_reaudit AS km_needs_reaudit,
             km_by_status.km_open,
             km_by_status.km_no_imagery,
             km_by_status.km_closed,
             km_by_status.km_disabled,
             users.total_users,
             users.audit_users,
             users.validation_users,
             users.registered_users,
             users.anon_users,
             users.turker_users,
             users.researcher_users,
             label_counts_and_severity.label_count,
             label_counts_and_severity.n_with_sev,
             ai_label_counts.ai AS ai_label_count,
             label_counts_and_severity.avg_label_timestamp,
             label_counts_and_severity.avg_age_when_labeled,
             label_counts_and_severity.stddev_label_timestamp,
             label_counts_and_severity.stddev_age_when_labeled,
             #${topLevelCols("label_counts_and_severity", sevStatCols)},
             #$validationSelectCols,
             #${topLevelCols("ai_stats", aiStatCols)}
      FROM (
          -- Effort: every completed audit's length, so a street audited three times counts three times.
          SELECT SUM(ST_Length(geom::geography)) / 1000 AS km_audited
          FROM #$countedStreets
          INNER JOIN #$countedAudits
              ON street_edge.street_edge_id = audit_task.street_edge_id
      ) AS km_audited, (
          -- Each street with a completed audit, once. km_mapped below is the stricter figure the site shows.
          SELECT SUM(ST_Length(geom::geography)) / 1000 AS km_audited_no_overlap
          FROM (
              SELECT DISTINCT street_edge.street_edge_id, geom
              FROM #$countedStreets
              INNER JOIN #$countedAudits
                  ON street_edge.street_edge_id = audit_task.street_edge_id
          ) distinct_streets
      ) AS km_audited_no_overlap, (
          -- Redundant-coverage km: streets with completed audits by ≥2 distinct (non-excluded) users. Mirrors the
          -- km_audited_no_overlap subquery but groups per street and keeps only those audited by 2+ people.
          -- Single-user km is derived (no_overlap − multiple_users) in projectSidewalkStatsConverter, so it is not
          -- selected here.
          SELECT COALESCE(SUM(ST_Length(geom::geography)) / 1000, 0) AS km_explored_multiple_users
          FROM (
              SELECT street_edge.street_edge_id, geom
              FROM #$countedStreets
              INNER JOIN #$countedAudits
                  ON street_edge.street_edge_id = audit_task.street_edge_id
              GROUP BY street_edge.street_edge_id, geom
              HAVING COUNT(DISTINCT audit_task.user_id) >= 2
          ) multi_user_streets
      ) AS km_explored_multiple_users, (
          -- The site's one "mapped" figure (#6092). Only good audits count, so the contributors filter doesn't apply.
          SELECT COALESCE(SUM(ST_Length(geom::geography)) / 1000, 0) AS km_mapped
          FROM #${FilteredTables.mappedStreets()}
      ) AS km_mapped, (
          -- Mapped km whose good audits all predate newer imagery (#4384): km_mapped minus km on today's imagery.
          SELECT COALESCE(SUM(ST_Length(geom::geography)) / 1000, 0) AS km_needs_reaudit
          FROM #${FilteredTables.streetsNeedingReaudit()}
      ) AS km_needs_reaudit, (
          -- Total street km by availability status (#3888 enum). The `open` bucket is the auditable-now network and is
          -- surfaced as `km_explorable`. The tutorial street is excluded from every bucket. COALESCE guards buckets a
          -- given city may have none of (e.g. no `disabled` streets), since the converter reads non-Option Doubles.
          SELECT COALESCE(SUM(len) FILTER (WHERE status = 'open'), 0)       AS km_open,
                 COALESCE(SUM(len) FILTER (WHERE status = 'no_imagery'), 0) AS km_no_imagery,
                 COALESCE(SUM(len) FILTER (WHERE status = 'closed'), 0)     AS km_closed,
                 COALESCE(SUM(len) FILTER (WHERE status = 'disabled'), 0)   AS km_disabled
          FROM (
              SELECT status, ST_Length(geom::geography) / 1000 AS len
              FROM street_edge
              WHERE #${FilteredTables.notTutorialStreet("street_edge.street_edge_id")}
          ) street_lengths
      ) AS km_by_status, (
          SELECT COUNT(DISTINCT(users.user_id)) AS total_users,
                 COUNT(CASE WHEN mission_type = 'validation' THEN 1 END) AS validation_users,
                 COUNT(CASE WHEN mission_type = 'audit' THEN 1 END) AS audit_users,
                 COUNT(DISTINCT(CASE WHEN role = 'Registered' THEN user_id END)) AS registered_users,
                 COUNT(DISTINCT(CASE WHEN role = 'Anonymous' THEN user_id END)) AS anon_users,
                 COUNT(DISTINCT(CASE WHEN role = 'Turker' THEN user_id END)) AS turker_users,
                 COUNT(DISTINCT(CASE WHEN role IN ('Researcher', 'Administrator', 'Owner') THEN user_id END)) AS researcher_users
          FROM (
              SELECT users_with_type.user_id, mission_type, user_role.role
              FROM (
                  SELECT DISTINCT(label_validation.user_id), 'validation' AS mission_type
                  FROM label_validation
                  UNION
                  -- Votes voided by the #4842 repair still mark their caster as a validation user.
                  SELECT DISTINCT(voided_label_validation.user_id), 'validation' AS mission_type
                  FROM voided_label_validation
                  UNION
                  SELECT DISTINCT(user_id), 'audit' AS mission_type
                  FROM audit_task
                  WHERE audit_task.completed = TRUE
              ) users_with_type
              INNER JOIN user_stat ON users_with_type.user_id = user_stat.user_id
              INNER JOIN user_role ON users_with_type.user_id = user_role.user_id
              WHERE #$userFilter
          ) users
      ) AS users, (
          SELECT COUNT(*) AS label_count,
                 COUNT(CASE WHEN severity IS NOT NULL THEN 1 END) AS n_with_sev,
                 to_timestamp(AVG(EXTRACT(EPOCH FROM time_created))) AS avg_label_timestamp,
                 AVG(#$ageWhenLabeled) AS avg_age_when_labeled,
                 -- STDDEV operates on seconds, then `* INTERVAL '1 second'` yields an interval so the spread is read as
                 -- a Duration (a standard deviation of dates is a duration/spread, not itself a date).
                 STDDEV(EXTRACT(EPOCH FROM time_created)) * INTERVAL '1 second' AS stddev_label_timestamp,
                 STDDEV(EXTRACT(EPOCH FROM #$ageWhenLabeled)) * INTERVAL '1 second' AS stddev_age_when_labeled,
                 #${subqueryCols(sevStatCols)}
          FROM #${FilteredTables.labels(contributors = contributors)}
          LEFT JOIN pano_data ON label.pano_id = pano_data.pano_id
      ) AS label_counts_and_severity, (
          #$aiLabelCountSql
      ) AS ai_label_counts, (
          -- Work-credit totals (#4842): votes voided by the off-target-markers repair count toward the per-source
          -- totals (the archive is human-only by construction). The verdict subqueries below use live votes only.
          SELECT #$validationTotalsCols
          FROM (
              SELECT user_id FROM label_validation
              UNION ALL
              SELECT user_id FROM voided_label_validation
          ) AS all_validations
          INNER JOIN user_stat ON all_validations.user_id = user_stat.user_id
          INNER JOIN user_role ON user_stat.user_id = user_role.user_id
          WHERE #$userFilter
      ) AS total_val_count, (
          SELECT #$validationAggCols
          FROM (
              -- One row per validated label: the majority verdict from each vote source plus that source's vote count.
              -- AI votes are baked into the label table's agree/disagree/correct columns, so we recompute from
              -- label_validation joined to role to separate human (role <> 'AI') from AI (role = 'AI') from combined.
              SELECT label.label_id, label.label_type::text,
                     #$validationVerdictCols
              FROM #${FilteredTables.labels(contributors = contributors)}
              INNER JOIN label_validation ON label.label_id = label_validation.label_id
                  AND #${FilteredTables.isVerdictVote()}
              INNER JOIN user_role ON label_validation.user_id = user_role.user_id
              GROUP BY label.label_id, label.label_type::text
          ) AS label_verdicts
      ) AS val_counts, (
          SELECT #${subqueryCols(aiStatCols)}
          FROM (
              SELECT label.label_id, label.label_type::text,
                     -- Note that we're doing majority vote with AI for simplicity. Should only be one vote from AI.
                     CASE
                         WHEN COUNT(CASE WHEN role = 'AI' AND validation_result = 'Agree' THEN 1 END)
                             > COUNT(CASE WHEN role = 'AI' AND validation_result = 'Disagree' THEN 1 END) THEN 1
                         WHEN COUNT(CASE WHEN role = 'AI' AND validation_result = 'Disagree' THEN 1 END)
                             > COUNT(CASE WHEN role = 'AI' AND validation_result = 'Agree' THEN 1 END) THEN 2
                         ELSE 3
                         END AS ai_mv,
                     CASE
                         WHEN COUNT(CASE WHEN role <> 'AI' AND validation_result = 'Agree' THEN 1 END)
                             > COUNT(CASE WHEN role <> 'AI' AND validation_result = 'Disagree' THEN 1 END) THEN 1
                         WHEN COUNT(CASE WHEN role <> 'AI' AND validation_result = 'Disagree' THEN 1 END)
                             > COUNT(CASE WHEN role <> 'AI' AND validation_result = 'Agree' THEN 1 END) THEN 2
                         ELSE 3
                         END AS human_mv,
                     CASE
                         WHEN COUNT(CASE WHEN role IN (#${Role.ADMIN_ROLES_SQL}) AND validation_result = 'Agree' THEN 1 END)
                             > COUNT(CASE WHEN role IN (#${Role.ADMIN_ROLES_SQL}) AND validation_result = 'Disagree' THEN 1 END) THEN 1
                         WHEN COUNT(CASE WHEN role IN (#${Role.ADMIN_ROLES_SQL}) AND validation_result = 'Disagree' THEN 1 END)
                             > COUNT(CASE WHEN role IN (#${Role.ADMIN_ROLES_SQL}) AND validation_result = 'Agree' THEN 1 END) THEN 2
                         ELSE 3
                         END AS admin_mv
              -- The same labels and votes as val_counts above.
              FROM #${FilteredTables.labels(contributors = contributors)}
              INNER JOIN label_validation ON label.label_id = label_validation.label_id
                  AND #${FilteredTables.isVerdictVote()}
              INNER JOIN user_role ON label_validation.user_id = user_role.user_id
              GROUP BY label.label_id, label.label_type::text
              HAVING COUNT(CASE WHEN user_role.role = 'AI' THEN 1 END) > 0
          ) AS majority_votes
      ) AS ai_stats;""".as[ProjectSidewalkStats].head
  }

  /**
   * Get label data necessary for AI validation and tag prediction.
   * @param labelId The ID of the label to get data for
   * @return A LabelDataForAi object containing label, label_point, and pano_data information if they exist
   */
  def getLabelDataForAi(labelId: Int): DBIO[Option[LabelDataForAi]] = {
    labels
      .join(labelPoints)
      .on(_.labelId === _.labelId)
      .join(panoData)
      .on { case ((label, point), pd) => label.panoId === pd.panoId }
      .filter { case ((label, point), pd) => label.labelId === labelId && pd.width.isDefined && pd.height.isDefined }
      .result
      .headOption
      .map(_.map { case ((label, point), pd) => LabelDataForAi(label.labelId, label.labelType, point, pd) })
  }

  /**
   * Get a list of labels for AI to validate: first those it hasn't failed on, prioritizing unvalidated labels on older
   * images, then those it has, the longest-ago failure first.
   * @param n The number of labels to retrieve
   * @param labelTypes The label types to pick from, which depend on the city's AI settings (#5832)
   * @param labelId Only consider this label, for re-assessing one label right after its type changed (#3671)
   * @param failedBefore Only consider labels the AI has failed on (true) or hasn't (false)
   * @return A sequence of LabelDataForAi objects to feed to the SidewalkAI API for validation
   */
  def getLabelsToValidateWithAi(
      n: Int,
      labelTypes: Set[LabelType],
      labelId: Option[Int] = None,
      failedBefore: Option[Boolean] = None
  ): DBIO[Seq[LabelDataForAi]] = {
    val possibleLabels = labels
      .filterOpt(labelId)(_.labelId === _)
      .filter(_.labelType inSet labelTypes)
      .join(userRoles)
      .on(_.userId === _.userId)
      .filter { case (l, ur) => ur.role =!= Role.Ai } // No labels created by AI
      // No labels the AI has already assessed as their current type; an assessment from before a type change is about
      // a different label (#3671).
      .joinLeft(aiData)
      .on { case ((l, _), (laa, _)) => laa.labelId === l.labelId && aiAssessmentIsCurrent(l, laa) }
      .filter { case ((l, ur), ai) => ai.isEmpty }
      .joinLeft(labelAiFailures)
      .on { case (((l, _), _), laf) => l.labelId === laf.labelId }
      .filter { case (_, laf) => laf.map(_.retryable).getOrElse(true) } // No labels with a permanent failure
      .filterOpt(failedBefore) { case ((_, laf), failed) => laf.map(_.labelId).isDefined === failed }
      .map { case (((l, _), _), laf) => (l, laf.map(_.timestamp)) }

    possibleLabels
      .join(labelPoints)
      .on { case ((label, _), point) => label.labelId === point.labelId }
      .join(panoData)
      .on { case (((label, _), point), pd) => label.panoId === pd.panoId }
      .filter { case (((label, _), point), pd) =>
        pd.width.isDefined && pd.height.isDefined &&
        PanoSource.aiLabelTypesBySource
          .map { case (source, types) => pd.source === source && (label.labelType inSet types) }
          .reduce(_ || _)
      }
      .sortBy { case (((label, lastFailure), point), pd) =>
        (
          lastFailure.asc.nullsFirst,                  // Not failed on first, then longest-ago failure first
          label.correct.isDefined.asc,                 // Unsure/unvalidated first
          pd.captureDate.asc.nullsLast,                // Older images first
          ValidationQueuePolicy.totalVotes(label).asc, // Fewer validations first
          label.timeCreated.desc                       // More recently added labels first
        )
      }
      .map { case (((label, _), point), pd) => (label, point, pd) }
      .take(n)
      .result
      .map(_.map { case (label, point, pd) => LabelDataForAi(label.labelId, label.labelType, point, pd) })
  }

  /**
   * Get next temp label id to be used. That would be the max used + 1, or just 1 if no labels in this task.
   */
  def nextTempLabelId(userId: String): DBIO[Int] = {
    labelsUnfiltered.filter(_.userId === userId).map(_.temporaryLabelId).max.result.map(_.map(x => x + 1).getOrElse(1))
  }

  /** One user's live labels of one type on one pano: what a per-pano resubmission would duplicate or replace. */
  private def liveLabelsOnPano(panoId: String, userId: String, labelType: LabelType) =
    labelsUnfiltered.filter(l =>
      l.panoId === panoId && l.userId === userId && l.labelType === labelType && l.deleted === false
    )

  /** Counts a user's live labels of one type on one pano, which an AI resubmission must not duplicate (#5382). */
  def countLiveLabelsOnPano(panoId: String, userId: String, labelType: LabelType): DBIO[Int] =
    liveLabelsOnPano(panoId, userId, labelType).length.result

  /**
   * Soft-deletes a user's live labels of one type on one pano for a resubmission that replaces them (#5382). Only the
   * deletion columns change, so the label keeps its point, AI info and validations and can be restored. The caller
   * refreshes the user's accuracy, as [[LabelEditService.setDeleted]] does.
   * @return How many labels were deleted.
   */
  def softDeleteLabelsOnPano(
      panoId: String,
      userId: String,
      labelType: LabelType,
      deleterId: String,
      source: UiSource
  ): DBIO[Int] = {
    val (by, at, from) = LabelDeletion.fields(deleterId, Some(source))
    liveLabelsOnPano(panoId, userId, labelType).map(_.deletion).update((true, by, at, from))
  }

  /**
   * Gets the pano + point-of-view metadata needed to build a preview image URL for a set of labels.
   *
   * Scoped to the given label ids (typically a small recent-activity batch) so the join stays cheap. Returns the pano
   * id, imagery source, and the camera heading/pitch/zoom captured when the label was placed — enough to construct a
   * Street View Static thumbnail or to look up a saved crop.
   *
   * @param labelIds Label ids to fetch metadata for.
   * @return One row per label that has point and pano data.
   */
  def getPanoMetadataForLabels(labelIds: Seq[Int]): DBIO[Seq[LabelPanoMetadata]] = {
    (for {
      _label      <- labels if _label.labelId inSet labelIds
      _labelPoint <- labelPoints if _label.labelId === _labelPoint.labelId
      _panoData   <- panoData if _label.panoId === _panoData.panoId
    } yield (_label.labelId, _label.panoId, _panoData.source, _labelPoint.heading, _labelPoint.pitch, _labelPoint.zoom,
      _labelPoint.canvasWidth, _labelPoint.canvasHeight).mapTo[LabelPanoMetadata]).result
  }

  /**
   * Gets what the CV/ML tools need to cut a crop for each label and credit its imagery.
   *
   * @return One row per label whose pano has a known camera heading and pitch, ordered by label id.
   */
  def getLabelCVMetadata: StreamingDBIO[Seq[LabelCVMetadata], LabelCVMetadata] = {
    (for {
      _l  <- labels
      _lp <- labelPoints if _l.labelId === _lp.labelId
      _pd <- panoData if _l.panoId === _pd.panoId
      if _pd.cameraHeading.isDefined && _pd.cameraPitch.isDefined
    } yield (_l, _lp, _pd))
      .sortBy { case (_l, _, _) => _l.labelId }
      .map { case (_l, _lp, _pd) =>
        (
          _l.labelId,
          _pd.panoId,
          _l.labelTypeName,
          (_l.agreeCount, _l.disagreeCount, _l.unsureCount).mapTo[ValidationResultCounts],
          _pd.width,
          _pd.height,
          (_lp.panoX, _lp.panoY).mapTo[LocationXY],
          (_lp.canvasWidth, _lp.canvasHeight).mapTo[Dimensions],
          (_lp.canvasX, _lp.canvasY).mapTo[LocationXY],
          (_lp.heading, _lp.pitch, _lp.zoom).mapTo[POV],
          _pd.cameraHeading.asColumnOf[Double],
          _pd.cameraPitch.asColumnOf[Double],
          _pd.cameraRoll,
          _pd.source,
          _pd.copyright,
          _pd.license
        ).mapTo[LabelCVMetadata]
      }
      .result
  }

  /**
   * Every label the crop job could cut a crop for, with the pano's recorded dimensions — the frame `pano_x`/`pano_y`
   * are expressed in. Streamed rather than materialized because it is the whole label table; the job filters against
   * the crop store as rows arrive (#4865).
   *
   * Built on `labelsWithExcludedUsers`: an excluded user's labels are cropped like anyone else's, because they are
   * what an admin looks at to judge the exclusion and what a study of poor labeling behaviour is made of — and the
   * pano they were cut from expires long before the research does. Deleted and tutorial labels are left out; no
   * surface displays either.
   */
  def getCropCandidates: StreamingDBIO[Seq[CropCandidate], CropCandidate] = {
    (for {
      _l  <- labelsWithExcludedUsers
      _lp <- labelPoints if _l.labelId === _lp.labelId
      _pd <- panoData if _l.panoId === _pd.panoId
    } yield (_l.labelId, _l.labelType, _l.panoId, _lp.panoX, _lp.panoY, _pd.width, _pd.height)
      .mapTo[CropCandidate]).result
  }

  /**
   * Every label with no `label_crop` row, with what the crop job's reconcile pass needs to classify a crop it finds on
   * disk (#2660). Streamed like [[getCropCandidates]] — the whole label table on the first run — and on the same
   * roster, so the two passes agree on which labels have crops at all.
   */
  def getLabelsWithoutCropProvenance: StreamingDBIO[Seq[ProvenanceCandidate], ProvenanceCandidate] = {
    (for {
      ((_l, _lc), _ur) <- labelsWithExcludedUsers
        .joinLeft(labelCrops)
        .on(_.labelId === _.labelId)
        .joinLeft(userRoles)
        .on { case ((_l, _), _ur) => _l.userId === _ur.userId }
      if _lc.isEmpty
      _lp <- labelPoints if _l.labelId === _lp.labelId
      _pd <- panoData if _l.panoId === _pd.panoId
    } yield (
      _l.labelId,
      _l.labelType,
      _l.timeCreated,
      _l.panoId,
      _lp.panoX,
      _lp.panoY,
      _lp.canvasX,
      _lp.canvasY,
      _lp.canvasWidth,
      _lp.canvasHeight,
      _pd.width,
      _pd.height,
      _ur.map(_.role === Role.Ai).getOrElse(false)
    ).mapTo[ProvenanceCandidate]).result
  }

  /**
   * Returns daily label counts split by human vs AI creator and label type.
   *
   * Labels are bucketed into US/Pacific calendar dates via label.time_created. Tutorial and deleted
   * labels are always excluded. The quality filter mirrors the convention in getOverallStatsForApi:
   * when filterLowQuality is false, only administratively excluded users (user_stat.excluded) are
   * removed; when true, only high-quality users (user_stat.high_quality) are included.
   *
   * @param startDate        Inclusive lower bound on label.time_created (date cast to Pacific time);
   *                         no lower bound if None.
   * @param endDate          Inclusive upper bound on label.time_created; no upper bound if None.
   * @param filterLowQuality If true, restrict to user_stat.high_quality users; otherwise exclude
   *                         only user_stat.excluded users.
   * @return                 One row per (date, label type), sorted by date then label type.
   */
  def getDailyLabelStats(
      startDate: Option[LocalDate],
      endDate: Option[LocalDate],
      filterLowQuality: Boolean
  ): DBIO[Seq[DailyLabelStat]] = {
    val contributors = Contributors(filterLowQuality)
    val dateBounds   = Seq(
      startDate.map(d => sql"label.time_created >= $d::date"),
      endDate.map(d => sql"label.time_created < ($d::date + INTERVAL '1 day')")
    ).flatten

    sql"""
      SELECT CAST((label.time_created AT TIME ZONE 'America/Los_Angeles')::date AS TEXT) AS date,
             label.label_type::text,
             COUNT(CASE WHEN user_role.role IS DISTINCT FROM 'AI' THEN label.label_id END) AS human_labels,
             COUNT(CASE WHEN user_role.role = 'AI'               THEN label.label_id END) AS ai_labels
      FROM #${FilteredTables.labels(contributors = contributors)}
      LEFT JOIN sidewalk_login.user_role ON label.user_id = user_role.user_id
      WHERE """
      .concat(SqlFragments.allOf(dateBounds))
      .concat(sql"""
      GROUP BY (label.time_created AT TIME ZONE 'America/Los_Angeles')::date, label.label_type::text
      ORDER BY date ASC, label.label_type::text
    """)
      .as[DailyLabelStat]
  }

  /** SQL for `correct`: true if agrees outnumber disagrees, false if the reverse, empty on a tie. */
  private def majorityCorrect(agree: String, disagree: String): String =
    s"CASE WHEN $agree > $disagree THEN TRUE WHEN $disagree > $agree THEN FALSE END"

  /**
   * Adds a vote to (or, with a delta of -1, takes one from) a label's counts and updates `correct` to match.
   *
   * The math happens inside one UPDATE so that two votes landing on the same label at once can't both start from the
   * same old counts and overwrite each other (#5604).
   * @param delta 1 to add the vote, -1 to take it back.
   * @return The number of labels updated, either 0 or 1.
   */
  def addValidationVote(labelId: Int, option: ValidationOption, delta: Int): DBIO[Int] = {
    def change(o: ValidationOption): Int = if (option == o) delta else 0
    val (agree, disagree, unsure)        =
      (change(ValidationOption.Agree), change(ValidationOption.Disagree), change(ValidationOption.Unsure))
    // Each line reads the counts from before this UPDATE, so `correct` adds the change in again.
    sqlu"""
      UPDATE label
      SET agree_count = agree_count + $agree,
          disagree_count = disagree_count + $disagree,
          unsure_count = unsure_count + $unsure,
          correct = #${majorityCorrect(s"agree_count + $agree", s"disagree_count + $disagree")}
      WHERE label_id = $labelId"""
  }

  /**
   * Recounts agree/disagree/unsure counts and `correct` on labels from their validations.
   *
   * Must match `ValidationService`: only `FilteredTables.isVerdictVote` votes count, and a tie leaves `correct` empty.
   *
   * @param validatorId Only recount the labels this user validated; recount every label if None.
   * @return The number of labels whose counts changed.
   */
  def recalculateValidationCounts(validatorId: Option[String]): DBIO[Int] =
    recalculateValidationCountsWhere(validatorId match {
      case Some(id) => sql"WHERE label.label_id IN (SELECT label_id FROM label_validation WHERE user_id = $id)"
      case None     => sql""
    })

  /** Recounts one label, after a type change put a different set of its votes in play. */
  def recalculateValidationCountsForLabel(labelId: Int): DBIO[Int] =
    recalculateValidationCountsWhere(sql"WHERE label.label_id = $labelId")

  private def recalculateValidationCountsWhere(scope: SQLActionBuilder): DBIO[Int] = {
    sql"""
      UPDATE label
      SET (agree_count, disagree_count, unsure_count, correct) = (
          validation_count.n_agree, validation_count.n_disagree, validation_count.n_unsure, validation_count.is_correct
      )
      FROM (
          SELECT label_id, n_agree, n_disagree, n_unsure,
                 #${majorityCorrect("n_agree", "n_disagree")} AS is_correct
          FROM (
              SELECT label.label_id,
                     COUNT(*) FILTER (WHERE label_validation.validation_result = 'Agree') AS n_agree,
                     COUNT(*) FILTER (WHERE label_validation.validation_result = 'Disagree') AS n_disagree,
                     COUNT(*) FILTER (WHERE label_validation.validation_result = 'Unsure') AS n_unsure
              FROM label
              LEFT JOIN label_validation ON label.label_id = label_validation.label_id
                  AND #${FilteredTables.isVerdictVote()}
      """
      .concat(scope)
      .concat(sql"""
              GROUP BY label.label_id
          ) AS counts
      ) AS validation_count
      WHERE label.label_id = validation_count.label_id
          AND (label.agree_count, label.disagree_count, label.unsure_count, label.correct)
              IS DISTINCT FROM (
                  validation_count.n_agree, validation_count.n_disagree, validation_count.n_unsure,
                  validation_count.is_correct
              )
    """)
      .asUpdate
  }
}
