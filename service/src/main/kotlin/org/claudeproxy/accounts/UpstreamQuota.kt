package org.claudeproxy.accounts

import io.ktor.client.plugins.timeout
import io.ktor.client.request.get
import io.ktor.client.statement.HttpResponse
import io.ktor.client.statement.bodyAsText
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import kotlinx.serialization.Serializable
import kotlinx.serialization.json.Json
import org.claudeproxy.envOrProp
import org.claudeproxy.live.LiveBus
import org.claudeproxy.live.LiveEvent
import org.claudeproxy.model.UpstreamDailyDto
import org.claudeproxy.model.UpstreamQuotaDto
import org.claudeproxy.model.UpstreamSubAccountDto
import org.claudeproxy.model.WindowLimitDto
import org.slf4j.LoggerFactory
import java.net.URI
import java.time.Instant
import java.util.concurrent.ConcurrentHashMap

/**
 * Quotas of another claude-proxy that an API-key account points at (its `cxp_`/`cxr_` key on a
 * `…/gateway` or `…/routing/…` base URL). Such an account has no windows of its own — its real
 * limits are the other pool's windows and the daily USD cap the other side puts on that key — so
 * they are read from that side's `GET /gateway/v1/usage`, which costs no inference and records
 * nothing there.
 *
 * Read-only, in memory, like the overage state: selection is unchanged (an exhausted upstream
 * already answers with retryable statuses, which move the request on), and a restart is just a
 * minute without numbers.
 */
object UpstreamQuota {
    private val log = LoggerFactory.getLogger("UpstreamQuota")
    private val json = Json { ignoreUnknownKeys = true; coerceInputValues = true }

    // The usage endpoint's wire shape (see docs/TOKEN_USAGE.md). Every field is optional so an
    // older claude-proxy on the other side still parses.
    @Serializable internal data class Window(val used_percentage: Double? = null, val resets_at: Long? = null, val updated_at: Long? = null, val stale: Boolean = false)
    @Serializable internal data class Limits(val five_hour: Window? = null, val seven_day: Window? = null)
    @Serializable internal data class Daily(
        val used_usd: Double = 0.0, val limit_usd: Double? = null, val exhausted: Boolean = false, val resets_at: Long? = null,
        val total_used_usd: Double? = null, val total_limit_usd: Double? = null,
    )
    @Serializable internal data class Account(
        val scope: String? = null, val available: Boolean = false, val rate_limits: Limits? = null,
        val name: String? = null, val plan: String? = null, val type: String? = null,
    )
    @Serializable internal data class Snapshot(
        val snapshot_at: Long? = null, val source: String? = null, val next_account_index: Int? = null,
        val available_accounts: Int = 0, val rate_limits: Limits? = null, val daily: Daily? = null,
        val accounts: List<Account> = emptyList(),
    )

    /** Last good [snapshot] (kept through later failures, so a blip does not blank the row) and the last attempt. */
    internal class State(val snapshot: Snapshot?, val fetchedAt: Instant?, val checkedAt: Instant, val error: String?, val status: Int?)

    private val states = ConcurrentHashMap<Int, State>()

    /** Only keys minted by a claude-proxy are sent to its usage endpoint; any other upstream never sees the call. */
    fun eligible(a: AccountRuntime): Boolean =
        a.isApiKey && a.upstreamBaseUrl != null && a.secret.apiKey?.let { it.startsWith("cxp_") || it.startsWith("cxr_") } == true

    /**
     * The usage endpoint of the claude-proxy behind [baseUrl]. It always lives at
     * `<origin>/gateway/v1/usage`, whichever of its datapaths the key is aimed at; a deployment
     * mounted under a path prefix keeps that prefix.
     */
    fun usageUrl(baseUrl: String): String? = runCatching {
        val uri = URI(baseUrl.trim().trimEnd('/'))
        if (uri.scheme == null || uri.host == null) return null
        val path = (uri.rawPath ?: "").trimEnd('/')
        val prefix = Regex("^(.*?)(/gateway|/routing/[^/]+(/v1)?|/v1)$").find(path)?.groupValues?.get(1) ?: path
        val port = if (uri.port == -1) "" else ":${uri.port}"
        "${uri.scheme}://${uri.host}$port$prefix/gateway/v1/usage?attribution=summary"
    }.getOrNull()

    fun dto(accountId: Int, now: Instant = Instant.now()): UpstreamQuotaDto? = states[accountId]?.let { toDto(it, now) }

    /** The other side's next-candidate windows, for re-exporting this account through our own usage endpoint. */
    internal fun rootLimits(accountId: Int): Pair<Snapshot, Instant>? =
        states[accountId]?.let { s -> s.snapshot?.let { it to (s.fetchedAt ?: s.checkedAt) } }

    internal fun put(accountId: Int, state: State) { states[accountId] = state }
    internal fun clear() = states.clear()

    /** Fetch [a]'s upstream quotas now. Returns null when the account is not a claude-proxy key. */
    suspend fun refresh(a: AccountRuntime): UpstreamQuotaDto? {
        if (!eligible(a)) { states.remove(a.id); return null }
        val url = usageUrl(a.upstreamBaseUrl!!) ?: return null
        val now = Instant.now()
        val prev = states[a.id]
        val next = try {
            val resp: HttpResponse = org.claudeproxy.proxy.Http.clientFor(a).get(url) {
                timeout { requestTimeoutMillis = 15_000 }
                UpstreamAuth.apply(this, a)
            }
            val code = resp.status.value
            val body = runCatching { resp.bodyAsText() }.getOrDefault("")
            if (code in 200..299) {
                val snap = runCatching { json.decodeFromString(Snapshot.serializer(), body) }.getOrNull()
                if (snap == null) State(prev?.snapshot, prev?.fetchedAt, now, "not a claude-proxy usage response", code)
                else State(snap, now, now, null, code)
            } else State(prev?.snapshot, prev?.fetchedAt, now, when (code) {
                401 -> "key rejected by the upstream proxy"
                403 -> "key lacks the permission to read usage"
                404, 405 -> "upstream has no usage endpoint"
                else -> "usage endpoint answered $code"
            }, code)
        } catch (e: Exception) {
            State(prev?.snapshot, prev?.fetchedAt, now, "usage unreachable: ${e.message?.take(160) ?: e.javaClass.simpleName}", null)
        }
        states[a.id] = next
        if (next.error != null && next.error != prev?.error) log.warn("Upstream usage of account {}: {}", a.id, next.error)
        // Push the row to open panels only when something a viewer could see moved.
        if (prev == null || prev.error != next.error || prev.snapshot?.copy(snapshot_at = null) != next.snapshot?.copy(snapshot_at = null)) {
            LiveBus.publish(LiveEvent.LimitUpdated(a.id, a.ownerId))
        }
        return toDto(next, now)
    }

    private val intervalSeconds: Long get() =
        envOrProp("UPSTREAM_USAGE_POLL_SECONDS")?.toLongOrNull()?.let { if (it <= 0) 0 else it.coerceAtLeast(30) } ?: 60L

    /** A dead end (no endpoint, rejected key) is retried every half hour, not every minute. */
    private fun due(s: State?, now: Instant): Boolean =
        s == null || s.status !in setOf(401, 403, 404, 405) || s.checkedAt.isBefore(now.minusSeconds(30 * 60))

    /** Poll every eligible enabled account, one at a time. Started from `main()`: it reaches the network. */
    fun start(scope: CoroutineScope, pool: AccountPool) {
        if (intervalSeconds == 0L) { log.info("Upstream usage polling disabled"); return }
        scope.launch {
            while (true) {
                try {
                    val accounts = pool.snapshot()
                    val live = accounts.filter { eligible(it) }.map { it.id }.toSet()
                    states.keys.retainAll(live)
                    val now = Instant.now()
                    for (a in accounts) if (a.enabled && eligible(a) && due(states[a.id], now)) refresh(a)
                } catch (e: Exception) {
                    log.warn("Upstream usage pass failed: {}", e.message)
                }
                delay(intervalSeconds.coerceAtLeast(30) * 1000)
            }
        }
    }

    private fun Window.toDto(stale: Boolean) = WindowLimitDto(
        usageFraction = used_percentage?.div(100), remaining = null, limitTotal = null,
        resetAt = resets_at?.let { Instant.ofEpochSecond(it).toString() }, status = null,
        updatedAt = updated_at?.let { Instant.ofEpochSecond(it).toString() }, stale = stale || this.stale,
    )

    private fun toDto(s: State, now: Instant): UpstreamQuotaDto {
        val snap = s.snapshot
        // Our copy is old once polling stopped working, whatever the other side thought of it.
        val old = s.fetchedAt == null || s.fetchedAt.isBefore(now.minusSeconds(35 * 60))
        return UpstreamQuotaDto(
            fetchedAt = s.fetchedAt?.toString(), checkedAt = s.checkedAt.toString(), error = s.error,
            source = snap?.source,
            fiveHour = snap?.rate_limits?.five_hour?.toDto(old), weekly = snap?.rate_limits?.seven_day?.toDto(old),
            availableAccounts = snap?.available_accounts ?: 0, totalAccounts = snap?.accounts?.size ?: 0,
            daily = snap?.daily?.let { d ->
                UpstreamDailyDto(d.used_usd, d.limit_usd, d.exhausted, d.resets_at?.let { Instant.ofEpochSecond(it).toString() },
                    d.total_used_usd, d.total_limit_usd)
            },
            accounts = snap?.accounts.orEmpty().mapIndexed { i, sub ->
                UpstreamSubAccountDto(
                    name = sub.name, scope = sub.scope, available = sub.available, next = i == snap?.next_account_index,
                    plan = sub.plan, type = sub.type,
                    fiveHour = sub.rate_limits?.five_hour?.toDto(old), weekly = sub.rate_limits?.seven_day?.toDto(old),
                )
            },
        )
    }
}
