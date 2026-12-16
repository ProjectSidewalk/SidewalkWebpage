package models.user

import com.google.inject.ImplementedBy
import models.utils.MyPostgresProfile
import models.utils.LiftedRow
import models.utils.MyPostgresProfile.api.{given, *}
import play.api.db.slick.{DatabaseConfigProvider, HasDatabaseConfigProvider}
import play.silhouette.api.Identity
import slick.lifted.{FlatShapeLevel, Shape}

import java.time.OffsetDateTime
import javax.inject.*
import scala.concurrent.Future

/**
 * An account, of any role.
 *
 * @param createdAt        When the person first reached the site, which for most is before they registered (#5532).
 * @param registeredAt     When they made a real account, or None while anonymous (#6196). Accounts from before the
 *                         column came from their earliest `SignUp` log row, and have None when there was none.
 * @param registeredCityId The city id (`city-id`, not the schema) of the deployment they registered on. The staging
 *                         deployment records `staging`, though backfilled rows for its schema say `zurich`.
 * @param lastSignInAt     When they last entered their credentials (or signed up). Cookie sign-ins don't count, so with
 *                         "remember me" this can trail their last visit by as long as the cookie lasts.
 */
case class SidewalkUser(
    userId: String,
    username: String,
    email: String,
    createdAt: OffsetDateTime,
    registeredAt: Option[OffsetDateTime] = None,
    registeredCityId: Option[String] = None,
    lastSignInAt: Option[OffsetDateTime] = None
)

/**
 * The user behind a request, loaded on every request. Account-wide settings ride along so pages needn't query again.
 *
 * @param communityService  Whether they're tracking their time for community service hours.
 * @param infra3dAccess     Whether they may view this city's infra3D imagery (always false in non-infra3D cities).
 * @param measurementSystem The units they chose on the Settings page, or None to follow the site language.
 */
case class SidewalkUserWithRole(
    userId: String,
    username: String,
    email: String,
    role: Role,
    communityService: Boolean,
    infra3dAccess: Boolean,
    measurementSystem: Option[MeasurementSystem]
) extends Identity

/** A user's id, name, and role. */
case class UserNameAndRole(userId: String, username: String, role: Role)

/** One account an admin's user search matched, with the name of the team they're on. */
case class UserSearchResult(userId: String, username: String, email: String, role: Role, team: Option[String])

/** [[SidewalkUserWithRole]] while it is still part of a query. */
case class SidewalkUserWithRoleRep(
    userId: Rep[String],
    username: Rep[String],
    email: Rep[String],
    role: Rep[Role],
    communityService: Rep[Boolean],
    infra3dAccess: Rep[Boolean],
    measurementSystem: Rep[Option[MeasurementSystem]]
)
object SidewalkUserWithRoleRep {
  given Shape[FlatShapeLevel, SidewalkUserWithRoleRep, SidewalkUserWithRole, SidewalkUserWithRoleRep] =
    LiftedRow.shape(SidewalkUserWithRoleRep.apply.tupled)(SidewalkUserWithRole.apply.tupled)
}

class SidewalkUserTableDef(tag: Tag) extends Table[SidewalkUser](tag, "sidewalk_user") {
  def userId: Rep[String]   = column[String]("user_id", O.PrimaryKey)
  def username: Rep[String] = column[String]("username")
  def email: Rep[String]    = column[String]("email")
  // DEFAULT now() in the DB.
  def createdAt: Rep[OffsetDateTime] = column[OffsetDateTime]("created_at")
  // CHECK (registered_city_id IS NULL OR registered_at IS NOT NULL) in the DB: a city never comes without its date.
  def registeredAt: Rep[Option[OffsetDateTime]] = column[Option[OffsetDateTime]]("registered_at")
  def registeredCityId: Rep[Option[String]]     = column[Option[String]]("registered_city_id")
  def lastSignInAt: Rep[Option[OffsetDateTime]] = column[Option[OffsetDateTime]]("last_sign_in_at")
  def * = (userId, username, email, createdAt, registeredAt, registeredCityId, lastSignInAt).mapTo[SidewalkUser]

  // CHECK (email = lower(email)) and CHECK (username NOT LIKE '%@%') in the DB.
  def usernameUnique = index("sidewalk_user_username_key", username, unique = true)
  def emailUnique    = index("sidewalk_user_email_key", email, unique = true)
}

/**
 * Companion object with constants that are shared throughout codebase.
 */
object SidewalkUserTable {
  val fallbackAnonUserId = "97760883-8ef0-4309-9a5e-0c086ef27573"
  val aiUserId: String   = "51b0b927-3c8a-45b2-93de-bd878d1e5cf4"

  /** Escapes a user's search text so its LIKE metacharacters match literally; pair with `like(..., '|')`. */
  def escapeLike(text: String): String = text.replace("|", "||").replace("%", "|%").replace("_", "|_")
}

@ImplementedBy(classOf[SidewalkUserTable])
trait SidewalkUserTableRepository {}

@Singleton
class SidewalkUserTable @Inject() (
    protected val dbConfigProvider: DatabaseConfigProvider,
    userRoleTable: UserRoleTable
) extends SidewalkUserTableRepository
    with HasDatabaseConfigProvider[MyPostgresProfile] {

  val sidewalkUser           = TableQuery[SidewalkUserTableDef]
  val userRole               = TableQuery[UserRoleTableDef]
  val userSettings           = TableQuery[UserSettingsTableDef]
  val userTeam               = TableQuery[UserTeamTableDef]
  val team                   = TableQuery[TeamTableDef]
  val sidewalkUserToRoleJoin = sidewalkUser.join(userRole).on(_.userId === _.userId)
  // A left join, because a user with no user_settings row has every setting at its default.
  val sidewalkUserWithRole = sidewalkUserToRoleJoin
    .joinLeft(userSettings)
    .on { case ((user, _), settings) => user.userId === settings.userId }
    .map { case ((user, userRole), settings) =>
      SidewalkUserWithRoleRep(
        userId = user.userId,
        username = user.username,
        email = user.email,
        role = userRole.role,
        communityService = settings.map(_.communityService).getOrElse(false),
        infra3dAccess = userRoleTable.infra3dAccessForCurrentCity(userRole),
        measurementSystem = settings.flatMap(_.measurementSystem)
      )
    }
  val aiUsers = sidewalkUserToRoleJoin.filter { case (_, role) => role.role === Role.Ai }.map { case (user, _) => user }
  val humanUsers =
    sidewalkUserToRoleJoin.filter { case (_, role) => role.role =!= Role.Ai }.map { case (user, _) => user }

  /**
   * Everyone project news may be emailed to (#5864). An anonymous account promoted to a real role keeps its
   * placeholder address, so the address is checked as well as the role.
   * @return (user id, username, email) per recipient, sorted by email.
   */
  def newsEmailRecipients: Future[Seq[(String, String, String)]] = db.run(
    sidewalkUserToRoleJoin
      .filter { case (user, userRole) =>
        (userRole.role inSet Role.NEWS_EMAIL_ROLES) && !(user.email like "anonymous@%")
      }
      .joinLeft(userSettings)
      .on { case ((user, _), settings) => user.userId === settings.userId }
      .filter { case (_, settings) => settings.flatMap(_.newsEmailOptOutAt).isEmpty }
      .map { case ((user, _), _) => (user.userId, user.username, user.email) }
      .sortBy(_._3)
      .result
  )

  def findByUserId(userId: String): Future[Option[SidewalkUserWithRole]] = {
    db.run(sidewalkUserWithRole.filter(_.userId === userId).result.headOption)
  }

  /**
   * Resolves a batch of usernames to their user id and role, for annotating a list (e.g. the admin activity feed).
   *
   * @param usernames Usernames to look up.
   * @return One entry per matched user.
   */
  def getUserIdAndRoleByUsernames(usernames: Seq[String]): DBIO[Seq[UserNameAndRole]] = {
    sidewalkUserToRoleJoin
      .filter { case (user, _) => user.username inSet usernames }
      .map { case (user, userRole) => (user.userId, user.username, userRole.role).mapTo[UserNameAndRole] }
      .result
  }

  /**
   * Finds accounts an admin could add to a team (#5381). Anonymous accounts are left out: they can't belong to a team,
   * and they would crowd out the registered accounts being looked for. Each match's current team comes back with it,
   * so the admin sees that adding someone would move them before they do it.
   *
   * Matches whose username *starts* with the query sort first, so typing a name in full always surfaces that account
   * even when `limit` cuts off hundreds of accounts that merely contain the text somewhere.
   *
   * @param query A fragment to match, case-insensitively, against username or email. Its LIKE metacharacters are
   *              escaped: an admin typing `a_b` wants that name, not a wildcard.
   * @param limit The most matches to return.
   * @return The matches, prefix matches first.
   */
  def searchUsers(query: String, limit: Int): DBIO[Seq[UserSearchResult]] = {
    val escaped = SidewalkUserTable.escapeLike(query.trim)
    // Both sides fold in SQL: Java's case folding differs from Postgres's for some letters (the same trap
    // TeamTable.findByIdOrName calls out), and lower-casing the pattern here would apply only one of the two.
    val contains       = s"%$escaped%".bind.toLowerCase
    val startsWith     = s"$escaped%".bind.toLowerCase
    val likeEscapeChar = '|'

    sidewalkUserToRoleJoin
      .filter { case (_, userRole) => userRole.role =!= Role.Anonymous }
      .filter { case (user, _) =>
        user.username.toLowerCase.like(contains, likeEscapeChar) ||
        user.email.toLowerCase.like(contains, likeEscapeChar)
      }
      .joinLeft(userTeam.join(team).on(_.teamId === _.teamId))
      .on { case ((user, _), (_userTeam, _)) => user.userId === _userTeam.userId }
      .sortBy { case ((user, _), _) =>
        (user.username.toLowerCase.like(startsWith, likeEscapeChar).desc, user.username.toLowerCase)
      }
      .take(limit)
      .map { case ((user, userRole), teamRow) =>
        (user.userId, user.username, user.email, userRole.role, teamRow.map { case (_, _team) => _team.name })
          .mapTo[UserSearchResult]
      }
      .result
  }

  def findByUsername(username: String): Future[Option[SidewalkUserWithRole]] = {
    db.run(sidewalkUserWithRole.filter(_.username === username).result.headOption)
  }

  // Emails are stored lower-cased (the schema checks it), so lookups and writes lower-case here, not in every caller.
  def findByEmail(email: String): Future[Option[SidewalkUserWithRole]] = {
    db.run(sidewalkUserWithRole.filter(_.email === email.toLowerCase).result.headOption)
  }

  /**
   * Updates the username of a user.
   * @param userId The user ID of the user whose username is to be updated
   * @param newUsername The new username to set for the user
   * @return A DBIO action that returns the number of rows updated
   */
  def updateUsername(userId: String, newUsername: String): DBIO[Int] = {
    sidewalkUser.filter(_.userId === userId).map(_.username).update(newUsername)
  }

  /**
   * Updates the email of a user. NOTE: MUST be accompanied by updating login_info, handled by AuthenticationService.
   * @param userId The user ID of the user whose email is to be updated
   * @param newEmail The new email address to set for the user
   * @return A DBIO action that returns the number of rows updated
   */
  def updateEmail(userId: String, newEmail: String): DBIO[Int] = {
    sidewalkUser.filter(_.userId === userId).map(_.email).update(newEmail.toLowerCase)
  }

  /**
   * Stamps an anonymous account as registered, here and now (#6196). Registering also signs the person in, so the
   * sign-in date moves with it. An account that already has a registration date keeps it: an account registers once.
   *
   * @param userId The account that just registered.
   * @param at     When it registered.
   * @param cityId The `city-id` of the deployment it registered on.
   * @return The number of rows updated, 0 if the account was already registered.
   */
  def markRegistered(userId: String, at: OffsetDateTime, cityId: String): DBIO[Int] = {
    sidewalkUser
      .filter(user => user.userId === userId && user.registeredAt.isEmpty)
      .map(user => (user.registeredAt, user.registeredCityId, user.lastSignInAt))
      .update((Some(at), Some(cityId), Some(at)))
  }

  /**
   * Records that someone entered their credentials (#6196). Never moves the date back, so a slow request finishing
   * after a later sign-in leaves the later date.
   *
   * @param userId The account that signed in.
   * @param at     When it signed in.
   * @return The number of rows updated, 0 if a later sign-in is already recorded.
   */
  def recordSignIn(userId: String, at: OffsetDateTime): DBIO[Int] = {
    sidewalkUser
      .filter(user => user.userId === userId && (user.lastSignInAt.isEmpty || user.lastSignInAt < at))
      .map(_.lastSignInAt)
      .update(Some(at))
  }

  def insert(newUser: SidewalkUser): DBIO[String] = {
    (sidewalkUser returning sidewalkUser.map(_.userId)) += newUser.copy(email = newUser.email.toLowerCase)
  }
}
