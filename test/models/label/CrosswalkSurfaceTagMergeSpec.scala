package models.label

import models.utils.MyPostgresProfile.api.*
import org.scalatestplus.play.guice.GuiceOneAppPerSuite
import play.api.Application
import play.api.inject.guice.GuiceApplicationBuilder
import util.{RolledBackDb, SidewalkSpec}

import scala.io.Source

/**
 * Evolution 437 (#4082), which merges Crosswalk's `broken surface`, `uneven surface` and `bumpy` tags into
 * `bumpy/cracked surface`. Tags are stored on each label by name, so the evolution rewrites every Crosswalk label's
 * array, and a mistake there would silently relabel data in every city.
 *
 * The app boots with 437 applied, so each case runs 437's Downs to get back the three old tags, seeds labels, runs
 * the Ups, and checks what they did, all inside one rolled-back transaction. The seeded labels borrow an existing
 * label's task, mission, pano and street for their foreign keys, so a schema without any label cancels the case.
 */
class CrosswalkSurfaceTagMergeSpec extends SidewalkSpec with GuiceOneAppPerSuite with RolledBackDb {

  override def fakeApplication(): Application =
    GuiceApplicationBuilder().disable[modules.ActorModule].build()

  private val Merged = "bumpy/cracked surface"

  /**
   * One half of evolution 437, split into statements the way Play splits it, with comment lines dropped.
   *
   * @param half "ups" or "downs".
   * @return     The half's statements, in order.
   */
  private def evolution437(half: String): Seq[String] = {
    val script: String = {
      val source = Source.fromFile("conf/evolutions/default/437.sql", "UTF-8")
      try source.mkString
      finally source.close()
    }
    val halves = script.split("# --- !Downs")
    halves must have size 2
    (if (half == "ups") halves(0).replace("# --- !Ups", "") else halves(1))
      .split("(?<!;);(?!;)")
      .map(_.linesIterator.filterNot(_.trim.startsWith("--")).mkString("\n").trim)
      .filter(_.nonEmpty)
      .toSeq
  }

  private def runHalf(half: String): DBIO[Unit] = DBIO.seq(evolution437(half).map(s => sqlu"#$s")*)

  /**
   * Seeds a label of the given type carrying the given tags, in that order.
   *
   * @param deleted Whether the label is soft-deleted, which a restore can undo, so the merge must reach it too.
   * @return        The new label's id.
   */
  private def insertLabel(labelType: String, tags: Seq[String], deleted: Boolean = false): DBIO[Int] = {
    val tagsLiteral = tags.map(t => s"'${t.replace("'", "''")}'").mkString("ARRAY[", ", ", "]::text[]")
    for {
      labelId <- sql"""INSERT INTO label (label_id, audit_task_id, mission_id, user_id, pano_id, label_type, deleted,
                                          temporary_label_id, time_created, tutorial, street_edge_id, tags,
                                          deleted_by, deleted_at, deleted_source)
                       SELECT (SELECT COALESCE(MAX(label_id), 0) + 1 FROM label), audit_task_id, mission_id, user_id,
                              pano_id, CAST($labelType AS label_type), $deleted, 0, now(), FALSE, street_edge_id,
                              #$tagsLiteral, CASE WHEN $deleted THEN user_id END, CASE WHEN $deleted THEN now() END,
                              CASE WHEN $deleted THEN 'Explore'::ui_source END
                       FROM label
                       ORDER BY label_id
                       LIMIT 1
                       RETURNING label_id""".as[Int].headOption
      _ = assume(labelId.isDefined, "no labels in this schema; seeding a label needs a seeded DB")
    } yield labelId.get
  }

  /** A label's tags in array order; tag names never contain a `|`. */
  private def tagsOf(labelId: Int): DBIO[Seq[String]] =
    sql"SELECT array_to_string(tags, '|') FROM label WHERE label_id = $labelId"
      .as[String]
      .head
      .map(joined => if (joined.isEmpty) Seq.empty else joined.split('|').toSeq)

  private def crosswalkSurfaceTagRows: DBIO[Seq[(Int, String)]] =
    sql"""SELECT tag_id, tag FROM tag
          WHERE label_type = 'Crosswalk'
            AND tag IN ('broken surface', 'uneven surface', 'bumpy', 'bumpy/cracked surface')
          ORDER BY tag_id""".as[(Int, String)]

  private def surfaceProblemBumpyId: DBIO[Option[Int]] =
    sql"SELECT tag_id FROM tag WHERE label_type = 'SurfaceProblem' AND tag = 'bumpy'".as[Int].headOption

  "evolution 437" should {
    "merge the three tags on Crosswalk labels only, once per label, where the first of them was" in {
      case class Seeded(
          threeOfMany: Int,
          firstThenLast: Int,
          allThree: Int,
          unevenThenRail: Int,
          empty: Int,
          surfaceProblem: Int,
          obstacle: Int,
          deleted: Int,
          historyLabel: Int
      )

      val (tagRowsBefore, spBumpyBefore, seeded, after, tagRowsAfter, spBumpyAfter, history, downs, tagRowsDown) =
        runRolledBack(
          for {
            _              <- runHalf("downs")
            tagRowsBefore  <- crosswalkSurfaceTagRows
            spBumpyBefore  <- surfaceProblemBumpyId
            threeOfMany    <- insertLabel("Crosswalk", Seq("paint fading", "bumpy", "broken surface"))
            firstThenLast  <- insertLabel("Crosswalk", Seq("bumpy", "paint fading", "broken surface"))
            allThree       <- insertLabel("Crosswalk", Seq("broken surface", "uneven surface", "bumpy"))
            unevenThenRail <- insertLabel("Crosswalk", Seq("uneven surface", "rail/tram track"))
            empty          <- insertLabel("Crosswalk", Seq.empty)
            surfaceProblem <- insertLabel("SurfaceProblem", Seq("bumpy"))
            obstacle       <- insertLabel("Obstacle", Seq("uneven surface"))
            deleted        <- insertLabel("Crosswalk", Seq("bumpy"), deleted = true)
            historyLabel   <- insertLabel("Crosswalk", Seq("broken surface"))
            _              <- sqlu"""INSERT INTO label_history (label_id, label_type, severity, tags, edited_by, source)
                      SELECT label_id, label_type, NULL, ARRAY['broken surface', 'bumpy'], user_id, 'Explore'
                      FROM label WHERE label_id = $historyLabel"""
            s = Seeded(threeOfMany, firstThenLast, allThree, unevenThenRail, empty, surfaceProblem, obstacle, deleted,
              historyLabel)
            _     <- runHalf("ups")
            after <- DBIO.sequence(
              Seq(threeOfMany, firstThenLast, allThree, unevenThenRail, empty, surfaceProblem, obstacle, deleted,
                historyLabel)
                .map(id => tagsOf(id).map(id -> _))
            )
            tagRowsAfter <- crosswalkSurfaceTagRows
            spBumpyAfter <- surfaceProblemBumpyId
            history      <- sql"""SELECT array_to_string(tags, '|') FROM label_history
                                  WHERE label_id = $historyLabel""".as[String]
            _           <- runHalf("downs")
            downs       <- DBIO.sequence(Seq(threeOfMany, allThree, deleted).map(id => tagsOf(id).map(id -> _)))
            tagRowsDown <- crosswalkSurfaceTagRows
          } yield (tagRowsBefore, spBumpyBefore, s, after.toMap, tagRowsAfter, spBumpyAfter, history, downs.toMap,
            tagRowsDown)
        )

      // The Downs gave back the vocabulary the cases are written against, so nothing below passes vacuously.
      tagRowsBefore mustBe Seq((45, "broken surface"), (46, "uneven surface"), (52, "bumpy"))
      spBumpyBefore mustBe defined

      after(seeded.threeOfMany) mustBe Seq("paint fading", Merged)
      after(seeded.firstThenLast) mustBe Seq(Merged, "paint fading")
      after(seeded.allThree) mustBe Seq(Merged)
      after(seeded.unevenThenRail) mustBe Seq(Merged, "rail/tram track")
      after(seeded.empty) mustBe empty
      after(seeded.surfaceProblem) mustBe Seq("bumpy")
      after(seeded.obstacle) mustBe Seq("uneven surface")
      after(seeded.deleted) mustBe Seq(Merged)
      after(seeded.historyLabel) mustBe Seq(Merged)

      // Row 45 keeps its id, so its example image and tag description stay filed under it.
      tagRowsAfter mustBe Seq((45, Merged))
      spBumpyAfter mustBe spBumpyBefore

      // The history tables stay the record of what was applied.
      history mustBe Seq("broken surface|bumpy")

      // The Down can't know which of the three a label carried, so it comes back in the old vocabulary as one tag.
      downs(seeded.threeOfMany) mustBe Seq("paint fading", "broken surface")
      downs(seeded.allThree) mustBe Seq("broken surface")
      downs(seeded.deleted) mustBe Seq("broken surface")
      tagRowsDown mustBe Seq((45, "broken surface"), (46, "uneven surface"), (52, "bumpy"))
    }

    "carry a city's exclusion of broken surface over to the merged tag, and back" in {
      // No city excludes it today, so the case seeds one.
      val excluded               = sql"SELECT excluded_tags::text FROM config".as[String].head
      val (afterUps, afterDowns) = runRolledBack(for {
        _ <- runHalf("downs")
        _ <- sqlu"""UPDATE config SET excluded_tags = COALESCE(excluded_tags, '[]'::jsonb)
                                                    || '[{"tag": "broken surface", "label_type": "Crosswalk"}]'::jsonb"""
        _          <- runHalf("ups")
        afterUps   <- excluded
        _          <- runHalf("downs")
        afterDowns <- excluded
      } yield (afterUps, afterDowns))

      afterUps must include(s""""tag": "$Merged", "label_type": "Crosswalk"""")
      afterUps must not include "broken surface"
      afterDowns must include(""""tag": "broken surface", "label_type": "Crosswalk"""")
    }

    "on the way down, give history written under the merged tag the old name, in every table that keeps it" in {
      // Rows like these exist only after the merge ships, so the seed has none and the round-trip gate can't see them.
      val rewritten = runRolledBack(for {
        labelId <- insertLabel("Crosswalk", Seq(Merged))
        _       <- sqlu"""INSERT INTO label_history (label_id, label_type, severity, tags, edited_by, source)
                          SELECT label_id, label_type, NULL, ARRAY[$Merged, 'paint fading'], user_id, 'Explore'
                          FROM label WHERE label_id = $labelId"""
        // The first edit after the merge that adds the tag has it in new_tags only, so that shape is seeded too.
        _ <- sqlu"""INSERT INTO label_edit (label_id, user_id, old_severity, new_severity, old_tags, new_tags, source,
                                           old_label_type, new_label_type)
                    SELECT label_id, user_id, NULL, NULL, old_tags, new_tags, 'Validate', label_type, label_type
                    FROM label,
                         (VALUES (ARRAY[$Merged], ARRAY[$Merged, 'paint fading']),
                                 (ARRAY['paint fading'], ARRAY['paint fading', $Merged])) AS edits(old_tags, new_tags)
                    WHERE label_id = $labelId"""
        _ <- sqlu"""INSERT INTO voided_label_history (label_history_id, label_id, severity, tags, edited_by, edit_time,
                                                     source)
                    SELECT -1, label_id, NULL, ARRAY[$Merged], user_id, now(), 'Explore'
                    FROM label WHERE label_id = $labelId"""
        _ <- sqlu"""INSERT INTO voided_label_validation (label_validation_id, label_id, validation_result, user_id,
                                                        mission_id, heading, pitch, zoom, canvas_height, canvas_width,
                                                        start_timestamp, end_timestamp, source, old_tags, new_tags,
                                                        viewer_type, old_render_error_px, old_history_id,
                                                        old_history_edit_time, old_history_tags)
                    SELECT -1, label_id, 'Agree', user_id, mission_id, 0, 0, 1, 480, 720, now(), now(), 'Validate',
                           ARRAY[$Merged], ARRAY[$Merged, 'paint fading'], 'Default', 30, -1, now(), ARRAY[$Merged]
                    FROM label WHERE label_id = $labelId"""
        _         <- runHalf("downs")
        rewritten <- sql"""SELECT 'label_history', array_to_string(tags, '|') FROM label_history
                           WHERE label_id = $labelId
                           UNION ALL
                           SELECT 'label_edit',
                                  string_agg(array_to_string(old_tags, '|') || ' > ' || array_to_string(new_tags, '|'),
                                             ', ' ORDER BY label_edit_id)
                           FROM label_edit WHERE label_id = $labelId
                           UNION ALL
                           SELECT 'voided_label_history', array_to_string(tags, '|') FROM voided_label_history
                           WHERE label_id = $labelId
                           UNION ALL
                           SELECT 'voided_label_validation', array_to_string(old_history_tags, '|') || ' / '
                                    || array_to_string(old_tags, '|') || ' > ' || array_to_string(new_tags, '|')
                           FROM voided_label_validation WHERE label_id = $labelId""".as[(String, String)]
      } yield rewritten.toMap)

      rewritten mustBe Map(
        "label_history" -> "broken surface|paint fading",
        "label_edit"    -> "broken surface > broken surface|paint fading, paint fading > paint fading|broken surface",
        "voided_label_history"    -> "broken surface",
        "voided_label_validation" -> "broken surface / broken surface > broken surface|paint fading"
      )
    }
  }

  "TagTable.selectAllTags" should {
    "list the tags in tag id order, whatever order the table stores them in" in {
      // An update writes a row's new version wherever the table has room, so 437's rename leaves row 45 at no fixed
      // place. A freshly restored table is in id order, where the case would pass without the sort, so it rewrites
      // the lowest row itself. Should that leave the table in id order anyway, the case cancels instead of passing.
      val tagTable                 = app.injector.instanceOf[TagTable]
      val (storedOrder, listedIds) = runRolledBack(for {
        _           <- sqlu"UPDATE tag SET tag = tag WHERE tag_id = (SELECT MIN(tag_id) FROM tag)"
        storedOrder <- sql"SELECT tag_id FROM tag ORDER BY ctid".as[Int]
        listed      <- tagTable.selectAllTags
      } yield (storedOrder, listed.map(_.tagId)))

      assume(storedOrder != storedOrder.sorted, "the rewritten row landed back in id order")
      listedIds mustBe storedOrder.sorted
    }
  }
}
