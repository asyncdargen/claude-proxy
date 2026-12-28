package org.claudeproxy.repo

import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import java.util.concurrent.atomic.AtomicLong
import kotlin.time.Duration.Companion.seconds
import kotlin.time.TimeMark
import kotlin.time.TimeSource

/** One shared dashboard read per burst. Live limits, sessions and billing never use this cache. */
internal class PoolUsageCache(
    private val clock: TimeSource = TimeSource.Monotonic,
    private val load: () -> Map<Int, Totals>,
) {
    private class Snapshot(val version: Long, val at: TimeMark, val totals: Map<Int, Totals>)

    private val mutex = Mutex()
    private val version = AtomicLong()
    private var cached: Snapshot? = null

    suspend fun get(): Map<Int, Totals> = mutex.withLock {
        val current = version.get()
        val entry = cached
        if (entry != null && entry.version == current && entry.at.elapsedNow() < 5.seconds) {
            return@withLock entry.totals
        }
        // Tag the result with the version BEFORE the query. A concurrent write supersedes it
        // without waiting for this database read or losing its invalidation.
        val totals = load()
        cached = Snapshot(current, clock.markNow(), totals)
        totals
    }

    fun invalidate() {
        version.incrementAndGet()
    }
}
