package service

import com.google.inject.ImplementedBy
import models.label.{LabelViewCount, LabelViewTable}
import models.utils.{IpAddress, MyPostgresProfile}
import play.api.Logger
import play.api.db.slick.{DatabaseConfigProvider, HasDatabaseConfigProvider}

import javax.inject.*
import scala.concurrent.{ExecutionContext, Future}
import scala.util.control.NonFatal

@ImplementedBy(classOf[LabelViewServiceImpl])
trait LabelViewService {
  def getCounts(labelIds: Set[Int]): Future[Map[Int, LabelViewCount]]
  def recordIfCardOpen(activity: String, ipAddress: IpAddress): Future[Unit]
  def recordPageLoad(labelId: Int): Future[Unit]
}

object LabelViewService {

  // Fewest views a label card shows: a smaller number makes a label look ignored.
  val MIN_PUBLIC_VIEWS: Int = 5

  /** The views a label card may show, or None if there are too few to show or they couldn't be read. */
  def publicViews(counts: Option[LabelViewCount]): Option[Int] =
    counts.map(_.viewCount).filter(_ >= MIN_PUBLIC_VIEWS)

  // The event LabelDetail.js logs each time its card shows a label. Nine digits always fit an Int.
  private val CardOpen = """^LabelDetail_Show_labelId=(\d{1,9})_source=.*""".r

  /** The label whose detail card an activity string says was opened, if that is what it says. */
  def cardOpenLabelId(activity: String): Option[Int] = activity match {
    case CardOpen(labelId) => Some(labelId.toInt)
    case _                 => None
  }
}

/** Keeps and reads how often each label is viewed (#6260). A failure here is logged, never the visitor's problem. */
@Singleton
class LabelViewServiceImpl @Inject() (
    protected val dbConfigProvider: DatabaseConfigProvider,
    labelViewTable: LabelViewTable
)(using ec: ExecutionContext)
    extends LabelViewService
    with HasDatabaseConfigProvider[MyPostgresProfile] {

  private val logger = Logger(this.getClass)

  /** @return Each label's counts, zeros for one never viewed. Empty if they couldn't be read. */
  def getCounts(labelIds: Set[Int]): Future[Map[Int, LabelViewCount]] =
    if (labelIds.isEmpty) Future.successful(Map.empty)
    else
      db.run(labelViewTable.getCounts(labelIds))
        .map { counts =>
          val viewed: Map[Int, LabelViewCount] = counts.map(c => c.labelId -> c).toMap
          labelIds.map(id => id -> viewed.getOrElse(id, LabelViewCount(id, 0, 0))).toMap
        }
        .recover { case NonFatal(e) =>
          logger.warn("Could not read label view counts", e)
          Map.empty
        }

  /**
   * Counts a view if the activity is a label's card opening. Read off the logged event rather than sent by the card as
   * a request of its own, so the count and the log can't disagree.
   */
  def recordIfCardOpen(activity: String, ipAddress: IpAddress): Future[Unit] =
    LabelViewService.cardOpenLabelId(activity) match {
      case Some(labelId) => quietly(labelId, db.run(labelViewTable.recordView(labelId, ipAddress)))
      case None          => Future.unit
    }

  def recordPageLoad(labelId: Int): Future[Unit] = quietly(labelId, db.run(labelViewTable.recordPageLoad(labelId)))

  private def quietly(labelId: Int, write: Future[Int]): Future[Unit] =
    write.map(_ => ()).recover { case NonFatal(e) => logger.warn(s"Could not count a view of label $labelId", e) }
}
