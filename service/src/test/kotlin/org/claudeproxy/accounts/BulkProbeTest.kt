package org.claudeproxy.accounts

import kotlinx.coroutines.runBlocking
import org.claudeproxy.Config
import org.claudeproxy.cache.MemoryCache
import org.claudeproxy.db.*
import org.claudeproxy.model.*
import java.io.File
import java.util.concurrent.atomic.AtomicInteger
import kotlin.test.*

/** A bulk "refresh limits" probes one account at a time, spaced out, and never overlaps itself. */
class BulkProbeTest {
    private lateinit var db: File
    private lateinit var pool: AccountPool
    private val ids = mutableListOf<Int>()

    @BeforeTest fun setup() {
        db = File.createTempFile("bulk-probe", ".db")
        val secret = "test-secret-at-least-32-characters"
        Secrets.init(Crypto(secret))
        Db.init(Config(bindHost="127.0.0.1", port=8787, publicDomain=null, dbPath=db.absolutePath,
            masterKey=secret, sessionSecret=secret, adminUser="admin", adminPassword="admin",
            upstreamBaseUrl="https://example.invalid", publicBaseUrl="", databaseUrl="",
            databaseUser="", databasePassword="", internalToken=null))
        MemoryCache.clear()
        repeat(4) { i ->
            ids += AccountRepo.create(name="sub-$i", type=AccountType.OAUTH_STATIC, groupId=null, priority=i, threshold=0.9,
                kind=AccountKind.PRO, secret=AccountSecret(accessToken="tok-$i"), createdBy=null)
        }
        pool = AccountPool()
        runBlocking { pool.reload() }
    }
    @AfterTest fun cleanup() { MemoryCache.clear(); db.delete() }

    private fun upstream(onRequest: () -> Unit): com.sun.net.httpserver.HttpServer {
        val server = com.sun.net.httpserver.HttpServer.create(java.net.InetSocketAddress("127.0.0.1", 0), 0)
        server.executor = java.util.concurrent.Executors.newFixedThreadPool(8)
        server.createContext("/v1/messages") { exchange ->
            exchange.requestBody.use { it.readBytes() }
            onRequest()
            exchange.responseHeaders.add("anthropic-ratelimit-unified-5h-utilization", "0.1")
            val body = "{}".toByteArray()
            exchange.sendResponseHeaders(200, body.size.toLong())
            exchange.responseBody.use { it.write(body) }
        }
        server.start()
        return server
    }

    @Test fun `probes sequentially with a pause between accounts`() = runBlocking {
        val inFlight = AtomicInteger(); val maxInFlight = AtomicInteger(); val hits = AtomicInteger()
        val server = upstream {
            val now = inFlight.incrementAndGet()
            maxInFlight.accumulateAndGet(now) { a, b -> maxOf(a, b) }
            hits.incrementAndGet()
            Thread.sleep(40)
            inFlight.decrementAndGet()
        }
        try {
            val pauses = mutableListOf<Long>()
            val probe = LimitProbe(pool, "http://127.0.0.1:${server.address.port}", pause = { pauses += it })
            assertEquals(4, probe.probeSequentially(ids, gapMs = 500))
            assertEquals(4, hits.get())
            assertEquals(1, maxInFlight.get(), "a bulk refresh must never have two probes in flight")
            assertEquals(listOf(500L, 500L, 500L), pauses, "one pause between each pair, none before the first")
        } finally { server.stop(0) }
    }

    @Test fun `a second bulk refresh of the same scope is refused while the first runs`() = runBlocking {
        val release = java.util.concurrent.CountDownLatch(1)
        val server = upstream { release.await(5, java.util.concurrent.TimeUnit.SECONDS) }
        try {
            val probe = LimitProbe(pool, "http://127.0.0.1:${server.address.port}", pause = {})
            assertTrue(probe.startBulk("global", ids))
            assertTrue(probe.bulkRunning("global"))
            assertFalse(probe.startBulk("global", ids), "overlapping burst")
            assertFalse(probe.startBulk("user:7", emptyList()), "nothing to probe")
            release.countDown()
            val deadline = System.currentTimeMillis() + 10_000
            while (probe.bulkRunning("global") && System.currentTimeMillis() < deadline) Thread.sleep(20)
            assertFalse(probe.bulkRunning("global"))
            assertTrue(pool.get(ids.last())!!.limit.window(WindowKind.FIVE_HOUR) != null, "the background run probed the accounts")
        } finally { server.stop(0) }
    }
}
