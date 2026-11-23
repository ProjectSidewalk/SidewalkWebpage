package models.user

import com.google.inject.ImplementedBy
import models.utils.MyPostgresProfile
import models.utils.MyPostgresProfile.api.{given, *}
import play.api.Configuration
import play.api.db.slick.{DatabaseConfigProvider, HasDatabaseConfigProvider}

import javax.inject.{Inject, Singleton}

case class UserRole(
    userRoleId: Int,
    userId: String,
    role: Role,
    zurichInfra3dAccess: Boolean,
    winterthurInfra3dAccess: Boolean
)

class UserRoleTableDef(tag: Tag) extends Table[UserRole](tag, "user_role") {
  def userRoleId: Rep[Int]                  = column[Int]("user_role_id", O.PrimaryKey, O.AutoInc)
  def userId: Rep[String]                   = column[String]("user_id")
  def role: Rep[Role]                       = column[Role]("role")
  def zurichInfra3dAccess: Rep[Boolean]     = column[Boolean]("zurich_infra3d_access", O.Default(false))
  def winterthurInfra3dAccess: Rep[Boolean] = column[Boolean]("winterthur_infra3d_access", O.Default(false))

  def * = (userRoleId, userId, role, zurichInfra3dAccess, winterthurInfra3dAccess).mapTo[UserRole]

  def user = foreignKey("user_role_user_id_fkey", userId, TableQuery[SidewalkUserTableDef])(_.userId)

  def userIdUnique = index("user_role_user_id_key", userId, unique = true)
  def roleIndex    = index("user_role_role_idx", role)
}

@ImplementedBy(classOf[UserRoleTable])
trait UserRoleTableRepository {}

@Singleton
class UserRoleTable @Inject() (protected val dbConfigProvider: DatabaseConfigProvider, config: Configuration)
    extends UserRoleTableRepository
    with HasDatabaseConfigProvider[MyPostgresProfile] {

  val userRoles              = TableQuery[UserRoleTableDef]
  private val cityId: String = config.get[String]("city-id")

  /**
   * The <city>_infra3d_access column for the current city, or a literal false for cities without infra3D imagery.
   * @param row The user_role row to read the column from
   */
  def infra3dAccessForCurrentCity(row: UserRoleTableDef): Rep[Boolean] = cityId match {
    case "zurich-infra3d"     => row.zurichInfra3dAccess
    case "winterthur-infra3d" => row.winterthurInfra3dAccess
    case _                    => false.bind
  }

  /**
   * Adds a new role for a user in the database.
   * @param userId The ID of the user to whom the role is being added
   * @param newRole The role to be added to the user
   * @return A DBIO action that returns the newly added UserRole
   */
  def addRole(userId: String, newRole: Role): DBIO[UserRole] = {
    (userRoles returning userRoles) +=
      UserRole(0, userId, newRole, zurichInfra3dAccess = false, winterthurInfra3dAccess = false)
  }

  /**
   * Updates the role of a user in the database.
   * @param userId The ID of the user whose role is to be updated
   * @param newRole The new role to set for the user
   * @return A DBIO action that returns the number of rows affected
   */
  def updateRole(userId: String, newRole: Role): DBIO[Int] = {
    userRoles.filter(_.userId === userId).map(_.role).update(newRole)
  }

  /**
   * Changes a user's role only if it is still `from`, in one statement, so two requests racing to convert the same
   * account can't both succeed.
   * @return The number of rows changed: 0 if the user's role is not `from`.
   */
  def updateRoleIf(userId: String, from: Role, to: Role): DBIO[Int] = {
    userRoles.filter(r => r.userId === userId && r.role === from).map(_.role).update(to)
  }

  /**
   * Updates the infra3D imagery access flag for the city this deployment serves. No-op for non-infra3d cities.
   * @param userId The ID of the user whose access is to be updated
   * @param newAccess The new access status to set
   * @return A DBIO action that returns the number of rows affected (0 for non-infra3d cities)
   */
  def updateInfra3dAccess(userId: String, newAccess: Boolean): DBIO[Int] = {
    val rows = userRoles.filter(_.userId === userId)
    cityId match {
      case "zurich-infra3d"     => rows.map(_.zurichInfra3dAccess).update(newAccess)
      case "winterthur-infra3d" => rows.map(_.winterthurInfra3dAccess).update(newAccess)
      case _                    => DBIO.successful(0)
    }
  }
}
