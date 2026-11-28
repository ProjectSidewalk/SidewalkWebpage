package models.label

import com.google.inject.ImplementedBy
import models.utils.MyPostgresProfile
import models.utils.MyPostgresProfile.api.{given, *}
import play.api.db.slick.{DatabaseConfigProvider, HasDatabaseConfigProvider}

import javax.inject.{Inject, Singleton}

case class Tag(tagId: Int, labelType: LabelType, tag: String, mutuallyExclusiveWith: Option[String])

/**
 * Tags a merge retired, each mapped to the tag that replaced it.
 *
 * A page loaded before a merge still offers the retired tags, by name (Validate, the label popup) or by id (Explore),
 * and `label_edit.old_tags`, which undoing a vote writes back onto the label, still holds them. The tag lookups would
 * drop such a tag as unknown and silently take the merged tag off the label, so they resolve it through here first.
 * Keep an entry for as long as history rows can carry its old name.
 *
 * Ids are safe to alias across cities: tags 45, 46 and 52 were Crosswalk's surface tags in every city schema when
 * evolution 437 merged them (#4082).
 */
object MergedTags {
  private val CrosswalkSurface = "bumpy/cracked surface"

  private val byName: Map[(LabelType, String), String] =
    Seq("broken surface", "uneven surface", "bumpy").map(old => (LabelType.Crosswalk, old) -> CrosswalkSurface).toMap

  private val byId: Map[Int, Int] = Map(46 -> 45, 52 -> 45)

  /** The name a tag of this label type goes by now: its replacement's if a merge retired it, else its own. */
  def currentName(labelType: LabelType, tag: String): String = byName.getOrElse((labelType, tag), tag)

  /** The id a tag goes by now: its replacement's if a merge retired it, else its own. */
  def currentId(tagId: Int): Int = byId.getOrElse(tagId, tagId)
}

class TagTableDef(tagParam: slick.lifted.Tag) extends Table[Tag](tagParam, "tag") {
  def tagId: Rep[Int]                            = column[Int]("tag_id", O.PrimaryKey, O.AutoInc)
  def labelType: Rep[LabelType]                  = column[LabelType]("label_type")
  def tag: Rep[String]                           = column[String]("tag")
  def mutuallyExclusiveWith: Rep[Option[String]] = column[Option[String]]("mutually_exclusive_with")

  def * = (tagId, labelType, tag, mutuallyExclusiveWith).mapTo[Tag]

  def labelTypeTagUnique = index("tag_label_type_tag_unique", (labelType, tag), unique = true)
}

@ImplementedBy(classOf[TagTable])
trait TagTableRepository {}

@Singleton
class TagTable @Inject() (protected val dbConfigProvider: DatabaseConfigProvider)
    extends TagTableRepository
    with HasDatabaseConfigProvider[MyPostgresProfile] {

  val tagTable = TableQuery[TagTableDef]

  /** Every tag, in id order: renaming a row moves it in the table's own order, which the tag menus would show. */
  def selectAllTags: DBIO[Seq[models.label.Tag]] = tagTable.sortBy(_.tagId).result
}
