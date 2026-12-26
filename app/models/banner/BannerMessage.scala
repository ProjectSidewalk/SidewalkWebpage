package models.banner

import java.time.OffsetDateTime

/** A plain-text banner scoped to every deployment or one city. */
case class BannerMessage(
    bannerId: Int,
    cityId: Option[String],
    message: String,
    enabled: Boolean,
    landingOnly: Boolean,
    linkUrl: Option[String],
    createdAt: OffsetDateTime,
    updatedAt: OffsetDateTime,
    createdBy: String,
    updatedBy: String
)
