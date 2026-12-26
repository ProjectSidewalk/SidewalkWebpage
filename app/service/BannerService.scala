package service

import com.google.inject.ImplementedBy
import models.banner.{BannerMessage, BannerMessageTable}
import models.utils.MyPostgresProfile
import play.api.db.slick.{DatabaseConfigProvider, HasDatabaseConfigProvider}

import java.net.URI
import java.time.OffsetDateTime
import java.util.Locale
import javax.inject.{Inject, Singleton}
import scala.concurrent.{ExecutionContext, Future}

case class BannerRejection(error: String)

@ImplementedBy(classOf[BannerServiceImpl])
trait BannerService {
  def getForCity(cityId: String): Future[Seq[BannerMessage]]
  def getAdmin(cityId: String): Future[(Option[BannerMessage], Option[BannerMessage])]
  def update(
      cityId: Option[String],
      message: String,
      enabled: Boolean,
      landingOnly: Boolean,
      linkUrl: Option[String],
      userId: String
  ): Future[Either[BannerRejection, BannerMessage]]
}

@Singleton
class BannerServiceImpl @Inject() (
    protected val dbConfigProvider: DatabaseConfigProvider,
    bannerTable: BannerMessageTable
)(using ec: ExecutionContext)
    extends BannerService
    with HasDatabaseConfigProvider[MyPostgresProfile] {

  def getForCity(cityId: String): Future[Seq[BannerMessage]] = db.run(bannerTable.getForCity(cityId))

  def getAdmin(cityId: String): Future[(Option[BannerMessage], Option[BannerMessage])] =
    db.run(bannerTable.getAdmin(cityId))

  def update(
      cityId: Option[String],
      message: String,
      enabled: Boolean,
      landingOnly: Boolean,
      linkUrl: Option[String],
      userId: String
  ): Future[Either[BannerRejection, BannerMessage]] = {
    val cleanMessage = message.trim
    val cleanLink = linkUrl.map(_.trim).filter(_.nonEmpty)
    if (cleanMessage.length > 2000)
      Future.successful(Left(BannerRejection("Message must be 2000 characters or fewer")))
    else if (cleanLink.exists(_.length > 500))
      Future.successful(Left(BannerRejection("Link must be 500 characters or fewer")))
    else if (cleanMessage.isEmpty && enabled)
      Future.successful(Left(BannerRejection("Enter a message or turn the banner off")))
    else if (!cleanLink.forall(linkOk))
      Future.successful(Left(BannerRejection("Link must be an http or https URL")))
    else
      db.run(
        bannerTable.upsert(cityId, cleanMessage, enabled, landingOnly, cleanLink, userId, OffsetDateTime.now)
      ).map(Right(_))
  }

  private def linkOk(link: String): Boolean = {
    try {
      val uri = URI.create(link)
      val scheme = Option(uri.getScheme).map(_.toLowerCase(Locale.ROOT))
      val validScheme = scheme.contains("http") || scheme.contains("https")
      val validPort = uri.getPort == -1 || (uri.getPort >= 1 && uri.getPort <= 65535)
      validScheme && uri.getHost != null && validPort
    } catch {
      case _: IllegalArgumentException => false
    }
  }
}
