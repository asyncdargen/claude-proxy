package org.claudeproxy.api

import io.ktor.http.HttpStatusCode
import io.ktor.server.application.ApplicationCall
import io.ktor.server.response.respond
import io.ktor.server.routing.Route
import io.ktor.server.routing.delete
import io.ktor.server.routing.get
import io.ktor.server.routing.post
import kotlinx.serialization.Serializable
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.jsonObject
import org.claudeproxy.model.UserDto
import org.claudeproxy.auth.ForbiddenException
import org.claudeproxy.auth.UnauthorizedException
import org.claudeproxy.auth.impersonatedUser
import org.claudeproxy.auth.impersonationRefusal
import org.claudeproxy.auth.realUser
import org.claudeproxy.auth.requireSameOriginWrite
import org.claudeproxy.auth.setImpersonation
import org.claudeproxy.auth.userSession
import org.claudeproxy.model.Permission
import org.claudeproxy.repo.UserAuth
import org.claudeproxy.repo.UserRepo
import org.slf4j.LoggerFactory

@Serializable
data class UserRef(val id: Int, val username: String)

private val log = LoggerFactory.getLogger("Auth")

/** The signed-in admin, judged on their *real* account — never on whoever they are viewing as. */
private fun ApplicationCall.requireRealAdmin(): UserAuth {
    val real = realUser() ?: throw UnauthorizedException("Not authenticated")
    if (Permission.ADMIN !in real.permissions) throw ForbiddenException("Missing permission ADMIN")
    return real
}

/**
 * Admin "view as user": the session keeps the admin signed in and renders the panel with the target's
 * permissions and data (see `currentUser()`), read-only. Start/stop are body-less, so they go through
 * the same CSRF guard as offboarding. Other admins cannot be targets (see `impersonationRefusal`).
 */
fun Route.viewAsRoutes(trustedHosts: Set<String> = emptySet()) {
    // Who can be viewed as — for the picker; independent of whoever the admin is viewing as now.
    get("/admin/view-as/candidates") {
        val admin = call.requireRealAdmin()
        val users = UserRepo.list().mapNotNull { dto ->
            UserRepo.findAuth(dto.id)?.takeIf { impersonationRefusal(admin, it) == null }?.let { UserRef(it.id, it.username) }
        }
        call.respond(users)
    }
    post("/admin/view-as/{userId}") {
        val admin = call.requireRealAdmin()
        call.requireSameOriginWrite(trustedHosts)
        val id = call.parameters["userId"]?.toIntOrNull()
            ?: return@post call.respond(HttpStatusCode.BadRequest, MessageResponse("bad id"))
        val target = UserRepo.findAuth(id)
        impersonationRefusal(admin, target)?.let { why ->
            val status = if (target == null) HttpStatusCode.NotFound else HttpStatusCode.BadRequest
            return@post call.respond(status, MessageResponse(why))
        }
        call.setImpersonation(target)
        log.info("view-as started: admin id={} target id={}", admin.id, id)
        call.respond(UserRef(target!!.id, target.username))
    }
    suspend fun ApplicationCall.stop() {
        val admin = realUser() ?: throw UnauthorizedException("Not authenticated")
        requireSameOriginWrite(trustedHosts)
        val target = userSession()?.actAs
        if (target != null) {
            setImpersonation(null)
            log.info("view-as stopped: admin id={} target id={}", admin.id, target)
        }
        respond(OkResponse())
    }
    post("/admin/view-as") { call.stop() }
    delete("/admin/view-as") { call.stop() }
}

private val meJson = Json { encodeDefaults = true }

/**
 * `/auth/me`: [user] (whoever the panel acts as) plus `impersonating` / `realUser` — both null
 * unless an admin is viewing as someone. Merged into one object so the SPA's `UserDto` stays as is.
 */
internal fun ApplicationCall.meWithViewAs(user: UserDto): JsonObject {
    val target = impersonatedUser()
    val real = target?.let { realUser() }
    return buildJsonObject {
        meJson.encodeToJsonElement(UserDto.serializer(), user).jsonObject.forEach { (k, v) -> put(k, v) }
        put("impersonating", target?.let { meJson.encodeToJsonElement(UserRef.serializer(), UserRef(it.id, it.username)) } ?: JsonNull)
        put("realUser", real?.let { meJson.encodeToJsonElement(UserRef.serializer(), UserRef(it.id, it.username)) } ?: JsonNull)
    }
}
