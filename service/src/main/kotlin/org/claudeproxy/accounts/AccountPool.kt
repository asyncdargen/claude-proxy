package org.claudeproxy.accounts

import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import org.claudeproxy.model.AccountHealth
import org.claudeproxy.model.AccountType
import org.claudeproxy.model.LimitState
import org.claudeproxy.model.LimitStatus
import org.claudeproxy.repo.UsageRepo
import org.slf4j.LoggerFactory
import java.time.Instant

/**
 * In-memory pool of upstream accounts. Owns selection (priority + threshold + fallback)
 * and live limit state. All mutation is serialized through a mutex so concurrent proxy
 * requests share a consistent view of usage.
 */
class AccountPool {
    private val log = LoggerFactory.getLogger("AccountPool")
    private val mutex = Mutex()
    private var accounts: Map<Int, AccountRuntime> = emptyMap()

    /** Id of the account chosen for the most recent request (for the dashboard "active" marker). */
    @Volatile
    var activeAccountId: Int? = null
        private set

    suspend fun reload() {
        mutex.withLock {
            accounts = AccountRepo.loadAll().associate { (rt, _) -> rt.id to rt }
            log.info("Loaded {} accounts", accounts.size)
        }
        UsageRepo.dashboardUsage.invalidate()
        org.claudeproxy.live.LiveBus.publish(org.claudeproxy.live.LiveEvent.PoolReloaded)
    }

    suspend fun snapshot(): List<AccountRuntime> = mutex.withLock { accounts.values.sortedBy { it.priority } }

    /** Global (shared-pool) accounts only — for the global dashboard/stats. */
    suspend fun snapshotGlobal(): List<AccountRuntime> =
        mutex.withLock { accounts.values.filter { it.ownerId == null }.sortedBy { it.priority } }

    /** The personal accounts owned by [userId] — for the "My Accounts" view. */
    suspend fun snapshotOwned(userId: Int): List<AccountRuntime> =
        mutex.withLock { accounts.values.filter { it.ownerId == userId }.sortedBy { it.priority } }

    suspend fun get(id: Int): AccountRuntime? = mutex.withLock { accounts[id] }

    /**
     * Choose the account to serve the next request. A user's personal accounts are always
     * preferred over the shared global pool; within each tier, under-threshold beats
     * over-threshold (fallback). Returns null if nothing is usable.
     */
    suspend fun select(userId: Int?, allowedGroups: Set<Int>?, personalFirst: Boolean = true, allowGlobal: Boolean = true, now: Instant = Instant.now()): AccountRuntime? = mutex.withLock {
        val scope = routingScope(userId, allowedGroups, allowGlobal, now)
        orderedCandidates(scope, userId, personalFirst, now).firstOrNull()?.also { activeAccountId = it.id }
    }

    /**
     * Ordered list of accounts to try for a request: one tier first (by priority, under- then
     * over-threshold), then the other (same ordering). [personalFirst] picks which tier leads —
     * personal accounts (default) or the global pool. Excludes disabled/unhealthy/
     * hard-limited/out-of-scope accounts. Listing candidates does not change the active account.
     */
    suspend fun selectionOrder(userId: Int?, allowedGroups: Set<Int>?, personalFirst: Boolean = true, allowGlobal: Boolean = true, now: Instant = Instant.now()): List<AccountRuntime> =
        mutex.withLock { orderedCandidates(routingScope(userId, allowedGroups, allowGlobal, now), userId, personalFirst, now) }

    /** Quota snapshot and candidate order from the same authorized scope. */
    internal suspend fun quotaSnapshot(
        userId: Int, allowedGroups: Set<Int>?, personalFirst: Boolean, allowGlobal: Boolean, overLimit: Boolean, now: Instant,
    ): Pair<List<AccountRuntime>, List<AccountRuntime>> = mutex.withLock {
        val scope = routingScope(userId, allowedGroups, allowGlobal, now)
        val usable = if (overLimit) scope.filter { it.ownerId == userId } else scope
        scope to orderedCandidates(usable, userId, personalFirst, now)
    }

    /**
     * Personal-accounts-only selection order. Used when the shared-pool daily spend limit is
     * reached: the user's own accounts are their own quota and remain usable.
     */
    suspend fun selectionOrderOwned(userId: Int, now: Instant = Instant.now()): List<AccountRuntime> = mutex.withLock {
        tierOrder(accounts.values.filter {
            it.enabled && it.health == AccountHealth.OK && !it.isHardLimited(now) && it.ownerId == userId
        }, SelectionStrategy.current(), now)
    }

    fun markActive(id: Int) { activeAccountId = id }

    /**
     * Pick any enabled+healthy account in scope, ignoring threshold and rate-limit. Personal
     * accounts are preferred. Used for requests that don't consume subscription quota
     * (token counting, model list).
     */
    suspend fun selectAny(userId: Int?, allowedGroups: Set<Int>?, personalFirst: Boolean = true, allowGlobal: Boolean = true): AccountRuntime? =
        selectAnyOrder(userId, allowedGroups, personalFirst, allowGlobal).firstOrNull()

    /**
     * Every enabled+healthy account in scope, in the order [selectAny] would pick them, so a
     * quota-free request can fall through to the next account instead of failing on the first
     * one that happens to be broken. Threshold and rate-limit are ignored for the same reason
     * they are in [selectAny]: these requests consume no subscription usage.
     */
    suspend fun selectAnyOrder(userId: Int?, allowedGroups: Set<Int>?, personalFirst: Boolean = true, allowGlobal: Boolean = true, now: Instant = Instant.now()): List<AccountRuntime> = mutex.withLock {
        val usable = routingScope(userId, allowedGroups, allowGlobal, now).filter { it.health == AccountHealth.OK }
        val (personal, global) = usable.partition { userId != null && it.ownerId == userId }
        val byPriority = compareBy<AccountRuntime>({ it.priority }, { it.id })
        val ordered = if (personalFirst) personal.sortedWith(byPriority) + global.sortedWith(byPriority)
        else global.sortedWith(byPriority) + personal.sortedWith(byPriority)
        ordered
    }

    /** Why the pool couldn't serve, for choosing a client-facing status. */
    data class Availability(
        val enabledInScope: Int, val healthy: Int, val rateLimited: Int, val lostAccess: Int,
        val earliestReset: Instant?,
    )

    suspend fun availability(userId: Int?, allowedGroups: Set<Int>?, allowGlobal: Boolean = true, now: Instant = Instant.now()): Availability = mutex.withLock {
        val inScope = routingScope(userId, allowedGroups, allowGlobal, now)
        Availability(
            enabledInScope = inScope.size,
            healthy = inScope.count { it.health == AccountHealth.OK && !it.isHardLimited(now) },
            rateLimited = inScope.count { it.health == AccountHealth.OK && it.isHardLimited(now) },
            lostAccess = inScope.count { it.health != AccountHealth.OK },
            earliestReset = inScope.mapNotNull { account ->
                account.limit.rateLimitedUntil ?: account.limit.windows.values.mapNotNull { it.resetAt }.minOrNull()
            }.filter { it.isAfter(now) }.minOrNull(),
        )
    }

    /** Ordered candidates for a request: the preferred tier first, then the other. */
    private fun orderedCandidates(scope: List<AccountRuntime>, userId: Int?, personalFirst: Boolean, now: Instant): List<AccountRuntime> {
        val healthy = scope.filter { it.health == AccountHealth.OK && !it.isHardLimited(now) }
        val (personal, global) = healthy.partition { userId != null && it.ownerId == userId }
        // Resolved once per request rather than per tier: a setting flip between the two calls
        // would order the tiers by different rules and read as a routing bug.
        val strategy = SelectionStrategy.current()
        return if (personalFirst) tierOrder(personal, strategy, now) + tierOrder(global, strategy, now)
               else tierOrder(global, strategy, now) + tierOrder(personal, strategy, now)
    }

    /**
     * Within one tier: sorted by [strategy] (see [SelectionStrategy]), under-threshold first,
     * then the accounts that opted
     * into serving past their threshold ([AccountRuntime.overThreshold]), and only then — as a
     * last resort — the ones that are over threshold without the flag but whose windows upstream
     * still reports as usable. The threshold is a *rotation* point, not a hard stop: dropping
     * such an account outright answered 503 while it still had a fifth of its 5h window left.
     * An account whose window is REJECTED or fully consumed stays out; there is nothing left
     * there to serve with.
     */
    internal fun tierOrder(
        tier: List<AccountRuntime>,
        strategy: SelectionStrategy = SelectionStrategy.PRIORITY,
        now: Instant = Instant.now(),
    ): List<AccountRuntime> {
        val sorted = tier.sortedWith(candidateOrder(strategy, now))
        // API keys have no windows and therefore no threshold: they are always "under".
        // An account not allowed onto paid credits leaves selection the moment it would need
        // them: a spent window bills every further request at API rates.
        val under = sorted.filter { it.isApiKey || (it.usageForSelection() < it.threshold && (it.allowCredits || !it.onCredits())) }
        val over = sorted.filter { !it.isApiKey && it.usageForSelection() >= it.threshold }
        return under + over.filter { it.overThreshold && (it.allowCredits || it.servesFree()) } +
            over.filter { !it.overThreshold && it.hasHeadroom() && (it.allowCredits || !it.onCredits()) }
    }

    private fun AccountRuntime.onCredits(): Boolean = limit.overage?.inUse == true

    /** Room left without touching paid credits. */
    private fun AccountRuntime.servesFree(): Boolean = hasHeadroom() && !onCredits()

    /** Upstream still reports room: no window rejected, none fully consumed. */
    private fun AccountRuntime.hasHeadroom(): Boolean = limit.windows.values.none {
        it.status == LimitStatus.REJECTED || (it.usageFraction() ?: 0.0) >= 1.0
    }

    private fun routingScope(userId: Int?, allowedGroups: Set<Int>?, allowGlobal: Boolean, now: Instant): List<AccountRuntime> {
        val enabled = accounts.values.filter { it.enabled }
        val owned = enabled.filter { userId != null && it.ownerId == userId }
        if (!allowGlobal) return owned
        val pooled = enabled.filter { canUseGlobal(it, allowedGroups) }
        // Check the immutable snapshot's egress before consulting the DB. A safe row cannot make
        // an older snapshot with a custom upstream or proxy eligible.
        val loans = if (userId == null) emptyList() else pooled.filter { it.ownerId != userId && it.hasBorrowableSnapshot(now) }
        val borrowable = AccountRepo.borrowableOwners(loans.map { it.id }, now)
        return owned + pooled.filter { it.ownerId == null } + loans.filter { it.ownerId == borrowable[it.id] }
    }

    /** A user may use an ungrouped global account always, or a grouped one only if its group is allowed. */
    private fun canUseGlobal(a: AccountRuntime, allowedGroups: Set<Int>?): Boolean {
        if (allowedGroups == null) return true          // null = all groups (admin)
        val g = a.groupId ?: return true                // ungrouped accounts are open to all
        return g in allowedGroups
    }

    /** Nearest upcoming reset for a given window across the global pool (dashboard hint). */
    suspend fun nextReset(kind: org.claudeproxy.model.WindowKind, now: Instant = Instant.now()): Instant? = mutex.withLock {
        accounts.values.filter { it.ownerId == null }
            .mapNotNull { it.limit.window(kind)?.resetAt }.filter { it.isAfter(now) }.minOrNull()
    }

    /** Nearest upcoming reset for a given window across a user's personal accounts. */
    suspend fun nextResetOwned(userId: Int, kind: org.claudeproxy.model.WindowKind, now: Instant = Instant.now()): Instant? = mutex.withLock {
        accounts.values.filter { it.ownerId == userId }
            .mapNotNull { it.limit.window(kind)?.resetAt }.filter { it.isAfter(now) }.minOrNull()
    }

    /** Merge freshly-observed limit state into an account and persist it. */
    suspend fun updateLimit(id: Int, newLimit: LimitState) {
        val updated = mutex.withLock {
            val cur = accounts[id] ?: return@withLock null
            // An API key's `anthropic-ratelimit-*` headers are per-minute token/request limits, not
            // subscription windows — keeping them painted a "5h" bar that rotated a key out over a
            // momentary burst. Only the 429 cooldown applies to a key.
            val limit = if (cur.isApiKey) newLimit.copy(windows = emptyMap(), overage = null, grace = null) else newLimit
            val merged = cur.copy(limit = limit.copy(updatedAt = limit.updatedAt ?: Instant.now()))
            accounts = accounts + (id to merged)
            merged
        } ?: return
        runCatching { AccountRepo.persistLimit(id, updated.limit) }
            .onFailure { log.warn("persist limit failed for {}: {}", id, it.message) }
        org.claudeproxy.live.LiveBus.publish(org.claudeproxy.live.LiveEvent.LimitUpdated(id, updated.ownerId))
        // Append utilization history points for the trend graphs (throttled internally).
        updated.limit.windows.forEach { (kind, w) ->
            w.utilization?.let {
                org.claudeproxy.repo.WindowSnapshotRepo.record(id,kind,it,
                    now=w.updatedAt ?: updated.limit.updatedAt ?: Instant.now(),resetAt=w.resetAt)
            }
        }
    }

    /** Mark an account hard rate-limited until the given reset instant (429 handling). */
    suspend fun markRateLimited(id: Int, until: Instant?) {
        val updated = mutex.withLock {
            val cur = accounts[id] ?: return@withLock null
            val merged = cur.copy(
                limit = cur.limit.copy(
                    rateLimitedUntil = until ?: cur.limit.rateLimitedUntil,
                    updatedAt = Instant.now(),
                ),
            )
            accounts = accounts + (id to merged)
            merged
        } ?: return
        runCatching { AccountRepo.persistLimit(id, updated.limit) }
        org.claudeproxy.live.LiveBus.publish(org.claudeproxy.live.LiveEvent.LimitUpdated(id, updated.ownerId))
        log.warn("Account {} hard rate-limited until {}", id, until)
    }

    /** Serialize the credential check and both writes with reauthorization and reload. */
    internal suspend fun saveRefresh(expected: AccountRuntime, secret: AccountSecret, accountUuid: String?): Boolean = mutex.withLock {
        val cur = currentCredentials(expected) ?: return@withLock false
        if (!AccountRepo.updateRefreshedCredentials(cur, secret)) return@withLock false
        accounts = accounts + (cur.id to cur.copy(secret = secret, health = AccountHealth.OK))
        if (accountUuid != null) fillAccountUuid(cur.id, accountUuid)
        true
    }

    internal suspend fun saveCredentialHealth(expected: AccountRuntime, health: AccountHealth): Boolean = mutex.withLock {
        val cur = currentCredentials(expected) ?: return@withLock false
        if (!AccountRepo.updateCredentialHealth(cur, health)) return@withLock false
        accounts = accounts + (cur.id to cur.copy(health = health))
        true
    }

    internal suspend fun saveProfileUuid(expected: AccountRuntime, accountUuid: String): Boolean = mutex.withLock {
        val cur = currentCredentials(expected) ?: return@withLock false
        fillAccountUuid(cur.id, accountUuid)
    }

    private fun fillAccountUuid(id: Int, accountUuid: String): Boolean {
        val cur = accounts.getValue(id)
        if (cur.accountUuid != null || !AccountRepo.fillAccountUuid(cur, accountUuid)) return false
        accounts = accounts + (id to cur.copy(accountUuid = accountUuid))
        return true
    }

    private fun currentCredentials(expected: AccountRuntime): AccountRuntime? =
        accounts[expected.id]?.takeIf { it.type == expected.type && it.secret == expected.secret }

    internal suspend fun reauthorize(
        expected: AccountRuntime, accountUuid: String, secret: AccountSecret,
    ): Boolean = mutex.withLock {
        val cur = accounts[expected.id]?.takeUnless { it.isApiKey } ?: return@withLock false
        // For a legacy row, the lookup proved the identity of the old credentials. Use the
        // proof only while those credentials are current, unless the same identity was backfilled.
        val expectedUuid = cur.accountUuid
        if (expectedUuid != null) {
            if (!expectedUuid.equals(accountUuid, ignoreCase = true)) return@withLock false
        } else if (expected.accountUuid != null || currentCredentials(expected) == null) {
            return@withLock false
        }
        val type = AccountRepo.reauthorize(cur, accountUuid, secret) ?: return@withLock false
        accounts = accounts + (cur.id to cur.copy(type = type, secret = secret, accountUuid = accountUuid, health = AccountHealth.OK))
        true
    }

    suspend fun setHealth(id: Int, health: AccountHealth) {
        mutex.withLock {
            val cur = accounts[id] ?: return@withLock
            accounts = accounts + (id to cur.copy(health = health))
        }
    }

    private fun AccountRuntime.isHardLimited(now: Instant): Boolean {
        val until = limit.rateLimitedUntil ?: return false
        return until.isAfter(now)
    }

    /** Usage value used for threshold comparison; unknown/API-key => 0 (freely usable). */
    private fun AccountRuntime.usageForSelection(): Double =
        limit.usageFraction() ?: 0.0
}
