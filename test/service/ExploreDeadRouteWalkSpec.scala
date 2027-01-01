package service

import formats.json.ExploreFormats.*
import models.audit.{AuditTask, AuditTaskTableDef}
import models.mission.{Mission, MissionTableDef}
import models.region.RegionTableDef
import models.route.{
  AuditTaskUserRoute,
  AuditTaskUserRouteTableDef,
  Route,
  RouteStreet,
  RouteStreetTableDef,
  RouteTableDef,
  UserRoute,
  UserRouteTableDef
}
import models.street.{
  StreetEdgeIssue,
  StreetEdgeIssueTableDef,
  StreetEdgeIssueType,
  StreetEdgeRegionTableDef,
  StreetEdgeTable
}
import models.user.{UserAccountStateTable, UserAccountStateTableDef, UserCurrentRegionTableDef}
import models.utils.{IpAddress, MyPostgresProfile}
import models.utils.MyPostgresProfile.api.*
import org.scalatestplus.play.guice.GuiceOneAppPerSuite
import play.api.Application
import play.api.db.slick.DatabaseConfigProvider
import play.api.inject.guice.GuiceApplicationBuilder
import play.silhouette.api.util.PasswordInfo
import slick.dbio.DBIO
import util.SidewalkSpec

import java.time.OffsetDateTime
import java.util.concurrent.atomic.AtomicInteger
import scala.concurrent.{Await, ExecutionContext}
import scala.concurrent.duration.*

/**
 * DB-backed tests for #5906: a route walk with no street left to hand out is closed by the next Explore visit, which
 * then picks a region as it would for a user with no walk.
 *
 * `getDataForExplorePage` commits its own transaction, so the fixtures are committed too and swept in afterAll. A
 * street that isn't open is always one the spec seeded; no real street's status is touched. Each case uses at most one
 * real street, because CI's city is four streets in one region and the visit has to find another to serve.
 *
 * Requires a Postgres+PostGIS DB with a few open streets in a region (as in dev/CI); cancels otherwise.
 */
// BeforeAndAfterAll must be mixed in BEFORE GuiceOneAppPerSuite: linearization then runs afterAll inside the running
// app, rather than after the app (and its DB pool) has already been stopped.
class ExploreDeadRouteWalkSpec
    extends SidewalkSpec
    with org.scalatest.BeforeAndAfterAll
    with org.scalatest.LoneElement
    with GuiceOneAppPerSuite {

  override def fakeApplication(): Application =
    GuiceApplicationBuilder().disable[modules.ActorModule].build()

  private given ExecutionContext = app.injector.instanceOf[ExecutionContext]

  private val exploreService        = app.injector.instanceOf[ExploreService]
  private val authService           = app.injector.instanceOf[AuthenticationService]
  private val streetEdgeTable       = app.injector.instanceOf[StreetEdgeTable]
  private val userAccountStateTable = app.injector.instanceOf[UserAccountStateTable]
  // Keep the DatabaseConfig as a stable val and call .db.run inline; binding .db to its own val would infer a
  // path-dependent existential type that needs -language:existentials.
  private val dbConfig                   = app.injector.instanceOf[DatabaseConfigProvider].get[MyPostgresProfile]
  private def run[T](action: DBIO[T]): T = Await.result(dbConfig.db.run(action), 60.seconds)
  private def await[T](f: scala.concurrent.Future[T]): T = Await.result(f, 60.seconds)

  private val missions            = TableQuery[MissionTableDef]
  private val auditTasks          = TableQuery[AuditTaskTableDef]
  private val routes              = TableQuery[RouteTableDef]
  private val routeStreets        = TableQuery[RouteStreetTableDef]
  private val userRoutes          = TableQuery[UserRouteTableDef]
  private val auditTaskUserRoutes = TableQuery[AuditTaskUserRouteTableDef]
  private val streetEdgeIssues    = TableQuery[StreetEdgeIssueTableDef]
  private val streetEdgeRegions   = TableQuery[StreetEdgeRegionTableDef]

  /** Every throwaway user and street the suite creates, for afterAll to sweep. */
  private val createdUserIds   = scala.collection.mutable.Set[String]()
  private val createdStreetIds = scala.collection.mutable.Set[Int]()

  /** Distinguishes seeded routes' slugs; route.slug is globally unique (route_slug_idx). */
  private val slugCounter = AtomicInteger(0)

  /** An open, non-tutorial street and its region; cancels the case where the connected DB has none. */
  private def realStreet: (Int, Int) = run(
    streetEdgeRegions
      .join(streetEdgeTable.streets)
      .on(_.streetEdgeId === _.streetEdgeId)
      .join(TableQuery[RegionTableDef].filterNot(_.deleted))
      .on(_._1.regionId === _.regionId)
      .map { case ((streetEdgeRegion, _), _) => (streetEdgeRegion.streetEdgeId, streetEdgeRegion.regionId) }
      .sortBy { case (streetEdgeId, _) => streetEdgeId }
      .result
      .headOption
  ).getOrElse(cancel("No street/region rows in the connected DB; nothing to exercise."))

  /** Creates a throwaway anonymous user who is past the tutorial. */
  private def newTutorialGraduate(): String = {
    val generated = await(authService.generateUniqueAnonUser())
    val pwInfo    = PasswordInfo("bcrypt-sha256", "spec-only-not-a-hash", None)
    val user      = await(authService.createUser(generated, "credentials", pwInfo, oldUserId = None))
    createdUserIds += user.userId
    val _ = run(userAccountStateTable.markExploreTutorialCompleted(user.userId))
    user.userId
  }

  /**
   * Seeds a street of the spec's own in the region. It gets no street_edge_priority row, as a real street that isn't
   * open has none. The id is MAX + 1 because a dump inserts explicit ids without advancing the sequence.
   */
  private def insertStreet(regionId: Int, status: String): Int = {
    val streetId = run(
      (for {
        id <- sql"""INSERT INTO street_edge (street_edge_id, geom, x1, y1, x2, y2, way_type, status)
                    SELECT COALESCE(MAX(street_edge_id), 0) + 1,
                           ST_GeomFromText('LINESTRING(0 0, 0.001 0.001)', 4326), 0, 0, 0.001, 0.001,
                           'residential', $status::street_edge_status
                    FROM street_edge
                    RETURNING street_edge_id""".as[Int].head
        _ <- sqlu"INSERT INTO street_edge_region (street_edge_id, region_id) VALUES ($id, $regionId)"
      } yield id).transactionally
    )
    createdStreetIds += streetId
    streetId
  }

  /** Seeds a route over the streets, in order; returns its id. */
  private def insertRoute(userId: String, regionId: Int, streetIds: Int*): Int = {
    val n       = slugCounter.incrementAndGet()
    val routeId = run(
      (routes returning routes.map(_.routeId)) +=
        Route(
          0,
          userId,
          regionId,
          s"5906 spec route $n",
          s"spec-5906-route-$n",
          None,
          public = true,
          deleted = false,
          OffsetDateTime.now,
          0d,
          streetIds.size
        )
    )
    val _ = run(routeStreets ++= streetIds.zipWithIndex.map { case (streetId, position) =>
      RouteStreet(0, routeId, streetId, reverse = false, position = position)
    })
    routeId
  }

  /** Seeds a walk of the route whose one street was served and left unfinished; returns the walk's id. */
  private def insertWalkWithUnfinishedTask(userId: String, routeId: Int): Int = {
    val now = OffsetDateTime.now
    run((for {
      routeStreet <- routeStreets.filter(_.routeId === routeId).result.head
      walkId      <- (userRoutes returning userRoutes.map(_.userRouteId)) +=
        UserRoute(0, routeId, userId, completed = false, discarded = false)
      taskId <- (auditTasks returning auditTasks.map(_.auditTaskId)) +=
        AuditTask(0, None, userId, routeStreet.streetEdgeId, now, now, completed = false, 0d, 0d,
          startPointReversed = false, None, None, lowQuality = false, incomplete = false, stale = false,
          auditedDistanceM = None)
      _ <- auditTaskUserRoutes += AuditTaskUserRoute(0, walkId, taskId, routeStreet.routeStreetId)
    } yield walkId).transactionally)
  }

  /** The `/explore` visit; None is the all-regions-finished end state. */
  private def visit(
      userId: String,
      routeId: Option[Int] = None,
      resumeRoute: Boolean = true
  ): Option[ExplorePageData] = await(
    exploreService.getDataForExplorePage(userId, retakingTutorial = false, newRegion = false, routeId = routeId,
      resumeRoute = resumeRoute, regionId = None, streetEdgeId = None)
  )

  /**
   * Leaves a user's walk of a one-street route dead the way the page does: open the route, save the street, then report
   * it as imagery-less, which writes the report and nothing else.
   *
   * @return The route, its walk and the walk's mission.
   */
  private def walkLastStreetThenReportIt(userId: String): (Int, Int, Int) = {
    val (streetEdgeId, regionId) = realStreet
    val routeId                  = insertRoute(userId, regionId, streetEdgeId)
    val data                     = visit(userId, Some(routeId)).value
    val task                     = data.task.value
    val walkId                   = data.userRoute.value.userRouteId
    val now                      = OffsetDateTime.now
    val _                        = await(
      exploreService.submitExploreData(
        AuditTaskSubmission(
          missionProgress = AuditMissionProgress(data.mission.missionId, Some(0d), data.region.regionId,
            completed = false, task.auditTaskId, skipped = false),
          auditTask = TaskSubmission(task.edgeId, now, task.auditTaskId, Some(false), task.currentLat, task.currentLng,
            startPointReversed = false, None, now, requestUpdatedStreetPriority = false, task.routeStreetId),
          labels = Seq.empty,
          interactions = Seq.empty,
          environment = EnvironmentSubmission(None, None, None, None, None, None, None, None, None, "en", 100),
          panos = Seq.empty,
          userRouteId = Some(walkId),
          timestamp = now
        ),
        userId
      )
    )
    val _ = await(
      exploreService.insertNoImagery(
        StreetEdgeIssue(0, streetEdgeId, StreetEdgeIssueType.PanoNotAvailable, userId, IpAddress("127.0.0.1"),
          OffsetDateTime.now)
      )
    )
    walkOf(walkId).completed mustBe false
    (routeId, walkId, data.mission.missionId)
  }

  private def walkOf(walkId: Int): UserRoute = run(userRoutes.filter(_.userRouteId === walkId).result.head)

  private def walksFor(userId: String): Seq[UserRoute] =
    run(userRoutes.filter(_.userId === userId).sortBy(_.userRouteId).result)

  private def missionsOfWalk(walkId: Int): Seq[Mission] = run(missions.filter(_.userRouteId === walkId).result)

  /**
   * Deletes every row the suite created under its throwaway users, then its streets. Mission and audit_task reference
   * each other, so that pointer is nulled first. The bare user/auth rows stay, as in ExploreRoutePauseSpec.
   */
  override def afterAll(): Unit = {
    val userIds        = createdUserIds.toSeq
    val streetIds      = createdStreetIds.toSeq
    val seededRouteIds = routes.filter(_.userId inSet userIds).map(_.routeId)
    val seededWalkIds  = userRoutes.filter(_.userId inSet userIds).map(_.userRouteId)
    try {
      val _ = run(
        DBIO
          .seq(
            missions.filter(_.userId inSet userIds).map(_.currentAuditTaskId).update(None),
            auditTaskUserRoutes.filter(_.userRouteId in seededWalkIds).delete,
            auditTasks.filter(_.userId inSet userIds).delete,
            missions.filter(_.userId inSet userIds).delete,
            userRoutes.filter(_.userId inSet userIds).delete,
            routeStreets.filter(_.routeId in seededRouteIds).delete,
            routes.filter(_.userId inSet userIds).delete,
            streetEdgeIssues.filter(_.userId inSet userIds).delete,
            TableQuery[UserCurrentRegionTableDef].filter(_.userId inSet userIds).delete,
            TableQuery[UserAccountStateTableDef].filter(_.userId inSet userIds).delete,
            streetEdgeRegions.filter(_.streetEdgeId inSet streetIds).delete,
            streetEdgeTable.streetsUnfiltered.filter(_.streetEdgeId inSet streetIds).delete
          )
          .transactionally
      )
    } finally super.afterAll()
  }

  "getDataForExplorePage" should {
    "close a walk whose last street was reported imagery-less, and serve a region task" in {
      val userId                 = newTutorialGraduate()
      val (_, walkId, missionId) = walkLastStreetThenReportIt(userId)

      val data = visit(userId).value

      data.task mustBe defined
      data.userRoute mustBe None
      data.route mustBe None
      data.routeResumed mustBe false
      walkOf(walkId).completed mustBe true
      // Left open on purpose: completing it would credit a mission the user never finished.
      missionsOfWalk(walkId).loneElement.missionId mustBe missionId
      missionsOfWalk(walkId).loneElement.completed mustBe false
    }

    "close a walk whose unfinished task is on a closed street, and serve a region task" in {
      val userId        = newTutorialGraduate()
      val (_, regionId) = realStreet
      val routeId       = insertRoute(userId, regionId, insertStreet(regionId, "closed"))
      val walkId        = insertWalkWithUnfinishedTask(userId, routeId)

      val data = visit(userId).value

      data.task mustBe defined
      data.userRoute mustBe None
      walkOf(walkId).completed mustBe true
      walkOf(walkId).discarded mustBe false
    }

    "not open another mission for a dead walk whose own mission is done" in {
      val userId                 = newTutorialGraduate()
      val (_, walkId, missionId) = walkLastStreetThenReportIt(userId)
      val _                      = run(missions.filter(_.missionId === missionId).map(_.completed).update(true))

      val data = visit(userId).value

      data.mission.userRouteId mustBe None
      missionsOfWalk(walkId).map(_.missionId) mustBe Seq(missionId)
    }

    "leave the route on an explicit visit to a dead walk, and start a fresh walk on the next" in {
      val userId               = newTutorialGraduate()
      val (routeId, walkId, _) = walkLastStreetThenReportIt(userId)

      val first = visit(userId, Some(routeId)).value
      first.task mustBe defined
      first.userRoute mustBe None
      first.routeUnavailable mustBe false
      walkOf(walkId).completed mustBe true

      val second = visit(userId, Some(routeId)).value
      second.task mustBe defined
      second.userRoute.value.userRouteId must not be walkId
      second.userRoute.value.routeId mustBe routeId
    }

    "drop a request for a route with no open street and say so, without starting a walk" in {
      val userId        = newTutorialGraduate()
      val (_, regionId) = realStreet
      val routeId       = insertRoute(userId, regionId, insertStreet(regionId, "no_imagery"))

      val data = visit(userId, Some(routeId)).value

      data.task mustBe defined
      data.userRoute mustBe None
      data.routeUnavailable mustBe true
      walksFor(userId) mustBe empty
    }

    "keep the user in the walk they have going when they ask for a route with no open street" in {
      val userId                   = newTutorialGraduate()
      val (streetEdgeId, regionId) = realStreet
      val liveWalkId               = insertWalkWithUnfinishedTask(userId, insertRoute(userId, regionId, streetEdgeId))
      val deadRoute                = insertRoute(userId, regionId, insertStreet(regionId, "closed"))

      val data = visit(userId, Some(deadRoute)).value

      data.routeUnavailable mustBe true
      data.userRoute.value.userRouteId mustBe liveWalkId
      walkOf(liveWalkId).paused mustBe false
    }

    "pause that walk, not discard it, when the request also exits the route with resumeRoute=false" in {
      val userId                   = newTutorialGraduate()
      val (streetEdgeId, regionId) = realStreet
      val liveWalkId               = insertWalkWithUnfinishedTask(userId, insertRoute(userId, regionId, streetEdgeId))
      val deadRoute                = insertRoute(userId, regionId, insertStreet(regionId, "closed"))

      val data = visit(userId, Some(deadRoute), resumeRoute = false).value

      data.routeUnavailable mustBe true
      data.userRoute mustBe None
      walkOf(liveWalkId).paused mustBe true
      walkOf(liveWalkId).discarded mustBe false
    }

    "say the route is unavailable on the first visit to a walk of it whose streets have all closed" in {
      val userId        = newTutorialGraduate()
      val (_, regionId) = realStreet
      val routeId       = insertRoute(userId, regionId, insertStreet(regionId, "closed"))
      val walkId        = insertWalkWithUnfinishedTask(userId, routeId)

      val data = visit(userId, Some(routeId)).value

      data.routeUnavailable mustBe true
      data.userRoute mustBe None
      walkOf(walkId).completed mustBe true
    }

    "discard a dead walk never walked, saying nothing to a visit that didn't ask for its route" in {
      val userId        = newTutorialGraduate()
      val (_, regionId) = realStreet
      val routeId       = insertRoute(userId, regionId, insertStreet(regionId, "closed"))
      val _             = run(userRoutes += UserRoute(0, routeId, userId, completed = false, discarded = false))

      val data = visit(userId).value

      data.task mustBe defined
      data.userRoute mustBe None
      data.routeUnavailable mustBe false
      val walk = walksFor(userId).loneElement
      walk.discarded mustBe true
      walk.completed mustBe false
    }

    "give the end state to a user with a dead walk and no street left anywhere" in {
      val userId         = newTutorialGraduate()
      val (_, walkId, _) = walkLastStreetThenReportIt(userId)
      val _              = run(
        sqlu"""INSERT INTO audit_task (user_id, street_edge_id, completed, current_lat, current_lng)
               SELECT DISTINCT $userId, street_edge_id, TRUE, 0, 0 FROM street_edge_region"""
      )

      visit(userId) mustBe None
      // The end state rolls the visit back, the close with it; the next visit that finds work closes the walk.
      walkOf(walkId).completed mustBe false
    }

    "leave a walk alone while it has a street to hand out" in {
      val userId                   = newTutorialGraduate()
      val (streetEdgeId, regionId) = realStreet
      val routeId                  = insertRoute(userId, regionId, streetEdgeId)
      val walkId                   = insertWalkWithUnfinishedTask(userId, routeId)

      val data = visit(userId).value

      data.userRoute.value.userRouteId mustBe walkId
      data.routeResumed mustBe true
      data.task.value.edgeId mustBe streetEdgeId
      walkOf(walkId).completed mustBe false
      walkOf(walkId).discarded mustBe false
    }

    "fail rather than serve a session with no task" in {
      // An open street with no priority row passes for work left, but no task query can return it.
      val userId        = newTutorialGraduate()
      val (_, regionId) = realStreet
      val routeId       = insertRoute(userId, regionId, insertStreet(regionId, "open"))
      val _             = insertWalkWithUnfinishedTask(userId, routeId)

      val failure = intercept[IllegalStateException](visit(userId))
      failure.getMessage must include(s"region $regionId")
    }
  }
}
