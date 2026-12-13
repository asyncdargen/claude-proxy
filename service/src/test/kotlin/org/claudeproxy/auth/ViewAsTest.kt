package org.claudeproxy.auth

import io.ktor.client.HttpClient
import io.ktor.client.request.HttpRequestBuilder
import io.ktor.client.request.delete
import io.ktor.client.request.get
import io.ktor.client.request.header
import io.ktor.client.request.patch
import io.ktor.client.request.post
import io.ktor.client.request.setBody
import io.ktor.client.statement.HttpResponse
import io.ktor.client.statement.bodyAsText
import io.ktor.http.ContentType
import io.ktor.http.HttpHeaders
import io.ktor.http.HttpStatusCode
import io.ktor.http.contentType
import io.ktor.http.decodeURLQueryComponent
import io.ktor.http.encodeURLQueryComponent
import io.ktor.serialization.kotlinx.json.json
import io.ktor.server.application.install
import io.ktor.server.plugins.contentnegotiation.ContentNegotiation
import io.ktor.server.plugins.statuspages.StatusPages
import io.ktor.server.response.respond
import io.ktor.server.routing.routing
import io.ktor.server.testing.ApplicationTestBuilder
import io.ktor.server.testing.testApplication
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.int
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import org.claudeproxy.accounts.AccountPool
import org.claudeproxy.accounts.LimitProbe
import org.claudeproxy.api.adminRoutes
import org.claudeproxy.cache.MemoryCache
import org.claudeproxy.chat.ChatEngine
import org.claudeproxy.datapath.DatapathService
import org.claudeproxy.repo.ProxyTokenRepo
import org.claudeproxy.repo.RoutingTokenRepo
import org.claudeproxy.repo.UserRepo
import java.io.File
import kotlin.test.*

/** Admin "view as user": signed into the session cookie, read-only, ends with the admin's session or rights. */
class ViewAsTest {
    private lateinit var dbFile: File
    private var bob = 0
    private val admin = 1

    @BeforeTest
    fun setup() {
        dbFile = freshDb()
        bob = UserRepo.create("bob", "pw-bob", listOf("user"), emptyList(), null)
    }

    @AfterTest
    fun cleanup() { MemoryCache.clear(); dbFile.delete() }

    /** A browser tab: keeps the session cookie by hand, so tests can copy, replay and tamper with it. */
    private class Tab(val client: HttpClient) {
        var cookie: String? = null
        private fun HttpRequestBuilder.auth() {
            cookie?.let { header(HttpHeaders.Cookie, it) }
            header("X-Requested-With", "claude-proxy")
        }
        private fun keep(r: HttpResponse) = r.also { res ->
            res.headers.getAll(HttpHeaders.SetCookie)?.lastOrNull { it.startsWith("CLAUDE_PROXY_SESSION=") }?.let {
                cookie = it.substringBefore(';').takeIf { c -> c != "CLAUDE_PROXY_SESSION=" }
            }
        }
        suspend fun get(path: String) = keep(client.get(path) { auth() })
        suspend fun post(path: String, json: String? = null, xhr: Boolean = true) = keep(client.post(path) {
            cookie?.let { header(HttpHeaders.Cookie, it) }
            if (xhr) header("X-Requested-With", "claude-proxy")
            if (json != null) { contentType(ContentType.Application.Json); setBody(json) }
        })
        suspend fun patch(path: String, json: String) = keep(client.patch(path) { auth(); contentType(ContentType.Application.Json); setBody(json) })
        suspend fun delete(path: String) = keep(client.delete(path) { auth() })
        suspend fun login(user: String, pw: String) = post("/api/auth/login", """{"username":"$user","password":"$pw"}""")
            .also { assertEquals(HttpStatusCode.OK, it.status, it.bodyAsText()) }
        suspend fun me() = get("/api/auth/me").let { it.status to it.bodyAsText().let { b -> runCatching { Json.parseToJsonElement(b).jsonObject }.getOrNull() } }
    }

    private fun scenario(block: suspend ApplicationTestBuilder.(Tab) -> Unit) = testApplication {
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
        block(Tab(client))
    }

    private suspend fun Tab.startViewingBob() {
        assertEquals(HttpStatusCode.OK, post("/api/admin/view-as/$bob").status)
        val (status, me) = me()
        assertEquals(HttpStatusCode.OK, status)
        assertEquals(bob, me!!["id"]!!.jsonPrimitive.int)
    }

    @Test
    fun `admin starts viewing as a user and me reports both identities`() = scenario { tab ->
        tab.login("admin", "admin")
        // body-less write: the CSRF header is required
        assertEquals(HttpStatusCode.Forbidden, tab.post("/api/admin/view-as/$bob", xhr = false).status)
        assertEquals(HttpStatusCode.Forbidden, tab.client.post("/api/admin/view-as/$bob") {
            header(HttpHeaders.Cookie, tab.cookie!!); header("X-Requested-With", "x"); header("Origin", "https://evil.example")
        }.status)
        tab.startViewingBob()
        val me = tab.me().second!!
        assertEquals("bob", me["username"]!!.jsonPrimitive.content)
        assertEquals(bob, me["impersonating"]!!.jsonObject["id"]!!.jsonPrimitive.int)
        assertEquals(admin, me["realUser"]!!.jsonObject["id"]!!.jsonPrimitive.int)
        // a reload keeps it: the next request with the same cookie is still bob
        assertEquals(bob, tab.me().second!!["id"]!!.jsonPrimitive.int)
    }

    @Test
    fun `non-admin cannot view as, and admins cannot target themselves or other admins`() = scenario { tab ->
        val carol = UserRepo.create("carol", "pw", listOf("user"), emptyList(), null)
        val boss = UserRepo.create("boss", "pw", listOf("admin"), emptyList(), null)
        tab.login("bob", "pw-bob")
        assertEquals(HttpStatusCode.Forbidden, tab.post("/api/admin/view-as/$carol").status)
        assertEquals(HttpStatusCode.Forbidden, tab.get("/api/admin/view-as/candidates").status)
        assertEquals(JsonNull, tab.me().second!!["impersonating"])

        tab.login("admin", "admin")
        assertEquals(HttpStatusCode.BadRequest, tab.post("/api/admin/view-as/$admin").status)
        assertEquals(HttpStatusCode.BadRequest, tab.post("/api/admin/view-as/$boss").status)
        assertEquals(HttpStatusCode.NotFound, tab.post("/api/admin/view-as/9999").status)
        val candidates = tab.get("/api/admin/view-as/candidates").bodyAsText()
        assertTrue("\"bob\"" in candidates && "\"carol\"" in candidates, candidates)
        assertFalse("\"boss\"" in candidates || "\"admin\"" in candidates, candidates)
    }

    @Test
    fun `impersonated session has the target's permissions and is read-only`() = scenario { tab ->
        tab.login("admin", "admin")
        assertEquals(HttpStatusCode.OK, tab.get("/api/users").status)
        tab.startViewingBob()
        // admin-only reads now answer as bob would
        assertEquals(HttpStatusCode.Forbidden, tab.get("/api/users").status)
        assertEquals(HttpStatusCode.Forbidden, tab.get("/api/accounts").status)
        // bob's own data reads fine
        assertEquals(HttpStatusCode.OK, tab.get("/api/proxy-tokens").status)

        // credentials and tokens cannot be touched on the target's behalf
        assertEquals(HttpStatusCode.Forbidden, tab.patch("/api/account", """{"currentPassword":"pw-bob","password":"hijacked"}""").status)
        assertEquals(HttpStatusCode.Forbidden, tab.patch("/api/account", """{"currentPassword":"pw-bob","username":"mallory"}""").status)
        assertEquals(HttpStatusCode.Forbidden, tab.post("/api/proxy-tokens", """{"name":"x"}""").status)
        assertEquals(HttpStatusCode.Forbidden, tab.post("/api/routing-tokens", """{"name":"x"}""").status)
        val existing = ProxyTokenRepo.create(bob, "laptop")
        assertEquals(HttpStatusCode.Forbidden, tab.delete("/api/proxy-tokens/${existing.id}").status)
        assertEquals(HttpStatusCode.Forbidden, tab.post("/api/my/accounts", """{"name":"x","type":"API_KEY","apiKey":"sk"}""").status)
        // nor can the admin's own powers be used while viewing as bob
        assertEquals(HttpStatusCode.Forbidden, tab.post("/api/users", """{"username":"z","password":"z","roles":[],"allowedGroups":[]}""").status)

        assertEquals(1, ProxyTokenRepo.listForUser(bob).size)
        assertTrue(RoutingTokenRepo.listForUser(bob).isEmpty())
        assertNotNull(UserRepo.authenticate("bob", "pw-bob"))
        assertEquals("bob", UserRepo.get(bob)!!.username)
    }

    @Test
    fun `stop returns the admin to themselves`() = scenario { tab ->
        tab.login("admin", "admin")
        tab.startViewingBob()
        assertEquals(HttpStatusCode.Forbidden, tab.post("/api/admin/view-as", xhr = false).status)
        assertEquals(HttpStatusCode.OK, tab.delete("/api/admin/view-as").status)
        val me = tab.me().second!!
        assertEquals(admin, me["id"]!!.jsonPrimitive.int)
        assertEquals(JsonNull, me["impersonating"])
        assertEquals(HttpStatusCode.OK, tab.get("/api/users").status)
        // POST works as well, and switching straight to another user is fine for an admin
        tab.startViewingBob()
        assertEquals(HttpStatusCode.OK, tab.post("/api/admin/view-as").status)
        assertEquals(admin, tab.me().second!!["id"]!!.jsonPrimitive.int)
    }

    @Test
    fun `tampered cookie is rejected`() = scenario { tab ->
        tab.login("admin", "admin")
        tab.startViewingBob()
        val good = tab.cookie!!
        val last = good.last()
        tab.cookie = good.dropLast(1) + (if (last == '0') '1' else '0')
        assertEquals(HttpStatusCode.Unauthorized, tab.me().first)
        // swapping the target id in the payload breaks the signature too
        val value = good.substringAfter('=').decodeURLQueryComponent()
        assertTrue(Regex("actAs\\W+$bob").containsMatchIn(value), value)
        val forged = value.replace(Regex("(actAs\\W+)$bob"), "$19")
        tab.cookie = "CLAUDE_PROXY_SESSION=" + forged.encodeURLQueryComponent()
        assertEquals(HttpStatusCode.Unauthorized, tab.me().first)
        // and a session without the signature at all is not accepted either
        tab.cookie = "CLAUDE_PROXY_SESSION=" + value.substringBeforeLast('/').encodeURLQueryComponent()
        assertEquals(HttpStatusCode.Unauthorized, tab.me().first)
    }

    @Test
    fun `revoking the admin's session generation ends the impersonation`() = scenario { tab ->
        tab.login("admin", "admin")
        tab.startViewingBob()
        UserRepo.revokeSessions(admin, UserRepo.findAuth(admin)!!.sessionVersion)
        assertEquals(HttpStatusCode.Unauthorized, tab.me().first)
        assertEquals(HttpStatusCode.Unauthorized, tab.get("/api/proxy-tokens").status)
    }

    @Test
    fun `logout while viewing as ends the whole admin session`() = scenario { tab ->
        tab.login("admin", "admin")
        tab.startViewingBob()
        val copy = tab.cookie!!
        assertEquals(HttpStatusCode.OK, tab.post("/api/auth/logout").status)
        tab.cookie = copy
        assertEquals(HttpStatusCode.Unauthorized, tab.me().first)
        // bob's own sessions are untouched
        val bobTab = Tab(tab.client)
        bobTab.login("bob", "pw-bob")
        assertEquals(HttpStatusCode.OK, bobTab.me().first)
    }

    @Test
    fun `disabled target or a demoted admin ends the impersonation`() = scenario { tab ->
        tab.login("admin", "admin")
        tab.startViewingBob()
        UserRepo.update(bob, null, false, null, null, null, false)
        var me = tab.me().second!!
        assertEquals(admin, me["id"]!!.jsonPrimitive.int)
        assertEquals(JsonNull, me["impersonating"])
        // re-enabling does not bring it back: it was dropped from the cookie
        UserRepo.update(bob, null, true, null, null, null, false)
        assertEquals(admin, tab.me().second!!["id"]!!.jsonPrimitive.int)

        // an admin who loses ADMIN mid-impersonation is back to their own (now lesser) rights
        val ops = UserRepo.create("ops", "pw-ops", listOf("admin"), emptyList(), null)
        val opsTab = Tab(tab.client)
        opsTab.login("ops", "pw-ops")
        opsTab.startViewingBob()
        UserRepo.update(ops, null, true, listOf("user"), null, null, false)
        me = opsTab.me().second!!
        assertEquals(ops, me["id"]!!.jsonPrimitive.int)
        assertEquals(JsonNull, me["impersonating"])
    }
}
