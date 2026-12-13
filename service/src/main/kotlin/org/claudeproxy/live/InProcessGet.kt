package org.claudeproxy.live

import io.ktor.http.ContentType
import io.ktor.http.Headers
import io.ktor.http.HeadersBuilder
import io.ktor.http.HttpHeaders
import io.ktor.http.HttpMethod
import io.ktor.http.HttpStatusCode
import io.ktor.http.RequestConnectionPoint
import io.ktor.http.content.OutgoingContent
import io.ktor.http.parseQueryString
import io.ktor.server.application.Application
import io.ktor.server.engine.BaseApplicationCall
import io.ktor.server.engine.BaseApplicationRequest
import io.ktor.server.engine.BaseApplicationResponse
import io.ktor.server.request.ApplicationRequest
import io.ktor.server.request.RequestCookies
import io.ktor.server.response.ResponseHeaders
import io.ktor.utils.io.ByteChannel
import io.ktor.utils.io.ByteReadChannel
import io.ktor.utils.io.ByteWriteChannel
import io.ktor.utils.io.toByteArray
import kotlinx.coroutines.Deferred
import kotlinx.coroutines.async
import kotlinx.coroutines.coroutineScope
import kotlinx.coroutines.withTimeout
import kotlin.coroutines.CoroutineContext
import kotlin.coroutines.coroutineContext

/** What a GET answered: status, content type and the raw body bytes. */
class InProcessResponse(val status: HttpStatusCode, val contentType: ContentType?, val body: ByteArray)

/**
 * Runs `GET [uri]` through the application's real pipeline — plugins, sessions, routing, status
 * pages, every `requirePermission` — as if [origin]'s client had sent it, and captures the answer.
 *
 * This is how the live socket serves `get` requests and topic snapshots without a second copy of
 * any route: the socket's handshake carried the browser's cookie, and the synthetic call carries
 * the same cookie, so authorization is the HTTP authorization by construction (a revoked session
 * gets the same 401 the REST API would give). It is the same mechanism Ktor's own test engine
 * uses — a [BaseApplicationCall] fed to [Application.execute]; the engine-phase interceptor that
 * writes a response is already merged into the application's send pipeline by whichever engine
 * started it, Netty or the test host.
 *
 * Only a whitelist of request headers is copied over: the cookie, the forwarding headers the
 * routes and [io.ktor.server.plugins.forwardedheaders.ForwardedHeaders] read, and the panel's own
 * `Accept`/`X-Requested-With`. Response cookies are dropped — a GET has no business setting one,
 * and the socket could not deliver it anyway.
 */
object InProcessGet {
    private val COPIED = listOf(
        HttpHeaders.Cookie, HttpHeaders.Host, HttpHeaders.UserAgent, HttpHeaders.AcceptLanguage,
        HttpHeaders.XForwardedFor, HttpHeaders.XForwardedProto, HttpHeaders.XForwardedHost,
        HttpHeaders.XForwardedPort, HttpHeaders.Forwarded, "X-Real-IP",
    )

    private const val TIMEOUT_MS = 30_000L

    suspend fun execute(application: Application, origin: ApplicationRequest, uri: String): InProcessResponse = coroutineScope {
        val headers = Headers.build {
            COPIED.forEach { name -> origin.headers.getAll(name)?.let { appendAll(name, it) } }
            append(HttpHeaders.Accept, ContentType.Application.Json.toString())
            append("X-Requested-With", "claude-proxy-live")
        }
        val call = LoopbackCall(application, origin.local, uri, headers, coroutineContext)
        try {
            withTimeout(TIMEOUT_MS) { application.execute(call, Unit) }
        } catch (e: kotlinx.coroutines.TimeoutCancellationException) {
            return@coroutineScope InProcessResponse(HttpStatusCode.GatewayTimeout, null, ByteArray(0))
        } catch (e: kotlinx.coroutines.CancellationException) {
            throw e
        } catch (e: Throwable) {
            // StatusPages answers whatever the routes throw; this only catches a failure in the
            // plugins themselves, which the engine would also have turned into a 500.
            return@coroutineScope InProcessResponse(HttpStatusCode.InternalServerError, null, ByteArray(0))
        }
        call.response.finish()
    }
}

private class LoopbackCall(
    application: Application,
    originLocal: RequestConnectionPoint,
    uri: String,
    headers: Headers,
    override val coroutineContext: CoroutineContext,
) : BaseApplicationCall(application) {
    override val request = LoopbackRequest(this, originLocal, uri, headers)
    override val response = LoopbackResponse(this)

    init {
        putResponseAttribute()
    }
}

private class LoopbackRequest(
    call: LoopbackCall,
    originLocal: RequestConnectionPoint,
    uri: String,
    private val requestHeaders: Headers,
) : BaseApplicationRequest(call) {
    // Same connection facts as the socket (remote address, scheme…), but this URI and method.
    override val local: RequestConnectionPoint = object : RequestConnectionPoint by originLocal {
        override val uri: String = uri
        override val method: HttpMethod = HttpMethod.Get
    }
    override val engineHeaders: Headers get() = requestHeaders
    override val engineReceiveChannel: ByteReadChannel = ByteReadChannel.Empty
    override val rawQueryParameters by lazy { parseQueryString(uri.substringAfter('?', ""), decode = false) }
    override val queryParameters by lazy { parseQueryString(uri.substringAfter('?', "")) }
    override val cookies: RequestCookies = RequestCookies(this)
}

private class LoopbackResponse(private val loopback: LoopbackCall) : BaseApplicationResponse(loopback) {
    private var statusCode: HttpStatusCode? = null
    private var channel: ByteChannel? = null
    private var collected: Deferred<ByteArray>? = null

    override val headers: ResponseHeaders = object : ResponseHeaders() {
        private val builder = HeadersBuilder()
        override fun engineAppendHeader(name: String, value: String) {
            // never let a Set-Cookie escape into somebody else's frame
            if (!name.equals(HttpHeaders.SetCookie, ignoreCase = true)) builder.append(name, value)
        }
        override fun getEngineHeaderNames(): List<String> = builder.names().toList()
        override fun getEngineHeaderValues(name: String): List<String> = builder.getAll(name).orEmpty()
    }

    override fun setStatus(statusCode: HttpStatusCode) {
        this.statusCode = statusCode
    }

    override suspend fun responseChannel(): ByteWriteChannel {
        channel?.let { return it }
        val ch = ByteChannel(autoFlush = true)
        channel = ch
        // Drained concurrently: a body larger than the channel's buffer would otherwise suspend
        // the writer forever.
        collected = loopback.async { ch.toByteArray() }
        return ch
    }

    override suspend fun respondUpgrade(upgrade: OutgoingContent.ProtocolUpgrade) {
        throw UnsupportedOperationException("protocol upgrade over an in-process call")
    }

    suspend fun finish(): InProcessResponse {
        channel?.let { runCatching { it.flushAndClose() } }
        val body = collected?.await() ?: ByteArray(0)
        // nothing responded = no route matched; the engine would answer 404 here too
        val status = statusCode ?: HttpStatusCode.NotFound
        val type = headers[HttpHeaders.ContentType]?.let { runCatching { ContentType.parse(it) }.getOrNull() }
        return InProcessResponse(status, type, body)
    }
}
