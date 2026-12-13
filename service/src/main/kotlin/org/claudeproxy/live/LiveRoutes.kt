package org.claudeproxy.live

import io.ktor.http.HttpHeaders
import io.ktor.http.HttpStatusCode
import io.ktor.server.application.Application
import io.ktor.server.application.createRouteScopedPlugin
import io.ktor.server.application.install
import io.ktor.server.response.respond
import io.ktor.server.routing.Route
import io.ktor.server.routing.get
import io.ktor.server.routing.route
import io.ktor.server.websocket.WebSockets
import io.ktor.server.websocket.webSocket
import io.ktor.websocket.CloseReason
import io.ktor.websocket.Frame
import io.ktor.websocket.close
import kotlinx.serialization.Serializable
import org.claudeproxy.api.MessageResponse
import org.claudeproxy.auth.activeUser
import org.claudeproxy.auth.currentUser
import org.claudeproxy.auth.originMatches
import org.claudeproxy.auth.requireUser
import org.claudeproxy.auth.userSession
import org.claudeproxy.datapath.ActiveSessions
import org.claudeproxy.model.Permission
import kotlin.time.Duration.Companion.seconds

@Serializable
data class SessionCountsDto(val proxy: Int, val routing: Int)

/** In-flight datapath requests: always the caller's own, and the pool-wide figure for pool viewers. */
@Serializable
data class LiveSessionsDto(val own: SessionCountsDto, val global: SessionCountsDto? = null)

fun Application.installLiveSockets() {
    install(WebSockets) {
        // Below the usual 60s idle cut of nginx, CDNs and corporate proxies, so an idle panel
        // tab keeps its socket; a peer that stops answering pings is dropped after `timeout`.
        pingPeriodMillis = 25.seconds.inWholeMilliseconds
        timeoutMillis = 60.seconds.inWholeMilliseconds
        masking = false
        // Inbound only (Ktor applies it to the frame reader): client frames are tiny commands,
        // while outgoing snapshots can be far larger and are not limited by this.
        maxFrameSize = 64 * 1024
    }
}

private class HandshakeGuardConfig {
    var trustedHosts: Set<String> = emptySet()
}

/**
 * Runs before the upgrade, so a refused handshake is a plain HTTP 403/401 and no socket is ever
 * opened. The Origin check is what stops cross-site WebSocket hijacking: the handshake is a GET
 * that browsers send cross-site *with* the session cookie and without any CORS preflight, so the
 * cookie alone proves nothing. Browsers always send Origin on a WebSocket handshake; a request
 * without one is not from the panel and is refused too.
 */
private val HandshakeGuard = createRouteScopedPlugin("LiveHandshakeGuard", ::HandshakeGuardConfig) {
    val trusted = pluginConfig.trustedHosts
    onCall { call ->
        val origin = call.request.headers[HttpHeaders.Origin]
        if (origin == null || !call.originMatches(origin, trusted)) {
            call.respond(HttpStatusCode.Forbidden, MessageResponse("Cross-origin WebSocket refused"))
        } else if (call.currentUser() == null) {
            call.respond(HttpStatusCode.Unauthorized, MessageResponse("Not authenticated"))
        }
    }
}

/**
 * `GET /api/ws` — the admin panel's live socket (see [LiveConnection] for the protocol) — and
 * `GET /api/live/sessions`, the small payload behind its `sessions` topic.
 */
fun Route.liveRoutes(trustedHosts: Set<String>, config: LiveConfig = LiveConfig()) {
    get("/api/live/sessions") {
        val user = call.requireUser()
        val own = ActiveSessions.countsForUser(user.id)
        // The pool payloads already show the global figure to these permissions.
        val global = if (user.permissions.any { it == Permission.ACCOUNTS_VIEW || it == Permission.POOL_GLOBAL_USE }) {
            ActiveSessions.counts().let { SessionCountsDto(it.proxy, it.routing) }
        } else null
        call.respond(LiveSessionsDto(SessionCountsDto(own.proxy, own.routing), global))
    }
    route("/api/ws") {
        install(HandshakeGuard) { this.trustedHosts = trustedHosts }
        webSocket {
            // The guard checked this a moment ago; re-read rather than trust a race with a logout.
            val session = call.userSession()
            val user = session?.activeUser()
                ?: return@webSocket close(CloseReason(LiveConnection.CLOSE_SESSION_ENDED, "session ended"))
            LiveConnection(call.application, call.request, session, user, config).run(
                incoming,
                send = { outgoing.send(Frame.Text(it)) },
                close = { close(it) },
            )
        }
    }
}
