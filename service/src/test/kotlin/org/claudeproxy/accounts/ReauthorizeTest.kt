package org.claudeproxy.accounts

import com.sun.net.httpserver.HttpExchange
import com.sun.net.httpserver.HttpServer
import io.ktor.client.HttpClient
import io.ktor.client.plugins.cookies.HttpCookies
import io.ktor.client.request.header
import io.ktor.client.request.post
import io.ktor.client.request.setBody
import io.ktor.client.statement.bodyAsText
import io.ktor.http.ContentType
import io.ktor.http.HttpStatusCode
import io.ktor.http.contentType
import io.ktor.serialization.kotlinx.json.json
import io.ktor.server.application.install
import io.ktor.server.plugins.contentnegotiation.ContentNegotiation
import io.ktor.server.routing.routing
import io.ktor.server.testing.ApplicationTestBuilder
import io.ktor.server.testing.testApplication
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.async
import kotlinx.coroutines.coroutineScope
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.withTimeout
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import org.claudeproxy.api.adminRoutes
import org.claudeproxy.auth.TEST_SECRET
import org.claudeproxy.auth.freshDb
import org.claudeproxy.auth.installSecurity
import org.claudeproxy.cache.MemoryCache
import org.claudeproxy.chat.ChatEngine
import org.claudeproxy.datapath.DatapathService
import org.claudeproxy.model.AccountHealth
import org.claudeproxy.model.AccountKind
import org.claudeproxy.model.AccountType
import org.claudeproxy.model.ProxyType
import org.claudeproxy.repo.UserRepo
import java.io.File
import java.net.InetSocketAddress
import java.util.concurrent.Executors
import kotlin.test.*

class ReauthorizeTest {
    private lateinit var db: File
    private val pool = AccountPool()
    private val uuid = "11111111-2222-3333-4444-555555555555"
    private val otherUuid = "66666666-7777-8888-9999-000000000000"
    private val old = AccountSecret(accessToken = "old-access", refreshToken = "old-refresh")
    private var aliasProps = emptyMap<String, String?>()
    private lateinit var server: HttpServer
    private val executor = Executors.newCachedThreadPool()
    private val upstream get() = "http://127.0.0.1:${server.address.port}"

    @BeforeTest fun setup() {
        db = freshDb()
        server = HttpServer.create(InetSocketAddress("127.0.0.1", 0), 0)
        server.executor = executor
        server.createContext("/v1/messages") { it.reply(200, "{}") }
        aliasProps = mapOf("OAUTH_TOKEN_URL" to "$upstream/token", "OAUTH_PROFILE_URL" to "$upstream/profile")
            .mapValues { (key, value) -> System.setProperty(key, value) }
        server.start()
    }

    @AfterTest fun cleanup() {
        server.stop(0)
        executor.shutdownNow()
        aliasProps.forEach { (key, value) -> if (value == null) System.clearProperty(key) else System.setProperty(key, value) }
        MemoryCache.clear()
        db.delete()
    }

    @Test fun `login swaps credentials for the same UUID and keeps the stored account configuration`() = testApplication {
        val proxy = AccountProxyUpdate(ProxyType.HTTP, "127.0.0.1", server.address.port, null, null)
        val id = account(uuid, proxy = proxy)
        AccountRepo.updateHealth(id, AccountHealth.REFRESH_FAILED)
        server.createContext("/token") { exchange ->
            // HTTP proxy requests use an absolute form. No network or provider account is needed.
            if (exchange.requestURI.isAbsolute) exchange.reply(200, tokenResponse(null)) else exchange.reply(400, "{}")
        }
        server.createContext("/profile") { exchange ->
            if (exchange.requestURI.isAbsolute && exchange.requestHeaders.getFirst("Authorization") == "Bearer new-access") {
                exchange.reply(200, profile(uuid))
            } else exchange.reply(403, "{}")
        }
        installAccountRoutes()
        val admin = login("admin", "admin")
        val path = "/api/accounts/$id/oauth"

        val result = admin.complete(path, admin.start(path))
        assertEquals(HttpStatusCode.OK, result.status, result.bodyAsText())

        val actual = AccountRepo.loadAll().single().first
        assertEquals("new-access", actual.secret.accessToken)
        assertEquals("new-refresh", actual.secret.refreshToken)
        assertEquals(uuid, actual.accountUuid)
        assertEquals(AccountHealth.OK, actual.health)
        assertEquals("claude", actual.name)
        assertEquals(1, actual.priority)
        assertEquals(0.99, actual.threshold)
        assertEquals(AccountKind.MAX, actual.kind)
        assertEquals(ProxyType.HTTP, actual.proxy?.type)
        assertEquals(actual.secret, pool.get(id)?.secret)
    }

    @Test fun `mismatch and missing new identity leave existing credentials intact`() = testApplication {
        val id = account(uuid)
        AccountRepo.updateHealth(id, AccountHealth.REFRESH_FAILED)
        server.createContext("/token") { exchange ->
            val body = exchange.requestBody.readBytes().decodeToString()
            exchange.reply(200, tokenResponse(if ("mismatch" in body) otherUuid else null))
        }
        server.createContext("/profile") { it.reply(403, "{}") }
        installAccountRoutes()
        val admin = login("admin", "admin")
        val path = "/api/accounts/$id/oauth"
        for (code in listOf("mismatch", "missing-uuid")) {
            val state = admin.start(path)
            assertEquals(HttpStatusCode.Conflict, admin.complete(path, state, code).status)
            assertEquals(HttpStatusCode.BadRequest, admin.complete(path, state, code).status)
            assertEquals(old, pool.get(id)?.secret)
            assertEquals(uuid, pool.get(id)?.accountUuid)
            assertEquals(AccountHealth.REFRESH_FAILED, pool.get(id)?.health)
        }
        assertEquals(old, AccountRepo.loadAll().single().first.secret)
    }

    @Test fun `personal legacy reauthorization can issue a static token after verifying the old identity`() = testApplication {
        val owner = UserRepo.create("owner", "pw", listOf("user"), emptyList(), null)
        val id = account(null, owner)
        server.createContext("/token") { it.reply(200, """{"access_token":"new-access","account":{"uuid":"$uuid"}}""") }
        server.createContext("/profile") { exchange ->
            if (exchange.requestHeaders.getFirst("Authorization") == "Bearer old-access") exchange.reply(200, profile(uuid))
            else exchange.reply(403, "{}")
        }
        installAccountRoutes()
        val personal = login("owner", "pw")
        val path = "/api/my/accounts/$id/oauth"

        assertEquals(HttpStatusCode.OK, personal.complete(path, personal.start(path)).status)
        assertEquals(uuid, pool.get(id)?.accountUuid)
        assertEquals("new-access", pool.get(id)?.secret?.accessToken)
        assertEquals(AccountType.OAUTH_STATIC, pool.get(id)?.type)
        assertNull(pool.get(id)?.secret?.refreshToken)
    }

    @Test fun `a legacy account with an unverifiable old credential keeps its token`() = testApplication {
        val id = account(null)
        server.createContext("/token") { it.reply(200, tokenResponse(uuid)) }
        server.createContext("/profile") { it.reply(403, "{}") }
        installAccountRoutes()
        val admin = login("admin", "admin")
        val path = "/api/accounts/$id/oauth"

        assertEquals(HttpStatusCode.Conflict, admin.complete(path, admin.start(path)).status)
        assertNull(pool.get(id)?.accountUuid)
        assertEquals(old, AccountRepo.loadAll().single().first.secret)
    }

    @Test fun `OAuth transaction is bound to the initiating caller and account`() = testApplication {
        UserRepo.create("manager", "pw", listOf("admin"), emptyList(), null)
        val id = account(uuid)
        val other = account(uuid)
        server.createContext("/token") { it.reply(200, tokenResponse(uuid)) }
        installAccountRoutes()
        val admin = login("admin", "admin")
        val manager = login("manager", "pw")
        val path = "/api/accounts/$id/oauth"
        val state = admin.start(path)

        assertEquals(HttpStatusCode.BadRequest, manager.complete(path, state).status)
        assertEquals(HttpStatusCode.BadRequest, admin.complete("/api/accounts/$other/oauth", state).status)
        assertEquals(HttpStatusCode.BadRequest, admin.complete(path, state, "code#wrong-state").status)
        assertEquals(HttpStatusCode.OK, admin.complete(path, admin.start(path)).status)
        assertEquals(old, pool.get(other)?.secret)
    }

    @Test fun `a late refresh success cannot overwrite reauthorized credentials`() = lateRefresh(200, """{"access_token":"stale-access","refresh_token":"stale-refresh"}""")

    @Test fun `a late refresh failure cannot undo the recovered health`() = lateRefresh(400, """{"error":"invalid_grant"}""")

    @Test fun `another refresher cannot overwrite the stored reauthorization`() =
        lateRefresh(200, """{"access_token":"stale-access","refresh_token":"stale-refresh"}""", independentPool = true)

    @Test fun `another refresher cannot mark reauthorized credentials as failed`() =
        lateRefresh(400, """{"error":"invalid_grant"}""", independentPool = true)

    private fun lateRefresh(status: Int, body: String, independentPool: Boolean = false) = testApplication {
        val id = account(uuid)
        val requested = CompletableDeferred<Unit>()
        val release = CompletableDeferred<Unit>()
        server.createContext("/token") { exchange ->
            if ("old-refresh" in exchange.requestBody.readBytes().decodeToString()) {
                requested.complete(Unit)
                runBlocking { withTimeout(10_000) { release.await() } }
                exchange.reply(status, body)
            } else exchange.reply(200, tokenResponse(uuid))
        }
        installAccountRoutes()
        val admin = login("admin", "admin")
        val path = "/api/accounts/$id/oauth"
        val state = admin.start(path)
        val refreshPool = if (independentPool) AccountPool().also { it.reload() } else pool
        coroutineScope {
            val refresh = async { TokenRefresher(refreshPool).refreshOne(id, "old-refresh") }
            try {
                withTimeout(10_000) { requested.await() }
                assertEquals(HttpStatusCode.OK, admin.complete(path, state).status)
            } finally { release.complete(Unit) }
            refresh.await()
        }
        assertEquals("new-access", pool.get(id)?.secret?.accessToken)
        assertEquals(AccountHealth.OK, pool.get(id)?.health)
        val persisted = AccountRepo.loadAll().single().first
        assertEquals("new-access", persisted.secret.accessToken)
        assertEquals("new-refresh", persisted.secret.refreshToken)
        assertEquals(AccountHealth.OK, persisted.health)
    }

    private suspend fun ApplicationTestBuilder.installAccountRoutes() {
        pool.reload()
        application {
            install(ContentNegotiation) { json() }
            installSecurity(TEST_SECRET)
            val datapath = DatapathService(pool)
            routing { adminRoutes(pool, LimitProbe(pool, upstream), "", ChatEngine(pool, upstream, datapath), datapath, upstream) }
        }
    }

    private suspend fun ApplicationTestBuilder.login(user: String, password: String): HttpClient = createClient {
        install(HttpCookies)
    }.also {
        val login = it.post("/api/auth/login") {
            contentType(ContentType.Application.Json)
            setBody("""{"username":"$user","password":"$password"}""")
        }
        assertEquals(HttpStatusCode.OK, login.status, login.bodyAsText())
    }

    private suspend fun HttpClient.start(path: String): String {
        val response = post("$path/start") { header("X-Requested-With", "XMLHttpRequest") }
        assertEquals(HttpStatusCode.OK, response.status, response.bodyAsText())
        return Json.parseToJsonElement(response.bodyAsText()).jsonObject.getValue("state").jsonPrimitive.content
    }

    private suspend fun HttpClient.complete(path: String, state: String, code: String = "code") = post("$path/complete") {
        contentType(ContentType.Application.Json)
        setBody("""{"state":"$state","code":"$code"}""")
    }

    private fun account(accountUuid: String?, ownerId: Int? = null, proxy: AccountProxyUpdate? = null) = AccountRepo.create(
        name = "claude", type = AccountType.OAUTH, groupId = null, priority = 1,
        threshold = 0.99, kind = AccountKind.MAX, secret = old, createdBy = null, ownerId = ownerId, accountUuid = accountUuid,
        proxy = proxy,
    )

    private fun profile(uuid: String) = """{"account":{"uuid":"$uuid"}}"""

    private fun tokenResponse(uuid: String?) = if (uuid == null) {
        """{"access_token":"new-access","refresh_token":"new-refresh"}"""
    } else {
        """{"access_token":"new-access","refresh_token":"new-refresh","account":{"uuid":"$uuid"}}"""
    }

    private fun HttpExchange.reply(status: Int, body: String) {
        requestBody.close()
        val bytes = body.encodeToByteArray()
        sendResponseHeaders(status, bytes.size.toLong())
        responseBody.use { it.write(bytes) }
    }
}
