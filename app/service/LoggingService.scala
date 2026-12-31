package service

import com.google.inject.ImplementedBy
import models.utils.{ApiCaller, IpAddress, MyPostgresProfile, WebpageActivity, WebpageActivityTable}
import play.api.db.slick.{DatabaseConfigProvider, HasDatabaseConfigProvider}
import play.api.mvc.RequestHeader

import java.time.OffsetDateTime
import javax.inject.*
import scala.concurrent.Future

@ImplementedBy(classOf[LoggingServiceImpl])
trait LoggingService {
  def insert(userId: String, ipAddress: IpAddress, activity: String, timestamp: OffsetDateTime): Future[Int]
  def insert(userId: String, ipAddress: IpAddress, activity: String): Future[Int]
  def insert(userId: Option[String], ipAddress: IpAddress, activity: String): Future[Int]
  def insert(userId: Option[String], ipAddress: IpAddress, activity: String, timestamp: OffsetDateTime): Future[Int]
  def insertApiRequest(userId: Option[String], ipAddress: IpAddress, request: RequestHeader): Future[Int]
  def getLabelViews(labelId: Int): Future[Int]
  def getSharePageLoads(labelId: Int): Future[Int]
}

@Singleton
class LoggingServiceImpl @Inject() (
    protected val dbConfigProvider: DatabaseConfigProvider,
    webpageActivityTable: WebpageActivityTable
) extends LoggingService
    with HasDatabaseConfigProvider[MyPostgresProfile] {

  def insert(userId: String, ipAddress: IpAddress, activity: String, timestamp: OffsetDateTime): Future[Int] =
    _insert(Some(userId), ipAddress, activity, Some(timestamp))

  def insert(userId: String, ipAddress: IpAddress, activity: String): Future[Int] =
    _insert(Some(userId), ipAddress, activity, None)

  def insert(userId: Option[String], ipAddress: IpAddress, activity: String): Future[Int] =
    _insert(userId, ipAddress, activity, None)

  def insert(userId: Option[String], ipAddress: IpAddress, activity: String, timestamp: OffsetDateTime): Future[Int] =
    _insert(userId, ipAddress, activity, Some(timestamp))

  /** Logs a public API request (its method and URL), along with what it says about its caller (#5533). */
  def insertApiRequest(userId: Option[String], ipAddress: IpAddress, request: RequestHeader): Future[Int] = {
    val caller = ApiCaller.from(request)
    db.run(
      webpageActivityTable.insert(
        WebpageActivity(
          0, userId, ipAddress, request.toString, OffsetDateTime.now, Some(caller.userAgent), caller.fetchSite,
          caller.fetchMode, caller.originHost
        )
      )
    )
  }

  /** How many times a label's card has been opened, on any page, counting an IP address once a day (#6260). */
  def getLabelViews(labelId: Int): Future[Int] = db.run(webpageActivityTable.countLabelViews(labelId))

  /** How many times a label's share page was requested, crawlers included. Slow: for admin pages only (#6260). */
  def getSharePageLoads(labelId: Int): Future[Int] = db.run(webpageActivityTable.countSharePageLoads(labelId))

  /**
   * Inserts a new webpage activity record into the database, dealing with all optional inputs.
   * @param userId The user, or None for a visitor with no session
   * @param ipAddress IP address of the user
   * @param activity Description of the activity performed
   * @param timestamp Optional timestamp of the activity, defaults to current time if not provided
   * @return Future[Int] representing the number of rows inserted
   */
  private def _insert(
      userId: Option[String],
      ipAddress: IpAddress,
      activity: String,
      timestamp: Option[OffsetDateTime]
  ): Future[Int] = {
    val time: OffsetDateTime = timestamp.getOrElse(OffsetDateTime.now)
    db.run(webpageActivityTable.insert(WebpageActivity(0, userId, ipAddress, activity, time)))
  }
}
