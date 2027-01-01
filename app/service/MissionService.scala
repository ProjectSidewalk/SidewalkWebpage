package service

import com.google.inject.ImplementedBy
import formats.json.ExploreFormats.AuditMissionProgress
import formats.json.ValidateFormats.ValidationMissionProgress
import models.audit.AuditTaskTable
import models.label.LabelType
import models.mission.MissionTable.{distanceForLaterMissions, distancesForFirstAuditMissions}
import models.mission.{Mission, MissionTable, MissionType}
import models.route.{RouteTable, UserRoute}
import models.street.StreetEdgeTable
import models.user.SidewalkUserTable.aiUserId
import models.user.{SidewalkUserWithRole, UserAccountStateTable}
import models.utils.MyPostgresProfile
import models.utils.MyPostgresProfile.api.*
import play.api.Logger
import play.api.db.slick.{DatabaseConfigProvider, HasDatabaseConfigProvider}

import javax.inject.*
import scala.concurrent.{ExecutionContext, Future}

@ImplementedBy(classOf[MissionServiceImpl])
trait MissionService {
  def updateExploreProgressOnly(
      userId: String,
      missionId: Int,
      distanceProgress: Double,
      auditTaskId: Option[Int]
  ): DBIO[Option[Mission]]
  def resumeOrCreateNewAuditOnboardingMission(userId: String): DBIO[Option[Mission]]

  /**
   * The user's incomplete audit mission in the region or route walk, else a new one; a tutorial mission instead for a
   * user who hasn't finished the tutorial.
   *
   * @param revisitStreetId A requested street; if the user already explored it, it counts as distance left (#5692).
   * @return None when the region has no distance left to assign; callers decide what the session falls back to.
   */
  def resumeOrCreateNewAuditMission(
      userId: String,
      regionId: Int,
      userRoute: Option[UserRoute],
      revisitStreetId: Option[Int] = None
  ): DBIO[Option[Mission]]
  def resumeOrCreateNewAiExploreMission(regionId: Int): DBIO[Mission]
  def resumeOrCreateNewExploreAddressMission(userId: String): DBIO[Mission]
  def resumeOrCreateNewValidateMission(
      userId: String,
      missionType: MissionType,
      labelType: LabelType
  ): Future[Option[Mission]]
  def updateCompleteAndGetNextValidationMission(
      userId: String,
      missionId: Int,
      missionType: MissionType,
      labelsProgress: Int,
      labelType: Option[LabelType]
  ): Future[Option[Mission]]
  def updateValidationProgressOnly(
      userId: String,
      missionId: Int,
      labelsProgress: Int,
      labelsTotal: Int
  ): Future[Option[Mission]]
  def updateMissionTableValidate(
      user: SidewalkUserWithRole,
      missionProgress: ValidationMissionProgress,
      nextMissionLabelType: Option[LabelType]
  ): Future[Option[Mission]]
  def updateMissionTableExplore(userId: String, missionProgress: AuditMissionProgress): DBIO[Option[Mission]]
  def getCompletedExploreMissionsInRegion(userId: String, regionId: Int): Future[Seq[Mission]]
  def getMission(missionId: Int): Future[Option[Mission]]

  /** @return Whether every one of these missions exists and belongs to the user; true when there are none. */
  def allBelongToUser(missionIds: Set[Int], userId: String): Future[Boolean]
}

@Singleton
class MissionServiceImpl @Inject() (
    protected val dbConfigProvider: DatabaseConfigProvider,
    missionTable: MissionTable,
    auditTaskTable: AuditTaskTable,
    routeTable: RouteTable,
    streetEdgeTable: StreetEdgeTable,
    userAccountStateTable: UserAccountStateTable
)(using ec: ExecutionContext)
    extends MissionService
    with HasDatabaseConfigProvider[MyPostgresProfile] {

  private val logger = Logger(this.getClass)

  /**
   * Marks the given mission as complete and gets another mission in the given region if possible.
   */
  private def updateCompleteAndGetNextMission(
      userId: String,
      regionId: Int,
      missionId: Int,
      skipped: Boolean
  ): DBIO[Option[Mission]] = {
    val actions: Seq[String] = Seq("updateComplete", "getMission")
    queryMissionTableExploreMissions(
      actions, userId, Some(regionId), Some(false), Some(missionId), None, None, Some(skipped)
    )
  }

  /**
   * Updates the given mission's progress, marks as complete and gets another mission in the given region if possible.
   */
  def updateCompleteAndGetNextMission(
      userId: String,
      regionId: Int,
      missionId: Int,
      distanceProgress: Double,
      auditTaskId: Option[Int],
      skipped: Boolean
  ): DBIO[Option[Mission]] = {
    val actions: Seq[String] = Seq("updateProgress", "updateComplete", "getMission")
    queryMissionTableExploreMissions(
      actions, userId, Some(regionId), Some(false), Some(missionId), Some(distanceProgress), auditTaskId, Some(skipped)
    )
  }

  /**
   * Updates the distance_progress column of a mission using the helper method to prevent race conditions.
   */
  def updateExploreProgressOnly(
      userId: String,
      missionId: Int,
      distanceProgress: Double,
      auditTaskId: Option[Int]
  ): DBIO[Option[Mission]] = {
    queryMissionTableExploreMissions(
      Seq("updateProgress"), userId, None, None, Some(missionId), Some(distanceProgress), auditTaskId, None
    )
  }

  /**
   * Gets auditOnboarding mission the user started if one exists, o/w makes a new mission.
   */
  def resumeOrCreateNewAuditOnboardingMission(userId: String): DBIO[Option[Mission]] = {
    queryMissionTableExploreMissions(Seq("getMission"), userId, None, Some(true), None, None, None, None)
  }

  /**
   * Gets mission the user started in the region if one exists, o/w makes a new mission; may create a tutorial mission.
   *
   * @param userRoute When exploring along a saved route, the traversal to scope the mission to: the route walk gets
   *                  one mission sized to the route's length, separate from the user's region missions.
   */
  def resumeOrCreateNewAuditMission(
      userId: String,
      regionId: Int,
      userRoute: Option[UserRoute],
      revisitStreetId: Option[Int] = None
  ): DBIO[Option[Mission]] = {
    queryMissionTableExploreMissions(
      Seq("getMission"), userId, Some(regionId), Some(false), None, None, None, None, userRoute, revisitStreetId
    )
  }

  /**
   * Provides functionality for accessing mission table while a user is auditing while preventing race conditions.
   *
   * TODO: This function used to be in a synchronized block to prevent race conditions. Since upgrading our back end
   *       libraries, we could likely get around this by just using transactions. Not sure if this method is still
   *       useful as a single point of entry for editing the mission table. Former description kept below.
   *
   * The mission table functionality that is required while a user is auditing is all wrapped up into this function in
   * a synchronized block to prevent race conditions that were happening otherwise. Functionality includes retrieving
   * partially completed missions, updating the progress of a mission, marking a mission as complete, and creating a
   * new mission. These all work for both "audit" and "auditOnboarding" missions.
   *
   * @param actions Seq containing one or more of "updateProgress", "updateComplete", or "getMission"; required.
   * @param userId Always required.
   * @param regionId Only required if actions contains "getMission".
   * @param retakingTutorial Only required if actions contains "getMission".
   * @param missionId Only required if actions contains "updateProgress" or "updateComplete".
   * @param distanceProgress Only required if actions contains "updateProgress".
   * @param userRoute Only relevant if actions contains "getMission": scopes the mission to this route walk.
   * @param revisitStreetId Only relevant if actions contains "getMission": see resumeOrCreateNewAuditMission.
   */
  private def queryMissionTableExploreMissions(
      actions: Seq[String],
      userId: String,
      regionId: Option[Int],
      retakingTutorial: Option[Boolean],
      missionId: Option[Int],
      distanceProgress: Option[Double],
      auditTaskId: Option[Int],
      skipped: Option[Boolean],
      userRoute: Option[UserRoute] = None,
      revisitStreetId: Option[Int] = None
  ): DBIO[Option[Mission]] = {

    val updateProgressAction =
      if (actions.contains("updateProgress")) {
        missionTable.updateExploreProgress(missionId.get, distanceProgress.get, auditTaskId)
      } else {
        DBIO.successful(0)
      }

    val updateCompleteAction =
      if (actions.contains("updateComplete")) {
        val completeAction = missionTable.updateComplete(missionId.get)
        if (skipped.getOrElse(false)) {
          completeAction.flatMap(_ => missionTable.updateSkipped(missionId.get))
        } else {
          completeAction
        }
      } else {
        DBIO.successful(0)
      }

    val getMissionAction =
      if (actions.contains("getMission")) {
        userAccountStateTable
          .hasCompletedExploreTutorial(userId)
          .flatMap { completedOnboarding =>
            // If they still need to do tutorial or are retaking it.
            if (!completedOnboarding || retakingTutorial.get) {
              // If there is already an incomplete tutorial mission in the table then grab it, o/w make a new one.
              missionTable
                .getIncompleteAuditOnboardingMission(userId)
                .flatMap {
                  case Some(incompleteOnboardingMission) =>
                    DBIO.successful(Some(incompleteOnboardingMission))
                  case _ =>
                    missionTable.createAuditOnboardingMission(userId).map(Some(_))
                }
            } else if (userRoute.isDefined) {
              // Route session: one mission per route walk, sized to the route's full length. Never resumes or
              // creates the region-scoped missions below, and vice versa.
              missionTable
                .getCurrentMissionForRoute(userId, userRoute.get.userRouteId)
                .flatMap {
                  case Some(incompleteMission) =>
                    DBIO.successful(Some(incompleteMission))
                  case _ =>
                    routeTable.getRouteDistance(userRoute.get.routeId).flatMap { routeDistance =>
                      missionTable
                        .createNextAuditMission(userId, routeDistance, regionId.get, Some(userRoute.get.userRouteId))
                        .map(Some(_))
                    }
                }
            } else {
              // Non-tutorial mission: if there is an incomplete one in the table then grab it, o/w make a new one.
              missionTable
                .getCurrentMissionInRegion(userId, regionId.get)
                .flatMap {
                  case Some(incompleteMission) =>
                    DBIO.successful(Some(incompleteMission))
                  case _ =>
                    getNextAuditMissionDistance(userId, regionId.get, revisitStreetId).flatMap { nextMissionDistance =>
                      if (nextMissionDistance > 0) {
                        missionTable.createNextAuditMission(userId, nextMissionDistance, regionId.get).map(Some(_))
                      } else {
                        DBIO.successful(None)
                      }
                    }
                }
            }
          }
      } else {
        DBIO.successful(None) // If we are not trying to get a mission, return None.
      }

    val combinedAction =
      for {
        _      <- updateProgressAction
        _      <- updateCompleteAction
        result <- getMissionAction
      } yield result

    combinedAction.transactionally
  }

  /**
   * Returns existing entry in mission table for the AI user in the given region, or creates one if none exists.
   * @param regionId ID of the region for the mission
   * @return The existing or newly created AI mission wrapped in a DBIO action
   */
  def resumeOrCreateNewAiExploreMission(regionId: Int): DBIO[Mission] = {
    missionTable
      .getCurrentMissionInRegion(aiUserId, regionId)
      .flatMap {
        case Some(incompleteMission) => DBIO.successful(incompleteMission)
        case _                       => missionTable.createNextAuditMission(aiUserId, Double.PositiveInfinity, regionId)
      }
  }

  /**
   * Returns the user's incomplete exploreAddress mission, or creates one if none exists (#4451).
   *
   * Deliberately bypasses the tutorial check in queryMissionTableExploreMissions: address-drop-in
   * sessions skip the tutorial and go straight to the searched location.
   */
  def resumeOrCreateNewExploreAddressMission(userId: String): DBIO[Mission] = {
    missionTable
      .getIncompleteExploreAddressMission(userId)
      .flatMap {
        case Some(incompleteMission) => DBIO.successful(incompleteMission)
        case _                       => missionTable.createExploreAddressMission(userId)
      }
  }

  /**
   * Get the suggested distance in meters for the next mission this user does in this region.
   *
   * Capped at what's left (counting a revisited street) but never shorter than it, so it can't end partway along it.
   *
   * @param revisitStreetId A street the visit asked for; see resumeOrCreateNewAuditMission.
   * @return The mission distance in meters; 0 when the user has nothing left in the region.
   */
  private def getNextAuditMissionDistance(
      userId: String,
      regionId: Int,
      revisitStreetId: Option[Int]
  ): DBIO[Double] = {
    for {
      distRemaining: Double  <- auditTaskTable.getUnauditedDistance(userId, regionId)
      revisitDist: Double    <- revisitStreetId.map(revisitedStreetLength(userId, _)).getOrElse(DBIO.successful(0d))
      completedInRegion: Int <- missionTable.selectCompletedExploreMissions(userId, regionId).map(_.length)
    } yield {
      val naiveMissionDist: Double =
        if (completedInRegion >= distancesForFirstAuditMissions.length)
          distanceForLaterMissions
        else
          distancesForFirstAuditMissions(completedInRegion)
      math.min(distRemaining + revisitDist, math.max(naiveMissionDist, revisitDist))
    }
  }

  /**
   * A street's length if the user already explored it, which leaves it out of getUnauditedDistance; else 0.
   */
  private def revisitedStreetLength(userId: String, streetEdgeId: Int): DBIO[Double] =
    auditTaskTable.userHasAuditedStreet(streetEdgeId, userId).flatMap {
      case true  => streetEdgeTable.getServedStreetLength(streetEdgeId).map(_.getOrElse(0d))
      case false => DBIO.successful(0d)
    }

  /**
   * Either resumes or creates a new validation mission.
   * @param userId       User ID
   * @param missionType  Name of the mission type of the current validation mission {validation, labelmapValidation}
   * @param labelType    Label type to be validated for the next mission
   */
  def resumeOrCreateNewValidateMission(
      userId: String,
      missionType: MissionType,
      labelType: LabelType
  ): Future[Option[Mission]] = {
    val actions: Seq[String] = Seq("getValidationMission")
    queryMissionTableValidationMissions(actions, userId, None, Some(missionType), None, Some(labelType))
  }

  /**
   * Updates the current validation mission and returns a new validation mission.
   * @param userId           User ID of the current user
   * @param missionId        Mission ID for the current mission
   * @param missionType      Type of validation mission {validation, labelmapValidation}
   * @param labelsProgress   Number of labels the user validated
   * @param labelType        The label type that was validated during this mission.
   */
  def updateCompleteAndGetNextValidationMission(
      userId: String,
      missionId: Int,
      missionType: MissionType,
      labelsProgress: Int,
      labelType: Option[LabelType]
  ): Future[Option[Mission]] = {
    val actions: Seq[String] = Seq("updateProgress", "updateComplete", "getValidationMission")
    queryMissionTableValidationMissions(
      actions, userId, Some(missionId), Some(missionType), Some(labelsProgress), labelType
    )
  }

  /**
   * Updates labels_progress column of a mission using the helper method to prevent race conditions.
   *
   * Also marks the mission as complete if the user has validated all the labels. Added this to try and prevent a bug
   * where missions would have 10 out of 10 labels validated but still be marked as incomplete.
   * https://github.com/ProjectSidewalk/SidewalkWebpage/issues/3789
   */
  def updateValidationProgressOnly(
      userId: String,
      missionId: Int,
      labelsProgress: Int,
      labelsTotal: Int
  ): Future[Option[Mission]] = {
    val actions: Seq[String] =
      if (labelsProgress >= labelsTotal)
        Seq("updateProgress", "updateComplete")
      else
        Seq("updateProgress")
    queryMissionTableValidationMissions(actions, userId, Some(missionId), None, Some(labelsProgress), None)
  }

  /**
   * Provides functionality for accessing the mission table while the user is validating.
   * @param actions            Seq of actions to perform.
   * @param userId             User ID
   * @param missionId          The mission ID to be updated.
   * @param missionType        Type of validation mission {validation, labelmapValidation}
   * @param labelsProgress     Numbers of labels that have been validated
   * @param labelType          Label type to be validated for the next mission
   */
  private def queryMissionTableValidationMissions(
      actions: Seq[String],
      userId: String,
      missionId: Option[Int],
      missionType: Option[MissionType],
      labelsProgress: Option[Int],
      labelType: Option[LabelType]
  ): Future[Option[Mission]] = {

    val updateProgressAction =
      if (actions.contains("updateProgress")) {
        (missionId, labelsProgress) match {
          case (Some(mid), Some(progress)) =>
            missionTable.updateValidationProgress(mid, progress)
          case _ =>
            DBIO.successful(0)
        }
      } else {
        DBIO.successful(0)
      }

    // No skipped branch, unlike the Explore path: only Explore's onboarding can skip a mission.
    val updateCompleteAction =
      if (actions.contains("updateComplete")) missionTable.updateComplete(missionId.get)
      else DBIO.successful(0)

    val getMissionValidationAction =
      if (actions.contains("getValidationMission") && labelType.nonEmpty && missionType.nonEmpty) {
        for {
          currentMission <- missionTable.getCurrentValidationMission(userId, labelType.get, missionType.get)
          result         <-
            currentMission match {
              case Some(mission) =>
                DBIO.successful(Some(mission))
              case None =>
                val labelsToValidate: Int = missionTable.getNextValidationMissionLength(missionType.get)
                missionTable
                  .createNextValidationMission(userId, labelsToValidate, labelType.get, missionType.get)
                  .map(Some(_))
            }
        } yield result
      } else {
        DBIO.successful(None)
      }

    val combinedAction =
      for {
        _      <- updateProgressAction
        _      <- updateCompleteAction
        result <- getMissionValidationAction
      } yield result

    db.run(combinedAction.transactionally)
  }

  /**
   * Updates the MissionTable. If the current mission is completed, then retrieves a new mission.
   * @param user                     User ID
   * @param missionProgress          Metadata for this mission
   * @param nextMissionLabelType     Label type for the next mission
   */
  def updateMissionTableValidate(
      user: SidewalkUserWithRole,
      missionProgress: ValidationMissionProgress,
      nextMissionLabelType: Option[LabelType]
  ): Future[Option[Mission]] = {
    val missionId: Int      = missionProgress.missionId
    val userId: String      = user.userId
    val labelsProgress: Int = missionProgress.labelsProgress

    if (missionProgress.completed) {
      updateCompleteAndGetNextValidationMission(
        userId, missionId, missionProgress.missionType, labelsProgress, nextMissionLabelType
      )
    } else {
      updateValidationProgressOnly(userId, missionId, labelsProgress, missionProgress.labelsTotal)
    }
  }

  /**
   * Updates the progress of the audit mission in the database, creating a new mission if this one is complete.
   * @return Option[Mission] a new mission if the old one was completed, o/w None.
   */
  def updateMissionTableExplore(userId: String, missionProgress: AuditMissionProgress): DBIO[Option[Mission]] = {
    val missionId: Int   = missionProgress.missionId
    val regionId: Int    = missionProgress.regionId
    val skipped: Boolean = missionProgress.skipped

    missionTable
      .getMission(missionId)
      .flatMap { (mission: Option[Mission]) =>
        val missionType: Option[MissionType] = mission.map(_.missionType)
        if (missionType.contains(MissionType.AuditOnboarding)) {
          if (missionProgress.completed) {
            // Recorded before the next mission is picked, since picking it is what checks whether the tutorial is done.
            userAccountStateTable
              .markExploreTutorialCompleted(userId)
              .andThen(updateCompleteAndGetNextMission(userId, regionId, missionId, skipped))
          } else
            DBIO.successful(None)
        } else if (missionType.contains(MissionType.ExploreAddress)) {
          // exploreAddress missions are never completed and have no distance target, so only refresh the audit-task
          // linkage. The completed flag is ignored on purpose: honoring it would mark the mission complete and spawn a
          // new audit mission, breaking the never-completes invariant that keeps coverage untouched (#4451).
          missionTable.updateCurrentAuditTaskId(missionId, missionProgress.auditTaskId).map(_ => None)
        } else {
          if (missionProgress.distanceProgress.isEmpty)
            logger.error("Received null distance progress for audit mission.")
          val distProgress: Double     = missionProgress.distanceProgress.get
          val auditTaskId: Option[Int] = missionProgress.auditTaskId

          if (missionProgress.completed) {
            if (mission.exists(_.userRouteId.isDefined)) {
              // A route-scoped mission is the route walk itself, so completing it ends the session's goal — don't
              // spawn a follow-up region mission the user never asked for.
              queryMissionTableExploreMissions(
                Seq("updateProgress", "updateComplete"),
                userId,
                None,
                None,
                Some(missionId),
                Some(distProgress),
                auditTaskId,
                Some(skipped)
              )
            } else {
              updateCompleteAndGetNextMission(userId, regionId, missionId, distProgress, auditTaskId, skipped)
            }
          } else {
            updateExploreProgressOnly(userId, missionId, distProgress, auditTaskId)
          }
        }
      }
  }

  def getCompletedExploreMissionsInRegion(userId: String, regionId: Int): Future[Seq[Mission]] = {
    db.run(missionTable.selectCompletedExploreMissions(userId, regionId))
  }

  def getMission(missionId: Int): Future[Option[Mission]] = db.run(missionTable.getMission(missionId))

  def allBelongToUser(missionIds: Set[Int], userId: String): Future[Boolean] =
    db.run(missionTable.allBelongToUser(missionIds, userId))
}
