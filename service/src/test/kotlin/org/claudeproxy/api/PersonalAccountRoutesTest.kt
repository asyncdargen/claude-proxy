package org.claudeproxy.api

import io.ktor.client.plugins.cookies.HttpCookies
import io.ktor.client.request.get
import io.ktor.client.request.post
import io.ktor.client.request.setBody
import io.ktor.client.statement.bodyAsText
import io.ktor.http.ContentType
import io.ktor.http.HttpStatusCode
import io.ktor.http.contentType
import io.ktor.serialization.kotlinx.json.json
import io.ktor.server.application.install
import io.ktor.server.plugins.contentnegotiation.ContentNegotiation
import io.ktor.server.plugins.statuspages.StatusPages
import io.ktor.server.response.respond
import io.ktor.server.routing.routing
import io.ktor.server.testing.testApplication
import kotlinx.coroutines.runBlocking
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.int
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import org.claudeproxy.accounts.AccountPool
import org.claudeproxy.accounts.AccountRepo
import org.claudeproxy.accounts.AccountSecret
import org.claudeproxy.accounts.LimitProbe
import org.claudeproxy.auth.ForbiddenException
import org.claudeproxy.auth.TEST_SECRET
import org.claudeproxy.auth.UnauthorizedException
import org.claudeproxy.auth.freshDb
import org.claudeproxy.auth.installSecurity
import org.claudeproxy.cache.MemoryCache
import org.claudeproxy.chat.ChatEngine
import org.claudeproxy.datapath.DatapathService
import org.claudeproxy.model.AccountKind
import org.claudeproxy.model.AccountType
import org.claudeproxy.model.LimitState
import org.claudeproxy.model.WindowKind
import org.claudeproxy.model.WindowLimit
import org.claudeproxy.repo.BilledUsage
import org.claudeproxy.repo.RoleRepo
import org.claudeproxy.repo.UsageRepo
import org.claudeproxy.repo.UserRepo
import java.time.Instant
import kotlin.test.*

/** The admin "User accounts" listing: who may see it, what it holds, and that it stays out of the pool stats. */
class PersonalAccountRoutesTest {
    private fun account(name: String, owner: Int?, type: AccountType = AccountType.OAUTH) = AccountRepo.create(
        name = name, type = type, groupId = null, priority = 10, threshold = 0.9, kind = AccountKind.PRO,
        secret = AccountSecret(accessToken = "upstream-secret", apiKey = if (type == AccountType.API_KEY) "sk-test" else null),
        createdBy = null, ownerId = owner)

    @Test
    fun `only user managers and admins list every personal account, with owners and freshness`() {
        val db = freshDb()
        try {
            val alice = UserRepo.create("alice", "pw", listOf("user"), emptyList(), null)
            val bob = UserRepo.create("bob", "pw", listOf("user"), emptyList(), null)
            RoleRepo.create("admin-only", listOf("ADMIN"))
            RoleRepo.create("users-only", listOf("USERS_MANAGE"))
            UserRepo.create("root", "pw", listOf("admin-only"), emptyList(), null)
            UserRepo.create("hr", "pw", listOf("users-only"), emptyList(), null)
            val aliceAcc = account("alice-sub", alice)
            val bobAcc = account("bob-key", bob, AccountType.API_KEY)
            val shared = account("shared-sub", null)
            val pool = AccountPool()
            val seen = Instant.now().minusSeconds(120)
            runBlocking {
                pool.reload()
                pool.updateLimit(aliceAcc, LimitState(windows = mapOf(WindowKind.WEEKLY to WindowLimit(utilization = 0.3, updatedAt = seen)), updatedAt = seen))
            }
            testApplication {
                application {
                    install(ContentNegotiation) { json() }
                    install(StatusPages) {
                        exception<ForbiddenException> { call, _ -> call.respond(HttpStatusCode.Forbidden) }
                        exception<UnauthorizedException> { call, _ -> call.respond(HttpStatusCode.Unauthorized) }
                    }
                    installSecurity(TEST_SECRET)
                    val datapath = DatapathService(pool)
                    routing {
                        adminRoutes(pool, LimitProbe(pool, "http://127.0.0.1:1"), "", ChatEngine(pool, "http://127.0.0.1:1", datapath),
                            datapath, "http://127.0.0.1:1")
                    }
                }
                suspend fun as_(user: String): io.ktor.client.HttpClient {
                    val c = createClient { install(HttpCookies) }
                    val pw = if (user == "admin") "admin" else "pw"
                    val r = c.post("/api/auth/login") { contentType(ContentType.Application.Json); setBody("""{"username":"$user","password":"$pw"}""") }
                    assertEquals(HttpStatusCode.OK, r.status, r.bodyAsText())
                    return c
                }

                assertEquals(HttpStatusCode.Unauthorized, client.get("/api/personal-accounts").status)
                assertEquals(HttpStatusCode.Forbidden, as_("alice").get("/api/personal-accounts").status)

                for (who in listOf("admin", "root", "hr")) {
                    val r = as_(who).get("/api/personal-accounts")
                    assertEquals(HttpStatusCode.OK, r.status, who)
                    val rows = Json.parseToJsonElement(r.bodyAsText()).jsonObject["accounts"]!!.jsonArray.map { it.jsonObject }
                    assertEquals(listOf(aliceAcc, bobAcc), rows.map { it["id"]!!.jsonPrimitive.int }, who)
                    assertEquals(listOf("alice", "bob"), rows.map { it["ownerName"]!!.jsonPrimitive.content })
                    assertEquals(seen.toEpochMilli(), Instant.parse(rows[0]["limitsUpdatedAt"]!!.jsonPrimitive.content).toEpochMilli())
                    // an API key has no windows, hence nothing to be fresh about
                    assertTrue(rows[1]["limitsUpdatedAt"] == null || rows[1]["limitsUpdatedAt"].toString() == "null")
                }

                // the pool figures keep counting the shared pool only
                UsageRepo.record(aliceAcc, alice, BilledUsage(input = 500), 200, null)
                UsageRepo.record(shared, alice, BilledUsage(input = 17), 200, null)
                UsageRepo.record(shared, bob, BilledUsage(input = 25), 200, null, source = "routing")
                val global = Json.parseToJsonElement(as_("admin").get("/api/accounts").bodyAsText()).jsonObject
                assertEquals(2, global["totalRequests"]!!.jsonPrimitive.int)
                assertEquals(42, global["totalInputTokens"]!!.jsonPrimitive.int)
                assertEquals(42, global["accounts"]!!.jsonArray.single().jsonObject["totalInputTokens"]!!.jsonPrimitive.int)
                assertEquals(1, global["totalAccounts"]!!.jsonPrimitive.int)
                assertEquals(listOf(shared), global["accounts"]!!.jsonArray.map { it.jsonObject["id"]!!.jsonPrimitive.int })

                // per-account oversight refresh is owner-checked and gated the same way
                val admin = as_("admin")
                assertEquals(HttpStatusCode.NotFound, admin.post("/api/users/$bob/accounts/$aliceAcc/refresh-limits").status)
                assertEquals(HttpStatusCode.NotFound, admin.post("/api/users/$alice/accounts/$shared/refresh-limits").status)
                assertEquals(HttpStatusCode.OK, admin.post("/api/users/$alice/accounts/$aliceAcc/refresh-limits").status)
                assertEquals(HttpStatusCode.Forbidden, as_("bob").post("/api/users/$alice/accounts/$aliceAcc/refresh-limits").status)
            }
        } finally { MemoryCache.clear(); db.delete() }
    }
}
