package org.claudeproxy.chat

import org.claudeproxy.access.AccessRules
import org.claudeproxy.access.RoleNode
import org.claudeproxy.access.UserGrants
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertNull

/** The chat must hand the pool the same group scope as the other datapaths. */
class ChatScopeTest {

    @Test fun `an admin keeps every group`() {
        val g = mapOf(1 to RoleNode(1, "admin", permissions = listOf("ADMIN")))
        assertNull(groupScopeOf(AccessRules.resolve(UserGrants(1, true, listOf(1), emptySet(), emptySet(), emptyMap()), g)))
    }

    @Test fun `explicit groups pass through and an unknown user gets none`() {
        val a = AccessRules.resolve(UserGrants(1, true, emptyList(), emptySet(), setOf(7), emptyMap()), emptyMap())
        assertEquals(setOf(7), groupScopeOf(a))
        assertEquals(emptySet(), groupScopeOf(null))
    }
}
