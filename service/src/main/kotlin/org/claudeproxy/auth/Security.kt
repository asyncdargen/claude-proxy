package org.claudeproxy.auth

import io.ktor.server.application.Application
import io.ktor.server.application.ApplicationCall
import io.ktor.server.application.install
import io.ktor.server.sessions.SessionTransportTransformerMessageAuthentication
import io.ktor.server.sessions.Sessions
import io.ktor.server.sessions.cookie
import io.ktor.server.sessions.get
import io.ktor.server.sessions.sessions
import io.ktor.server.sessions.set
import io.ktor.server.sessions.clear
import kotlinx.serialization.Serializable
import java.time.Instant
import org.claudeproxy.model.Permission
import org.claudeproxy.repo.UserAuth
import org.claudeproxy.repo.UserRepo

/**
 * The signed session cookie. [actAs] is an admin's "view as user" target: it rides inside the same
 * HMAC-signed value as [userId], so it cannot be added or swapped client-side, and it lives and dies
 * with the real user's session — [sessionVersion] and [expiresAt] are always the real user's.
 */
@Serializable
data class UserSession(val userId: Int, val sessionVersion: Long = -1L, val expiresAt: Long = 0L, val actAs: Int? = null)

internal const val SESSION_TTL_SECONDS = 60L * 60 * 24 * 30

/**
 * SameSite policy of the session cookie. Lax (default) keeps the cookie off cross-site POSTs and
 * subrequests while still allowing it on top-level navigation — which the OIDC callback's redirect
 * to `/` needs. Strict is stricter still and works too (the SPA's own API calls are same-site).
 * `None` is deliberately not offered; an unrecognised value falls back to Strict (with a WARN).
 */
enum class SameSitePolicy(val attr: String) {
    LAX("Lax"), STRICT("Strict");

    companion object {
        fun parse(raw: String?, onInvalid: (String) -> Unit = {}): SameSitePolicy = when (raw?.trim()?.lowercase()) {
            null, "", "lax" -> LAX
            "strict" -> STRICT
            // Fail safe: a typo must not weaken the cookie below what the operator was aiming for.
            else -> STRICT.also { onInvalid("SESSION_COOKIE_SAMESITE=$raw is not lax|strict; using Strict") }
        }
    }
}

fun Application.installSecurity(sessionSecret: String, sameSite: SameSitePolicy = SameSitePolicy.LAX) {
    install(Sessions) {
        cookie<UserSession>("CLAUDE_PROXY_SESSION") {
            cookie.path = "/"
            cookie.httpOnly = true
            cookie.extensions["SameSite"] = sameSite.attr
            cookie.maxAgeInSeconds = SESSION_TTL_SECONDS
            transform(SessionTransportTransformerMessageAuthentication(sessionSecret.toByteArray()))
        }
    }
}

/**
 * [ttlSeconds] is the server-enforced lifetime (signed into the cookie). SSO logins pass a shorter
 * one, so an IdP-side removal also ends an open panel session within that bound.
 */
fun ApplicationCall.setUserSession(user: UserAuth, ttlSeconds: Long = SESSION_TTL_SECONDS) = sessions.set(
    UserSession(user.id, user.sessionVersion, Instant.now().epochSecond + ttlSeconds.coerceIn(1L, SESSION_TTL_SECONDS)),
)
/** Logout ends the real user's whole session generation — a running "view as" included. */
fun ApplicationCall.clearUserSession() {
    realUser()?.let { UserRepo.revokeSessions(it.id, it.sessionVersion) }
    sessions.clear<UserSession>()
}
fun ApplicationCall.userSession(): UserSession? = sessions.get<UserSession>()

private val impersonationLog = org.slf4j.LoggerFactory.getLogger("Auth")
private val SAFE_METHODS = setOf("GET", "HEAD", "OPTIONS")

/**
 * The user who actually signed in, ignoring any "view as" — the only identity allowed to start or
 * stop an impersonation, and the one logout revokes. Validated on every call: expiry, enabled,
 * session generation.
 */
fun ApplicationCall.realUser(): UserAuth? {
    val session = userSession() ?: return null
    return session.realUser()
}

/** The signed-in user behind a decoded cookie, or null once it has expired or been revoked. */
fun UserSession.realUser(now: Long = Instant.now().epochSecond): UserAuth? {
    if (expiresAt <= now) return null
    return UserRepo.findAuth(userId)?.takeIf { it.enabled && it.sessionVersion == sessionVersion }
}

/**
 * The user a decoded session acts as — the view-as target while that still holds, else the
 * signed-in user. Split out of [currentUser] so a long-lived connection (the live WebSocket) can
 * re-check the cookie it was opened with: a socket outlives the request that authenticated it,
 * and a logout must still end it.
 */
fun UserSession.activeUser(now: Long = Instant.now().epochSecond): UserAuth? {
    val real = realUser(now) ?: return null
    val targetId = actAs ?: return real
    val target = UserRepo.findAuth(targetId)
    return if (impersonationRefusal(real, target) == null) target else real
}

/**
 * Why [admin] may not view the panel as [target], or null if they may. Admin targets are refused:
 * an admin already sees everything, and viewing "as" another admin would only blur whose session
 * did what.
 */
fun impersonationRefusal(admin: UserAuth, target: UserAuth?): String? = when {
    Permission.ADMIN !in admin.permissions -> "Missing permission ADMIN"
    target == null -> "not found"
    target.id == admin.id -> "cannot view as yourself"
    !target.enabled -> "user is disabled"
    Permission.ADMIN in target.permissions -> "cannot view as another admin"
    else -> null
}

/** The user [real] is viewing as, if the session says so and the impersonation still holds. */
private fun ApplicationCall.impersonated(real: UserAuth): UserAuth? {
    val targetId = userSession()?.actAs ?: return null
    val target = UserRepo.findAuth(targetId)
    if (impersonationRefusal(real, target) != null) {
        // The admin lost ADMIN, or the target was disabled / promoted / deleted: the impersonation
        // is over. Drop it from the cookie so the UI stops rendering a banner for it.
        impersonationLog.info("view-as ended: admin id={} target id={} no longer allowed", real.id, targetId)
        userSession()?.let { sessions.set(it.copy(actAs = null)) }
        return null
    }
    return target
}

/** The user being viewed as, or null when the session is not (or no longer validly) impersonating. */
fun ApplicationCall.impersonatedUser(): UserAuth? = realUser()?.let { impersonated(it) }

/** Start viewing as [target] (the caller has checked [impersonationRefusal]); null stops. */
fun ApplicationCall.setImpersonation(target: UserAuth?) {
    val session = userSession() ?: throw UnauthorizedException("Not authenticated")
    sessions.set(session.copy(actAs = target?.id))
}

/**
 * Loads the currently authenticated user (with permissions), or null. While an admin views as
 * another user this is that user, so every permission check and every "own data" lookup acts as
 * them. Such a session is read-only: a state-changing request is refused right here, before any
 * handler can act on the target's behalf (password/username, cxp_/cxr_ tokens, account secrets,
 * chat). The endpoints an impersonating admin must still reach — stop, logout — use [realUser].
 */
fun ApplicationCall.currentUser(): UserAuth? {
    val real = realUser() ?: return null
    val target = impersonated(real) ?: return real
    if (request.local.method.value.uppercase() !in SAFE_METHODS) {
        throw ForbiddenException("Read-only while viewing as another user")
    }
    return target
}

/**
 * CSRF guard for cookie-authenticated, body-less state changes (offboard, unlink). JSON endpoints
 * are already covered by the content type (a cross-site form cannot send application/json without
 * a CORS preflight); these have no body, so they demand:
 *  - `X-Requested-With` — a custom header, which a cross-site page can only send after a CORS
 *    preflight that the service's CORS policy refuses for foreign origins; and
 *  - when the browser sends `Origin`, its host must be the request's own host (port ignored: the
 *    router may drop it from `Host`) or one of [trustedHosts].
 */
fun ApplicationCall.requireSameOriginWrite(trustedHosts: Set<String> = emptySet()) {
    if (request.headers["X-Requested-With"].isNullOrBlank()) throw ForbiddenException("Missing X-Requested-With header")
    val origin = request.headers["Origin"] ?: return
    if (!originMatches(origin, trustedHosts)) throw ForbiddenException("Cross-origin request refused")
}

/**
 * True when [origin]'s host is the request's own host (port ignored: the router may drop it from
 * `Host`) or one of [trustedHosts]. Shared by [requireSameOriginWrite] and the live WebSocket's
 * handshake, which browsers send cross-site with cookies and no preflight.
 */
fun ApplicationCall.originMatches(origin: String, trustedHosts: Set<String> = emptySet()): Boolean {
    val originHost = runCatching { java.net.URI(origin).host?.lowercase() }.getOrNull() ?: return false
    // The raw Host header (what nginx forwards), not X-Forwarded-*-derived values.
    val ownHost = (request.headers["Host"]?.substringBefore(':') ?: request.local.serverHost).lowercase()
    return originHost == ownHost || originHost in trustedHosts
}

class UnauthorizedException(message: String) : RuntimeException(message)
class ForbiddenException(message: String) : RuntimeException(message)

/** Require an authenticated user; throws [UnauthorizedException] otherwise. */
fun ApplicationCall.requireUser(): UserAuth =
    currentUser() ?: throw UnauthorizedException("Not authenticated")

/** Require an authenticated user holding [permission]; throws on failure. */
fun ApplicationCall.requirePermission(permission: Permission): UserAuth {
    val user = requireUser()
    if (permission !in user.permissions) throw ForbiddenException("Missing permission ${permission.name}")
    return user
}
