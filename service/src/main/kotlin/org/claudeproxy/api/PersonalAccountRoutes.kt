package org.claudeproxy.api

import io.ktor.http.HttpStatusCode
import io.ktor.server.application.ApplicationCall
import io.ktor.server.response.respond
import io.ktor.server.routing.Route
import io.ktor.server.routing.get
import io.ktor.server.routing.post
import kotlinx.serialization.Serializable
import org.claudeproxy.accounts.AccountPool
import org.claudeproxy.accounts.AccountRepo
import org.claudeproxy.accounts.LimitProbe
import org.claudeproxy.auth.ForbiddenException
import org.claudeproxy.repo.UserAuth
import org.claudeproxy.auth.requireUser
import org.claudeproxy.db.Users
import org.claudeproxy.model.AccountDto
import org.claudeproxy.model.Permission
import org.claudeproxy.repo.Totals
import org.claudeproxy.repo.UsageRepo
import org.jetbrains.exposed.sql.SqlExpressionBuilder.inList
import org.jetbrains.exposed.sql.selectAll
import org.jetbrains.exposed.sql.transactions.transaction
import java.time.Instant

@Serializable
data class PersonalAccountsDto(val accounts: List<AccountDto>)

/** Oversight of other users' accounts: user managers, and whoever holds ADMIN outright. */
internal fun ApplicationCall.requireAccountOversight(): UserAuth {
    val user = requireUser()
    if (Permission.USERS_MANAGE !in user.permissions && Permission.ADMIN !in user.permissions) {
        throw ForbiddenException("Missing permission ${Permission.USERS_MANAGE.name}")
    }
    return user
}

/** Every personal account with its owner's name, for the admin "User accounts" table. */
internal suspend fun allPersonalAccounts(pool: AccountPool): PersonalAccountsDto {
    val runtimes = pool.snapshot().filter { it.ownerId != null }
    val ownerIds = runtimes.mapNotNull { it.ownerId }.toSet()
    val names = if (ownerIds.isEmpty()) emptyMap() else transaction {
        Users.selectAll().where { Users.id inList ownerIds }.associate { it[Users.id] to it[Users.username] }
    }
    val perAcc = UsageRepo.totalsForAccounts(runtimes.map { it.id }.toSet())
    val createdAt = AccountRepo.createdAtMap()
    val accounts = runtimes.map { rt ->
        rt.toDto(createdAt[rt.id]?.toString() ?: Instant.now().toString(), perAcc[rt.id] ?: Totals())
            .copy(ownerName = names[rt.ownerId])
    }.sortedWith(compareBy<AccountDto>({ it.ownerName?.lowercase() ?: "" }, { it.priority }, { it.id }))
    return PersonalAccountsDto(accounts)
}

/**
 * Admin view of personal accounts across users. Listing only; every write still goes through the
 * per-user `/users/{id}/accounts/…` routes, so ownership is checked in exactly one place. These
 * accounts stay out of the global pool figures — the listing is a table, not a stat.
 */
internal fun Route.personalAccountRoutes(pool: AccountPool, probe: LimitProbe) {
    get("/personal-accounts") {
        call.requireAccountOversight()
        call.respond(allPersonalAccounts(pool))
    }
    post("/users/{id}/accounts/{aid}/refresh-limits") {
        call.requireAccountOversight()
        val uid = call.parameters["id"]?.toIntOrNull()
        val aid = call.parameters["aid"]?.toIntOrNull()
        if (uid == null || aid == null) return@post call.respond(HttpStatusCode.BadRequest, MessageResponse("bad id"))
        if (!AccountRepo.isOwnedBy(aid, uid)) return@post call.respond(HttpStatusCode.NotFound, MessageResponse("not found"))
        probe.probe(aid)
        call.respond(allPersonalAccounts(pool))
    }
}
