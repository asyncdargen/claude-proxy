package org.claudeproxy.live

import io.ktor.client.HttpClient
import io.ktor.client.engine.cio.CIO
import io.ktor.client.plugins.websocket.WebSockets
import io.ktor.client.plugins.websocket.webSocket
import io.ktor.client.request.get
import io.ktor.client.request.header
import io.ktor.client.request.post
import io.ktor.client.request.setBody
import io.ktor.client.statement.bodyAsText
import io.ktor.http.ContentType
import io.ktor.http.HttpHeaders
import io.ktor.http.contentType
import io.ktor.server.engine.embeddedServer
import io.ktor.server.netty.Netty
import io.ktor.websocket.Frame
import io.ktor.websocket.readText
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.withTimeout
import kotlinx.serialization.json.Json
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
import org.claudeproxy.module
import org.claudeproxy.proxy.ProxyEngine
import org.claudeproxy.proxy.UpstreamForwarder
import java.net.Socket
import kotlin.test.*

/**
 * The same socket on the real Netty engine: the handshake refusals are plain HTTP statuses (the
 * test host's client hides them), and the in-process GET works with Netty's send pipeline, not
 * only the test engine's.
 */
class LiveNettyTest {
    @Test
    fun `refusals are HTTP statuses and get works on Netty`() = runBlocking {
        val db = freshDb()
        val config = Config(
            bindHost = "127.0.0.1", port = 0, publicDomain = null, dbPath = db.absolutePath,
            masterKey = TEST_SECRET, sessionSecret = TEST_SECRET, adminUser = "admin", adminPassword = "admin",
            upstreamBaseUrl = "http://127.0.0.1:1", publicBaseUrl = "", databaseUrl = "",
            databaseUser = "claudeproxy", databasePassword = "", internalToken = null,
        )
        val server = embeddedServer(Netty, port = 0, host = "127.0.0.1") {
            val pool = AccountPool()
            val probe = LimitProbe(pool, config.upstreamBaseUrl)
            module(config, pool, ProxyEngine(pool, UpstreamForwarder(pool, config.upstreamBaseUrl)), TokenRefresher(pool), probe, LimitScheduler(pool, probe))
        }.start(wait = false)
        val client = HttpClient(CIO) { install(WebSockets) }
        try {
            val port = server.engine.resolvedConnectors().first().port
            val base = "http://127.0.0.1:$port"
            val cookie = client.post("$base/api/auth/login") {
                contentType(ContentType.Application.Json)
                setBody("""{"username":"admin","password":"admin"}""")
            }.headers[HttpHeaders.SetCookie]!!.substringBefore(';')

            assertEquals(401, handshakeStatus(port, null, "http://127.0.0.1:$port"))
            assertEquals(403, handshakeStatus(port, cookie, "https://evil.example"))
            assertEquals(403, handshakeStatus(port, cookie, null))
            // CORS lets the Vite dev origin through; the guard still wants the request's own host
            assertEquals(403, handshakeStatus(port, cookie, "http://localhost:5173"))
            assertEquals(101, handshakeStatus(port, cookie, "http://127.0.0.1:$port"))

            val http = Json.parseToJsonElement(client.get("$base/api/accounts") { header(HttpHeaders.Cookie, cookie) }.bodyAsText())
            client.webSocket("ws://127.0.0.1:$port/api/ws", request = {
                header(HttpHeaders.Cookie, cookie)
                header(HttpHeaders.Origin, "http://127.0.0.1:$port")
            }) {
                outgoing.send(Frame.Text("""{"op":"get","id":1,"path":"/api/accounts"}"""))
                val res = withTimeout(10_000) {
                    var o = Json.parseToJsonElement((incoming.receive() as Frame.Text).readText()).jsonObject
                    while (o["op"]!!.jsonPrimitive.content != "res") o = Json.parseToJsonElement((incoming.receive() as Frame.Text).readText()).jsonObject
                    o
                }
                assertEquals(200, res["status"]!!.jsonPrimitive.int)
                assertEquals(http, res["body"])
            }
        } finally {
            client.close()
            server.stop(100, 1000)
            MemoryCache.clear()
            db.delete()
        }
    }

    /** Status code of a raw handshake — HTTP clients refuse to set `Upgrade` themselves. */
    private fun handshakeStatus(port: Int, cookie: String?, origin: String?): Int = Socket("127.0.0.1", port).use { s ->
        s.soTimeout = 5_000
        val req = buildString {
            append("GET /api/ws HTTP/1.1\r\nHost: 127.0.0.1:$port\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n")
            append("Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\n")
            cookie?.let { append("Cookie: $it\r\n") }
            origin?.let { append("Origin: $it\r\n") }
            append("\r\n")
        }
        s.getOutputStream().apply { write(req.toByteArray()); flush() }
        val status = s.getInputStream().bufferedReader().readLine()
        status.split(' ')[1].toInt()
    }
}
