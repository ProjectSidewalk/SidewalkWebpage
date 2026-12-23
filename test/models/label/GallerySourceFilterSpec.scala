package models.label

import models.gallery.GalleryOrder
import models.pano.PanoSource
import models.utils.CommonUtils.UiSource
import models.utils.MyPostgresProfile.api.{given, *}
import org.scalatestplus.play.guice.GuiceOneAppPerSuite
import play.api.Application
import play.api.inject.guice.GuiceApplicationBuilder
import service.LabelEditService
import util.{RolledBackDb, SidewalkSpec}

/**
 * Pins Gallery's card query against the label source and the low-quality override (#6105): `source` keeps labels by
 * who placed them, and `includeLowQuality` drops the contributor-quality gate and nothing else.
 *
 * The dev and CI databases have no AI-placed labels, so, as in [[AiBadgeSpec]], the spec gives a human's label to the
 * AI account inside a rolled-back transaction. This is the spec that proves AI-placed labels come back under
 * [[LabelSource.Ai]]; GalleryPageSpec can only prove that human ones are kept out.
 */
class GallerySourceFilterSpec extends SidewalkSpec with GuiceOneAppPerSuite with RolledBackDb {

  override def fakeApplication(): Application =
    GuiceApplicationBuilder().disable[modules.ActorModule].build()

  private lazy val labelTable       = app.injector.instanceOf[LabelTable]
  private lazy val labelEditService = app.injector.instanceOf[LabelEditService]

  /** Every validation status, so the correctness filter keeps the label whatever its votes. */
  private val AllValOptions: Set[String] = Set("correct", "incorrect", "unsure", "unvalidated")

  /**
   * A never-edited human label Gallery can show: located, on a pano, past the disagree-ratio gate, with no crop.
   *
   * @return The label's id, type and pano source, and the labeler's id.
   */
  private def pickLabel(): (Int, String, String, String) =
    run(
      sql"""SELECT label.label_id, label.label_type::text, pano_data.source::text, label.user_id
            FROM label
            INNER JOIN audit_task ON label.audit_task_id = audit_task.audit_task_id
            INNER JOIN user_stat ON label.user_id = user_stat.user_id
            INNER JOIN sidewalk_login.user_role ON label.user_id = user_role.user_id
            INNER JOIN label_point ON label.label_id = label_point.label_id
            INNER JOIN pano_data ON label.pano_id = pano_data.pano_id
            INNER JOIN street_edge_region ON label.street_edge_id = street_edge_region.street_edge_id
            WHERE NOT label.deleted AND NOT label.tutorial AND NOT user_stat.excluded AND user_role.role <> 'AI'
              AND label.street_edge_id <> (SELECT tutorial_street_edge_id FROM config)
              AND audit_task.street_edge_id <> (SELECT tutorial_street_edge_id FROM config)
              AND label_point.lat IS NOT NULL AND label_point.lng IS NOT NULL
              AND label.disagree_count < 3
              AND label.label_type IN ('CurbRamp', 'NoCurbRamp', 'Obstacle', 'SurfaceProblem')
              AND NOT EXISTS (SELECT 1 FROM label_edit WHERE label_edit.label_id = label.label_id)
              AND NOT EXISTS (SELECT 1 FROM label_crop WHERE label_crop.label_id = label.label_id)
            ORDER BY label.label_id
            LIMIT 1""".as[(Int, String, String, String)].headOption
    ).getOrElse(cancel("no label in this database fits"))

  /** @return The AI account, if it has the unexcluded user_stat row Gallery needs. */
  private def aiUserId(): String =
    run(
      sql"""SELECT user_role.user_id
            FROM sidewalk_login.user_role
            INNER JOIN user_stat ON user_role.user_id = user_stat.user_id
            WHERE user_role.role = 'AI' AND NOT user_stat.excluded
            LIMIT 1""".as[String].headOption
    ).getOrElse(cancel("this database has no AI account Gallery can show labels from"))

  "LabelSource.fromParam" should {
    "read a name in any case and with surrounding space" in {
      LabelSource.fromParam(" AI ") mustBe LabelSource.Ai
      LabelSource.fromParam("human") mustBe LabelSource.Human
    }

    // Under a Turkish default locale, "AI".toLowerCase is "aı" (dotless i), which no source is named.
    "read an upper-case name whatever the JVM's default locale" in {
      val saved = java.util.Locale.getDefault
      try {
        java.util.Locale.setDefault(java.util.Locale.forLanguageTag("tr-TR"))
        LabelSource.fromParam("AI") mustBe LabelSource.Ai
      } finally java.util.Locale.setDefault(saved)
    }

    "fall back to all for an unknown or empty value, never failing" in {
      LabelSource.fromParam("garbage") mustBe LabelSource.All
      LabelSource.fromParam("") mustBe LabelSource.All
      LabelSource.fromParam(None) mustBe LabelSource.All
    }
  }

  "Gallery's card query" should {
    "keep labels by who placed them, and include low-quality authors only when asked" in {
      val (labelId, placedName, source, labelerId) = pickLabel()
      val aiId                                     = aiUserId()
      val placed                                   = LabelType.withName(placedName)
      val other  = if (placed == LabelType.Obstacle) LabelType.SurfaceProblem else LabelType.Obstacle
      val viewer = PanoSource.withName(source)

      /** @return The label's AI badge if the query returns it, None if it filters it out. */
      def found(src: LabelSource, includeLowQuality: Boolean = false): DBIO[Option[Boolean]] =
        labelTable
          .getGalleryLabelsQuery(
            viewer,
            Set(placed, other),
            Set.empty,
            AllValOptions,
            Set.empty,
            Set.empty,
            Map.empty,
            Set.empty,
            labelerId,
            GalleryOrder.Random,
            src,
            includeLowQuality
          )
          .filter(_.labelId === labelId)
          .result
          .map(_.headOption.map(_.aiGenerated))

      def allThree: DBIO[Seq[Option[Boolean]]] =
        DBIO.sequence(Seq(found(LabelSource.All), found(LabelSource.Ai), found(LabelSource.Human)))

      val steps = runRolledBack(for {
        // Both authors high quality to start, so only the source decides; the last steps take that away.
        _       <- sqlu"UPDATE user_stat SET high_quality = TRUE WHERE user_id IN ($labelerId, $aiId)"
        human   <- allThree
        _       <- sqlu"UPDATE label SET user_id = $aiId WHERE label_id = $labelId"
        ai      <- allThree
        _       <- labelEditService.applyEdit(labelId, aiId, Some(other), None, Seq.empty, UiSource.Validate, None)
        retyped <- found(LabelSource.Ai)
        _       <- sqlu"UPDATE user_stat SET high_quality = FALSE WHERE user_id = $aiId"
        _       <- sqlu"UPDATE label SET correct = NULL WHERE label_id = $labelId"
        gated   <- found(LabelSource.Ai)
        waived  <- found(LabelSource.Ai, includeLowQuality = true)
      } yield (human, ai, retyped, gated, waived))

      val (human, ai, retyped, gated, waived) = steps
      human mustBe Seq(Some(false), None, Some(false)) // All, Ai, Human: a person's label.
      ai mustBe Seq(Some(true), Some(true), None)      // The AI's, with its badge.
      retyped mustBe Some(false)                       // Re-typed: still the AI's, but no badge.
      gated mustBe None                                // A low-quality author, unvalidated: gated out.
      waived mustBe Some(false)                        // Unless an admin asked for low-quality authors.
    }
  }
}
