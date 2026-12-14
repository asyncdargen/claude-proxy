package org.claudeproxy.api

import io.ktor.http.HttpStatusCode
import io.ktor.server.response.respond
import io.ktor.server.routing.Route
import io.ktor.server.routing.get
import kotlinx.serialization.EncodeDefault
import kotlinx.serialization.ExperimentalSerializationApi
import kotlinx.serialization.Serializable
import org.claudeproxy.accounts.AccountPool
import org.claudeproxy.accounts.UpstreamQuota
import org.claudeproxy.model.AccountKind
import org.claudeproxy.datapath.DatapathService
import org.claudeproxy.model.Permission
import org.claudeproxy.model.WindowKind
import org.claudeproxy.model.WindowLimit
import org.claudeproxy.repo.ProxyTokenRepo
import org.claudeproxy.repo.RoutingTokenRepo
import org.claudeproxy.repo.UsageRepo
import org.claudeproxy.repo.UserRepo
import org.claudeproxy.repo.WindowAttributionRepo
import java.time.Instant
import java.time.ZoneOffset

@Serializable
data class TokenUsageWindow(val used_percentage: Double?, val resets_at: Long?, val updated_at: Long?, val stale: Boolean)
@Serializable
data class TokenRateLimits(val five_hour: TokenUsageWindow?, val seven_day: TokenUsageWindow?)
@Serializable
data class TokenAttributionContributor(val username: String, val percentage: Double, val me: Boolean, val service: Boolean = false)
@Serializable
data class TokenAttributionPoint(val ts: Long, val total: Double, val values: Map<String, Double>)
@OptIn(ExperimentalSerializationApi::class)
@Serializable
data class TokenAttributionWindow(
    val started_at: Long, val resets_at: Long?, val observed_at: Long, val partial: Boolean,
    val total_percentage: Double, val mine_percentage: Double,
    val contributors: List<TokenAttributionContributor>,
    @EncodeDefault(EncodeDefault.Mode.NEVER) val points: List<TokenAttributionPoint>? = null,
)
@Serializable
data class TokenAttribution(val five_hour: TokenAttributionWindow?, val seven_day: TokenAttributionWindow?)
@OptIn(ExperimentalSerializationApi::class)
@Serializable
data class TokenAccountLimits(
    val scope: String, val available: Boolean, val rate_limits: TokenRateLimits,
    // pro | max | ultra; null for API keys and subscriptions whose plan is not set
    val plan: String? = null,
    // subscription | api_key | proxy (a key to another claude-proxy, whose windows it relays)
    val type: String = "subscription",
    // Only with ?attribution=summary|full. Absent otherwise, not null: the default response
    // keeps its exact shape and names no account or user.
    @EncodeDefault(EncodeDefault.Mode.NEVER) val name: String? = null,
    @EncodeDefault(EncodeDefault.Mode.NEVER) val attribution: TokenAttribution? = null,
)
@Serializable
data class TokenDailyLimit(
    val used_usd: Double, val limit_usd: Double?, val exhausted: Boolean, val resets_at: Long,
    // proxy + routing + chat combined, against the total limit (null = unlimited)
    val total_used_usd: Double = 0.0, val total_limit_usd: Double? = null,
)
@Serializable
data class TokenUsageSnapshot(
    val snapshot_at: Long,
    val source: String,
    val basis: String = "next_request_candidate",
    val next_account_index: Int?,
    val available_accounts: Int,
    val rate_limits: TokenRateLimits?,
    val daily: TokenDailyLimit,
    val accounts: List<TokenAccountLimits>,
)

/**
 * A key to another claude-proxy has no windows here; its limits are that pool's next candidate,
 * as last read by [UpstreamQuota]. Relayed rather than left empty, so a chain of proxies still
 * reports what the request will actually run into.
 */
internal fun relayedRateLimits(accountId: Int, now: Instant): TokenRateLimits? {
    val (snap, fetchedAt) = UpstreamQuota.rootLimits(accountId) ?: return null
    val old = fetchedAt.isBefore(now.minusSeconds(35 * 60))
    fun relay(w: UpstreamQuota.Window?) = w?.let {
        TokenUsageWindow(it.used_percentage, it.resets_at, it.updated_at,
            old || it.stale || (it.resets_at != null && it.resets_at <= now.epochSecond))
    }
    return TokenRateLimits(relay(snap.rate_limits?.five_hour), relay(snap.rate_limits?.seven_day))
}

/** A reset passing never proves a zero reading: retain the last value and mark it stale. */
internal fun tokenUsageWindow(window: WindowLimit?, now: Instant): TokenUsageWindow? = window?.let {
    TokenUsageWindow(it.usageFraction()?.times(100), it.resetAt?.epochSecond, it.updatedAt?.epochSecond,
        it.updatedAt == null || it.updatedAt.isBefore(now.minusSeconds(35 * 60)) ||
            (it.resetAt != null && !it.resetAt.isAfter(now)))
}

/**
 * One shared computation serves every poller. A caller never waits for another caller's
 * refresh: while one request recomputes, the rest get the previous value (null before the
 * first). A failed refresh keeps the previous value and is retried after the same interval,
 * so attribution trouble never fails the quota snapshot itself.
 */
internal object TokenAttributionCache {
    private const val TTL_NANOS = 60_000_000_000L
    private class Entry(val value: WindowAttributionResponse?, val loadedAtNanos: Long)
    private val entry = java.util.concurrent.atomic.AtomicReference<Entry?>(null)
    private val refreshing = java.util.concurrent.atomic.AtomicBoolean(false)
    internal var load: () -> WindowAttributionResponse = { WindowAttributionRepo.fetch(1) }

    fun get(): WindowAttributionResponse? {
        val current = entry.get()
        if (current != null && System.nanoTime() - current.loadedAtNanos < TTL_NANOS) return current.value
        if (!refreshing.compareAndSet(false, true)) return current?.value
        try {
            val loaded = runCatching { load() }.getOrElse { current?.value }
            entry.set(Entry(loaded, System.nanoTime()))
            return loaded
        } finally { refreshing.set(false) }
    }
    fun clear() { entry.set(null); load = { WindowAttributionRepo.fetch(1) } }
}

/** The current period of one window in percent of the quota; null when no current period is known. */
internal fun tokenAttributionWindow(window: AttributionWindow?, userId: Int, withPoints: Boolean): TokenAttributionWindow? {
    val period = window?.periods?.lastOrNull()?.takeIf { it.current } ?: return null
    val people = period.contributors.filterNot { it.service }
    val names = people.associate { it.key to it.username }.toMutableMap()
    val usedNames = names.values.toMutableSet()

    fun uniqueLabel(base: String): String {
        var label = base
        var suffix = 2
        while (!usedNames.add(label)) label = "$base (${suffix++})"
        return label
    }

    people.firstOrNull { it.userId != null && it.username == "Unattributed" }?.let {
        names[it.key] = uniqueLabel("Unattributed (user)")
    }
    // A quota token grants access to the shared numbers, while configured token names and IDs
    // are management data. Reserve usernames before allocating labels used as chart keys.
    period.contributors.filter { it.service }.sortedBy { it.key }.forEachIndexed { index, contributor ->
        names[contributor.key] = uniqueLabel("Service token ${index + 1}")
    }
    return TokenAttributionWindow(
        started_at = Instant.parse(period.startAt).epochSecond, resets_at = period.endAt?.let { Instant.parse(it).epochSecond },
        observed_at = Instant.parse(period.observedAt).epochSecond, partial = period.partial,
        total_percentage = period.total * 100,
        mine_percentage = period.contributors.filter { !it.service && it.userId == userId }.sumOf { it.amount } * 100,
        contributors = period.contributors.sortedByDescending { it.amount }
            .map { TokenAttributionContributor(names.getValue(it.key), it.amount * 100, !it.service && it.userId == userId, it.service) },
        points = if (!withPoints) null else period.points.map { point ->
            TokenAttributionPoint(Instant.parse(point.ts).epochSecond, point.total * 100,
                point.values.mapNotNull { (key, amount) -> names[key]?.let { it to amount * 100 } }.toMap())
        },
    )
}

/** Read-only cached quotas. API tokens never gain management access or upstream credentials. */
fun Route.tokenUsageRoutes(pool: AccountPool, datapath: DatapathService) {
    get("/gateway/v1/usage") {
        call.response.headers.append("Cache-Control", "no-store")
        val authHeader = call.request.headers["Authorization"]
        val token = if (authHeader != null) {
            if (!authHeader.startsWith("Bearer ", ignoreCase = true)) "" else authHeader.substring(7).trim()
        } else call.request.headers["x-api-key"]?.trim().orEmpty()
        val routing = token.startsWith("cxr_")
        val auth = if (token.isBlank()) null else if (routing) RoutingTokenRepo.resolveAuth(token) else ProxyTokenRepo.resolveAuth(token)
        val user = auth?.let { UserRepo.findAuth(it.userId) }?.takeIf { it.enabled }
            ?: return@get call.respond(HttpStatusCode.Unauthorized, MessageResponse("Invalid API token"))
        val required = if (routing) Permission.ROUTING_USE else Permission.PROXY_USE
        if (required !in user.permissions) return@get call.respond(HttpStatusCode.Forbidden, MessageResponse("Missing permission"))
        val now = Instant.now()
        val source = if (routing) "routing" else "proxy"
        val access = org.claudeproxy.access.Access.of(user.id)
            ?: return@get call.respond(HttpStatusCode.Unauthorized, MessageResponse("Invalid API token"))
        val cap = access.limit(if (routing) org.claudeproxy.access.LimitKind.ROUTING else org.claudeproxy.access.LimitKind.PROXY)
        val spent = datapath.cachedDailySpend(user.id, source)
        val totalCap = access.limit(org.claudeproxy.access.LimitKind.TOTAL)
        val totalSpent = UsageRepo.dailyPoolSpendTotal(user.id)
        // the same decision the resolve makes: own limit and the all-sources total both need room
        val exhausted = org.claudeproxy.datapath.DailyLimits.check(access, user.id, source).over
        val groups = access.allowedGroups
        val allowGlobal = access.allowGlobal
        val (scope, eligible) = pool.quotaSnapshot(
            user.id, groups, !UserRepo.preferGlobalPoolOf(user.id), allowGlobal, exhausted, now,
        )
        val availableIds = eligible.map { it.id }.toSet()
        val scoped = scope.sortedWith(compareBy({ if (it.id == eligible.firstOrNull()?.id) 0 else 1 }, { it.priority }, { it.id }))
        // Opt-in detail for clients that draw per-account rows: account names and who spent the
        // current windows. Usernames are shown to every token holder of the same account scope.
        val detail = call.request.queryParameters["attribution"]?.takeIf { it == "summary" || it == "full" }
        val attributed = if (detail == null) emptyMap() else TokenAttributionCache.get()?.accounts.orEmpty().associateBy { it.accountId }
        val accounts = scoped.map { a -> TokenAccountLimits(
            scope = if (a.ownerId == user.id) "personal" else "shared", available = a.id in availableIds,
            rate_limits = (if (UpstreamQuota.eligible(a)) relayedRateLimits(a.id, now) else null)
                ?: TokenRateLimits(tokenUsageWindow(a.limit.window(WindowKind.FIVE_HOUR), now),
                    tokenUsageWindow(a.limit.window(WindowKind.WEEKLY), now)),
            plan = a.kind.takeIf { !a.isApiKey && it != AccountKind.NONE }?.name?.lowercase(),
            type = when { UpstreamQuota.eligible(a) -> "proxy"; a.isApiKey -> "api_key"; else -> "subscription" },
            name = a.name.takeIf { detail != null && (a.ownerId == null || a.ownerId == user.id) },
            // Borrowers see quotas and availability. Private names and attribution stay scoped.
            attribution = attributed[a.id]?.takeIf { a.ownerId == null }?.let { found ->
                TokenAttribution(
                    tokenAttributionWindow(found.windows.firstOrNull { it.kind == "5h" }, user.id, detail == "full"),
                    tokenAttributionWindow(found.windows.firstOrNull { it.kind == "7d" }, user.id, detail == "full"))
            }) }
        val next = scoped.indexOfFirst { it.id == eligible.firstOrNull()?.id }.takeIf { it >= 0 }
        call.respond(TokenUsageSnapshot(snapshot_at=now.epochSecond, source=source, next_account_index=next,
            available_accounts=accounts.count { it.available }, rate_limits=next?.let { accounts[it].rate_limits },
            daily=TokenDailyLimit(spent, cap, exhausted, now.atZone(ZoneOffset.UTC).toLocalDate().plusDays(1)
                .atStartOfDay(ZoneOffset.UTC).toEpochSecond(), totalSpent, totalCap), accounts=accounts))
    }
}
