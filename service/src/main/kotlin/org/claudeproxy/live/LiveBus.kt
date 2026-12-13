package org.claudeproxy.live

import kotlinx.coroutines.channels.BufferOverflow
import kotlinx.coroutines.flow.MutableSharedFlow
import kotlinx.coroutines.flow.SharedFlow
import kotlinx.coroutines.flow.asSharedFlow

/** Something the admin panel may want to redraw for. Carries just enough to filter by permission. */
sealed interface LiveEvent {
    /** A usage row was written (any datapath). [userId] is whoever made the request. */
    data class UsageRecorded(val source: String, val userId: Int?, val accountId: Int) : LiveEvent

    /** An account's limit state changed (response headers, probe, 429). [ownerId] null = global account. */
    data class LimitUpdated(val accountId: Int, val ownerId: Int?) : LiveEvent

    /** A datapath request started or finished streaming. */
    data object SessionsChanged : LiveEvent

    /** The pool was reloaded from the DB (account created, edited, deleted). */
    data object PoolReloaded : LiveEvent
}

/**
 * In-process fan-out from the hot paths to the live sockets. Publishing never suspends and never
 * blocks: [publish] is called from inside usage accounting and the account-pool mutex, so a slow
 * socket must not be able to push back on them. A subscriber that falls behind loses the oldest
 * events — harmless, because every event only means "something changed, re-read it", and the
 * sockets also resync on a timer.
 *
 * Single-process by design, like [org.claudeproxy.cache.MemoryCache]: a horizontally scaled
 * service would need a shared bus here.
 */
object LiveBus {
    private val flow = MutableSharedFlow<LiveEvent>(extraBufferCapacity = 1024, onBufferOverflow = BufferOverflow.DROP_OLDEST)

    val events: SharedFlow<LiveEvent> = flow.asSharedFlow()

    fun publish(event: LiveEvent) {
        flow.tryEmit(event)
    }
}
