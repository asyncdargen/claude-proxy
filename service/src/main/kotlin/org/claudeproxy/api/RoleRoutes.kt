package org.claudeproxy.api

import io.ktor.http.HttpStatusCode
import io.ktor.server.request.receive
import io.ktor.server.response.respond
import io.ktor.server.routing.Route
import io.ktor.server.routing.delete
import io.ktor.server.routing.get
import io.ktor.server.routing.patch
import io.ktor.server.routing.post
import kotlinx.serialization.Serializable
import org.claudeproxy.access.Access
import org.claudeproxy.access.AccessRules
import org.claudeproxy.access.EffectiveAccess
import org.claudeproxy.access.LimitGrant
import org.claudeproxy.access.LimitKind
import org.claudeproxy.accounts.AccountPool
import org.claudeproxy.auth.ForbiddenException
import org.claudeproxy.auth.requirePermission
import org.claudeproxy.auth.requireUser
import org.claudeproxy.model.Permission
import org.claudeproxy.model.PermissionCatalog
import org.claudeproxy.model.PermissionInfo
import org.claudeproxy.repo.RoleCycleException
import org.claudeproxy.repo.RoleInput
import org.claudeproxy.repo.RoleLimitsDto
import org.claudeproxy.repo.RoleRepo
import org.claudeproxy.repo.UserAuth
import org.claudeproxy.repo.UserRepo

@Serializable
data class PermissionCatalogPayload(val categories: List<String>, val permissions: List<PermissionInfo>)

@Serializable
data class AssignedRoleDto(val id: Int, val name: String, val rank: Int)

@Serializable
data class PermissionGrantDto(val permission: String, val sources: List<String>)

@Serializable
data class GroupGrantDto(val groupId: Int, val sources: List<String>)

/** One limit kind after resolution. [source] = "user" | "role" | "none"; [role] defines it, reached through [via]. */
@Serializable
data class LimitGrantDto(val kind: String, val value: Double?, val source: String, val role: String? = null, val via: String? = null)

/** Everything a user can do and why — the UI shows the sources as "from <role>". */
@Serializable
data class EffectiveAccessDto(
    val userId: Int,
    val enabled: Boolean,
    val roles: List<AssignedRoleDto>,
    val permissions: List<PermissionGrantDto>,
    val admin: Boolean,
    val allGroups: Boolean,
    val allGroupsSource: String? = null,
    val groups: List<GroupGrantDto>,
    val limits: List<LimitGrantDto>,
)

fun EffectiveAccess.toDto(): EffectiveAccessDto = EffectiveAccessDto(
    userId = userId,
    enabled = enabled,
    roles = roles.map { AssignedRoleDto(it.id, it.name, it.rank) },
    permissions = Permission.entries.mapNotNull { p ->
        val src = permissionSources[p]
        when {
            src != null -> PermissionGrantDto(p.name, src)
            // implied by ADMIN, not granted on its own
            Permission.ADMIN in permissionSources -> PermissionGrantDto(p.name, listOf("Administrator"))
            else -> null
        }
    },
    admin = Permission.ADMIN in permissionSources,
    allGroups = allowedGroups == null,
    allGroupsSource = allGroupsSource,
    groups = groupSources.map { (g, s) -> GroupGrantDto(g, s) },
    limits = LimitKind.entries.map { k ->
        val g = limits[k] ?: LimitGrant.NONE
        LimitGrantDto(k.key, g.value, g.source, g.role, g.via)
    },
)

private fun rolesPayload() = RolesPayload(RoleRepo.list(), RoleRepo.allPermissions(), PermissionCatalog.entries)

private fun RoleCreateOrUpdate.toInput() = RoleInput(
    name = name, description = description, rank = rank, permissions = permissions, parents = parents,
    allGroups = allGroups, groups = groups, limits = limits,
)

/**
 * Only an administrator may hand out ADMIN — directly, through a role's own permissions, or by
 * inheriting from / assigning a role that carries it — or edit something that already carries it.
 * Without this, USERS_MANAGE would be ADMIN with one extra click.
 */
private fun roleHasAdmin(roleId: Int, graph: Map<Int, org.claudeproxy.access.RoleNode>) =
    Permission.ADMIN in AccessRules.roleEffective(roleId, graph).permissions

private fun guardRoleWrite(me: UserAuth, roleId: Int?, req: RoleCreateOrUpdate?) {
    if (Permission.ADMIN in me.permissions) return
    val graph = RoleRepo.graph()
    val touchesAdmin = (roleId != null && roleHasAdmin(roleId, graph)) ||
        req?.permissions?.contains(Permission.ADMIN.name) == true ||
        req?.parents?.any { roleHasAdmin(it, graph) } == true
    if (touchesAdmin) throw ForbiddenException("Only an administrator can grant or edit ADMIN")
}

internal fun guardUserWrite(me: UserAuth, targetUserId: Int?, roles: List<String>?, extraPermissions: List<String>?) {
    if (Permission.ADMIN in me.permissions) return
    val graph = RoleRepo.graph()
    val byName = graph.values.associateBy { it.name }
    val touchesAdmin = (targetUserId != null && Access.of(targetUserId)?.let { Permission.ADMIN in it.permissionSources } == true) ||
        extraPermissions?.contains(Permission.ADMIN.name) == true ||
        roles?.any { rn -> byName[rn]?.let { roleHasAdmin(it.id, graph) } == true } == true
    if (touchesAdmin) throw ForbiddenException("Only an administrator can grant or edit ADMIN")
}

/** Shared create/update body shape; on update a null field is left unchanged. */
interface RoleCreateOrUpdate {
    val name: String?
    val description: String?
    val rank: Int?
    val permissions: List<String>?
    val parents: List<Int>?
    val allGroups: Boolean?
    val groups: List<Int>?
    val limits: RoleLimitsDto?
}

@Serializable
data class CreateRoleRequest(
    override val name: String,
    override val permissions: List<String> = emptyList(),
    override val description: String? = null,
    override val rank: Int? = null,
    override val parents: List<Int>? = null,
    override val allGroups: Boolean? = null,
    override val groups: List<Int>? = null,
    override val limits: RoleLimitsDto? = null,
) : RoleCreateOrUpdate

@Serializable
data class UpdateRoleRequest(
    override val permissions: List<String>? = null,
    override val name: String? = null,
    override val description: String? = null,
    override val rank: Int? = null,
    override val parents: List<Int>? = null,
    override val allGroups: Boolean? = null,
    override val groups: List<Int>? = null,
    // present = replace all four limits (a null inside clears that one); absent = unchanged
    override val limits: RoleLimitsDto? = null,
) : RoleCreateOrUpdate

/** Role CRUD, the permission catalogue, users (create/update/delete) and effective-access lookups. */
fun Route.accessRoutes(pool: AccountPool) {
    get("/permissions") {
        call.requireUser()
        call.respond(PermissionCatalogPayload(PermissionCatalog.CATEGORIES, PermissionCatalog.entries))
    }

    // ---- roles ----
    get("/roles") {
        call.requirePermission(Permission.USERS_MANAGE)
        call.respond(rolesPayload())
    }
    post("/roles") {
        val me = call.requirePermission(Permission.USERS_MANAGE)
        val req = call.receive<CreateRoleRequest>()
        guardRoleWrite(me, null, req)
        try {
            RoleRepo.create(req.toInput())
        } catch (e: IllegalArgumentException) {
            return@post call.respond(HttpStatusCode.BadRequest, MessageResponse(e.message ?: "bad request"))
        }
        call.respond(rolesPayload())
    }
    patch("/roles/{id}") {
        val me = call.requirePermission(Permission.USERS_MANAGE)
        val id = call.parameters["id"]?.toIntOrNull()
            ?: return@patch call.respond(HttpStatusCode.BadRequest, MessageResponse("bad id"))
        val req = call.receive<UpdateRoleRequest>()
        guardRoleWrite(me, id, req)
        val ok = try {
            RoleRepo.update(id, req.toInput())
        } catch (e: RoleCycleException) {
            return@patch call.respond(HttpStatusCode.BadRequest, MessageResponse(e.message!!))
        } catch (e: IllegalArgumentException) {
            return@patch call.respond(HttpStatusCode.BadRequest, MessageResponse(e.message ?: "bad request"))
        }
        if (!ok) return@patch call.respond(HttpStatusCode.NotFound, MessageResponse("no such role"))
        call.respond(rolesPayload())
    }
    delete("/roles/{id}") {
        val me = call.requirePermission(Permission.USERS_MANAGE)
        val id = call.parameters["id"]?.toIntOrNull()
            ?: return@delete call.respond(HttpStatusCode.BadRequest, MessageResponse("bad id"))
        guardRoleWrite(me, id, null)
        try {
            RoleRepo.delete(id)
        } catch (e: org.claudeproxy.repo.SystemRoleException) {
            return@delete call.respond(HttpStatusCode.BadRequest, MessageResponse(e.message!!))
        }
        call.respond(OkResponse())
    }

    // ---- users ----
    get("/users") {
        call.requirePermission(Permission.USERS_MANAGE)
        call.respond(UserRepo.list())
    }
    get("/users/{id}/access") {
        call.requirePermission(Permission.USERS_MANAGE)
        val id = call.parameters["id"]?.toIntOrNull()
            ?: return@get call.respond(HttpStatusCode.BadRequest, MessageResponse("bad id"))
        val access = Access.of(id) ?: return@get call.respond(HttpStatusCode.NotFound, MessageResponse("no such user"))
        call.respond(access.toDto())
    }
    post("/users") {
        val me = call.requirePermission(Permission.USERS_MANAGE)
        val req = call.receive<CreateUserRequest>()
        guardUserWrite(me, null, req.roles, req.extraPermissions)
        val email = runCatching { UserRepo.normalizeEmail(req.email) }.getOrElse {
            return@post call.respond(HttpStatusCode.BadRequest, MessageResponse("invalid email"))
        }
        if (req.username.isBlank() || req.password.isEmpty()) {
            return@post call.respond(HttpStatusCode.BadRequest, MessageResponse("username and password required"))
        }
        if (UserRepo.usernameTaken(req.username, -1)) {
            return@post call.respond(HttpStatusCode.Conflict, MessageResponse("Username already taken"))
        }
        val id = try {
            UserRepo.create(
                req.username, req.password, req.roles, req.allowedGroups, req.dailyCostLimit, req.dailyRoutingCostLimit,
                req.dailyChatCostLimit, email, req.extraPermissions, req.dailyTotalCostLimit,
            )
        } catch (e: org.claudeproxy.repo.EmailTakenException) {
            return@post call.respond(HttpStatusCode.Conflict, MessageResponse(e.message!!))
        }
        call.respond(UserRepo.get(id) ?: MessageResponse("created"))
    }
    patch("/users/{id}") {
        val me = call.requirePermission(Permission.USERS_MANAGE)
        val id = call.parameters["id"]?.toIntOrNull()
            ?: return@patch call.respond(HttpStatusCode.BadRequest, MessageResponse("bad id"))
        val req = call.receive<UpdateUserRequest>()
        guardUserWrite(me, id, req.roles, req.extraPermissions)
        val email = runCatching { UserRepo.normalizeEmail(req.email) }.getOrElse {
            return@patch call.respond(HttpStatusCode.BadRequest, MessageResponse("invalid email"))
        }
        val username = req.username?.trim()
        if (username != null) {
            if (username.isEmpty()) return@patch call.respond(HttpStatusCode.BadRequest, MessageResponse("username required"))
            if (UserRepo.usernameTaken(username, id)) return@patch call.respond(HttpStatusCode.Conflict, MessageResponse("Username already taken"))
        }
        try {
            UserRepo.update(
                id, req.password, req.enabled, req.roles, req.allowedGroups, req.dailyCostLimit, req.clearDailyLimit,
                req.dailyRoutingCostLimit, req.clearRoutingLimit, req.dailyChatCostLimit, req.clearChatLimit, email,
                req.clearEmail, req.extraPermissions, req.dailyTotalCostLimit, req.clearTotalLimit,
            )
            if (username != null) UserRepo.rename(id, username)
        } catch (e: org.claudeproxy.repo.EmailTakenException) {
            return@patch call.respond(HttpStatusCode.Conflict, MessageResponse(e.message!!))
        }
        // pool scope and limits are read per request, but a disable has to drop shares at once
        if (req.enabled == false) pool.reload()
        call.respond(UserRepo.get(id) ?: MessageResponse("updated"))
    }
    delete("/users/{id}") {
        val me = call.requirePermission(Permission.USERS_MANAGE)
        val id = call.parameters["id"]?.toIntOrNull()
            ?: return@delete call.respond(HttpStatusCode.BadRequest, MessageResponse("bad id"))
        if (id == me.id) return@delete call.respond(HttpStatusCode.BadRequest, MessageResponse("cannot delete yourself"))
        guardUserWrite(me, id, null, null)
        UserRepo.delete(id)
        pool.reload()
        call.respond(OkResponse())
    }
}
