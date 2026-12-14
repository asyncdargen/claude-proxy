package org.claudeproxy.access

import org.claudeproxy.db.UserGroupAccess
import org.claudeproxy.db.UserPermissions
import org.claudeproxy.db.UserRoles
import org.claudeproxy.db.Users
import org.claudeproxy.model.Permission
import org.claudeproxy.repo.RoleRepo
import org.jetbrains.exposed.sql.selectAll
import org.jetbrains.exposed.sql.transactions.transaction

/**
 * The one place a user's permissions, account-group scope and daily limits are resolved — every
 * datapath, the session/view-as path and the admin UI read through here (rules in [AccessRules]).
 *
 * The user's own row and grants are read live on every call: authorization must not lag a
 * disable or a role change (a cached "still enabled" would race the cache eviction). Only the
 * role graph — shared by everyone, small, and changed rarely — comes from [MemoryCache] through
 * [RoleRepo.graph], evicted on every role write.
 */
object Access {

    fun of(userId: Int): EffectiveAccess? {
        val grants = grantsOf(userId) ?: return null
        return AccessRules.resolve(grants, RoleRepo.graph())
    }

    fun grantsOf(userId: Int): UserGrants? = transaction {
        val row = Users.selectAll().where { Users.id eq userId }.firstOrNull() ?: return@transaction null
        UserGrants(
            userId = userId,
            enabled = row[Users.enabled],
            roleIds = UserRoles.selectAll().where { UserRoles.userId eq userId }.map { it[UserRoles.roleId] },
            extraPermissions = UserPermissions.selectAll().where { UserPermissions.userId eq userId }
                .mapNotNull { Permission.fromString(it[UserPermissions.permission]) }.toSet(),
            extraGroups = UserGroupAccess.selectAll().where { UserGroupAccess.userId eq userId }
                .map { it[UserGroupAccess.groupId] }.toSet(),
            limits = mapOf(
                LimitKind.PROXY to row[Users.dailyCostLimit],
                LimitKind.ROUTING to row[Users.dailyRoutingCostLimit],
                LimitKind.CHAT to row[Users.dailyChatCostLimit],
                LimitKind.TOTAL to row[Users.dailyTotalCostLimit],
            ),
        )
    }
}
