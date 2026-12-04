package controllers

import controllers.helper.SubmissionSpecHelpers
import models.label.{LabelTableDef, LabelType}
import models.validation.{ValidationOption, ValidationReason}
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
 * Functional tests for the Validate submission endpoints — `POST /validationTask` (the Validate tool),
 * `POST /labelmap/validate`, and `POST /labelmap/comment` (the LabelMap/Gallery paths) — the write path that turns a
 * validation into a `label_validation` row and the label's updated agree/disagree/unsure counts (#4777), and the one
 * that keeps a user to a single comment per label (#4942).
 *
 * Follows the real client bootstrap: the page asks POST /validationTask/mission for its mission and label batch
 * (#5650), and the spec validates the first label of that real batch. Both tests run the endpoint's own undo flow
 * (#4653) and assert it restores what the validation changed.
 *
 * Unlike Explore, these endpoints write against *real* labels that the dev DB inherited from production, so the suite
 * snapshots every label it touches and restores it in `afterAll` alongside deleting its own rows — a failed assertion
 * partway through can't leave a real label carrying a phantom agree count. Tests cancel when the connected schema has
 * no labels to validate (the empty CI city); a /validate that answers anything but 200 on a seeded schema is a bug
 * and fails.
 */
// Mixin order matters: GuiceOneAppPerSuite must be rightmost so its run() wraps BeforeAndAfterAll's — otherwise
// afterAll's cleanup executes after the app (and its DB pool) has shut down and aborts the suite.
class ValidateSubmissionSpec
    extends SidewalkSpec
    with BeforeAndAfterAll
    with Eventually
    with SubmissionSpecHelpers
    with GuiceOneAppPerSuite {

  override def fakeApplication(): Application =
    GuiceApplicationBuilder()
      .disable[modules.ActorModule]
      // Several anon sessions per run share one loopback IP, so the 100/hr signup cap would 429 across repeat runs
      // and break session minting rather than anything under test.
      .configure("rate-limit.anon-signup.enabled" -> false)
      .build()

  private val labelsQ = TableQuery[LabelTableDef]

  /** Users minted by this suite; everything written under them is deleted in `afterAll`. */
  private var createdUserIds: Set[String] = Set.empty

  /** Pre-test state of every real label the suite validated, restored in `afterAll`. */
  private var labelBackup: Map[Int, LabelState] = Map.empty

  /** Pre-test type of every label a test retypes, restored in `afterAll` in case the test dies before undoing it. */
  private var labelTypeBackup: Map[Int, String] = Map.empty

  /** The dev-DB dumps omit the interaction logs, so their assertions are skipped where the table isn't there. */
  private lazy val interactionsLogged: Boolean = tableExists("validation_task_interaction")

  /** Everything a validation can change on the label it targets. */
  private case class LabelState(
      agreeCount: Int,
      disagreeCount: Int,
      unsureCount: Int,
      correct: Option[Boolean],
      severity: Option[Int],
      tags: List[String]
  )

  /** The first-mission values a submission payload is built from, as the real client reads them. */
  private case class ValidateBootstrap(userId: String, missionId: Int, mission: JsObject, labels: Seq[JsObject])

  /**
   * Asks for the session's first mission, as the Validate page does on load, and pulls out the mission and label
   * batch the server assigned.
   *
   * @param session Cookies from an anonymous session.
   * @return        The mission and label batch the server assigned.
   */
  private def fetchValidateBootstrap(session: Seq[Cookie]): ValidateBootstrap = {
    val labelCount = run(sql"SELECT count(*) FROM label WHERE deleted = false".as[Int]).head
    if (labelCount == 0) cancel("No labels in the connected schema; /validate can't assign a mission.")

    val resp = ValidateSpecSupport.postMission(app, ValidateSpecSupport.CrowdParams, session)
    status(resp) mustBe OK
    val body    = contentAsJson(resp)
    val mission = (body \ "mission")
      .asOpt[JsObject]
      .getOrElse(cancel("No validation mission available (needs >= 10 validatable labels of one type)."))
    val labels    = (body \ "labels").asOpt[Seq[JsObject]].getOrElse(fail("No label batch in the first mission."))
    val missionId = (mission \ "mission_id").as[Int]
    // The mission was just minted for this session's user, so it resolves the anon user's id for row assertions.
    val userId = run(sql"SELECT user_id FROM mission WHERE mission_id = $missionId".as[String]).head
    createdUserIds += userId
    ValidateBootstrap(userId, missionId, mission, labels)
  }

  /** Reads everything a validation can change on a label. */
  private def labelState(labelId: Int): LabelState = {
    val row = run(
      labelsQ
        .filter(_.labelId === labelId)
        .map(l => (l.agreeCount, l.disagreeCount, l.unsureCount, l.correct, l.severity, l.tags))
        .result
        .head
    )
    LabelState.apply.tupled(row)
  }

  /** Records a label's pre-validation state on first touch, so `afterAll` can put it back. */
  private def backupLabel(labelId: Int): LabelState = {
    val state = labelState(labelId)
    if (!labelBackup.contains(labelId)) labelBackup += (labelId -> state)
    state
  }

  /**
   * A single validation as the Validate frontend submits one.
   *
   * Severity and tags echo the label's current values unless overridden, which for a well-formed label means the
   * validation makes no change to the label itself. That is an assumption about the data, not a guarantee from the
   * code — `cleanTagList` drops tags that are invalid or mutually exclusive for the label type, so a legacy label
   * carrying one would take the mutation branch — which is why the tests assert the label's severity, tags, and
   * history are untouched rather than take it on trust.
   */
  private def validationJson(
      label: JsObject,
      missionId: Int,
      result: String,
      undone: Boolean = false,
      redone: Boolean = false,
      comment: Option[String] = None,
      severity: Option[Option[Int]] = None,
      newLabelType: Option[String] = None,
      reason: Option[String] = None
  ): JsObject = {
    val now         = OffsetDateTime.now
    val commentJson = comment.map { text =>
      Json.obj(
        "mission_id" -> missionId,
        "label_id"   -> (label \ "label_id").as[Int],
        "comment"    -> text,
        "reason"     -> reason,
        "pano_id"    -> (label \ "pano_id").as[String],
        "heading"    -> (label \ "heading").as[Double],
        "pitch"      -> (label \ "pitch").as[Double],
        "zoom"       -> (label \ "zoom").as[Double],
        "lat"        -> (label \ "lat").as[Double],
        "lng"        -> (label \ "lng").as[Double]
      )
    }
    Json.obj("comment" -> commentJson) ++ Json.obj(
      "label_id"          -> (label \ "label_id").as[Int],
      "mission_id"        -> missionId,
      "validation_result" -> result,
      "severity"          -> severity.getOrElse[Option[Int]]((label \ "severity").asOpt[Int]),
      "tags"              -> (label \ "tags").as[JsArray],
      "canvas_x"          -> 355,
      "canvas_y"          -> 242,
      "heading"           -> (label \ "heading").as[Double],
      "pitch"             -> (label \ "pitch").as[Double],
      "zoom"              -> (label \ "zoom").as[Double],
      "canvas_height"     -> 440,
      "canvas_width"      -> 720,
      "start_timestamp"   -> now,
      "end_timestamp"     -> now,
      "source"            -> "Validate",
      "undone"            -> undone,
      "redone"            -> redone,
      "viewer_type"       -> "Default",
      "label_type"        -> (label \ "label_type").as[String],
      "new_label_type"    -> newLabelType
    )
  }

  /** A full `POST /validationTask` payload mirroring the frontend's compiled submission data. */
  private def taskSubmission(
      b: ValidateBootstrap,
      validations: Seq[JsObject],
      missionProgress: Option[JsObject]
  ): JsObject = {
    val now = OffsetDateTime.now
    Json.obj(
      "interactions" -> Json.arr(
        Json.obj("action" -> "ValidationButtonClick_Agree", "mission_id" -> b.missionId, "timestamp" -> now)
      ),
      "environment"      -> Json.obj("mission_id" -> b.missionId, "language" -> "en", "css_zoom" -> 100),
      "validations"      -> validations,
      "mission_progress" -> missionProgress.getOrElse[JsValue](JsNull),
      "validate_params"  -> Json.obj(
        "admin_version"    -> false,
        "label_type"       -> JsNull,
        "user_ids"         -> JsNull,
        "region_ids"       -> JsNull,
        "unvalidated_only" -> false
      ),
      "pano_histories" -> Json.arr(),
      "source"         -> "Validate",
      "timestamp"      -> now
    )
  }

  /** In-progress mission progress for the bootstrap mission, reporting `labelsProgress` labels validated so far. */
  private def missionProgressJson(b: ValidateBootstrap, labelsProgress: Int): JsObject =
    Json.obj(
      "mission_id"      -> b.missionId,
      "mission_type"    -> (b.mission \ "mission_type").as[String],
      "labels_progress" -> labelsProgress,
      "labels_total"    -> (b.mission \ "labels_validated").as[Int],
      "label_type"      -> (b.mission \ "label_type").as[String],
      "completed"       -> false,
      "skipped"         -> false
    )

  /** A `POST /labelmap/validate` payload for the given label. */
  private def labelMapValidationJson(
      label: JsObject,
      result: String,
      undone: Boolean = false,
      redone: Boolean = false
  ): JsObject = {
    val now = OffsetDateTime.now
    Json.obj(
      "label_id"          -> (label \ "label_id").as[Int],
      "label_type"        -> (label \ "label_type").as[String],
      "validation_result" -> result,
      "severity"          -> (label \ "severity").asOpt[Int],
      "tags"              -> (label \ "tags").as[JsArray],
      "heading"           -> (label \ "heading").as[Double],
      "pitch"             -> (label \ "pitch").as[Double],
      "zoom"              -> (label \ "zoom").as[Double],
      "canvas_height"     -> 440,
      "canvas_width"      -> 720,
      "start_timestamp"   -> now,
      "end_timestamp"     -> now,
      "source"            -> "LabelMap",
      "undone"            -> undone,
      "redone"            -> redone,
      "viewer_type"       -> "Default"
    )
  }

  /** A `POST /labelmap/comment` payload for the given label; `reason` is the canned reason's id (#5475). */
  private def labelMapCommentJson(label: JsObject, text: String, reason: Option[String] = None): JsObject =
    Json.obj(
      "label_id"   -> (label \ "label_id").as[Int],
      "label_type" -> (label \ "label_type").as[String],
      "comment"    -> text,
      "reason"     -> reason,
      "pano_id"    -> (label \ "pano_id").as[String],
      "heading"    -> (label \ "heading").as[Double],
      "pitch"      -> (label \ "pitch").as[Double],
      "zoom"       -> (label \ "zoom").as[Double],
      "lat"        -> (label \ "lat").as[Double],
      "lng"        -> (label \ "lng").as[Double]
    )

  /** Posts a Validate-tool submission over HTTP as the session's user. */
  private def postValidationTask(session: Seq[Cookie], payload: JsValue) =
    route(app, FakeRequest(POST, "/validationTask").withCookies(session*).withJsonBody(payload).withCSRFToken).get

  /** Posts a LabelMap/Gallery validation over HTTP as the session's user. */
  private def postLabelMapValidation(session: Seq[Cookie], payload: JsValue) =
    route(
      app,
      FakeRequest(POST, "/labelmap/validate").withCookies(session*).withJsonBody(payload).withCSRFToken
    ).get

  /** Posts a LabelMap/Gallery comment over HTTP as the session's user. */
  private def postLabelMapComment(session: Seq[Cookie], payload: JsValue) =
    route(
      app,
      FakeRequest(POST, "/labelmap/comment").withCookies(session*).withJsonBody(payload).withCSRFToken
    ).get

  /**
   * Deletes the session user's own comment on a label over HTTP, from the card's Delete control (#5015).
   *
   * @param labelType The type the card showed (#5510); the label's current type when not given.
   */
  private def deleteLabelMapComment(session: Seq[Cookie], labelId: Int, labelType: Option[String] = None) = {
    val lt = labelType.getOrElse(currentLabelType(labelId))
    route(
      app,
      FakeRequest(DELETE, s"/labelmap/comment/$labelId?labelType=$lt").withCookies(session*).withCSRFToken
    ).get
  }

  private def currentLabelType(labelId: Int): String =
    run(sql"SELECT label_type::text FROM label WHERE label_id = $labelId".as[String]).head

  /** The user's live comments on the label as (text, label_type), by text. */
  private def commentTypesOn(labelId: Int, userId: String): Seq[(String, String)] =
    run(
      sql"""SELECT comment, label_type::text FROM validation_task_comment
            WHERE label_id = $labelId AND user_id = $userId ORDER BY comment""".as[(String, String)]
    )

  /**
   * The user's validation of a label, if any.
   *
   * @return The validation result and the mission it was recorded under, or None when the user has no validation of
   *         this label — which is what an undo must leave behind.
   */
  private def validationRow(labelId: Int, userId: String): Option[(String, Int)] =
    run(
      sql"""SELECT validation_result::text, mission_id FROM label_validation
            WHERE label_id = $labelId AND user_id = $userId""".as[(String, Int)]
    ).headOption

  /** How many validations of the label the user holds — the unique constraint caps this at 1. */
  private def validationCount(labelId: Int, userId: String): Int =
    run(
      sql"SELECT count(*) FROM label_validation WHERE label_id = $labelId AND user_id = $userId".as[Int]
    ).head

  /** The user's free-text comments on the label. */
  private def commentsOn(labelId: Int, userId: String): Seq[String] =
    run(
      sql"SELECT comment FROM validation_task_comment WHERE label_id = $labelId AND user_id = $userId".as[String]
    )

  /**
   * The superseded versions of the user's comment on the label, oldest first (#5076).
   *
   * @return Each version's text paired with what ended it, the pair the live table cannot answer for.
   */
  private def commentVersionsOn(labelId: Int, userId: String): Seq[(String, String)] =
    run(
      sql"""SELECT comment, change_type::text FROM validation_task_comment_history
            WHERE label_id = $labelId AND user_id = $userId
            ORDER BY superseded_at, validation_task_comment_history_id""".as[(String, String)]
    )

  /** The session user's own comment on the label, as `GET /label/id/:labelId` hands it to the label card. */
  private def ownComment(session: Seq[Cookie], labelId: Int): JsObject = {
    val res = route(app, FakeRequest(GET, s"/label/id/$labelId").withCookies(session*)).get
    status(res) mustBe OK
    val own = (contentAsJson(res) \ "comments").as[Seq[JsObject]].filter(c => (c \ "mine").as[Boolean])
    own must have size 1
    own.head
  }

  /** The `validation` chip on the session user's own comment, read back through `GET /label/id/:labelId`. */
  private def ownCommentValidation(session: Seq[Cookie], labelId: Int): Option[String] =
    (ownComment(session, labelId) \ "validation").asOpt[String]

  /** The stored reason id on the user's comment, live and superseded (#5475): `(reason, change_type)` pairs. */
  private def reasonsOn(labelId: Int, userId: String): (Option[String], Seq[(Option[String], String)]) = {
    val live = run(
      sql"SELECT reason::text FROM validation_task_comment WHERE label_id = $labelId AND user_id = $userId"
        .as[Option[String]]
    ).headOption.flatten
    val history = run(
      sql"""SELECT reason::text, change_type::text FROM validation_task_comment_history
            WHERE label_id = $labelId AND user_id = $userId
            ORDER BY superseded_at, validation_task_comment_history_id""".as[(Option[String], String)]
    )
    (live, history)
  }

  /**
   * A canned Disagree reason the label's type offers, one of its Unsure reasons (offered, but for the other vote),
   * and one no type-mate would, the ids a stale or hostile client could send. Cancels on a label whose type has no
   * canned reasons (none of the types Validate serves).
   */
  private def reasonsFor(label: JsObject): (String, String, String) = {
    val labelType = LabelType.withName((label \ "label_type").as[String])
    val disagree  = ValidationReason.offered(labelType, ValidationOption.Disagree)
    val unsure    = ValidationReason.offered(labelType, ValidationOption.Unsure)
    assume(disagree.nonEmpty && unsure.nonEmpty, s"${labelType.name} offers no canned reasons")
    val foreign = ValidationReason.values.find(r => !ValidationReason.offersReason(labelType, r))
    assume(foreign.isDefined, "every reason is offered on this type")
    (disagree.last.name, unsure.head.name, foreign.get.name)
  }

  /** How many `label_history` rows the label carries; a validation that changes nothing must not add one. */
  private def labelHistoryCount(labelId: Int): Int =
    run(sql"SELECT count(*) FROM label_history WHERE label_id = $labelId".as[Int]).head

  /** The edit submitted with the user's validation of the label, as (old_severity, new_severity), if any. */
  private def editForValidation(labelId: Int, userId: String): Option[(Option[Int], Option[Int])] =
    run(
      sql"""SELECT label_edit.old_severity, label_edit.new_severity
            FROM label_edit
            INNER JOIN label_validation ON label_edit.label_validation_id = label_validation.label_validation_id
            WHERE label_validation.label_id = $labelId AND label_validation.user_id = $userId"""
        .as[(Option[Int], Option[Int])]
    ).headOption

  /** Crosswalk's merged surface tag (#4082), spelled as the `tag` table spells it. */
  private val MergedSurfaceTag = "bumpy/cracked surface"

  /**
   * Turns a batch label into a Crosswalk carrying the given tags, since the batch holds whatever type the mission
   * drew. The suite's backups put its type and tags back.
   *
   * @return The label as the Validate page would hold it after the change.
   */
  private def asCrosswalk(label: JsObject, tags: Seq[String]): JsObject = {
    val labelId = (label \ "label_id").as[Int]
    backupLabel(labelId)
    if (!labelTypeBackup.contains(labelId)) labelTypeBackup += (labelId -> (label \ "label_type").as[String])
    val _ = run(
      sqlu"""UPDATE label SET label_type = 'Crosswalk', tags = string_to_array(${tags.mkString("|")}, '|')
             WHERE label_id = $labelId"""
    )
    label ++ Json.obj("label_type" -> "Crosswalk", "tags" -> tags)
  }

  /** The mission's recorded progress, which the client reports alongside each validation. */
  private def missionProgress(missionId: Int): Int =
    run(sql"SELECT labels_progress FROM mission WHERE mission_id = $missionId".as[Int]).head

  /**
   * Removes the suite's own rows and puts back every real label it validated.
   *
   * The happy path already undoes its validations through the endpoint; this is the safety net for a run that dies
   * partway through, where the shared dev DB would otherwise keep a real label's inflated counts forever. Derived
   * aggregates the deletion can't restore (the labeler's `user_stat.accuracy`) are recomputed by the nightly job.
   */
  private def deleteSubmittedData(): Unit = {
    createdUserIds.foreach { uId =>
      val _ = run(
        DBIO.seq(
          sqlu"""DELETE FROM label_history
                 WHERE label_edit_id IN (SELECT label_edit_id FROM label_edit WHERE user_id = $uId)""",
          sqlu"DELETE FROM label_edit WHERE user_id = $uId",
          sqlu"""DELETE FROM label_ai_assessment
                 WHERE label_validation_id IN (SELECT label_validation_id FROM label_validation WHERE user_id = $uId)""",
          sqlu"DELETE FROM validation_task_comment_history WHERE user_id = $uId",
          sqlu"DELETE FROM validation_task_comment WHERE mission_id IN (SELECT mission_id FROM mission WHERE user_id = $uId)",
          sqlu"""DELETE FROM validation_task_environment
                 WHERE mission_id IN (SELECT mission_id FROM mission WHERE user_id = $uId)""",
          sqlu"""DELETE FROM validation_task_interaction
                 WHERE mission_id IN (SELECT mission_id FROM mission WHERE user_id = $uId)""",
          sqlu"DELETE FROM label_validation WHERE user_id = $uId",
          sqlu"DELETE FROM mission WHERE user_id = $uId"
        )
      )
    }
    labelTypeBackup.foreach { case (labelId, labelType) =>
      val _ = run(sqlu"UPDATE label SET label_type = $labelType::label_type WHERE label_id = $labelId")
    }
    labelBackup.foreach { case (labelId, state) =>
      val _ = run(
        labelsQ
          .filter(_.labelId === labelId)
          .map(l => (l.agreeCount, l.disagreeCount, l.unsureCount, l.correct, l.severity, l.tags))
          .update((state.agreeCount, state.disagreeCount, state.unsureCount, state.correct, state.severity, state.tags))
      )
    }
  }

  /** Accounts promoted to Administrator, demoted in `afterAll` so no standing admin is left in the shared DB. */
  private var promotedUserIds: Set[String] = Set.empty

  /** Roles are resolved per request, so an existing session gains admin access at once. */
  private def grantAdmin(userId: String): Unit = {
    promotedUserIds += userId
    val _ = run(
      sqlu"""UPDATE sidewalk_login.user_role SET role = 'Administrator'::sidewalk_login.role WHERE user_id = $userId"""
    )
  }

  override def afterAll(): Unit = {
    try {
      promotedUserIds.foreach { userId =>
        val _ = run(
          sqlu"""UPDATE sidewalk_login.user_role SET role = 'Anonymous'::sidewalk_login.role WHERE user_id = $userId"""
        )
      }
      deleteSubmittedData()
    } finally super.afterAll()
  }

  "POST /validationTask" should {
    "401 an unauthenticated submission" in {
      // Sec-Fetch-Mode pins the fetch/XHR arm of ControllerUtils.anonSignupRedirect — what the real client hits;
      // RouteAuthPostureSpec covers the navigation arm.
      val resp = route(
        app,
        FakeRequest(POST, "/validationTask")
          .withHeaders("Sec-Fetch-Mode" -> "cors")
          .withJsonBody(Json.obj())
          .withCSRFToken
      ).get
      status(resp) mustBe UNAUTHORIZED
    }

    "400 a payload that doesn't match the submission contract" in {
      val session = freshAnonSession()
      val resp    = postValidationTask(session, Json.obj("validations" -> "bogus"))
      status(resp) mustBe BAD_REQUEST
      (contentAsJson(resp) \ "status").as[String] mustBe "Error"
    }

    "write a label_validation row for an Agree, bump the label's agree count, and clear both on undo" in {
      val session      = freshAnonSession()
      val b            = fetchValidateBootstrap(session)
      val label        = b.labels.head
      val labelId      = (label \ "label_id").as[Int]
      val before       = backupLabel(labelId)
      val historyCount = labelHistoryCount(labelId)

      val posted = postValidationTask(
        session,
        taskSubmission(b, Seq(validationJson(label, b.missionId, "Agree")), Some(missionProgressJson(b, 1)))
      )
      status(posted) mustBe OK
      (contentAsJson(posted) \ "has_mission_available").as[Boolean] mustBe true

      validationRow(labelId, b.userId) mustBe Some(("Agree", b.missionId))
      missionProgress(b.missionId) mustBe 1

      // An Agree that re-sends the label's own severity and tags is a pure vote: the counts move, the label's own
      // content doesn't, and nothing is appended to its edit history.
      val agreed = labelState(labelId)
      agreed.agreeCount mustBe before.agreeCount + 1
      agreed.severity mustBe before.severity
      agreed.tags mustBe before.tags
      labelHistoryCount(labelId) mustBe historyCount

      // The async writes that ride the same submission: interaction and environment rows.
      eventually(timeout(Span(15, Seconds)), interval(Span(250, Millis))) {
        run(
          sql"SELECT count(*) FROM validation_task_environment WHERE mission_id = ${b.missionId}".as[Int]
        ).head mustBe 1
      }
      if (interactionsLogged) {
        eventually(timeout(Span(15, Seconds)), interval(Span(250, Millis))) {
          run(
            sql"SELECT count(*) FROM validation_task_interaction WHERE mission_id = ${b.missionId}".as[Int]
          ).head mustBe 1
        }
      } else {
        info("validation_task_interaction is absent from this schema, so its assertion is skipped.")
      }

      // The undo flow (#4653): the same endpoint with undone=true deletes the validation and restores the counts. The
      // client decrements its mission progress and reports it on the undo POST like any other submission, so the
      // mission row must walk back with it.
      val undone = postValidationTask(
        session,
        taskSubmission(
          b,
          Seq(validationJson(label, b.missionId, "Agree", undone = true)),
          Some(missionProgressJson(b, 0))
        )
      )
      status(undone) mustBe OK
      validationRow(labelId, b.userId) mustBe None
      labelState(labelId) mustBe before
      missionProgress(b.missionId) mustBe 0
    }

    "ignore a severity change submitted with a non-admin's Agree, since only admins edit through a vote" in {
      val session = freshAnonSession()
      val b       = fetchValidateBootstrap(session)
      val label   = b.labels
        .find(l => (l \ "severity").asOpt[Int].isDefined)
        .getOrElse(cancel("No label in the batch carries a severity to change."))
      val labelId     = (label \ "label_id").as[Int]
      val before      = backupLabel(labelId)
      val newSeverity = if (before.severity.contains(1)) 2 else 1

      val posted = postValidationTask(
        session,
        taskSubmission(
          b,
          Seq(validationJson(label, b.missionId, "Agree", severity = Some(Some(newSeverity)))),
          Some(missionProgressJson(b, 1))
        )
      )
      status(posted) mustBe OK
      labelState(labelId).severity mustBe before.severity
      editForValidation(labelId, b.userId) mustBe None
    }

    "record a severity change on an admin's Agree as an edit linked to the vote, and unwind it on undo (#2575)" in {
      val session = freshAnonSession()
      val b       = fetchValidateBootstrap(session)
      grantAdmin(b.userId)
      // Needs a label whose type carries a severity; Occlusion/Signal labels don't, and their severity stays null.
      val label = b.labels
        .find(l => (l \ "severity").asOpt[Int].isDefined)
        .getOrElse(cancel("No label in the batch carries a severity to change."))
      val labelId      = (label \ "label_id").as[Int]
      val before       = backupLabel(labelId)
      val historyCount = labelHistoryCount(labelId)
      val newSeverity  = if (before.severity.contains(1)) 2 else 1

      val posted = postValidationTask(
        session,
        taskSubmission(
          b,
          Seq(validationJson(label, b.missionId, "Agree", severity = Some(Some(newSeverity)))),
          Some(missionProgressJson(b, 1))
        )
      )
      status(posted) mustBe OK

      // The label takes the new severity; the change is a label_edit tied to the vote, with one history row.
      labelState(labelId).severity mustBe Some(newSeverity)
      editForValidation(labelId, b.userId) mustBe Some((before.severity, Some(newSeverity)))
      labelHistoryCount(labelId) mustBe historyCount + 1

      // A Disagree never applies a change, even when the payload carries one.
      val disagreed = postValidationTask(
        session,
        taskSubmission(
          b,
          Seq(validationJson(label, b.missionId, "Disagree", severity = Some(Some(newSeverity)))),
          Some(missionProgressJson(b, 1))
        )
      )
      status(disagreed) mustBe OK
      labelState(labelId).severity mustBe before.severity
      editForValidation(labelId, b.userId) mustBe None
      labelHistoryCount(labelId) mustBe historyCount

      // Undoing the vote unwinds the edit with it.
      status(
        postValidationTask(
          session,
          taskSubmission(
            b,
            Seq(validationJson(label, b.missionId, "Agree", severity = Some(Some(newSeverity)))),
            Some(missionProgressJson(b, 1))
          )
        )
      ) mustBe OK
      labelState(labelId).severity mustBe Some(newSeverity)
      val undone = postValidationTask(
        session,
        taskSubmission(
          b,
          Seq(validationJson(label, b.missionId, "Agree", undone = true, severity = Some(Some(newSeverity)))),
          Some(missionProgressJson(b, 0))
        )
      )
      status(undone) mustBe OK
      validationRow(labelId, b.userId) mustBe None
      labelState(labelId) mustBe before
      editForValidation(labelId, b.userId) mustBe None
      labelHistoryCount(labelId) mustBe historyCount
    }

    "answer 200 and leave one row when the identical submission arrives twice (#4377)" in {
      val session      = freshAnonSession()
      val b            = fetchValidateBootstrap(session)
      val label        = b.labels.head
      val labelId      = (label \ "label_id").as[Int]
      val before       = backupLabel(labelId)
      val historyCount = labelHistoryCount(labelId)
      val submission   =
        taskSubmission(b, Seq(validationJson(label, b.missionId, "Agree")), Some(missionProgressJson(b, 1)))

      status(postValidationTask(session, submission)) mustBe OK
      // A client that missed the first response resends the same snapshot verbatim.
      status(postValidationTask(session, submission)) mustBe OK

      validationCount(labelId, b.userId) mustBe 1
      validationRow(labelId, b.userId) mustBe Some(("Agree", b.missionId))
      labelState(labelId).agreeCount mustBe before.agreeCount + 1 // The replace path nets one vote, not two.
      labelHistoryCount(labelId) mustBe historyCount
    }

    "let a second validation of the same label replace the first verdict (#4377)" in {
      val session = freshAnonSession()
      val b       = fetchValidateBootstrap(session)
      val label   = b.labels.head
      val labelId = (label \ "label_id").as[Int]
      val before  = backupLabel(labelId)

      val progress = Some(missionProgressJson(b, 1))
      status(postValidationTask(session, taskSubmission(b, Seq(validationJson(label, b.missionId, "Agree")), progress)))
        .mustBe(OK)
      status(
        postValidationTask(session, taskSubmission(b, Seq(validationJson(label, b.missionId, "Disagree")), progress))
      ).mustBe(OK)

      validationCount(labelId, b.userId) mustBe 1
      validationRow(labelId, b.userId).map(_._1) mustBe Some("Disagree")
      val after = labelState(labelId)
      after.agreeCount mustBe before.agreeCount
      after.disagreeCount mustBe before.disagreeCount + 1
    }

    "apply a batch in label order while keeping each label's own votes in the order cast (#5475)" in {
      val session = freshAnonSession()
      val b       = fetchValidateBootstrap(session)
      // Descending, so the lock-order sort has to move them; the first label's three entries must still run in order.
      val pair  = b.labels.take(2).sortBy(l => -(l \ "label_id").as[Int])
      val high  = pair(0)
      val low   = pair(1)
      val batch = Seq(
        validationJson(high, b.missionId, "Agree"),
        validationJson(low, b.missionId, "Unsure"),
        validationJson(high, b.missionId, "Agree", undone = true),
        validationJson(high, b.missionId, "Disagree", redone = true)
      )

      status(postValidationTask(session, taskSubmission(b, batch, Some(missionProgressJson(b, 2))))) mustBe OK

      validationRow((high \ "label_id").as[Int], b.userId).map(_._1) mustBe Some("Disagree")
      validationCount((high \ "label_id").as[Int], b.userId) mustBe 1
      validationRow((low \ "label_id").as[Int], b.userId).map(_._1) mustBe Some("Unsure")
    }

    "keep the user's earlier comment when a repeat validation carries none (#4377)" in {
      val session = freshAnonSession()
      val b       = fetchValidateBootstrap(session)
      val label   = b.labels.head
      val labelId = (label \ "label_id").as[Int]
      val _       = backupLabel(labelId)

      val progress    = Some(missionProgressJson(b, 1))
      val withComment =
        Seq(validationJson(label, b.missionId, "Agree", comment = Some("Ramp is behind the parked car.")))
      status(postValidationTask(session, taskSubmission(b, withComment, progress))) mustBe OK
      commentsOn(labelId, b.userId) mustBe Seq("Ramp is behind the parked car.")

      // Validating again without commenting must not take the free text down with the old vote.
      status(
        postValidationTask(session, taskSubmission(b, Seq(validationJson(label, b.missionId, "Disagree")), progress))
      ) mustBe OK
      commentsOn(labelId, b.userId) mustBe Seq("Ramp is behind the parked car.")

      // A repeat that does carry a comment leaves exactly one row, not two stacked ones.
      val newComment = Seq(validationJson(label, b.missionId, "Agree", comment = Some("Looking again, it is fine.")))
      status(postValidationTask(session, taskSubmission(b, newComment, progress))) mustBe OK
      commentsOn(labelId, b.userId) mustBe Seq("Looking again, it is fine.")

      // One version, not two: the repeat in the middle superseded nothing, so it recorded nothing (#5076).
      commentVersionsOn(labelId, b.userId) mustBe Seq(("Ramp is behind the parked car.", "edit"))
    }

    "keep the comment a retracted vote takes with it (#5076)" in {
      val session = freshAnonSession()
      val b       = fetchValidateBootstrap(session)
      val label   = b.labels.head
      val labelId = (label \ "label_id").as[Int]
      val _       = backupLabel(labelId)

      val progress  = Some(missionProgressJson(b, 1))
      val commented = Seq(validationJson(label, b.missionId, "Agree", comment = Some("Ramp is buried in snow.")))
      status(postValidationTask(session, taskSubmission(b, commented, progress))) mustBe OK

      // Undoing the vote clears the comment that rode in with it, which is no request to erase the text — so it is
      // recorded apart from the label card's Delete control.
      val undone = Seq(validationJson(label, b.missionId, "Agree", undone = true))
      status(postValidationTask(session, taskSubmission(b, undone, progress))) mustBe OK
      commentsOn(labelId, b.userId) mustBe empty
      commentVersionsOn(labelId, b.userId) mustBe Seq(("Ramp is buried in snow.", "validation_change"))
    }

    "record an undo that carries a comment as a retraction, not an edit (#5076)" in {
      val session = freshAnonSession()
      val b       = fetchValidateBootstrap(session)
      val label   = b.labels.head
      val labelId = (label \ "label_id").as[Int]
      val _       = backupLabel(labelId)

      val progress  = Some(missionProgressJson(b, 1))
      val commented = Seq(validationJson(label, b.missionId, "Agree", comment = Some("Ramp is buried in snow.")))
      status(postValidationTask(session, taskSubmission(b, commented, progress))) mustBe OK

      // An undo inserts nothing afterwards, so a comment attached to one supersedes nothing. Calling it an edit
      // would claim a replacement that never arrives, in the field that exists to tell the two apart.
      val undoneWithComment =
        Seq(validationJson(label, b.missionId, "Agree", undone = true, comment = Some("Never mind.")))
      status(postValidationTask(session, taskSubmission(b, undoneWithComment, progress))) mustBe OK
      commentsOn(labelId, b.userId) mustBe empty
      commentVersionsOn(labelId, b.userId) mustBe Seq(("Ramp is buried in snow.", "validation_change"))
    }

    "answer 200 to a duplicate mission-complete submission and still hand back the next mission (#4377)" in {
      val session = freshAnonSession()
      val b       = fetchValidateBootstrap(session)
      val label   = b.labels.head
      val labelId = (label \ "label_id").as[Int]
      val _       = backupLabel(labelId)
      // completed=true drives the mission transition, so a 500 here is the one that strands the UI.
      val complete   = missionProgressJson(b, 1) ++ Json.obj("completed" -> true)
      val submission = taskSubmission(b, Seq(validationJson(label, b.missionId, "Agree")), Some(complete))

      val first = postValidationTask(session, submission)
      status(first) mustBe OK
      val retried = postValidationTask(session, submission)
      status(retried) mustBe OK

      // The retry must carry the same transition payload the lost response did, or the client can't advance.
      (contentAsJson(retried) \ "has_mission_available").as[Boolean] mustBe
        (contentAsJson(first) \ "has_mission_available").as[Boolean]
      validationCount(labelId, b.userId) mustBe 1
    }
  }

  "POST /labelmap/validate" should {
    "write a validation under an auto-created labelmapValidation mission, and clear it on undo" in {
      // The validate bootstrap is only a source of a real, well-formed label payload here; this endpoint mints its own
      // mission, and the one the bootstrap created is deleted with the rest of the suite's rows in afterAll.
      val session = freshAnonSession()
      val b       = fetchValidateBootstrap(session)
      val label   = b.labels.head
      val labelId = (label \ "label_id").as[Int]
      val before  = backupLabel(labelId)

      val posted = postLabelMapValidation(session, labelMapValidationJson(label, "Agree"))
      status(posted) mustBe OK
      (contentAsJson(posted) \ "status").as[String] mustBe "Success"

      val row = validationRow(labelId, b.userId)
      row mustBe defined
      row.get._1 mustBe "Agree"
      // This endpoint mints (or resumes) its own mission rather than using Validate's.
      val missionType =
        run(sql"SELECT mission_type::text FROM mission WHERE mission_id = ${row.get._2}".as[String]).head
      missionType mustBe "labelmapValidation"
      labelState(labelId).agreeCount mustBe before.agreeCount + 1

      val undone = postLabelMapValidation(session, labelMapValidationJson(label, "Agree", undone = true))
      status(undone) mustBe OK
      validationRow(labelId, b.userId) mustBe None
      labelState(labelId) mustBe before
    }
  }

  "POST /labelmap/comment" should {
    "replace the user's earlier comment on the label rather than stacking a second one (#4942)" in {
      val session = freshAnonSession()
      val b       = fetchValidateBootstrap(session)
      val label   = b.labels.head
      val labelId = (label \ "label_id").as[Int]

      val first = postLabelMapComment(session, labelMapCommentJson(label, "Ramp is behind the parked car."))
      status(first) mustBe OK
      (contentAsJson(first) \ "comment_id").as[Int] must be > 0
      commentsOn(labelId, b.userId) mustBe Seq("Ramp is behind the parked car.")

      // Revising a comment is the flow that has to land on the user's existing row for the label, not beside it.
      val revised = postLabelMapComment(session, labelMapCommentJson(label, "Looking again, it is fine."))
      status(revised) mustBe OK
      commentsOn(labelId, b.userId) mustBe Seq("Looking again, it is fine.")
    }

    "keep every wording a comment has passed through, not just the current one (#5076)" in {
      val session = freshAnonSession()
      val b       = fetchValidateBootstrap(session)
      val label   = b.labels.head
      val labelId = (label \ "label_id").as[Int]

      status(postLabelMapComment(session, labelMapCommentJson(label, "Ramp is behind the car."))) mustBe OK
      commentVersionsOn(labelId, b.userId) mustBe empty

      // Two revisions, so the order of the versions is checkable and not an accident of there being only one.
      status(postLabelMapComment(session, labelMapCommentJson(label, "Ramp is behind the parked car."))) mustBe OK
      status(postLabelMapComment(session, labelMapCommentJson(label, "Looking again, it is fine."))) mustBe OK

      commentsOn(labelId, b.userId) mustBe Seq("Looking again, it is fine.")
      commentVersionsOn(labelId, b.userId) mustBe Seq(
        ("Ramp is behind the car.", "edit"),
        ("Ramp is behind the parked car.", "edit")
      )
    }

    "pair each comment with the commenter's current vote when read back (#5015)" in {
      val session = freshAnonSession()
      val b       = fetchValidateBootstrap(session)
      val label   = b.labels.head
      val labelId = (label \ "label_id").as[Int]
      backupLabel(labelId)

      // A comment needs no vote; the (label_id, user_id) join then has nothing to attach.
      status(postLabelMapComment(session, labelMapCommentJson(label, "Hard to tell from this angle."))) mustBe OK
      ownCommentValidation(session, labelId) mustBe None

      // Voting fills the chip in, and a later re-vote moves it: the comment carries the current vote, not a stored one.
      status(postLabelMapValidation(session, labelMapValidationJson(label, "Unsure"))) mustBe OK
      ownCommentValidation(session, labelId) mustBe Some("Unsure")
      status(postLabelMapValidation(session, labelMapValidationJson(label, "Agree"))) mustBe OK
      ownCommentValidation(session, labelId) mustBe Some("Agree")
    }

    "store a canned reason as its id beside the text, and hand it back to the label card (#5475)" in {
      val session        = freshAnonSession()
      val b              = fetchValidateBootstrap(session)
      val label          = b.labels.head
      val labelId        = (label \ "label_id").as[Int]
      val _              = backupLabel(labelId)
      val (reason, _, _) = reasonsFor(label)

      // The pop-up only appears once a vote is on record, and the server holds the reason to that vote.
      status(postLabelMapValidation(session, labelMapValidationJson(label, "Disagree"))) mustBe OK
      status(postLabelMapComment(session, labelMapCommentJson(label, "This is a driveway", Some(reason)))) mustBe OK
      reasonsOn(labelId, b.userId) mustBe (Some(reason), Seq.empty)
      (ownComment(session, labelId) \ "reason").asOpt[String] mustBe Some(reason)

      // Typed words replace the canned reason, and the superseded version keeps the id it was picked as.
      status(postLabelMapComment(session, labelMapCommentJson(label, "It is a garage entrance."))) mustBe OK
      reasonsOn(labelId, b.userId) mustBe (None, Seq((Some(reason), "edit")))
      (ownComment(session, labelId) \ "reason").asOpt[String] mustBe None
    }

    "keep typed words across a card's vote change, but not a canned reason the new vote doesn't take (#5475)" in {
      val session                = freshAnonSession()
      val b                      = fetchValidateBootstrap(session)
      val label                  = b.labels.head
      val labelId                = (label \ "label_id").as[Int]
      val _                      = backupLabel(labelId)
      val (reason, _, _)         = reasonsFor(label)
      def revote(result: String) =
        status(postLabelMapValidation(session, labelMapValidationJson(label, result, redone = true))) mustBe OK

      // The words describe the label, so they ride every change, and nothing is archived along the way.
      status(postLabelMapValidation(session, labelMapValidationJson(label, "Unsure"))) mustBe OK
      status(postLabelMapComment(session, labelMapCommentJson(label, "Hard to tell in the shade."))) mustBe OK
      for (result <- Seq("Disagree", "Agree", "Disagree")) {
        revote(result)
        commentsOn(labelId, b.userId) mustBe Seq("Hard to tell in the shade.")
        ownCommentValidation(session, labelId) mustBe Some(result)
      }
      commentVersionsOn(labelId, b.userId) mustBe empty

      // A canned reason explains one vote, so a change to a vote that doesn't offer it retracts it (#5076).
      status(postLabelMapComment(session, labelMapCommentJson(label, "Canned", Some(reason)))) mustBe OK
      revote("Unsure")
      commentsOn(labelId, b.userId) mustBe empty
      reasonsOn(labelId, b.userId)._2.last mustBe (Some(reason), "validation_change")

      status(postLabelMapComment(session, labelMapCommentJson(label, "Still unsure."))) mustBe OK
      status(postLabelMapValidation(session, labelMapValidationJson(label, "Unsure", undone = true))) mustBe OK
      commentsOn(labelId, b.userId) mustBe empty
    }

    "retract typed words on a Validate-tool redo, which is an undo and a fresh vote (#5076)" in {
      val session  = freshAnonSession()
      val b        = fetchValidateBootstrap(session)
      val label    = b.labels.head
      val labelId  = (label \ "label_id").as[Int]
      val _        = backupLabel(labelId)
      val progress = Some(missionProgressJson(b, 1))

      val first = Seq(validationJson(label, b.missionId, "Unsure", comment = Some("Hard to tell.")))
      status(postValidationTask(session, taskSubmission(b, first, progress))) mustBe OK
      val redo = Seq(validationJson(label, b.missionId, "Disagree", redone = true))
      status(postValidationTask(session, taskSubmission(b, redo, progress))) mustBe OK
      commentsOn(labelId, b.userId) mustBe empty
    }

    "refuse a reason the user's vote doesn't take, the type doesn't offer, or the vocabulary doesn't know (#5475)" in {
      val session                         = freshAnonSession()
      val b                               = fetchValidateBootstrap(session)
      val label                           = b.labels.head
      val labelId                         = (label \ "label_id").as[Int]
      val _                               = backupLabel(labelId)
      val (reason, unsureReason, foreign) = reasonsFor(label)

      // No vote yet: there is nothing for a reason to explain.
      status(postLabelMapComment(session, labelMapCommentJson(label, "Nope", Some(reason)))) mustBe BAD_REQUEST
      status(postLabelMapValidation(session, labelMapValidationJson(label, "Disagree"))) mustBe OK
      // Each of these would store an id no menu showed for this label and vote, the drift the enum exists to
      // prevent, including a Disagree-vote user sending an Unsure reason after the vote moved under the pick.
      status(postLabelMapComment(session, labelMapCommentJson(label, "Nope", Some(unsureReason)))) mustBe BAD_REQUEST
      status(postLabelMapComment(session, labelMapCommentJson(label, "Nope", Some(foreign)))) mustBe BAD_REQUEST
      status(postLabelMapComment(session, labelMapCommentJson(label, "Nope", Some("no-button-2")))) mustBe BAD_REQUEST
      commentsOn(labelId, b.userId) mustBe empty
    }

    "store the reason a Validate-tool vote carries, and drop one its vote doesn't take without losing the vote (#5475)" in {
      val session              = freshAnonSession()
      val b                    = fetchValidateBootstrap(session)
      val label                = b.labels.head
      val labelId              = (label \ "label_id").as[Int]
      val _                    = backupLabel(labelId)
      val (reason, _, foreign) = reasonsFor(label)
      val progress             = Some(missionProgressJson(b, 1))

      val canned = Seq(validationJson(label, b.missionId, "Disagree", comment = Some("Canned"), reason = Some(reason)))
      status(postValidationTask(session, taskSubmission(b, canned, progress))) mustBe OK
      reasonsOn(labelId, b.userId) mustBe (Some(reason), Seq.empty)

      // A page open across a catalog change may name a reason no menu shows any more: the vote and its text land,
      // the id does not, and nothing in the batch is refused.
      val stale = Seq(validationJson(label, b.missionId, "Disagree", comment = Some("Stale"), reason = Some(foreign)))
      status(postValidationTask(session, taskSubmission(b, stale, progress))) mustBe OK
      commentsOn(labelId, b.userId) mustBe Seq("Stale")
      reasonsOn(labelId, b.userId) mustBe (None, Seq((Some(reason), "edit")))

      // A reason the type offers, but for the other vote, is dropped the same way: the id has to explain this vote.
      val crossed = Seq(validationJson(label, b.missionId, "Unsure", comment = Some("Crossed"), reason = Some(reason)))
      status(postValidationTask(session, taskSubmission(b, crossed, progress))) mustBe OK
      commentsOn(labelId, b.userId) mustBe Seq("Crossed")
      reasonsOn(labelId, b.userId)._1 mustBe None

      // An undo carrying a reasoned comment retracts rather than stores it, reason included (#5076).
      val undo = Seq(
        validationJson(label, b.missionId, "Unsure", undone = true, comment = Some("Crossed"), reason = Some(reason))
      )
      status(postValidationTask(session, taskSubmission(b, undo, progress))) mustBe OK
      commentsOn(labelId, b.userId) mustBe empty
      reasonsOn(labelId, b.userId)._2.last mustBe (None, "validation_change")
    }

    "delete the user's own comment without touching their vote (#5015)" in {
      val session = freshAnonSession()
      val b       = fetchValidateBootstrap(session)
      val label   = b.labels.head
      val labelId = (label \ "label_id").as[Int]
      backupLabel(labelId)

      status(postLabelMapValidation(session, labelMapValidationJson(label, "Unsure"))) mustBe OK
      status(postLabelMapComment(session, labelMapCommentJson(label, "Cannot tell under the snow."))) mustBe OK
      commentsOn(labelId, b.userId) mustBe Seq("Cannot tell under the snow.")

      val deleted = deleteLabelMapComment(session, labelId)
      status(deleted) mustBe OK
      (contentAsJson(deleted) \ "deleted").as[Int] mustBe 1
      commentsOn(labelId, b.userId) mustBe empty

      // The verdict survives. Removing a comment and retracting a vote are separate acts, which is what this route
      // is for — the vote-clearing path deletes both together.
      validationRow(labelId, b.userId).map(_._1) mustBe Some("Unsure")

      // Delete means it leaves the tool, not that the words are destroyed, and it is marked the deliberate act it
      // is, apart from a comment a vote change dropped (#5076).
      commentVersionsOn(labelId, b.userId) mustBe Seq(("Cannot tell under the snow.", "delete"))
    }

    "treat deleting a comment that isn't there as a no-op rather than an error (#5015)" in {
      val session = freshAnonSession()
      val b       = fetchValidateBootstrap(session)
      val labelId = (b.labels.head \ "label_id").as[Int]
      backupLabel(labelId)

      // A double-click, or a Delete on a comment another tab already removed, must not surface as a failure.
      val res = deleteLabelMapComment(session, labelId)
      status(res) mustBe OK
      (contentAsJson(res) \ "deleted").as[Int] mustBe 0
      // A version records a comment that stopped being current, so a delete that removed nothing must write none.
      commentVersionsOn(labelId, b.userId) mustBe empty
    }

    "delete only the caller's own comment, leaving other users' alone (#5015)" in {
      val mine    = freshAnonSession()
      val b       = fetchValidateBootstrap(mine)
      val label   = b.labels.head
      val labelId = (label \ "label_id").as[Int]
      backupLabel(labelId)

      val theirs  = freshAnonSession()
      val theirId = fetchValidateBootstrap(theirs).userId

      status(postLabelMapComment(mine, labelMapCommentJson(label, "Mine."))) mustBe OK
      status(postLabelMapComment(theirs, labelMapCommentJson(label, "Theirs."))) mustBe OK

      // The route is keyed by label and scoped by session, so there is no id to forge another user's comment with.
      status(deleteLabelMapComment(mine, labelId)) mustBe OK
      commentsOn(labelId, b.userId) mustBe empty
      commentsOn(labelId, theirId) mustBe Seq("Theirs.")
    }

    "keep a comment per label type, show only the current type's, and refuse one on a stale type (#5510)" in {
      val session     = freshAnonSession()
      val b           = fetchValidateBootstrap(session)
      val label       = b.labels.head
      val labelId     = (label \ "label_id").as[Int]
      val currentType = (label \ "label_type").as[String]
      val otherType   = if (currentType == "Obstacle") "SurfaceProblem" else "Obstacle"
      backupLabel(labelId)

      // Stands in for a comment written before the label's type was changed.
      status(postLabelMapComment(session, labelMapCommentJson(label, "About the old type."))) mustBe OK
      val _ = run(sqlu"""UPDATE validation_task_comment SET label_type = $otherType::label_type
                         WHERE label_id = $labelId AND user_id = ${b.userId}""")
      status(postLabelMapComment(session, labelMapCommentJson(label, "About this type."))) mustBe OK
      commentTypesOn(labelId, b.userId) mustBe Seq(
        ("About the old type.", otherType),
        ("About this type.", currentType)
      )

      val res = route(app, FakeRequest(GET, s"/label/id/$labelId").withCookies(session*)).get
      status(res) mustBe OK
      val own = (contentAsJson(res) \ "comments").as[Seq[JsObject]].filter(c => (c \ "mine").as[Boolean])
      own.map(c => (c \ "comment").as[String]) mustBe Seq("About this type.")

      // A card showing a type the label no longer has is told so rather than filing a comment nobody would see.
      val stale = labelMapCommentJson(label, "Written on a stale card.") ++ Json.obj("label_type" -> otherType)
      status(postLabelMapComment(session, stale)) mustBe CONFLICT

      // Delete takes the type the card showed, leaving the other type's comment for an undone type change.
      status(deleteLabelMapComment(session, labelId)) mustBe OK
      commentsOn(labelId, b.userId) mustBe Seq("About the old type.")
    }

    "take the new type's vote and comment with it when an admin's type change is redone (#5510)" in {
      val session = freshAnonSession()
      val b       = fetchValidateBootstrap(session)
      grantAdmin(b.userId)
      val label    = b.labels.head
      val labelId  = (label \ "label_id").as[Int]
      val origType = (label \ "label_type").as[String]
      val newType  = if (origType == "Obstacle") "SurfaceProblem" else "Obstacle"
      backupLabel(labelId)
      labelTypeBackup += (labelId -> origType)

      val changed =
        validationJson(label, b.missionId, "Agree", comment = Some("It is really this."), newLabelType = Some(newType))
      status(postValidationTask(session, taskSubmission(b, Seq(changed), Some(missionProgressJson(b, 1))))) mustBe OK
      currentLabelType(labelId) mustBe newType
      commentTypesOn(labelId, b.userId) mustBe Seq(("It is really this.", newType))

      // The redo is filed on the type the validator saw, so it has to find the vote on the new type to replace it.
      val redo = validationJson(label, b.missionId, "Disagree", redone = true)
      status(postValidationTask(session, taskSubmission(b, Seq(redo), Some(missionProgressJson(b, 1))))) mustBe OK
      currentLabelType(labelId) mustBe origType
      run(sql"""SELECT label_type::text, validation_result::text FROM label_validation
                WHERE label_id = $labelId AND user_id = ${b.userId}""".as[(String, String)]) mustBe
        Seq((origType, "Disagree"))
      commentsOn(labelId, b.userId) mustBe empty
      commentVersionsOn(labelId, b.userId) mustBe Seq(("It is really this.", "validation_change"))
    }

    "keep the user's vote on a label's old type when they vote again after its type changes (#5853)" in {
      val session = freshAnonSession()
      val b       = fetchValidateBootstrap(session)
      grantAdmin(b.userId)
      val label    = b.labels.head
      val labelId  = (label \ "label_id").as[Int]
      val origType = (label \ "label_type").as[String]
      val newType  = if (origType == "Obstacle") "SurfaceProblem" else "Obstacle"
      backupLabel(labelId)
      labelTypeBackup += (labelId -> origType)
      def retype(from: String, to: String) = {
        val edit = Json.obj(
          "label_id"       -> labelId,
          "label_type"     -> from,
          "new_label_type" -> to,
          "severity"       -> (label \ "severity").asOpt[Int],
          "tags"           -> Json.arr(),
          "source"         -> "LabelMap"
        )
        status(
          route(app, FakeRequest(POST, "/label/edit").withCookies(session*).withJsonBody(edit).withCSRFToken).get
        ) mustBe OK
      }
      def votes = run(
        sql"""SELECT label_type::text, validation_result::text FROM label_validation
              WHERE label_id = $labelId AND user_id = ${b.userId} ORDER BY label_type::text""".as[(String, String)]
      )

      // The card flags a first vote as a redo, so the server tidies a comment that outlived its old vote.
      status(postLabelMapValidation(session, labelMapValidationJson(label, "Disagree", redone = true))) mustBe OK
      retype(origType, newType)
      val retyped = label ++ Json.obj("label_type" -> newType)
      status(postLabelMapValidation(session, labelMapValidationJson(retyped, "Agree", redone = true))) mustBe OK
      votes mustBe Seq((origType, "Disagree"), (newType, "Agree")).sortBy(_._1)

      retype(newType, origType)
      votes mustBe Seq((origType, "Disagree"), (newType, "Agree")).sortBy(_._1)
    }

    "keep a merged tag that a tab loaded before the merge sends under an old name, filing no edit (#4082)" in {
      val session = freshAnonSession()
      val b       = fetchValidateBootstrap(session)
      grantAdmin(b.userId)
      val label   = asCrosswalk(b.labels.head, Seq(MergedSurfaceTag))
      val labelId = (label \ "label_id").as[Int]

      val stale  = label ++ Json.obj("tags" -> Json.arr("uneven surface"))
      val posted =
        postValidationTask(session, taskSubmission(b, Seq(validationJson(stale, b.missionId, "Agree")), None))
      status(posted) mustBe OK
      labelState(labelId).tags mustBe List(MergedSurfaceTag)
      editForValidation(labelId, b.userId) mustBe None
    }

    "give back a merged tag when undoing a vote whose edit recorded the tag's old names (#4082)" in {
      val session = freshAnonSession()
      val b       = fetchValidateBootstrap(session)
      grantAdmin(b.userId)
      val label   = asCrosswalk(b.labels.head, Seq(MergedSurfaceTag))
      val labelId = (label \ "label_id").as[Int]

      val removing = label ++ Json.obj("tags" -> Json.arr())
      status(
        postValidationTask(session, taskSubmission(b, Seq(validationJson(removing, b.missionId, "Agree")), None))
      ) mustBe OK
      labelState(labelId).tags mustBe empty

      // What an edit filed before the merge holds: the names the label carried then.
      val _ = run(
        sqlu"""UPDATE label_edit SET old_tags = ARRAY['broken surface', 'bumpy']
               WHERE label_validation_id IN (SELECT label_validation_id FROM label_validation
                                             WHERE label_id = $labelId AND user_id = ${b.userId})"""
      )
      val undo = validationJson(removing, b.missionId, "Agree", undone = true)
      status(postValidationTask(session, taskSubmission(b, Seq(undo), None))) mustBe OK
      validationRow(labelId, b.userId) mustBe None
      labelState(labelId).tags mustBe List(MergedSurfaceTag)
    }

    "drop a later pre-merge edit that undoing the vote turns into a no-op, read in current names (#4082)" in {
      // The vote removed the tag and a later edit put it back, both filed before the merge. Undoing the vote leaves
      // the later edit changing nothing, as it would have before the merge.
      val chain = voteRemovingThenLaterEdit("broken surface", MergedSurfaceTag)
      undoVote(chain)
      validationRow(chain.labelId, chain.bootstrap.userId) mustBe None
      editTags(chain.laterEditId) mustBe None
      labelState(chain.labelId).tags mustBe List(MergedSurfaceTag)
    }

    "rebase a later edit onto the merged tag when undoing a vote whose edit recorded an old name (#4082)" in {
      val chain = voteRemovingThenLaterEdit("paint fading", "paint fading")
      undoVote(chain)
      validationRow(chain.labelId, chain.bootstrap.userId) mustBe None
      editTags(chain.laterEditId) mustBe Some((List(MergedSurfaceTag), List("paint fading")))
    }
  }

  /** A vote whose edit removed the merged tag, followed by a later standalone edit on the same label. */
  private case class EditChain(
      session: Seq[Cookie],
      bootstrap: ValidateBootstrap,
      removing: JsObject,
      labelId: Int,
      laterEditId: Int
  )

  /**
   * An admin's vote that removed the merged tag from a Crosswalk label, its edit rewritten to the name it would have
   * recorded before the merge (`broken surface`), then a later standalone edit from no tags to `laterTag`.
   *
   * @param laterTag   The later edit's new tag, spelled as it was filed.
   * @param labelAfter The tag the label carries after the later edit, in current names.
   */
  private def voteRemovingThenLaterEdit(laterTag: String, labelAfter: String): EditChain = {
    val session = freshAnonSession()
    val b       = fetchValidateBootstrap(session)
    grantAdmin(b.userId)
    val label    = asCrosswalk(b.labels.head, Seq(MergedSurfaceTag))
    val labelId  = (label \ "label_id").as[Int]
    val removing = label ++ Json.obj("tags" -> Json.arr())
    status(
      postValidationTask(session, taskSubmission(b, Seq(validationJson(removing, b.missionId, "Agree")), None))
    ) mustBe OK
    val laterEditId = run(for {
      _ <- sqlu"""UPDATE label_edit SET old_tags = ARRAY['broken surface']
                  WHERE label_validation_id IN (SELECT label_validation_id FROM label_validation
                                                WHERE label_id = $labelId AND user_id = ${b.userId})"""
      laterEditId <- sql"""INSERT INTO label_edit (label_id, user_id, old_severity, new_severity, old_tags, new_tags,
                                                   source, edit_time, old_label_type, new_label_type)
                           SELECT label_id, ${b.userId}, severity, severity, '{}', ARRAY[$laterTag], 'LabelMap',
                                  now() + interval '1 second', label_type, label_type
                           FROM label WHERE label_id = $labelId
                           RETURNING label_edit_id""".as[Int].head
      _ <- sqlu"UPDATE label SET tags = ARRAY[$labelAfter] WHERE label_id = $labelId"
    } yield laterEditId)
    EditChain(session, b, removing, labelId, laterEditId)
  }

  /** Takes back the chain's vote, which unwinds its edit. */
  private def undoVote(chain: EditChain): Unit = {
    val undo = validationJson(chain.removing, chain.bootstrap.missionId, "Agree", undone = true)
    status(postValidationTask(chain.session, taskSubmission(chain.bootstrap, Seq(undo), None))) mustBe OK
  }

  /** An edit's old and new tags, or None once it's gone. */
  private def editTags(labelEditId: Int): Option[(List[String], List[String])] =
    run(
      sql"""SELECT array_to_string(old_tags, '|'), array_to_string(new_tags, '|') FROM label_edit
            WHERE label_edit_id = $labelEditId""".as[(String, String)]
    ).headOption.map((o, n) => (o.split('|').filter(_.nonEmpty).toList, n.split('|').filter(_.nonEmpty).toList))
}
