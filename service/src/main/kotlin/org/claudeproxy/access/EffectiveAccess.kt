package org.claudeproxy.access

import kotlinx.serialization.Serializable
import org.claudeproxy.model.Permission

/**
 * The per-user daily USD limits: one per metered datapath, plus [TOTAL] over all three combined.
 * The total does not replace the per-source ones — a request must pass both.
 */
enum class LimitKind(val key: String) {
    PROXY("proxy"), ROUTING("routing"), CHAT("chat"), TOTAL("total");

    companion object {
        /** The per-source limit metering a datapath tag ("proxy" | "routing" | "chat"). */
        fun forSource(source: String): LimitKind = when (source) {
            "routing" -> ROUTING
            "chat" -> CHAT
            else -> PROXY
        }
    }
}

/**
 * One role as the resolver sees it: its *own* settings, before inheritance. The whole set of these
 * is small (a handful of roles) and is cached as one blob — see [org.claudeproxy.repo.RoleRepo.graph].
 */
@Serializable
data class RoleNode(
    val id: Int,
    val name: String,
    val description: String = "",
    val rank: Int = 0,
    val permissions: List<String> = emptyList(),
    val parents: List<Int> = emptyList(),
    val allGroups: Boolean = false,
    val groups: List<Int> = emptyList(),
    val dailyCostLimit: Double? = null,
    val dailyRoutingCostLimit: Double? = null,
    val dailyChatCostLimit: Double? = null,
    val dailyTotalCostLimit: Double? = null,
    val system: Boolean = false,
) {
    fun limit(kind: LimitKind): Double? = when (kind) {
        LimitKind.PROXY -> dailyCostLimit
        LimitKind.ROUTING -> dailyRoutingCostLimit
        LimitKind.CHAT -> dailyChatCostLimit
        LimitKind.TOTAL -> dailyTotalCostLimit
    }
}

/** Where an effective limit came from. [role] is the role that defines the value, [via] the assigned role it was reached through. */
@Serializable
data class LimitGrant(val value: Double?, val source: String, val role: String? = null, val via: String? = null) {
    companion object {
        val NONE = LimitGrant(null, "none")
    }
}

/** A role's settings after inheritance. Values map to the name of the role (self or ancestor) that supplies them. */
data class RoleEffective(
    val permissions: Map<Permission, String>,
    val groups: Map<Int, String>,
    /** Name of the role that grants all-groups access, null if none in the chain does. */
    val allGroupsFrom: String?,
    val limits: Map<LimitKind, Pair<Double, String>>,
)

/** A user's effective access. [permissions] is empty for a disabled user, as before. */
data class EffectiveAccess(
    val userId: Int,
    val enabled: Boolean,
    /** Assigned roles, highest rank first. */
    val roles: List<RoleNode>,
    val permissions: Set<Permission>,
    /** Permission → where it comes from: "individual", a role name, or "<origin> via <assigned role>". */
    val permissionSources: Map<Permission, List<String>>,
    /** null = every account group. */
    val allowedGroups: Set<Int>?,
    val allGroupsSource: String?,
    val groupSources: Map<Int, List<String>>,
    val limits: Map<LimitKind, LimitGrant>,
) {
    fun limit(kind: LimitKind): Double? = limits[kind]?.value
    val isAdmin: Boolean get() = Permission.ADMIN in permissions
    /** Routing through the shared pool requires POOL_GLOBAL_USE (admins always allowed). */
    val allowGlobal: Boolean get() = isAdmin || Permission.POOL_GLOBAL_USE in permissions
}

/** Raw per-user inputs to the resolver (the user's own row and grants). */
data class UserGrants(
    val userId: Int,
    val enabled: Boolean,
    val roleIds: List<Int>,
    val extraPermissions: Set<Permission>,
    val extraGroups: Set<Int>,
    val limits: Map<LimitKind, Double?>,
)

/**
 * The role system's rules, pure so they can be tested without a database:
 *
 *  - a role inherits everything from its parents, transitively (multiple parents, no cycles);
 *  - effective permissions = union over every assigned role (with inheritance) ∪ the user's own
 *    grants; ADMIN anywhere expands to every permission and every account group;
 *  - effective groups = union of the roles' groups ∪ the user's own groups; any role with
 *    "all groups" (or ADMIN) lifts the group scope entirely;
 *  - each limit kind = the user's own value if set; else the value of the highest-ranked assigned
 *    role that has one, where a role's value is its own, else its nearest ancestor's (breadth
 *    first; among ancestors at the same distance the higher rank wins); else unlimited.
 */
object AccessRules {
    /** Source label of a direct grant — not "user", which is also the name of a built-in role. */
    const val INDIVIDUAL = "individual"

    private val roleOrder = compareByDescending<RoleNode> { it.rank }.thenBy { it.name }.thenBy { it.id }

    /** [roleId] and its ancestors in breadth-first order (nearest first). Tolerates cycles and dangling ids. */
    fun ancestry(roleId: Int, graph: Map<Int, RoleNode>): List<RoleNode> {
        val start = graph[roleId] ?: return emptyList()
        val out = ArrayList<RoleNode>()
        val seen = HashSet<Int>()
        var level = listOf(start)
        while (level.isNotEmpty()) {
            val fresh = level.filter { seen.add(it.id) }.sortedWith(roleOrder)
            out += fresh
            level = fresh.flatMap { n -> n.parents.mapNotNull { graph[it] } }
        }
        return out
    }

    /** True if making [roleId] inherit from [parents] would create a cycle (including a role inheriting itself). */
    fun wouldCycle(roleId: Int, parents: Collection<Int>, graph: Map<Int, RoleNode>): Boolean =
        parents.any { p -> p == roleId || ancestry(p, graph).any { it.id == roleId } }

    fun roleEffective(roleId: Int, graph: Map<Int, RoleNode>): RoleEffective {
        val chain = ancestry(roleId, graph)
        val perms = LinkedHashMap<Permission, String>()
        val groups = LinkedHashMap<Int, String>()
        var allFrom: String? = null
        val limits = HashMap<LimitKind, Pair<Double, String>>()
        for (n in chain) {
            n.permissions.mapNotNull { Permission.fromString(it) }.forEach { perms.putIfAbsent(it, n.name) }
            n.groups.forEach { groups.putIfAbsent(it, n.name) }
            if (allFrom == null && (n.allGroups || Permission.ADMIN.name in n.permissions)) allFrom = n.name
            LimitKind.entries.forEach { k -> n.limit(k)?.let { v -> limits.putIfAbsent(k, v to n.name) } }
        }
        return RoleEffective(perms, groups, allFrom, limits)
    }

    private fun label(origin: String, via: RoleNode) = if (origin == via.name) origin else "$origin via ${via.name}"

    fun resolve(user: UserGrants, graph: Map<Int, RoleNode>): EffectiveAccess {
        val roles = user.roleIds.distinct().mapNotNull { graph[it] }.sortedWith(roleOrder)
        val permSources = LinkedHashMap<Permission, MutableList<String>>()
        val groupSources = LinkedHashMap<Int, MutableList<String>>()
        var allGroupsSource: String? = null
        val limits = LinkedHashMap<LimitKind, LimitGrant>()

        user.extraPermissions.forEach { permSources.getOrPut(it) { mutableListOf() } += INDIVIDUAL }
        user.extraGroups.forEach { groupSources.getOrPut(it) { mutableListOf() } += INDIVIDUAL }
        LimitKind.entries.forEach { k -> user.limits[k]?.let { limits[k] = LimitGrant(it, "user") } }

        for (r in roles) {
            val eff = roleEffective(r.id, graph)
            eff.permissions.forEach { (p, origin) -> permSources.getOrPut(p) { mutableListOf() } += label(origin, r) }
            eff.groups.forEach { (g, origin) -> groupSources.getOrPut(g) { mutableListOf() } += label(origin, r) }
            if (allGroupsSource == null) eff.allGroupsFrom?.let { allGroupsSource = label(it, r) }
            eff.limits.forEach { (k, v) ->
                if (k !in limits) limits[k] = LimitGrant(v.first, "role", v.second, r.name.takeIf { it != v.second })
            }
        }
        if (allGroupsSource == null && Permission.ADMIN in user.extraPermissions) allGroupsSource = INDIVIDUAL
        LimitKind.entries.forEach { limits.putIfAbsent(it, LimitGrant.NONE) }

        val granted = permSources.keys.toSet()
        val permissions = when {
            !user.enabled -> emptySet()
            Permission.ADMIN in granted -> Permission.entries.toSet()
            else -> granted
        }
        return EffectiveAccess(
            userId = user.userId,
            enabled = user.enabled,
            roles = roles,
            permissions = permissions,
            permissionSources = permSources,
            allowedGroups = if (allGroupsSource != null) null else groupSources.keys.toSet(),
            allGroupsSource = allGroupsSource,
            groupSources = groupSources,
            limits = limits,
        )
    }
}
