package org.claudeproxy.repo

import kotlinx.coroutines.runBlocking
import org.claudeproxy.accounts.AccountPool
import org.claudeproxy.accounts.AccountRepo
import org.claudeproxy.accounts.AccountSecret
import org.claudeproxy.auth.freshDb
import org.claudeproxy.model.AccountKind
import org.claudeproxy.model.AccountType
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertTrue
import kotlin.time.Duration.Companion.seconds
import kotlin.time.TestTimeSource

class PoolUsageCacheTest {
    @Test fun `a burst shares one read and expires even without a local write`() = runBlocking {
        val clock = TestTimeSource()
        var loads = 0L
        val cache = PoolUsageCache(clock) { mapOf(1 to Totals(requests = ++loads)) }
        assertEquals(1L, cache.get().getValue(1).requests)
        clock += 4.seconds
        assertEquals(1L, cache.get().getValue(1).requests)
        clock += 1.seconds
        assertEquals(2L, cache.get().getValue(1).requests)
    }

    @Test fun `invalidation during a read prevents reusing the old snapshot`() = runBlocking {
        var loads = 0L
        lateinit var cache: PoolUsageCache
        cache = PoolUsageCache {
            if (++loads == 1L) cache.invalidate()
            mapOf(1 to Totals(requests = loads))
        }
        cache.get()
        assertEquals(2L, cache.get().getValue(1).requests)
    }

    @Test fun `dashboard sees new records, resets and account removal immediately`() = runBlocking {
        val db = freshDb()
        try {
            val pool = AccountPool()
            val id = AccountRepo.create("shared", AccountType.API_KEY, null, 1, 0.9, AccountKind.NONE,
                AccountSecret(apiKey = "test"), null)
            val userId = UserRepo.create("reader", "pw", listOf("user"), emptyList(), null)
            val personal = AccountRepo.create("personal", AccountType.API_KEY, null, 1, 0.9, AccountKind.NONE,
                AccountSecret(apiKey = "test"), null, ownerId = userId)
            pool.reload()
            val usage = UsageRepo.dashboardUsage
            assertTrue(usage.get().isEmpty())
            UsageRepo.record(personal, userId, BilledUsage(input = 11), 200, null)
            assertTrue(usage.get().isEmpty())
            assertEquals(11L, UsageRepo.totalsForAccounts(setOf(personal)).getValue(personal).input)
            fun record() = UsageRepo.record(id, userId, BilledUsage(input = 3_000_000_000L), 200, null)
            record()
            assertEquals(setOf(id), usage.get().keys)
            assertEquals(3_000_000_000L, usage.get().getValue(id).input)
            UsageRepo.clearUser(userId)
            assertTrue(usage.get().isEmpty())
            record()
            assertEquals(1L, usage.get().getValue(id).requests)
            UsageRepo.clearAll()
            assertTrue(usage.get().isEmpty())
            record()
            assertEquals(1L, usage.get().getValue(id).requests)
            AccountRepo.delete(id)
            pool.reload()
            assertTrue(usage.get().isEmpty())
        } finally {
            db.delete()
        }
    }
}
