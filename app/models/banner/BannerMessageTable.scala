package models.banner

import models.utils.MyPostgresProfile
import models.utils.MyPostgresProfile.api.*
import play.api.db.slick.{DatabaseConfigProvider, HasDatabaseConfigProvider}

import java.time.OffsetDateTime
import javax.inject.*
import scala.concurrent.ExecutionContext

class BannerMessageTableDef(tag: Tag) extends Table[BannerMessage](tag, "banner_message") {
  def bannerId: Rep[Int]          = column[Int]("banner_id", O.PrimaryKey, O.AutoInc)
  def cityId: Rep[Option[String]]  = column[Option[String]]("city_id")
  def message: Rep[String]         = column[String]("message")
  def enabled: Rep[Boolean]        = column[Boolean]("enabled")
  def landingOnly: Rep[Boolean]    = column[Boolean]("landing_only")
  def linkUrl: Rep[Option[String]]  = column[Option[String]]("link_url")
  def createdAt: Rep[OffsetDateTime] = column[OffsetDateTime]("created_at")
  def updatedAt: Rep[OffsetDateTime] = column[OffsetDateTime]("updated_at")
  def createdBy: Rep[String] = column[String]("created_by")
  def updatedBy: Rep[String] = column[String]("updated_by")

  def * = (bannerId, cityId, message, enabled, landingOnly, linkUrl, createdAt, updatedAt, createdBy, updatedBy).mapTo[BannerMessage]
}

/** Queries the shared sidewalk_login banner table. */
@Singleton
class BannerMessageTable @Inject() (protected val dbConfigProvider: DatabaseConfigProvider)(using ec: ExecutionContext)
    extends HasDatabaseConfigProvider[MyPostgresProfile] {

  val banners = TableQuery[BannerMessageTableDef]

  def getForCity(cityId: String): DBIO[Seq[BannerMessage]] =
    banners.filter(b => b.enabled && (b.cityId.isEmpty || b.cityId === cityId)).result

  def getAdmin(cityId: String): DBIO[(Option[BannerMessage], Option[BannerMessage])] = {
    for {
      global <- banners.filter(b => b.cityId.isEmpty).result.headOption
      city   <- banners.filter(_.cityId === cityId).result.headOption
    } yield (global, city)
  }

  def upsert(
      cityId: Option[String],
      message: String,
      enabled: Boolean,
      landingOnly: Boolean,
      linkUrl: Option[String],
      userId: String,
      now: OffsetDateTime
  ): DBIO[BannerMessage] = {
    val scope = cityId match {
      case Some(id) => banners.filter(_.cityId === id)
      case None     => banners.filter(_.cityId.isEmpty)
    }
    scope.result.headOption.flatMap {
      case Some(existing) =>
        scope
          .map(b => (b.message, b.enabled, b.landingOnly, b.linkUrl, b.updatedAt, b.updatedBy))
          .update((message, enabled, landingOnly, linkUrl, now, userId))
          .flatMap(_ => get(existing.bannerId))
      case None =>
        for {
          inserted <- (banners returning banners.map(_.bannerId)) +=
            BannerMessage(0, cityId, message, enabled, landingOnly, linkUrl, now, now, userId, userId)
          banner <- get(inserted)
        } yield banner
    }
  }.transactionally

  def get(bannerId: Int): DBIO[BannerMessage] =
    banners.filter(_.bannerId === bannerId).result.head
}
