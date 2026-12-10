package org.claudeproxy.accounts

import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.async
import kotlinx.coroutines.runBlocking
import org.claudeproxy.Config
import org.claudeproxy.api.ShareAccountRequest
import org.claudeproxy.api.sharedUntil
import org.claudeproxy.cache.MemoryCache
import org.claudeproxy.db.*
import org.claudeproxy.model.*
import org.claudeproxy.repo.*
import org.jetbrains.exposed.sql.insert
import org.jetbrains.exposed.sql.selectAll
import org.jetbrains.exposed.sql.transactions.transaction
import java.io.File
import java.time.Instant
import java.util.concurrent.CyclicBarrier
import java.util.concurrent.TimeUnit
import kotlin.test.*

/**
 * An owner can lend a personal account to the shared pool until a datetime.
 */
class SharedAccountTest {
    private lateinit var db: File
    private lateinit var pool: AccountPool
    private var alice = 0
    private var bob = 0
    private var aliceAccount = 0
    private val now = Instant.now()

    @BeforeTest fun setup() {
        db = File.createTempFile("shared-account", ".db")
        val secret = "test-secret-at-least-32-characters"
        Secrets.init(Crypto(secret))
        Db.init(Config(bindHost="127.0.0.1", port=8787, publicDomain=null, dbPath=db.absolutePath,
            masterKey=secret, sessionSecret=secret, adminUser="admin", adminPassword="admin",
            upstreamBaseUrl="https://example.invalid", publicBaseUrl="", databaseUrl="",
            databaseUser="", databasePassword="", internalToken=null))
        MemoryCache.clear()
        alice = UserRepo.create("alice", "pw", emptyList(), emptyList(), null)
        bob = UserRepo.create("bob", "pw", emptyList(), emptyList(), null)
        aliceAccount = AccountRepo.create(
            name = "alice-personal", type = AccountType.OAUTH, groupId = null, priority = 1, threshold = 0.9,
            kind = AccountKind.PRO, secret = AccountSecret(accessToken = "a", refreshToken = "r"),
            createdBy = alice, ownerId = alice)
        pool = AccountPool()
    }

    @AfterTest fun cleanup() { MemoryCache.clear(); db.delete() }

    private fun share(until: Instant?) = runBlocking {
        assertEquals(AccountWriteResult.UPDATED, AccountRepo.setSharedUntil(aliceAccount, alice, until))
        pool.reload()
    }

    private fun ids(user: Int, allowGlobal: Boolean = true) = runBlocking {
        pool.selectionOrder(user, null, allowGlobal = allowGlobal, now = now).map { it.id }
    }

    @Test fun `an unshared personal account serves only its owner`() {
        share(null)

        assertEquals(listOf(aliceAccount), ids(alice))
        assertEquals(emptyList(), ids(bob))
    }

    @Test fun `a shared personal account serves the pool until the datetime`() {
        share(now.plusSeconds(3600))

        assertEquals(listOf(aliceAccount), ids(bob))
        assertEquals(emptyList(), runBlocking { pool.selectionOrder(bob, null, now = now.plusSeconds(3601)).map { it.id } })
    }

    @Test fun `quota-free calls follow the same share`() = runBlocking {
        share(now.plusSeconds(3600))

        assertEquals(listOf(aliceAccount), pool.selectAnyOrder(bob, null, now = now).map { it.id })
        assertEquals(emptyList(), pool.selectAnyOrder(bob, null, now = now.plusSeconds(3601)).map { it.id })
    }

    @Test fun `the owner meets a shared account once`() {
        share(now.plusSeconds(3600))

        assertEquals(listOf(aliceAccount), ids(alice))
    }

    @Test fun `a user barred from the pool cannot borrow a shared account`() {
        share(now.plusSeconds(3600))

        assertEquals(emptyList(), ids(bob, allowGlobal = false))
    }

    @Test fun `spend on a borrowed account counts as pool spend and the owner's own does not`() {
        share(now.plusSeconds(3600))
        transaction {
            for (user in listOf(alice, bob)) UsageEvents.insert {
                it[accountId] = aliceAccount; it[userId] = user; it[ts] = Instant.now(); it[cost] = 2.0
            }
        }

        assertEquals(2.0, UsageRepo.userTotals(bob, globalOnly = true).cost)
        assertEquals(0.0, UsageRepo.userTotals(alice, globalOnly = true).cost)
    }

    @Test fun `usage on a borrowed account is flagged with its owner and the owner's own use is not`() {
        share(now.plusSeconds(3600))
        UsageRepo.record(aliceAccount, bob, BilledUsage(input = 1), 200, null)
        UsageRepo.record(aliceAccount, alice, BilledUsage(input = 1), 200, null)

        val lentBy = transaction { UsageEvents.selectAll().associate { it[UsageEvents.userId] to it[UsageEvents.lentByUserId] } }
        assertEquals(alice, lentBy[bob])
        assertNull(lentBy[alice])
    }

    @Test fun `an account with its own upstream cannot be shared`() {
        val custom = AccountRepo.create(
            name = "alice-gateway", type = AccountType.API_KEY, groupId = null, priority = 2, threshold = 0.9,
            kind = AccountKind.NONE, secret = AccountSecret(apiKey = "k"), createdBy = alice, ownerId = alice,
            baseUrl = "https://example.invalid")

        assertEquals(AccountWriteResult.SHARING_CONFLICT, AccountRepo.setSharedUntil(custom, alice, now.plusSeconds(60)))
    }

    @Test fun `a loan allows ordinary edits and commits egress edits only after sharing stops`() = runBlocking {
        share(now.plusSeconds(3600))
        val proxy = AccountProxyUpdate(ProxyType.HTTP, "example.invalid", 8080, null, null)
        fun edit(name: String, outbound: AccountProxyUpdate? = null) = AccountRepo.updateConfig(
            id = aliceAccount, name = name, groupId = null, priority = null, threshold = null,
            kind = null, enabled = null, deviceId = null, ownerId = alice, proxy = outbound,
        )
        assertEquals(AccountWriteResult.UPDATED, edit("updated"))
        assertEquals(AccountWriteResult.SHARING_CONFLICT, edit("uncommitted", proxy))
        pool.reload()
        val lent = pool.selectionOrder(bob, null, now = now).single()
        assertEquals("updated", lent.name)
        assertNull(lent.proxy)

        share(null)
        assertEquals(AccountWriteResult.UPDATED, edit("private", proxy))
        pool.reload()
        assertEquals("example.invalid", pool.selectionOrder(alice, null, now = now).single().proxy?.host)
        assertEquals(AccountWriteResult.SHARING_CONFLICT, AccountRepo.setSharedUntil(aliceAccount, alice, now.plusSeconds(60)))
    }

    @Test fun `revocation and offboarding take effect with an older pool snapshot`() {
        share(now.plusSeconds(3600))
        assertEquals(listOf(aliceAccount), ids(bob))
        assertEquals(AccountWriteResult.NOT_FOUND, AccountRepo.setSharedUntil(aliceAccount, bob, null))
        assertEquals(AccountWriteResult.UPDATED, AccountRepo.setSharedUntil(aliceAccount, alice, null))
        assertTrue(ids(bob).isEmpty())

        share(now.plusSeconds(3600))
        assertNotNull(UserRepo.offboard(alice))
        assertTrue(ids(bob).isEmpty())
        assertEquals(AccountWriteResult.OWNER_DISABLED, AccountRepo.setSharedUntil(aliceAccount, alice, now.plusSeconds(60)))
        UserRepo.update(alice, null, true, null, null, null, false)
        assertTrue(ids(bob).isEmpty())
    }

    @Test fun `disabling a shared account takes effect with an older pool snapshot`() {
        share(now.plusSeconds(3600))
        assertEquals(AccountWriteResult.UPDATED, AccountRepo.updateConfig(
            id = aliceAccount, name = null, groupId = null, priority = null, threshold = null,
            kind = null, enabled = false, deviceId = null, ownerId = alice,
        ))
        assertTrue(ids(bob).isEmpty())
    }

    @Test fun `concurrent sharing and egress changes commit only a compatible configuration`() = runBlocking {
        val start = CyclicBarrier(2)
        val share = async(Dispatchers.IO) {
            start.await(10, TimeUnit.SECONDS)
            AccountRepo.setSharedUntil(aliceAccount, alice, now.plusSeconds(3600))
        }
        val edit = async(Dispatchers.IO) {
            start.await(10, TimeUnit.SECONDS)
            AccountRepo.updateConfig(
                id = aliceAccount, name = null, groupId = null, priority = null, threshold = null,
                kind = null, enabled = null, deviceId = null, ownerId = alice,
                proxy = AccountProxyUpdate(ProxyType.HTTP, "example.invalid", 8080, null, null),
            )
        }
        val results = setOf(share.await(), edit.await())
        assertEquals(setOf(AccountWriteResult.UPDATED, AccountWriteResult.SHARING_CONFLICT), results)
    }

    @Test fun `committed loan usage updates only its datapath's daily limit through the shared recorder`() {
        share(now.plusSeconds(3600))
        val sources = listOf("proxy", "routing", "chat")
        val billed = BilledUsage(input = 1_000_000)
        val model = "claude-sonnet-4-6"
        val expectedCost = ModelPriceRepo.costOf(model, billed)
        assertTrue(expectedCost > 0)
        sources.forEach { assertEquals(0.0, UsageRepo.dailyPoolSpend(bob, it)) }
        sources.forEachIndexed { index, source ->
            UsageRepo.record(aliceAccount, bob, billed, 200, model, source)
            UsageRepo.record(aliceAccount, alice, billed, 200, model, source)
            assertEquals(0.0, UsageRepo.dailyPoolSpend(alice, source))
            sources.forEachIndexed { j, datapath ->
                assertEquals(if (j <= index) expectedCost else 0.0, UsageRepo.dailyPoolSpend(bob, datapath))
            }
        }
        share(null)
        MemoryCache.clear()
        sources.forEach { assertEquals(expectedCost, UsageRepo.dailyPoolSpend(bob, it)) }
    }

    @Test fun `the share datetime must be in the future and within fourteen days`() {
        assertNull(ShareAccountRequest(null).sharedUntil(now))
        assertEquals(now.plusSeconds(60), ShareAccountRequest(now.plusSeconds(60).toString()).sharedUntil(now))
        assertFailsWith<Exception> { ShareAccountRequest(now.minusSeconds(1).toString()).sharedUntil(now) }
        assertEquals(now.plusSeconds(14 * 86400), ShareAccountRequest(now.plusSeconds(14 * 86400 + 60).toString()).sharedUntil(now))
        assertFailsWith<Exception> { ShareAccountRequest(now.plusSeconds(15 * 86400).toString()).sharedUntil(now) }
        assertFailsWith<Exception> { ShareAccountRequest("tomorrow").sharedUntil(now) }
    }
}
