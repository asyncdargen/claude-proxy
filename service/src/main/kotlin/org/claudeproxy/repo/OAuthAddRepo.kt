package org.claudeproxy.repo

import org.claudeproxy.db.OAuthAddSessions
import org.jetbrains.exposed.sql.SqlExpressionBuilder.eq
import org.jetbrains.exposed.sql.SqlExpressionBuilder.less
import org.jetbrains.exposed.sql.deleteWhere
import org.jetbrains.exposed.sql.insert
import org.jetbrains.exposed.sql.selectAll
import org.jetbrains.exposed.sql.transactions.transaction
import java.time.Instant

object OAuthAddRepo {
    private val oauthState = Regex("^[A-Za-z0-9_-]{32}$")

    fun create(state: String, verifier: String, createdBy: Int, accountId: Int? = null, ttlSeconds: Long = 900) = transaction {
        OAuthAddSessions.insert {
            it[id] = sessionId(state, accountId)
            it[pkceVerifier] = verifier
            it[OAuthAddSessions.createdBy] = createdBy
            it[expiresAt] = Instant.now().plusSeconds(ttlSeconds)
        }
    }

    /** Returns the verifier for the same caller and target, consuming the state only once. */
    fun consume(state: String, createdBy: Int, accountId: Int? = null): String? = transaction {
        if (!oauthState.matches(state)) return@transaction null
        val sessionId = sessionId(state, accountId)
        val row = OAuthAddSessions.selectAll().where { OAuthAddSessions.id eq sessionId }.firstOrNull()
            ?: return@transaction null
        if (row[OAuthAddSessions.createdBy] != createdBy) return@transaction null
        if (OAuthAddSessions.deleteWhere { id eq sessionId } == 0) return@transaction null
        if (row[OAuthAddSessions.expiresAt].isBefore(Instant.now())) return@transaction null
        row[OAuthAddSessions.pkceVerifier]
    }

    // Namespace account-specific transactions in the existing table. Public states never contain ':'.
    private fun sessionId(state: String, accountId: Int?): String =
        if (accountId == null) state else "reauth:$accountId:$state"

    fun purgeExpired() = transaction {
        OAuthAddSessions.deleteWhere { expiresAt less Instant.now() }
    }
}
