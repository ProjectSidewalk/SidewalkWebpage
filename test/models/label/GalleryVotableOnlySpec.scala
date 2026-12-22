package models.label

import models.gallery.GalleryOrder
import models.pano.PanoSource
import models.utils.MyPostgresProfile.api.{given, *}
import org.scalatestplus.play.guice.GuiceOneAppPerSuite
import play.api.Application
import play.api.inject.guice.GuiceApplicationBuilder
import util.{RolledBackDb, SidewalkSpec}

/**
 * Pins the `votableOnly` narrowing of Gallery's card query (#6242): with it, a viewer gets neither the labels they have
 * voted on nor their own; without it, both come back as before.
 *
 * The vote is inserted inside a rolled-back transaction, so the spec needs no particular votes in the database.
 */
class GalleryVotableOnlySpec extends SidewalkSpec with GuiceOneAppPerSuite with RolledBackDb {

  override def fakeApplication(): Application =
    GuiceApplicationBuilder().disable[modules.ActorModule].build()

  private lazy val labelTable = app.injector.instanceOf[LabelTable]

  /**
   * A label Gallery can show, and someone other than its labeler who has never voted on it.
   *
   * @return The label's id, type and pano source, the labeler's id, and the other user's id.
   */
  private def pickLabel(): (Int, String, String, String, String) =
    run(
      sql"""SELECT label.label_id, label.label_type::text, pano_data.source::text, label.user_id, voter.user_id
            FROM label
            INNER JOIN audit_task ON label.audit_task_id = audit_task.audit_task_id
            INNER JOIN user_stat ON label.user_id = user_stat.user_id
            INNER JOIN sidewalk_login.user_role ON label.user_id = user_role.user_id
            INNER JOIN label_point ON label.label_id = label_point.label_id
            INNER JOIN pano_data ON label.pano_id = pano_data.pano_id
            INNER JOIN street_edge_region ON label.street_edge_id = street_edge_region.street_edge_id
            INNER JOIN user_stat AS voter ON voter.user_id <> label.user_id
            WHERE NOT label.deleted AND NOT label.tutorial AND NOT user_stat.excluded
              AND label.street_edge_id <> (SELECT tutorial_street_edge_id FROM config)
              AND audit_task.street_edge_id <> (SELECT tutorial_street_edge_id FROM config)
              AND label_point.lat IS NOT NULL AND label_point.lng IS NOT NULL
              AND label.disagree_count < 3
              AND label.label_type IN ('CurbRamp', 'NoCurbRamp', 'Obstacle', 'SurfaceProblem')
              AND NOT EXISTS (
                SELECT 1 FROM label_validation
                WHERE label_validation.label_id = label.label_id AND label_validation.user_id = voter.user_id
              )
            ORDER BY label.label_id
            LIMIT 1""".as[(Int, String, String, String, String)].headOption
    ).getOrElse(cancel("no label in this database fits"))

  /** Casts an Agree on the label's current type, borrowing an existing vote's mission and viewing angles. */
  private def vote(labelId: Int, userId: String): DBIO[Int] =
    sqlu"""INSERT INTO label_validation (label_id, label_type, validation_result, user_id, mission_id, heading, pitch,
                                         zoom, canvas_height, canvas_width, start_timestamp, end_timestamp, source,
                                         viewer_type)
           SELECT label.label_id, label.label_type, 'Agree', $userId, template.mission_id, template.heading,
                  template.pitch, template.zoom, template.canvas_height, template.canvas_width,
                  template.start_timestamp, template.end_timestamp, template.source, template.viewer_type
           FROM label, (SELECT * FROM label_validation ORDER BY label_validation_id LIMIT 1) AS template
           WHERE label.label_id = $labelId"""

  "Gallery's card query with votableOnly" should {
    "leave out labels the viewer has voted on, and their own, only when asked" in {
      val (labelId, typeName, source, labelerId, voterId) = pickLabel()

      /** @return Whether the query returns the label to this viewer. */
      def served(viewerId: String, votableOnly: Boolean, order: GalleryOrder = GalleryOrder.Random): DBIO[Boolean] =
        labelTable
          .getGalleryLabelsQuery(
            PanoSource.withName(source),
            Set(LabelType.withName(typeName)),
            Set.empty,
            Set("correct", "incorrect", "unsure", "unvalidated"),
            Set.empty,
            Set.empty,
            Map.empty,
            Set.empty,
            viewerId,
            order,
            includeLowQuality = true,
            votableOnly = votableOnly
          )
          .filter(_.labelId === labelId)
          .result
          .map(_.nonEmpty)

      val (inserted, before, after, afterOff, own, ownOff) = runRolledBack(for {
        before <- served(voterId, votableOnly = true)
        added  <- vote(labelId, voterId)
        after  <- served(voterId, votableOnly = true)
        off    <- served(voterId, votableOnly = false)
        own    <- served(labelerId, votableOnly = true)
        ownOff <- served(labelerId, votableOnly = false)
      } yield (added, before, after, off, own, ownOff))

      if (inserted == 0) cancel("no vote in this database to copy")
      before mustBe true
      after mustBe false
      afterOff mustBe true
      own mustBe false
      ownOff mustBe true
    }
  }
}
