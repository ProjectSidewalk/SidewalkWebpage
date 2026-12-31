package models.story

import com.google.inject.ImplementedBy
import models.label.{LabelTableDef, LabelType}
import models.pano.PanoDataTableDef
import models.region.RegionTableDef
import models.street.StreetEdgeRegionTableDef
import models.user.SidewalkUserTableDef
import models.utils.MyPostgresProfile
import models.utils.MyPostgresProfile.api.{given, *}
import play.api.db.slick.{DatabaseConfigProvider, HasDatabaseConfigProvider}

import java.time.OffsetDateTime
import javax.inject.{Inject, Singleton}
import scala.concurrent.ExecutionContext

/**
 * A lived-experience story attached to a label (#4054): the author's personal account of how this barrier affected
 * them, public on submit and retractable by the author.
 *
 * @param storyId         Primary key.
 * @param labelId         The label the story is anchored to.
 * @param userId          The author. Anonymous-session users are real DB users, so they can own stories too.
 * @param storyText       The story itself.
 * @param displayNameMode `anonymous` (default) or `username` — what the public sees as the author.
 * @param visible         False = admin quarantine (reversible, preserves abuse evidence); retraction is a real row
 *                        DELETE instead.
 * @param moderatedBy     The admin who last changed visibility; None if never moderated.
 * @param moderatedAt     When visibility last changed.
 * @param createdAt       When the story was posted.
 */
case class Story(
    storyId: Int,
    labelId: Int,
    userId: String,
    storyText: String,
    displayNameMode: String,
    visible: Boolean,
    moderatedBy: Option[String],
    moderatedAt: Option[OffsetDateTime],
    createdAt: OffsetDateTime
) {

  /**
   * The single viewer-visibility policy for a story (#4054): everyone sees a visible story; a hidden one stays in
   * sight of admins and its author (who keeps the right to retract it). StoryTable.getForLabel encodes this same
   * policy as a SQL predicate — keep the two in sync.
   */
  def viewableBy(viewerUserId: Option[String], isAdmin: Boolean): Boolean =
    isAdmin || visible || viewerUserId.contains(userId)
}

object Story {
  val DisplayNameAnonymous = "anonymous"
  val DisplayNameUsername  = "username"

  val validDisplayNameModes: Set[String] = Set(DisplayNameAnonymous, DisplayNameUsername)
}

class StoryTableDef(tag: Tag) extends Table[Story](tag, "story") {
  def storyId: Rep[Int]      = column[Int]("story_id", O.PrimaryKey, O.AutoInc)
  def labelId: Rep[Int]      = column[Int]("label_id")
  def userId: Rep[String]    = column[String]("user_id")
  def storyText: Rep[String] = column[String]("story_text")
  // CHECK (display_name_mode IN ('anonymous', 'username')) in the DB (no Slick DSL for CHECK constraints).
  def displayNameMode: Rep[String]     = column[String]("display_name_mode", O.Default(Story.DisplayNameAnonymous))
  def visible: Rep[Boolean]            = column[Boolean]("visible", O.Default(true))
  def moderatedBy: Rep[Option[String]] = column[Option[String]]("moderated_by")
  def moderatedAt: Rep[Option[OffsetDateTime]] = column[Option[OffsetDateTime]]("moderated_at")
  // DEFAULT now() in the DB (O.Default holds a value, not an expression).
  def createdAt: Rep[OffsetDateTime] = column[OffsetDateTime]("created_at")

  def * =
    (storyId, labelId, userId, storyText, displayNameMode, visible, moderatedBy, moderatedAt, createdAt).mapTo[Story]

  def label     = foreignKey("story_label_id_fkey", labelId, TableQuery[LabelTableDef])(_.labelId)
  def user      = foreignKey("story_user_id_fkey", userId, TableQuery[SidewalkUserTableDef])(_.userId)
  def moderator = foreignKey("story_moderated_by_fkey", moderatedBy, TableQuery[SidewalkUserTableDef])(_.userId.?)

  def labelUserUnique = index("story_label_id_user_id_key", (labelId, userId), unique = true)
}

@ImplementedBy(classOf[StoryTable])
trait StoryTableRepository {}

/**
 * Queries for stories and their attached media. Deletes here are real row deletes (retraction contract, #4054);
 * `story_media` rows cascade in the DB, so callers fetch media rows first when they need to remove files from disk.
 */
@Singleton
class StoryTable @Inject() (protected val dbConfigProvider: DatabaseConfigProvider)(using ec: ExecutionContext)
    extends StoryTableRepository
    with HasDatabaseConfigProvider[MyPostgresProfile] {

  val stories           = TableQuery[StoryTableDef]
  val storyMedia        = TableQuery[StoryMediaTableDef]
  val users             = TableQuery[SidewalkUserTableDef]
  val labels            = TableQuery[LabelTableDef]
  val streetEdgeRegions = TableQuery[StreetEdgeRegionTableDef]
  val regions           = TableQuery[RegionTableDef]
  val panoData          = TableQuery[PanoDataTableDef]

  def insert(story: Story): DBIO[Int] = {
    (stories returning stories.map(_.storyId)) += story
  }

  def insertMedia(media: StoryMedia): DBIO[Int] = {
    (storyMedia returning storyMedia.map(_.storyMediaId)) += media
  }

  /** The label must exist and not be soft-deleted for a story to attach to it. */
  def labelExists(labelId: Int): DBIO[Boolean] = {
    labels.filter(l => l.labelId === labelId && l.deleted === false).exists.result
  }

  /** The label's type, or None when the label doesn't exist. Drives the card's problem-vs-feature story copy. */
  def labelTypeForLabel(labelId: Int): DBIO[Option[LabelType]] = {
    labels.filter(_.labelId === labelId).map(_.labelType).result.headOption
  }

  def userHasStoryOnLabel(labelId: Int, userId: String): DBIO[Boolean] = {
    stories.filter(s => s.labelId === labelId && s.userId === userId).exists.result
  }

  /** Counts the user's stories posted since `since` — the always-on submission rate limit. */
  def countByUserSince(userId: String, since: OffsetDateTime): DBIO[Int] = {
    stories.filter(s => s.userId === userId && s.createdAt >= since).length.result
  }

  /**
   * When the oldest story still counting against the user's daily cap was posted — the one whose expiry from the
   * rolling window frees the next slot, so the composer can tell the user how long that is.
   *
   * Skips `maxPerDay - 1` rows from the newest end rather than simply taking the oldest in the window, so it stays
   * right when the user is *over* the cap (which happens whenever the configured cap is lowered): with C stories in
   * the window and a cap of N, C - N + 1 of them have to age out, and this is the newest of those.
   *
   * @param userId    The submitting user.
   * @param since     Start of the rolling window (now - 24h).
   * @param maxPerDay The configured cap.
   * @return          The story's timestamp, or None if the user is under the cap.
   */
  def nthNewestInWindowAt(userId: String, since: OffsetDateTime, maxPerDay: Int): DBIO[Option[OffsetDateTime]] = {
    stories
      .filter(s => s.userId === userId && s.createdAt >= since)
      .sortBy(_.createdAt.desc)
      .drop(math.max(0, maxPerDay - 1))
      .take(1)
      .map(_.createdAt)
      .result
      .headOption
  }

  def getMediaForStory(storyId: Int): DBIO[Seq[StoryMedia]] = {
    storyMedia.filter(_.storyId === storyId).result
  }

  def getMediaWithStory(storyMediaId: Int): DBIO[Option[(StoryMedia, Story)]] = {
    storyMedia
      .filter(_.storyMediaId === storyMediaId)
      .join(stories)
      .on(_.storyId === _.storyId)
      .result
      .headOption
  }

  /**
   * Stories to show on the label-detail card: everyone's visible stories, plus the viewer's own hidden story (the
   * author keeps sight of their quarantined story and the right to retract it), plus everything for admins.
   */
  def getForLabel(
      labelId: Int,
      viewerUserId: Option[String],
      isAdmin: Boolean
  ): DBIO[Seq[(Story, Option[StoryMedia], String)]] = {
    // The SQL twin of Story.viewableBy — keep the two in sync.
    val viewable = stories.filter { s =>
      val base = s.labelId === labelId
      if (isAdmin) base
      else base && (s.visible || s.userId === viewerUserId.getOrElse(""))
    }
    viewable
      .join(users)
      .on(_.userId === _.userId)
      .joinLeft(storyMedia)
      .on { case ((story, _), media) => story.storyId === media.storyId }
      .sortBy { case ((story, _), _) => story.createdAt.desc }
      .result
      .map(_.map { case ((story, user), media) => (story, media, user.username) })
  }

  /** All of one user's stories (including hidden ones), for the dashboard management surface. */
  def getForUser(userId: String): DBIO[Seq[(Story, Option[StoryMedia], LabelType)]] = {
    stories
      .filter(_.userId === userId)
      .join(labels)
      .on(_.labelId === _.labelId)
      .joinLeft(storyMedia)
      .on { case ((story, _), media) => story.storyId === media.storyId }
      .sortBy { case ((story, _), _) => story.createdAt.desc }
      .result
      .map(_.map { case ((story, label), media) => (story, media, label.labelType) })
  }

  /**
   * Newest visible stories city-wide, or in one region, each with its author's username, its label's type, street and
   * region, and the label's street address when known — the feed for the public /stories listing page (#4688) and
   * for a neighborhood report's stories (#5900).
   *
   * Public-only by design: hidden stories are absent for everyone (authors manage theirs on the dashboard, admins
   * on /admin/stories), and stories on soft-deleted labels are dropped since their label can't be opened. The
   * address joins through pano_data, which is back-filled lazily as panos are viewed, so it's often absent.
   *
   * @param n        How many, newest first
   * @param regionId Only stories whose label sits on a street in this region, or every region's when None
   */
  def getVisibleForCity(
      n: Int,
      regionId: Option[Int] = None
  ): DBIO[Seq[(Story, Option[StoryMedia], String, LabelType, Int, Int, String, Option[String])]] = {
    val visibleWithPlace = for {
      story            <- stories if story.visible
      user             <- users if user.userId === story.userId
      label            <- labels if label.labelId === story.labelId && !label.deleted
      streetEdgeRegion <- streetEdgeRegions
      if streetEdgeRegion.streetEdgeId === label.streetEdgeId && regionId.fold(LiteralColumn(true): Rep[Boolean])(
        streetEdgeRegion.regionId === _
      )
      region <- regions if region.regionId === streetEdgeRegion.regionId
    } yield (story, user.username, label.labelType, label.panoId, label.streetEdgeId, region.regionId, region.name)
    visibleWithPlace
      .joinLeft(storyMedia)
      .on { case ((story, _, _, _, _, _, _), media) => story.storyId === media.storyId }
      .joinLeft(panoData)
      .on { case (((_, _, _, panoId, _, _, _), _), pano) => panoId === pano.panoId }
      .sortBy { case (((story, _, _, _, _, _, _), _), _) => story.createdAt.desc }
      .take(n)
      .result
      .map(_.map { case (((story, username, labelType, _, streetEdgeId, regionId, regionName), media), pano) =>
        (story, media, username, labelType, streetEdgeId, regionId, regionName, pano.flatMap(_.address))
      })
  }

  /** Most recent stories across all users (hidden included), for the admin moderation queue. */
  def getRecent(n: Int): DBIO[Seq[(Story, Option[StoryMedia], String, LabelType)]] = {
    stories
      .join(users)
      .on(_.userId === _.userId)
      .join(labels)
      .on { case ((story, _), label) => story.labelId === label.labelId }
      .joinLeft(storyMedia)
      .on { case (((story, _), _), media) => story.storyId === media.storyId }
      .sortBy { case (((story, _), _), _) => story.createdAt.desc }
      .take(n)
      .result
      .map(_.map { case (((story, user), label), media) => (story, media, user.username, label.labelType) })
  }

  def setVisibility(storyId: Int, visible: Boolean, adminUserId: String, now: OffsetDateTime): DBIO[Int] = {
    stories
      .filter(_.storyId === storyId)
      .map(s => (s.visible, s.moderatedBy, s.moderatedAt))
      .update((visible, Some(adminUserId), Some(now)))
  }

  /** The story only if `userId` owns it — the ownership gate for in-place edits. */
  def getOwned(storyId: Int, userId: String): DBIO[Option[Story]] = {
    stories.filter(s => s.storyId === storyId && s.userId === userId).result.headOption
  }

  /** The story regardless of owner — the admin edit path, where moderation rather than ownership is the gate. */
  def getById(storyId: Int): DBIO[Option[Story]] = {
    stories.filter(_.storyId === storyId).result.headOption
  }

  /**
   * Updates the author-editable fields only; visibility/moderation columns are deliberately untouched, so a
   * moderator-hidden story stays hidden through an edit.
   */
  def updateOwnedContent(storyId: Int, userId: String, text: String, displayNameMode: String): DBIO[Int] = {
    stories
      .filter(s => s.storyId === storyId && s.userId === userId)
      .map(s => (s.storyText, s.displayNameMode))
      .update((text, displayNameMode))
  }

  def deleteMediaForStory(storyId: Int): DBIO[Int] = {
    storyMedia.filter(_.storyId === storyId).delete
  }

  /**
   * Deletes specific media rows by id. Used by the photo-replace path to retire the old row *after* the replacement
   * is safely on disk, and to compensate the new row if placement fails — deleteMediaForStory can't, since during
   * that swap both the old and new rows briefly coexist. An empty id list deletes nothing.
   */
  def deleteMediaRows(storyMediaIds: Seq[Int]): DBIO[Int] = {
    storyMedia.filter(_.storyMediaId inSet storyMediaIds).delete
  }

  def updateMediaAltText(storyId: Int, altText: Option[String]): DBIO[Int] = {
    storyMedia.filter(_.storyId === storyId).map(_.altText).update(altText)
  }

  /** Deletes the story only if `userId` owns it. Returns the number of rows deleted (0 = not found or not owner). */
  def deleteOwned(storyId: Int, userId: String): DBIO[Int] = {
    stories.filter(s => s.storyId === storyId && s.userId === userId).delete
  }

  def delete(storyId: Int): DBIO[Int] = {
    stories.filter(_.storyId === storyId).delete
  }
}
