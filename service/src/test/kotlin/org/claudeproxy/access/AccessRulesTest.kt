package org.claudeproxy.access

import org.claudeproxy.model.Permission
import org.claudeproxy.model.PermissionCatalog
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertNull
import kotlin.test.assertTrue

/** The role rules on their own — no database. */
class AccessRulesTest {

    private fun graph(vararg nodes: RoleNode) = nodes.associateBy { it.id }

    private fun user(vararg roles: Int, extra: Set<Permission> = emptySet(), groups: Set<Int> = emptySet(),
                     limits: Map<LimitKind, Double?> = emptyMap(), enabled: Boolean = true) =
        UserGrants(1, enabled, roles.toList(), extra, groups, limits)

    @Test fun `inheritance is transitive and labelled with its path`() {
        val g = graph(
            RoleNode(1, "base", permissions = listOf("PROXY_USE"), groups = listOf(10)),
            RoleNode(2, "mid", permissions = listOf("CHAT_USE"), parents = listOf(1)),
            RoleNode(3, "top", permissions = listOf("STATS_VIEW_OWN"), parents = listOf(2)),
        )
        val eff = AccessRules.roleEffective(3, g)
        assertEquals(setOf(Permission.PROXY_USE, Permission.CHAT_USE, Permission.STATS_VIEW_OWN), eff.permissions.keys)
        assertEquals("base", eff.permissions[Permission.PROXY_USE])
        assertEquals(mapOf(10 to "base"), eff.groups)

        val a = AccessRules.resolve(user(3), g)
        assertEquals(listOf("base via top"), a.permissionSources[Permission.PROXY_USE])
        assertEquals(listOf("top"), a.permissionSources[Permission.STATS_VIEW_OWN])
        assertEquals(setOf(10), a.allowedGroups)
    }

    @Test fun `cycles are detected, including self-inheritance`() {
        val g = graph(
            RoleNode(1, "a"), RoleNode(2, "b", parents = listOf(1)), RoleNode(3, "c", parents = listOf(2)),
        )
        assertTrue(AccessRules.wouldCycle(1, listOf(3), g))
        assertTrue(AccessRules.wouldCycle(1, listOf(1), g))
        assertFalse(AccessRules.wouldCycle(3, listOf(1), g))
        // a cycle that slipped into the data never loops the resolver
        val cyclic = graph(RoleNode(1, "a", parents = listOf(2), permissions = listOf("PROXY_USE")), RoleNode(2, "b", parents = listOf(1)))
        assertEquals(setOf(Permission.PROXY_USE), AccessRules.roleEffective(2, cyclic).permissions.keys)
    }

    @Test fun `permissions and groups are the union of roles and individual grants`() {
        val g = graph(
            RoleNode(1, "r1", permissions = listOf("PROXY_USE"), groups = listOf(10)),
            RoleNode(2, "r2", permissions = listOf("CHAT_USE", "PROXY_USE"), groups = listOf(11)),
        )
        val a = AccessRules.resolve(user(1, 2, extra = setOf(Permission.ROUTING_USE), groups = setOf(12)), g)
        assertEquals(setOf(Permission.PROXY_USE, Permission.CHAT_USE, Permission.ROUTING_USE), a.permissions)
        assertEquals(listOf("individual"), a.permissionSources[Permission.ROUTING_USE])
        assertEquals(setOf("r1", "r2"), a.permissionSources[Permission.PROXY_USE]!!.toSet())
        assertEquals(setOf(10, 11, 12), a.allowedGroups)
        assertFalse(a.allowGlobal)
    }

    @Test fun `all-groups role and ADMIN lift the group scope, ADMIN implies everything`() {
        val g = graph(RoleNode(1, "wide", allGroups = true), RoleNode(2, "boss", permissions = listOf("ADMIN")))
        assertNull(AccessRules.resolve(user(1), g).allowedGroups)
        val admin = AccessRules.resolve(user(2), g)
        assertEquals(Permission.entries.toSet(), admin.permissions)
        assertNull(admin.allowedGroups)
        assertTrue(admin.allowGlobal)
        assertNull(AccessRules.resolve(user(extra = setOf(Permission.ADMIN)), g).allowedGroups)
    }

    @Test fun `a disabled user has no permissions`() {
        val g = graph(RoleNode(1, "boss", permissions = listOf("ADMIN")))
        assertTrue(AccessRules.resolve(user(1, enabled = false), g).permissions.isEmpty())
    }

    @Test fun `limits - individual beats highest-ranked role, which beats lower roles, parents fill in`() {
        val g = graph(
            RoleNode(1, "parent", rank = 1, dailyCostLimit = 3.0, dailyChatCostLimit = 9.0),
            RoleNode(2, "senior", rank = 50, parents = listOf(1), dailyRoutingCostLimit = 20.0),
            RoleNode(3, "junior", rank = 10, dailyCostLimit = 1.0, dailyRoutingCostLimit = 2.0),
        )
        val a = AccessRules.resolve(user(3, 2), g)
        // senior outranks junior; senior has no own proxy limit, its nearest parent's applies
        assertEquals(LimitGrant(3.0, "role", "parent", "senior"), a.limits[LimitKind.PROXY])
        assertEquals(LimitGrant(20.0, "role", "senior", null), a.limits[LimitKind.ROUTING])
        assertEquals(9.0, a.limit(LimitKind.CHAT))
        assertEquals(listOf("senior", "junior"), a.roles.map { it.name })

        val own = AccessRules.resolve(user(3, 2, limits = mapOf(LimitKind.PROXY to 7.0)), g)
        assertEquals(LimitGrant(7.0, "user"), own.limits[LimitKind.PROXY])

        // a higher role without any value lets a lower role's apply
        val g2 = graph(RoleNode(1, "admin", rank = 100), RoleNode(2, "user", rank = 10, dailyCostLimit = 5.0))
        assertEquals(5.0, AccessRules.resolve(user(1, 2), g2).limit(LimitKind.PROXY))
        // nothing anywhere = unlimited
        assertEquals(LimitGrant.NONE, AccessRules.resolve(user(1), g2).limits[LimitKind.PROXY])
    }

    @Test fun `total limit - user beats role rank, which beats lower roles, inherited from parents`() {
        val g = graph(
            RoleNode(1, "base", rank = 1, dailyTotalCostLimit = 30.0),
            RoleNode(2, "senior", rank = 50, parents = listOf(1), dailyCostLimit = 4.0),
            RoleNode(3, "junior", rank = 10, dailyTotalCostLimit = 5.0),
            RoleNode(4, "top", rank = 90),
        )
        // senior outranks junior and has no own total: its parent's applies
        assertEquals(LimitGrant(30.0, "role", "base", "senior"), AccessRules.resolve(user(3, 2), g).limits[LimitKind.TOTAL])
        // a higher role without any value does not make the user unlimited
        assertEquals(LimitGrant(5.0, "role", "junior", null), AccessRules.resolve(user(4, 3), g).limits[LimitKind.TOTAL])
        // the user's own value wins over every role
        assertEquals(LimitGrant(2.0, "user"),
            AccessRules.resolve(user(3, 2, limits = mapOf(LimitKind.TOTAL to 2.0)), g).limits[LimitKind.TOTAL])
        // independent of the per-source kinds
        val a = AccessRules.resolve(user(2), g)
        assertEquals(4.0, a.limit(LimitKind.PROXY)); assertEquals(30.0, a.limit(LimitKind.TOTAL))
        assertEquals(LimitGrant.NONE, AccessRules.resolve(user(4), g).limits[LimitKind.TOTAL])
    }

    @Test fun `nearest parent wins, and at equal distance the higher rank`() {
        val g = graph(
            RoleNode(1, "far", rank = 99, dailyCostLimit = 100.0),
            RoleNode(2, "nearLow", rank = 1, dailyCostLimit = 1.0, parents = listOf(1)),
            RoleNode(3, "nearHigh", rank = 5, dailyCostLimit = 2.0),
            RoleNode(4, "child", parents = listOf(2, 3)),
        )
        assertEquals(2.0 to "nearHigh", AccessRules.roleEffective(4, g).limits[LimitKind.PROXY])
    }

    @Test fun `every permission has a catalogue entry`() {
        assertEquals(Permission.entries.map { it.name }.toSet(), PermissionCatalog.entries.map { it.name }.toSet())
        assertTrue(PermissionCatalog.entries.all { it.category in PermissionCatalog.CATEGORIES && it.label.isNotBlank() && it.description.isNotBlank() })
    }
}
