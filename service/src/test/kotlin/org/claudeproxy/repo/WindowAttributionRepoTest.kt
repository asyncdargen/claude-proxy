package org.claudeproxy.repo

import org.claudeproxy.accounts.AccountRepo
import org.claudeproxy.accounts.AccountSecret
import org.claudeproxy.auth.freshDb
import org.claudeproxy.db.*
import org.claudeproxy.model.AccountType
import org.jetbrains.exposed.sql.*
import org.jetbrains.exposed.sql.statements.StatementContext
import org.jetbrains.exposed.sql.transactions.transaction
import java.time.Instant
import kotlin.test.*

class WindowAttributionRepoTest {
    @Test fun `persisted requests produce named attribution without limits in seven range queries regardless of account count`() {
        val file=freshDb()
        try {
            val t=Instant.parse("2026-10-15T00:00:00Z")
            val alice=UserRepo.create("alice","pw",listOf("user"),emptyList(),null)
            val bob=UserRepo.create("bob","pw",listOf("user"),emptyList(),null)
            val ids=(1..10).map { AccountRepo.create("shared-$it",AccountType.OAUTH,null,1,0.9,org.claudeproxy.model.AccountKind.PRO,AccountSecret(accessToken="test"),null) }
            val id=ids.first()
            // same id in both token namespaces: only bob's routing token is a service token
            val aliceProxy=ProxyTokenRepo.create(alice,"laptop").id
            val bobBot=RoutingTokenRepo.create(bob,"bot").id
            assertEquals(aliceProxy,bobBot)
            assertTrue(RoutingTokenRepo.setService(bobBot,bob,true))
            assertFalse(RoutingTokenRepo.setService(bobBot,alice,true))
            assertTrue(RoutingTokenRepo.listForUser(bob).single().service)
            transaction {
                for ((seconds,util) in listOf(0L to 0.2,60L to 0.6,120L to 0.8)) WindowSnapshots.insert {
                    it[accountId]=id; it[windowKind]="5h"; it[ts]=t.plusSeconds(seconds); it[utilization]=util
                }
                for ((seconds,user,cost) in listOf(Triple(20L,alice,1.0),Triple(40L,bob,3.0),Triple(90L,alice,0.0))) UsageEvents.insert {
                    it[accountId]=id; it[userId]=user; it[ts]=t.plusSeconds(seconds); it[UsageEvents.cost]=cost
                    it[inputTokens]=20
                    // The last row has the service token's namespace/ID but a different recorded owner.
                    if (user == bob || seconds == 90L) { it[sourceCol]="routing"; it[tokenId]=bobBot }
                    else { it[sourceCol]="proxy"; it[tokenId]=aliceProxy }
                }
            }
            val statements=mutableListOf<String>()
            val response=transaction {
                addLogger(object: SqlLogger {
                    override fun log(context: StatementContext, transaction: Transaction) { statements += context.statement.type.name }
                })
                WindowAttributionRepo.fetch(1,t.plusSeconds(180))
            }
            assertEquals(7,statements.count { it.startsWith("SELECT",ignoreCase=true) },statements.joinToString("\n"))
            assertEquals(10,response.accounts.size)
            val p=response.accounts.first().windows.single { it.kind == "5h" }.periods.single()
            assertTrue(p.estimatedBounds)
            assertEquals(0.8,p.total)
            val users=p.contributors.associateBy { it.username }
            assertEquals(0.3,users.getValue("alice").amount,1e-9)
            assertEquals(0.3,users.getValue("bot · bob").amount,1e-9)
            assertTrue(users.getValue("bot · bob").service)
            assertEquals(bob,users.getValue("bot · bob").userId)
            assertFalse("bob" in users)
            assertFalse(users.getValue("alice").service)
            assertEquals("tokens",users.getValue("alice").method)
            assertEquals(0.2,users.getValue("Unattributed").amount,1e-9)
            assertTrue(response.accounts.drop(1).all { it.windows.all { it.periods.isEmpty() } })

            assertTrue(RoutingTokenRepo.delete(bobBot,bob))
            val afterDelete = WindowAttributionRepo.fetch(1,t.plusSeconds(180))
                .accounts.first().windows.single { it.kind == "5h" }.periods.single()
            assertFalse(afterDelete.contributors.any { it.service })
            assertEquals(0.3,afterDelete.contributors.single { it.userId == bob }.amount,1e-9)
        } finally { file.delete() }
    }

    @Test fun `api keys are left out of window attribution entirely`() {
        val file=freshDb()
        try {
            val now=Instant.parse("2026-10-15T00:00:00Z")
            val id=AccountRepo.create("api-key",AccountType.API_KEY,null,1,0.9,org.claudeproxy.model.AccountKind.PRO,AccountSecret(apiKey="k"),null)
            AccountRepo.persistLimit(id,org.claudeproxy.model.LimitState(windows=mapOf(
                org.claudeproxy.model.WindowKind.FIVE_HOUR to org.claudeproxy.model.WindowLimit(remaining=10.0,limitTotal=100.0,
                    resetAt=now.plusSeconds(30),updatedAt=now.minusSeconds(5)))))
            val r=WindowAttributionRepo.fetch(1,now)
            // per-minute remaining/limit is not a quota window, and a key has no other kind
            assertTrue(r.accounts.isEmpty())
        } finally { file.delete() }
    }
}
