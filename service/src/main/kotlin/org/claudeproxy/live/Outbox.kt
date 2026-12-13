package org.claudeproxy.live

import kotlinx.coroutines.channels.Channel

/**
 * A socket's outgoing frames, bounded no matter how slowly the browser reads.
 *
 * Two lanes: topic snapshots are *conflated* — only the newest frame per topic is kept, since an
 * older pool snapshot is worthless once a newer one exists — and everything else (request
 * answers, events) sits in a FIFO capped at [capacity] that drops its oldest entry when full. A
 * dropped answer just times out on the client, which falls back to HTTP for it; a dropped event
 * only means one refetch is skipped until the next one.
 */
class Outbox(private val capacity: Int = 256) {
    private val lock = Any()
    private val queue = ArrayDeque<String>()
    private val snapshots = LinkedHashMap<String, String>()
    private val signal = Channel<Unit>(Channel.CONFLATED)

    @Volatile
    var dropped: Long = 0
        private set

    fun send(frame: String) {
        synchronized(lock) {
            if (queue.size >= capacity) { queue.removeFirst(); dropped++ }
            queue.addLast(frame)
        }
        signal.trySend(Unit)
    }

    /** Replace whatever snapshot of [topic] is still waiting to go out. */
    fun snapshot(topic: String, frame: String) {
        synchronized(lock) {
            snapshots.remove(topic)
            snapshots[topic] = frame
        }
        signal.trySend(Unit)
    }

    /** Forget a pending snapshot (the client unsubscribed before it went out). */
    fun discard(topic: String) {
        synchronized(lock) { snapshots.remove(topic) }
    }

    /** Pending frames without waiting; empty when there are none. */
    fun drain(): List<String> = synchronized(lock) {
        if (queue.isEmpty() && snapshots.isEmpty()) return emptyList()
        val out = ArrayList<String>(queue.size + snapshots.size)
        out.addAll(queue)
        out.addAll(snapshots.values)
        queue.clear()
        snapshots.clear()
        out
    }

    /** Suspends until at least one frame is pending, then takes them all. */
    suspend fun next(): List<String> {
        while (true) {
            val batch = drain()
            if (batch.isNotEmpty()) return batch
            signal.receive()
        }
    }

    fun close() {
        signal.close()
        synchronized(lock) { queue.clear(); snapshots.clear() }
    }
}
