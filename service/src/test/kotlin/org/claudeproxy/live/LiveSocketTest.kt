package org.claudeproxy.live

import io.ktor.client.HttpClient
import io.ktor.client.plugins.websocket.DefaultClientWebSocketSession
import io.ktor.client.plugins.websocket.WebSockets
import io.ktor.client.plugins.websocket.webSocket
import io.ktor.client.request.get
import io.ktor.client.request.header
import io.ktor.client.request.post
import io.ktor.client.request.setBody
import io.ktor.client.statement.bodyAsText
import io.ktor.http.ContentType
import io.ktor.http.HttpHeaders
import io.ktor.http.HttpStatusCode
import io.ktor.http.contentType
import io.ktor.server.testing.ApplicationTestBuilder
import io.ktor.server.testing.testApplication
import io.ktor.websocket.Frame
import io.ktor.websocket.readText
import kotlinx.coroutines.withTimeout
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.int
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import org.claudeproxy.Config
import org.claudeproxy.accounts.AccountPool
import org.claudeproxy.accounts.LimitProbe
import org.claudeproxy.accounts.LimitScheduler
import org.claudeproxy.accounts.TokenRefresher
import org.claudeproxy.auth.TEST_SECRET
import org.claudeproxy.auth.freshDb
import org.claudeproxy.cache.MemoryCache
import org.claudeproxy.datapath.ActiveSessions
import org.claudeproxy.module
import org.claudeproxy.proxy.ProxyEngine
import org.claudeproxy.proxy.UpstreamForwarder
import org.claudeproxy.repo.UserRepo
import java.io.File
import kotlin.test.*
import kotlin.time.Duration.Companion.milliseconds

class LiveSocketTest {
    private lateinit var db: File
    private var carol = 0

    @BeforeTest
    fun setup() {
        db = freshDb()
        ActiveSessions.clear()
        // no roles at all: authenticated, but no permission to see anything shared
        carol = UserRepo.create("carol", "pw-carol", emptyList(), emptyList(), null)
    }

    @AfterTest
    fun cleanup() { ActiveSessions.clear(); MemoryCache.clear(); db.delete() }

    private fun live(block: suspend ApplicationTestBuilder.() -> Unit) = testApplication {
        val config = Config(
            bindHost = "127.0.0.1", port = 8787, publicDomain = null, dbPath = db.absolutePath,
            masterKey = TEST_SECRET, sessionSecret = TEST_SECRET, adminUser = "admin", adminPassword = "admin",
            upstreamBaseUrl = "http://127.0.0.1:1", publicBaseUrl = "", databaseUrl = "",
            databaseUser = "claudeproxy", databasePassword = "", internalToken = null,
        )
        application {
            val pool = AccountPool()
            val probe = LimitProbe(pool, config.upstreamBaseUrl)
            module(
                config, pool, ProxyEngine(pool, UpstreamForwarder(pool, config.upstreamBaseUrl)),
                TokenRefresher(pool), probe, LimitScheduler(pool, probe),
                LiveConfig(minInterval = 20.milliseconds, resyncEvery = 60_000.milliseconds, authEvery = 100.milliseconds),
            )
        }
        block()
    }

    private suspend fun ApplicationTestBuilder.login(user: String, pw: String): String =
        client.post("/api/auth/login") {
            contentType(ContentType.Application.Json)
            setBody("""{"username":"$user","password":"$pw"}""")
        }.headers[HttpHeaders.SetCookie]!!.substringBefore(';')

    private fun ApplicationTestBuilder.wsClient(): HttpClient = createClient { install(WebSockets) }

    private suspend fun ApplicationTestBuilder.socket(cookie: String, block: suspend DefaultClientWebSocketSession.() -> Unit) =
        wsClient().webSocket("/api/ws", request = {
            header(HttpHeaders.Cookie, cookie)
            header(HttpHeaders.Origin, "http://localhost")
        }) {
            assertEquals("hello", next("hello")["op"]!!.jsonPrimitive.content)
            block()
        }

    private suspend fun DefaultClientWebSocketSession.send(json: String) = outgoing.send(Frame.Text(json))

    /** Next frame whose op is [op] (and topic, when given); others are skipped. */
    private suspend fun DefaultClientWebSocketSession.next(op: String, topic: String? = null): JsonObject = withTimeout(5_000) {
        while (true) {
            val f = incoming.receive() as? Frame.Text ?: continue
            val o = Json.parseToJsonElement(f.readText()).jsonObject
            if (o["op"]?.jsonPrimitive?.content == op && (topic == null || o["topic"]?.jsonPrimitive?.content == topic)) return@withTimeout o
        }
        @Suppress("UNREACHABLE_CODE") error("unreachable")
    }

    /** Whether the socket opened (the test client hides the refusal status; LiveNettyTest checks it). */
    private suspend fun ApplicationTestBuilder.opens(cookie: String?, origin: String?): Boolean = runCatching {
        wsClient().webSocket("/api/ws", request = {
            cookie?.let { header(HttpHeaders.Cookie, it) }
            origin?.let { header(HttpHeaders.Origin, it) }
        }) {}
    }.isSuccess

    @Test
    fun `handshake needs a session and the panel's own Origin`() = live {
        val cookie = login("admin", "admin")
        assertFalse(opens(null, "http://localhost"))
        assertFalse(opens(cookie, "https://evil.example"))
        assertFalse(opens(cookie, null))
        assertFalse(opens(cookie, "null"))
        assertTrue(opens(cookie, "http://localhost"))
    }

    @Test
    fun `sub gets a snapshot, then a push when it changes`() = live {
        val cookie = login("admin", "admin")
        socket(cookie) {
            send("""{"op":"sub","topic":"sessions"}""")
            val first = next("snap", "sessions")["data"]!!.jsonObject
            assertEquals(0, first["own"]!!.jsonObject["proxy"]!!.jsonPrimitive.int)
            ActiveSessions.begin("req-1", 1, routing = false)
            val second = next("snap", "sessions")["data"]!!.jsonObject
            assertEquals(1, second["own"]!!.jsonObject["proxy"]!!.jsonPrimitive.int)
            assertEquals(1, second["global"]!!.jsonObject["proxy"]!!.jsonPrimitive.int)
        }
    }

    @Test
    fun `pool snapshot is the HTTP payload and respects its permission`() = live {
        val admin = login("admin", "admin")
        val http = Json.parseToJsonElement(client.get("/api/accounts") { header(HttpHeaders.Cookie, admin) }.bodyAsText())
        socket(admin) {
            send("""{"op":"sub","topic":"pool"}""")
            assertEquals(http, next("snap", "pool")["data"])
        }
        socket(login("carol", "pw-carol")) {
            send("""{"op":"sub","topic":"pool"}""")
            val err = next("error", "pool")
            assertEquals(403, err["status"]!!.jsonPrimitive.int)
        }
    }

    @Test
    fun `usage and limit events are filtered by permission`() = live {
        val carolCookie = login("carol", "pw-carol")
        socket(carolCookie) {
            send("""{"op":"sub","topic":"usage"}""")
            send("""{"op":"sub","topic":"limits"}""")
            // a round trip guarantees both subs are registered before anything is published
            send("""{"op":"get","id":"sync","path":"/api/auth/me"}""")
            next("res")
            LiveBus.publish(LiveEvent.UsageRecorded("proxy", 1, 10))      // someone else's
            LiveBus.publish(LiveEvent.LimitUpdated(10, null))              // global account
            LiveBus.publish(LiveEvent.LimitUpdated(11, 1))                 // someone else's personal
            LiveBus.publish(LiveEvent.LimitUpdated(12, carol))             // her own personal account
            LiveBus.publish(LiveEvent.UsageRecorded("chat", carol, 10))    // hers
            // The first event of each topic must be the visible one: the others were dropped.
            val seen = mutableMapOf<String, JsonObject>()
            while (seen.size < 2) next("event").let { seen.putIfAbsent(it["topic"]!!.jsonPrimitive.content, it["data"]!!.jsonObject) }
            assertEquals(carol, seen.getValue("usage")["userId"]!!.jsonPrimitive.int)
            assertEquals("chat", seen.getValue("usage")["source"]!!.jsonPrimitive.content)
            assertEquals(12, seen.getValue("limits")["accountId"]!!.jsonPrimitive.int)
        }
        socket(login("admin", "admin")) {
            send("""{"op":"sub","topic":"usage"}""")
            send("""{"op":"get","id":"sync","path":"/api/auth/me"}""")
            next("res")
            LiveBus.publish(LiveEvent.UsageRecorded("proxy", carol, 10))
            assertEquals(carol, next("event", "usage")["data"]!!.jsonObject["userId"]!!.jsonPrimitive.int)
        }
    }

    @Test
    fun `usage accounting publishes on the bus`() = live {
        socket(login("admin", "admin")) {
            send("""{"op":"sub","topic":"usage"}""")
            send("""{"op":"get","id":"sync","path":"/api/auth/me"}""")
            next("res")
            org.claudeproxy.repo.UsageRepo.record(999, 1, org.claudeproxy.repo.BilledUsage(), 200, null, source = "routing")
            assertEquals("routing", next("event", "usage")["data"]!!.jsonObject["source"]!!.jsonPrimitive.content)
        }
    }

    @Test
    fun `get answers with the HTTP body, and 403 where HTTP is 403`() = live {
        val admin = login("admin", "admin")
        val carolCookie = login("carol", "pw-carol")
        val httpAccounts = Json.parseToJsonElement(client.get("/api/accounts") { header(HttpHeaders.Cookie, admin) }.bodyAsText())
        val httpMe = Json.parseToJsonElement(client.get("/api/config") { header(HttpHeaders.Cookie, admin) }.bodyAsText())
        val forbidden = client.get("/api/users") { header(HttpHeaders.Cookie, carolCookie) }
        assertEquals(HttpStatusCode.Forbidden, forbidden.status)
        socket(admin) {
            send("""{"op":"get","id":1,"path":"/api/accounts"}""")
            val res = next("res")
            assertEquals(1, res["id"]!!.jsonPrimitive.int)
            assertEquals(200, res["status"]!!.jsonPrimitive.int)
            assertEquals(httpAccounts, res["body"])
            send("""{"op":"get","id":2,"path":"/api/config","query":{"tz":"Europe/Berlin"}}""")
            assertEquals(httpMe, next("res")["body"])
            // not under /api, a dot segment, the socket itself: refused before routing
            for ((i, p) in listOf("/healthz", "/api/../internal/resolve", "/api/%2e%2e/x", "/api/ws", "/api/auth/oidc/start").withIndex()) {
                send("""{"op":"get","id":${10 + i},"path":"$p"}""")
                assertEquals(400, next("res")["status"]!!.jsonPrimitive.int, p)
            }
            send("""{"op":"get","id":3,"path":"/api/no-such-route"}""")
            assertEquals(404, next("res")["status"]!!.jsonPrimitive.int)
        }
        socket(carolCookie) {
            send("""{"op":"get","id":"x","path":"/api/users"}""")
            val res = next("res")
            assertEquals(403, res["status"]!!.jsonPrimitive.int)
            assertEquals(Json.parseToJsonElement(forbidden.bodyAsText()), res["body"])
        }
    }

    @Test
    fun `logout closes the socket`() = live {
        val cookie = login("carol", "pw-carol")
        socket(cookie) {
            client.post("/api/auth/logout") { header(HttpHeaders.Cookie, cookie) }
            val reason = withTimeout(5_000) { closeReason.await() }
            assertEquals(LiveConnection.CLOSE_SESSION_ENDED, reason?.code)
        }
    }

    @Test
    fun `path filter`() {
        assertTrue(LiveConnection.allowedPath("/api/stats/mine"))
        assertTrue(LiveConnection.allowedPath("/api/auth/me"))
        assertTrue(LiveConnection.allowedPath("/api/users/3/stats"))
        assertFalse(LiveConnection.allowedPath("/api/users//stats"))
        assertFalse(LiveConnection.allowedPath("/api/users/"))
        assertFalse(LiveConnection.allowedPath("/api/a%2fb"))
        assertFalse(LiveConnection.allowedPath("/api/x?y=1"))
        assertFalse(LiveConnection.allowedPath("/internal/resolve"))
        assertEquals("/api/x?a=1&b=2&b=3", LiveConnection.withQuery("/api/x", Json.parseToJsonElement("""{"a":1,"b":["2","3"],"c":null}""")))
    }
}
