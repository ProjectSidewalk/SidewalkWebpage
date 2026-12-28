package controllers

import controllers.helper.{ExploreBootstrap, SubmissionSpecHelpers}
import models.utils.MyPostgresProfile.api.*
import org.scalatest.BeforeAndAfterAll
import org.scalatest.concurrent.Eventually
import org.scalatest.time.{Millis, Seconds, Span}
import org.scalatestplus.play.guice.GuiceOneAppPerSuite
import play.api.Application
import play.api.inject.guice.GuiceApplicationBuilder
import play.api.libs.json.*
import play.api.mvc.Cookie
import play.api.test.CSRFTokenHelper.*
import play.api.test.FakeRequest
import play.api.test.Helpers.*
import _root_.util.SidewalkSpec

import java.time.OffsetDateTime

/**
 * Functional tests for the Explore submission endpoint (`POST /task`) — the write path that turns a labeling session
 * into `audit_task` / `label` / `label_point` rows (#4777). Boots the real app against Postgres and follows the real
 * client bootstrap: GET /explore/session hands the page its assigned mission and task (#5650), and the spec submits
 * payloads shaped like the frontend's compiled submission data.
 *
 * A fresh anonymous user deterministically starts on the audit tutorial, so the tutorial-mission submission needs no
 * particular seed data beyond a servable /explore page; the post-tutorial test completes the tutorial mission over
 * HTTP to reach a real audit mission.
 *
 * Everything the suite writes is keyed to the throwaway anon users it mints and is deleted in `afterAll`, along with
 * the fake pano rows and the street priority the completed-task case moves — so a failed assertion can't leave the
 * shared dev DB altered. Tests cancel when no region in the connected schema holds a street (the empty CI city), since
 * /explore cannot assign one; a /explore that answers anything but 200 on a seeded schema is a bug and fails.
 */
// Mixin order matters: GuiceOneAppPerSuite must be rightmost so its run() wraps BeforeAndAfterAll's — otherwise
// afterAll's cleanup executes after the app (and its DB pool) has shut down and aborts the suite.
class ExploreSubmissionSpec
    extends SidewalkSpec
    with BeforeAndAfterAll
    with Eventually
    with SubmissionSpecHelpers
    with GuiceOneAppPerSuite {

  override def fakeApplication(): Application =
    GuiceApplicationBuilder()
      .disable[modules.ActorModule]
      // Submitting eligible labels fires an async AI-validation HTTP call; keep the spec off the network.
      .configure("ai-enabled" -> false)
      // Several anon sessions per run share one loopback IP, so the 100/hr signup cap would 429 across repeat runs
      // and break session minting rather than anything under test.
      .configure("rate-limit.anon-signup.enabled" -> false)
      .build()

  // A fixed fake pano id so repeat runs update the same pano_data row instead of accumulating junk rows.
  private val specPanoId: String = "ExploreSubmissionSpec-pano"

  /** Users minted by this suite; everything written under them is deleted in `afterAll`. */
  private var createdUserIds: Set[String] = Set.empty

  /** Pre-test `street_edge_priority.priority` for each street the suite audited, restored in `afterAll`. */
  private var priorityBackup: Map[Int, Double] = Map.empty

  /** Pre-test `region_completion.audited_distance` for each region touched, restored in `afterAll`. */
  private var auditedDistanceBackup: Map[Int, Double] = Map.empty

  /** The dev-DB dumps omit the interaction logs, so their assertions are skipped where the table isn't there. */
  private lazy val interactionsLogged: Boolean = tableExists("audit_task_interaction")

  /**
   * The shared explore bootstrap, plus the bookkeeping this suite needs: every user it assigns work to is recorded so
   * `afterAll` can delete what the submissions wrote under them.
   *
   * @param session Cookies from an anonymous session.
   * @return        The mission/task the server assigned.
   */
  private def fetchExploreBootstrap(session: Seq[Cookie]): ExploreBootstrap = {
    val bootstrap = exploreBootstrap(session)
    createdUserIds += bootstrap.userId
    bootstrap
  }

  /** The fake pano's metadata, placed at the task's current position. */
  private def panoJson(b: ExploreBootstrap): JsObject =
    Json.obj(
      "pano_id"        -> specPanoId,
      "source"         -> "gsv",
      "capture_date"   -> "2024-01",
      "width"          -> 16384,
      "height"         -> 8192,
      "tile_width"     -> 512,
      "tile_height"    -> 512,
      "lat"            -> b.currentLat,
      "lng"            -> b.currentLng,
      "camera_heading" -> 180.0,
      "camera_pitch"   -> 0.5,
      "links"          -> Json.arr(),
      "history"        -> Json.arr()
    )

  /**
   * A label submission as the Explore frontend compiles one, placed at the task's current position.
   *
   * It carries its own pano block like the real client's labels do. Without it the label insert races the separate
   * save of the top-level `panos` list, and loses to the pano foreign key whenever it runs first.
   *
   * @param canvasFrame The frame the click is expressed in (#5085); None mimics a pre-#5085 client that sends no frame.
   */
  private def labelJson(
      tempId: Int,
      b: ExploreBootstrap,
      tutorial: Boolean,
      deleted: Boolean = false,
      severity: Int = 1,
      canvasFrame: Option[(Int, Int)] = Some((720, 405))
  ): JsObject =
    Json.obj(
      "pano_id"     -> specPanoId,
      "pano_source" -> "gsv",
      "label_type"  -> "CurbRamp",
      "deleted"     -> deleted,
      "severity"    -> severity,
      "description" -> JsNull,
      "tag_ids"     -> Json.arr(),
      "label_point" -> (Json.obj(
        "pano_x"             -> 8000,
        "pano_y"             -> 4000,
        "canvas_x"           -> 360,
        "canvas_y"           -> 240,
        "heading"            -> 100.5,
        "pitch"              -> -10.0,
        "zoom"               -> 1,
        "lat"                -> b.currentLat,
        "lng"                -> b.currentLng,
        "computation_method" -> "depth"
      ) ++ canvasFrame.fold(Json.obj())(f => Json.obj("canvas_width" -> f._1, "canvas_height" -> f._2))),
      "temporary_label_id" -> tempId,
      "time_created"       -> OffsetDateTime.now,
      "tutorial"           -> tutorial,
      "pano"               -> panoJson(b)
    )

  /**
   * A full `POST /task` payload mirroring the frontend's compiled submission data.
   *
   * @param b                The bootstrap the payload describes.
   * @param labels           Labels to submit with this task.
   * @param auditTaskId      The task's server-side id; defaults to whatever the bootstrap handed out, as the client
   *                         echoes it. Pass explicitly to continue a task whose id was learned from a response.
   * @param taskCompleted    The client's own "finished walking" flag, which the server ignores: only the coverage
   *                         posted as `coveredRanges` credits the street, moves its priority and flips
   *                         `audit_task.completed` (#5669).
   * @param coveredRanges    The stretches of the street seen, in meters from its start, when the walk saw any.
   * @param missionCompleted Whether the mission is finished, which is what makes the server hand out the next one.
   * @param missionSkipped   Whether the mission was skipped rather than worked through.
   */
  private def submission(
      b: ExploreBootstrap,
      labels: Seq[JsObject] = Seq.empty,
      auditTaskId: Option[Int] = None,
      taskCompleted: Boolean = false,
      coveredRanges: Option[Seq[(Double, Double)]] = None,
      missionCompleted: Boolean = false,
      missionSkipped: Boolean = false
  ): JsObject = {
    val now                      = OffsetDateTime.now
    val effectiveTaskId          = auditTaskId.orElse(b.auditTaskId)
    val auditTaskIdJson: JsValue = effectiveTaskId.map(id => JsNumber(BigDecimal(id))).getOrElse(JsNull)
    Json.obj(
      "mission" -> Json.obj(
        "mission_id"        -> b.missionId,
        "distance_progress" -> 0.0,
        "region_id"         -> b.regionId,
        "completed"         -> missionCompleted,
        "audit_task_id"     -> auditTaskIdJson,
        "skipped"           -> missionSkipped
      ),
      "audit_task" -> Json.obj(
        "street_edge_id"                  -> b.streetEdgeId,
        "task_start"                      -> b.taskStart,
        "audit_task_id"                   -> auditTaskIdJson,
        "completed"                       -> taskCompleted,
        "current_lat"                     -> b.currentLat,
        "current_lng"                     -> b.currentLng,
        "start_point_reversed"            -> b.startPointReversed,
        "current_mission_start"           -> JsNull,
        "last_priority_update_time"       -> now,
        "request_updated_street_priority" -> false,
        "covered_ranges"                  -> coveredRanges.map(r => Json.toJson(r.map(p => Json.arr(p._1, p._2)))),
        "route_street_id"                 -> JsNull
      ),
      "labels"       -> labels,
      "interactions" -> Json.arr(
        Json.obj("action" -> "TaskStart", "pano_id"                     -> specPanoId, "timestamp" -> now),
        Json.obj("action" -> "LabelingCanvas_FinishLabeling", "pano_id" -> specPanoId, "timestamp" -> now)
      ),
      "environment"   -> Json.obj("browser" -> "spec", "language" -> "en", "css_zoom" -> 100),
      "panos"         -> Json.arr(panoJson(b)),
      "user_route_id" -> JsNull,
      "timestamp"     -> now
    )
  }

  /** Posts a submission over HTTP as the session's user, the way the frontend does. */
  private def postTask(session: Seq[Cookie], payload: JsValue) =
    route(app, FakeRequest(POST, "/task").withCookies(session*).withJsonBody(payload).withCSRFToken).get

  /** Reports the bootstrap's street as having no usable imagery, the way `util.misc.reportNoImagery` does. */
  private def postNoImagery(session: Seq[Cookie], b: ExploreBootstrap) = {
    val payload = Json.obj(
      "audit_task" -> Json.obj(
        "street_edge_id"            -> b.streetEdgeId,
        "task_start"                -> b.taskStart,
        "audit_task_id"             -> b.auditTaskId.map(id => JsNumber(BigDecimal(id))).getOrElse[JsValue](JsNull),
        "completed"                 -> false,
        "current_lat"               -> b.currentLat,
        "current_lng"               -> b.currentLng,
        "start_point_reversed"      -> b.startPointReversed,
        "current_mission_start"     -> JsNull,
        "last_priority_update_time" -> OffsetDateTime.now,
        "request_updated_street_priority" -> false
      ),
      "mission_id" -> b.missionId
    )
    route(
      app,
      FakeRequest(POST, "/explore/nostreetview").withCookies(session*).withJsonBody(payload).withCSRFToken
    ).get
  }

  /** How many streets in a region the assignment query can still choose between for a user with no completed tasks. */
  private def assignableStreetsInRegion(regionId: Int): Int =
    run(sql"""SELECT count(*)
              FROM street_edge_region
              INNER JOIN street_edge ON street_edge_region.street_edge_id = street_edge.street_edge_id
              INNER JOIN street_edge_priority
                      ON street_edge.street_edge_id = street_edge_priority.street_edge_id
              WHERE street_edge_region.region_id = $regionId
                AND street_edge.status = 'open'
                AND street_edge.street_edge_id <> (SELECT tutorial_street_edge_id FROM config)""".as[Int]).head

  /**
   * Gives a user a route walk of their own. Ids are MAX + 1, since the dev dump leaves the sequences behind its ids.
   * @return The new user_route_id.
   */
  private def insertRouteWalk(owner: ExploreBootstrap): Int = {
    val slug    = s"explore-submission-spec-${java.util.UUID.randomUUID}"
    val routeId = run(
      sql"""INSERT INTO route (route_id, user_id, region_id, name, slug, public, deleted, distance_meters, street_count)
            SELECT COALESCE(MAX(route_id), 0) + 1, ${owner.userId}, ${owner.regionId}, 'Spec route', $slug, false,
                   false, 0, 0
            FROM route
            RETURNING route_id""".as[Int]
    ).head
    run(
      sql"""INSERT INTO user_route (user_route_id, route_id, user_id, completed, discarded)
            SELECT COALESCE(MAX(user_route_id), 0) + 1, $routeId, ${owner.userId}, false, false
            FROM user_route
            RETURNING user_route_id""".as[Int]
    ).head
  }

  /** The mission and task columns a save writes, read back to show that a refused save left them alone. */
  private def savedProgress(missionId: Int, auditTaskId: Int): (Seq[String], Seq[String]) = (
    run(sql"""SELECT ROW(completed, skipped, distance_progress, current_audit_task_id, mission_end)::text
              FROM mission WHERE mission_id = $missionId""".as[String]),
    run(sql"""SELECT ROW(completed, current_lat, current_lng, current_mission_id, task_end)::text
              FROM audit_task WHERE audit_task_id = $auditTaskId""".as[String])
  )

  /** The `label` columns the assertions read. Field order must track the SELECT in [[labelRows]]. */
  private case class LabelRow(
      labelId: Int,
      auditTaskId: Int,
      missionId: Int,
      deleted: Boolean,
      tutorial: Boolean,
      severity: Option[Int]
  )

  /**
   * Reads the label rows a submission wrote, keyed the way the endpoint keys them.
   *
   * The column order here is a contract with [[LabelRow]]'s field order — a reordered SELECT would silently bind the
   * wrong values rather than fail to compile.
   *
   * @param userId      The submitting user.
   * @param tempLabelId The client-side temporary id, which is what identifies a label across resubmissions.
   * @return            Every matching row; the endpoint's contract is that there is at most one.
   */
  private def labelRows(userId: String, tempLabelId: Int): Seq[LabelRow] =
    run(
      sql"""SELECT label_id, audit_task_id, mission_id, deleted, tutorial, severity
            FROM label WHERE user_id = $userId AND temporary_label_id = $tempLabelId"""
        .as[(Int, Int, Int, Boolean, Boolean, Option[Int])]
    ).map(LabelRow.apply.tupled)

  /** The street's current priority, or None when it has no `street_edge_priority` row. */
  private def streetPriority(streetEdgeId: Int): Option[Double] =
    run(sql"SELECT priority FROM street_edge_priority WHERE street_edge_id = $streetEdgeId".as[Double]).headOption

  /** The region's current audited distance, or None when it has no `region_completion` row. */
  private def auditedDistance(regionId: Int): Option[Double] =
    run(sql"SELECT audited_distance FROM region_completion WHERE region_id = $regionId".as[Double]).headOption

  /**
   * Snapshots the shared rows a completed task moves, so `afterAll` can put them back.
   *
   * Completing a task is the one thing this suite does that isn't confined to its own throwaway user: it lowers the
   * street's priority and, when that crosses 1.0, adds the street's length to the region's audited distance.
   */
  private def backupSharedRows(streetEdgeId: Int, regionId: Int): Unit = {
    streetPriority(streetEdgeId).foreach(p => priorityBackup += (streetEdgeId -> p))
    auditedDistance(regionId).foreach(d => auditedDistanceBackup += (regionId -> d))
  }

  /**
   * Removes everything the suite's submissions wrote under its throwaway anon users (the bare user rows stay).
   *
   * Order follows the foreign keys, and the mission's `current_audit_task_id` is cleared first: a mission points back
   * at the task the user is on, so deleting audit_task before breaking that reference violates the constraint. Each
   * step runs for every user before the next one starts, since a failed case can leave one user's rows pointing at
   * another's.
   */
  private def deleteSubmittedData(): Unit = {
    def steps(uId: String): Seq[DBIO[Int]] =
      Seq(
        sqlu"UPDATE mission SET current_audit_task_id = NULL WHERE user_id = $uId",
        sqlu"DELETE FROM street_edge_issue WHERE user_id = $uId",
        sqlu"DELETE FROM label_history WHERE label_id IN (SELECT label_id FROM label WHERE user_id = $uId)",
        sqlu"DELETE FROM label_point WHERE label_id IN (SELECT label_id FROM label WHERE user_id = $uId)",
        sqlu"DELETE FROM label WHERE user_id = $uId",
        sqlu"""DELETE FROM audit_task_comment
               WHERE audit_task_id IN (SELECT audit_task_id FROM audit_task WHERE user_id = $uId)""",
        sqlu"""DELETE FROM audit_task_environment
               WHERE audit_task_id IN (SELECT audit_task_id FROM audit_task WHERE user_id = $uId)""",
        sqlu"""DELETE FROM audit_task_interaction
               WHERE audit_task_id IN (SELECT audit_task_id FROM audit_task WHERE user_id = $uId)""",
        sqlu"""DELETE FROM audit_task_interaction_small
               WHERE audit_task_id IN (SELECT audit_task_id FROM audit_task WHERE user_id = $uId)""",
        sqlu"""DELETE FROM audit_task_user_route
               WHERE audit_task_id IN (SELECT audit_task_id FROM audit_task WHERE user_id = $uId)
                  OR user_route_id IN (SELECT user_route_id FROM user_route WHERE user_id = $uId)""",
        sqlu"DELETE FROM audit_task WHERE user_id = $uId",
        sqlu"DELETE FROM mission WHERE user_id = $uId",
        sqlu"DELETE FROM user_route WHERE user_id = $uId",
        sqlu"DELETE FROM route WHERE user_id = $uId",
        sqlu"DELETE FROM sidewalk_login.user_account_state WHERE user_id = $uId"
      )
    val _ = run(DBIO.sequence(createdUserIds.toSeq.map(steps).transpose.flatten))
  }

  /**
   * Drops the fake pano the submissions carried.
   *
   * Must run after [[deleteSubmittedData]], which removes the labels placed on it — the pano is only unreferenced once
   * they are gone. Left behind, the row keeps feeding the imagery-freshness and scraper-monitoring surfaces with a
   * pano no imagery provider knows.
   */
  private def deleteSpecPano(): Unit = {
    val _ = run(
      DBIO.seq(
        sqlu"DELETE FROM pano_link WHERE pano_id = $specPanoId OR target_pano_id = $specPanoId",
        sqlu"DELETE FROM pano_history WHERE pano_id = $specPanoId OR location_curr_pano_id = $specPanoId",
        sqlu"DELETE FROM pano_data WHERE pano_id = $specPanoId"
      )
    )
  }

  /** Puts back the street priority and region audited distance that completing a task moved. */
  private def restoreSharedRows(): Unit = {
    priorityBackup.foreach { case (streetEdgeId, priority) =>
      val _ = run(sqlu"UPDATE street_edge_priority SET priority = $priority WHERE street_edge_id = $streetEdgeId")
    }
    auditedDistanceBackup.foreach { case (regionId, distance) =>
      val _ = run(sqlu"UPDATE region_completion SET audited_distance = $distance WHERE region_id = $regionId")
    }
  }

  // A dead earlier run may have left a pano row behind; clear it so the "exactly one row" assertion means something.
  override def beforeAll(): Unit = { super.beforeAll(); deleteSpecPano() }

  override def afterAll(): Unit = {
    try { deleteSubmittedData(); deleteSpecPano(); restoreSharedRows() }
    finally super.afterAll()
  }

  "POST /task" should {
    "401 an unauthenticated submission" in {
      // Sec-Fetch-Mode pins the fetch/XHR arm of ControllerUtils.anonSignupRedirect — what the real client hits;
      // RouteAuthPostureSpec covers the navigation arm.
      val resp = route(
        app,
        FakeRequest(POST, "/task").withHeaders("Sec-Fetch-Mode" -> "cors").withJsonBody(Json.obj()).withCSRFToken
      ).get
      status(resp) mustBe UNAUTHORIZED
    }

    "400 a payload that doesn't match the submission contract" in {
      val session = freshAnonSession()
      val resp    = postTask(session, Json.obj("mission" -> "bogus"))
      status(resp) mustBe BAD_REQUEST
      (contentAsJson(resp) \ "status").as[String] mustBe "Error"
    }

    "400 a label whose type isn't one we know, and write nothing" in {
      val session  = freshAnonSession()
      val b        = fetchExploreBootstrap(session)
      val tempId   = 777009
      val badLabel = labelJson(tempId, b, b.missionType == "auditOnboarding") + ("label_type" -> JsString("NotAType"))

      status(postTask(session, submission(b, labels = Seq(badLabel)))) mustBe BAD_REQUEST
      labelRows(b.userId, tempId) mustBe empty
    }

    "write audit_task, label, and label_point rows and echo the temp-to-permanent label id mapping" in {
      val session  = freshAnonSession()
      val b        = fetchExploreBootstrap(session)
      val tutorial = b.missionType == "auditOnboarding"
      val tempId   = 777001

      val posted = postTask(session, submission(b, labels = Seq(labelJson(tempId, b, tutorial))))
      status(posted) mustBe OK
      val json        = contentAsJson(posted)
      val auditTaskId = (json \ "audit_task_id").as[Int]
      (json \ "street_edge_id").as[Int] mustBe b.streetEdgeId
      (json \ "refresh_page").as[Boolean] mustBe false
      val labelIds = (json \ "label_ids").as[Seq[JsObject]]
      labelIds must have size 1
      (labelIds.head \ "temporary_label_id").as[Int] mustBe tempId
      val labelId = (labelIds.head \ "label_id").as[Int]

      // The synchronous writes: audit_task, label, and label_point.
      val auditTask = run(
        sql"SELECT street_edge_id, user_id, completed FROM audit_task WHERE audit_task_id = $auditTaskId"
          .as[(Int, String, Boolean)]
      ).headOption
      auditTask mustBe Some((b.streetEdgeId, b.userId, false))

      val labels = labelRows(b.userId, tempId)
      labels must have size 1
      labels.head.labelId mustBe labelId
      labels.head.auditTaskId mustBe auditTaskId
      labels.head.missionId mustBe b.missionId
      labels.head.deleted mustBe false
      labels.head.tutorial mustBe tutorial
      labels.head.severity mustBe Some(1)

      val point = run(
        sql"SELECT pano_x, canvas_x, canvas_width, canvas_height, lat, lng FROM label_point WHERE label_id = $labelId"
          .as[(Int, Int, Int, Int, Option[Double], Option[Double])]
      ).headOption
      point mustBe defined
      (point.get._1, point.get._2) mustBe ((8000, 360))
      (point.get._3, point.get._4) mustBe ((720, 405)) // The frame travels with the label (#5085).
      point.get._5 mustBe defined
      point.get._6 mustBe defined

      // The async writes that ride the same submission: environment and pano metadata.
      eventually(timeout(Span(15, Seconds)), interval(Span(250, Millis))) {
        run(sql"SELECT count(*) FROM audit_task_environment WHERE audit_task_id = $auditTaskId".as[Int]).head mustBe 1
        run(sql"SELECT count(*) FROM pano_data WHERE pano_id = $specPanoId".as[Int]).head mustBe 1
      }
      if (interactionsLogged) {
        eventually(timeout(Span(15, Seconds)), interval(Span(250, Millis))) {
          run(sql"SELECT count(*) FROM audit_task_interaction WHERE audit_task_id = $auditTaskId".as[Int]).head mustBe 2
        }
      } else {
        info("audit_task_interaction is absent from this schema, so its assertion is skipped.")
      }

      // Re-submitting the same temporary label with deleted=true takes the update path (the client's label-delete
      // flow): the deleted flag flips in place, and no new label_id is minted or echoed.
      val deleted = postTask(
        session,
        submission(b, Seq(labelJson(tempId, b, tutorial, deleted = true)), auditTaskId = Some(auditTaskId))
      )
      status(deleted) mustBe OK
      (contentAsJson(deleted) \ "label_ids").as[Seq[JsValue]] mustBe empty
      val after = labelRows(b.userId, tempId)
      after must have size 1
      after.head.deleted mustBe true
    }

    "complete the tutorial mission, hand out an audit mission, and accept a non-tutorial submission under it" in {
      val session = freshAnonSession()
      val b       = fetchExploreBootstrap(session)
      if (b.missionType != "auditOnboarding") cancel(s"Fresh user unexpectedly on mission type '${b.missionType}'.")

      // Completing (here: skipping) the tutorial mission must return the user's first real audit mission.
      val completed = postTask(session, submission(b, missionCompleted = true, missionSkipped = true))
      status(completed) mustBe OK
      val nextMission = (contentAsJson(completed) \ "mission").as[JsObject]
      (nextMission \ "mission_type").as[String] mustBe "audit"

      // The next page load serves that audit mission with a real street task.
      val b2 = fetchExploreBootstrap(session)
      b2.missionType mustBe "audit"

      backupSharedRows(b2.streetEdgeId, b2.regionId)
      val priorityBefore = streetPriority(b2.streetEdgeId)
      val tempId         = 777002

      val posted = postTask(session, submission(b2, Seq(labelJson(tempId, b2, tutorial = false, canvasFrame = None))))
      status(posted) mustBe OK
      val auditTaskId = (contentAsJson(posted) \ "audit_task_id").as[Int]

      val rows = labelRows(b2.userId, tempId)
      rows must have size 1
      rows.head.tutorial mustBe false
      rows.head.deleted mustBe false
      // No canvas_width/height in the payload (a pre-#5085 client): the frame defaults to the boxed 720x480.
      run(
        sql"SELECT canvas_width, canvas_height FROM label_point WHERE label_id = ${rows.head.labelId}".as[(Int, Int)]
      ).headOption mustBe Some((720, 480))

      // An incomplete task leaves the street's priority untouched, and so does the client's flag on its own: the
      // street is credited from what was seen, never from the flag (#5669).
      streetPriority(b2.streetEdgeId) mustBe priorityBefore
      val flagged = postTask(session, submission(b2, auditTaskId = Some(auditTaskId), taskCompleted = true))
      status(flagged) mustBe OK
      streetPriority(b2.streetEdgeId) mustBe priorityBefore
      run(sql"SELECT completed FROM audit_task WHERE audit_task_id = $auditTaskId".as[Boolean]).head mustBe false

      // Seeing the whole street is what moves it: a high-quality audit divides the priority down (1/(1 + 1/p)), and
      // the task is marked completed. Asserting both sides is what makes the "leaves it alone" checks above mean
      // something — without it, a `updateStreetPriority` that never ran would satisfy the pair.
      val lengthM = run(
        sql"SELECT ST_Length(geom::geography) FROM street_edge WHERE street_edge_id = ${b2.streetEdgeId}".as[Double]
      ).head
      val finished = postTask(
        session,
        submission(b2, auditTaskId = Some(auditTaskId), coveredRanges = Some(Seq((0d, lengthM))))
      )
      status(finished) mustBe OK
      val priorityAfter = streetPriority(b2.streetEdgeId)
      priorityAfter mustBe defined
      priorityBefore.foreach(before => priorityAfter.get must be < before)
      run(
        sql"SELECT completed FROM audit_task WHERE audit_task_id = $auditTaskId".as[Boolean]
      ).head mustBe true
    }

    "403 a save that names a mission, task or route walk that isn't the caller's, and write nothing" in {
      val theirSession = freshAnonSession()
      val theirs       = fetchExploreBootstrap(theirSession)
      val theirSave    = postTask(theirSession, submission(theirs))
      status(theirSave) mustBe OK
      val theirTaskId = (contentAsJson(theirSave) \ "audit_task_id").as[Int]
      val theirWalkId = insertRouteWalk(theirs)
      val before      = savedProgress(theirs.missionId, theirTaskId)

      val session = freshAnonSession()
      val mine    = fetchExploreBootstrap(session)
      val tempId  = 777010
      // Finishing the mission and placing a label are the writes that would land on the other user's rows.
      val ownSave = submission(
        mine,
        Seq(labelJson(tempId, mine, mine.missionType == "auditOnboarding")),
        missionCompleted = true,
        missionSkipped = true
      )
      val notMine = Seq(
        "their mission"                -> Json.obj("mission" -> Json.obj("mission_id" -> theirs.missionId)),
        "their task"                   -> Json.obj("audit_task" -> Json.obj("audit_task_id" -> theirTaskId)),
        "their task, as the mission's" -> Json.obj("mission" -> Json.obj("audit_task_id" -> theirTaskId)),
        "their route walk"             -> Json.obj("user_route_id" -> theirWalkId),
        "a mission that doesn't exist" -> Json.obj("mission" -> Json.obj("mission_id" -> Int.MaxValue)),
        "a task that doesn't exist"    -> Json.obj("audit_task" -> Json.obj("audit_task_id" -> Int.MaxValue))
      )
      notMine.foreach { case (what, ids) =>
        withClue(s"A save naming $what: ") { status(postTask(session, ownSave.deepMerge(ids))) mustBe FORBIDDEN }
      }

      labelRows(mine.userId, tempId) mustBe empty
      run(sql"SELECT count(*) FROM audit_task WHERE user_id = ${mine.userId}".as[Int]).head mustBe 0
      run(sql"SELECT completed FROM mission WHERE mission_id = ${mine.missionId}".as[Boolean]).head mustBe false
      run(sql"SELECT count(*) FROM audit_task_user_route WHERE user_route_id = $theirWalkId".as[Int]).head mustBe 0
      savedProgress(theirs.missionId, theirTaskId) mustBe before

      status(postTask(session, ownSave)) mustBe OK
      labelRows(mine.userId, tempId) must have size 1
    }
  }

  "GET /explore/session, when the mission's current task belongs to another account" should {
    "start the user on a task of their own, which their saves are accepted for" in {
      // Past the tutorial, since only a real audit mission resumes its current task on page load.
      def auditSession(): (Seq[Cookie], ExploreBootstrap) = {
        val session = freshAnonSession()
        val first   = fetchExploreBootstrap(session)
        if (first.missionType != "auditOnboarding") cancel(s"Fresh user unexpectedly on '${first.missionType}'.")
        status(postTask(session, submission(first, missionCompleted = true, missionSkipped = true))) mustBe OK
        (session, fetchExploreBootstrap(session))
      }
      val (theirSession, theirs) = auditSession()
      val theirSave              = postTask(theirSession, submission(theirs))
      status(theirSave) mustBe OK
      val theirTaskId = (contentAsJson(theirSave) \ "audit_task_id").as[Int]

      // Older rows look like this: a mission whose current task is another account's.
      val (session, mine) = auditSession()
      run(sqlu"UPDATE mission SET current_audit_task_id = $theirTaskId WHERE mission_id = ${mine.missionId}")

      val resumed = fetchExploreBootstrap(session)
      resumed.auditTaskId must not be Some(theirTaskId)
      status(postTask(session, submission(resumed))) mustBe OK
    }
  }

  "GET /explore, after the labeler reports the assigned street's imagery missing" should {
    "hand out a different street instead of resuming the one that wouldn't load" in {
      val session = freshAnonSession()
      val b       = fetchExploreBootstrap(session)
      if (b.missionType != "auditOnboarding") cancel(s"Fresh user unexpectedly on mission type '${b.missionType}'.")
      status(postTask(session, submission(b, missionCompleted = true, missionSkipped = true))) mustBe OK

      val b2 = fetchExploreBootstrap(session)
      b2.missionType mustBe "audit"
      if (assignableStreetsInRegion(b2.regionId) < 2) cancel("Region holds one assignable street; nothing to move to.")

      // The first submission mints the audit_task row; echoing its id back on the next one is what points the mission
      // at the task, and that pointer is what makes a later load a resume rather than a fresh assignment. Without
      // both, this test would pass while exercising nothing.
      val posted = postTask(session, submission(b2))
      status(posted) mustBe OK
      val auditTaskId = (contentAsJson(posted) \ "audit_task_id").as[Int]
      status(postTask(session, submission(b2, auditTaskId = Some(auditTaskId)))) mustBe OK
      fetchExploreBootstrap(session).auditTaskId mustBe Some(auditTaskId)

      status(postNoImagery(session, b2)) mustBe OK

      // A report leaves the task incomplete (#4922), so the resume above would otherwise serve this street again on
      // this load and every reload after it, with nothing the labeler could do to get past it (#4918). Asserting on
      // the task rather than the street is deliberate: assignment picks at random among the highest-priority streets,
      // so the reported street can legitimately come back around — as a *new* task, which is not the resume this
      // declines. The street itself stays in the pool for everyone.
      fetchExploreBootstrap(session).auditTaskId must not be Some(auditTaskId)
      run(sql"SELECT completed FROM audit_task WHERE audit_task_id = $auditTaskId".as[Boolean]) must not contain true
    }
  }
}
