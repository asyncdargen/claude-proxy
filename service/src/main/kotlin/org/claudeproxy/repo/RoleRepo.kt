package org.claudeproxy.repo

import kotlinx.serialization.Serializable
import kotlinx.serialization.builtins.ListSerializer
import kotlinx.serialization.json.Json
import org.claudeproxy.access.AccessRules
import org.claudeproxy.access.LimitKind
import org.claudeproxy.access.RoleNode
import org.claudeproxy.cache.MemoryCache
import org.claudeproxy.db.RoleGroupAccess
import org.claudeproxy.db.RoleParents
import org.claudeproxy.db.RolePermissions
import org.claudeproxy.db.Roles
import org.claudeproxy.db.UserRoles
import org.claudeproxy.model.Permission
import org.jetbrains.exposed.sql.SqlExpressionBuilder.eq
import org.jetbrains.exposed.sql.SqlExpressionBuilder.neq
import org.jetbrains.exposed.sql.and
import org.jetbrains.exposed.sql.deleteWhere
import org.jetbrains.exposed.sql.insert
import org.jetbrains.exposed.sql.insertIgnore
import org.jetbrains.exposed.sql.or
import org.jetbrains.exposed.sql.selectAll
import org.jetbrains.exposed.sql.transactions.transaction
import org.jetbrains.exposed.sql.update

/** A role's per-day USD limits (three per source + the combined total); null = this role sets none. */
@Serializable
data class RoleLimitsDto(
    val dailyCostLimit: Double? = null,
    val dailyRoutingCostLimit: Double? = null,
    val dailyChatCostLimit: Double? = null,
    val dailyTotalCostLimit: Double? = null,
)

/** A value after inheritance and the role (self or ancestor) it comes from. */
@Serializable
data class InheritedPermissionDto(val permission: String, val from: String)

@Serializable
data class InheritedGroupDto(val groupId: Int, val from: String)

@Serializable
data class InheritedLimitDto(val kind: String, val value: Double, val from: String)

@Serializable
data class RoleEffectiveDto(
    val permissions: List<InheritedPermissionDto>,
    val groups: List<InheritedGroupDto>,
    val allGroupsFrom: String? = null,
    val limits: List<InheritedLimitDto>,
)

@Serializable
data class RoleDto(
    val id: Int,
    val name: String,
    /** The role's own permissions (inherited ones are in [effective]). */
    val permissions: List<String>,
    val description: String = "",
    val rank: Int = 0,
    val parents: List<Int> = emptyList(),
    val allGroups: Boolean = false,
    val groups: List<Int> = emptyList(),
    val limits: RoleLimitsDto = RoleLimitsDto(),
    val userCount: Int = 0,
    val effective: RoleEffectiveDto? = null,
    /** The system administrator role: no delete, no rename, ADMIN stays. */
    val system: Boolean = false,
)

/** Create/update input for a role. On update a null field is left unchanged. */
data class RoleInput(
    val name: String? = null,
    val description: String? = null,
    val rank: Int? = null,
    val permissions: List<String>? = null,
    val parents: List<Int>? = null,
    val allGroups: Boolean? = null,
    val groups: List<Int>? = null,
    val limits: RoleLimitsDto? = null,
)

class RoleCycleException : IllegalArgumentException("role inheritance would form a cycle")

/** A write the system role refuses: deleting it, renaming it, or taking ADMIN off it. */
class SystemRoleException(message: String) : IllegalArgumentException(message)

object RoleRepo {
    private const val GRAPH_KEY = "cp:roles:graph"
    private val json = Json { ignoreUnknownKeys = true; encodeDefaults = true }
    private val graphSerializer = ListSerializer(RoleNode.serializer())

    /**
     * Every role with its own settings, keyed by id. Read on every datapath request (permission
     * and limit resolution), so it lives in [MemoryCache]; every role write — and a group delete,
     * which cascades role group rows — evicts it after commit.
     */
    fun graph(): Map<Int, RoleNode> {
        val raw = MemoryCache.getOrLoad(GRAPH_KEY, 30) { json.encodeToString(graphSerializer, loadGraph()) }
        return json.decodeFromString(graphSerializer, raw!!).associateBy { it.id }
    }

    fun invalidate() = MemoryCache.evict(GRAPH_KEY)

    private fun loadGraph(): List<RoleNode> = transaction {
        val perms = RolePermissions.selectAll().groupBy({ it[RolePermissions.roleId] }, { it[RolePermissions.permission] })
        val parents = RoleParents.selectAll().groupBy({ it[RoleParents.roleId] }, { it[RoleParents.parentId] })
        val groups = RoleGroupAccess.selectAll().groupBy({ it[RoleGroupAccess.roleId] }, { it[RoleGroupAccess.groupId] })
        Roles.selectAll().map { r ->
            val id = r[Roles.id]
            RoleNode(
                id = id, name = r[Roles.name], description = r[Roles.description], rank = r[Roles.rank],
                permissions = perms[id].orEmpty().sorted(), parents = parents[id].orEmpty().sorted(),
                allGroups = r[Roles.allGroups], groups = groups[id].orEmpty().sorted(),
                dailyCostLimit = r[Roles.dailyCostLimit], dailyRoutingCostLimit = r[Roles.dailyRoutingCostLimit],
                dailyChatCostLimit = r[Roles.dailyChatCostLimit], dailyTotalCostLimit = r[Roles.dailyTotalCostLimit],
                system = r[Roles.system],
            )
        }
    }

    fun list(): List<RoleDto> {
        val graph = graph()
        val counts = transaction { UserRoles.selectAll().groupingBy { it[UserRoles.roleId] }.eachCount() }
        return graph.values.sortedWith(compareByDescending<RoleNode> { it.rank }.thenBy { it.name })
            .map { toDto(it, graph, counts[it.id] ?: 0) }
    }

    fun get(id: Int): RoleDto? {
        val graph = graph()
        val node = graph[id] ?: return null
        val count = transaction { UserRoles.selectAll().where { UserRoles.roleId eq id }.count().toInt() }
        return toDto(node, graph, count)
    }

    private fun toDto(n: RoleNode, graph: Map<Int, RoleNode>, users: Int): RoleDto {
        val eff = AccessRules.roleEffective(n.id, graph)
        return RoleDto(
            id = n.id, name = n.name, permissions = n.permissions, description = n.description, rank = n.rank,
            parents = n.parents, allGroups = n.allGroups, groups = n.groups,
            limits = RoleLimitsDto(n.dailyCostLimit, n.dailyRoutingCostLimit, n.dailyChatCostLimit, n.dailyTotalCostLimit),
            userCount = users,
            system = n.system,
            effective = RoleEffectiveDto(
                permissions = eff.permissions.map { (p, from) -> InheritedPermissionDto(p.name, from) },
                groups = eff.groups.map { (g, from) -> InheritedGroupDto(g, from) },
                allGroupsFrom = eff.allGroupsFrom,
                limits = LimitKind.entries.mapNotNull { k -> eff.limits[k]?.let { InheritedLimitDto(k.key, it.first, it.second) } },
            ),
        )
    }

    fun allPermissions(): List<String> = Permission.entries.map { it.name }

    /** Back-compat shorthand used by older call sites and tests. */
    fun create(name: String, permissions: List<String>): Int = create(RoleInput(name = name, permissions = permissions))

    fun create(input: RoleInput): Int {
        val name = requireNotNull(input.name?.trim()?.takeIf { it.isNotEmpty() }) { "name required" }
        val id = transaction {
            require(Roles.selectAll().where { Roles.name eq name }.empty()) { "role name already exists" }
            val rid = Roles.insert {
                it[Roles.name] = name
                it[description] = input.description?.trim().orEmpty()
                it[rank] = input.rank ?: 0
                it[allGroups] = input.allGroups ?: false
                input.limits?.let { l -> writeLimits(it, l) }
            }[Roles.id]
            input.permissions?.let { writePermissions(rid, it) }
            input.groups?.let { writeGroups(rid, it) }
            input.parents?.let { writeParents(rid, it) }
            rid
        }
        invalidate()
        return id
    }

    /** False when the role does not exist. Throws [RoleCycleException] / [IllegalArgumentException] on bad input. */
    fun update(id: Int, input: RoleInput): Boolean {
        val ok = transaction {
            val current = Roles.selectAll().where { Roles.id eq id }.firstOrNull() ?: return@transaction false
            val name = input.name?.trim()
            if (current[Roles.system]) {
                // Without these two, "can't be deleted" is one rename or one unticked box away from
                // a database with no administrator role at all.
                if (name != null && name != current[Roles.name]) throw SystemRoleException("System role — can't be renamed")
                if (input.permissions != null && Permission.ADMIN.name !in input.permissions) {
                    throw SystemRoleException("System role — can't lose the ADMIN permission")
                }
            }
            if (name != null) {
                require(name.isNotEmpty()) { "name required" }
                require(Roles.selectAll().where { (Roles.name eq name) and (Roles.id neq id) }.empty()) { "role name already exists" }
            }
            // Exposed refuses an UPDATE with no columns (a parents-only edit, say)
            val touchesRow = name != null || input.description != null || input.rank != null ||
                input.allGroups != null || input.limits != null
            if (touchesRow) Roles.update({ Roles.id eq id }) {
                if (name != null) it[Roles.name] = name
                input.description?.let { d -> it[description] = d.trim() }
                input.rank?.let { r -> it[rank] = r }
                input.allGroups?.let { a -> it[allGroups] = a }
                input.limits?.let { l -> writeLimits(it, l) }
            }
            input.permissions?.let { writePermissions(id, it) }
            input.groups?.let { writeGroups(id, it) }
            input.parents?.let { writeParents(id, it) }
            true
        }
        invalidate()
        return ok
    }

    fun setPermissions(roleId: Int, permissions: List<String>) { update(roleId, RoleInput(permissions = permissions)) }

    private fun writeLimits(it: org.jetbrains.exposed.sql.statements.UpdateBuilder<*>, l: RoleLimitsDto) {
        listOf(l.dailyCostLimit, l.dailyRoutingCostLimit, l.dailyChatCostLimit, l.dailyTotalCostLimit).forEach { v ->
            require(v == null || (v.isFinite() && v >= 0)) { "limits must be non-negative" }
        }
        it[Roles.dailyCostLimit] = l.dailyCostLimit
        it[Roles.dailyRoutingCostLimit] = l.dailyRoutingCostLimit
        it[Roles.dailyChatCostLimit] = l.dailyChatCostLimit
        it[Roles.dailyTotalCostLimit] = l.dailyTotalCostLimit
    }

    private fun writePermissions(roleId: Int, permissions: List<String>) {
        RolePermissions.deleteWhere { RolePermissions.roleId eq roleId }
        permissions.mapNotNull { Permission.fromString(it) }.distinct().forEach { p ->
            RolePermissions.insertIgnore {
                it[RolePermissions.roleId] = roleId
                it[permission] = p.name
            }
        }
    }

    private fun writeGroups(roleId: Int, groups: List<Int>) {
        RoleGroupAccess.deleteWhere { RoleGroupAccess.roleId eq roleId }
        val known = org.claudeproxy.db.AccountGroups.selectAll().map { it[org.claudeproxy.db.AccountGroups.id] }.toSet()
        groups.distinct().filter { it in known }.forEach { g ->
            RoleGroupAccess.insert {
                it[RoleGroupAccess.roleId] = roleId
                it[groupId] = g
            }
        }
    }

    /** Caller's transaction. Rejects self-inheritance and cycles against the *current* DB state, not the cache. */
    private fun writeParents(roleId: Int, parents: List<Int>) {
        val graph = loadGraph().associateBy { it.id }
        val wanted = parents.distinct()
        require(wanted.all { it in graph }) { "unknown parent role" }
        if (AccessRules.wouldCycle(roleId, wanted, graph)) throw RoleCycleException()
        RoleParents.deleteWhere { RoleParents.roleId eq roleId }
        wanted.forEach { p ->
            RoleParents.insert {
                it[RoleParents.roleId] = roleId
                it[parentId] = p
            }
        }
    }

    /** Throws [SystemRoleException] for the system role. */
    fun delete(roleId: Int): Boolean {
        val ok = transaction {
            if (Roles.selectAll().where { (Roles.id eq roleId) and (Roles.system eq true) }.any()) {
                throw SystemRoleException("System role — can't be deleted")
            }
            UserRoles.deleteWhere { UserRoles.roleId eq roleId }
            RolePermissions.deleteWhere { RolePermissions.roleId eq roleId }
            RoleGroupAccess.deleteWhere { RoleGroupAccess.roleId eq roleId }
            RoleParents.deleteWhere { (RoleParents.roleId eq roleId) or (RoleParents.parentId eq roleId) }
            Roles.deleteWhere { Roles.id eq roleId } > 0
        }
        invalidate()
        return ok
    }
}
