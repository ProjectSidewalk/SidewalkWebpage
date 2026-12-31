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
  def getCounts(labelId: Int): Future[Option[LabelViewCount]]
  def recordIfCardOpen(activity: String, ipAddress: IpAddress): Future[Unit]
  def recordPageLoad(labelId: Int): Future[Unit]
}

object LabelViewService {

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

  /** @return The label's counts, zeros if it has never been viewed, or None if they couldn't be read. */
  def getCounts(labelId: Int): Future[Option[LabelViewCount]] =
    db.run(labelViewTable.getCounts(labelId))
      .map(counts => Option(counts.getOrElse(LabelViewCount(labelId, 0, 0))))
      .recover { case NonFatal(e) =>
        logger.warn(s"Could not read the view counts of label $labelId", e)
        None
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
