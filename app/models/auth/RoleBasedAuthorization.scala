package models.auth

import models.auth.AuthorizationResult.*
import models.user.Role
import play.api.mvc.Request
import play.silhouette.api.{Authenticator, Authorization, Identity}

import scala.concurrent.{ExecutionContext, Future}

trait RoleBasedAuthorization[Id <: Identity, Auth <: Authenticator] extends Authorization[Id, Auth] {

  /** The role a visitor with no account at all is asked to sign in as. */
  def roleToSignInAs: Role

  def checkAuthorization[B](identity: Id, authenticator: Auth)(using request: Request[B]): Future[AuthorizationResult]

  override def isAuthorized[B](identity: Id, authenticator: Auth)(using request: Request[B]): Future[Boolean] = {
    // The parent trait's signature provides no ExecutionContext, and this trivial synchronous mapping doesn't merit
    // a dispatch to a thread pool — parasitic runs it on the thread that completes checkAuthorization.
    checkAuthorization(identity, authenticator).map {
      case Authorized          => true
      case NotAuthorized(_, _) => false
    }(using ExecutionContext.parasitic)
  }
}
