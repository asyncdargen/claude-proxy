package org.claudeproxy.repo

import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Job
import kotlinx.coroutines.delay
import kotlinx.coroutines.isActive
import kotlinx.coroutines.launch
import org.claudeproxy.db.UsageEvents
import org.claudeproxy.db.UsageHourly
import org.claudeproxy.db.UsageRollupState
import org.jetbrains.exposed.sql.SqlExpressionBuilder.greaterEq
import org.jetbrains.exposed.sql.SqlExpressionBuilder.less
import org.jetbrains.exposed.sql.Transaction
import org.jetbrains.exposed.sql.and
import org.jetbrains.exposed.sql.batchInsert
import org.jetbrains.exposed.sql.deleteWhere
import org.jetbrains.exposed.sql.min
import org.jetbrains.exposed.sql.transactions.TransactionManager
import org.jetbrains.exposed.sql.transactions.transaction
import org.jetbrains.exposed.sql.vendors.PostgreSQLDialect
import org.slf4j.LoggerFactory
import java.sql.Connection
import java.time.Duration
import java.time.Instant
import java.time.ZoneId
import java.time.temporal.ChronoUnit

/** Running sums of a group of usage events: a rollup row, a read's group, or both merged. */
internal class UsageSums {
    var requests = 0L; var input = 0L; var output = 0L; var cacheRead = 0L; var cacheWrite = 0L; var cost = 0.0
    var last: Instant? = null

    fun add(requests: Long, input: Long, output: Long, cacheRead: Long, cacheWrite: Long, cost: Double, last: Instant?) {
        this.requests += requests; this.input += input; this.output += output
        this.cacheRead += cacheRead; this.cacheWrite += cacheWrite; this.cost += cost
        if (last != null && this.last.let { it == null || last > it }) this.last = last
    }

    val totals: Totals get() = Totals(requests, input, output, cacheRead, cacheWrite, cost)
}

/**
 * Keeps [UsageHourly] up to date from [UsageEvents]. Each pass summarizes closed hours from the
 * watermark in one transaction per day of events, then advances the watermark. Writes that can
 * change covered events invalidate the watermark and derived rows in the same transaction,
 * including writes by older code. [UsageRepo] adds events past the watermark and reads raw events
 * during a rebuild.
 */
object UsageRollup {
    private val log = LoggerFactory.getLogger("UsageRollup")
    /** Keep recently closed hours raw so ordinary commits near the hour boundary avoid a rebuild. */
    private val FINALIZATION_DELAY: Duration = Duration.ofHours(2)
    /** One transaction per day while catching up, so a first pass over a long history holds neither a long transaction nor that history in memory. */
    private val CHUNK: Duration = Duration.ofDays(1)
    private val ZONE_TRANSITION_MARGIN: Duration = Duration.ofDays(1)
    private val INTERVAL: Duration = Duration.ofMinutes(5)

    /** The first hour the rollup does not cover, or null until a pass establishes coverage. */
    fun through(): Instant? = UsageRollupState.through()

    /** The watermark, rollup and raw tail must be read from the same snapshot. */
    internal fun <T> read(block: Transaction.() -> T): T =
        transactionWithIsolation(Connection.TRANSACTION_REPEATABLE_READ, block)

    private fun <T> transactionWithIsolation(isolation: Int, block: Transaction.() -> T): T {
        val db = TransactionManager.currentOrNull()?.db ?: TransactionManager.defaultDatabase
        return if (db?.dialect is PostgreSQLDialect) {
            transaction(transactionIsolation = isolation, db = db, statement = block)
        } else {
            transaction(db = db, statement = block)
        }
    }

    internal fun readThrough(): Instant? {
        val tx = TransactionManager.current()
        // A nested call inherits its caller's isolation. Read raw events if there is no stable snapshot.
        if (tx.db.dialect is PostgreSQLDialect && tx.transactionIsolation < Connection.TRANSACTION_REPEATABLE_READ) return null
        return through()
    }

    fun start(scope: CoroutineScope): Job = scope.launch {
        while (isActive) {
            runCatching { rollUp() }.onFailure { log.warn("usage rollup failed: {}", it.message) }
            delay(INTERVAL.toMillis())
        }
    }

    /** Brings the rollup up to the latest hour past the finalization delay. */
    fun rollUp(now: Instant = Instant.now()) {
        val target = now.truncatedTo(ChronoUnit.HOURS).minus(FINALIZATION_DELAY)
        // PostgreSQL takes a fresh snapshot after waiting for any append to commit.
        while (transactionWithIsolation(Connection.TRANSACTION_READ_COMMITTED) {
            UsageRollupState.lock(this)
            pass(target)
        }) Unit
    }

    /** One chunk. True while there is more to catch up. */
    private fun pass(target: Instant): Boolean {
        val through = through()
        val rules = ZoneId.systemDefault().rules
        val first = if (through == null || !rules.isFixedOffset) firstEventHour() else null
        // The database stores local timestamps. A clock change can reorder or duplicate hour
        // boundaries, so allow a day around the endpoints for ambiguous local timestamp decoding.
        val transition = first?.let { rules.nextTransition(it.minus(ZONE_TRANSITION_MARGIN)) }
        if (transition != null && transition.instant < target.plus(ZONE_TRANSITION_MARGIN)) {
            if (through != null) UsageRollupState.invalidate()
            return false
        }
        if (through != null && through >= target) return false
        val from = through ?: first ?: run { UsageRollupState.advance(target); return false }
        val to = minOf(from.plus(CHUNK), target)
        UsageHourly.deleteWhere { (UsageHourly.hour greaterEq from) and (UsageHourly.hour less to) }
        val groups = HashMap<List<Any?>, UsageSums>()
        UsageEvents.select(
            UsageEvents.ts, UsageEvents.accountId, UsageEvents.userId, UsageEvents.model, UsageEvents.sourceCol,
            UsageEvents.tokenId, UsageEvents.inputTokens, UsageEvents.outputTokens, UsageEvents.cacheReadTokens,
            UsageEvents.cacheWriteTokens, UsageEvents.cost,
        ).where { (UsageEvents.ts greaterEq from) and (UsageEvents.ts less to) }.forEach { row ->
            val ts = row[UsageEvents.ts]
            val key = listOf(
                ts.truncatedTo(ChronoUnit.HOURS), row[UsageEvents.accountId], row[UsageEvents.userId], row[UsageEvents.model],
                row[UsageEvents.sourceCol], row[UsageEvents.tokenId],
            )
            groups.getOrPut(key) { UsageSums() }.add(
                1, row[UsageEvents.inputTokens], row[UsageEvents.outputTokens], row[UsageEvents.cacheReadTokens],
                row[UsageEvents.cacheWriteTokens], row[UsageEvents.cost], ts,
            )
        }
        UsageHourly.batchInsert(groups.entries, shouldReturnGeneratedValues = false) { (key, sums) ->
            this[UsageHourly.hour] = key[0] as Instant
            this[UsageHourly.accountId] = key[1] as Int
            this[UsageHourly.userId] = key[2] as Int?
            this[UsageHourly.model] = key[3] as String?
            this[UsageHourly.sourceCol] = key[4] as String
            this[UsageHourly.tokenId] = key[5] as Int?
            this[UsageHourly.requests] = sums.requests
            this[UsageHourly.inputTokens] = sums.input
            this[UsageHourly.outputTokens] = sums.output
            this[UsageHourly.cacheReadTokens] = sums.cacheRead
            this[UsageHourly.cacheWriteTokens] = sums.cacheWrite
            this[UsageHourly.cost] = sums.cost
            this[UsageHourly.lastTs] = sums.last!!
        }
        UsageRollupState.advance(to)
        return to < target
    }

    private fun firstEventHour(): Instant? {
        val first = UsageEvents.ts.min()
        return UsageEvents.select(first).firstOrNull()?.get(first)?.truncatedTo(ChronoUnit.HOURS)
    }

    /** Whether every offset [zone] takes in [from, to) is a whole number of hours, so an hour of the rollup falls on a single local day. */
    fun wholeHours(zone: ZoneId, from: Instant, to: Instant): Boolean {
        val rules = zone.rules
        if (rules.getOffset(from).totalSeconds % 3600 != 0) return false
        var t = from
        while (true) {
            val next = rules.nextTransition(t) ?: return true
            if (next.instant >= to) return true
            if (next.offsetAfter.totalSeconds % 3600 != 0) return false
            t = next.instant
        }
    }
}
