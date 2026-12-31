package models.label

import com.google.inject.ImplementedBy
import models.utils.{IpAddress, MyPostgresProfile}
import models.utils.MyPostgresProfile.api.{given, *}
import play.api.db.slick.{DatabaseConfigProvider, HasDatabaseConfigProvider}

import java.time.LocalDate
import javax.inject.*

/**
 * How often a label has been viewed (#6260).
 *
 * @param viewCount     Opens of the label's detail card, on any page, at most one per IP address per day.
 * @param pageLoadCount Requests for the label's share page, crawlers and link previews included.
 */
case class LabelViewCount(labelId: Int, viewCount: Int, pageLoadCount: Int)

class LabelViewCountTableDef(tag: Tag) extends Table[LabelViewCount](tag, "label_view_count") {
  def labelId: Rep[Int] = column[Int]("label_id", O.PrimaryKey)
  // Both have a CHECK that they aren't negative.
  def viewCount: Rep[Int]     = column[Int]("view_count", O.Default(0))
  def pageLoadCount: Rep[Int] = column[Int]("page_load_count", O.Default(0))

  def * = (labelId, viewCount, pageLoadCount).mapTo[LabelViewCount]

  def label = foreignKey("label_view_count_label_id_fkey", labelId, TableQuery[LabelTableDef])(_.labelId)
}

/** One IP address's view of a label on one day, kept so that it is counted once. */
case class LabelView(labelId: Int, ipAddress: IpAddress, viewDate: LocalDate)

class LabelViewTableDef(tag: Tag) extends Table[LabelView](tag, "label_view") {
  def labelId: Rep[Int]         = column[Int]("label_id")
  def ipAddress: Rep[IpAddress] = column[IpAddress]("ip_address")
  // DEFAULT CURRENT_DATE in the DB (O.Default holds a value, not an expression).
  def viewDate: Rep[LocalDate] = column[LocalDate]("view_date")

  def * = (labelId, ipAddress, viewDate).mapTo[LabelView]

  def pk    = primaryKey("label_view_pkey", (labelId, ipAddress, viewDate))
  def label = foreignKey("label_view_label_id_fkey", labelId, TableQuery[LabelTableDef])(_.labelId)
}

@ImplementedBy(classOf[LabelViewTable])
trait LabelViewTableRepository {}

@Singleton
class LabelViewTable @Inject() (protected val dbConfigProvider: DatabaseConfigProvider)
    extends LabelViewTableRepository
    with HasDatabaseConfigProvider[MyPostgresProfile] {

  val labelViews      = TableQuery[LabelViewTableDef]
  val labelViewCounts = TableQuery[LabelViewCountTableDef]

  /** A label nobody has viewed has no row, which reads as zeros. */
  def getCounts(labelId: Int): DBIO[Option[LabelViewCount]] =
    labelViewCounts.filter(_.labelId === labelId).result.headOption

  /**
   * Counts a view of a label, unless this IP address already has one today. One statement, so two opens at the same
   * moment can't both count. Does nothing for a label that doesn't exist, since any visitor can send any id.
   *
   * @return How many views were added, 0 or 1.
   */
  def recordView(labelId: Int, ipAddress: IpAddress): DBIO[Int] = {
    sqlu"""
      WITH new_view AS (
        INSERT INTO label_view (label_id, ip_address)
        SELECT label_id, ${ipAddress.value}::inet
        FROM label
        WHERE label_id = $labelId
        ON CONFLICT DO NOTHING
        RETURNING label_id
      )
      INSERT INTO label_view_count (label_id, view_count)
      SELECT label_id, 1
      FROM new_view
      ON CONFLICT (label_id) DO UPDATE SET view_count = label_view_count.view_count + 1
    """
  }

  /** Counts a request for a label's share page. The label has to exist. */
  def recordPageLoad(labelId: Int): DBIO[Int] = {
    sqlu"""
      INSERT INTO label_view_count (label_id, page_load_count)
      VALUES ($labelId, 1)
      ON CONFLICT (label_id) DO UPDATE SET page_load_count = label_view_count.page_load_count + 1
    """
  }
}
