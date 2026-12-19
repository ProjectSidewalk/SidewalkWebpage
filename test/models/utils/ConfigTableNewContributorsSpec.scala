package models.utils

import models.utils.MyPostgresProfile.api.given
import org.scalatestplus.play.guice.GuiceOneAppPerSuite
import play.api.Application
import play.api.inject.guice.GuiceApplicationBuilder
import service.{NewContributorCityRow, PriorWork}
import slick.dbio.DBIO
import util.{RolledBackDb, SidewalkSpec}

import java.time.OffsetDateTime
import java.time.temporal.ChronoUnit

/**
 * DB-backed tests for the two per-city queries behind the "New contributors" tables (#6194):
 * `getCityNewContributorWindowBySchema` (who has counted work in the window) and `getPriorWorkBySchema` (who did any
 * work before it).
 *
 * Every case seeds its own users with their own timestamps and reads back only those users, so whatever the dev DB
 * already holds can't move an assertion; the rolled-back transaction leaves that DB as found.
 */
class ConfigTableNewContributorsSpec extends SidewalkSpec with GuiceOneAppPerSuite with RolledBackDb {

  override def fakeApplication(): Application =
    GuiceApplicationBuilder().disable[modules.ActorModule].build()

  private val configTable = app.injector.instanceOf[ConfigTable]

  /** What a seeded user owns, so labels and votes can be hung off it. */
  private case class Seeded(userId: String, auditTaskId: Int, missionId: Int, streetEdgeId: Int)

  /**
   * Seeds a user with a street, an audit task, and a mission of their own. Ids are explicit MAX+1 because seeded dev
   * dumps don't advance the sequences; only safe inside a rolled-back transaction.
   *
   * @param role     Their `user_role` row, or None for a user with no role row at all.
   * @param excluded Whether their `user_stat` row marks them excluded in this city.
   */
  private def seedUser(role: Option[String] = None, excluded: Boolean = false): DBIO[Seeded] = {
    val userId   = java.util.UUID.randomUUID().toString
    val username = "ci-new-" + userId.take(8)
    for {
      _ <- sqlu"""INSERT INTO sidewalk_login.sidewalk_user (user_id, username, email)
                  VALUES ($userId, $username, ${username + "@test.invalid"})"""
      _ <- role.fold(DBIO.successful(0): DBIO[Int]) { r =>
        sqlu"""INSERT INTO sidewalk_login.user_role (user_id, role)
               VALUES ($userId, CAST($r AS sidewalk_login.role))"""
      }
      _ <- sqlu"""INSERT INTO user_stat (user_stat_id, user_id, excluded)
                  VALUES ((SELECT COALESCE(MAX(user_stat_id), 0) + 1 FROM user_stat), $userId, $excluded)"""
      streetEdgeId <-
        sql"""INSERT INTO street_edge (street_edge_id, geom, x1, y1, x2, y2, way_type, status)
              VALUES ((SELECT COALESCE(MAX(street_edge_id), 0) + 1 FROM street_edge),
                      ST_SetSRID(ST_MakeLine(ST_MakePoint(0, 0), ST_MakePoint(0.0001, 0)), 4326),
                      0, 0, 0.0001, 0, 'residential', 'open')
              RETURNING street_edge_id""".as[Int].head
      auditTaskId <-
        sql"""INSERT INTO audit_task (audit_task_id, user_id, street_edge_id, completed, current_lat, current_lng)
              VALUES ((SELECT COALESCE(MAX(audit_task_id), 0) + 1 FROM audit_task),
                      $userId, $streetEdgeId, FALSE, 0, 0)
              RETURNING audit_task_id""".as[Int].head
      missionId <-
        sql"""INSERT INTO mission (mission_id, mission_type, user_id, completed, paid, skipped)
              VALUES ((SELECT COALESCE(MAX(mission_id), 0) + 1 FROM mission), 'audit', $userId, FALSE, FALSE, FALSE)
              RETURNING mission_id""".as[Int].head
    } yield Seeded(userId, auditTaskId, missionId, streetEdgeId)
  }

  /** Seeds one label by `u`, `daysAgo` days old; `onTutorialStreet` puts it on the city's tutorial street. */
  private def seedLabel(
      u: Seeded,
      daysAgo: Int,
      tutorial: Boolean = false,
      deleted: Boolean = false,
      onTutorialStreet: Boolean = false
  ): DBIO[Int] = {
    val panoId = "ci-new-pano-" + java.util.UUID.randomUUID().toString.take(12)
    for {
      _       <- sqlu"""INSERT INTO pano_data (pano_id, capture_date, source) VALUES ($panoId, '2020-01', 'gsv')"""
      labelId <-
        sql"""INSERT INTO label (label_id, audit_task_id, pano_id, label_type, temporary_label_id, mission_id,
                                 street_edge_id, user_id, time_created, tutorial, deleted, deleted_by, deleted_at,
                                 deleted_source)
              VALUES ((SELECT COALESCE(MAX(label_id), 0) + 1 FROM label),
                      ${u.auditTaskId}, $panoId, 'CurbRamp', 1, ${u.missionId},
                      CASE WHEN $onTutorialStreet THEN (SELECT tutorial_street_edge_id FROM config)
                           ELSE ${u.streetEdgeId} END,
                      ${u.userId},
                      now() - ($daysAgo * INTERVAL '1 day'), $tutorial, $deleted,
                      CASE WHEN $deleted THEN CAST(${u.userId} AS text) END, CASE WHEN $deleted THEN now() END,
                      CASE WHEN $deleted THEN CAST('Explore' AS ui_source) END)
              RETURNING label_id""".as[Int].head
    } yield labelId
  }

  /** Seeds one vote by `u` on `labelId`, `daysAgo` days old. */
  private def seedVote(u: Seeded, labelId: Int, daysAgo: Int): DBIO[Int] =
    sqlu"""INSERT INTO label_validation (label_validation_id, label_id, validation_result, user_id, mission_id,
                                         heading, pitch, zoom, canvas_height, canvas_width, start_timestamp,
                                         end_timestamp, source, viewer_type, label_type)
           VALUES ((SELECT COALESCE(MAX(label_validation_id), 0) + 1 FROM label_validation), $labelId, 'Agree',
                   ${u.userId}, ${u.missionId}, 0, 0, 1, 0, 0, now() - ($daysAgo * INTERVAL '1 day'),
                   now() - ($daysAgo * INTERVAL '1 day'), 'Validate', 'Default', 'CurbRamp')"""

  /** Seeds one vote by `u` on `labelId` that the #4842 repair voided, `daysAgo` days old. */
  private def seedVoidedVote(u: Seeded, labelId: Int, daysAgo: Int): DBIO[Int] =
    sqlu"""INSERT INTO voided_label_validation (label_validation_id, label_id, validation_result, user_id,
                                                 mission_id, heading, pitch, zoom, canvas_height, canvas_width,
                                                 start_timestamp, end_timestamp, source, old_tags, new_tags,
                                                 viewer_type, old_render_error_px)
           VALUES ((SELECT COALESCE(MAX(label_validation_id), 0) + 1 FROM voided_label_validation),
                   $labelId, 'Agree', ${u.userId}, ${u.missionId}, 0, 0, 1, 480, 720,
                   now() - ($daysAgo * INTERVAL '1 day'), now() - ($daysAgo * INTERVAL '1 day'), 'Validate',
                   '{}', '{}', 'Default', 42)"""

  private def cutoffs: (OffsetDateTime, OffsetDateTime) = {
    val now = OffsetDateTime.now()
    (now.minusDays(30), now.minusDays(7))
  }

  /** Runs both queries for the seeded users, returning their window rows and prior-work rows by user id. */
  private def readBack(users: Seq[Seeded]): DBIO[(Map[String, NewContributorCityRow], Map[String, PriorWork])] = {
    val (cutoff30, cutoff7) = cutoffs
    val ids                 = users.map(_.userId).toSet
    for {
      schema <- currentSchema
      window <- configTable.getCityNewContributorWindowBySchema(schema, cutoff30)
      prior  <- configTable.getPriorWorkBySchema(schema, users.map(_.userId), cutoff30, cutoff7)
    } yield (
      window.filter(r => ids.contains(r.userId)).map(r => r.userId -> r).toMap,
      prior.map(p => p.userId -> p).toMap
    )
  }

  "getCityNewContributorWindowBySchema and getPriorWorkBySchema" should {
    "list a newcomer with their counts and first contribution, as Registered when they have no role row" in {
      val (u, window, prior) = runRolledBack(for {
        host      <- seedUser()
        hostLabel <- seedLabel(host, daysAgo = 100)
        u         <- seedUser()
        _         <- seedLabel(u, daysAgo = 2)
        _         <- seedLabel(u, daysAgo = 5)
        _         <- seedVote(u, hostLabel, daysAgo = 1)
        read      <- readBack(Seq(u))
      } yield (u, read._1, read._2))

      val row = window(u.userId)
      row.role mustBe "Registered"
      row.labels mustBe 2
      row.validations mustBe 1
      row.signedUpAt mustBe None
      row.firstAt.isBefore(OffsetDateTime.now().minusDays(4)) mustBe true
      row.firstAt.isAfter(OffsetDateTime.now().minusDays(6)) mustBe true
      prior(u.userId) mustBe PriorWork(u.userId, before30d = false, before7d = false)
    }

    "read a person's sign-up time from registered_at" in {
      // Postgres keeps microseconds, so a finer value would not read back equal.
      val signedUp    = OffsetDateTime.now().minusDays(3).truncatedTo(ChronoUnit.MICROS)
      val (u, window) = runRolledBack(for {
        u    <- seedUser()
        _    <- sqlu"UPDATE sidewalk_login.sidewalk_user SET registered_at = $signedUp WHERE user_id = ${u.userId}"
        _    <- seedLabel(u, daysAgo = 2)
        read <- readBack(Seq(u))
      } yield (u, read._1))

      window(u.userId).signedUpAt.map(_.toInstant) mustBe Some(signedUp.toInstant)
    }

    "find older work when a veteran's only earlier work is a vote, a voided vote, or a deleted label" in {
      val (voter, voided, voidedRecent, deleter, window, prior) = runRolledBack(for {
        host         <- seedUser()
        hostLabel    <- seedLabel(host, daysAgo = 100)
        voter        <- seedUser()
        _            <- seedVote(voter, hostLabel, daysAgo = 40)
        _            <- seedLabel(voter, daysAgo = 2)
        voided       <- seedUser()
        _            <- seedVoidedVote(voided, hostLabel, daysAgo = 40)
        _            <- seedLabel(voided, daysAgo = 1)
        voidedRecent <- seedUser()
        _            <- seedVoidedVote(voidedRecent, hostLabel, daysAgo = 10)
        _            <- seedLabel(voidedRecent, daysAgo = 1)
        deleter      <- seedUser()
        _            <- seedLabel(deleter, daysAgo = 40, deleted = true)
        _            <- seedLabel(deleter, daysAgo = 1)
        read         <- readBack(Seq(voter, voided, voidedRecent, deleter))
      } yield (voter, voided, voidedRecent, deleter, read._1, read._2))

      // All four have counted work in the window; only the prior-work probe can tell them apart from newcomers.
      window.keySet mustBe Set(voter.userId, voided.userId, voidedRecent.userId, deleter.userId)
      prior(voter.userId) mustBe PriorWork(voter.userId, before30d = true, before7d = true)
      prior(voided.userId) mustBe PriorWork(voided.userId, before30d = true, before7d = true)
      prior(voidedRecent.userId) mustBe PriorWork(voidedRecent.userId, before30d = false, before7d = true)
      prior(deleter.userId) mustBe PriorWork(deleter.userId, before30d = true, before7d = true)
    }

    "leave out a user with tutorial labels only, and not count old tutorial labels as prior work" in {
      val (tutorialOnly, laterReal, window, prior) = runRolledBack(for {
        tutorialOnly <- seedUser()
        _            <- seedLabel(tutorialOnly, daysAgo = 2, tutorial = true)
        laterReal    <- seedUser()
        _            <- seedLabel(laterReal, daysAgo = 40, tutorial = true)
        _            <- seedLabel(laterReal, daysAgo = 1)
        read         <- readBack(Seq(tutorialOnly, laterReal))
      } yield (tutorialOnly, laterReal, read._1, read._2))

      window.keySet mustBe Set(laterReal.userId)
      prior(laterReal.userId) mustBe PriorWork(laterReal.userId, before30d = false, before7d = false)
      prior(tutorialOnly.userId) mustBe PriorWork(tutorialOnly.userId, before30d = false, before7d = false)
    }

    "leave out a user excluded in the city, and anonymous and AI accounts, but list an Owner with their role" in {
      val (owner, window) = runRolledBack(for {
        excluded <- seedUser(excluded = true)
        _        <- seedLabel(excluded, daysAgo = 2)
        anon     <- seedUser(role = Some("Anonymous"))
        _        <- seedLabel(anon, daysAgo = 2)
        ai       <- seedUser(role = Some("AI"))
        _        <- seedLabel(ai, daysAgo = 2)
        owner    <- seedUser(role = Some("Owner"))
        _        <- seedLabel(owner, daysAgo = 2)
        read     <- readBack(Seq(excluded, anon, ai, owner))
      } yield (owner, read._1))

      window.keySet mustBe Set(owner.userId)
      window(owner.userId).role mustBe "Owner"
    }

    "count only votes inside the window, and leave out a voter whose only vote is older" in {
      val (oldOnly, mixed, window) = runRolledBack(for {
        host       <- seedUser()
        hostLabelA <- seedLabel(host, daysAgo = 100)
        hostLabelB <- seedLabel(host, daysAgo = 100)
        oldOnly    <- seedUser()
        _          <- seedVote(oldOnly, hostLabelA, daysAgo = 40)
        mixed      <- seedUser()
        _          <- seedVote(mixed, hostLabelA, daysAgo = 40)
        _          <- seedVote(mixed, hostLabelB, daysAgo = 1)
        read       <- readBack(Seq(oldOnly, mixed))
      } yield (oldOnly, mixed, read._1))

      window must not contain key(oldOnly.userId)
      window(mixed.userId).validations mustBe 1
      window(mixed.userId).firstAt.isAfter(OffsetDateTime.now().minusDays(2)) mustBe true
    }

    "not count a non-tutorial label on the tutorial street as prior work" in {
      val (u, prior) = runRolledBack(for {
        u    <- seedUser()
        _    <- seedLabel(u, daysAgo = 40, onTutorialStreet = true)
        _    <- seedLabel(u, daysAgo = 1)
        read <- readBack(Seq(u))
      } yield (u, read._2))

      prior(u.userId) mustBe PriorWork(u.userId, before30d = false, before7d = false)
    }

    "leave out work from before the window" in {
      val (u, window) = runRolledBack(for {
        u    <- seedUser()
        _    <- seedLabel(u, daysAgo = 31)
        read <- readBack(Seq(u))
      } yield (u, read._1))

      window must not contain key(u.userId)
    }

    "return nothing for an empty candidate list" in {
      val (cutoff30, cutoff7) = cutoffs
      val rows                = runRolledBack(for {
        schema <- currentSchema
        rows   <- configTable.getPriorWorkBySchema(schema, Seq.empty, cutoff30, cutoff7)
      } yield rows)
      rows mustBe empty
    }
  }
}
