package org.claudeproxy.api

import io.ktor.client.HttpClient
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
import io.ktor.server.response.respond
import io.ktor.server.routing.routing
import io.ktor.server.testing.ApplicationTestBuilder
import io.ktor.server.testing.testApplication
import kotlinx.serialization.json.*
import org.claudeproxy.accounts.AccountPool
import org.claudeproxy.accounts.AccountRepo
import org.claudeproxy.accounts.AccountSecret
import org.claudeproxy.accounts.LimitProbe
import org.claudeproxy.auth.TEST_SECRET
import org.claudeproxy.auth.freshDb
import org.claudeproxy.auth.installSecurity
import org.claudeproxy.cache.MemoryCache
import org.claudeproxy.chat.ChatEngine
import org.claudeproxy.datapath.DatapathService
import org.claudeproxy.db.UsageEvents
import org.claudeproxy.model.AccountType
import org.claudeproxy.repo.ProxyTokenRepo
import org.claudeproxy.repo.UsageRepo
import org.claudeproxy.repo.UsageRollup
import org.claudeproxy.repo.UserRepo
import org.jetbrains.exposed.sql.insert
import org.jetbrains.exposed.sql.transactions.transaction
import java.io.File
import java.time.Instant
import kotlin.test.*

/** The sub-day live grids: plan arithmetic, bucketing of raw events + rollup, and route scoping. */
class LiveBucketsTest {
    // ---- plan ---------------------------------------------------------------------------------

    @Test fun `range parsing accepts presets, caps at a day and rejects junk`() {
        assertNull(parseLiveRange(null))
        assertNull(parseLiveRange(""))
        assertEquals(60, parseLiveRange("1h"))
        assertEquals(360, parseLiveRange("6h"))
        assertEquals(1440, parseLiveRange("24h"))
        assertEquals(1440, parseLiveRange("1d"))
        assertEquals(90, parseLiveRange("90m"))
        assertEquals(LIVE_MAX_MINUTES, parseLiveRange("48h"), "sub-day ranges are capped at 24h")
        assertEquals(LIVE_MAX_MINUTES, parseLiveRange("30d"))
        for (bad in listOf("abc", "1w", "-1h", "0h", "1.5h")) assertFailsWith<IllegalArgumentException>(bad) { parseLiveRange(bad) }
    }

    @Test fun `presets map to 5-min, 30-min and hourly grids ending with the bucket holding now`() {
        val now = Instant.parse("2026-12-14T10:07:12Z")
        val h1 = planLiveBuckets(60, now = now)
        assertEquals(300, h1.widthSeconds); assertEquals(12, h1.buckets)
        assertEquals(Instant.parse("2026-12-14T10:10:00Z"), h1.end)
        assertEquals(Instant.parse("2026-12-14T09:10:00Z"), h1.start)

        val h6 = planLiveBuckets(360, now = now)
        assertEquals(1800, h6.widthSeconds); assertEquals(12, h6.buckets)
        assertEquals(Instant.parse("2026-12-14T10:30:00Z"), h6.end)

        val d1 = planLiveBuckets(1440, now = now)
        assertEquals(3600, d1.widthSeconds); assertEquals(24, d1.buckets)
        assertEquals(Instant.parse("2026-12-14T11:00:00Z"), d1.end)
        assertEquals(Instant.parse("2026-12-13T11:00:00Z"), d1.start)
        assertEquals("2026-12-13T11:00:00Z", d1.labels().first())
        assertEquals("2026-12-14T10:00:00Z", d1.labels().last())
    }

    @Test fun `a now exactly on a boundary opens the next bucket`() {
        val plan = planLiveBuckets(60, now = Instant.parse("2026-12-14T10:05:00Z"))
        assertEquals(Instant.parse("2026-12-14T10:10:00Z"), plan.end)
    }

    @Test fun `the bucket count is capped whatever width is asked for`() {
        val plan = planLiveBuckets(1440, bucketMinutes = 1, now = Instant.parse("2026-12-14T10:00:00Z"))
        assertTrue(plan.buckets <= LIVE_MAX_BUCKETS, "${plan.buckets}")
        assertTrue(plan.widthSeconds * plan.buckets >= 1440 * 60)
        val wide = planLiveBuckets(60, bucketMinutes = 600)
        assertEquals(1, wide.buckets, "a bucket never exceeds the range")
    }

    // ---- bucketing ----------------------------------------------------------------------------

    private lateinit var db: File
    private var alice = 0
    private var bob = 0
    private var acct = 0

    @BeforeTest fun setup() {
        db = freshDb()
        alice = UserRepo.create("alice", "pw", listOf("user"), emptyList(), null)
        bob = UserRepo.create("bob", "pw", listOf("user"), emptyList(), null)
        acct = AccountRepo.create(
            name = "shared", type = AccountType.OAUTH, groupId = null, priority = 10, threshold = 0.9,
            kind = org.claudeproxy.model.AccountKind.PRO, secret = AccountSecret(accessToken = "a", refreshToken = "r"),
            createdBy = null, ownerId = null,
        )
    }
    @AfterTest fun cleanup() { MemoryCache.clear(); db.delete() }

    private fun event(user: Int, at: Instant, cost: Double, source: String = "proxy", token: Int? = null, model: String? = "m") = transaction {
        UsageEvents.insert {
            it[accountId] = acct; it[userId] = user; it[ts] = at; it[inputTokens] = 10; it[outputTokens] = 5
            it[UsageEvents.cost] = cost; it[sourceCol] = source; it[tokenId] = token; it[UsageEvents.model] = model
        }
        Unit
    }

    @Test fun `events land on bucket boundaries, outside events are dropped and gaps are zero`() {
        val plan = planLiveBuckets(60, now = Instant.parse("2026-12-14T10:07:00Z")) // 09:10 .. 10:10
        event(alice, plan.start, 1.0)                                   // first instant → bucket 0
        event(alice, plan.start.minusSeconds(1), 50.0)                  // just before → dropped
        event(alice, plan.start.plusSeconds(299), 2.0)                  // still bucket 0
        event(alice, plan.start.plusSeconds(300), 4.0)                  // bucket 1
        event(alice, plan.end.minusSeconds(1), 8.0)                     // last bucket
        event(alice, plan.end, 100.0)                                   // past the end → dropped
        event(bob, plan.start.plusSeconds(600), 1000.0)                 // someone else
        val live = buildUserLive(alice, null, plan)
        assertEquals(12, live.cost.size)
        assertEquals(listOf(3.0, 4.0) + List(9) { 0.0 } + listOf(8.0), live.cost)
        assertEquals(listOf(2L, 1L) + List(9) { 0L } + listOf(1L), live.requests)
        assertEquals(20L, live.total.input[0])
        assertEquals(listOf("m"), live.models)
    }

    @Test fun `source filter applies to the live user series`() {
        val plan = planLiveBuckets(60, now = Instant.now())
        event(alice, plan.start.plusSeconds(10), 1.0, "proxy")
        event(alice, plan.start.plusSeconds(10), 2.0, "routing")
        event(alice, plan.start.plusSeconds(10), 4.0, "chat")
        assertEquals(7.0, buildUserLive(alice, null, plan).cost.sum(), 1e-9)
        assertEquals(2.0, buildUserLive(alice, "routing", plan).cost.sum(), 1e-9)
        assertEquals(4.0, buildUserLive(alice, "chat", plan).cost.sum(), 1e-9)
    }

    @Test fun `per-token live series split by token and keep all-time totals`() {
        val t1 = ProxyTokenRepo.create(alice, "laptop").id
        val plan = planLiveBuckets(360, now = Instant.now())
        event(alice, plan.start.plusSeconds(5), 1.0, token = t1)
        event(alice, plan.start.minusSeconds(3600), 10.0, token = t1)     // outside the grid, still all-time
        event(alice, plan.end.minusSeconds(5), 2.0, token = null)
        event(alice, plan.start.plusSeconds(5), 7.0, source = "routing", token = t1)
        val usage = buildTokenUsageLive(alice, "proxy", plan)
        assertEquals(1800L, usage.bucketSeconds)
        assertEquals(12, usage.days.size)
        val laptop = usage.perToken.single { it.tokenId == t1 }
        assertEquals("laptop", laptop.name)
        assertEquals(1.0, laptop.cost[0], 1e-9)
        assertEquals(1.0, laptop.cost.sum(), 1e-9)
        assertEquals(11.0, laptop.totalCost, 1e-9)
        assertEquals(2.0, usage.perToken.single { it.tokenId == null }.cost.last(), 1e-9)
    }

    @Test fun `the hourly grid reads the rollup and answers the same as the raw events`() {
        val now = Instant.now()
        val plan = planLiveBuckets(1440, now = now)
        val times = (0 until plan.buckets).map { plan.start.plusSeconds(it * 3600L + 17 * 60) }
        times.forEachIndexed { i, t -> event(alice, t, i + 1.0) }
        val raw = buildUserLive(alice, null, plan)
        UsageRollup.rollUp(now)
        assertNotNull(transaction { UsageRollup.through() }, "the rollup must hold some hours for this test to mean anything")
        val rolled = buildUserLive(alice, null, plan)
        assertEquals(raw.cost, rolled.cost)
        assertEquals(raw.requests, rolled.requests)
        assertEquals((1..24).map { it.toDouble() }, rolled.cost)
        assertEquals(raw.total, rolled.total)
        // the token flavour too
        assertEquals(
            UsageRepo.tokenLiveBucketsForUser(alice, "proxy", plan.start, plan.widthSeconds, plan.buckets).sumOf { it.cost },
            (1..24).sum().toDouble(), 1e-9,
        )
    }

    // ---- routes -------------------------------------------------------------------------------

    private fun ApplicationTestBuilder.mount() {
        application {
            install(ContentNegotiation) { json(Json { encodeDefaults = true }) }
            install(io.ktor.server.plugins.statuspages.StatusPages) {
                exception<org.claudeproxy.auth.ForbiddenException> { call, _ -> call.respond(HttpStatusCode.Forbidden, MessageResponse("forbidden")) }
                exception<org.claudeproxy.auth.UnauthorizedException> { call, _ -> call.respond(HttpStatusCode.Unauthorized, MessageResponse("unauthorized")) }
            }
            installSecurity(TEST_SECRET)
            val pool = AccountPool()
            val datapath = DatapathService(pool)
            routing {
                adminRoutes(pool, LimitProbe(pool, "http://127.0.0.1:1"), "", ChatEngine(pool, "http://127.0.0.1:1", datapath),
                    datapath, "http://127.0.0.1:1")
            }
        }
    }
    private suspend fun ApplicationTestBuilder.login(name: String, pw: String): HttpClient {
        val c = createClient { install(HttpCookies) }
        val r = c.post("/api/auth/login") { contentType(ContentType.Application.Json); setBody("""{"username":"$name","password":"$pw"}""") }
        assertEquals(HttpStatusCode.OK, r.status, r.bodyAsText())
        return c
    }
    private fun costSum(body: String, key: String = "cost") =
        Json.parseToJsonElement(body).jsonObject[key]!!.jsonArray.sumOf { it.jsonPrimitive.double }

    @Test fun `live routes are scoped like the day series`() = testApplication {
        mount()
        val now = Instant.now()
        event(alice, now.minusSeconds(60), 1.0, "proxy")
        event(alice, now.minusSeconds(60), 2.0, "routing")
        event(bob, now.minusSeconds(60), 100.0, "proxy")

        val a = login("alice", "pw")
        val mine = a.get("/api/stats/mine/live?range=1h")
        assertEquals(HttpStatusCode.OK, mine.status, mine.bodyAsText())
        assertEquals(3.0, costSum(mine.bodyAsText()), 1e-9)
        assertEquals(1.0, costSum(a.get("/api/stats/mine/live?range=1h&source=proxy").bodyAsText()), 1e-9)
        assertEquals(HttpStatusCode.BadRequest, a.get("/api/stats/mine/live").status)
        assertEquals(HttpStatusCode.BadRequest, a.get("/api/stats/mine/live?range=soon").status)
        // a regular user can't read anyone else's live grid
        assertEquals(HttpStatusCode.Forbidden, a.get("/api/users/$bob/stats/live?range=1h").status)
        assertEquals(HttpStatusCode.Forbidden, a.get("/api/users/$bob/stats/token-usage?range=1h").status)

        val tu = Json.parseToJsonElement(a.get("/api/stats/mine/token-usage?source=proxy&range=6h").bodyAsText()).jsonObject
        assertEquals(1800, tu["bucketSeconds"]!!.jsonPrimitive.int)
        assertEquals(12, tu["days"]!!.jsonArray.size)
        // without `range` the endpoint keeps answering day buckets
        val day = Json.parseToJsonElement(a.get("/api/stats/mine/token-usage?source=proxy&days=7").bodyAsText()).jsonObject
        assertEquals(JsonNull, day["bucketSeconds"])
        assertEquals(7, day["days"]!!.jsonArray.size)
        assertEquals(HttpStatusCode.BadRequest, a.get("/api/stats/mine/token-usage?range=xyz").status)

        val admin = login("admin", "admin")
        val theirs = admin.get("/api/users/$bob/stats/live?range=24h")
        assertEquals(HttpStatusCode.OK, theirs.status)
        assertEquals(100.0, costSum(theirs.bodyAsText()), 1e-9)
        assertEquals(24, Json.parseToJsonElement(theirs.bodyAsText()).jsonObject["buckets"]!!.jsonArray.size)
    }
}
