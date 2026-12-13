package org.claudeproxy.live

import io.ktor.http.ContentType
import io.ktor.http.HttpStatusCode
import io.ktor.http.Parameters
import io.ktor.http.decodeURLPart
import io.ktor.http.formUrlEncode
import io.ktor.http.isSuccess
import io.ktor.server.application.Application
import io.ktor.server.request.ApplicationRequest
import io.ktor.websocket.CloseReason
import io.ktor.websocket.Frame
import io.ktor.websocket.readText
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Job
import kotlinx.coroutines.cancelChildren
import kotlinx.coroutines.channels.Channel
import kotlinx.coroutines.channels.ReceiveChannel
import kotlinx.coroutines.coroutineScope
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.onSubscription
import kotlinx.coroutines.isActive
import kotlinx.coroutines.launch
import kotlinx.coroutines.sync.Semaphore
import kotlinx.coroutines.sync.withPermit
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.put
import org.claudeproxy.auth.UserSession
import org.claudeproxy.auth.activeUser
import org.claudeproxy.model.Permission
import org.claudeproxy.repo.UserAuth
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.atomic.AtomicInteger
import kotlin.time.Duration
import kotlin.time.Duration.Companion.seconds

/** Timings of a live socket; tests shrink them. */
data class LiveConfig(
    /** Minimum gap between two pushes of one topic to one socket (the debounce). */
    val minInterval: Duration = 1.seconds,
    /** Snapshot topics are re-read this often even without an event (health flips, refreshes…). */
    val resyncEvery: Duration = 15.seconds,
    /** How often the socket's cookie is re-validated (logout, password change, disable, expiry). */
    val authEvery: Duration = 10.seconds,
)

/**
 * One panel tab's live socket, after the handshake was authenticated.
 *
 * Protocol (JSON text frames):
 *  client → server
 *   - `{"op":"sub","topic":T}` / `{"op":"unsub","topic":T}`
 *   - `{"op":"get","id":ID,"path":"/api/…","query":{k: v | [v…]}}` — a GET through the real pipeline
 *  server → client
 *   - `{"op":"hello","userId":N,"topics":[…]}` once, when the socket is ready
 *   - `{"op":"snap","topic":T,"data":…}` — snapshot topics: once on `sub`, then on every change
 *   - `{"op":"event","topic":T,"data":…}` — event topics
 *   - `{"op":"res","id":ID,"status":S,"body":…}` — the answer to a `get`
 *   - `{"op":"error","topic":T?,"status":S,"message":…}` — a refused `sub` (the topic is dropped)
 *     or an unreadable frame
 *
 * Snapshot topics are plain GET routes run under the socket's own cookie (see [InProcessGet]), so
 * a push carries exactly the bytes and the permission checks of the HTTP GET; a change is detected
 * by comparing the body with the last one sent. Event topics are filtered here, against the
 * user's permissions, re-read every [LiveConfig.authEvery].
 */
class LiveConnection(
    private val application: Application,
    private val handshake: ApplicationRequest,
    private val session: UserSession,
    initialUser: UserAuth,
    private val config: LiveConfig = LiveConfig(),
) {
    @Volatile
    private var user: UserAuth = initialUser
    private val outbox = Outbox()
    private val snapshots = ConcurrentHashMap<String, SnapshotSub>()
    private val events = ConcurrentHashMap<String, EventSub>()
    private val requestSlots = Semaphore(MAX_PARALLEL_GETS)
    private val pendingGets = AtomicInteger(0)
    private val authCheckNow = Channel<Unit>(Channel.CONFLATED)
    private lateinit var scope: CoroutineScope
    private lateinit var closeSocket: suspend (CloseReason) -> Unit

    suspend fun run(incoming: ReceiveChannel<Frame>, send: suspend (String) -> Unit, close: suspend (CloseReason) -> Unit) = coroutineScope {
        scope = this
        closeSocket = close
        try {
            launch { while (isActive) outbox.next().forEach { send(it) } }
            val listening = CompletableDeferred<Unit>()
            launch { LiveBus.events.onSubscription { listening.complete(Unit) }.collect(::onEvent) }
            launch { while (isActive) { delay(config.resyncEvery); snapshots.values.forEach { it.markDirty() } } }
            launch {
                while (isActive) {
                    kotlinx.coroutines.withTimeoutOrNull(config.authEvery) { authCheckNow.receive() }
                    if (!revalidate()) return@launch
                }
            }
            // "hello" only once the bus is listening, so nothing a client triggers after it is missed.
            listening.await()
            outbox.send(buildJsonObject {
                put("op", "hello")
                put("userId", user.id)
                put("topics", JsonArray((SNAPSHOT_TOPICS.keys + EVENT_TOPICS).map(::JsonPrimitive)))
            }.toString())
            for (frame in incoming) {
                if (frame is Frame.Text) handle(frame.readText())
            }
        } finally {
            coroutineContext.cancelChildren()
            outbox.close()
        }
    }

    /** False (and the socket closed) once the cookie no longer names an active session. */
    private suspend fun revalidate(): Boolean {
        val fresh = runCatching { session.activeUser() }.getOrElse { return true } // a DB hiccup is not a logout
        if (fresh != null) { user = fresh; return true }
        endSession()
        return false
    }

    private suspend fun endSession() {
        // 4401: the client must not reconnect with this cookie; its next HTTP call sees the 401.
        runCatching { closeSocket(CloseReason(CLOSE_SESSION_ENDED, "session ended")) }
        scope.coroutineContext.cancelChildren()
    }

    // ---- client frames ----

    private fun handle(text: String) {
        if (text.length > MAX_FRAME_CHARS) return sendError(null, 413, "frame too large")
        val msg = runCatching { Json.parseToJsonElement(text) as JsonObject }.getOrNull()
            ?: return sendError(null, 400, "frame is not a JSON object")
        when (msg.string("op")) {
            "sub" -> subscribe(msg.string("topic") ?: return sendError(null, 400, "topic required"))
            "unsub" -> unsubscribe(msg.string("topic") ?: return sendError(null, 400, "topic required"))
            "get" -> get(msg)
            else -> sendError(null, 400, "unknown op")
        }
    }

    private fun subscribe(topic: String) {
        when (topic) {
            in SNAPSHOT_TOPICS -> snapshots.computeIfAbsent(topic) { SnapshotSub(it) }.markDirty()
            in EVENT_TOPICS -> events.computeIfAbsent(topic) { EventSub(it) }
            else -> sendError(topic, 404, "unknown topic")
        }
    }

    private fun unsubscribe(topic: String) {
        snapshots.remove(topic)?.job?.cancel()
        events.remove(topic)?.job?.cancel()
        outbox.discard(topic)
    }

    private fun get(msg: JsonObject) {
        val id = msg["id"] ?: return sendError(null, 400, "id required")
        val path = msg.string("path")
        if (path == null || !allowedPath(path)) return respond(id, 400, message("only GET /api/… paths are served over the socket"))
        val uri = runCatching { withQuery(path, msg["query"]) }.getOrElse { return respond(id, 400, message("bad query")) }
        if (pendingGets.incrementAndGet() > MAX_PENDING_GETS) {
            pendingGets.decrementAndGet()
            return respond(id, 429, message("too many requests in flight"))
        }
        scope.launch {
            try {
                val r = requestSlots.withPermit { InProcessGet.execute(application, handshake, uri) }
                val (status, body) = bodyOf(r)
                respond(id, status, body)
                if (r.status == HttpStatusCode.Unauthorized) authCheckNow.trySend(Unit)
            } finally {
                pendingGets.decrementAndGet()
            }
        }
    }

    private fun respond(id: JsonElement, status: Int, body: JsonElement) = outbox.send(buildJsonObject {
        put("op", "res"); put("id", id); put("status", status); put("body", body)
    }.toString())

    private fun sendError(topic: String?, status: Int, message: String) = outbox.send(buildJsonObject {
        put("op", "error"); topic?.let { put("topic", it) }; put("status", status); put("message", message)
    }.toString())

    // ---- bus ----

    private fun onEvent(e: LiveEvent) {
        val kind = when (e) {
            is LiveEvent.UsageRecorded -> Trigger.USAGE
            is LiveEvent.LimitUpdated -> Trigger.LIMITS
            LiveEvent.SessionsChanged -> Trigger.SESSIONS
            LiveEvent.PoolReloaded -> Trigger.POOL
        }
        snapshots.values.forEach { if (kind in SNAPSHOT_TOPICS.getValue(it.topic)) it.markDirty() }
        when (e) {
            is LiveEvent.UsageRecorded -> events["usage"]?.takeIf { canSeeUsage(e) }
                ?.offer(buildJsonObject { put("source", e.source); put("userId", e.userId) })
            is LiveEvent.LimitUpdated -> events["limits"]?.takeIf { canSeeLimit(e) }
                ?.offer(buildJsonObject { put("accountId", e.accountId) })
            else -> Unit
        }
    }

    private fun canSeeUsage(e: LiveEvent.UsageRecorded): Boolean =
        (e.userId != null && e.userId == user.id) || Permission.STATS_VIEW in user.permissions

    /** Global accounts: whoever can see the pool; personal ones: the owner and user admins. */
    private fun canSeeLimit(e: LiveEvent.LimitUpdated): Boolean {
        val perms = user.permissions
        return when (e.ownerId) {
            null -> perms.any { it in POOL_VIEWERS || it == Permission.STATS_VIEW_ACCOUNTS }
            user.id -> true
            else -> Permission.USERS_MANAGE in perms
        }
    }

    // ---- topics ----

    private fun pathOf(topic: String): String = when (topic) {
        // Same payload either way; /my/global-pool is the variant for POOL_GLOBAL_USE holders.
        "pool" -> if (Permission.ACCOUNTS_VIEW in user.permissions) "/api/accounts" else "/api/my/global-pool"
        "my-accounts" -> "/api/my/accounts"
        "sessions" -> "/api/live/sessions"
        else -> error("no path for $topic")
    }

    private inner class SnapshotSub(val topic: String) {
        private val dirty = Channel<Unit>(Channel.CONFLATED)
        private var last: String? = null
        val job: Job = scope.launch {
            while (isActive) {
                dirty.receive()
                val r = InProcessGet.execute(application, handshake, pathOf(topic))
                if (r.status == HttpStatusCode.Unauthorized) { endSession(); return@launch }
                if (!r.status.isSuccess()) {
                    snapshots.remove(topic, this@SnapshotSub)
                    sendError(topic, r.status.value, bodyOf(r).second.messageOr(r.status.description))
                    return@launch
                }
                val text = r.body.decodeToString()
                if (text != last) {
                    last = text
                    val data = runCatching { Json.parseToJsonElement(text) }.getOrElse { JsonPrimitive(text) }
                    outbox.snapshot(topic, buildJsonObject { put("op", "snap"); put("topic", topic); put("data", data) }.toString())
                }
                delay(config.minInterval)
            }
        }

        fun markDirty() { dirty.trySend(Unit) }
    }

    /** Coalesces an event topic: at most one burst per [LiveConfig.minInterval], duplicates folded. */
    private inner class EventSub(val topic: String) {
        private val lock = Any()
        private val pending = LinkedHashSet<JsonObject>()
        private val signal = Channel<Unit>(Channel.CONFLATED)
        val job: Job = scope.launch {
            while (isActive) {
                signal.receive()
                val batch = synchronized(lock) { pending.toList().also { pending.clear() } }
                batch.forEach { data ->
                    outbox.send(buildJsonObject { put("op", "event"); put("topic", topic); put("data", data) }.toString())
                }
                delay(config.minInterval)
            }
        }

        fun offer(data: JsonObject) {
            synchronized(lock) { if (pending.size < MAX_PENDING_EVENTS) pending.add(data) }
            signal.trySend(Unit)
        }
    }

    private enum class Trigger { USAGE, LIMITS, SESSIONS, POOL }

    companion object {
        const val CLOSE_SESSION_ENDED: Short = 4401
        private const val MAX_FRAME_CHARS = 16 * 1024
        private const val MAX_PARALLEL_GETS = 4
        private const val MAX_PENDING_GETS = 32
        private const val MAX_PENDING_EVENTS = 64
        private val POOL_VIEWERS = setOf(Permission.ACCOUNTS_VIEW, Permission.POOL_GLOBAL_USE)

        /** Snapshot topic → the bus events that may change it. */
        private val SNAPSHOT_TOPICS: Map<String, Set<Trigger>> = mapOf(
            "pool" to setOf(Trigger.USAGE, Trigger.LIMITS, Trigger.SESSIONS, Trigger.POOL),
            "my-accounts" to setOf(Trigger.USAGE, Trigger.LIMITS, Trigger.SESSIONS, Trigger.POOL),
            "sessions" to setOf(Trigger.SESSIONS),
        )
        private val EVENT_TOPICS = setOf("usage", "limits")

        private val SEGMENT = Regex("^[A-Za-z0-9._~%:@!$&'()*+,;=-]+$")

        /**
         * GET /api/… only, in a plain shape: no empty or dot segments (encoded or not), no query or
         * fragment in the path (queries go in `query`). Never the socket itself, and none of the
         * browser-navigation auth endpoints — `/api/auth/me` aside, those set cookies.
         */
        internal fun allowedPath(path: String): Boolean {
            if (!path.startsWith("/api/") || path.length > 512) return false
            if (path == "/api/ws" || (path.startsWith("/api/auth/") && path != "/api/auth/me")) return false
            return path.substring(1).split('/').all { seg ->
                if (seg.isEmpty() || !SEGMENT.matches(seg)) return@all false
                val decoded = runCatching { seg.decodeURLPart() }.getOrNull() ?: return@all false
                decoded != "." && decoded != ".." && '/' !in decoded && '\\' !in decoded
            }
        }

        internal fun withQuery(path: String, query: JsonElement?): String {
            if (query == null || query is JsonNull) return path
            require(query is JsonObject)
            val params = Parameters.build {
                query.forEach { (k, v) ->
                    when (v) {
                        is JsonNull -> Unit
                        is JsonPrimitive -> append(k, v.content)
                        is JsonArray -> appendAll(k, v.map { it.jsonPrimitive.content })
                        is JsonObject -> throw IllegalArgumentException("nested query value")
                    }
                }
            }
            return if (params.isEmpty()) path else "$path?${params.formUrlEncode()}"
        }

        /** The answer as JSON: parsed for JSON responses, a string for text, refused for binaries. */
        internal fun bodyOf(r: InProcessResponse): Pair<Int, JsonElement> {
            if (r.body.isEmpty()) return r.status.value to JsonNull
            val type = r.contentType
            val text = r.body.decodeToString()
            return when {
                type == null || type.match(ContentType.Application.Json) ->
                    r.status.value to (runCatching { Json.parseToJsonElement(text) }.getOrNull() ?: JsonPrimitive(text))
                type.contentType == "text" -> r.status.value to JsonPrimitive(text)
                else -> 406 to message("binary response; fetch it over HTTP")
            }
        }

        private fun message(text: String): JsonElement = buildJsonObject { put("message", text) }

        private fun JsonElement.messageOr(fallback: String): String =
            ((this as? JsonObject)?.get("message") as? JsonPrimitive)?.contentOrNull ?: fallback

        private fun JsonObject.string(key: String): String? = (this[key] as? JsonPrimitive)?.contentOrNull
    }
}
