package models.route

import com.google.inject.ImplementedBy
import models.audit.{AuditTaskTable, NewTask, ResumableRouteTask}
import models.street.{StreetEdgeRegionTableDef, StreetEdgeTable}
import models.user.SidewalkUserTableDef
import models.utils.MyPostgresProfile
import models.utils.MyPostgresProfile.api.*
import play.api.db.slick.{DatabaseConfigProvider, HasDatabaseConfigProvider}

import javax.inject.{Inject, Singleton}
import scala.concurrent.ExecutionContext

case class UserRoute(
    userRouteId: Int,
    routeId: Int,
    userId: String,
    completed: Boolean,
    discarded: Boolean,
    paused: Boolean = false
)

class UserRouteTableDef(tag: slick.lifted.Tag) extends Table[UserRoute](tag, "user_route") {
  def userRouteId: Rep[Int]   = column[Int]("user_route_id", O.PrimaryKey, O.AutoInc)
  def routeId: Rep[Int]       = column[Int]("route_id")
  def userId: Rep[String]     = column[String]("user_id")
  def completed: Rep[Boolean] = column[Boolean]("completed", O.Default(false))
  def discarded: Rep[Boolean] = column[Boolean]("discarded", O.Default(false))
  def paused: Rep[Boolean]    = column[Boolean]("paused", O.Default(false))

  def * =
    (userRouteId, routeId, userId, completed, discarded, paused).mapTo[UserRoute]

  def route = foreignKey("user_route_route_id_fkey", routeId, TableQuery[RouteTableDef])(_.routeId)
  def user  = foreignKey("user_route_user_id_fkey", userId, TableQuery[SidewalkUserTableDef])(_.userId)
}

@ImplementedBy(classOf[UserRouteTable])
trait UserRouteTableRepository {}

@Singleton
class UserRouteTable @Inject() (
    protected val dbConfigProvider: DatabaseConfigProvider,
    auditTaskTable: AuditTaskTable,
    streetEdgeTable: StreetEdgeTable
)(using ec: ExecutionContext)
    extends UserRouteTableRepository
    with HasDatabaseConfigProvider[MyPostgresProfile] {

  val userRoutes          = TableQuery[UserRouteTableDef]
  val routes              = TableQuery[RouteTableDef]
  val routeStreets        = TableQuery[RouteStreetTableDef]
  val auditTaskUserRoutes = TableQuery[AuditTaskUserRouteTableDef]
  val streetEdgeRegions   = TableQuery[StreetEdgeRegionTableDef]
  val activeRoutes        = userRoutes.filter(ur => !ur.completed && !ur.discarded)

  /**
   * The regions a route walk runs through: the distinct regions of its route's streets. A route isn't confined to
   * the region it starts in (#3488), so anything a walk needs "for its neighborhood" needs it for all of these.
   *
   * @return Empty when the walk doesn't exist or its route has no streets.
   */
  def getRegionIds(userRouteId: Int): DBIO[Seq[Int]] = {
    userRoutes
      .filter(_.userRouteId === userRouteId)
      .join(routeStreets)
      .on(_.routeId === _.routeId)
      .join(streetEdgeRegions)
      .on { case ((_, routeStreet), streetRegion) => routeStreet.streetEdgeId === streetRegion.streetEdgeId }
      .map { case (_, streetRegion) => streetRegion.regionId }
      .distinct
      .result
  }

  /**
   * The user's in-progress route walk, if any — the walk that a bare /explore visit silently resumes.
   *
   * Paused walks are excluded: the user exited that route, so it only resumes on an explicit ?routeId= visit
   * (getActiveRouteOrCreateNew), never silently (#4833).
   *
   * Routes soft-deleted by their owner are excluded. A shared route can be deleted while someone else is partway
   * through it, and resuming one builds an inconsistent session — the mission is route-scoped off the user_route
   * while the task is not, because getRoute filters deleted routes — leaving the user unable to progress or to
   * fall back to normal exploration.
   */
  def getInProgressRoute(userId: String): DBIO[Option[UserRoute]] = {
    activeRoutes
      .filter(ur => ur.userId === userId && !ur.paused)
      .join(routes.filter(!_.deleted))
      .on(_.routeId === _.routeId)
      .map { case (userRoute, _) => userRoute }
      .result
      .headOption
  }

  def discardAllActiveRoutes(userId: String): DBIO[Int] = {
    activeRoutes.filter(_.userId === userId).map(_.discarded).update(true)
  }

  /**
   * Whether a street of this walk has ever been served to the user.
   *
   * Distance walked is deliberately not the signal: someone who opens a street and labels without moving has been in
   * the walk. It also separates a real walk from one created but never entered — picking up a route during onboarding
   * serves a tutorial task instead (see ExploreService), leaving the walk row-less.
   */
  def hasBeenWalked(userRouteId: Int): DBIO[Boolean] = {
    auditTaskUserRoutes.filter(_.userRouteId === userRouteId).exists.result
  }

  /**
   * Pause all of the user's active route walks. Unlike discarding, a paused walk keeps its progress and resumes
   * where it left off when the user explicitly re-enters the route via ?routeId= (#4833).
   */
  def pauseAllActiveRoutes(userId: String): DBIO[Int] = {
    activeRoutes.filter(ur => ur.userId === userId && !ur.paused).map(_.paused).update(true)
  }

  /**
   * Pause any active route walks for the given user that don't match the given routeId.
   */
  def pauseOtherActiveRoutes(routeId: Int, userId: String): DBIO[Int] = {
    activeRoutes.filter(x => x.routeId =!= routeId && x.userId === userId && !x.paused).map(_.paused).update(true)
  }

  /**
   * The user's active walk of the given route (un-pausing it if they had exited), or a brand new walk of it.
   *
   * @return The walk, paired with whether it already existed (a resumed walk) rather than being created here.
   */
  def getActiveRouteOrCreateNew(routeId: Int, userId: String): DBIO[(UserRoute, Boolean)] = {
    activeRoutes.filter(ar => ar.routeId === routeId && ar.userId === userId).result.headOption.flatMap {
      case Some(ur) if ur.paused =>
        userRoutes
          .filter(_.userRouteId === ur.userRouteId)
          .map(_.paused)
          .update(false)
          .map(_ => (ur.copy(paused = false), true))
      case Some(ur) => DBIO.successful((ur, true))
      case None     => insert(UserRoute(0, routeId, userId, completed = false, discarded = false)).map((_, false))
    }
  }

  /** @return Whether any street of the route is open, so a walk of it has somewhere to start. */
  def routeHasOpenStreet(routeId: Int): DBIO[Boolean] =
    routeStreets
      .filter(_.routeId === routeId)
      .join(streetEdgeTable.streets)
      .on(_.streetEdgeId === _.streetEdgeId)
      .exists
      .result

  /**
   * What a walk hands out next: the task to resume, else the earliest street in walking order not served yet. A street
   * that is no longer open is passed over, as it is in the list the page gets (selectTasksInRoute).
   *
   * @return None when the walk has run out of streets (#5906).
   */
  private def nextStep(walk: UserRoute): DBIO[Option[ResumableRouteTask | RouteStreet]] = {
    auditTaskTable.resumableRouteTask(walk.userRouteId).flatMap {
      case Some(openTask) => DBIO.successful(Some(openTask))
      case None           =>
        val servedStreets = auditTaskUserRoutes.filter(_.userRouteId === walk.userRouteId).map(_.routeStreetId)
        routeStreets
          .filter(routeStreet => routeStreet.routeId === walk.routeId && !(routeStreet.routeStreetId in servedStreets))
          .join(streetEdgeTable.streets)
          .on(_.streetEdgeId === _.streetEdgeId)
          .map { case (routeStreet, _) => routeStreet }
          .sortBy(_.position)
          .result
          .headOption
    }
  }

  /** @return Whether the walk still has a street to hand out, by the same pick [[getRouteTask]] makes. */
  def hasTaskLeft(walk: UserRoute): DBIO[Boolean] = nextStep(walk).map(_.isDefined)

  /**
   * Get the active audit_task for the given UserRoute. If there is none, create a new task and return it.
   * TODO this isn't a simple CRUD operation, so it should probably go in a Service file.
   *
   * @param currRoute
   * @param missionId
   */
  def getRouteTask(currRoute: UserRoute, missionId: Int): DBIO[Option[NewTask]] = {
    nextStep(currRoute).flatMap {
      case Some(openTask: ResumableRouteTask) =>
        auditTaskTable.selectTaskFromTaskId(
          openTask.auditTaskId,
          currRoute.userId,
          Some(openTask.routeStreetId),
          Some(openTask.position)
        )
      case Some(nextStreet: RouteStreet) =>
        auditTaskTable
          .selectANewTask(nextStreet.streetEdgeId, currRoute.userId, missionId, nextStreet.reverse,
            Some(nextStreet.routeStreetId), Some(nextStreet.position))
          .map(Some(_))
      case None => DBIO.successful(None)
    }
  }

  /**
   * Check if the given user route has been finished based on the audit_task table. Mark as complete if so.
   *
   * A street the labeler reported as imagery-less during this walk counts as done. It stays incomplete on purpose
   * (#4922), so requiring a completed audit for every street would leave the walk active after its last one (#5008).
   *
   * Only a save runs this. A walk that runs out of streets any other way is closed by the walker's next Explore visit
   * (ExploreService.closeIfNoTaskLeft).
   *
   * @param userRouteId
   */
  def updateCompleteness(userRouteId: Int): DBIO[Boolean] = {
    // Get the completed audit_tasks that are a part of this user_route.
    val userAudits = auditTaskUserRoutes
      .join(auditTaskTable.completedTasks)
      .on(_.auditTaskId === _.auditTaskId)
      .filter { case (link, _) => link.userRouteId === userRouteId }
    val reportedStreets = auditTaskTable.streetsReportedNoImageryDuringRoute(userRouteId)

    // Check if all streets in the route have a completed audit using an outer join. If so, mark as complete in db.
    userRoutes
      .join(routeStreets)
      .on(_.routeId === _.routeId)
      .joinLeft(userAudits)
      .on { case ((_, routeStreet), (link, _)) => routeStreet.routeStreetId === link.routeStreetId }
      .filter { case ((userRoute, routeStreet), userAudit) =>
        userRoute.userRouteId === userRouteId && userAudit.isEmpty && !(routeStreet.streetEdgeId in reportedStreets)
      }
      .exists
      .result
      .flatMap {
        case true  => DBIO.successful(false)
        case false => markCompleted(userRouteId).map(_ => true)
      }
  }

  def markCompleted(userRouteId: Int): DBIO[Int] =
    userRoutes.filter(_.userRouteId === userRouteId).map(_.completed).update(true)

  def discard(userRouteId: Int): DBIO[Int] =
    userRoutes.filter(_.userRouteId === userRouteId).map(_.discarded).update(true)

  def insert(newUserRoute: UserRoute): DBIO[UserRoute] = {
    (userRoutes returning userRoutes) += newUserRoute
  }
}
