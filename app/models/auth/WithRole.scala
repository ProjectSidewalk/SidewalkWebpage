package models.auth

import models.auth.AuthorizationResult.*
import models.user.{Role, SidewalkUserWithRole}
import play.api.mvc.Request

import scala.concurrent.Future

case class WithAdmin() extends RoleBasedAuthorization[SidewalkUserWithRole, DefaultEnv#A] {
  val roleToSignInAs: Role = Role.Administrator

  override def checkAuthorization[B](identity: SidewalkUserWithRole, authenticator: DefaultEnv#A)(using
      request: Request[B]
  ): Future[AuthorizationResult] = {
    Future.successful {
      if (Role.ADMIN_ROLES.contains(identity.role)) Authorized
      else NotAuthorized(currRole = identity.role, requiredRole = Role.Administrator)
    }
  }
}

// Authorized only for the global "Owner" super-role. Used by cross-deployment views (e.g. the Across Cities admin
// overview, #4329): every city's data lives in one database, so per-city Administrators must NOT see other cities'
// detail — only Owners, who operate across deployments, may.
case class WithOwner() extends RoleBasedAuthorization[SidewalkUserWithRole, DefaultEnv#A] {
  val roleToSignInAs: Role = Role.Owner

  override def checkAuthorization[B](identity: SidewalkUserWithRole, authenticator: DefaultEnv#A)(using
      request: Request[B]
  ): Future[AuthorizationResult] = {
    Future.successful {
      if (identity.role == Role.Owner) Authorized
      else NotAuthorized(currRole = identity.role, requiredRole = Role.Owner)
    }
  }
}

case class WithSignedIn() extends RoleBasedAuthorization[SidewalkUserWithRole, DefaultEnv#A] {
  val roleToSignInAs: Role = Role.Registered

  override def checkAuthorization[B](identity: SidewalkUserWithRole, authenticator: DefaultEnv#A)(using
      request: Request[B]
  ): Future[AuthorizationResult] = {
    Future.successful {
      if (identity.role != Role.Anonymous) Authorized
      else NotAuthorized(currRole = identity.role, requiredRole = Role.Registered)
    }
  }
}

// Authorized if user is an admin or is requesting/modifying their own data.
case class WithAdminOrIsUser(userId: String) extends RoleBasedAuthorization[SidewalkUserWithRole, DefaultEnv#A] {
  val roleToSignInAs: Role = Role.Administrator

  override def checkAuthorization[B](identity: SidewalkUserWithRole, authenticator: DefaultEnv#A)(using
      request: Request[B]
  ): Future[AuthorizationResult] = {
    Future.successful {
      if (Role.ADMIN_ROLES.contains(identity.role) || identity.userId == userId) Authorized
      else NotAuthorized(currRole = identity.role, requiredRole = Role.Administrator)
    }
  }
}

// Authorized if user is an admin or if they are registered and are requesting/modifying their own data.
case class WithAdminOrRegisteredAndIsUser(userId: String)
    extends RoleBasedAuthorization[SidewalkUserWithRole, DefaultEnv#A] {
  val roleToSignInAs: Role = Role.Administrator

  override def checkAuthorization[B](identity: SidewalkUserWithRole, authenticator: DefaultEnv#A)(using
      request: Request[B]
  ): Future[AuthorizationResult] = {
    Future.successful {
      if (Role.ADMIN_ROLES.contains(identity.role) || (identity.role != Role.Anonymous && identity.userId == userId))
        Authorized
      // On their own data, signing in is all they need, and the sign-in prompt names the role it asks for.
      else if (identity.userId == userId) NotAuthorized(currRole = identity.role, requiredRole = Role.Registered)
      else NotAuthorized(currRole = identity.role, requiredRole = Role.Administrator)
    }
  }
}
