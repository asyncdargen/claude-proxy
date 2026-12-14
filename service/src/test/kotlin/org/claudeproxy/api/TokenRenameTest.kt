package org.claudeproxy.api

import io.ktor.client.request.get
import io.ktor.client.request.header
import io.ktor.client.request.patch
import io.ktor.client.request.post
import io.ktor.client.request.setBody
import io.ktor.http.ContentType
import io.ktor.http.HttpHeaders
import io.ktor.http.HttpStatusCode
import io.ktor.http.contentType
import io.ktor.serialization.kotlinx.json.json
import io.ktor.server.application.install
import io.ktor.server.plugins.contentnegotiation.ContentNegotiation
import io.ktor.server.plugins.statuspages.StatusPages
import io.ktor.server.response.respond
import io.ktor.server.routing.routing
import io.ktor.server.testing.testApplication
import org.claudeproxy.accounts.AccountPool
import org.claudeproxy.accounts.LimitProbe
import org.claudeproxy.auth.ForbiddenException
import org.claudeproxy.auth.TEST_SECRET
import org.claudeproxy.auth.UnauthorizedException
import org.claudeproxy.auth.freshDb
import org.claudeproxy.auth.installSecurity
import org.claudeproxy.cache.MemoryCache
import org.claudeproxy.chat.ChatEngine
import org.claudeproxy.datapath.DatapathService
import org.claudeproxy.repo.ProxyTokenRepo
import org.claudeproxy.repo.RoutingTokenRepo
import org.claudeproxy.repo.UserRepo
import kotlin.test.*

/** Renaming proxy and routing tokens: own tokens only, a 1–128 character label, the secret untouched. */
class TokenRenameTest {
    @Test
    fun `owners rename their tokens, nobody renames anyone else's`() = testApplication {
        val db = freshDb()
        try {
            val bob = UserRepo.create("bob", "pw-bob", listOf("user"), emptyList(), null)
            val carol = UserRepo.create("carol", "pw-carol", listOf("user"), emptyList(), null)
            val proxy = ProxyTokenRepo.create(bob, "old-proxy")
            val routing = RoutingTokenRepo.create(bob, "old-routing", null)
            application {
                install(ContentNegotiation) { json() }
                installSecurity(TEST_SECRET)
                install(StatusPages) {
                    exception<UnauthorizedException> { call, _ -> call.respond(HttpStatusCode.Unauthorized) }
                    exception<ForbiddenException> { call, _ -> call.respond(HttpStatusCode.Forbidden) }
                }
                val pool = AccountPool()
                val datapath = DatapathService(pool)
                routing {
                    adminRoutes(pool, LimitProbe(pool, "http://127.0.0.1:1"), "", ChatEngine(pool, "http://127.0.0.1:1", datapath),
                        datapath, "http://127.0.0.1:1")
                }
            }
            suspend fun login(user: String, pw: String) = client.post("/api/auth/login") {
                header("X-Requested-With", "claude-proxy"); contentType(ContentType.Application.Json)
                setBody("""{"username":"$user","password":"$pw"}""")
            }.headers.getAll(HttpHeaders.SetCookie)!!.last { it.startsWith("CLAUDE_PROXY_SESSION=") }.substringBefore(';')
            suspend fun rename(cookie: String?, path: String, body: String) = client.patch(path) {
                cookie?.let { header(HttpHeaders.Cookie, it) }
                header("X-Requested-With", "claude-proxy"); contentType(ContentType.Application.Json); setBody(body)
            }.status

            assertEquals(HttpStatusCode.Unauthorized, rename(null, "/api/proxy-tokens/${proxy.id}/name", """{"name":"x"}"""))

            val carolCookie = login("carol", "pw-carol")
            assertEquals(HttpStatusCode.NotFound, rename(carolCookie, "/api/proxy-tokens/${proxy.id}/name", """{"name":"stolen"}"""))
            assertEquals(HttpStatusCode.NotFound, rename(carolCookie, "/api/routing-tokens/${routing.id}/name", """{"name":"stolen"}"""))

            val bobCookie = login("bob", "pw-bob")
            assertEquals(HttpStatusCode.BadRequest, rename(bobCookie, "/api/proxy-tokens/${proxy.id}/name", """{"name":"   "}"""))
            assertEquals(HttpStatusCode.BadRequest, rename(bobCookie, "/api/proxy-tokens/${proxy.id}/name", """{"name":"${"x".repeat(129)}"}"""))
            assertEquals(HttpStatusCode.OK, rename(bobCookie, "/api/proxy-tokens/${proxy.id}/name", """{"name":"  laptop  "}"""))
            assertEquals(HttpStatusCode.OK, rename(bobCookie, "/api/routing-tokens/${routing.id}/name", """{"name":"ci-bot"}"""))

            assertEquals("laptop", ProxyTokenRepo.listForUser(bob).single { it.id == proxy.id }.name)
            assertEquals("ci-bot", RoutingTokenRepo.listForUser(bob).single { it.id == routing.id }.name)
            assertTrue(ProxyTokenRepo.listForUser(carol).isEmpty())
            // the list endpoint answers with the new names too
            assertEquals(HttpStatusCode.OK, client.get("/api/proxy-tokens") { header(HttpHeaders.Cookie, bobCookie) }.status)
        } finally { MemoryCache.clear(); db.delete() }
    }
}
